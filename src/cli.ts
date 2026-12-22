import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { DEFAULT_OPENCLAW_URL, DEFAULT_MODEL } from './config/constants.js';
import type { InstanceConfig } from './openclaw/types.js';

export interface CliArgs {
  openclawUrl: string;
  gatewayToken: string | undefined;
  agentId: string | undefined;
  model: string;
  transport: 'stdio' | 'http' | 'sse';
  port: number;
  host: string;
  timeout: number;
  debug: boolean;
  authEnabled: boolean | undefined;
  dangerouslyDisableAuth: boolean;
  clientId: string | undefined;
  clientSecret: string | undefined;
  issuerUrl: string | undefined;
  redirectUris: string[] | undefined;
  allowDcr: boolean;
  trustProxy: string | undefined;
  allowedHosts: string | undefined;
  instances: InstanceConfig[];
}

/** `'true'` / `'false'` → boolean; anything else (including unset) → undefined. */
export function parseEnvBoolean(value: string | undefined): boolean | undefined {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

/**
 * Parse a millisecond timeout. `parseInt` alone turns a typo such as
 * `OPENCLAW_TIMEOUT_MS=2m` or `--timeout abc` into NaN, and a NaN delay makes
 * every gateway request time out immediately.
 */
export function parseTimeoutMs(value: unknown, source: string): number {
  const parsed =
    typeof value === 'number' ? value : /^\s*\d+\s*$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${source} must be a positive number of milliseconds, got "${String(value)}"`);
  }
  return Math.floor(parsed);
}

/**
 * Build the yargs parser. Secrets (gateway token, client secret) deliberately
 * have NO yargs `default`: yargs prints defaults in `--help`, which would put
 * the secret from the environment on the terminal and into CI logs. Their
 * environment fallback is applied after parsing instead.
 */
export function buildCli(version: string, rawArgs: string[] = hideBin(process.argv)) {
  return (
    yargs(rawArgs)
      // A repeated flag keeps its last value instead of becoming an array. The
      // Docker image's ENTRYPOINT already passes `--transport http`, so
      // `docker run image --transport http` used to turn transport into
      // ['http', 'http'], which matched no transport and fell back to stdio.
      .parserConfiguration({ 'duplicate-arguments-array': false })
      .version(version)
      .option('openclaw-url', {
        alias: 'u',
        type: 'string',
        description: 'OpenClaw gateway URL',
        default: process.env.OPENCLAW_URL || DEFAULT_OPENCLAW_URL,
      })
      .option('gateway-token', {
        type: 'string',
        description:
          'Bearer token for OpenClaw gateway authentication [env: OPENCLAW_GATEWAY_TOKEN]',
      })
      .option('agent-id', {
        type: 'string',
        description: 'Agent ID for OpenClaw agent routing (e.g. "main")',
        default: process.env.OPENCLAW_AGENT_ID || undefined,
      })
      .option('model', {
        alias: 'm',
        type: 'string',
        description: 'Model name for chat completions',
        default: process.env.OPENCLAW_MODEL || DEFAULT_MODEL,
      })
      .option('transport', {
        alias: 't',
        type: 'string',
        choices: ['stdio', 'http', 'sse'] as const,
        description:
          'Transport mode (stdio for local, http for remote; "sse" was removed in v2.0 and exits with an error)',
        default: 'stdio',
      })
      .option('port', {
        alias: 'p',
        type: 'number',
        description: 'Port for HTTP server',
        default: parseInt(process.env.PORT || '3000', 10),
      })
      .option('host', {
        type: 'string',
        description: 'Host for HTTP server',
        default: process.env.HOST || '0.0.0.0',
      })
      .option('allowed-hosts', {
        type: 'string',
        description:
          'Comma-separated extra hostnames accepted by DNS-rebinding protection ' +
          '(for reverse proxies that preserve the public Host header)',
        default: process.env.ALLOWED_HOSTS || undefined,
      })
      .option('timeout', {
        type: 'number',
        description: 'Request timeout in milliseconds [env: OPENCLAW_TIMEOUT_MS] [default: 120000]',
      })
      .option('debug', {
        type: 'boolean',
        description: 'Enable debug logging',
        default: process.env.DEBUG === 'true' || process.env.NODE_ENV === 'development',
      })
      .option('auth', {
        type: 'boolean',
        description:
          'Deprecated: OAuth is always required in HTTP mode. --no-auth / AUTH_ENABLED=false ' +
          'now refuses to start; use --dangerously-disable-auth instead',
        default: parseEnvBoolean(process.env.AUTH_ENABLED ?? process.env.OAUTH_ENABLED),
      })
      .option('dangerously-disable-auth', {
        type: 'boolean',
        description:
          'Run the HTTP transport WITHOUT authentication. Anyone who can reach the port can use ' +
          'every tool. Only for setups where a proxy in front authenticates requests',
        default: process.env.MCP_DANGEROUSLY_DISABLE_AUTH === 'true',
      })
      .option('client-id', {
        type: 'string',
        description: 'MCP OAuth client ID',
        default: process.env.MCP_CLIENT_ID || undefined,
      })
      .option('client-secret', {
        type: 'string',
        description: 'MCP OAuth client secret [env: MCP_CLIENT_SECRET]',
      })
      .option('issuer-url', {
        type: 'string',
        description: 'OAuth issuer URL (for HTTPS behind reverse proxy)',
        default: process.env.MCP_ISSUER_URL || undefined,
      })
      .option('redirect-uris', {
        type: 'string',
        description: 'Allowed OAuth redirect URIs (comma-separated)',
        default: process.env.MCP_REDIRECT_URIS || undefined,
      })
      .option('allow-dcr', {
        type: 'boolean',
        description:
          'Allow OAuth Dynamic Client Registration (Cursor/Windsurf compatibility, dev-only)',
        default: process.env.MCP_DANGEROUSLY_ALLOW_DCR === 'true',
      })
      .option('trust-proxy', {
        type: 'string',
        description:
          'Express trust proxy setting when behind a reverse proxy (e.g. "1", "true", or a CIDR)',
        default: process.env.TRUST_PROXY || undefined,
      })
      .help()
  );
}

export function parseArguments(version: string): CliArgs {
  const argv = buildCli(version).parseSync();

  const gatewayToken =
    (argv['gateway-token'] as string | undefined) ||
    process.env.OPENCLAW_GATEWAY_TOKEN ||
    undefined;
  const clientSecret =
    (argv['client-secret'] as string | undefined) || process.env.MCP_CLIENT_SECRET || undefined;
  const timeout =
    argv.timeout !== undefined
      ? parseTimeoutMs(argv.timeout, '--timeout')
      : process.env.OPENCLAW_TIMEOUT_MS
        ? parseTimeoutMs(process.env.OPENCLAW_TIMEOUT_MS, 'OPENCLAW_TIMEOUT_MS')
        : 120000;

  // Build instance configs: OPENCLAW_INSTANCES takes precedence, otherwise single-instance from existing env vars
  let instances: InstanceConfig[];
  const instancesEnv = process.env.OPENCLAW_INSTANCES;

  if (instancesEnv) {
    try {
      const parsed = JSON.parse(instancesEnv);
      if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error('OPENCLAW_INSTANCES must be a non-empty JSON array');
      }
      // Validate each item has required fields
      for (const item of parsed) {
        if (!item || typeof item.name !== 'string' || !item.name.trim()) {
          throw new Error(
            'Each instance in OPENCLAW_INSTANCES must have a non-empty string "name"'
          );
        }
        if (typeof item.url !== 'string' || !item.url.trim()) {
          throw new Error(`Instance "${item.name}": must have a non-empty string "url"`);
        }
      }
      // Apply global timeout fallback for instances that don't specify their own
      instances = (parsed as InstanceConfig[]).map((cfg) => ({
        ...cfg,
        agentId: cfg.agentId ?? (argv['agent-id'] as string | undefined),
        timeout: cfg.timeout ?? timeout,
      }));
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(`OPENCLAW_INSTANCES contains invalid JSON: ${error.message}`);
      }
      throw error;
    }
  } else {
    // Backward-compatible: single instance from existing env vars / CLI args
    instances = [
      {
        name: 'default',
        url: argv['openclaw-url'] as string,
        token: gatewayToken,
        agentId: argv['agent-id'] as string | undefined,
        timeout,
        default: true,
      },
    ];
  }

  return {
    openclawUrl: argv['openclaw-url'] as string,
    gatewayToken,
    agentId: argv['agent-id'] as string | undefined,
    model: argv.model as string,
    transport: argv.transport as 'stdio' | 'http' | 'sse',
    port: argv.port,
    host: argv.host,
    timeout,
    debug: argv.debug,
    authEnabled: argv.auth as boolean | undefined,
    dangerouslyDisableAuth: argv['dangerously-disable-auth'] as boolean,
    clientId: argv['client-id'] as string | undefined,
    clientSecret,
    issuerUrl: argv['issuer-url'] as string | undefined,
    redirectUris: argv['redirect-uris']
      ? (argv['redirect-uris'] as string)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
    allowDcr: argv['allow-dcr'] as boolean,
    trustProxy: argv['trust-proxy'] as string | undefined,
    allowedHosts: argv['allowed-hosts'] as string | undefined,
    instances,
  };
}
