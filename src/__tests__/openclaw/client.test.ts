import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OpenClawClient, formatChatAnswer } from '../../openclaw/client.js';
import { OpenClawApiError, OpenClawConnectionError } from '../../utils/errors.js';

describe('OpenClawClient', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  let client: OpenClawClient;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    client = new OpenClawClient('https://openclaw.example.com', { gatewayToken: 'test-token' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mockJsonResponse(data: unknown, status = 200, headers?: Record<string, string>) {
    const body = JSON.stringify(data);
    fetchSpy.mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : 'Error',
      headers: {
        get: (name: string) => {
          if (headers && headers[name]) return headers[name];
          if (name === 'content-length') return String(body.length);
          return null;
        },
      },
      text: () => Promise.resolve(body),
    });
  }

  describe('constructor', () => {
    it('strips trailing slash from baseUrl', async () => {
      const c = new OpenClawClient('https://example.com/');
      mockJsonResponse({ status: 'ok' });
      await c.health();
      expect(fetchSpy.mock.calls[0][0]).toBe('https://example.com/v1/models');
    });
  });

  describe('health', () => {
    it('returns ok when gateway responds with 200', async () => {
      fetchSpy.mockResolvedValue({
        status: 200,
        statusText: 'OK',
      });

      const result = await client.health();
      expect(result.status).toBe('ok');
      expect(result.message).toContain('200');
    });

    /** Answer each probe by path: /v1/models first, then /v1/chat/completions. */
    function mockProbes(statusByPath: Record<string, number>) {
      fetchSpy.mockImplementation((url: string) => {
        const path = new URL(url).pathname;
        return Promise.resolve({ status: statusByPath[path] ?? 500 });
      });
    }

    it('falls back to a chat probe when /v1/models is not served, and accepts its 400', async () => {
      mockProbes({ '/v1/models': 404, '/v1/chat/completions': 400 });

      const result = await client.health();
      expect(result.status).toBe('ok');
      expect(result.message).toContain('400');
      expect(fetchSpy.mock.calls).toHaveLength(2);
      const body = JSON.parse(fetchSpy.mock.calls[1][1].body);
      expect(body.model).toBe('health-check');
      expect(body.max_tokens).toBe(1);
    });

    it('reports a rejected token as an error, not as healthy', async () => {
      mockProbes({ '/v1/models': 401 });

      const result = await client.health();
      expect(result.status).toBe('error');
      expect(result.message).toContain('401');
      expect(result.message).toContain('OPENCLAW_GATEWAY_TOKEN');
    });

    it.each([404, 405])(
      'reports a disabled chat endpoint (HTTP %i on both probes) as an error',
      async (status) => {
        mockProbes({ '/v1/models': status, '/v1/chat/completions': status });

        const result = await client.health();
        expect(result.status).toBe('error');
        expect(result.message).toContain(String(status));
        expect(result.message).toContain('chatCompletions');
      }
    );

    it('reports a token rejected by the chat probe as an error', async () => {
      mockProbes({ '/v1/models': 404, '/v1/chat/completions': 403 });

      const result = await client.health();
      expect(result.status).toBe('error');
      expect(result.message).toContain('OPENCLAW_GATEWAY_TOKEN');
    });

    it('returns error when gateway responds with 500', async () => {
      fetchSpy.mockResolvedValue({
        status: 500,
        statusText: 'Internal Server Error',
      });

      const result = await client.health();
      expect(result.status).toBe('error');
    });

    it('throws OpenClawConnectionError on network failure', async () => {
      fetchSpy.mockRejectedValue(new TypeError('fetch failed'));
      await expect(client.health()).rejects.toThrow(OpenClawConnectionError);
    });

    it('throws OpenClawConnectionError on timeout', async () => {
      const abortError = new DOMException('The operation was aborted', 'AbortError');
      fetchSpy.mockRejectedValue(abortError);

      const fastClient = new OpenClawClient('https://openclaw.example.com', { timeoutMs: 100 });
      await expect(fastClient.health()).rejects.toThrow(OpenClawConnectionError);
      await expect(fastClient.health()).rejects.toThrow(/timed out/);
    });

    it('probes GET /v1/models with the gateway token and runs no agent', async () => {
      fetchSpy.mockResolvedValue({ status: 200 });
      await client.health();
      expect(fetchSpy.mock.calls).toHaveLength(1);
      expect(fetchSpy.mock.calls[0][0]).toBe('https://openclaw.example.com/v1/models');
      expect(fetchSpy.mock.calls[0][1].method).toBe('GET');
      expect(fetchSpy.mock.calls[0][1].body).toBeUndefined();
      expect(fetchSpy.mock.calls[0][1].headers['Authorization']).toBe('Bearer test-token');
    });
  });

  describe('chat', () => {
    it('sends message via OpenAI-compatible endpoint and maps response', async () => {
      const openaiResponse = {
        id: 'chatcmpl-123',
        object: 'chat.completion',
        created: 1234567890,
        model: 'claude-opus-4-5',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Hello from OpenClaw!' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      };
      mockJsonResponse(openaiResponse);

      const result = await client.chat('Hi');
      expect(result.response).toBe('Hello from OpenClaw!');
      expect(result.model).toBe('claude-opus-4-5');
      expect(result.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });

      const callArgs = fetchSpy.mock.calls[0];
      expect(callArgs[0]).toBe('https://openclaw.example.com/v1/chat/completions');
      expect(callArgs[1].method).toBe('POST');

      const body = JSON.parse(callArgs[1].body);
      expect(body.model).toBe('openclaw');
      expect(body.messages).toEqual([{ role: 'user', content: 'Hi' }]);
      // No hard-coded cap: the gateway's own limit applies.
      expect(body).not.toHaveProperty('max_tokens');
      expect(result.truncated).toBeUndefined();
    });

    it('flags an answer the gateway cut off at its token limit', async () => {
      mockJsonResponse({
        model: 'm',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'partial' }, finish_reason: 'length' },
        ],
      });

      const result = await client.chat('Hi');
      expect(result.truncated).toBe(true);
      expect(formatChatAnswer(result)).toContain('partial');
      expect(formatChatAnswer(result)).toContain('finish_reason: length');
    });

    it('sends a session id with non-Latin-1 characters instead of failing to connect', async () => {
      // Real fetch throws a TypeError for a header value outside Latin-1.
      fetchSpy.mockImplementation((_url: string, init: RequestInit) => {
        new Headers(init.headers as Record<string, string>);
        return Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: { get: () => null },
          text: () =>
            Promise.resolve(
              JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
            ),
        });
      });

      const result = await client.chat('Hi', { sessionId: 'příprava 日本' });
      expect(result.response).toBe('ok');
      const init = fetchSpy.mock.calls[0][1];
      expect(init.headers['x-openclaw-session-key']).toBe(encodeURIComponent('příprava 日本'));
      // The body is JSON, so it carries the id unchanged.
      expect(JSON.parse(init.body).session_id).toBe('příprava 日本');
    });

    it('leaves an ASCII session id unchanged in the header', async () => {
      mockJsonResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
      await client.chat('Hi', { sessionId: 'project-1 / notes' });
      expect(fetchSpy.mock.calls[0][1].headers['x-openclaw-session-key']).toBe('project-1 / notes');
    });

    it('uses custom model from constructor', async () => {
      const customClient = new OpenClawClient('https://openclaw.example.com', {
        gatewayToken: 'test-token',
        timeoutMs: 120_000,
        model: 'openclaw/my-agent',
      });
      const openaiResponse = {
        id: 'chatcmpl-custom',
        object: 'chat.completion',
        created: 1234567890,
        model: 'openclaw/my-agent',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Hello!' },
            finish_reason: 'stop',
          },
        ],
      };
      mockJsonResponse(openaiResponse);

      await customClient.chat('Hi');
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.model).toBe('openclaw/my-agent');
    });

    it('returns empty string when no choices in response', async () => {
      const openaiResponse = {
        id: 'chatcmpl-456',
        object: 'chat.completion',
        created: 1234567890,
        model: 'claude-opus-4-5',
        choices: [],
      };
      mockJsonResponse(openaiResponse);

      const result = await client.chat('Hi');
      expect(result.response).toBe('');
    });

    it('sends Authorization header when gateway token is set', async () => {
      const openaiResponse = {
        id: 'chatcmpl-789',
        object: 'chat.completion',
        created: 1234567890,
        model: 'claude-opus-4-5',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
      };
      mockJsonResponse(openaiResponse);

      await client.chat('test');
      const headers = fetchSpy.mock.calls[0][1].headers;
      expect(headers['Authorization']).toBe('Bearer test-token');
    });

    it('does not send Authorization header when no token', async () => {
      const noTokenClient = new OpenClawClient('https://openclaw.example.com');
      const openaiResponse = {
        id: 'chatcmpl-000',
        object: 'chat.completion',
        created: 1234567890,
        model: 'claude-opus-4-5',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
      };
      mockJsonResponse(openaiResponse);

      await noTokenClient.chat('test');
      const headers = fetchSpy.mock.calls[0][1].headers;
      expect(headers['Authorization']).toBeUndefined();
    });

    it('sends x-openclaw-agent-id header when agentId is set', async () => {
      const agentClient = new OpenClawClient('https://openclaw.example.com', {
        gatewayToken: 'test-token',
        agentId: 'agent-1',
      });
      const openaiResponse = {
        id: 'chatcmpl-agent',
        object: 'chat.completion',
        created: 1234567890,
        model: 'claude-opus-4-5',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
      };
      mockJsonResponse(openaiResponse);

      await agentClient.chat('test');
      const headers = fetchSpy.mock.calls[0][1].headers;
      expect(headers['x-openclaw-agent-id']).toBe('agent-1');
    });

    it('does not send x-openclaw-agent-id header when no agentId', async () => {
      const openaiResponse = {
        id: 'chatcmpl-789',
        object: 'chat.completion',
        created: 1234567890,
        model: 'claude-opus-4-5',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
      };
      mockJsonResponse(openaiResponse);

      await client.chat('test');
      const headers = fetchSpy.mock.calls[0][1].headers;
      expect(headers['x-openclaw-agent-id']).toBeUndefined();
    });
  });

  describe('error handling', () => {
    it('throws OpenClawApiError on HTTP 500 for chat', async () => {
      fetchSpy.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        headers: { get: () => null },
        text: () => Promise.resolve(''),
      });

      await expect(client.chat('test')).rejects.toThrow(OpenClawApiError);
      await expect(client.chat('test')).rejects.toThrow(/500/);
    });

    it('throws OpenClawConnectionError on network failure', async () => {
      fetchSpy.mockRejectedValue(new TypeError('fetch failed'));
      await expect(client.chat('test')).rejects.toThrow(OpenClawConnectionError);
    });

    it('names the underlying network error instead of a bare "fetch failed"', async () => {
      const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:18789'), {
        code: 'ECONNREFUSED',
      });
      fetchSpy.mockRejectedValue(new TypeError('fetch failed', { cause }));
      await expect(client.chat('test')).rejects.toThrow(/ECONNREFUSED/);
    });

    function mockErrorResponse(status: number, statusText: string, body: string) {
      fetchSpy.mockResolvedValue({
        ok: false,
        status,
        statusText,
        headers: { get: () => null },
        text: () => Promise.resolve(body),
      });
    }

    it('passes the gateway error message on to the caller', async () => {
      mockErrorResponse(
        400,
        'Bad Request',
        JSON.stringify({
          error: { message: 'Unknown agent "sales"', type: 'invalid_request_error' },
        })
      );
      await expect(client.chat('test')).rejects.toThrow(/Unknown agent "sales"/);
    });

    it('passes the gateway error message on for a streamed request too', async () => {
      mockErrorResponse(429, 'Too Many Requests', '{"error":{"message":"rate limit reached"}}');
      await expect(client.chat('test', { onDelta: () => {} })).rejects.toThrow(
        /rate limit reached/
      );
    });

    it('explains a 401 as a token problem and a 404 as a disabled endpoint', async () => {
      mockErrorResponse(401, 'Unauthorized', '');
      await expect(client.chat('test')).rejects.toThrow(/OPENCLAW_GATEWAY_TOKEN/);
      mockErrorResponse(404, 'Not Found', 'Not Found');
      await expect(client.chat('test')).rejects.toThrow(/chatCompletions/);
    });

    it('does not quote an HTML error page or an oversized body', async () => {
      mockErrorResponse(502, 'Bad Gateway', '<html><body>nginx</body></html>');
      await expect(client.chat('test')).rejects.toThrow(/^API request failed: 502 Bad Gateway\.$/);
      mockErrorResponse(500, 'Internal Server Error', 'x'.repeat(5000));
      const error = await client.chat('test').catch((e: Error) => e);
      expect((error as Error).message.length).toBeLessThan(700);
    });

    it('throws OpenClawConnectionError on timeout (AbortError)', async () => {
      const abortError = new DOMException('The operation was aborted', 'AbortError');
      fetchSpy.mockRejectedValue(abortError);

      const fastClient = new OpenClawClient('https://openclaw.example.com', { timeoutMs: 100 });
      await expect(fastClient.chat('test')).rejects.toThrow(OpenClawConnectionError);
      await expect(fastClient.chat('test')).rejects.toThrow(/timed out/);
    });

    it('rejects responses with Content-Length exceeding 10MB', async () => {
      const oversizeLength = String(11 * 1024 * 1024);
      fetchSpy.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: {
          get: (name: string) => (name === 'content-length' ? oversizeLength : null),
        },
        text: () => Promise.resolve('{}'),
      });

      await expect(client.chat('test')).rejects.toThrow(OpenClawApiError);
      await expect(client.chat('test')).rejects.toThrow(/10MB/);
    });

    it('rejects responses with body exceeding 10MB', async () => {
      const largeBody = 'x'.repeat(10 * 1024 * 1024 + 1);
      fetchSpy.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: {
          get: () => null,
        },
        text: () => Promise.resolve(largeBody),
      });

      await expect(client.chat('test')).rejects.toThrow(OpenClawApiError);
      await expect(client.chat('test')).rejects.toThrow(/10MB/);
    });
  });

  describe('chat (streaming)', () => {
    function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
      const encoder = new TextEncoder();
      return new ReadableStream({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      });
    }

    function mockStreamResponse(chunks: string[]) {
      fetchSpy.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: () => null },
        body: sseStream(chunks),
      });
    }

    it('sets stream:true and accumulates deltas via onDelta', async () => {
      mockStreamResponse([
        'data: {"model":"openclaw","choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
        'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}\n\n',
        'data: [DONE]\n\n',
      ]);

      const deltas: string[] = [];
      const result = await client.chat('hi', {
        onDelta: (delta) => deltas.push(delta),
      });

      const requestBody = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
      expect(requestBody.stream).toBe(true);
      expect(deltas).toEqual(['Hel', 'lo']);
      expect(result.response).toBe('Hello');
      expect(result.model).toBe('openclaw');
      expect(result.usage?.total_tokens).toBe(3);
    });

    it('handles SSE lines split across reads', async () => {
      mockStreamResponse([
        'data: {"choices":[{"delta":{"con',
        'tent":"AB"}}]}\ndata: {"choices":[{"delta":{"content":"C"}}]}\n',
        'data: [DONE]\n',
      ]);

      const result = await client.chat('hi', { onDelta: () => {} });
      expect(result.response).toBe('ABC');
    });

    it('skips unparseable SSE lines without failing', async () => {
      mockStreamResponse([
        'data: not-json\n',
        ': keepalive comment\n',
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n',
        'data: [DONE]\n',
      ]);

      const result = await client.chat('hi', { onDelta: () => {} });
      expect(result.response).toBe('ok');
    });

    it('throws OpenClawApiError on non-2xx streaming response', async () => {
      fetchSpy.mockResolvedValue({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        headers: { get: () => null },
        body: null,
      });

      await expect(client.chat('hi', { onDelta: () => {} })).rejects.toThrow(OpenClawApiError);
    });

    it('completes when the stream ends without [DONE]', async () => {
      mockStreamResponse(['data: {"choices":[{"delta":{"content":"partial"}}]}\n']);

      const result = await client.chat('hi', { onDelta: () => {} });
      expect(result.response).toBe('partial');
    });

    it('does not drop a final event that arrives without a trailing newline', async () => {
      mockStreamResponse([
        'data: {"choices":[{"delta":{"content":"Hello "}}]}\n',
        'data: {"choices":[{"delta":{"content":"world"}}]}',
      ]);

      const result = await client.chat('hi', { onDelta: () => {} });
      expect(result.response).toBe('Hello world');
    });

    it('captures the trailing usage chunk that follows finish_reason', async () => {
      mockStreamResponse([
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
        'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n',
        'data: [DONE]\n',
      ]);

      const result = await client.chat('hi', { onDelta: () => {} });
      expect(result.response).toBe('hi');
      expect(result.usage?.total_tokens).toBe(4);
    });

    it('stops at a terminal finish_reason without waiting for [DONE]', async () => {
      // A buffering proxy may hold the socket open after the answer is done;
      // finish_reason is the signal that nothing more is coming.
      mockStreamResponse([
        'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n',
      ]);

      const result = await client.chat('hi', { onDelta: () => {} });
      expect(result.response).toBe('done');
    });

    it('returns a finished answer when the gateway keeps the stream open afterwards', async () => {
      // finish_reason, then a heartbeat, then silence. The heartbeat used to
      // re-arm the full idle timeout, so the completed answer was thrown away
      // and reported as "timed out".
      const encoder = new TextEncoder();
      fetchSpy.mockImplementation((_url: string, init: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"all done"},"finish_reason":"stop"}]}\n'
              )
            );
            setTimeout(() => controller.enqueue(encoder.encode(': keep-alive\n')), 20);
            init.signal?.addEventListener('abort', () =>
              controller.error(new DOMException('aborted', 'AbortError'))
            );
          },
        });
        return Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: { get: () => null },
          body,
        });
      });

      vi.useFakeTimers();
      try {
        const slowClient = new OpenClawClient('https://openclaw.example.com', {
          timeoutMs: 60_000,
        });
        const promise = slowClient.chat('hi', { onDelta: () => {} });
        const outcome = promise.then(
          (value) => ({ value }),
          (error: Error) => ({ error })
        );
        await vi.advanceTimersByTimeAsync(61_000);
        const settled = await outcome;
        expect(settled).toEqual({ value: expect.objectContaining({ response: 'all done' }) });
      } finally {
        vi.useRealTimers();
      }
    });

    it('flags a streamed answer cut off at the token limit', async () => {
      mockStreamResponse([
        'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}\n',
        'data: {"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}\n',
      ]);

      const result = await client.chat('hi', { onDelta: () => {} });
      expect(result.response).toBe('partial');
      expect(result.truncated).toBe(true);
    });

    it('splits on lone CR terminators', async () => {
      mockStreamResponse(['data: {"choices":[{"delta":{"content":"AB"}}]}\rdata: [DONE]\r']);

      const result = await client.chat('hi', { onDelta: () => {} });
      expect(result.response).toBe('AB');
    });

    it('requests an SSE response', async () => {
      mockStreamResponse(['data: {"choices":[{"delta":{"content":"x"}}]}\ndata: [DONE]\n']);

      await client.chat('hi', { onDelta: () => {} });
      const headers = fetchSpy.mock.calls[0][1].headers as Record<string, string>;
      expect(headers['Accept']).toBe('text/event-stream');
    });

    it('raises an error when the gateway reports a failure mid-stream', async () => {
      mockStreamResponse(['data: {"error":{"message":"upstream exploded"}}\n']);

      await expect(client.chat('hi', { onDelta: () => {} })).rejects.toThrow(/upstream exploded/);
    });

    it('raises an error instead of returning an empty success for a non-SSE body', async () => {
      // Gateway ignored stream:true and answered with plain JSON.
      mockStreamResponse(['{"choices":[{"message":{"content":"the real answer"}}]}']);

      await expect(client.chat('hi', { onDelta: () => {} })).rejects.toThrow(/no streamed content/);
    });

    it('reports a caller-initiated cancel as a cancellation, not a timeout', async () => {
      const controller = new AbortController();
      fetchSpy.mockImplementation((_url: string, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          );
        });
      });

      const promise = client.chat('hi', { onDelta: () => {}, signal: controller.signal });
      controller.abort();
      await expect(promise).rejects.toThrow(/cancelled/i);
    });
  });
});
