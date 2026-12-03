import fs from 'node:fs';
import path from 'node:path';

export type UpdaterCheckOutcome = 'none' | 'found' | 'error';

export type UpdaterSupportOptions = {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  appImageEnv?: string;
  resourcesPath?: string;
  existsSync?: (target: string) => boolean;
};

/**
 * Returns whether electron-updater is supported in the current runtime.
 * macOS supports packaged updates; Linux supports AppImage only and explicitly rejects `.deb`
 * installs (identified by `resources/package-type`, even when `APPIMAGE` is inherited).
 */
export function isUpdaterSupported(options: UpdaterSupportOptions): boolean {
  if (!options.isPackaged) return false;
  if (options.platform === 'darwin') return true;
  if (options.platform === 'linux') {
    if (!options.appImageEnv?.trim()) return false;
    const resourcesPath = options.resourcesPath?.trim();
    if (!resourcesPath) return false;
    const exists = options.existsSync ?? fs.existsSync;
    return !exists(path.join(resourcesPath, 'package-type'));
  }
  return false;
}

type EventMethod = ((
  event: 'update-downloaded',
  listener: (info: { version: string }) => void
) => unknown) &
  ((event: 'error', listener: (error: Error) => void) => unknown);

type NativeEventMethod = ((event: 'update-downloaded', listener: () => void) => unknown) &
  ((event: 'update-not-available', listener: () => void) => unknown) &
  ((event: 'error', listener: (error: Error) => void) => unknown);

export type NativeAutoUpdaterLike = { on: NativeEventMethod; removeListener: NativeEventMethod };

export type AutoUpdaterLike = {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  on: EventMethod;
  removeListener: EventMethod;
  checkForUpdates(): Promise<
    { isUpdateAvailable?: boolean; updateInfo?: { version?: unknown } } | null | undefined
  >;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(): void;
};

export type UpdaterHandle = {
  readyVersion(): string | undefined;
  check(options?: { force?: boolean }): Promise<UpdaterCheckOutcome>;
  install(): void;
  cancelInstallAttempt(): void;
  stop(): void;
};

export const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
export const MIN_AUTO_CHECK_COOLDOWN_MS = 15 * 60 * 1000;
const SQUIRREL_STAGING_TIMEOUT_MS = 5 * 60 * 1000;
const RELEASE_VERSION =
  /^(\d+\.\d+\.\d+)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;

const compareIdentifiers = (a: string, b: string): number => {
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA && numericB) return Math.sign(Number(BigInt(a) - BigInt(b)));
  if (numericA !== numericB) return numericA ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

export function isNewerVersion(candidate: string, current: string): boolean {
  const [, candidateCore, candidatePre] = RELEASE_VERSION.exec(candidate) ?? [];
  const [, currentCore, currentPre] = RELEASE_VERSION.exec(current) ?? [];
  // Don't displace a staged update if the feed versions can't be ordered.
  if (!candidateCore || !currentCore) return false;
  const currentParts = currentCore.split('.');
  for (const [i, part] of candidateCore.split('.').entries()) {
    const order = compareIdentifiers(part, currentParts[i] ?? '0');
    if (order !== 0) return order > 0;
  }
  if (!candidatePre || !currentPre) return !candidatePre && Boolean(currentPre);
  const currentIds = currentPre.split('.');
  for (const [i, id] of candidatePre.split('.').entries()) {
    const currentId = currentIds[i];
    if (currentId === undefined) return true;
    const order = compareIdentifiers(id, currentId);
    if (order !== 0) return order > 0;
  }
  return false;
}

type DownloadAttempt = { kind: 'preparing' | 'staging'; version: string };
type State = { kind: 'idle' } | DownloadAttempt | { kind: 'ready' | 'installing'; version: string };

export function startUpdater(
  autoUpdater: AutoUpdaterLike,
  onChange: () => void,
  options?: {
    nativeUpdater?: NativeAutoUpdaterLike;
    onBeforeInstall?: () => void;
    onInstallFailed?: () => void;
    logError?: (error: unknown) => void;
    intervalMs?: number;
    now?: () => number;
    cooldownMs?: number;
  }
): UpdaterHandle {
  const nativeUpdater = options?.nativeUpdater;
  // First access constructs MacUpdater, which must hear native update-downloaded before we do.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = Boolean(nativeUpdater);
  const logError = options?.logError ?? ((error: unknown) => console.error('[updater]', error));
  const now = options?.now ?? Date.now;
  const cooldown = options?.cooldownMs ?? MIN_AUTO_CHECK_COOLDOWN_MS;
  let state: State = { kind: 'idle' };
  let lastCheckAt: number | undefined;
  let inFlightCheck: Promise<UpdaterCheckOutcome> | undefined;
  let stagingTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const readyVersion = (): string | undefined =>
    state.kind === 'ready' ? state.version : undefined;
  const knownOutcome = (): UpdaterCheckOutcome => (readyVersion() ? 'found' : 'none');
  const clearStagingTimer = (): void => {
    clearTimeout(stagingTimer);
    stagingTimer = undefined;
  };
  const transition = (next: State): void => {
    const previous = readyVersion();
    clearStagingTimer();
    state = next;
    if (!nativeUpdater) {
      // BaseUpdater registers its quit handler immediately after dispatching update-downloaded.
      autoUpdater.autoInstallOnAppQuit = next.kind === 'ready' || next.kind === 'installing';
    }
    if (previous !== readyVersion()) onChange();
  };

  const logged = new WeakSet<object>();
  const reportError = (error: unknown): void => {
    if (stopped) return;
    // electron-updater emits the same error object it rejects with (including forwarded errors).
    if (typeof error === 'object' && error !== null) {
      if (logged.has(error)) return;
      logged.add(error);
    }
    logError(error);
  };
  const onError = (error: unknown): void => {
    if (stopped) return;
    reportError(error);
    if (state.kind !== 'installing') return;
    transition({ kind: 'idle' });
    lastCheckAt = undefined;
    options?.onInstallFailed?.();
    onChange();
  };
  const onStagingFailed = (): void => {
    if (!stopped && state.kind === 'staging') transition({ kind: 'idle' });
  };
  const onNativeError = (error: Error): void => {
    onError(error);
    onStagingFailed();
  };
  const onNativeDownloaded = (): void => {
    if (!stopped && state.kind === 'staging') {
      transition({ kind: 'ready', version: state.version });
    }
  };
  const onDownloaded = (info: { version?: unknown }): void => {
    const version = typeof info?.version === 'string' ? info.version.trim() : undefined;
    if (stopped || state.kind !== 'preparing' || state.version !== version) return;
    if (!nativeUpdater) {
      transition({ kind: 'ready', version: state.version });
    } else {
      // Keep the attempt identity so a ZIP handoff rejection can still reset this attempt.
      state.kind = 'staging';
      stagingTimer = setTimeout(onStagingFailed, SQUIRREL_STAGING_TIMEOUT_MS);
      stagingTimer.unref?.();
    }
  };
  autoUpdater.on('update-downloaded', onDownloaded);
  autoUpdater.on('error', onError);
  nativeUpdater?.on('update-downloaded', onNativeDownloaded);
  nativeUpdater?.on('error', onNativeError);
  nativeUpdater?.on('update-not-available', onStagingFailed);

  const download = async (attempt: DownloadAttempt): Promise<void> => {
    try {
      await autoUpdater.downloadUpdate();
    } catch (error) {
      if (stopped || state !== attempt) return;
      reportError(error);
      transition({ kind: 'idle' });
    }
  };
  const check: UpdaterHandle['check'] = (request) => {
    if (stopped) return Promise.resolve('none');
    if (state.kind !== 'idle' && state.kind !== 'ready') return Promise.resolve('found');
    if (inFlightCheck) return inFlightCheck;
    const checkedAt = now();
    if (!request?.force && lastCheckAt !== undefined && checkedAt - lastCheckAt < cooldown) {
      return Promise.resolve(knownOutcome());
    }
    lastCheckAt = checkedAt;

    inFlightCheck = (async (): Promise<UpdaterCheckOutcome> => {
      let res: Awaited<ReturnType<AutoUpdaterLike['checkForUpdates']>>;
      try {
        res = await autoUpdater.checkForUpdates();
      } catch (error) {
        reportError(error);
        return 'error';
      }
      if (state.kind === 'installing') return 'found';
      if (stopped) return 'none';
      const version = res?.isUpdateAvailable ? res.updateInfo?.version : undefined;
      const candidate = typeof version === 'string' ? version.trim() : '';
      if (!candidate) return knownOutcome();
      const ready = readyVersion();
      if (ready && !isNewerVersion(candidate, ready)) return 'found';

      // A new macOS feed prunes the old Squirrel update; AppImage can clear pending/ on failure.
      const attempt: DownloadAttempt = { kind: 'preparing', version: candidate };
      transition(attempt);
      void download(attempt);
      return 'found';
    })().finally(() => {
      inFlightCheck = undefined;
    });
    return inFlightCheck;
  };

  const timer = setInterval(() => void check(), options?.intervalMs ?? UPDATE_CHECK_INTERVAL_MS);
  timer.unref?.();
  void check({ force: true });

  return {
    readyVersion,
    check,
    install: () => {
      if (stopped || state.kind !== 'ready') return;
      transition({ kind: 'installing', version: state.version });
      try {
        options?.onBeforeInstall?.();
        autoUpdater.quitAndInstall();
      } catch (error) {
        onError(error);
      }
    },
    cancelInstallAttempt: () => {
      if (!stopped && state.kind === 'installing') {
        transition({ kind: 'ready', version: state.version });
      }
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      clearStagingTimer();
      autoUpdater.removeListener('update-downloaded', onDownloaded);
      autoUpdater.removeListener('error', onError);
      nativeUpdater?.removeListener('update-downloaded', onNativeDownloaded);
      nativeUpdater?.removeListener('error', onNativeError);
      nativeUpdater?.removeListener('update-not-available', onStagingFailed);
    },
  };
}
