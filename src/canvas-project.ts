import { NodeApplicationProjectOperationError, type NodeApplicationProjectAdapter, type NodeApplicationProjectRequest } from "@hypit/application/node";
import { hypitError, projectCanvasFile } from "@hypit/project";
import { CanvasError, identity, readAddress, record, text, type CanvasTransaction } from "@hypit/canvas";
import { ensureNodeCanvas, openNodeCanvas } from "@hypit/canvas/node";

export function canvasProjectAdapter(): NodeApplicationProjectAdapter {
  return {
    owner: "canvas",
    async operate(request) {
      try { return await operate(request); }
      catch (error) {
        if (error instanceof CanvasError) {
          throw new NodeApplicationProjectOperationError(error.message, error.category, error.code, "canvas", error.subject);
        }
        const envelope = hypitError(error, "canvas");
        throw new NodeApplicationProjectOperationError(envelope.message, envelope.category, envelope.code, envelope.owner, envelope.subject);
      }
    },
  };
}

async function operate(
  { project, retainProject, operation, input, signal }: NodeApplicationProjectRequest,
) {
  const { document, value } = record(input, "Canvas operation", ["document", "value"]);
  const path = text(document, "Canvas document path");
  if (path === projectCanvasFile) {
    await ensureNodeCanvas(project, path, project.boundary.manifest.name);
  }
  const canvas = await openNodeCanvas(project, path);
  try {
    switch (operation) {
      case "observe": return await canvas.observe(value);
      case "command": return await canvas.transact(value as CanvasTransaction);
      case "quote": return await canvas.quote(value, signal);
      case "invoke": {
        const node = identity(record(value, "Canvas invocation").node, "Node ID");
        const lease = retainProject();
        try {
          const receipt = await canvas.invoke(value, signal);
          if (receipt.admission === "accepted") void canvas.settled(node, receipt.address).finally(lease.close).catch(() => undefined);
          else await lease.close();
          return receipt;
        } catch (error) {
          await lease.close();
          throw error;
        }
      }
      case "wait": {
        const fields = record(value, "Canvas wait", ["node", "address"]);
        const node = identity(fields.node, "Node ID");
        const explicitAddress = fields.address === undefined ? undefined : readAddress(fields.address);
        let targetAddress = explicitAddress;
        if (targetAddress === undefined) {
          const board = await canvas.observe({ kind: "board" });
          if (board.kind !== "board") throw new CanvasError("invalid-observation", "Canvas Host returned an unexpected board observation.");
          const current = board.document.results[node]?.current;
          if (current?.kind === "invocation") targetAddress = current.address;
        }
        if (targetAddress !== undefined) {
          await canvas.settled(node, targetAddress, signal);
        }
        const [board, history] = await Promise.all([
          canvas.observe({ kind: "board" }),
          canvas.observe({ kind: "history", node }),
        ]);
        if (board.kind !== "board" || history.kind !== "history") {
          throw new CanvasError("invalid-observation", "Canvas Host returned an unexpected observation.");
        }
        const results = board.document.results[node];
        return {
          revision: board.revision,
          node,
          ...(targetAddress === undefined ? {} : { waited: targetAddress }),
          ...(results?.current === undefined ? {} : { current: results.current }),
          runs: history.runs,
          files: history.files,
        };
      }
      case "cancel": return await canvas.cancel(value);
      case "adopt": return await canvas.adopt(value, signal);
      default: throw new CanvasError("invalid-operation", "Unknown Canvas operation.");
    }
  } finally {
    canvas.close();
  }
}
