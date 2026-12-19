import type { IncomingMessage, ServerResponse } from "node:http";
import {
  serveApplicationEventStream,
  type NodeApplicationProductAdapter,
} from "@hypit/application/node";
import { httpStatus, hypitError } from "@hypit/project";
import { CanvasError } from "../index.js";
import {
  CanvasStudioProductSession,
  canvasStudioProduct,
} from "./host.js";

async function json(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    throw new CanvasError("invalid-content-type", "Canvas requests require application/json.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > 1024 * 1024) throw new CanvasError("request-too-large", "Canvas request exceeds one megabyte.");
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
  catch { throw new CanvasError("invalid-json", "Canvas request must be JSON."); }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body) + "\n");
}

export const canvasStudioNodeProductAdapter: NodeApplicationProductAdapter = {
  product: canvasStudioProduct,
  async handle({ request, response, session, pathname, url, signal }) {
    if (!(session instanceof CanvasStudioProductSession)) throw new Error("Canvas adapter requires a Canvas Product Session.");
    try {
      if (request.method === "GET" && pathname === "/api/events") {
        serveApplicationEventStream(response, AbortSignal.any([signal, session.closed]), listener => session.subscribe(listener));
        return true;
      }
      if (request.method !== "POST") return false;
      const canvas = session.canvas;
      switch (pathname) {
        case "/api/observe": {
          const requestedLocale = url.searchParams.get("locale");
          const locale = requestedLocale === null ? undefined : new Intl.Locale(requestedLocale).baseName;
          send(response, 200, await session.observe(await json(request), locale));
          break;
        }
        case "/api/operate": send(response, 200, await session.operate(await json(request))); break;
        case "/api/apply": send(response, 200, await session.apply(await json(request))); break;
        case "/api/history/undo": send(response, 200, await canvas.undo()); break;
        case "/api/history/redo": send(response, 200, await canvas.redo()); break;
        case "/api/quote": send(response, 200, await canvas.quote(await json(request), signal)); break;
        case "/api/invocations": send(response, 202, await session.invoke(await json(request), signal)); break;
        case "/api/invocations/wait": send(response, 200, await session.wait(await json(request), signal)); break;
        case "/api/invocations/cancel": send(response, 200, await canvas.cancel(await json(request))); break;
        default: return false;
      }
      return true;
    } catch (error) {
      if (response.headersSent) response.destroy();
      else {
        const envelope = hypitError(error, "canvas");
        send(response, httpStatus(envelope.category), { error: envelope.message, ...envelope });
      }
      return true;
    }
  },
};
