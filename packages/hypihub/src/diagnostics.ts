import type { ExecutionFinding } from "@hypit/execution";
import type { CapabilityHandler } from "@hypit/execution/backend";
import type { HypiHubClient } from "./client.js";

export async function diagnoseHypiHub(
  client: HypiHubClient, handlers: readonly CapabilityHandler[], capabilities: readonly string[], signal: AbortSignal,
): Promise<readonly ExecutionFinding[]> {
  let access;
  try { access = await client.inspectAccess(); }
  catch {
    return [{ severity: "error", code: "credential-unreadable", message: "Could not read the selected Hypit credential." }];
  }
  if (access === undefined) {
    return [{ severity: "warning", code: "credential-unchecked", message: "The credential source does not expose a read-only check." }];
  }
  if (access.status !== "connected") {
    const facts = {
      disconnected: ["credential-missing", "Connect the Hypit account."],
      "needs-refresh": ["credential-needs-refresh", "The Hypit credential needs renewal."],
      reconnect: ["credential-needs-reconnect", "Connect the Hypit account again."],
    } as const;
    const [code, issue] = facts[access.status];
    return [{ severity: access.status === "needs-refresh" ? "warning" : "error", code,
      message: `${issue} Account catalogue check skipped.` }];
  }
  const findings: ExecutionFinding[] = [{ severity: "info", code: "credential-accepted", message: "Hypit account is connected." }];
  const selected = new Set(capabilities);
  for (const handler of handlers) {
    if (!selected.has(handler.capability.id) || handler.support === undefined) continue;
    const support = await handler.support(signal);
    if (support.status === "unavailable") {
      findings.push({ severity: "warning", code: "model-unavailable", message: `${handler.capability.id}: ${support.reason}` });
    } else if (support.status === "unknown") {
      findings.push({ severity: "error", code: "catalogue-unreadable", message: `${handler.capability.id}: ${support.reason}` });
    }
  }
  return findings;
}
