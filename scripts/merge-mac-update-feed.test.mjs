import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeMacFeeds } from './merge-mac-update-feed.mjs';

const feed = (arch, version = '0.7.0') => `version: ${version}
files:
  - url: SynCode-${version}-mac-${arch}.zip
    sha512: ${arch}zip==
    size: 100
  - url: SynCode-${version}-mac-${arch}.dmg
    sha512: ${arch}dmg==
    size: 200
path: SynCode-${version}-mac-${arch}.zip
sha512: ${arch}zip==
releaseDate: '2026-11-23T00:00:00.000Z'
`;

test('lists both architectures, arm64 first, keeping the rest of the arm64 feed', () => {
  const merged = mergeMacFeeds(feed('arm64'), feed('x64'));
  assert.deepEqual(merged.match(/url: \S+/g), [
    'url: SynCode-0.7.0-mac-arm64.zip',
    'url: SynCode-0.7.0-mac-arm64.dmg',
    'url: SynCode-0.7.0-mac-x64.zip',
    'url: SynCode-0.7.0-mac-x64.dmg',
  ]);
  assert.match(merged, /^version: 0\.7\.0$/m);
  assert.match(merged, /^path: SynCode-0\.7\.0-mac-arm64\.zip$/m);
  assert.match(merged, /size: 200\n {2}- url: SynCode-0\.7\.0-mac-x64\.zip\n {4}sha512: x64zip==/);
});

test('refuses different versions, a swapped order, or a feed with no files list', () => {
  assert.throws(() => mergeMacFeeds(feed('arm64'), feed('x64', '0.6.9')), /version mismatch/);
  assert.throws(() => mergeMacFeeds(feed('x64'), feed('arm64')), /expected arm64/);
  assert.throws(() => mergeMacFeeds('version: 1\n', feed('x64')), /no files/);
});
