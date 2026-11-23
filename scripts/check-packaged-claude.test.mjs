import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPackagedClaude, detectBinaryArch } from './check-packaged-claude.mjs';

function macho(cpu) {
  const b = Buffer.alloc(2 * 1024 * 1024);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(cpu, 4);
  return b;
}
function elf(machine) {
  const b = Buffer.alloc(2 * 1024 * 1024);
  b.set([0x7f, 0x45, 0x4c, 0x46], 0);
  b.writeUInt16LE(machine, 18);
  return b;
}
function pe(machine) {
  const b = Buffer.alloc(2 * 1024 * 1024);
  b.set([0x4d, 0x5a], 0);
  b.writeUInt32LE(0x80, 0x3c);
  b.writeUInt32LE(0x00004550, 0x80);
  b.writeUInt16LE(machine, 0x84);
  return b;
}
function resources(packages) {
  const dir = mkdtempSync(join(tmpdir(), 'pkgclaude-'));
  for (const [name, file, bytes] of packages) {
    const d = join(dir, 'app.asar.unpacked', 'node_modules', '@anthropic-ai', name);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, file), bytes);
  }
  return dir;
}

test('detectBinaryArch reads Mach-O, ELF and PE headers', () => {
  assert.deepEqual(detectBinaryArch(macho(0x0100000c)), { format: 'macho', arch: 'arm64' });
  assert.deepEqual(detectBinaryArch(macho(0x01000007)), { format: 'macho', arch: 'x64' });
  assert.deepEqual(detectBinaryArch(elf(62)), { format: 'elf', arch: 'x64' });
  assert.deepEqual(detectBinaryArch(pe(0x8664)), { format: 'pe', arch: 'x64' });
  assert.equal(detectBinaryArch(Buffer.alloc(100)), null);
});

test('passes for the right binary, unpacked, alone (positive case)', () => {
  assert.deepEqual(checkPackagedClaude(resources([['claude-agent-sdk-darwin-x64', 'claude', macho(0x01000007)]]), 'darwin', 'x64'), []);
  assert.deepEqual(checkPackagedClaude(resources([['claude-agent-sdk-win32-x64', 'claude.exe', pe(0x8664)]]), 'win32', 'x64'), []);
  assert.deepEqual(checkPackagedClaude(resources([['claude-agent-sdk-linux-x64', 'claude', elf(62)]]), 'linux', 'x64'), []);
});

test('FAILS when the x64 app ships the arm64 binary (the cross-arch macOS build)', () => {
  const problems = checkPackagedClaude(resources([['claude-agent-sdk-darwin-arm64', 'claude', macho(0x0100000c)]]), 'darwin', 'x64');
  assert.ok(problems.some((p) => /no darwin-x64/.test(p)));
  assert.ok(problems.some((p) => /other platforms\/archs/.test(p)));
});

test('FAILS when the package is named right but the binary is the wrong arch', () => {
  const problems = checkPackagedClaude(resources([['claude-agent-sdk-darwin-x64', 'claude', macho(0x0100000c)]]), 'darwin', 'x64');
  assert.ok(problems.some((p) => /macho\/arm64, expected macho\/x64/.test(p)));
});

test('FAILS when nothing was unpacked (asarUnpack missing)', () => {
  const problems = checkPackagedClaude(mkdtempSync(join(tmpdir(), 'pkgclaude-empty-')), 'darwin', 'arm64');
  assert.ok(problems.some((p) => /asarUnpack/.test(p)));
});
