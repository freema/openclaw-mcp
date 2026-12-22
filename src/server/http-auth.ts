/**
 * Auth resolution for the HTTP transport.
 *
 * OAuth is mandatory in HTTP mode. Before 1.8.0 the HTTP transport ran without
 * authentication unless AUTH_ENABLED=true was set, so a plain `docker run` of
 * the published image exposed every tool to anyone who could reach the port.
 * The only way to run HTTP without auth is now the explicit
 * `--dangerously-disable-auth` / MCP_DANGEROUSLY_DISABLE_AUTH=true opt-out.
 */

import type { AuthProviderConfig } from '../auth/provider.js';

export interface HttpAuthInput {
  host: string;
  /** AUTH_ENABLED / --auth. `undefined` when not set; it no longer controls the default. */
  authEnabled: boolean | undefined;
  dangerouslyDisableAuth: boolean;
  clientId: string | undefined;
  clientSecret: string | undefined;
  redirectUris: string[] | undefined;
  allowDcr: boolean;
  allowDcrPublic: boolean;
  /** MCP_ISSUER_URL. A non-loopback issuer means clients reach the server from outside. */
  issuerUrl?: string | undefined;
  /** ALLOWED_HOSTS, already split. A non-loopback entry means a proxy forwards a public Host. */
  allowedHosts?: string[] | undefined;
  /** TRUST_PROXY, already parsed. Anything but unset/false means a reverse proxy is in front. */
  trustProxy?: boolean | number | string | undefined;
}

export type HttpAuthResolution =
  | { ok: true; authConfig: AuthProviderConfig | undefined; info: string[]; warnings: string[] }
  | { ok: false; error: string };

const CLIENT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/;
const MIN_CLIENT_SECRET_LENGTH = 32;

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

/** Hostname of a `host[:port]` / `[v6]:port` / bare-v6 value, lower-cased. */
function hostnameOf(value: string): string {
  const trimmed = value.trim().toLowerCase();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(trimmed);
  if (bracketed) return bracketed[1];
  // A bare IPv6 address has several colons; only strip a port from host:port.
  if ((trimmed.match(/:/g) ?? []).length === 1) return trimmed.replace(/:\d+$/, '');
  return trimmed;
}

/**
 * Why this configuration is reachable from beyond loopback, or `undefined`
 * when it is not. The bind address alone is not enough: a server bound to
 * 127.0.0.1 behind a reverse proxy or tunnel is public all the same, and that
 * setup is exactly what MCP_ISSUER_URL, ALLOWED_HOSTS and TRUST_PROXY are for.
 */
export function publicExposureReason(
  input: Pick<HttpAuthInput, 'host' | 'issuerUrl' | 'allowedHosts' | 'trustProxy'>
): string | undefined {
  if (!isLoopbackHost(hostnameOf(input.host))) {
    return `HOST="${input.host}" is not loopback`;
  }
  if (input.issuerUrl) {
    let issuerHost: string | undefined;
    try {
      issuerHost = hostnameOf(new URL(input.issuerUrl).hostname);
    } catch {
      // An unparseable issuer is rejected elsewhere; treat it as public here.
    }
    if (!issuerHost || !isLoopbackHost(issuerHost)) {
      return `MCP_ISSUER_URL="${input.issuerUrl}" is not a loopback address`;
    }
  }
  const publicHost = input.allowedHosts?.find((host) => !isLoopbackHost(hostnameOf(host)));
  if (publicHost) {
    return `ALLOWED_HOSTS contains the non-loopback host "${publicHost}"`;
  }
  if (input.trustProxy !== undefined && input.trustProxy !== false && input.trustProxy !== 0) {
    return `TRUST_PROXY="${String(input.trustProxy)}" says a reverse proxy is in front`;
  }
  return undefined;
}

export function resolveHttpAuth(input: HttpAuthInput): HttpAuthResolution {
  if (input.dangerouslyDisableAuth) {
    const warnings = [
      'WARNING: MCP_DANGEROUSLY_DISABLE_AUTH is set — OAuth is DISABLED. Anyone who can reach ' +
        `${input.host} can call every tool and talk to your OpenClaw gateway. ` +
        'Only use this behind a proxy that authenticates requests, or on a trusted loopback setup.',
    ];
    if (input.clientId || input.clientSecret) {
      warnings.push(
        'WARNING: MCP_CLIENT_ID / MCP_CLIENT_SECRET are set but ignored because auth is disabled.'
      );
    }
    return { ok: true, authConfig: undefined, info: [], warnings };
  }

  if (input.authEnabled === false) {
    return {
      ok: false,
      error:
        'AUTH_ENABLED=false no longer disables authentication — OAuth is mandatory for the HTTP ' +
        'transport since 1.8.0. Remove AUTH_ENABLED and set MCP_CLIENT_ID + MCP_CLIENT_SECRET, ' +
        'or set MCP_DANGEROUSLY_DISABLE_AUTH=true (--dangerously-disable-auth) if you really ' +
        'want an unauthenticated server. Refusing to start.',
    };
  }

  if (!input.clientId) {
    return {
      ok: false,
      error:
        'The HTTP transport requires OAuth: set MCP_CLIENT_ID and MCP_CLIENT_SECRET ' +
        '(generate the secret with: openssl rand -hex 32). To run without authentication, ' +
        'set MCP_DANGEROUSLY_DISABLE_AUTH=true (--dangerously-disable-auth). Refusing to start.',
    };
  }

  if (!CLIENT_ID_PATTERN.test(input.clientId)) {
    return {
      ok: false,
      error:
        'MCP_CLIENT_ID is invalid. Must be 3-64 characters, alphanumeric/dashes/underscores, start with a letter or digit.',
    };
  }

  if (!input.clientSecret || input.clientSecret.length < MIN_CLIENT_SECRET_LENGTH) {
    return {
      ok: false,
      error: `MCP_CLIENT_SECRET must be at least ${MIN_CLIENT_SECRET_LENGTH} characters. Generate one with: openssl rand -hex 32`,
    };
  }

  const info = [`OAuth client ID: ${input.clientId}`];
  const warnings: string[] = [];

  if (!input.redirectUris || input.redirectUris.length === 0) {
    warnings.push(
      'WARNING: MCP_REDIRECT_URIS is not set — /authorize accepts any redirect_uri, so an ' +
        'authorization code can be sent to a callback you do not control. Set it in production, ' +
        'e.g. for Claude: MCP_REDIRECT_URIS=https://claude.ai/api/mcp/auth_callback,' +
        'https://claude.com/api/mcp/auth_callback'
    );
  }

  if (input.allowDcr) {
    // DCR + auto-approve = any reachable client can self-register and obtain
    // a bearer token without user interaction. Refuse any configuration that
    // is reachable from beyond loopback unless the operator explicitly opts
    // in via the escape hatch.
    const exposure = publicExposureReason(input);
    if (exposure && !input.allowDcrPublic) {
      return {
        ok: false,
        error:
          `MCP_DANGEROUSLY_ALLOW_DCR=true is set but ${exposure}. ` +
          'Dynamic Client Registration combined with a publicly reachable server allows ' +
          'anyone who can reach it to obtain a token. Keep the server loopback-only ' +
          '(HOST=127.0.0.1, no public MCP_ISSUER_URL / ALLOWED_HOSTS / TRUST_PROXY), or set ' +
          'MCP_DANGEROUSLY_ALLOW_DCR_PUBLIC=true to override. Refusing to start.',
      };
    }
    warnings.push(
      'WARNING: MCP_DANGEROUSLY_ALLOW_DCR is enabled — OAuth Dynamic Client Registration is open. ' +
        'Any client that can reach this server may self-register and obtain tokens. ' +
        'Use for local development only.'
    );
    if (input.allowDcrPublic) {
      warnings.push(
        'WARNING: MCP_DANGEROUSLY_ALLOW_DCR_PUBLIC=true — DCR is exposed beyond loopback. ' +
          'You have explicitly accepted the risk.'
      );
    }
  }

  return {
    ok: true,
    authConfig: {
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      redirectUris: input.redirectUris,
      allowDynamicRegistration: input.allowDcr,
    },
    info,
    warnings,
  };
}
