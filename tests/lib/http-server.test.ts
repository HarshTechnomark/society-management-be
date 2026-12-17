import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { HEADERS_TIMEOUT_MS, KEEP_ALIVE_TIMEOUT_MS, applyServerTimeouts } from '../../src/lib/http-server';

describe('applyServerTimeouts', () => {
  it('keeps idle sockets open longer than a 60 s proxy pool and headersTimeout above keepAliveTimeout', () => {
    const server = applyServerTimeouts(createServer());
    expect(server.keepAliveTimeout).toBe(KEEP_ALIVE_TIMEOUT_MS);
    expect(server.keepAliveTimeout).toBeGreaterThan(60_000);
    expect(server.headersTimeout).toBe(HEADERS_TIMEOUT_MS);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
  });
});
