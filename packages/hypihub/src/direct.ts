import {
  transcriptResource,
  type Capability,
  type ModelReference,
  type SpeechGenerationRequest,
  type TranscriptionRequest,
} from "@hypit/execution/model";
import type {
  BackendOutputs, BackendOutputWriter, CapabilityHandler, DirectCapabilityHandler,
} from "@hypit/execution/backend";
import { failed, record, transient, type HypiHubInputs } from "./client.js";
import { requireOffering, verifyOffering, type HypiHubCard } from "./catalog.js";
import { HypiHubHttpError } from "./errors.js";
import { quoteHypiHub, type HypiHubUsage } from "./pricing.js";
import { hypiHubQuoteFailure, type HypiHubContext } from "./context.js";
import {
  checkJobDeadline, dispatchHypiHubRequest, prepareHypiHubSubmission, receiveDirectAudio,
} from "./dispatch.js";
import { mimeForFormat } from "./media.js";
import { serializeWireFields, toolParameters, toolVariant, type WireFieldSpec } from "./support.js";

const speechWireFields: readonly WireFieldSpec<SpeechGenerationRequest>[] = [
  { field: "text", wire: "input" },
  { field: "outputFormat", wire: "response_format" },
  { field: "sampleRate", wire: "sample_rate" },
  { field: "bitrate", wire: "bitrate" },
  { field: "speed", wire: "speed" },
  { field: "volume", wire: "volume", serialize: value => typeof value === "number" && value !== 0 ? value : undefined },
  { field: "enhanceAudio", wire: "enhance_audio_quality", modes: ["clone"] },
  { field: "n", wire: "n", modes: ["design"] },
  { field: "guidanceScale", wire: "guidance_scale", modes: ["design"] },
  { field: "seed", wire: "seed", modes: ["design"] },
  { field: "voice", wire: "voice", modes: ["voice"] },
  { field: "description", wire: "voice_description", modes: ["design"] },
  { field: "title", wire: "voice_description", modes: ["clone"] },
  { field: "language", wire: "language" },
  { field: "autoGenerateText", wire: "auto_generate_text", modes: ["design"] },
];

const transcriptionWireFields: readonly WireFieldSpec<TranscriptionRequest>[] = [
  { field: "language", wire: "language" },
  { field: "prompt", wire: "prompt" },
  { field: "temperature", wire: "temperature" },
  { field: "diarization", wire: "diarization" },
  { field: "minSpeakers", wire: "min_speakers" },
  { field: "maxSpeakers", wire: "max_speakers" },
];

/** Reference audio exactly as the card states HypiHub takes it: inline Base64 within its limit, or uploaded URLs. */
async function referenceAudio(refs: readonly ModelReference[], input: HypiHubInputs, card: HypiHubCard): Promise<string[]> {
  const variant = toolVariant(card);
  const references: string[] = [];
  for (const sample of refs) {
    references.push(variant?.reference_size_encoding === "base64" && typeof variant.reference_max_bytes === "number"
      ? await input.inline(sample, variant.reference_max_bytes) : await input.url(sample));
  }
  return references;
}

function speechToolParams(request: SpeechGenerationRequest, card: HypiHubCard): Record<string, unknown> {
  const body = serializeWireFields(request, card, speechWireFields);
  const documented = toolParameters(card);
  if (request.mode === "clone" && (documented.size === 0 || documented.has("visibility"))) {
    body.visibility = "private";
  }
  return body;
}

/** Translate a unified `speech-generation.v1` request into HypiHub's `/audio/speech` body. */
async function speechBody(request: SpeechGenerationRequest, input: HypiHubInputs, card: HypiHubCard): Promise<object> {
  const body = speechToolParams(request, card);
  if (request.mode === "clone" && request.references !== undefined && request.references.length > 0) {
    body.reference_audio = await referenceAudio(request.references, input, card);
  }
  if (request.mode === "design" && request.referenceImage !== undefined) {
    body.reference_image = await input.url(request.referenceImage);
  }
  return body;
}

function speechUsage(request: SpeechGenerationRequest): HypiHubUsage {
  const generated = request.text === undefined || request.autoGenerateText === true;
  return { selectors: {}, ...(generated ? {} : { text: request.text }), depends: ["text"] };
}

function bindSpeech(hub: HypiHubContext, capability: Capability<SpeechGenerationRequest>): DirectCapabilityHandler<SpeechGenerationRequest> {
  const { client, models } = hub;
  const selectionFor = (request: SpeechGenerationRequest, card: HypiHubCard) => ({
    endpoint: "audio_speech" as const,
    toolParams: speechToolParams(request, card),
  });
  return {
    kind: "direct", capability,
    support: signal => hub.support(capability, {
      endpoint: "audio_speech",
      wireFields: speechWireFields as readonly WireFieldSpec[],
    }, signal),
    reference: (request, _inputs, signal) => models.reference(
      capability.id,
      request.mode,
      speechUsage(request),
      card => selectionFor(request, card),
      signal,
    ),
    async quote(request, _inputs, signal) {
      try {
        const card = await models.require(capability.id, request.mode, "audio_speech", signal);
        const offering = requireOffering(card, selectionFor(request, card));
        return quoteHypiHub(offering, speechUsage(request));
      } catch (error) {
        signal.throwIfAborted();
        return hypiHubQuoteFailure(error);
      }
    },
    async run(context) {
      const prepared = await prepareHypiHubSubmission(client, capability.id, context.invocation, context.signal, async () => {
        const card = await models.require(capability.id, context.request.mode, "audio_speech", context.signal);
        const selection = selectionFor(context.request, card);
        const offering = requireOffering(card, selection);
        await verifyOffering(models, card.id, selection, context.signal, offering);
        return { card, body: await speechBody(context.request, client.inputs(context), card) };
      });
      if (!prepared.ok) return prepared.result;

      const sent = await dispatchHypiHubRequest(client, capability.id, context.invocation, () =>
        client.response("/audio/speech", context.signal, client.post({ model: prepared.value.card.id, ...prepared.value.body }, context.invocation)),
      );
      if (!sent.ok) return sent.result;
      return await receiveDirectAudio(client, sent.value, mimeForFormat("audio", context.request.outputFormat, "mp3"), context, context.signal);
    },
  };
}

async function transcript(value: Record<string, unknown>, language: string | undefined, writer: BackendOutputWriter): Promise<BackendOutputs> {
  const normalized = language !== undefined && (typeof value.language !== "string" || value.language.trim().length === 0)
    ? { ...value, language: language.trim().toLowerCase() }
    : value;
  const bytes = new TextEncoder().encode(JSON.stringify(normalized, null, 2) + "\n");
  await writer.writeResource("transcript", transcriptResource, { mediaType: "application/json", size: bytes.byteLength, bytes: [bytes] });
  return { status: "complete", values: { transcript: null } };
}

const transcriptionPath = "/audio/transcriptions";

function transcriptionReceipt(response: Response, base: string): string | undefined {
  const id = response.headers.get("x-request-id");
  const location = response.headers.get("location");
  if (id === null || !/^[A-Za-z0-9_-]{1,200}$/u.test(id) || location === null) return undefined;
  try {
    return new URL(location, base).href === `${base}${transcriptionPath}/${encodeURIComponent(id)}` ? id : undefined;
  } catch { return undefined; }
}

function transcriptionToolParams(request: TranscriptionRequest, card: HypiHubCard): Record<string, unknown> {
  const documented = toolParameters(card);
  const filterByDocumented = documented.size > 0;
  return {
    ...serializeWireFields(request, card, transcriptionWireFields),
    ...(!filterByDocumented || documented.has("response_format") ? { response_format: "verbose_json" } : {}),
    ...(!filterByDocumented || documented.has("timestamp_granularities") ? { timestamp_granularities: ["segment", "word"] } : {}),
  };
}

function bindTranscription(hub: HypiHubContext, capability: Capability<TranscriptionRequest>): DirectCapabilityHandler<TranscriptionRequest> {
  const { client, models } = hub;
  const usage = (request: TranscriptionRequest, inputs: Readonly<Record<string, { readonly durationSeconds?: number }>>): HypiHubUsage => {
    const duration = inputs[request.source.resource]?.durationSeconds;
    return {
      selectors: {},
      ...(duration === undefined ? {} : { audioSeconds: duration }),
      depends: ["source"],
    };
  };
  const selectionFor = (request: TranscriptionRequest, card: HypiHubCard) => ({
    endpoint: "transcriptions" as const,
    toolParams: transcriptionToolParams(request, card),
  });
  return {
    kind: "direct", capability,
    support: signal => hub.support(capability, {
      endpoint: "transcriptions",
      wireFields: transcriptionWireFields as readonly WireFieldSpec[],
    }, signal),
    reference: (request, inputs, signal) => models.reference(
      capability.id,
      undefined,
      usage(request, inputs),
      card => selectionFor(request, card),
      signal,
    ),
    async quote(request, inputs, signal) {
      try {
        const card = await models.require(capability.id, undefined, "transcriptions", signal);
        const offering = requireOffering(card, selectionFor(request, card));
        return quoteHypiHub(offering, usage(request, inputs));
      } catch (error) {
        signal.throwIfAborted();
        return hypiHubQuoteFailure(error);
      }
    },
    async run(context) {
      const { request, signal } = context;
      const prepared = await prepareHypiHubSubmission(client, capability.id, context.invocation, signal, async () => {
        const card = await models.require(capability.id, undefined, "transcriptions", signal);
        const selection = selectionFor(request, card);
        const offering = requireOffering(card, selection);
        await verifyOffering(models, card.id, selection, signal, offering);
        const url = await client.inputs(context).url(request.source);
        return { card, url, toolParams: selection.toolParams };
      });
      if (!prepared.ok) return prepared.result;

      let acknowledged = false;
      const sent = await dispatchHypiHubRequest(
        client,
        capability.id,
        context.invocation,
        () => client.json(
          transcriptionPath,
          signal,
          client.post({ model: prepared.value.card.id, url: prepared.value.url, ...prepared.value.toolParams }, context.invocation),
          async response => {
            const receipt = transcriptionReceipt(response, client.base);
            if (receipt !== undefined) {
              await context.checkpointReceipt({ id: receipt, resume: { startedAt: Date.now() } });
              acknowledged = true;
            }
          },
        ),
        () => acknowledged,
      );
      if (!sent.ok) return sent.result;
      return await transcript(sent.value, request.language, context);
    },
    async recover({ receipt, signal, request, writeResource }) {
      const expired = checkJobDeadline(
        client,
        receipt,
        "transcription receipt",
        "hypihub-transcription-timeout",
        "Hypit transcription exceeded its recovery deadline.",
      );
      if (expired !== undefined) return expired;
      try {
        const saved = await client.json(`${transcriptionPath}/${encodeURIComponent(receipt.id)}`, signal);
        if (saved.status === "completed") return await transcript(record(saved.result, "saved transcription"), request.language, { writeResource });
        if (saved.status === "failed" || saved.status === "cancelled" || saved.status === "expired") {
          return failed(new Error(`Hypit transcription ${saved.status}.`), "hypihub-transcription-failed");
        }
        return client.pending(undefined, "waiting for saved transcription");
      } catch (error) {
        signal.throwIfAborted();
        const authorization = client.credentialPending(error);
        if (authorization !== undefined) return authorization;
        if (transient(error) || error instanceof HypiHubHttpError && error.status === 404) {
          return client.pending(error, "retrying saved transcription");
        }
        return failed(error, "hypihub-transcription-lookup-failed");
      }
    },
  };
}

/** HypiHub direct-response handlers for speech and transcription protocols. */
export function hypiHubDirect(hub: HypiHubContext, capabilities: readonly Capability[]): CapabilityHandler[] {
  return capabilities.flatMap((capability): CapabilityHandler[] => {
    switch (capability.protocol.id) {
      case "speech-generation.v1": return [bindSpeech(hub, capability as Capability<SpeechGenerationRequest>)];
      case "transcription.v1": return [bindTranscription(hub, capability as Capability<TranscriptionRequest>)];
      default: return [];
    }
  });
}
