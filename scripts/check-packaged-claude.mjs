#!/usr/bin/env node
/**
 * Proves a packaged desktop app carries a RUNNABLE Claude Code binary for its
 * own platform and architecture (SDK 0.3.x ships the CLI as a native binary
 * in a per-platform optional package — see apps/server/src/server/agentExecutable.ts).
 *
 * A green package proves only that files were produced (CLAUDE.md §9: v0.5.0
 * shipped a terminal that could not load). So this checks, in the packaged
 * resources directory:
 *   - the binary sits in app.asar.UNPACKED (nothing inside app.asar can run);
 *   - its executable format and CPU match the build's platform/arch (the macOS
 *     leg builds x64 on an arm64 runner, where npm installs only the arm64 one);
 *   - no OTHER platform/arch's binary was shipped alongside it (~360 MB each);
 *   - with --run, `claude --version` actually executes and answers.
 *
 * Usage: node scripts/check-packaged-claude.mjs <resources-dir> --platform <darwin|linux|win32> --arch <x64|arm64> [--run]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PKG_PREFIX = 'claude-agent-sdk-';

/** { format, arch } of an executable from its first bytes, or null. */
export function detectBinaryArch(head) {
  if (head.length < 64) return null;
  // Mach-O 64-bit little-endian: magic 0xfeedfacf, then cputype.
  if (head.readUInt32LE(0) === 0xfeedfacf) {
    const cpu = head.readUInt32LE(4);
    return { format: 'macho', arch: cpu === 0x01000007 ? 'x64' : cpu === 0x0100000c ? 'arm64' : `cpu:${cpu}` };
  }
  // ELF: e_machine at offset 18 (little-endian).
  if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
    const machine = head.readUInt16LE(18);
    return { format: 'elf', arch: machine === 62 ? 'x64' : machine === 183 ? 'arm64' : `machine:${machine}` };
  }
  // PE: "MZ", then e_lfanew at 0x3c pointing at "PE\0\0" + Machine.
  if (head[0] === 0x4d && head[1] === 0x5a) {
    const pe = head.readUInt32LE(0x3c);
    if (pe + 6 > head.length || head.readUInt32LE(pe) !== 0x00004550) return { format: 'pe', arch: 'unknown' };
    const machine = head.readUInt16LE(pe + 4);
    return { format: 'pe', arch: machine === 0x8664 ? 'x64' : machine === 0xaa64 ? 'arm64' : `machine:${machine}` };
  }
  return null;
}

const FORMAT_FOR = { darwin: 'macho', linux: 'elf', win32: 'pe' };

function readHead(path, bytes = 4096) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Every problem with the packaged binary, or [] when it is right. Never throws. */
export function checkPackagedClaude(resourcesDir, platform, arch) {
  const problems = [];
  const scope = join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@anthropic-ai');
  if (!existsSync(scope)) return [`no native Claude Code package was unpacked (missing ${scope}); is asarUnpack set?`];
  const shipped = readdirSync(scope).filter((name) => name.startsWith(PKG_PREFIX));
  const wanted = platform === 'linux' ? [`${PKG_PREFIX}linux-${arch}`, `${PKG_PREFIX}linux-${arch}-musl`] : [`${PKG_PREFIX}${platform}-${arch}`];
  const found = shipped.filter((name) => wanted.includes(name));
  const foreign = shipped.filter((name) => !wanted.includes(name));
  if (found.length === 0) problems.push(`no ${platform}-${arch} Claude Code binary package; shipped: [${shipped.join(', ') || 'none'}]`);
  if (foreign.length > 0) problems.push(`binaries for other platforms/archs were shipped too (each ~360 MB): ${foreign.join(', ')}`);
  for (const name of found) {
    const binary = join(scope, name, platform === 'win32' ? 'claude.exe' : 'claude');
    if (!existsSync(binary)) {
      problems.push(`${name} has no ${platform === 'win32' ? 'claude.exe' : 'claude'}`);
      continue;
    }
    if (statSync(binary).size < 1024 * 1024) problems.push(`${binary} is suspiciously small`);
    const detected = detectBinaryArch(readHead(binary));
    if (detected === null || detected.format !== FORMAT_FOR[platform] || detected.arch !== arch) {
      problems.push(`${binary} is ${detected === null ? 'not a recognised executable' : `${detected.format}/${detected.arch}`}, expected ${FORMAT_FOR[platform]}/${arch}`);
    }
  }
  return problems;
}

function main(argv) {
  const [resourcesDir, ...rest] = argv;
  const flag = (name) => {
    const i = rest.indexOf(name);
    return i === -1 ? undefined : rest[i + 1];
  };
  const platform = flag('--platform');
  const arch = flag('--arch');
  if (resourcesDir === undefined || platform === undefined || arch === undefined) {
    console.error('usage: check-packaged-claude.mjs <resources-dir> --platform <darwin|linux|win32> --arch <x64|arm64> [--run]');
    return 2;
  }
  const problems = checkPackagedClaude(resourcesDir, platform, arch);
  if (problems.length > 0) {
    for (const p of problems) console.error(`FAIL: ${p}`);
    return 1;
  }
  console.log(`OK: packaged Claude Code binary for ${platform}-${arch} is unpacked and the right format`);
  if (rest.includes('--run')) {
    const scope = join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@anthropic-ai');
    const name = readdirSync(scope).find((n) => n.startsWith(`${PKG_PREFIX}${platform}-${arch}`));
    const binary = join(scope, name, platform === 'win32' ? 'claude.exe' : 'claude');
    const out = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 60_000 }).trim();
    if (!/\d+\.\d+\.\d+/.test(out)) {
      console.error(`FAIL: ${binary} --version answered ${JSON.stringify(out)}`);
      return 1;
    }
    console.log(`OK: ${binary} --version → ${out}`);
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main(process.argv.slice(2)));
