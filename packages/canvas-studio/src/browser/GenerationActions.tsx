import { useEffect, useState } from "react";
import { ArrowUp, Coins, LoaderCircle } from "lucide-react";
import type { Money, PriceRate } from "@hypit/execution";
import type { CanvasModel, CanvasQuoteReceipt } from "../protocol.js";
import { fieldLabel } from "./presentation.js";
import { invoke, notify, quote, refreshCatalog, report, requestEpoch, requestedTarget, setTarget, useCanvasSession, type Recipe } from "./session.js";
import { IconButton, Picker, t } from "./ui.js";
import type { Catalog } from "./wiring.js";

function formatNumber(value: number) {
  return new Intl.NumberFormat(navigator.language, { maximumFractionDigits: 2 }).format(value);
}

const unitLabels: Readonly<Record<string, readonly [string, string]>> = {
  second: ["/s", "/秒"], "audio-second": ["/s", "/秒"], image: ["/img", "/张"], request: ["/run", "/次"],
  "1000 characters": ["/1k chars", "/千字"], "1000 utf8-bytes": ["/1k bytes", "/千字节"],
};

/** An amount as its currency reads: ISO currencies through Intl, a service's own unit as a plain number beside a coin. */
function moneyDisplay(money: Money): { readonly coin: boolean; readonly value: string } {
  if (/^[A-Z]{3}$/u.test(money.currency)) {
    return { coin: false, value: new Intl.NumberFormat(navigator.language, { style: "currency", currency: money.currency,
      maximumSignificantDigits: 3 }).format(money.amount) };
  }
  return { coin: true, value: formatNumber(money.amount) };
}

function rateDisplay(rate: PriceRate) {
  const [en, zh] = unitLabels[rate.per] ?? [`/${rate.per}`, `/${rate.per}`];
  const money = moneyDisplay(rate);
  return { ...money, value: money.value + t(en, zh) };
}

function creditsDisplay(receipt: CanvasQuoteReceipt) {
  if (!("quote" in receipt)) {
    return { coin: false, free: false, value: t("Unavailable", "不可用"), detail: receipt.missing.map(item => item.message).join(" ") };
  }
  const { quote } = receipt;
  if (quote.kind === "unavailable") return { coin: false, free: false, value: t("Unpriced", "暂无估价"), detail: quote.reason };
  const notes = quote.notes.join(" ");
  if (quote.kind === "estimate" && quote.cost.length > 0) {
    const first = moneyDisplay(quote.cost[0]!);
    return { ...first, free: quote.cost.every(item => item.amount === 0),
      detail: notes || undefined };
  }
  if (quote.rates.length > 0) {
    return { ...rateDisplay(quote.rates[0]!), free: quote.rates.every(item => item.amount === 0),
      detail: notes || undefined };
  }
  return { coin: false, free: false, value: t("Usage-based", "按用量计费"), detail: notes || undefined };
}

function readinessSummary(receipt: Extract<CanvasQuoteReceipt, { readonly ready: false }>, model?: CanvasModel): string {
  const fields = new Map((model?.authoring ?? []).map(field => [field.name, field]));
  const notes = receipt.missing.map(item => {
    if (item.code === "upstream-pending") return t("Waiting for upstream result", "等待上游生成完成");
    if (item.code === "missing-selection") return t("Select an upstream result first", "请先在上游节点选用结果");
    if (item.code === "missing-input" && item.input) {
      const field = fields.get(item.input);
      const label = field?.label ?? fieldLabel(item.input);
      const isMedia = field?.kind === "resource" || field?.kind === "resources";
      return isMedia ? t(`Add ${label}`, `请先添加「${label}」`) : t(`Enter ${label}`, `请先填写「${label}」`);
    }
    return item.message;
  });
  return [...new Set(notes)].slice(0, 2).join(" · ");
}

type Quote = { key: string; receipt: CanvasQuoteReceipt } | { key: string; issue: string };

export function GenerationActions({ node, catalog, busy, refresh }: {
  node: Recipe;
  catalog: Catalog;
  busy: boolean;
  refresh: () => void;
}) {
  const { targets, epochs } = useCanvasSession();
  const [quoted, setQuoted] = useState<Quote>();
  const [attempt, setAttempt] = useState(0);
  const [working, setWorking] = useState(false);
  const model = catalog.models.find(item => item.id === node.recipe.model);
  const environments = catalog.environments.filter(item =>
    item.capabilities.some(capability => capability.capability === node.recipe.model));
  const listing = (environment?: string) => catalog.environments.find(item => item.id === environment)?.capabilities
    .find(item => item.capability === node.recipe.model)?.endpoints ?? [];
  const target = targets[node.id];
  const chosen = target?.chosen ? target : undefined;
  const listed = listing(target?.environment);
  const endpoints = listed.filter(item => item.support.status !== "unavailable" || item.id === target?.endpoint);
  // The Host announces when this card's request changes; Environment listings arrive with the catalog.
  const reachable = environments.map(item => [item.id, listing(item.id).map(endpoint => [endpoint.id, endpoint.support.status])]);
  const quoteKey = JSON.stringify([node.id, requestEpoch(epochs, node.id), reachable, chosen?.environment, chosen?.endpoint, attempt]);
  const charge = quoted?.key === quoteKey ? quoted : undefined;
  const receipt = charge && "receipt" in charge ? charge.receipt : undefined;
  const readyReceipt = receipt?.ready ? receipt : undefined;
  const mayQuote = environments.length > 0 && !busy && !working && model !== undefined;

  useEffect(() => { void refreshCatalog().catch(report); }, []);
  useEffect(() => {
    if (!mayQuote || quoteKey === charge?.key) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void quote({ node: node.id, ...requestedTarget(node.id) }, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        setQuoted({ key: quoteKey, receipt: result });
        if ("quote" in result) setTarget(node.id, { environment: result.quote.environment, endpoint: result.quote.endpoint, chosen: chosen !== undefined });
      }).catch(error => {
        if (!controller.signal.aborted) setQuoted({ key: quoteKey, issue: error instanceof Error ? error.message : String(error) });
      });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [mayQuote, charge?.key, quoteKey, node.id, chosen]);

  function choose(environment: string, endpoint?: string) {
    const options = listing(environment);
    const picked = options.find(item => item.id === endpoint) ?? options.find(item => item.support.status !== "unavailable") ?? options[0];
    if (picked !== undefined) setTarget(node.id, { environment, endpoint: picked.id, chosen: true });
  }

  async function submit(current: Extract<CanvasQuoteReceipt, { readonly ready: true }>) {
    setWorking(true);
    try {
      const result = await invoke({ node: node.id, environment: current.quote.environment,
        endpoint: current.quote.endpoint, expectedRevision: current.revision });
      if (result.admission !== "accepted") notify("issue" in result ? result.issue : fieldLabel(result.admission), true);
    } catch { /* The session publishes the request error. */ }
    finally { setWorking(false); refresh(); }
  }

  const issue = charge && "issue" in charge ? charge.issue : undefined;
  const priced = receipt ? creditsDisplay(receipt) : undefined;
  const readinessHint = receipt && !receipt.ready ? readinessSummary(receipt, model) : undefined;
  const fallbackText = environments.length === 0 ? t("No target", "无执行目标")
    : issue ? t("Quote failed", "报价失败")
    : busy ? t("Saving…", "保存中…")
    : t("Quoting…", "报价中…");
  const tooltip = issue ?? priced?.detail;
  const submitLabel = working ? t("Submitting…", "提交中…")
    : readinessHint
      ?? (readyReceipt && readyReceipt.submission === "unpriced"
        ? t("Generate without estimate", "未估价生成")
        : t("Generate", "生成"));

  return <>
    <div className="generation-run-controls">
      {environments.length > 1 && target && <Picker label={t("Execution Environment", "执行环境")} value={target.environment} disabled={busy || working}
        options={environments.map(item => ({ value: item.id, label: item.id }))}
        onChange={id => choose(id)}/>}
      {endpoints.length > 1 && target && <Picker label={t("Endpoint", "执行端点")} value={target.endpoint} disabled={busy || working}
        options={endpoints.map(item => ({ value: item.id, label: item.title }))}
        onChange={id => choose(target.environment, id)}/>}
      <span className={`generation-cost${priced?.coin ? " is-credits" : ""}`} role="status" title={tooltip || undefined}>
        {priced?.coin && <Coins size={13} aria-hidden="true"/>}
        <span>{priced === undefined ? fallbackText : priced.free ? t("Free", "免费") : priced.value}</span>
      </span>
      <IconButton className="button primary generation-submit" label={submitLabel} disabled={busy || working || !readyReceipt}
        onClick={() => { if (readyReceipt) void submit(readyReceipt); }}>
        {working ? <LoaderCircle size={15} className="spinning"/> : <ArrowUp size={16}/>}
      </IconButton>
    </div>
    {issue && <div className="generation-quote-issue">
      <span>{issue}</span>
      <button type="button" onClick={() => { setAttempt(value => value + 1); void refreshCatalog().catch(report); }}>
        {t("Retry quote", "重试报价")}
      </button>
    </div>}
  </>;
}
