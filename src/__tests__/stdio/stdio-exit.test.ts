import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ENTRY = fileURLToPath(new URL('../../index.ts', import.meta.url));

/**
 * Run the real stdio server, send it the given JSON-RPC lines, close stdin and
 * report whether the process exits on its own.
 */
function runStdioSession(lines: unknown[]): Promise<{ exited: boolean; code: number | null }> {
  return new Promise((resolve, reject) => {
    // tsup injects __PKG_VERSION__ at build time; define it for the source run.
    const defineVersion = 'data:text/javascript,globalThis.__PKG_VERSION__="0.0.0-test"';
    const child = spawn(process.execPath, ['--import', defineVersion, '--import', 'tsx', ENTRY], {
      env: {
        ...process.env,
        // Nothing listens here: the async task fails fast, the processor keeps running.
        OPENCLAW_URL: 'http://127.0.0.1:9',
        OPENCLAW_TIMEOUT_MS: '2000',
        OPENCLAW_INSTANCES: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.on('error', reject);

    let stdout = '';
    child.stderr.resume();
    let closed = false;
    const expectedReplies = lines.filter(
      (line) => typeof line === 'object' && line !== null && 'id' in line
    ).length;
    const closeStdinOnce = () => {
      if (closed) return;
      closed = true;
      child.stdin.end();
    };
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      // Close stdin once every request has been answered, like a client quitting.
      if (stdout.split('\n').filter(Boolean).length >= expectedReplies) closeStdinOnce();
    });

    const killTimer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ exited: false, code: null });
    }, 8000);
    child.on('exit', (code) => {
      clearTimeout(killTimer);
      resolve({ exited: true, code });
    });

    for (const line of lines) {
      child.stdin.write(JSON.stringify(line) + '\n');
    }
  });
}

describe('stdio transport', () => {
  it('exits when the client disconnects, even after an async task was started', async () => {
    const result = await runStdioSession([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'stdio-exit-test', version: '0' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'openclaw_chat_async', arguments: { message: 'hello' } },
      },
    ]);

    expect(result.exited).toBe(true);
    expect(result.code).toBe(0);
  }, 15000);
});
