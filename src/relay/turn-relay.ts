import * as http from "node:http";
import * as https from "node:https";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { AnthropicStreamEvent, NativeContentBlock, NativeMessage } from "../shared/native-types.ts";
import type { RateLimitInfo } from "../shared/billing.ts";
import type { ScopedWeeklyWindow } from "../shared/scoped-weekly-limit.ts";
import { rateLimitFromHeaders, scopedWeeklyFromHeaders } from "./rate-limit-headers.ts";
import { CaptureError, relayFailure, type RelayFailure, type RelayFailureKind } from "./relay-failure.ts";

function copy<T>(value: T): T {
  return structuredClone(value);
}

export class AnthropicCapture {
  message?: NativeMessage;
  /** message_delta can overwrite the model on the final message. */
  startModel?: unknown;
  complete = false;
  /** Error reported inside an otherwise successful (HTTP 200) event stream. */
  error?: string;
  private pending = "";
  private readonly decoder = new TextDecoder();
  private readonly argumentsByIndex = new Map<number, string>();

  constructor(private readonly onEvent?: (event: AnthropicStreamEvent) => void) {}

  feed(chunk: Uint8Array): void {
    this.pending += this.decoder.decode(chunk, { stream: true });
    this.consumeSafely();
  }

  finish(): void {
    this.pending += this.decoder.decode();
    this.consumeSafely();
  }

  // relay が通信の失敗と区別できるように、解析と onEvent の例外だけを CaptureError で包む
  private consumeSafely(): void {
    try {
      this.consumeFrames();
    } catch (error) {
      throw new CaptureError(error);
    }
  }

  private consumeFrames(): void {
    for (;;) {
      const match = /\r?\n\r?\n/u.exec(this.pending);
      if (!match) return;
      const frame = this.pending.slice(0, match.index);
      this.pending = this.pending.slice(match.index + match[0].length);
      const data = frame
        .split(/\r?\n/u)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data || data === "[DONE]") continue;
      const event = JSON.parse(data) as AnthropicStreamEvent;
      this.apply(event);
      this.onEvent?.(event);
    }
  }

  private apply(event: AnthropicStreamEvent): void {
    switch (event.type) {
      case "message_start":
        this.startModel = event.message?.model;
        this.message = copy(event.message);
        break;
      case "content_block_start":
        if (this.message) this.message.content[event.index] = copy(event.content_block);
        break;
      case "content_block_delta": {
        const block = this.message?.content[event.index];
        if (!block) break;
        const delta = event.delta;
        if (delta.type === "text_delta" && block.type === "text") block.text += delta.text;
        else if (delta.type === "thinking_delta" && block.type === "thinking") block.thinking += delta.thinking;
        else if (delta.type === "signature_delta" && block.type === "thinking") {
          block.signature = (block.signature ?? "") + delta.signature;
        } else if (delta.type === "input_json_delta" && block.type === "tool_use") {
          this.argumentsByIndex.set(event.index, (this.argumentsByIndex.get(event.index) ?? "") + delta.partial_json);
        }
        break;
      }
      case "content_block_stop": {
        const block = this.message?.content[event.index];
        if (block?.type === "tool_use" && this.argumentsByIndex.has(event.index)) {
          const raw = this.argumentsByIndex.get(event.index) ?? "";
          block.input = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
          this.argumentsByIndex.delete(event.index);
        }
        break;
      }
      case "message_delta":
        if (this.message) {
          Object.assign(this.message, event.delta);
          if (event.usage) this.message.usage = { ...this.message.usage, ...event.usage } as NativeMessage["usage"];
        }
        break;
      case "message_stop":
        this.complete = !!this.message?.stop_reason && this.argumentsByIndex.size === 0;
        break;
      case "error": {
        const { type, message } = event.error ?? {};
        this.error = [type, message].filter(Boolean).join(": ") || "unknown stream error";
        break;
      }
    }
  }
}

interface Destroyable {
  destroy(error?: Error): void;
}

const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "proxy-authorization",
  "proxy-connection",
  "accept-encoding",
]);

const STRIPPED_RESPONSE_HEADERS = new Set(["connection", "transfer-encoding", "server", "date"]);

/** エラー本文として TUI へ返す上限。4xx の本文を最後まで読むとメモリを使い切るため */
const MAX_ERROR_BODY_BYTES = 65_536;
const CONSUMED_BODY = Buffer.from(
  JSON.stringify({
    type: "error",
    error: { type: "invalid_request_error", message: "PI_CLAUDE_CODE_TURN_RELAY_CONSUMED" },
  }),
);

function isTurnRequest(request: http.IncomingMessage, pathname: string, prefix: string): boolean {
  return request.method === "POST" && pathname === `${prefix}/v1/messages` && !request.headers.origin;
}

function rejectConsumed(response: http.ServerResponse): void {
  response.writeHead(400, { "content-type": "application/json", "content-length": CONSUMED_BODY.length }).end(CONSUMED_BODY);
}

function mergeBetaHeader(existing: http.OutgoingHttpHeader | undefined, betas: string[]): string {
  const current = Array.isArray(existing) ? existing.join(",") : String(existing ?? "");
  return [...new Set([...current.split(",").map((value) => value.trim()).filter(Boolean), ...betas])].join(",");
}

function upstreamRequestHeaders(
  incoming: http.IncomingHttpHeaders,
  bodyLength: number,
  betas: string[],
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (!STRIPPED_REQUEST_HEADERS.has(name.toLowerCase()) && value !== undefined) headers[name] = value;
  }
  headers["accept-encoding"] = "identity";
  headers["content-length"] = bodyLength;
  if (betas.length > 0) headers["anthropic-beta"] = mergeBetaHeader(headers["anthropic-beta"], betas);
  return headers;
}

function downstreamResponseHeaders(upstream: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(upstream)) {
    if (!STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase()) && value !== undefined) headers[name] = value;
  }
  headers.connection = "close";
  return headers;
}

function upstreamRequestId(headers: http.IncomingHttpHeaders): string | undefined {
  return String(headers["request-id"] ?? headers["x-request-id"] ?? "") || undefined;
}

function appendErrorBody(errorBody: Buffer<ArrayBuffer>, chunk: Buffer): Buffer<ArrayBuffer> {
  if (errorBody.length >= MAX_ERROR_BODY_BYTES) return errorBody;
  return Buffer.concat([errorBody, chunk]).subarray(0, MAX_ERROR_BODY_BYTES);
}

function sendUpstream(upstreamRequest: http.ClientRequest, body: Buffer): Promise<http.IncomingMessage> {
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    upstreamRequest.once("response", resolve);
    upstreamRequest.once("error", reject);
    upstreamRequest.end(body);
  });
}

export class TurnRelay {
  capture: AnthropicCapture;
  used = false;
  denied = 0;
  status?: number;
  requestId?: string;
  /** Plan-limit status read from the upstream response headers. */
  rateLimit?: RateLimitInfo;
  scopedWeekly?: ScopedWeeklyWindow;
  failure?: RelayFailure;
  errorBody = Buffer.alloc(0);
  originalRequestBody?: Buffer;
  requestBody?: Buffer;

  private readonly upstream: URL;
  private readonly prefix = `/turn/${randomBytes(32).toString("base64url")}`;
  private readonly server: http.Server;
  private readonly sockets = new Set<Destroyable>();
  private readonly active = new Set<Promise<void>>();
  private cancelled = false;
  /** 最後に TUI からの要求か上流のチャンクが届いた時刻。ターンの締め切りを「無応答の時間」で数えるために使う */
  lastActivityAt = 0;
  private closed = false;
  private baseUrl?: string;
  private transformRequest?: (body: Buffer) => Buffer;
  private requestBetas: string[] = [];

  constructor(
    upstream = "https://api.anthropic.com",
    onEvent?: (event: AnthropicStreamEvent) => void,
    transformRequest?: (body: Buffer) => Buffer,
    requestBetas: string[] = [],
  ) {
    this.upstream = new URL(upstream);
    const loopback = ["127.0.0.1", "::1", "localhost"].includes(this.upstream.hostname);
    if (
      (this.upstream.protocol !== "https:" && !(this.upstream.protocol === "http:" && loopback)) ||
      this.upstream.username ||
      this.upstream.password ||
      this.upstream.search ||
      this.upstream.hash
    ) {
      throw new Error("Claude Code upstream must be HTTPS or a loopback HTTP fixture");
    }
    this.capture = new AnthropicCapture(onEvent);
    this.transformRequest = transformRequest;
    this.requestBetas = requestBetas;
    this.server = http.createServer((request, response) => {
      const operation = this.handle(request, response).finally(() => this.active.delete(operation));
      this.active.add(operation);
    });
  }

  /** Arm the persistent relay for one new Claude turn. */
  beginTurn(
    onEvent?: (event: AnthropicStreamEvent) => void,
    transformRequest?: (body: Buffer) => Buffer,
    requestBetas: string[] = [],
  ): void {
    if (this.closed) throw new Error("Claude Code turn relay is closed");
    if (this.active.size > 0) throw new Error("Claude Code turn relay still has an active request");
    this.capture = new AnthropicCapture(onEvent);
    this.lastActivityAt = Date.now();
    this.used = false;
    this.denied = 0;
    this.status = undefined;
    this.requestId = undefined;
    this.rateLimit = undefined;
    this.scopedWeekly = undefined;
    this.failure = undefined;
    this.errorBody = Buffer.alloc(0);
    this.originalRequestBody = undefined;
    this.requestBody = undefined;
    this.transformRequest = transformRequest;
    this.requestBetas = requestBetas;
    this.cancelled = false;
  }

  /** Disarm the current turn without closing the worker-scoped HTTP server. */
  finishTurn(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const socket of this.sockets) socket.destroy(new Error("Claude Code request aborted"));
    this.sockets.clear();
    this.server.closeAllConnections?.();
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once("error", onError);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", onError);
        resolve();
      });
    });
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}${this.prefix}`;
    return this.baseUrl;
  }

  errorText(): string {
    if (this.capture.error) return this.capture.error;
    const text = this.errorBody.toString("utf8");
    try {
      const payload = JSON.parse(text) as { error?: { message?: unknown } };
      return typeof payload.error?.message === "string" ? payload.error.message : text;
    } catch {
      return text;
    }
  }

  abort(): void {
    this.finishTurn();
  }

  async settled(): Promise<void> {
    await Promise.allSettled([...this.active]);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.abort();
    await new Promise<void>((resolve) => {
      if (!this.server.listening) return resolve();
      this.server.close(() => resolve());
    });
    await this.settled();
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (!isTurnRequest(request, requestUrl.pathname, this.prefix)) {
      response.writeHead(404).end();
      return;
    }
    this.lastActivityAt = Date.now();

    if (this.cancelled || this.used) {
      this.denied += 1;
      rejectConsumed(response);
      return;
    }
    this.used = true;
    this.sockets.add(request);
    this.sockets.add(response);

    let upstreamRequest: http.ClientRequest | undefined;
    let stage: RelayFailureKind = "request";
    try {
      const body = await this.readTurnBody(request);
      if (this.cancelled) return;
      const headers = upstreamRequestHeaders(request.headers, body.length, this.requestBetas);

      stage = "connect";
      upstreamRequest = this.openUpstream(headers, requestUrl.search);
      const upstreamResponse = await sendUpstream(upstreamRequest, body);

      stage = "disconnect";
      await this.relayResponse(upstreamResponse, response);
    } catch (error) {
      this.failure = relayFailure(error instanceof CaptureError ? "capture" : stage, error);
      if (!response.headersSent) response.writeHead(this.cancelled ? 499 : 502).end();
      else response.destroy();
    } finally {
      if (upstreamRequest) this.sockets.delete(upstreamRequest);
      this.sockets.delete(request);
      this.sockets.delete(response);
      upstreamRequest?.destroy();
    }
  }

  private async readTurnBody(request: http.IncomingMessage): Promise<Buffer> {
    let body = await this.readBody(request);
    this.originalRequestBody = Buffer.from(body);
    if (this.transformRequest) body = this.transformRequest(body);
    this.requestBody = Buffer.from(body);
    return body;
  }

  private openUpstream(headers: http.OutgoingHttpHeaders, search: string): http.ClientRequest {
    const pathPrefix = this.upstream.pathname.replace(/\/$/u, "");
    const transport = this.upstream.protocol === "https:" ? https : http;
    const upstreamRequest = transport.request({
      protocol: this.upstream.protocol,
      hostname: this.upstream.hostname,
      port: this.upstream.port || undefined,
      method: "POST",
      path: `${pathPrefix}/v1/messages${search}`,
      headers,
    });
    this.sockets.add(upstreamRequest);
    return upstreamRequest;
  }

  private async relayResponse(upstreamResponse: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    this.sockets.add(upstreamResponse);
    this.status = upstreamResponse.statusCode;
    this.requestId = upstreamRequestId(upstreamResponse.headers);
    this.rateLimit = rateLimitFromHeaders(upstreamResponse.headers);
    if (this.status === 200) this.scopedWeekly = scopedWeeklyFromHeaders(upstreamResponse.headers, Date.now());

    response.writeHead(upstreamResponse.statusCode ?? 502, downstreamResponseHeaders(upstreamResponse.headers));

    for await (const rawChunk of upstreamResponse) {
      this.lastActivityAt = Date.now();
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (this.status === 200) this.capture.feed(chunk);
      else this.errorBody = appendErrorBody(this.errorBody, chunk);
      if (!response.write(chunk)) await this.waitForDrain(response);
    }
    if (this.status === 200) this.capture.finish();
    response.end();
  }

  private async waitForDrain(response: http.ServerResponse): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        response.off("drain", onDrain);
        response.off("close", onClose);
        response.off("error", onError);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Claude Code disconnected from the turn relay"));
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      response.once("drain", onDrain);
      response.once("close", onClose);
      response.once("error", onError);
    });
  }

  private async readBody(request: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const rawChunk of request) chunks.push(Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk));
    return Buffer.concat(chunks);
  }
}
