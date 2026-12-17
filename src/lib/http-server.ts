import type { Server } from 'node:http';

/**
 * Keep-alive above the common reverse-proxy idle timeout (60 s: Next rewrites/undici, nginx, AWS ALB). Node's default is
 * 5 s, so a proxy could reuse a pooled socket the backend had just closed → "socket hang up" (ECONNRESET) with no
 * backend log line. `headersTimeout` must be above `keepAliveTimeout` (Node docs).
 */
export const KEEP_ALIVE_TIMEOUT_MS = 65_000;
export const HEADERS_TIMEOUT_MS = 66_000;

export function applyServerTimeouts<T extends Server>(server: T): T {
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  return server;
}
