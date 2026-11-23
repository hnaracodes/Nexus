import { describe, expect, it, vi } from 'vitest';
import { runUpdater, updatePolicy } from '../src/updater.js';
import type { Updater, UpdatePrompts } from '../src/updater.js';

describe('updatePolicy — an updater runs downloaded code, so it is off unless a signature can be checked', () => {
  const signed = { syncodeUpdates: 'signed', syncodeUpdatePublisher: 'SynCode Ltd' };

  it('turns on for a signed macOS build and a signed Windows build with a publisher (positive case)', () => {
    expect(updatePolicy({ isPackaged: true, platform: 'darwin', meta: { syncodeUpdates: 'signed' } })).toEqual({ enabled: true });
    expect(updatePolicy({ isPackaged: true, platform: 'win32', meta: signed })).toEqual({ enabled: true });
  });

  it('stays off for unsigned builds, dev runs, Linux, and Windows without a publisher name', () => {
    expect(updatePolicy({ isPackaged: true, platform: 'darwin', meta: {} }).enabled).toBe(false);
    expect(updatePolicy({ isPackaged: true, platform: 'darwin', meta: { syncodeUpdates: true } }).enabled).toBe(false);
    expect(updatePolicy({ isPackaged: false, platform: 'darwin', meta: signed }).enabled).toBe(false);
    expect(updatePolicy({ isPackaged: true, platform: 'linux', meta: signed }).enabled).toBe(false);
    // electron-updater skips the Windows signature check when it has no publisher name.
    expect(updatePolicy({ isPackaged: true, platform: 'win32', meta: { syncodeUpdates: 'signed' } }).enabled).toBe(false);
    expect(updatePolicy({ isPackaged: true, platform: 'win32', meta: { syncodeUpdates: 'signed', syncodeUpdatePublisher: '  ' } }).enabled).toBe(false);
    expect(updatePolicy({ isPackaged: true, platform: 'darwin', meta: null }).enabled).toBe(false);
  });
});

function fakeUpdater() {
  const listeners = new Map<string, (arg: never) => void>();
  const updater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowDowngrade: true,
    allowPrerelease: true,
    on: (event: string, listener: (arg: never) => void) => listeners.set(event, listener),
    checkForUpdates: vi.fn(async () => undefined),
    downloadUpdate: vi.fn(async () => undefined),
    quitAndInstall: vi.fn(),
  };
  const emit = (event: string, arg: unknown) => (listeners.get(event) as (a: unknown) => void)(arg);
  return { updater: updater as unknown as Updater & typeof updater, emit };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('runUpdater — nothing downloads or installs without a yes', () => {
  it('pins the safe settings and checks once at start', () => {
    const { updater } = fakeUpdater();
    const stop = runUpdater(updater, { offerDownload: async () => false, offerRestart: async () => false });
    expect(updater).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: false, allowDowngrade: false, allowPrerelease: false });
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
    stop();
  });

  it('a no leaves everything alone; a yes downloads, and only a second yes restarts', async () => {
    const { updater, emit } = fakeUpdater();
    const answers = { download: false, restart: false };
    const prompts: UpdatePrompts = { offerDownload: async () => answers.download, offerRestart: async () => answers.restart };
    const stop = runUpdater(updater, prompts);
    emit('update-available', { version: '0.7.0' });
    await flush();
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
    answers.download = true;
    emit('update-available', { version: '0.7.0' });
    await flush();
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1);
    emit('update-downloaded', { version: '0.7.0' });
    await flush();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    answers.restart = true;
    emit('update-downloaded', { version: '0.7.0' });
    await flush();
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    stop();
  });

  it('a failed check is logged, never thrown', async () => {
    const { updater, emit } = fakeUpdater();
    updater.checkForUpdates.mockRejectedValueOnce(new Error('offline'));
    const log = vi.fn();
    const stop = runUpdater(updater, { offerDownload: async () => false, offerRestart: async () => false }, log);
    await flush();
    emit('error', new Error('bad feed'));
    expect(log.mock.calls.map((c) => c[0])).toEqual(['update check failed: offline', 'update check failed: bad feed']);
    stop();
  });
});
