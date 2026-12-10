import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from '../../src/server/index.js';
import {
  forwardedProto,
  parseViewerAddress,
  proxyKind,
  resolveClientIp,
} from '../../src/server/clientIp.js';
import { __resetRateLimits } from '../../src/server/rate-limit.js';

const lookup = (headers: Record<string, string>) => (name: string) => headers[name];

describe('parseViewerAddress', () => {
  it('drops the port from an IPv4 address', () => {
    expect(parseViewerAddress('198.51.100.10:46532')).toBe('198.51.100.10');
  });

  it('drops the port from a bare IPv6 address', () => {
    expect(parseViewerAddress('2001:db8::1:46532')).toBe('2001:db8::1');
  });

  it('reads a bracketed IPv6 address', () => {
    expect(parseViewerAddress('[2001:db8::1]:46532')).toBe('2001:db8::1');
  });

  it('refuses an empty value', () => {
    expect(parseViewerAddress('  ')).toBeUndefined();
    expect(parseViewerAddress('[]:1')).toBeUndefined();
  });
});

describe('resolveClientIp behind Fly (the default)', () => {
  it('believes Fly-Client-IP first', () => {
    const ip = resolveClientIp(
      lookup({ 'fly-client-ip': '203.0.113.1', 'x-forwarded-for': '203.0.113.2' }),
      '10.0.0.1',
      'fly',
    );
    expect(ip).toBe('203.0.113.1');
  });

  it('falls back to the first forwarded entry, then the socket', () => {
    expect(resolveClientIp(lookup({ 'x-forwarded-for': '203.0.113.2, 10.0.0.9' }), '10.0.0.1', 'fly')).toBe(
      '203.0.113.2',
    );
    expect(resolveClientIp(lookup({}), '10.0.0.1', 'fly')).toBe('10.0.0.1');
    expect(resolveClientIp(lookup({}), undefined, 'fly')).toBe('unknown');
  });

  it('does not believe a CloudFront header nobody in front of us sets', () => {
    const ip = resolveClientIp(lookup({ 'cloudfront-viewer-address': '198.51.100.10:1' }), '10.0.0.1', 'fly');
    expect(ip).toBe('10.0.0.1');
  });
});

describe('resolveClientIp behind CloudFront', () => {
  it('believes CloudFront-Viewer-Address', () => {
    const ip = resolveClientIp(lookup({ 'cloudfront-viewer-address': '198.51.100.10:46532' }), '10.0.0.1', 'cloudfront');
    expect(ip).toBe('198.51.100.10');
  });

  it('ignores a visitor-supplied Fly-Client-IP and first forwarded entry', () => {
    const ip = resolveClientIp(
      lookup({
        'fly-client-ip': '203.0.113.66',
        'x-forwarded-for': '203.0.113.77, 198.51.100.10',
        'cloudfront-viewer-address': '198.51.100.10:46532',
      }),
      '10.0.0.1',
      'cloudfront',
    );
    expect(ip).toBe('198.51.100.10');
  });

  it('without the viewer header, takes the LAST forwarded entry, never the first', () => {
    const ip = resolveClientIp(
      lookup({ 'fly-client-ip': '203.0.113.66', 'x-forwarded-for': '203.0.113.77, 198.51.100.10' }),
      '10.0.0.1',
      'cloudfront',
    );
    expect(ip).toBe('198.51.100.10');
  });

  it('falls back to the socket when no header is present', () => {
    expect(resolveClientIp(lookup({ 'fly-client-ip': '203.0.113.66' }), '10.0.0.1', 'cloudfront')).toBe('10.0.0.1');
  });
});

describe('forwardedProto', () => {
  it('reads X-Forwarded-Proto behind Fly', () => {
    expect(forwardedProto(lookup({ 'x-forwarded-proto': 'https' }), 'fly')).toBe('https');
    expect(forwardedProto(lookup({ 'cloudfront-forwarded-proto': 'https' }), 'fly')).toBeUndefined();
  });

  it('reads CloudFront-Forwarded-Proto behind CloudFront', () => {
    expect(forwardedProto(lookup({ 'cloudfront-forwarded-proto': 'https' }), 'cloudfront')).toBe('https');
    expect(forwardedProto(lookup({}), 'cloudfront')).toBeUndefined();
  });
});

describe('SYNCODE_PROXY selects the proxy', () => {
  const previous = process.env['SYNCODE_PROXY'];
  afterEach(() => {
    if (previous === undefined) delete process.env['SYNCODE_PROXY'];
    else process.env['SYNCODE_PROXY'] = previous;
  });

  it('defaults to fly and accepts cloudfront', () => {
    delete process.env['SYNCODE_PROXY'];
    expect(proxyKind()).toBe('fly');
    process.env['SYNCODE_PROXY'] = 'CloudFront';
    expect(proxyKind()).toBe('cloudfront');
    process.env['SYNCODE_PROXY'] = 'something-else';
    expect(proxyKind()).toBe('fly');
  });
});

// The seam: the real route, the real rate limiter, the env switch.
describe('POST /api/rooms rate limit behind CloudFront', () => {
  let port = 0;
  let started: ReturnType<typeof createServer>;
  const saved: Record<string, string | undefined> = {};
  const ENV: Record<string, string> = {
    SYNCODE_PROXY: 'cloudfront',
    SYNCODE_ROOM_RATE_LIMIT: '2',
    SYNCODE_ROOM_RATE_WINDOW_MS: '60000',
  };

  beforeAll(async () => {
    for (const [name, value] of Object.entries(ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    started = createServer();
    await new Promise<void>((resolve) => {
      started.server.listen(0, '127.0.0.1', () => {
        port = (started.server.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    for (const name of Object.keys(ENV)) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    await new Promise<void>((resolve) => started.server.close(() => resolve()));
  });

  afterEach(() => __resetRateLimits());

  // Not a real key shape: the rate limit runs before validation, so this gets
  // a 400 without ever starting an agent session.
  const create = (headers: Record<string, string>) =>
    fetch(`http://127.0.0.1:${port}/api/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ apiKey: 'not-a-real-key' }),
    });

  it('a forged Fly-Client-IP or X-Forwarded-For does not buy a fresh bucket', async () => {
    const viewer = { 'CloudFront-Viewer-Address': '198.51.100.10:46532' };
    expect((await create(viewer)).status).toBe(400);
    expect((await create(viewer)).status).toBe(400);
    expect((await create(viewer)).status).toBe(429);

    const forged = await create({
      ...viewer,
      'Fly-Client-IP': '203.0.113.66',
      'X-Forwarded-For': '203.0.113.77, 198.51.100.10',
    });
    expect(forged.status).toBe(429);
  });

  it('a different viewer address gets its own bucket', async () => {
    const first = { 'CloudFront-Viewer-Address': '198.51.100.10:46532' };
    await create(first);
    await create(first);
    expect((await create(first)).status).toBe(429);

    const other = await create({ 'CloudFront-Viewer-Address': '198.51.100.11:5000' });
    expect(other.status).toBe(400);
  });
});
