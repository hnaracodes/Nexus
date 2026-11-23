import { describe, expect, it } from 'vitest';
import { isBlockedAddress } from '../../src/server/create.js';

/**
 * Both directions (CLAUDE.md §9). The guard once refused EVERY public IPv4
 * address — an `::ffff:0:0/96` rule in Node's BlockList matched plain IPv4 —
 * and the suite stayed green because it only ever asserted refusals.
 */
describe('clone host guard', () => {
  it('ALLOWS public addresses (github.com, public DNS, public IPv6)', () => {
    for (const address of ['140.82.112.3', '140.82.114.4', '8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888']) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
  });

  it('refuses private, loopback, link-local, metadata and reserved IPv4', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '240.0.0.1']) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });

  it('refuses private IPv4 smuggled inside IPv6, in every spelling', () => {
    for (const address of ['::ffff:127.0.0.1', '::ffff:7f00:1', '::FFFF:10.0.0.1', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:192.168.0.1', '::ffff:0:0']) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });

  it('allows a public IPv4 written as IPv4-mapped IPv6', () => {
    expect(isBlockedAddress('::ffff:140.82.112.3')).toBe(false);
    expect(isBlockedAddress('::ffff:8c52:7003')).toBe(false);
  });

  it('refuses IPv6 loopback, link-local and unique-local', () => {
    for (const address of ['::1', 'fe80::1', 'fd12:3456::1', 'fc00::1']) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });
});
