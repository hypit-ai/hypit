import { bindingValues, modelId, type CanvasDocument } from "@hypit/canvas";
import { useEffect, useState } from "react";
import { ArrowUp, Coins, Square } from "lucide-react";
import type { CanvasQuoteReceipt } from "../protocol.js";
import { fieldLabel } from "./presentation.js";
import type { RunEntries } from "./RunHistory.js";
import { cancel, invoke, notify, quote, refreshCatalog, report, RequestError, type Recipe } from "./session.js";
import { IconButton, Picker, t } from "./ui.js";
import type { Catalog } from "./wiring.js";

function creditsDisplay({ quote }: CanvasQuoteReceipt) {
  if (quote.kind === "estimate") {
    const formatted = new Intl.NumberFormat(navigator.language, { maximumFractionDigits: 2 }).format(quote.estimatedCredits);
    return { kind: "credits" as const, value: formatted, free: quote.estimatedCredits === 0 };
  }
  if (quote.kind === "pricing") {
    return { kind: "text" as const, value: t("Needs", "估价缺少") + " " + quote.missing.map(fieldLabel).join(", ") };
  }
  return { kind: "text" as const, value: t("Unpriced", "暂无估价"), detail: quote.reason };
}

const recipeIssues = new Set(["invalid-request", "invalid-input", "missing-selection", "upstream-pending", "input-unavailable"]);
type Quote = { key: string; receipt: CanvasQuoteReceipt } | { key: string; issue: string; needsInput: boolean };

export function GenerationActions({ node, board, catalog, revision, busy, run, awaitingRun, refresh }: {
  node: Recipe;
  board: CanvasDocument;
  catalog: Catalog;
  revision: string;
  busy: boolean;
  run: RunEntries[number] | undefined;
  awaitingRun: boolean;
  refresh: () => void;
}) {
  const [target, setTarget] = useState<{ environment: string; endpoint: string }>();
  const [quoted, setQuoted] = useState<Quote>();
  const [attempt, setAttempt] = useState(0);
  const [working, setWorking] = useState(false);
  const environments = catalog.environments.filter(item =>
    item.capabilities.some(capability => capability.capability === modelId(node.recipe.model)));
  const environment = environments.find(item => item.id === target?.environment)
    ?? (environments.length === 1 ? environments[0] : undefined);
  const endpoints = environment?.capabilities.find(item => item.capability === modelId(node.recipe.model))?.endpoints ?? [];
  const endpoint = endpoints.find(id => target?.environment === environment?.id && id === target?.endpoint)
    ?? (endpoints.length === 1 ? endpoints[0] : undefined);
  const environmentId = environment?.id;
  const upstream = Object.values(node.recipe.inputs).flatMap(bindingValues).flatMap(value => {
    if (!("from" in value)) return [];
    const source = board.nodes.find(item => item.id === value.from.node);
    return [source && "recipe" in source ? board.results[source.id]?.current : source?.media];
  });
  const quoteKey = environmentId && endpoint ? JSON.stringify([node.id, node.recipe, upstream, catalog.media, environmentId, endpoint, attempt]) : undefined;
  const charge = quoted?.key === quoteKey ? quoted : undefined;
  const receipt = charge && "receipt" in charge ? charge.receipt : undefined;
  const cancellation = run && "observation" in run ? run.observation?.cancellation : undefined;
  const cancelling = cancellation === "requested" || cancellation === "accepted" || cancellation === "confirmed";
  const mayQuote = quoteKey !== undefined && !busy && !working
    && catalog.models.some(model => model.id === modelId(node.recipe.model));

  useEffect(() => { void refreshCatalog().catch(report); }, []);
  useEffect(() => {
    if (!mayQuote || quoteKey === charge?.key) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const request = { node: node.id, environment: environmentId!, endpoint: endpoint!, expectedRevision: revision };
      void quote(request, controller.signal).then(result => {
        if (!controller.signal.aborted) setQuoted({ key: quoteKey!, receipt: result });
      }).catch(error => {
        if (!controller.signal.aborted) setQuoted({ key: quoteKey!, issue: error instanceof Error ? error.message : String(error),
          needsInput: error instanceof RequestError && error.code !== undefined && recipeIssues.has(error.code) });
      });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [mayQuote, charge?.key, quoteKey, node.id, revision, environmentId, endpoint]);

  async function submit(current: CanvasQuoteReceipt) {
    setWorking(true);
    try {
      const result = await invoke({ node: node.id, environment: current.quote.environment,
        endpoint: current.quote.endpoint, expectedRevision: current.revision, basis: current.basis });
      if (result.admission !== "accepted") notify("issue" in result ? result.issue : fieldLabel(result.admission), true);
    } catch { /* The session publishes the request error. */ }
    finally { setWorking(false); refresh(); }
  }

  async function cancelRun() {
    if (!run) return;
    setWorking(true);
    try {
      const result = await cancel(node.id, run.address);
      if (result.cancellation === "unsupported") notify(t("The execution target cannot cancel this run.", "这个执行目标无法取消该任务。"), true);
      if (result.cancellation === "too-late") notify(t("The result is already being saved.", "任务已进入结果保存阶段。"));
      if (result.cancellation === "failed") notify(t("The cancellation request failed.", "取消请求失败。"), true);
    } catch (error) { report(error); }
    finally { setWorking(false); refresh(); }
  }

  const issue = charge && "issue" in charge ? charge.issue : undefined;
  const needsInput = charge && "needsInput" in charge && charge.needsInput;
  const priced = receipt ? creditsDisplay(receipt) : undefined;
  const fallbackText = environments.length === 0 ? t("No target", "无执行目标")
    : environment === undefined ? t("Choose environment", "选环境")
    : endpoint === undefined ? t("Choose endpoint", "选端点")
    : needsInput ? t("Incomplete", "待补全")
    : issue ? t("Quote failed", "报价失败")
    : busy ? t("Saving…", "保存中…")
    : t("Quoting…", "报价中…");
  const tooltip = [issue ?? (priced && "detail" in priced ? priced.detail : undefined), endpoint].filter(Boolean).join(" · ");
  const submitLabel = receipt && receipt.submission === "unpriced"
    ? t("Generate without estimate", "未估价生成") : t("Generate", "生成");

  return <>
    <div className="generation-run-controls">
      {environments.length > 1 && <Picker label={t("Execution Environment", "执行环境")} value={environmentId ?? ""} disabled={busy || working}
        options={[{ value: "", label: t("Choose environment", "选择环境") }, ...environments.map(item => ({ value: item.id, label: item.id }))]}
        onChange={id => setTarget({ environment: id, endpoint: "" })}/>}
      {endpoints.length > 1 && <Picker label={t("Endpoint", "执行端点")} value={endpoint ?? ""} disabled={busy || working}
        options={[{ value: "", label: t("Choose endpoint", "选择端点") }, ...endpoints.map(id => ({ value: id, label: id }))]}
        onChange={id => setTarget({ environment: environmentId!, endpoint: id })}/>}
      {(run || awaitingRun) && <div className="generation-active-pill" role="status">
        <span>{run ? cancelling ? t("Cancelling…", "取消中…") : fieldLabel(run.phase) : t("Saving…", "保存中…")}</span>
        {run && <button type="button" className="generation-cancel-mini" aria-label={t("Cancel run", "取消生成")} title={t("Cancel run", "取消生成")}
          disabled={working || cancelling} onClick={() => void cancelRun()}><Square size={10}/></button>}
      </div>}
      <span className={`generation-cost${priced?.kind === "credits" ? " is-credits" : ""}`} role="status" title={tooltip || undefined}>
        {priced?.kind === "credits"
          ? <><Coins size={13} aria-hidden="true"/><span>{priced.free ? t("Free", "0") : priced.value}</span></>
          : <span>{priced ? priced.value : fallbackText}</span>}
      </span>
      <IconButton className="button primary generation-submit" label={submitLabel} disabled={busy || working || !receipt}
        onClick={() => { if (receipt) void submit(receipt); }}><ArrowUp size={16}/></IconButton>
    </div>
    {issue && <div className={`generation-quote-issue${needsInput ? " needs-input" : ""}`}>
      <span>{issue}</span>
      {!needsInput && <button type="button" onClick={() => { setAttempt(value => value + 1); void refreshCatalog().catch(report); }}>
        {t("Retry quote", "重试报价")}
      </button>}
    </div>}
  </>;
}
