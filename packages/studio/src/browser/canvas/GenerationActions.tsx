import { useEffect, useState } from "react";
import { ArrowUp, Coins, LoaderCircle, LogIn } from "lucide-react";
import type { EndpointQuote, Money, PriceRate } from "@hypit/execution";
import type { CanvasQuoteReceipt } from "@hypit/canvas/session/protocol";
import { getActiveLocale, useT } from "../shared/i18n.js";
import { useCanvasAppContext } from "./appContext.js";
import { canvasT, useCanvasT, type CanvasMessageKey } from "./i18n.js";
import { fieldLabel } from "./presentation.js";
import { canInvoke, requestEpoch, useCanvasSession, useCanvasSessionClient, type Recipe } from "./session.js";
import { IconButton } from "./ui.js";
import type { CanvasBoardCatalog as Catalog } from "@hypit/canvas/board";

function formatNumber(value: number) {
  return new Intl.NumberFormat(getActiveLocale(), { maximumFractionDigits: 4 }).format(value);
}

const unitLabelKeys: Readonly<Record<string, CanvasMessageKey>> = {
  second: "pricing.unit.second",
  "audio-second": "pricing.unit.second",
  image: "pricing.unit.image",
  request: "pricing.unit.request",
  "1000 characters": "pricing.unit.1kChars",
  "1000 utf8-bytes": "pricing.unit.1kBytes",
};

/** An amount as its currency reads: ISO currencies through Intl, a service's own unit as a plain number beside a coin. */
function moneyDisplay(money: Money): { readonly coin: boolean; readonly value: string } {
  if (/^[A-Z]{3}$/u.test(money.currency)) {
    return { coin: false, value: new Intl.NumberFormat(getActiveLocale(), { style: "currency", currency: money.currency,
      maximumSignificantDigits: 3 }).format(money.amount) };
  }
  return { coin: true, value: formatNumber(money.amount) };
}

function rateDisplay(rate: PriceRate) {
  const unitKey = unitLabelKeys[rate.per];
  const unit = unitKey !== undefined ? canvasT(unitKey) : `/${rate.per}`;
  const money = moneyDisplay(rate);
  return { ...money, value: money.value + unit };
}

type AccountQuote = Exclude<EndpointQuote, { kind: "unavailable" }>;

/** Show only the amount or unit rate quoted for this account. */
function priceDisplay(quote: AccountQuote) {
  if (quote.kind === "estimate" && quote.cost.length > 0) {
    return { ...moneyDisplay(quote.cost[0]!), free: quote.cost.every(item => item.amount === 0) };
  }
  if (quote.kind === "rates" && quote.rates.length > 0) {
    // A zero unit rate can still carry a base charge.
    return { ...rateDisplay(quote.rates[0]!), free: false };
  }
  return undefined;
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
function priceTooltip(quote: AccountQuote, balanceCredits?: number): string | undefined {
  const parts: string[] = [];
  if (quote.kind === "estimate") {
    if (quote.rates.length > 0) parts.push(`${canvasT("pricing.rate")}: ${rateDisplay(quote.rates[0]!).value}`);
    if (quote.cost.length > 1) parts.push(`≈ ${moneyDisplay(quote.cost[1]!).value}`);
  } else if (quote.kind === "rates" && quote.depends.length > 0) {
    parts.push(`${canvasT("pricing.dependsOn")}: ${quote.depends.join(", ")}`);
  }
  for (const note of quote.notes) parts.push(note);
  if (balanceCredits !== undefined && Number.isFinite(balanceCredits)) {
    parts.push(`${canvasT("pricing.balance")}: ${formatNumber(balanceCredits)}`);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function GenerationActions({ node, catalog, busy, refresh }: {
  node: Recipe;
  catalog: Catalog;
  busy: boolean;
  refresh: () => void;
}) {
  const t = useCanvasT();
  const appT = useT();
  const session = useCanvasSessionClient();
  const { epochs } = useCanvasSession();
  const { account, onSignIn } = useCanvasAppContext();
  const [quoted, setQuoted] = useState<Quote>();
  const [working, setWorking] = useState(false);
  // Keep the visible price bound to the same account and deployment that produced it.
  const listings = catalog.environments.flatMap(environment => {
    const entry = environment.capabilities.find(item => item.capability === node.recipe.model);
    return entry ? [{ environment: environment.id, ...entry }] : [];
  });
  const current = listings.find(item => item.defaultEndpoint !== undefined);
  const endpoint = current?.endpoints.find(item => item.id === current.defaultEndpoint);
  const availability = new Map(catalog.media.entries.map(entry => [entry.reference.path, entry.state]));
  const media = referencedMedia(node).map(path => [path, availability.get(path) ?? "absent"]);
  const quoteKey = JSON.stringify([node.id, requestEpoch(epochs, node.id), listings, media,
    endpoint?.billing === "host" ? [account?.status, account?.profile?.id, account?.expiresAt, account?.balance?.updatedAt] : null]);
  const charge = quoted?.key === quoteKey ? quoted : undefined;
  const receipt = charge && "receipt" in charge ? charge.receipt : undefined;
  const submittable = canInvoke(receipt);
  const mayQuote = !busy && !working;
  const result = receipt?.quote;
  const hostLogin = result
    ? result.billing === "host" && result.kind === "unavailable" && result.action === "sign-in"
    : endpoint?.billing === "host" && endpoint.support.status === "unknown" && endpoint.support.action === "sign-in";
  const issue = charge && "issue" in charge ? charge.issue
    : result?.kind === "unavailable" ? result.reason : receipt?.needs[0]?.message;

  useEffect(() => { void session.refreshCatalog().catch(session.report); }, [session]);
  useEffect(() => {
    if (!mayQuote || quoteKey === charge?.key) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void session.quote({ node: node.id }, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        setQuoted({ key: quoteKey, receipt: result });
      }).catch(error => {
        if (!controller.signal.aborted) setQuoted({ key: quoteKey, issue: error instanceof Error ? error.message : String(error) });
      });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [session, mayQuote, charge?.key, quoteKey, node.id]);

  async function submit(current: CanvasQuoteReceipt) {
    setWorking(true);
    try {
      const result = await session.invoke(node.id, current);
      if (result.admission !== "accepted") session.notify("issue" in result ? result.issue : fieldLabel(result.admission), true);
    } catch { /* The session publishes the request error. */ }
    finally { setQuoted(undefined); setWorking(false); refresh(); }
  }

  const offer = result?.kind === "unavailable" ? undefined : result;
  // Credit pricing and balance are displayed only on the official host channel (HypiHub).
  const officialOffer = offer?.billing === "host" ? offer : undefined;
  const priced = officialOffer && priceDisplay(officialOffer);
  const pricingHint = officialOffer && priceTooltip(officialOffer, account?.balance?.credits);
  const signIn = hostLogin ? onSignIn : undefined;
  const submitLabel = working ? t("actions.submitting") : t("actions.generate");
  const showPriceUnavailable = !hostLogin && issue
    && (endpoint?.billing !== "provider")
    && (result?.kind === "unavailable" || !receipt || !listings.length || !endpoint);

  return (
    <div className="generation-run-controls">
      {showPriceUnavailable && (
        <button type="button" className="generation-cost generation-price-error" title={issue}
          onClick={() => { session.notify(issue, true); setQuoted(undefined); void session.refreshCatalog().catch(session.report); }}>
          {t("pricing.unavailable")}
        </button>
      )}
      {priced !== undefined && <span className={`generation-cost${priced.coin ? " is-credits" : ""}`} role="status" title={pricingHint}>
        {priced.coin && <Coins size={13} aria-hidden="true"/>}
        <span>{priced.free ? t("pricing.free") : priced.value}</span>
      </span>}
      <IconButton className="button primary generation-submit"
        label={signIn ? appT("account.signInButton") : issue ?? submitLabel}
        disabled={busy || working || (!signIn && !submittable)}
        onClick={signIn ?? (() => { if (submittable && receipt) void submit(receipt); })}>
        {working ? <LoaderCircle size={15} className="spinning" aria-hidden="true"/>
          : signIn ? <LogIn size={16} aria-hidden="true"/> : <ArrowUp size={16} aria-hidden="true"/>}
      </IconButton>
    </div>
  );
}
