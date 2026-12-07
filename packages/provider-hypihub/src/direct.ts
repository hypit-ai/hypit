import { transcriptResource, type Capability, type SpeechSynthesisRequest, type TranscriptionRequest, type VoiceCloneRequest,
  type VoiceDesignRequest } from "@hypit/execution/model";
import { bindProviderEndpoint, type ProviderDirectContext, type ProviderEndpoint, type ProviderOutputs, type ProviderOutputWriter } from "@hypit/execution/provider";
import { encodeTimedTranscript } from "@hypit/script/transcript";
import { failed, record, rejectedSubmission, transient, type HypiHubClient, type HypiHubInputs } from "./client.js";
import { verifyOffering, type HypiHubCard } from "./catalog.js";
import { HypiHubHttpError } from "./errors.js";
import { HypiHubOAuthError } from "./oauth.js";
import { quoteHypiHub, type HypiHubUsage } from "./pricing.js";
import type { HypiHubProviderContext } from "./provider.js";
import { toolParameters, toolVariant } from "./support.js";
import { interpretTranscription, type TranscriptionResponse } from "./transcript.js";

function audioMime(format: string | undefined): string {
  switch (format) {
    case "wav": return "audio/wav";
    case "opus": return "audio/ogg";
    default: return "audio/mpeg";
  }
}

async function receiveAudio(
  client: HypiHubClient, response: Response, fallback: string, context: ProviderDirectContext,
): Promise<ProviderOutputs> {
  if (!response.headers.get("content-type")?.includes("json")) {
    await context.writeResource("audio", "audio-1", client.resource(response, fallback));
    return { status: "complete", values: { audio: { audios: ["audio-1"] } } };
  }
  const envelope = record(await response.json(), "speech response");
  const audio = Array.isArray(envelope.previews) ? envelope.previews : [envelope];
  if (audio.length === 0) throw new Error("HypiHub speech returned no audio.");
  const names: string[] = [];
  for (const [index, item] of audio.entries()) {
    const preview = record(item, "speech preview");
    const name = `audio-${index + 1}`;
    const mediaType = typeof preview.mime_type === "string" && preview.mime_type.startsWith("audio/") ? preview.mime_type : fallback;
    if (typeof preview.b64_json === "string" && preview.b64_json !== "") {
      if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(preview.b64_json) || preview.b64_json.length % 4 !== 0) {
        throw new Error("HypiHub speech returned invalid Base64 audio.");
      }
      const bytes = Buffer.from(preview.b64_json, "base64");
      await context.writeResource("audio", name, { mediaType, bytes: [bytes] });
    } else {
      await context.writeResource("audio", name, await client.download(preview.url, context.signal, mediaType));
    }
    names.push(name);
  }
  return { status: "complete", values: { audio: { audios: names } } };
}

type SpeechRequest = SpeechSynthesisRequest | VoiceDesignRequest | VoiceCloneRequest;

/** Reference audio exactly as the card states HypiHub takes it: inline Base64 within its limit, or uploaded URLs. */
async function referenceAudio(request: VoiceCloneRequest, input: HypiHubInputs, card: HypiHubCard): Promise<string[]> {
  const variant = toolVariant(card);
  const references: string[] = [];
  for (const sample of request.references) {
    references.push(variant?.reference_size_encoding === "base64" && typeof variant.reference_max_bytes === "number"
      ? await input.inline(sample, variant.reference_max_bytes) : await input.url(sample));
  }
  return references;
}

/** Translate a speech-family request into HypiHub's `/audio/speech` body, keeping only parameters its card documents. */
async function speechBody(request: SpeechRequest, input: HypiHubInputs, card: HypiHubCard): Promise<object> {
  const documented = toolParameters(card);
  const candidate: Record<string, unknown> = {
    input: request.text,
    response_format: request.format,
    voice: "voice" in request ? request.voice : undefined,
    voice_description: "description" in request ? request.description : "title" in request ? request.title : undefined,
    language: "language" in request ? request.language : undefined,
    auto_generate_text: "autoGenerateText" in request ? request.autoGenerateText : undefined,
    visibility: "references" in request ? "private" : undefined,
  };
  const body: Record<string, unknown> = Object.fromEntries(Object.entries(candidate)
    .filter(([name, value]) => value !== undefined && (name === "input" || documented.has(name))));
  if ("references" in request) body.reference_audio = await referenceAudio(request, input, card);
  return body;
}

function speechUsage(request: SpeechRequest): HypiHubUsage {
  const generated = request.text === undefined || "autoGenerateText" in request && request.autoGenerateText === true;
  return { selectors: {}, ...(generated ? {} : { text: request.text }), depends: ["text"] };
}

function bindSpeech(provider: HypiHubProviderContext, capability: Capability<SpeechRequest>): ProviderEndpoint {
  const { client, models } = provider;
  return bindProviderEndpoint<SpeechRequest>({
    kind: "direct", id: provider.id, title: provider.title, capability,
    support: signal => provider.support(capability, { operation: "audio_speech", tool: { format: "response_format" } }, signal),
    async quote(request, _inputs, signal) {
      try {
        const card = await models.require(capability.id, "audio_speech", signal);
        return quoteHypiHub(card, speechUsage(request));
      } catch (error) {
        if (error instanceof HypiHubOAuthError) {
          return { kind: "unavailable", reason: "Sign in to your Hypit account to view plan pricing." };
        }
        throw error;
      }
    },
    async run(context) {
      let card: HypiHubCard;
      let body: object;
      try {
        card = await models.require(capability.id, "audio_speech", context.signal);
        await verifyOffering(client, { model: card.id, operation: "audio_speech" }, context.signal);
        body = await speechBody(context.request, client.inputs(context), card);
      } catch (error) {
        context.signal.throwIfAborted();
        return failed(error, "hypihub-prepare-failed");
      }
      let response;
      try {
        response = await client.response("/audio/speech", context.signal, client.post({ model: card.id, ...body }, context.invocation));
      } catch (error) {
        if (rejectedSubmission(error)) return failed(error, "hypihub-submission-rejected");
        throw error;
      }
      return await receiveAudio(client, response, audioMime(context.request.format), context);
    },
  });
}

async function transcript(value: Record<string, unknown>, language: string | undefined, writer: ProviderOutputWriter): Promise<ProviderOutputs> {
  const bytes = new TextEncoder().encode(encodeTimedTranscript(interpretTranscription(value as TranscriptionResponse, language)));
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

function bindTranscription(provider: HypiHubProviderContext, capability: Capability<TranscriptionRequest>): ProviderEndpoint {
  const { client, models } = provider;
  return bindProviderEndpoint<TranscriptionRequest>({
    kind: "direct", id: provider.id, title: provider.title, capability,
    support: signal => provider.support(capability, { operation: "transcriptions" }, signal),
    async quote(request, inputs, signal) {
      try {
        const card = await models.require(capability.id, "transcriptions", signal);
        return quoteHypiHub(card, { selectors: {}, audioSeconds: inputs[request.audio.resource]?.durationSeconds, depends: ["audio"] });
      } catch (error) {
        if (error instanceof HypiHubOAuthError) {
          return { kind: "unavailable", reason: "Sign in to your Hypit account to view plan pricing." };
        }
        throw error;
      }
    },
    async run(context) {
      const { request, signal } = context;
      let card: HypiHubCard;
      let url: string;
      try {
        card = await models.require(capability.id, "transcriptions", signal);
        await verifyOffering(client, { model: card.id, operation: "transcriptions" }, signal);
        url = await client.inputs(context).url(request.audio);
      } catch (error) {
        signal.throwIfAborted();
        return failed(error, "hypihub-prepare-failed");
      }
      let acknowledged = false;
      try {
        const result = await client.json(transcriptionPath, signal, client.post({
          model: card.id, url, response_format: "verbose_json", language: request.language,
          prompt: request.prompt, timestamp_granularities: ["segment", "word"],
        }, context.invocation), async response => {
          const receipt = transcriptionReceipt(response, client.base);
          if (receipt !== undefined) {
            await context.checkpointReceipt({ id: receipt, resume: { startedAt: Date.now() } });
            acknowledged = true;
          }
        });
        return await transcript(result, request.language, context);
      } catch (error) {
        if (!acknowledged && rejectedSubmission(error)) return failed(error, "hypihub-submission-rejected");
        throw error;
      }
    },
    async recover({ receipt, signal, request, writeResource }) {
      const startedAt = record(receipt.resume, "transcription receipt").startedAt;
      if (typeof startedAt !== "number") throw new Error("Invalid HypiHub transcription receipt.");
      if (Date.now() - startedAt >= client.operationTimeout) {
        return failed(new Error("HypiHub transcription exceeded its recovery deadline."), "hypihub-transcription-timeout");
      }
      try {
        const saved = await client.json(`${transcriptionPath}/${encodeURIComponent(receipt.id)}`, signal);
        if (saved.status === "completed") return await transcript(record(saved.result, "saved transcription"), request.language, { writeResource });
        if (saved.status === "failed" || saved.status === "cancelled" || saved.status === "expired") {
          return failed(new Error(`HypiHub transcription ${saved.status}.`), "hypihub-transcription-failed");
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
  });
}

/** HypiHub direct-response Endpoints for each Catalog model whose protocol HypiHub's speech and transcription APIs translate. */
export function hypiHubDirect(provider: HypiHubProviderContext, capabilities: readonly Capability[]): ProviderEndpoint[] {
  return capabilities.flatMap((capability): ProviderEndpoint[] => {
    switch (capability.protocol.id) {
      case "speech-synthesis.v1":
      case "voice-design.v1":
      case "voice-clone.v1": return [bindSpeech(provider, capability as Capability<SpeechRequest>)];
      case "transcription.v1": return [bindTranscription(provider, capability as Capability<TranscriptionRequest>)];
      default: return [];
    }
  });
}
