import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { isSemanticRoute } from "../bridge/index.js";
import { parseSurfaceFocusTarget, type ApplicationHost } from "../index.js";

const wsMagicGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const defaultMaxMessageBytes = 64 * 1024;
const defaultHeartbeatMs = 30_000;

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

export type JsonWebSocketConnection = {
  readonly isOpen: boolean;
  send(value: unknown): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onClose(listener: () => void): () => void;
  close(code?: number): void;
};

/**
 * Zero-dependency RFC 6455 JSON WebSocket connection supporting fragmented frames,
 * configurable payload ceilings, ping/pong keepalive, and clean abort shutdown.
 */
export function upgradeJsonWebSocket(options: {
  readonly request: IncomingMessage;
  readonly socket: Duplex;
  readonly head: Buffer;
  readonly maxMessageBytes?: number;
  readonly heartbeatIntervalMs?: number;
  readonly selectedProtocol?: string;
  readonly signal: AbortSignal;
  readonly onDisconnect?: () => void;
}): JsonWebSocketConnection | undefined {
  const {
    request,
    socket,
    head,
    maxMessageBytes = defaultMaxMessageBytes,
    heartbeatIntervalMs = defaultHeartbeatMs,
    selectedProtocol,
    signal,
    onDisconnect,
  } = options;
  const key = request.headers["sec-websocket-key"];
  const upgrade = request.headers.upgrade?.toLowerCase();
  if (upgrade !== "websocket" || typeof key !== "string" || key.trim().length === 0) {
    rejectUpgrade(socket, 400, "Bad Request");
    return undefined;
  }

  const accept = createHash("sha1").update(key.trim() + wsMagicGuid).digest("base64");
  const protocolHeader = selectedProtocol !== undefined && selectedProtocol.length > 0
    ? `Sec-WebSocket-Protocol: ${selectedProtocol}\r\n`
    : "";
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n"
    + "Upgrade: websocket\r\n"
    + "Connection: Upgrade\r\n"
    + `Sec-WebSocket-Accept: ${accept}\r\n`
    + protocolHeader
    + "\r\n",
  );

  let closed = false;
  const messageListeners = new Set<(message: unknown) => void>();
  const closeListeners = new Set<() => void>();

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    signal.removeEventListener("abort", onAbort);
    for (const listener of [...closeListeners]) {
      try { listener(); } catch { /* ignore listener errors */ }
    }
    closeListeners.clear();
    messageListeners.clear();
    onDisconnect?.();
  };

  const closeConnection = (code = 1000) => {
    if (!socket.destroyed && socket.writable) {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      socket.end(encodeFrame(0x8, payload));
    }
    cleanup();
  };

  const onAbort = () => closeConnection(1001);
  signal.addEventListener("abort", onAbort, { once: true });

  const heartbeat = setInterval(() => {
    if (socket.destroyed || !socket.writable) {
      cleanup();
      return;
    }
    socket.write(encodeFrame(0x9, Buffer.alloc(0)));
  }, heartbeatIntervalMs);
  heartbeat.unref();

  let buffer: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragmentedOpcode: number | undefined;
  let fragmentedChunks: Buffer[] = [];
  let fragmentedBytes = 0;

  const dispatchText = (payload: Buffer) => {
    try {
      const parsed = JSON.parse(payload.toString("utf8")) as unknown;
      for (const listener of [...messageListeners]) {
        try { listener(parsed); } catch { /* ignore listener errors */ }
      }
    } catch {
      // Ignore malformed client text frames.
    }
  };

  const consumeFrames = () => {
    while (!closed && buffer.length >= 2) {
      const byte0 = buffer[0]!;
      const byte1 = buffer[1]!;
      const fin = (byte0 & 0x80) !== 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(maxMessageBytes)) { closeConnection(1009); return; }
        payloadLen = Number(bigLen);
        offset = 10;
      }
      if (payloadLen > maxMessageBytes) { closeConnection(1009); return; }
      const maskSize = masked ? 4 : 0;
      if (buffer.length < offset + maskSize + payloadLen) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
      const payload = Buffer.from(buffer.subarray(offset + maskSize, offset + maskSize + payloadLen));
      if (mask !== undefined) {
        for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ mask[i % 4]!;
      }
      buffer = buffer.subarray(offset + maskSize + payloadLen);

      if (opcode === 0x8) {
        closeConnection(1000);
        return;
      }
      if (opcode === 0x9) {
        if (!socket.destroyed && socket.writable) socket.write(encodeFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x1) {
        if (fin) {
          fragmentedOpcode = undefined;
          fragmentedChunks = [];
          fragmentedBytes = 0;
          dispatchText(payload);
        } else {
          fragmentedOpcode = 0x1;
          fragmentedChunks = [payload];
          fragmentedBytes = payload.byteLength;
        }
        continue;
      }

      if (opcode === 0x0 && fragmentedOpcode === 0x1) {
        fragmentedBytes += payload.byteLength;
        if (fragmentedBytes > maxMessageBytes) { closeConnection(1009); return; }
        fragmentedChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragmentedChunks, fragmentedBytes);
          fragmentedOpcode = undefined;
          fragmentedChunks = [];
          fragmentedBytes = 0;
          dispatchText(full);
        }
      }
    }
  };

  socket.on("data", (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    consumeFrames();
  });
  socket.once("close", cleanup);
  socket.once("error", cleanup);

  // Defer initial buffered head consumption until caller attaches listeners in the same turn.
  if (buffer.length > 0) queueMicrotask(consumeFrames);

  return {
    get isOpen(): boolean {
      return !closed && !socket.destroyed && socket.writable;
    },
    send(value: unknown): void {
      if (closed || socket.destroyed || !socket.writable) return;
      socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(value), "utf8")));
    },
    onMessage(listener: (message: unknown) => void): () => void {
      if (closed) return () => {};
      messageListeners.add(listener);
      return () => { messageListeners.delete(listener); };
    },
    onClose(listener: () => void): () => void {
      if (closed) {
        listener();
        return () => {};
      }
      closeListeners.add(listener);
      return () => { closeListeners.delete(listener); };
    },
    close: closeConnection,
  };
}

export function upgradeApplicationWebSocket(options: {
  readonly request: IncomingMessage;
  readonly socket: Duplex;
  readonly head: Buffer;
  readonly application: ApplicationHost;
  readonly instance: string;
  readonly release: string;
  readonly protocolVersion: number;
  readonly since?: number;
  readonly selectedProtocol?: string;
  readonly signal: AbortSignal;
  readonly onDisconnect?: () => void;
}): boolean {
  const { request, socket, head, application, instance, release, protocolVersion, since, selectedProtocol, signal, onDisconnect } = options;
  const connection = upgradeJsonWebSocket({
    request,
    socket,
    head,
    maxMessageBytes: defaultMaxMessageBytes,
    heartbeatIntervalMs: defaultHeartbeatMs,
    ...(selectedProtocol === undefined ? {} : { selectedProtocol }),
    signal,
    ...(onDisconnect === undefined ? {} : { onDisconnect }),
  });
  if (connection === undefined) return false;

  const connectionId = randomUUID();
  const unsubscribe = application.subscribe((event) => {
    connection.send({ type: "change", generation: application.generation(), event });
  });
  connection.onClose(() => {
    unsubscribe();
    application.removeSurfacesForConnection(connectionId);
  });
  connection.onMessage((parsed) => {
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const message = parsed as Record<string, unknown>;
    if (message.type === "ping") {
      connection.send({ type: "pong", generation: application.generation() });
      return;
    }
    if (message.type === "surface.state") {
      if (typeof message.surfaceId !== "string" || !isSemanticRoute(message.route)) return;
      const focus = message.focus === undefined ? undefined : parseSurfaceFocusTarget(message.focus);
      if (message.focus !== undefined && focus === undefined) return;
      try {
        application.reportSurface(connectionId, {
          surfaceId: message.surfaceId,
          route: message.route,
          ...(typeof message.projectId === "string" && message.projectId.trim().length > 0 ? { projectId: message.projectId.trim() } : {}),
          ...(typeof message.mode === "string" && message.mode.trim().length > 0 ? { mode: message.mode.trim() } : {}),
          ...(typeof message.focused === "boolean" ? { focused: message.focused } : {}),
          ...(focus === undefined ? {} : { focus }),
        });
      } catch {
        // Ignore invalid surface state reports from client frames.
      }
    }
  });

  const currentGeneration = application.generation();
  connection.send({
    type: "ready",
    instance,
    release,
    protocolVersion,
    generation: currentGeneration,
    resync: since !== undefined && since < currentGeneration,
  });
  return true;
}
