import { describe, expect, it } from 'vitest';
import { handleOpenclawStatus } from '../../../mcp/tools/status.js';
import { handleOpenclawChat } from '../../../mcp/tools/chat.js';
import type { InstanceRegistry } from '../../../openclaw/registry.js';

function registryWith(client: object): InstanceRegistry {
  return {
    resolve: () => ({ name: 'default', client }),
  } as unknown as InstanceRegistry;
}

describe('openclaw_status tool', () => {
  it('marks an unusable gateway as a tool error', async () => {
    const result = await handleOpenclawStatus(
      registryWith({ health: async () => ({ status: 'error', message: 'Gateway rejected…' }) }),
      {}
    );
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 'error',
      instance: 'default',
    });
  });

  it('returns a plain success for a healthy gateway', async () => {
    const result = await handleOpenclawStatus(
      registryWith({ health: async () => ({ status: 'ok', message: 'Gateway responding' }) }),
      {}
    );
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text).status).toBe('ok');
  });
});

describe('openclaw_chat tool', () => {
  it('tells the user when the answer was cut off at the token limit', async () => {
    const result = await handleOpenclawChat(
      registryWith({ chat: async () => ({ response: 'half an ans', truncated: true }) }),
      { message: 'hi' }
    );
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/^half an ans\n\n\[Note: .*incomplete/);
  });

  it('returns a complete answer unchanged', async () => {
    const result = await handleOpenclawChat(
      registryWith({ chat: async () => ({ response: 'full answer' }) }),
      { message: 'hi' }
    );
    expect(result.content[0].text).toBe('full answer');
  });
});
