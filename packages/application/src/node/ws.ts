import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { ApplicationHost } from "../host.js";

const wsMagicGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const maxClientFrameBytes = 64 * 1024;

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

function sendText(socket: Duplex, value: unknown): void {
  if (socket.destroyed || !socket.writable) return;
  socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(value), "utf8")));
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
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
  readonly signal: AbortSignal;
  readonly onDisconnect?: () => void;
}): boolean {
  const { request, socket, head, application, instance, release, protocolVersion, since, signal, onDisconnect } = options;
  const key = request.headers["sec-websocket-key"];
  const upgrade = request.headers.upgrade?.toLowerCase();
  if (upgrade !== "websocket" || typeof key !== "string" || key.trim().length === 0) {
    rejectUpgrade(socket, 400, "Bad Request");
    return false;
  }

  const accept = createHash("sha1").update(key.trim() + wsMagicGuid).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n"
    + "Upgrade: websocket\r\n"
    + "Connection: Upgrade\r\n"
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
    signal.removeEventListener("abort", onAbort);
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

  const unsubscribe = application.subscribe((event) => {
    sendText(socket, { type: "change", generation: application.generation(), event });
  });

  const heartbeat = setInterval(() => {
    if (socket.destroyed || !socket.writable) {
      cleanup();
      return;
    }
    socket.write(encodeFrame(0x9, Buffer.alloc(0)));
  }, 30_000);
  heartbeat.unref();

  const currentGeneration = application.generation();
  sendText(socket, {
    type: "ready",
    instance,
    release,
    protocolVersion,
    generation: currentGeneration,
    resync: since !== undefined && since < currentGeneration,
  });

  // Minimal RFC 6455 frame reader for client ping/close/json messages.
  let buffer: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  const consumeFrames = () => {
    while (buffer.length >= 2) {
      const byte0 = buffer[0]!;
      const byte1 = buffer[1]!;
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
        if (bigLen > BigInt(maxClientFrameBytes)) { closeConnection(1009); return; }
        payloadLen = Number(bigLen);
        offset = 10;
      }
      if (payloadLen > maxClientFrameBytes) { closeConnection(1009); return; }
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
      if (opcode === 0x1) {
        try {
          const parsed = JSON.parse(payload.toString("utf8")) as { readonly type?: unknown };
          if (parsed?.type === "ping") {
            sendText(socket, { type: "pong", generation: application.generation() });
          }
        } catch {
          // Ignore malformed client text messages.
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
  if (buffer.length > 0) consumeFrames();
  return true;
}
