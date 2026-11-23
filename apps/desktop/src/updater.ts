/**
 * Phase 22, unit 10 — the desktop auto-updater, designed as security work
 * (CLAUDE.md §4 item 7: "an auto-updater is RCE by design").
 *
 * An updater downloads a program and runs it. What makes that safe is not the
 * HTTPS feed (whoever can write a release can write `latest.yml`) but the
 * platform verifying the NEW build's code signature against the running one:
 *
 *   - macOS: Squirrel.Mac refuses an update whose signature does not satisfy
 *     the running app's designated requirement — meaningful only when the
 *     running app carries a real Developer ID (an ad-hoc signature pins a
 *     cdhash, so every update would just fail).
 *   - Windows: electron-updater checks the installer's Authenticode signer
 *     against `publisherName` — and if no publisherName is configured it
 *     SKIPS the check and runs whatever it downloaded. So Windows needs both
 *     a certificate and a publisher name, or no updater at all.
 *   - Linux AppImage: nothing verifies a signature. No updater.
 *
 * So the updater is OFF unless the release build stamped `syncodeUpdates:
 * "signed"` into package.json (release.yml does that only when the signing
 * secrets exist) — and on Windows also `syncodeUpdatePublisher`. Unsigned
 * builds never even load electron-updater.
 *
 * And it never acts alone: nothing downloads, and nothing installs, without
 * the person saying yes. No downgrades, no prereleases.
 */

export type UpdatePolicy = { enabled: true } | { enabled: false; reason: string };

export interface UpdateBuildFacts {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  /** The packaged app's package.json (release.yml stamps the update fields). */
  meta: unknown;
}

export function updatePolicy({ isPackaged, platform, meta }: UpdateBuildFacts): UpdatePolicy {
  if (!isPackaged) return { enabled: false, reason: 'not a packaged build' };
  if (platform !== 'darwin' && platform !== 'win32') {
    return { enabled: false, reason: 'no signature to verify an update against on this platform' };
  }
  const record = typeof meta === 'object' && meta !== null ? (meta as Record<string, unknown>) : {};
  if (record['syncodeUpdates'] !== 'signed') return { enabled: false, reason: 'unsigned build' };
  if (platform === 'win32') {
    const publisher = record['syncodeUpdatePublisher'];
    if (typeof publisher !== 'string' || publisher.trim() === '') {
      return { enabled: false, reason: 'no publisher name to verify a Windows update against' };
    }
  }
  return { enabled: true };
}

/** The slice of electron-updater's `autoUpdater` this uses (a fake in tests). */
export interface Updater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  allowPrerelease: boolean;
  on(event: 'update-available', listener: (info: { version: string }) => void): unknown;
  on(event: 'update-downloaded', listener: (info: { version: string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(): void;
}

/** Asks the person. Resolves true only on an explicit yes. */
export interface UpdatePrompts {
  offerDownload(version: string): Promise<boolean>;
  offerRestart(version: string): Promise<boolean>;
}

export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

/**
 * Wires an updater with consent at each step. Returns a stop function (clears
 * the periodic check). Errors are logged, never thrown: a failed update check
 * must not take the app down.
 */
export function runUpdater(
  updater: Updater,
  prompts: UpdatePrompts,
  log: (message: string) => void = (m) => console.warn(m),
  every: number = CHECK_EVERY_MS,
): () => void {
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.allowDowngrade = false;
  updater.allowPrerelease = false;
  let asked = false;
  updater.on('update-available', (info) => {
    if (asked) return;
    asked = true;
    void prompts.offerDownload(info.version).then((yes) => {
      if (yes) return updater.downloadUpdate();
      asked = false;
      return undefined;
    }).catch((error: unknown) => {
      asked = false;
      log(`update download failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
  updater.on('update-downloaded', (info) => {
    void prompts.offerRestart(info.version).then((yes) => {
      if (yes) updater.quitAndInstall();
    });
  });
  updater.on('error', (error) => log(`update check failed: ${error.message}`));
  const check = (): void => {
    updater.checkForUpdates().catch((error: unknown) => log(`update check failed: ${error instanceof Error ? error.message : String(error)}`));
  };
  check();
  const timer = setInterval(check, every);
  timer.unref?.();
  return () => clearInterval(timer);
}
