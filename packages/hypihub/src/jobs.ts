import type { JsonValue, QuoteInputs } from "@hypit/execution";
import type { Capability } from "@hypit/execution/model";
import type { JobCapabilityHandler } from "@hypit/execution/backend";
import {
  endpointPath, requireOffering, verifyOffering,
  type ApiEndpoint, type HypiHubCard, type ResolvedOffering, type Selection,
} from "./catalog.js";
import { failed, type HypiHubInputs } from "./client.js";
import { hypiHubJobFailure } from "./errors.js";
import { quoteHypiHub, type HypiHubUsage } from "./pricing.js";
import { hypiHubQuoteFailure, type HypiHubContext } from "./context.js";
import { serializeWireFields, type WireFieldSpec } from "./support.js";
import {
  checkJobDeadline, collectHypiHubJobAssets, dispatchHypiHubRequest, handleHypiHubJobPollError,
  interpretHypiHubJobPoll, isJobComplete, jobPath, prepareHypiHubSubmission,
  type OrderedJobAsset,
} from "./dispatch.js";

export type JobRoute<Request extends JsonValue> = {
  readonly capability: Capability<Request>;
  readonly output: "image" | "video" | "audio";
  /** Declarative mapping shared between `tool_variants` restrictions and wire body serialization. */
  readonly wireFields?: readonly WireFieldSpec<Request & Readonly<Record<string, unknown>>>[];
  mode?(request: Request): string;
  select(request: Request, card?: HypiHubCard): Selection;
  body(request: Request, input: HypiHubInputs, card: HypiHubCard, offering: ResolvedOffering): Promise<object>;
  mime(request: Request): string;
  /** Optional ordered Publication resource names derived from ordinal-sorted job assets and request metadata. */
  assetNames?(request: Request, assets: readonly OrderedJobAsset[]): readonly string[];
  /** Optional custom Publication output value built from the collected resource names and job assets. */
  resultValue?(
    names: readonly string[],
    request: Request,
    assets: readonly OrderedJobAsset[],
    signal: AbortSignal,
  ): Promise<JsonValue> | JsonValue;
  /** What the request meters under HypiHub's rate card. */
  usage(request: Request, inputs: QuoteInputs): HypiHubUsage;
};

export function bindHypiHubJob<Request extends JsonValue>(hub: HypiHubContext, route: JobRoute<Request>): JobCapabilityHandler<Request> {
  const { client, models } = hub;
  const defaultApiEndpoint: ApiEndpoint = route.output === "video"
    ? "videos"
    : route.output === "audio"
      ? "audio_music"
      : "images";
  const selectionFor = (request: Request, card: HypiHubCard): Selection => {
    const base = route.select(request, card);
    if (base.variant !== undefined || base.toolParams !== undefined || route.wireFields === undefined) return base;
    return {
      ...base,
      toolParams: serializeWireFields(request as Request & Readonly<Record<string, unknown>>, card, route.wireFields),
    };
  };
  const prepare = async (request: Request, signal: AbortSignal) => {
    const initialEndpoint = route.select(request).endpoint;
    const card = await models.require(route.capability.id, route.mode?.(request), initialEndpoint, signal);
    const selection = selectionFor(request, card);
    return { selection, card, offering: requireOffering(card, selection) };
  };
  return {
    kind: "job", capability: route.capability,
    support: signal => hub.support(route.capability, {
      endpoint: defaultApiEndpoint,
      ...(route.wireFields === undefined ? {} : { wireFields: route.wireFields as readonly WireFieldSpec[] }),
    }, signal),
    reference: (request, inputs, signal) => models.reference(
      route.capability.id,
      route.mode?.(request),
      route.usage(request, inputs),
      card => selectionFor(request, card),
      signal,
    ),
    async quote(request, inputs, signal) {
      try {
        const { offering } = await prepare(request, signal);
        return quoteHypiHub(offering, route.usage(request, inputs));
      } catch (error) {
        signal.throwIfAborted();
        return hypiHubQuoteFailure(error);
      }
    },
    async submit(context) {
      const prepared = await prepareHypiHubSubmission(client, route.capability.id, context.invocation, context.signal, async () => {
        const { selection, card, offering } = await prepare(context.request, context.signal);
        await verifyOffering(models, card.id, selection, context.signal, offering);
        return {
          path: endpointPath(selection.endpoint),
          body: {
            model: card.id,
            ...(offering.member ? { model_operation: offering.member.operation } : {}),
            ...await route.body(context.request, client.inputs(context), card, offering),
          },
        };
      });
      if (!prepared.ok) return prepared.result;

      const sent = await dispatchHypiHubRequest(client, route.capability.id, context.invocation, () =>
        client.json(prepared.value.path, context.signal, client.post(prepared.value.body, context.invocation)),
      );
      if (!sent.ok) return sent.result;

      const job = sent.value;
      const task = job.id ?? job.job_id;
      if (typeof task !== "string" || task.trim() === "") throw new Error("Hypit submission has no job receipt.");
      const receipt = { id: task, resume: { startedAt: Date.now() } };
      const rejected = hypiHubJobFailure(job, receipt.id);
      if (rejected !== undefined) return { ...failed(rejected, "hypihub-job-failed"), receipt };
      return isJobComplete(job.status) ? { status: "ready", receipt } : { ...client.pending(undefined, "submitted"), receipt };
    },
    async poll({ receipt, signal }) {
      const expired = checkJobDeadline(
        client,
        receipt,
        "job receipt",
        "hypihub-job-timeout",
        "Hypit job exceeded its deadline. Check its receipt for the remote outcome.",
      );
      if (expired !== undefined) return expired;
      try {
        const job = await client.json(jobPath(receipt.id), signal);
        return interpretHypiHubJobPoll(client, job, receipt.id);
      } catch (error) {
        return handleHypiHubJobPollError(client, error, signal, "retrying job status");
      }
    },
    async collect({ receipt, request, signal, writeResource }) {
      const expired = checkJobDeadline(
        client,
        receipt,
        "job receipt",
        "hypihub-job-timeout",
        "Hypit job exceeded its deadline. Check its receipt for the remote outcome.",
      );
      if (expired !== undefined) return expired;
      return await collectHypiHubJobAssets({
        client,
        jobId: receipt.id,
        output: route.output,
        fallbackMime: route.mime(request),
        writer: { writeResource },
        signal,
        ...(route.assetNames === undefined ? {} : { assetNames: assets => route.assetNames!(request, assets) }),
        ...(route.resultValue === undefined ? {} : { resultValue: (names, assets) => route.resultValue!(names, request, assets, signal) }),
      });
    },
  };
}
