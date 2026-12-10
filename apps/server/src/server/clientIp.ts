import { readEnv } from './env.js';

/**
 * Which proxy sits in front of the hosted server. It decides which request
 * header names the visitor's address, and that is a trust decision: the
 * address feeds the rate limit on `POST /api/rooms`, which takes no
 * credential, so a header the visitor can set is a rate limit the visitor can
 * switch off.
 *
 *  - `fly` (the default, unchanged behaviour): Fly's proxy overwrites
 *    `Fly-Client-IP`, so it is believed first.
 *  - `cloudfront` (`SYNCODE_PROXY=cloudfront`): CloudFront sets
 *    `CloudFront-Viewer-Address` itself when the origin request policy asks
 *    for it. Nothing strips a visitor's own `Fly-Client-IP`, and CloudFront
 *    APPENDS the real address to a visitor-supplied `X-Forwarded-For`, so
 *    neither `Fly-Client-IP` nor the first forwarded entry is believed here.
 *
 * Either mode is only as good as the network: the origin must be reachable
 * through the proxy alone (on AWS, a VPC origin plus a security group), or a
 * direct connection can send any header it likes.
 */
export type ProxyKind = 'fly' | 'cloudfront';

export function proxyKind(): ProxyKind {
  return readEnv('PROXY')?.trim().toLowerCase() === 'cloudfront' ? 'cloudfront' : 'fly';
}

/** Header lookup by lower-case name; both Hono and `IncomingMessage` fit. */
export type HeaderLookup = (name: string) => string | undefined;

/**
 * `CloudFront-Viewer-Address` is `<ip>:<port>`. An IPv6 address arrives either
 * bracketed (`[2001:db8::1]:46532`) or bare (`2001:db8::1:46532`); in both the
 * port is whatever follows the last colon.
 */
export function parseViewerAddress(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    const inner = end > 1 ? trimmed.slice(1, end) : '';
    return inner === '' ? undefined : inner;
  }
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= 0) return trimmed;
  return trimmed.slice(0, lastColon);
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== '' ? value.trim() : undefined;
}

export function resolveClientIp(
  header: HeaderLookup,
  remoteAddress: string | undefined,
  kind: ProxyKind = proxyKind(),
): string {
  const forwarded = nonEmpty(header('x-forwarded-for'))
    ?.split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');

  if (kind === 'cloudfront') {
    const viewer = nonEmpty(header('cloudfront-viewer-address'));
    const parsed = viewer === undefined ? undefined : parseViewerAddress(viewer);
    if (parsed !== undefined) return parsed;
    // The policy that adds the header is missing. The LAST forwarded entry is
    // the one CloudFront appended; everything before it is the visitor's.
    const last = forwarded?.[forwarded.length - 1];
    if (last !== undefined) return last;
    return remoteAddress ?? 'unknown';
  }

  const fly = nonEmpty(header('fly-client-ip'));
  if (fly !== undefined) return fly;
  const first = forwarded?.[0];
  if (first !== undefined) return first;
  return remoteAddress ?? 'unknown';
}

/**
 * Whether the visitor's connection to the proxy was HTTPS. CloudFront does not
 * send `X-Forwarded-Proto`; it sends `CloudFront-Forwarded-Proto` when the
 * origin request policy asks for it. Returns undefined when no proxy said.
 */
export function forwardedProto(header: HeaderLookup, kind: ProxyKind = proxyKind()): string | undefined {
  if (kind === 'cloudfront') {
    const cf = nonEmpty(header('cloudfront-forwarded-proto'));
    if (cf !== undefined) return cf.toLowerCase();
  }
  return nonEmpty(header('x-forwarded-proto'))?.split(',')[0]?.trim().toLowerCase();
}
