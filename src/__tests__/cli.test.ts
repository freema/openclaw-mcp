import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildCli, parseArguments, parseTimeoutMs } from '../cli.js';

describe('parseArguments', () => {
  const originalArgv = process.argv;

  afterEach(() => {
    process.argv = originalArgv;
  });

  it('keeps the last value of a repeated --transport flag', () => {
    // The Docker ENTRYPOINT already passes `--transport http`; a user adding it
    // again must not turn transport into an array and fall back to stdio.
    process.argv = ['node', 'openclaw-mcp', '--transport', 'http', '--transport', 'http'];
    expect(parseArguments('0.0.0-test').transport).toBe('http');
  });

  it('uses the later value when --transport is given twice with different values', () => {
    process.argv = ['node', 'openclaw-mcp', '--transport', 'http', '--transport', 'stdio'];
    expect(parseArguments('0.0.0-test').transport).toBe('stdio');
  });

  describe('secrets and --help', () => {
    const SECRETS = {
      OPENCLAW_GATEWAY_TOKEN: 'gw-token-must-not-leak',
      MCP_CLIENT_SECRET: 'client-secret-must-not-leak',
    };
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const [key, value] of Object.entries(SECRETS)) {
        saved[key] = process.env[key];
        process.env[key] = value;
      }
    });

    afterEach(() => {
      for (const key of Object.keys(SECRETS)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    });

    it('does not print secrets from the environment in --help', async () => {
      const help = await buildCli('0.0.0-test', []).getHelp();
      expect(help).toContain('--gateway-token');
      expect(help).toContain('--client-secret');
      for (const value of Object.values(SECRETS)) {
        expect(help).not.toContain(value);
      }
    });

    it('still reads the secrets from the environment', () => {
      process.argv = ['node', 'openclaw-mcp'];
      const args = parseArguments('0.0.0-test');
      expect(args.gatewayToken).toBe(SECRETS.OPENCLAW_GATEWAY_TOKEN);
      expect(args.clientSecret).toBe(SECRETS.MCP_CLIENT_SECRET);
      expect(args.instances[0].token).toBe(SECRETS.OPENCLAW_GATEWAY_TOKEN);
    });

    it('lets a flag override the environment', () => {
      process.argv = ['node', 'openclaw-mcp', '--gateway-token', 'from-flag'];
      expect(parseArguments('0.0.0-test').gatewayToken).toBe('from-flag');
    });
  });

  describe('timeout', () => {
    const savedTimeout = process.env.OPENCLAW_TIMEOUT_MS;

    afterEach(() => {
      if (savedTimeout === undefined) delete process.env.OPENCLAW_TIMEOUT_MS;
      else process.env.OPENCLAW_TIMEOUT_MS = savedTimeout;
    });

    it('defaults to 120000 ms', () => {
      delete process.env.OPENCLAW_TIMEOUT_MS;
      process.argv = ['node', 'openclaw-mcp'];
      expect(parseArguments('0.0.0-test').timeout).toBe(120000);
    });

    it('reads OPENCLAW_TIMEOUT_MS and --timeout', () => {
      process.env.OPENCLAW_TIMEOUT_MS = '5000';
      process.argv = ['node', 'openclaw-mcp'];
      expect(parseArguments('0.0.0-test').timeout).toBe(5000);
      process.argv = ['node', 'openclaw-mcp', '--timeout', '7000'];
      expect(parseArguments('0.0.0-test').timeout).toBe(7000);
    });

    it('rejects a non-numeric OPENCLAW_TIMEOUT_MS instead of producing NaN', () => {
      process.env.OPENCLAW_TIMEOUT_MS = '2m';
      process.argv = ['node', 'openclaw-mcp'];
      expect(() => parseArguments('0.0.0-test')).toThrow(/OPENCLAW_TIMEOUT_MS/);
    });

    it('rejects a non-numeric --timeout', () => {
      delete process.env.OPENCLAW_TIMEOUT_MS;
      process.argv = ['node', 'openclaw-mcp', '--timeout', 'abc'];
      expect(() => parseArguments('0.0.0-test')).toThrow(/--timeout/);
    });

    it('rejects zero and negative values', () => {
      expect(() => parseTimeoutMs('0', 'x')).toThrow();
      expect(() => parseTimeoutMs(-5, 'x')).toThrow();
      expect(parseTimeoutMs(' 1500 ', 'x')).toBe(1500);
    });
  });
});
