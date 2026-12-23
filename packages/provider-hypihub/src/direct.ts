import { setTimeout as delay } from "node:timers/promises";
import {
  transcriptResource,
  type Capability,
  type ModelReference,
  type SoundEffectRequest,
  type SpeechGenerationRequest,
  type TranscriptionRequest,
} from "@hypit/execution/model";
import { bindProviderEndpoint, type ProviderCollection, type ProviderDirectContext, type ProviderEndpoint, type ProviderOutputs, type ProviderOutputWriter } from "@hypit/execution/provider";
import { failed, record, rejectedSubmission, transient, type HypiHubClient, type HypiHubInputs } from "./client.js";
import { endpointPath, verifyOffering, type HypiHubCard } from "./catalog.js";
import { HypiHubHttpError, HypiHubServiceError, hypiHubJobFailure } from "./errors.js";
import { quoteHypiHub, type HypiHubUsage } from "./pricing.js";
import { hypiHubQuoteFailure, type HypiHubProviderContext } from "./provider.js";
import { toolParameters, toolVariant } from "./support.js";

function audioMime(format: string | undefined): string {
  switch (format?.toLowerCase()) {
    case "wav": return "audio/wav";
    case "flac": return "audio/flac";
    case "opus":
    case "ogg": return "audio/ogg";
    case "aac": return "audio/aac";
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
  if (audio.length === 0) throw new Error("Hypit speech returned no audio.");
  const names: string[] = [];
  for (const [index, item] of audio.entries()) {
    const preview = record(item, "speech preview");
    const name = `audio-${index + 1}`;
    const mediaType = typeof preview.mime_type === "string" && preview.mime_type.startsWith("audio/") ? preview.mime_type : fallback;
    if (typeof preview.b64_json === "string" && preview.b64_json !== "") {
      if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(preview.b64_json) || preview.b64_json.length % 4 !== 0) {
        throw new Error("Hypit speech returned invalid Base64 audio.");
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

/** Translate a unified `speech-generation.v1` request into HypiHub's `/audio/speech` body. */
async function speechBody(request: SpeechGenerationRequest, input: HypiHubInputs, card: HypiHubCard): Promise<object> {
  const documented = toolParameters(card);
  const filterByDocumented = documented.size > 0;
  const candidate: Record<string, unknown> = {
    input: request.text,
    response_format: request.format,
    sample_rate: request.sampleRate,
    bitrate: request.bitrate,
    speed: request.speed,
    volume: request.volume !== undefined && request.volume !== 0 ? request.volume : undefined,
    enhance_audio_quality: request.mode === "clone" ? request.enhanceAudio : undefined,
    n: request.mode === "design" ? request.n : undefined,
    guidance_scale: request.mode === "design" ? request.guidanceScale : undefined,
    seed: request.mode === "design" ? request.seed : undefined,
    voice: request.mode === "voice" ? request.voice : undefined,
    voice_description: request.mode === "design"
      ? request.description
      : request.mode === "clone"
        ? request.title
        : undefined,
    language: request.language,
    auto_generate_text: request.mode === "design" ? request.autoGenerateText : undefined,
    visibility: request.mode === "clone" ? "private" : undefined,
  };
  const body: Record<string, unknown> = Object.fromEntries(Object.entries(candidate)
    .filter(([name, value]) => value !== undefined && (!filterByDocumented || name === "input" || documented.has(name))));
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

function bindSpeech(provider: HypiHubProviderContext, capability: Capability<SpeechGenerationRequest>): ProviderEndpoint {
  const { client, models } = provider;
  return bindProviderEndpoint<SpeechGenerationRequest>({
    kind: "direct", id: provider.id, title: provider.title, capability,
    support: signal => provider.support(capability, { endpoint: "audio_speech", tool: { format: "response_format" } }, signal),
    reference: (request, _inputs, signal) => models.reference(capability.id, request.mode, speechUsage(request), undefined, signal),
    async quote(request, _inputs, signal) {
      try {
        const card = await models.require(capability.id, request.mode, "audio_speech", signal);
        return quoteHypiHub(card, speechUsage(request));
      } catch (error) {
        signal.throwIfAborted();
        return hypiHubQuoteFailure(error);
      }
    },
    async run(context) {
      const cooldown = client.submissionCooldown(capability.id);
      if (cooldown !== undefined) return cooldown;
      let card: HypiHubCard;
      let body: object;
      try {
        card = await models.require(capability.id, context.request.mode, "audio_speech", context.signal);
        await verifyOffering(models, card.id, { endpoint: "audio_speech" }, context.signal);
        body = await speechBody(context.request, client.inputs(context), card);
      } catch (error) {
        context.signal.throwIfAborted();
        const deferred = client.deferSubmission(context.invocation, capability.id, error);
        if (deferred !== undefined) return deferred;
        client.clearSubmissionRetry(context.invocation);
        return failed(error, "hypihub-prepare-failed");
      }
      let response;
      try {
        response = await client.response("/audio/speech", context.signal, client.post({ model: card.id, ...body }, context.invocation));
      } catch (error) {
        const deferred = client.deferSubmission(context.invocation, capability.id, error);
        if (deferred !== undefined) return deferred;
        if (rejectedSubmission(error)) {
          client.clearSubmissionRetry(context.invocation);
          return failed(error, "hypihub-submission-rejected");
        }
        throw error;
      }
      client.clearSubmissionRetry(context.invocation);
      return await receiveAudio(client, response, audioMime(context.request.format), context);
    },
  });
}

function soundEffectBody(request: SoundEffectRequest, card: HypiHubCard): object {
  const documented = toolParameters(card);
  const filterByDocumented = documented.size > 0;
  const candidate: Record<string, unknown> = {
    input: request.prompt,
    prompt: request.prompt,
    duration_seconds: request.duration,
    loop: request.loop,
    prompt_influence: request.promptInfluence,
    response_format: request.format,
    seed: request.seed,
  };
  return Object.fromEntries(Object.entries(candidate)
    .filter(([name, value]) => value !== undefined
      && (!filterByDocumented || name === "input" || name === "prompt" || documented.has(name))));
}

function soundEffectUsesAsyncJob(card: HypiHubCard): boolean {
  if (card.specification?.endpoint === "/v1/audio/music") return true;
  return !card.endpoints.has("audio_speech") && card.endpoints.has("audio_music");
}

async function collectAudioJobAssets(
  client: HypiHubClient,
  jobId: string,
  fallbackMime: string,
  writer: ProviderOutputWriter,
  signal: AbortSignal,
): Promise<ProviderCollection> {
  const assets = await client.json(`/jobs/${encodeURIComponent(jobId)}/assets`, signal);
  if (!Array.isArray(assets.items) || assets.items.length === 0) {
    return client.pending(undefined, "waiting for audio job assets");
  }
  const files = assets.items.map((raw, index) => {
    const asset = record(raw, "job asset");
    return { asset, ordinal: typeof asset.ordinal === "number" ? asset.ordinal : index };
  }).filter(({ asset }) => asset.kind === undefined || asset.kind === "audio")
    .sort((first, second) => first.ordinal - second.ordinal);
  if (files.length === 0) throw new Error(`Hypit job ${jobId} has no audio assets.`);
  const names: string[] = [];
  for (const [index, { asset }] of files.entries()) {
    const name = `audio-${index + 1}`;
    const mediaType = typeof asset.mime_type === "string" && asset.mime_type.startsWith("audio/")
      ? asset.mime_type : fallbackMime;
    const bytes = await client.download(asset.url, signal, mediaType);
    const size = typeof asset.bytes === "number" && Number.isSafeInteger(asset.bytes) && asset.bytes > 0
      ? asset.bytes : undefined;
    await writer.writeResource("audio", name, size === undefined ? bytes : { ...bytes, size });
    names.push(name);
  }
  return { status: "complete", values: { audio: { audios: names } } };
}

function bindSoundEffect(provider: HypiHubProviderContext, capability: Capability<SoundEffectRequest>): ProviderEndpoint {
  const { client, models } = provider;
  const usage = (request: SoundEffectRequest): HypiHubUsage => ({
    selectors: request.format === undefined ? {} : { response_format: request.format },
    text: request.prompt,
    ...(request.duration === undefined ? {} : { audioSeconds: request.duration }),
    depends: ["duration", "prompt"],
  });
  const fallbackMime = (request: SoundEffectRequest) => audioMime(request.format);
  return bindProviderEndpoint<SoundEffectRequest>({
    kind: "direct", id: provider.id, title: provider.title, capability,
    support: signal => provider.support(capability, {
      endpoint: "audio_speech",
      fallbackEndpoints: ["audio_music"],
      tool: { format: "response_format" },
    }, signal),
    reference: (request, _inputs, signal) => models.reference(capability.id, undefined, usage(request), undefined, signal),
    async quote(request, _inputs, signal) {
      try {
        const card = await models.require(capability.id, undefined, ["audio_speech", "audio_music"], signal);
        return quoteHypiHub(card, usage(request));
      } catch (error) {
        signal.throwIfAborted();
        return hypiHubQuoteFailure(error);
      }
    },
    async run(context) {
      const cooldown = client.submissionCooldown(capability.id);
      if (cooldown !== undefined) return cooldown;
      let card: HypiHubCard;
      let asyncJob: boolean;
      let body: object;
      try {
        card = await models.require(capability.id, undefined, ["audio_speech", "audio_music"], context.signal);
        asyncJob = soundEffectUsesAsyncJob(card);
        await verifyOffering(models, card.id, { endpoint: asyncJob ? "audio_music" : "audio_speech" }, context.signal);
        body = soundEffectBody(context.request, card);
      } catch (error) {
        context.signal.throwIfAborted();
        const deferred = client.deferSubmission(context.invocation, capability.id, error);
        if (deferred !== undefined) return deferred;
        client.clearSubmissionRetry(context.invocation);
        return failed(error, "hypihub-prepare-failed");
      }
      if (!asyncJob) {
        let response;
        try {
          response = await client.response("/audio/speech", context.signal, client.post({ model: card.id, ...body }, context.invocation));
        } catch (error) {
          const deferred = client.deferSubmission(context.invocation, capability.id, error);
          if (deferred !== undefined) return deferred;
          if (rejectedSubmission(error)) {
            client.clearSubmissionRetry(context.invocation);
            return failed(error, "hypihub-submission-rejected");
          }
          throw error;
        }
        client.clearSubmissionRetry(context.invocation);
        return await receiveAudio(client, response, fallbackMime(context.request), context);
      }
      let job: Record<string, unknown>;
      try {
        job = await client.json(endpointPath("audio_music"), context.signal, client.post({ model: card.id, ...body }, context.invocation));
      } catch (error) {
        const deferred = client.deferSubmission(context.invocation, capability.id, error);
        if (deferred !== undefined) return deferred;
        if (rejectedSubmission(error)) {
          client.clearSubmissionRetry(context.invocation);
          return failed(error, "hypihub-submission-rejected");
        }
        throw error;
      }
      client.clearSubmissionRetry(context.invocation);
      const task = job.id ?? job.job_id;
      if (typeof task !== "string" || task.trim() === "") throw new Error("Hypit audio submission has no job receipt.");
      const startedAt = Date.now();
      await context.checkpointReceipt({ id: task, resume: { startedAt } });
      const rejected = hypiHubJobFailure(job, task);
      if (rejected !== undefined) return { ...failed(rejected, "hypihub-job-failed"), receipt: { id: task, resume: { startedAt } } };
      while (Date.now() - startedAt < client.operationTimeout) {
        context.signal.throwIfAborted();
        const status = await client.json(`/jobs/${encodeURIComponent(task)}`, context.signal);
        if (status.status === "completed" || status.status === "succeeded") {
          const collected = await collectAudioJobAssets(client, task, fallbackMime(context.request), context, context.signal);
          if (collected.status === "complete") return collected;
          if (collected.status === "failed") return collected;
          await delay(collected.retryAfterMs, undefined, { signal: context.signal });
          continue;
        }
        if (status.status === "cancelled" || status.status === "canceled") {
          return failed(new Error("Hypit sound effect job was cancelled."), "hypihub-job-cancelled");
        }
        if (status.status !== "queued" && status.status !== "running" && status.status !== "in_progress") {
          return failed(hypiHubJobFailure(status, task) ?? new HypiHubServiceError("hypihub-job-status",
            "Hypit returned an unrecognized job status."), "hypihub-job-failed");
        }
        await delay(client.interval, undefined, { signal: context.signal });
      }
      return failed(new Error("Hypit sound effect job exceeded its deadline."), "hypihub-job-timeout");
    },
    async recover({ receipt, signal, request, writeResource }) {
      const startedAt = record(receipt.resume, "audio job receipt").startedAt;
      if (typeof startedAt !== "number") throw new Error("Invalid HypiHub sound effect receipt.");
      if (Date.now() - startedAt >= client.operationTimeout) {
        return failed(new Error("Hypit sound effect job exceeded its recovery deadline."), "hypihub-job-timeout");
      }
      try {
        const job = await client.json(`/jobs/${encodeURIComponent(receipt.id)}`, signal);
        if (job.status === "completed" || job.status === "succeeded") {
          return await collectAudioJobAssets(client, receipt.id, fallbackMime(request), { writeResource }, signal);
        }
        if (job.status === "cancelled" || job.status === "canceled") {
          return failed(new Error("Hypit sound effect job was cancelled."), "hypihub-job-cancelled");
        }
        if (job.status === "queued" || job.status === "running" || job.status === "in_progress") {
          return client.pending(undefined, String(job.status));
        }
        return failed(hypiHubJobFailure(job, receipt.id) ?? new HypiHubServiceError("hypihub-job-status",
          "Hypit returned an unrecognized job status."), "hypihub-job-failed");
      } catch (error) {
        signal.throwIfAborted();
        const authorization = client.credentialPending(error);
        if (authorization !== undefined) return authorization;
        if (transient(error) || error instanceof HypiHubHttpError && [404, 408, 429].includes(error.status)) {
          return client.pending(error, "retrying sound effect job");
        }
        return failed(error, "hypihub-job-lookup-failed");
      }
    },
  });
}

async function transcript(value: Record<string, unknown>, language: string | undefined, writer: ProviderOutputWriter): Promise<ProviderOutputs> {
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

function bindTranscription(provider: HypiHubProviderContext, capability: Capability<TranscriptionRequest>): ProviderEndpoint {
  const { client, models } = provider;
  return bindProviderEndpoint<TranscriptionRequest>({
    kind: "direct", id: provider.id, title: provider.title, capability,
    support: signal => provider.support(capability, { endpoint: "transcriptions" }, signal),
    reference: (request, inputs, signal) => models.reference(capability.id, undefined,
      { selectors: {}, audioSeconds: inputs[request.audio.resource]?.durationSeconds, depends: ["audio"] }, undefined, signal),
    async quote(request, inputs, signal) {
      try {
        const card = await models.require(capability.id, undefined, "transcriptions", signal);
        return quoteHypiHub(card, { selectors: {}, audioSeconds: inputs[request.audio.resource]?.durationSeconds, depends: ["audio"] });
      } catch (error) {
        signal.throwIfAborted();
        return hypiHubQuoteFailure(error);
      }
    },
    async run(context) {
      const { request, signal } = context;
      const cooldown = client.submissionCooldown(capability.id);
      if (cooldown !== undefined) return cooldown;
      let card: HypiHubCard;
      let url: string;
      try {
        card = await models.require(capability.id, undefined, "transcriptions", signal);
        await verifyOffering(models, card.id, { endpoint: "transcriptions" }, signal);
        url = await client.inputs(context).url(request.audio);
      } catch (error) {
        signal.throwIfAborted();
        const deferred = client.deferSubmission(context.invocation, capability.id, error);
        if (deferred !== undefined) return deferred;
        client.clearSubmissionRetry(context.invocation);
        return failed(error, "hypihub-prepare-failed");
      }
      let acknowledged = false;
      try {
        const result = await client.json(transcriptionPath, signal, client.post({
          model: card.id, url, response_format: "verbose_json", language: request.language,
          prompt: request.prompt, temperature: request.temperature, diarization: request.diarization,
          min_speakers: request.minSpeakers, max_speakers: request.maxSpeakers,
          timestamp_granularities: ["segment", "word"],
        }, context.invocation), async response => {
          const receipt = transcriptionReceipt(response, client.base);
          if (receipt !== undefined) {
            await context.checkpointReceipt({ id: receipt, resume: { startedAt: Date.now() } });
            acknowledged = true;
          }
        });
        client.clearSubmissionRetry(context.invocation);
        return await transcript(result, request.language, context);
      } catch (error) {
        if (!acknowledged) {
          const deferred = client.deferSubmission(context.invocation, capability.id, error);
          if (deferred !== undefined) return deferred;
          if (rejectedSubmission(error)) {
            client.clearSubmissionRetry(context.invocation);
            return failed(error, "hypihub-submission-rejected");
          }
        }
        throw error;
      }
    },
    async recover({ receipt, signal, request, writeResource }) {
      const startedAt = record(receipt.resume, "transcription receipt").startedAt;
      if (typeof startedAt !== "number") throw new Error("Invalid HypiHub transcription receipt.");
      if (Date.now() - startedAt >= client.operationTimeout) {
        return failed(new Error("Hypit transcription exceeded its recovery deadline."), "hypihub-transcription-timeout");
      }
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
  });
}

/** HypiHub direct-response Endpoints for each Catalog model whose protocol HypiHub's audio & transcription APIs translate. */
export function hypiHubDirect(provider: HypiHubProviderContext, capabilities: readonly Capability[]): ProviderEndpoint[] {
  return capabilities.flatMap((capability): ProviderEndpoint[] => {
    switch (capability.protocol.id) {
      case "speech-generation.v1": return [bindSpeech(provider, capability as Capability<SpeechGenerationRequest>)];
      case "sound-effect.v1": return [bindSoundEffect(provider, capability as Capability<SoundEffectRequest>)];
      case "transcription.v1": return [bindTranscription(provider, capability as Capability<TranscriptionRequest>)];
      default: return [];
    }
  });
}
