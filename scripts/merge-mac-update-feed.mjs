#!/usr/bin/env node
/**
 * Phase 22: one macOS update feed for two architectures.
 *
 * release.yml packages arm64 and x64 in two separate electron-builder runs
 * (each must carry only its own Claude Code binary), and each run writes
 * `latest-mac.yml` listing only its own files — the second would overwrite
 * the first, and every arm64 Mac would be offered the x64 build. This merges
 * the two `files:` lists (electron-updater picks the entry whose name matches
 * the Mac's architecture) and refuses mismatched versions.
 *
 * Usage: node scripts/merge-mac-update-feed.mjs <arm64 latest-mac.yml> <x64 latest-mac.yml> > latest-mac.yml
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function split(text) {
  const lines = text.replace(/\r/g, '').split('\n');
  const start = lines.indexOf('files:');
  if (start === -1) throw new Error('no files: list');
  let end = start + 1;
  while (end < lines.length && lines[end].startsWith('  ')) end += 1;
  const version = lines.find((l) => l.startsWith('version: '));
  if (version === undefined) throw new Error('no version');
  const entries = [];
  for (const line of lines.slice(start + 1, end)) {
    if (line.startsWith('  - ')) entries.push([line]);
    else if (entries.length > 0) entries[entries.length - 1].push(line);
  }
  return { lines, start, end, version, entries };
}

export function mergeMacFeeds(arm64Text, x64Text) {
  const a = split(arm64Text);
  const x = split(x64Text);
  if (a.version !== x.version) throw new Error(`version mismatch: ${a.version} vs ${x.version}`);
  const urls = new Set(a.entries.map((e) => e[0]));
  const extra = x.entries.filter((e) => !urls.has(e[0]));
  if (!a.entries.some((e) => /arm64/.test(e[0])) || !extra.some((e) => !/arm64/.test(e[0]))) {
    throw new Error('expected arm64 files in the first feed and x64 files in the second');
  }
  return [...a.lines.slice(0, a.end), ...extra.flat(), ...a.lines.slice(a.end)].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [arm64, x64] = process.argv.slice(2);
  if (arm64 === undefined || x64 === undefined) {
    console.error('usage: merge-mac-update-feed.mjs <arm64.yml> <x64.yml>');
    process.exit(2);
  }
  process.stdout.write(mergeMacFeeds(readFileSync(arm64, 'utf8'), readFileSync(x64, 'utf8')));
}
