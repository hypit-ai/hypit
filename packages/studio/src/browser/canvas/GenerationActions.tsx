import { useEffect, useState } from "react";
import { ArrowUp, Coins, LoaderCircle, LogIn } from "lucide-react";
import type { Money, PriceRate } from "@hypit/execution";
import type { CanvasModel, CanvasQuoteReceipt } from "@hypit/canvas/session/protocol";
import { matchingByokOverride, useCanvasAppContext } from "./appContext.js";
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

/** The price in the currency the Endpoint bills the account in: an amount, or a rate per unit. No price, no display. */
function priceDisplay(receipt: CanvasQuoteReceipt) {
  const { quote } = receipt;
  if (quote === undefined) return undefined;
  if (quote.kind === "estimate" && quote.cost.length > 0) {
    return { ...moneyDisplay(quote.cost[0]!), free: quote.cost.every(item => item.amount === 0) };
  }
  if (quote.kind === "rates" && quote.rates.length > 0) {
    return { ...rateDisplay(quote.rates[0]!), free: quote.rates.every(item => item.amount === 0) };
  }
  return undefined;
}

function readinessSummary(receipt: CanvasQuoteReceipt, model?: CanvasModel): string {
  const fields = new Map((model?.authoring ?? []).map(field => [field.name, field]));
  const notes = receipt.needs.map(item => {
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

/** Media assets this card names; a quote stands on them, so their availability joins its key. */
function referencedMedia(node: Recipe): readonly string[] {
  const paths = new Set<string>();
  const walk = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    const media = (value as { media?: unknown }).media;
    if (media !== null && typeof media === "object" && typeof (media as { path?: unknown }).path === "string") {
      paths.add((media as { path: string }).path);
      return;
    }
    const items = (value as { items?: unknown }).items;
    if (Array.isArray(items)) for (const item of items) walk(item);
  };
  for (const value of Object.values(node.recipe.inputs)) walk(value);
  return [...paths].sort();
}

/** Detailed tooltip explaining unit rates, allowance notes, and current credit balance. */
function priceTooltip(receipt: CanvasQuoteReceipt, balanceCredits?: number): string | undefined {
  const { quote } = receipt;
  if (quote === undefined || quote.kind === "unavailable") return undefined;
  const parts: string[] = [];
  if (quote.kind === "estimate") {
    if (quote.rates.length > 0) parts.push(`${t("Rate", "单价")}: ${rateDisplay(quote.rates[0]!).value}`);
    if (quote.cost.length > 1) parts.push(`≈ ${moneyDisplay(quote.cost[1]!).value}`);
  } else if (quote.kind === "rates" && quote.depends.length > 0) {
    parts.push(`${t("Depends on", "计费依据")}: ${quote.depends.join(", ")}`);
  }
  for (const note of quote.notes) parts.push(note);
  if (balanceCredits !== undefined && Number.isFinite(balanceCredits)) {
    parts.push(`${t("Balance", "当前余额")}: ${formatNumber(balanceCredits)}`);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function GenerationActions({ node, catalog, busy, refresh, onNeeds }: {
  node: Recipe;
  catalog: Catalog;
  busy: boolean;
  refresh: () => void;
  onNeeds?: (fields: readonly string[]) => void;
}) {
  const { targets, epochs } = useCanvasSession();
  const { account, byok, onSignIn } = useCanvasAppContext();
  const [quoted, setQuoted] = useState<Quote>();
  const [working, setWorking] = useState(false);
  const model = catalog.models.find(item => item.id === node.recipe.model);
  const byokOverride = matchingByokOverride(byok, node.recipe.model);
  const signedIn = account === undefined || account.status === "signed-in" || account.status === "needs-refresh";
  const signInRequired = !signedIn && byokOverride === undefined;
  const showHypitPricing = signedIn && byokOverride === undefined;
  const environments = catalog.environments.filter(item =>
    item.capabilities.some(capability => capability.capability === node.recipe.model));
  const listing = (environment?: string) => catalog.environments.find(item => item.id === environment)?.capabilities
    .find(item => item.capability === node.recipe.model)?.endpoints ?? [];
  const target = targets[node.id];
  const chosen = target?.chosen ? target : undefined;
  const listed = listing(target?.environment);
  const endpoints = listed.filter(item => item.support.status !== "unavailable" || item.id === target?.endpoint);
  // The Host announces when this card's request changes; Environment listings and Media availability arrive with the catalog.
  const reachable = environments.map(item => [item.id, listing(item.id).map(endpoint => [endpoint.id, endpoint.support.status])]);
  const availability = new Map(catalog.media.entries.map(entry => [entry.reference.path, entry.state]));
  const media = referencedMedia(node).map(path => [path, availability.get(path) ?? "absent"]);
  const quoteKey = JSON.stringify([node.id, requestEpoch(epochs, node.id), reachable, chosen?.environment, chosen?.endpoint, media, account?.status]);
  const charge = quoted?.key === quoteKey ? quoted : undefined;
  const receipt = charge && "receipt" in charge ? charge.receipt : undefined;
  const submittable = receipt !== undefined && receipt.needs.length === 0 && receipt.target !== undefined;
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

  async function submit(current: CanvasQuoteReceipt) {
    if (current.target === undefined) return;
    setWorking(true);
    try {
      const result = await invoke({ node: node.id, environment: current.target.environment,
        endpoint: current.target.endpoint, expectedRevision: current.revision });
      if (result.admission !== "accepted") notify("issue" in result ? result.issue : fieldLabel(result.admission), true);
    } catch { /* The session publishes the request error. */ }
    finally { setWorking(false); refresh(); }
  }

  const priced = showHypitPricing && receipt ? priceDisplay(receipt) : undefined;
  const pricingHint = showHypitPricing && receipt ? priceTooltip(receipt, account?.balance?.credits) : undefined;
  const readinessHint = receipt !== undefined && receipt.needs.length > 0 ? readinessSummary(receipt, model) : undefined;
  const statusText = environments.length === 0 ? t("No target", "无执行目标")
    : busy ? t("Saving…", "保存中…")
    : showHypitPricing && receipt === undefined ? t("Quoting…", "报价中…") : undefined;
  const submitLabel = working ? t("Submitting…", "提交中…") : t("Generate", "生成");
  useEffect(() => {
    onNeeds?.(receipt?.needs.flatMap(item => item.input === undefined ? [] : [item.input]) ?? []);
  }, [receipt, onNeeds]);

  return <>
    <div className="generation-run-controls">
      {environments.length > 1 && target && <Picker label={t("Execution Environment", "执行环境")} value={target.environment} disabled={busy || working}
        options={environments.map(item => ({ value: item.id, label: item.id }))}
        onChange={id => choose(id)}/>}
      {endpoints.length > 1 && target && <Picker label={t("Endpoint", "执行端点")} value={target.endpoint} disabled={busy || working}
        options={endpoints.map(item => ({ value: item.id, label: item.title }))}
        onChange={id => choose(target.environment, id)}/>}
      {byokOverride && (
        <span className="generation-byok-pill" title={`${byokOverride.label} (${byokOverride.provider})`}>BYOK</span>
      )}
      {priced !== undefined && <span className={`generation-cost${priced.coin ? " is-credits" : ""}`} role="status" title={pricingHint}>
        {priced.coin && <Coins size={13} aria-hidden="true"/>}
        <span>{priced.free ? t("Free", "免费") : priced.value}</span>
      </span>}
      {(readinessHint !== undefined || statusText !== undefined)
        && <span className="generation-needs" title={readinessHint}>{readinessHint ?? statusText}</span>}
      {signInRequired && onSignIn ? (
        <button
          type="button"
          className="button primary generation-signin-submit"
          disabled={busy || working}
          onClick={onSignIn}
          title={t("Sign in to Hypit to run AI generation", "登录 Hypit 账号以开始 AI 生成")}
        >
          <LogIn size={13} aria-hidden="true" />
          <span>{t("Sign in to generate", "登录并生成")}</span>
        </button>
      ) : (
        <IconButton className="button primary generation-submit" label={submitLabel} disabled={busy || working || !submittable}
          onClick={() => { if (submittable) void submit(receipt!); }}>
          {working ? <LoaderCircle size={15} className="spinning"/> : <ArrowUp size={16}/>}
        </IconButton>
      )}
    </div>
  </>;
}
