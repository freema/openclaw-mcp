import { OpenClawConnectionError, OpenClawApiError } from '../utils/errors.js';
import { logDebug } from '../utils/logger.js';
import type {
  OpenClawHealthResponse,
  OpenClawChatResponse,
  OpenAIChatCompletionResponse,
  OpenAIChatCompletionChunk,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_SIZE_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_DEBUG_BODY_LENGTH = 4096;
/** How much of a gateway error body is quoted back to the caller. */
const MAX_ERROR_DETAIL_LENGTH = 500;
/** Appended to an answer the gateway cut off at its output-token limit. */
export const TRUNCATION_NOTE =
  '[Note: the gateway stopped this answer at its output token limit (finish_reason: length), ' +
  'so it is incomplete. Ask it to continue, or raise the limit in OpenClaw.]';

/** Answer text for the caller, with a visible marker when it was cut off. */
export function formatChatAnswer(response: OpenClawChatResponse): string {
  if (!response.truncated) return response.response;
  return response.response ? `${response.response}\n\n${TRUNCATION_NOTE}` : TRUNCATION_NOTE;
}

/**
 * HTTP header values must be Latin-1 (fetch throws a TypeError otherwise, which
 * used to surface as "Failed to connect"). Printable ASCII is sent unchanged;
 * anything else is percent-encoded so the same session id always maps to the
 * same header value.
 */
export function toHeaderSafe(value: string): string {
  return /^[\x20-\x7E]*$/.test(value) ? value : encodeURIComponent(value);
}

/** Pull a human-readable message out of a gateway error body. */
function extractErrorDetail(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  let detail = trimmed;
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    const fromError = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message;
    const candidate = fromError ?? parsed.message;
    if (typeof candidate === 'string' && candidate.trim()) {
      detail = candidate.trim();
    }
  } catch {
    // Not JSON: quote the raw text, unless it is an HTML error page.
    if (/^\s*</.test(trimmed)) return '';
  }
  // eslint-disable-next-line no-control-regex
  detail = detail.replace(/[\x00-\x1F\x7F]+/g, ' ');
  return detail.length > MAX_ERROR_DETAIL_LENGTH
    ? `${detail.slice(0, MAX_ERROR_DETAIL_LENGTH)}…`
    : detail;
}

/** What the operator should check for a given gateway status. */
function hintForStatus(status: number): string {
  if (status === 401 || status === 403) {
    return ' The gateway rejected the credentials: check OPENCLAW_GATEWAY_TOKEN.';
  }
  if (status === 404 || status === 405) {
    return (
      ' The OpenAI-compatible endpoint is not available: check OPENCLAW_URL and enable ' +
      'gateway.http.endpoints.chatCompletions.enabled in the OpenClaw config.'
    );
  }
  return '';
}
/**
 * Hard ceiling on a streamed request. The idle timeout alone is not enough:
 * a gateway that emits heartbeats forever would otherwise hold a task slot
 * for the lifetime of the process.
 */
const DEFAULT_MAX_STREAM_MS = 30 * 60 * 1000; // 30 minutes

/**
 * How long to keep reading after a terminal `finish_reason`, waiting for the
 * trailing chunk that carries token usage.
 */
const FINISH_GRACE_MS = 2_000;

/** Why the internal controller aborted, so a cancel isn't reported as a timeout. */
type AbortCause = 'idle' | 'max-duration' | 'finish-grace';

export interface ChatOptions {
  sessionId?: string;
  /** External cancellation (e.g. task cancel). Aborts the in-flight request. */
  signal?: AbortSignal;
  /**
   * Called with each streamed content delta. When set, the request uses
   * `stream: true` and the timeout becomes an idle timeout: it resets on every
   * received chunk, so long-running gateway work doesn't hit the timeout as
   * long as the stream stays alive. A separate absolute cap still applies.
   */
  onDelta?: (delta: string, accumulated: string) => void;
}

/** Raised when the caller's own AbortSignal stopped the request. */
export class OpenClawCancelledError extends Error {
  constructor(message = 'Request was cancelled') {
    super(message);
    this.name = 'OpenClawCancelledError';
  }
}

export class OpenClawClient {
  private baseUrl: string;
  private gatewayToken: string | undefined;
  private agentId: string | undefined;
  private timeoutMs: number;
  private model: string;
  private maxStreamMs: number;

  constructor(
    baseUrl: string,
    options: {
      gatewayToken?: string;
      agentId?: string;
      timeoutMs?: number;
      model?: string;
      maxStreamMs?: number;
    } = {}
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.gatewayToken = options.gatewayToken;
    this.agentId = options.agentId;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.model = options.model ?? 'openclaw';
    this.maxStreamMs = Math.max(options.maxStreamMs ?? DEFAULT_MAX_STREAM_MS, this.timeoutMs);
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.gatewayToken) {
      headers['Authorization'] = `Bearer ${this.gatewayToken}`;
    }
    if (this.agentId) {
      headers['x-openclaw-agent-id'] = this.agentId;
    }
    return headers;
  }

  private truncateForLog(value: string): string {
    if (value.length <= MAX_DEBUG_BODY_LENGTH) return value;
    return value.slice(0, MAX_DEBUG_BODY_LENGTH) + `... (truncated, ${value.length} chars total)`;
  }

  /**
   * Wire an external AbortSignal to the internal controller so both
   * timeout aborts and caller-initiated cancels stop the request.
   */
  private linkSignal(controller: AbortController, signal?: AbortSignal): () => void {
    if (!signal) return () => {};
    if (signal.aborted) {
      controller.abort(signal.reason);
      return () => {};
    }
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    return () => signal.removeEventListener('abort', onAbort);
  }

  /**
   * Classify an aborted request. The caller's signal wins: only when the
   * external signal is the one that fired do we report a cancellation —
   * otherwise the abort came from our own timers.
   */
  private toConnectionError(error: unknown, cause?: AbortCause, callerSignal?: AbortSignal): Error {
    if (error instanceof DOMException && error.name === 'AbortError') {
      if (callerSignal?.aborted && cause === undefined) {
        return new OpenClawCancelledError();
      }
      if (cause === 'max-duration') {
        return new OpenClawConnectionError(
          `Request to OpenClaw exceeded the maximum duration of ${this.maxStreamMs}ms`
        );
      }
      return new OpenClawConnectionError(`Request to OpenClaw timed out after ${this.timeoutMs}ms`);
    }
    // Node's fetch reports every network failure as "fetch failed" and keeps
    // the real reason (ECONNREFUSED, ENOTFOUND, certificate errors) in `cause`.
    let reason = error instanceof Error ? error.message : 'Unknown error';
    const underlying = error instanceof Error ? (error.cause as unknown) : undefined;
    if (underlying && typeof underlying === 'object') {
      const { code, message } = underlying as { code?: unknown; message?: unknown };
      const detail = [code, message].filter((part) => typeof part === 'string' && part).join(' ');
      if (detail && !reason.includes(detail)) reason = `${reason} (${detail})`;
    }
    return new OpenClawConnectionError(
      `Failed to connect to OpenClaw at ${this.baseUrl}: ${reason}`
    );
  }

  /** Build the error for a non-2xx gateway response, quoting what the gateway said. */
  private async toApiError(response: Response): Promise<OpenClawApiError> {
    let detail = '';
    try {
      const contentLength = response.headers?.get?.('content-length');
      if (!contentLength || parseInt(contentLength, 10) <= MAX_RESPONSE_SIZE_BYTES) {
        const errorBody = typeof response.text === 'function' ? await response.text() : '';
        logDebug(() => `Response error (${response.status}): ${this.truncateForLog(errorBody)}`);
        detail = extractErrorDetail(errorBody);
      }
    } catch {
      // The body is only extra context; the status alone is still reported.
    }
    const statusText = response.statusText ? ` ${response.statusText}` : '';
    return new OpenClawApiError(
      `API request failed: ${response.status}${statusText}.` +
        (detail ? ` Gateway said: ${detail}.` : '') +
        hintForStatus(response.status),
      response.status
    );
  }

  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}${path}`;

    logDebug(() => `Request: ${options.method ?? 'GET'} ${url}`);
    if (options.body) {
      logDebug(() => `Request body: ${this.truncateForLog(options.body as string)}`);
    }

    const controller = new AbortController();
    const unlink = this.linkSignal(controller, options.signal ?? undefined);
    let abortCause: AbortCause | undefined;
    const timeout = setTimeout(() => {
      abortCause = 'idle';
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          ...this.buildHeaders(),
          ...((options.headers as Record<string, string>) || {}),
        },
      });

      if (!response.ok) {
        throw await this.toApiError(response);
      }

      logDebug(() => `Response: ${response.status} ${response.statusText}`);

      // Validate response size before consuming the body
      const contentLength = response.headers.get('content-length');
      if (contentLength && parseInt(contentLength, 10) > MAX_RESPONSE_SIZE_BYTES) {
        throw new OpenClawApiError('Response exceeds maximum allowed size (10MB)', 413);
      }

      const text = await response.text();
      if (text.length > MAX_RESPONSE_SIZE_BYTES) {
        throw new OpenClawApiError('Response exceeds maximum allowed size (10MB)', 413);
      }

      return JSON.parse(text) as T;
    } catch (error) {
      if (error instanceof OpenClawApiError) {
        throw error;
      }
      throw this.toConnectionError(error, abortCause, options.signal ?? undefined);
    } finally {
      clearTimeout(timeout);
      unlink();
    }
  }

  /** One status probe; returns the HTTP status or throws a connection error. */
  private async probe(path: string, init: RequestInit): Promise<number> {
    const controller = new AbortController();
    let abortCause: AbortCause | undefined;
    const timeout = setTimeout(() => {
      abortCause = 'idle';
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: this.buildHeaders(),
      });
      // Drain the body so the connection can be reused.
      await response.body?.cancel?.().catch(() => {});
      return response.status;
    } catch (error) {
      throw this.toConnectionError(error, abortCause);
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Check that the gateway is reachable AND that chat would work.
   *
   * The probe is `GET /v1/models`, which needs the same token and the same
   * OpenAI-compatible HTTP surface as chat but runs no agent. A gateway that
   * does not serve `/v1/models` (404/405) is probed once more with an empty
   * chat completion, which a working endpoint rejects with 400.
   *
   * Before 2.0.1 every status below 500 counted as "ok", so a wrong token
   * (401) or a disabled endpoint (404/405) was reported as healthy.
   * Connection errors are thrown.
   */
  async health(): Promise<OpenClawHealthResponse> {
    let status = await this.probe('/v1/models', { method: 'GET' });
    let chatProbe = false;

    if (status === 404 || status === 405) {
      chatProbe = true;
      status = await this.probe('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'health-check', messages: [], max_tokens: 1 }),
      });
    }

    if (status === 401 || status === 403) {
      return {
        status: 'error',
        message:
          `Gateway rejected the credentials (HTTP ${status}). Check OPENCLAW_GATEWAY_TOKEN ` +
          'against the token configured in OpenClaw.',
      };
    }
    if (status === 404 || status === 405) {
      return {
        status: 'error',
        message:
          `Gateway is reachable but the chat endpoint is not available (HTTP ${status}). ` +
          'Check OPENCLAW_URL and enable gateway.http.endpoints.chatCompletions.enabled ' +
          'in the OpenClaw config.',
      };
    }
    // 2xx: endpoint served the request. 400 on the chat probe: the endpoint
    // parsed the request and rejected the empty input, so it is alive.
    if ((status >= 200 && status < 300) || (chatProbe && status === 400)) {
      return { status: 'ok', message: `Gateway responding (HTTP ${status})` };
    }
    return { status: 'error', message: `Gateway error (HTTP ${status})` };
  }

  /**
   * Send a chat message via the OpenAI-compatible /v1/chat/completions endpoint.
   * With `options.onDelta` set, the request streams (SSE) and deltas are
   * surfaced as they arrive; otherwise a single blocking JSON response is used.
   */
  async chat(message: string, options: ChatOptions = {}): Promise<OpenClawChatResponse> {
    const { sessionId, signal, onDelta } = options;
    const streaming = onDelta !== undefined;

    const body: Record<string, unknown> = {
      model: this.model,
      messages: [{ role: 'user', content: message }],
      // No max_tokens: a hard-coded 4096 silently cut long answers short. The
      // gateway applies the limit configured for the agent/model.
    };
    if (streaming) {
      body.stream = true;
    }
    if (sessionId) {
      body.session_id = sessionId;
    }

    const headers: Record<string, string> = {};
    if (sessionId) {
      headers['x-openclaw-session-key'] = toHeaderSafe(sessionId);
    }
    if (streaming) {
      // Without this a strict gateway may answer with a plain JSON body,
      // which the SSE reader would decode as an empty response.
      headers['Accept'] = 'text/event-stream';
    }

    if (!streaming) {
      const completion = await this.request<OpenAIChatCompletionResponse>('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify(body),
        headers,
        signal: signal ?? null,
      });

      const choice = completion.choices?.[0];
      const content = choice?.message?.content ?? '';
      return {
        response: content,
        model: completion.model,
        usage: completion.usage,
        ...(choice?.finish_reason === 'length' ? { truncated: true } : {}),
      };
    }

    return this.chatStreaming(body, headers, signal, onDelta);
  }

  private async chatStreaming(
    body: Record<string, unknown>,
    extraHeaders: Record<string, string>,
    signal: AbortSignal | undefined,
    onDelta: (delta: string, accumulated: string) => void
  ): Promise<OpenClawChatResponse> {
    const url = `${this.baseUrl}/v1/chat/completions`;
    logDebug(() => `Request (stream): POST ${url}`);

    const controller = new AbortController();
    const unlink = this.linkSignal(controller, signal);
    let abortCause: AbortCause | undefined;
    // Idle timeout: reset on every received chunk, so slow-but-alive gateway
    // work is not killed while a silent/dead connection still aborts.
    // Hoisted so the timers and the catch can see whether the answer is
    // already complete.
    let accumulated = '';
    let model: string | undefined;
    let usage: OpenClawChatResponse['usage'];
    let finishReason: string | null | undefined;
    const result = (): OpenClawChatResponse => ({
      response: accumulated,
      model,
      usage,
      ...(finishReason === 'length' ? { truncated: true } : {}),
    });

    let idleTimer = setTimeout(() => {
      abortCause = 'idle';
      controller.abort();
    }, this.timeoutMs);
    const resetIdle = () => {
      // Once the answer is complete only the short grace timer may run. A
      // heartbeat or stray chunk after finish_reason must not re-arm the full
      // idle timeout, or a finished answer ends up reported as a timeout.
      if (finishReason) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        abortCause = 'idle';
        controller.abort();
      }, this.timeoutMs);
    };
    // Absolute cap: heartbeats alone must not keep a task slot forever.
    const maxTimer = setTimeout(() => {
      abortCause = 'max-duration';
      controller.abort();
    }, this.maxStreamMs);
    /**
     * After finish_reason the answer is complete; wait only briefly for the
     * trailing usage chunk rather than the full idle timeout.
     */
    const startFinishGrace = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        abortCause = 'finish-grace';
        controller.abort();
      }, FINISH_GRACE_MS);
    };

    try {
      const response = await fetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: { ...this.buildHeaders(), ...extraHeaders },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        throw await this.toApiError(response);
      }

      if (!response.body) {
        throw new OpenClawConnectionError('Streaming response has no body');
      }

      const decoder = new TextDecoder();
      let buffer = '';
      let receivedBytes = 0;
      let done = false;

      /** Handle one SSE line. Returns true when the stream is terminated. */
      const handleLine = (rawLine: string): boolean => {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) return false;

        const payload = line.slice(5).trim();
        if (payload === '[DONE]') return true;

        let chunk: OpenAIChatCompletionChunk;
        try {
          chunk = JSON.parse(payload) as OpenAIChatCompletionChunk;
        } catch {
          logDebug(() => `Skipping unparseable SSE line: ${this.truncateForLog(payload)}`);
          return false;
        }

        // Gateways can report a failure mid-stream after a 200 response.
        if (chunk.error) {
          throw new OpenClawApiError(
            `Gateway reported an error: ${chunk.error.message ?? 'unknown error'}`,
            502
          );
        }

        if (chunk.model) model = chunk.model;
        if (chunk.usage) {
          usage = chunk.usage;
          // usage rides in a trailing chunk after finish_reason; once we have
          // both there is nothing left worth waiting for.
          if (finishReason) return true;
        }

        const choice = chunk.choices?.[0];
        const delta = choice?.delta?.content;
        if (delta) {
          accumulated += delta;
          onDelta(delta, accumulated);
        }

        // A terminal finish_reason means the answer itself is complete. Don't
        // wait out the full idle timeout for [DONE] (a buffering proxy may
        // never send it) — but do allow a short grace window for the trailing
        // usage chunk, which arrives after finish_reason.
        if (choice?.finish_reason) {
          finishReason = choice.finish_reason;
          if (usage) return true;
          startFinishGrace();
        }
        return false;
      };

      /** Split on LF or CR (both are valid SSE terminators). */
      const nextBreak = (s: string): number => {
        const lf = s.indexOf('\n');
        const cr = s.indexOf('\r');
        if (lf === -1) return cr;
        if (cr === -1) return lf;
        return Math.min(lf, cr);
      };

      const reader = response.body.getReader();
      try {
        while (!done) {
          const { value, done: readerDone } = await reader.read();
          if (readerDone) break;
          resetIdle();

          receivedBytes += value.byteLength;
          if (receivedBytes > MAX_RESPONSE_SIZE_BYTES) {
            throw new OpenClawApiError('Response exceeds maximum allowed size (10MB)', 413);
          }

          buffer += decoder.decode(value, { stream: true });

          let breakIndex;
          while ((breakIndex = nextBreak(buffer)) !== -1) {
            const line = buffer.slice(0, breakIndex);
            buffer = buffer.slice(breakIndex + 1);
            if (handleLine(line)) {
              done = true;
              break;
            }
          }
        }

        // Flush the decoder and parse a trailing line that arrived without a
        // terminator — otherwise the last event would be silently dropped.
        if (!done) {
          buffer += decoder.decode();
          if (buffer.trim()) {
            handleLine(buffer);
          }
        }
      } finally {
        // Release the connection if we exited before the stream drained.
        await reader.cancel().catch(() => {});
      }

      if (!accumulated && !finishReason) {
        // No content and no terminal marker: the body was not a usable SSE
        // stream. Reporting an empty success here would silently hand the
        // caller a blank answer.
        throw new OpenClawApiError(
          'Gateway returned no streamed content (not a valid SSE response)',
          502
        );
      }

      logDebug(() => `Stream complete (${accumulated.length} chars, finish=${finishReason})`);
      return result();
    } catch (error) {
      if (error instanceof OpenClawApiError) {
        throw error;
      }
      // The grace window expiring is not a failure: the answer was already
      // complete, only the optional trailing usage chunk never arrived.
      // The same holds for any of our own timers firing after finish_reason.
      if (abortCause !== undefined && finishReason) {
        logDebug(() => `Stream complete without trailing usage (${accumulated.length} chars)`);
        return result();
      }
      throw this.toConnectionError(error, abortCause, signal);
    } finally {
      clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      unlink();
    }
  }
}
