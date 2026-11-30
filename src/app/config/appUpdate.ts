// What a page does after a deployment replaced the build it runs. The service worker precaches only
// a signed-in start (src/sw/sw.ts), so a page loads its other chunks from the server the first time it
// needs them, and a deployment that removed the previous build's files leaves the page unable to
// load them. When the server publishes another version than this page's (version.json), the page
// knows a new version is available and offers to reload. It asks when the page starts, when a part
// fails to load, when the page is shown again or comes back online, and every five minutes while
// shown. The start matters most: the previous build's worker answers a reload (and a discarded tab
// or a phone app that comes back) with the previous build.
//
// The card that offers the reload (NewVersionNotice) waits until the new build's worker has
// installed; the page stages that worker at once if the version monitor has not. The worker
// precaches its files one at a time, from a server that has just been deployed to, and a reload
// before it is done waits for it, or gives up and loads the app from the server: tens of seconds
// behind a pressed button. The card shows once the worker is done installing, also when its
// install failed (the reload then loads from the server), at once without a worker, and after two
// minutes at the latest. A broken page (AppErrorBoundary) offers the new version as soon as it is
// known. The checks go on after the first find: a later deployment replaces the new version, and
// the reload goes to the newest one. A card already shown stays.
//
// A failed chunk can also outlive a reload: Safari 26 (and so the iOS app) answers a module the
// page failed to load from that failure again after the reload, without a request, until the file
// is fetched once more. So the page notes each module preload that failed, and a reload fetches
// those files first.
//
// A reload alone keeps the old build: an upgraded worker waits until no page of the old one is
// left (src/sw/sw.ts), and the old worker answers the reload with its own shell. So a reload for the
// new version asks the waiting worker to take over first, staging it if the version monitor
// (src/app/config/appVersion.ts) has not yet, and reloads once it controls the page.
//
// The server may now publish another app, such as the legacy app after a rollback, whose worker
// never takes over when asked. Every reload would then come back to this build with the same
// notice. So when the new worker does not install or take over, and the server answers with
// another version than this page's, the page unregisters its worker and the reload comes from the
// server. Offline, the worker stays: the reload needs it.
//
// Bundled apps don't check version.json: there is no separate deployment to check. The desktop
// updater downloads each release itself and sets it here (setAppUpdate, from nativeUpdate.ts);
// a reload for it installs the update and restarts the app. If the app is still running after
// the timeout, the reload rejects so the card gives its button back; it cannot take back a request
// the app already has.

import {
  APP_BUILD_VERSION,
  APP_VERSION_POLL_INTERVAL_MS,
  fetchPublishedAppVersion,
} from './appVersion';
import { createServiceWorkerUrl } from './serviceWorkerRegistration';
import { ensureBasePathTrailingSlash, getAppBasePath } from '../lib/basePath';
import { isBundledApp } from '../lib/nativeShell';
import { leavePage } from '../../boot/inviteFragment';

/** How long a reload waits for the new worker to install and take over before it goes ahead. */
export const TAKE_OVER_TIMEOUT_MS = 10_000;

/** How long the new version waits for its worker to install before it is offered anyway. */
export const NEW_WORKER_READY_TIMEOUT_MS = 2 * 60_000;

/** Vite's event for a chunk or style sheet of a dynamic import that failed to load. */
const PRELOAD_ERROR_EVENT = 'vite:preloadError';

let newVersion: string | undefined;
/** The new version once its worker is ready for a quick reload, or the wait for it gave up. */
let readyVersion: string | undefined;
/** Build files whose module preload failed in this page (Vite preloads every chunk it imports). */
const failedModules = new Set<string>();
let checking: Promise<void> | undefined;
const listeners = new Set<() => void>();

export type AppUpdate = { version: string; install: () => Promise<void> };
/** The update the app itself downloaded (see the header); the object identifies the offer. */
let appUpdate: AppUpdate | undefined;
/** The running attempt to install it, which every reload shares until it ends. */
let installing: Promise<void> | undefined;

/** The version the server last published when it was not this page's, once the page asked. */
export const getNewVersion = (): string | undefined => newVersion;

/** The new version once its worker has installed, so a reload takes a moment (see the header). */
export const getReadyVersion = (): string | undefined => readyVersion;

/** Calls `listener` when the new version becomes known or changes, and when it becomes ready. */
export const subscribeToNewVersion = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const notify = () => listeners.forEach((listener) => listener());

/** The update the app itself downloaded and can install, or none (any more). */
export const setAppUpdate = (update?: AppUpdate): void => {
  if (update?.version === appUpdate?.version) return;
  const previous = appUpdate;
  appUpdate = update;
  if (update) {
    newVersion = update.version;
    readyVersion = update.version;
  } else {
    if (newVersion === previous?.version) newVersion = undefined;
    if (readyVersion === previous?.version) readyVersion = undefined;
  }
  notify();
};

/**
 * One attempt to install `update`, bounded as a whole by `timeoutMs`: an app that installs quits
 * before it ends. Only the app's own NOT_READY, for the update still offered, forgets the offer.
 */
const installAppUpdate = async (update: AppUpdate, timeoutMs: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('The app did not restart for its update')),
      timeoutMs
    );
  });
  try {
    await Promise.race([timedOut, update.install().then(() => timedOut)]);
  } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code === 'NOT_READY' && appUpdate === update) {
      setAppUpdate();
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

const serviceWorkers = (): ServiceWorkerContainer | undefined =>
  typeof navigator === 'undefined' ? undefined : navigator.serviceWorker;

/**
 * Asks the server which version it publishes. Offline, or when the server still has this page's
 * version or the new version already known, nothing changes: a part that failed to load failed for
 * another reason and loads again on its next use. A version not yet ready waits for its own worker.
 */
export const checkForNewVersion = (): Promise<void> => {
  if (isBundledApp()) return Promise.resolve();
  checking ??= fetchPublishedAppVersion()
    .then((published) => {
      if (!published || published === APP_BUILD_VERSION || published === newVersion) return;
      newVersion = published;
      // A version already ready keeps the card shown; the reload goes to the newest version.
      if (readyVersion === undefined) {
        const container = serviceWorkers();
        if (container) awaitNewWorker(container, published);
        else readyVersion = published;
      }
      notify();
    })
    .finally(() => {
      checking = undefined;
    });
  return checking;
};

/**
 * Checks for a new version whenever a dynamic import fails, and notes the files that failed.
 * Production builds load every on-demand chunk through Vite's preload helper, which adds a module
 * preload link for the chunk and each chunk it imports, and reports each failure on the window;
 * the importer still gets its error and handles it as before. A deployment is also noticed with
 * nothing failing, which a page that already loaded every part it uses never would: once the page
 * has started, when it is shown again or comes back online, and every five minutes while it is
 * shown. Bundled apps only track failed module preloads for reload recovery. Returns a function
 * that stops the watcher.
 */
export const watchForNewVersion = (target: Window = window): (() => void) => {
  // A link's error does not bubble, so the window hears it while capturing.
  const onResourceError = (event: Event) => {
    const link = event.target;
    if (link instanceof HTMLLinkElement && link.rel === 'modulepreload')
      failedModules.add(link.href);
  };
  target.addEventListener('error', onResourceError, true);
  const stopTrackingFailedModules = () =>
    target.removeEventListener('error', onResourceError, true);
  if (isBundledApp()) return stopTrackingFailedModules;

  const check = () => {
    checkForNewVersion().catch(() => undefined);
  };
  const checkWhenShown = () => {
    if (target.document.visibilityState !== 'hidden') check();
  };
  const onPreloadError = check;
  target.addEventListener(PRELOAD_ERROR_EVENT, onPreloadError);
  target.document.addEventListener('visibilitychange', checkWhenShown);
  target.addEventListener('online', checkWhenShown);
  const timer = target.setInterval(checkWhenShown, APP_VERSION_POLL_INTERVAL_MS);
  // After the start's own work: a page the previous build's worker served may be that build.
  const start = target.setTimeout(checkWhenShown, 0);
  return () => {
    target.clearTimeout(start);
    target.removeEventListener(PRELOAD_ERROR_EVENT, onPreloadError);
    stopTrackingFailedModules();
    target.document.removeEventListener('visibilitychange', checkWhenShown);
    target.removeEventListener('online', checkWhenShown);
    target.clearInterval(timer);
  };
};

/**
 * Fetches each module that failed to load again, so the next page does not reuse the failure. Each
 * body is read to its end: a reload would cancel a download still running.
 */
const refetchFailedModules = (timeoutMs: number): Promise<unknown> =>
  Promise.all(
    [...failedModules].map((url) =>
      fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
        .then((response) => response.arrayBuffer())
        .then(
          () => failedModules.delete(url),
          () => undefined
        )
    )
  );

/** Resolves once `worker` has left `state`, or after `timeoutMs`. */
const waitWhile = (worker: ServiceWorker, state: ServiceWorkerState, timeoutMs: number) =>
  new Promise<void>((resolve) => {
    if (worker.state !== state) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      worker.removeEventListener('statechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (worker.state !== state) done();
    };
    const timer = setTimeout(done, timeoutMs);
    worker.addEventListener('statechange', onChange);
  });

/** Resolves true on the next controller change of `container`, false after `timeoutMs`. */
const waitForNewController = (container: ServiceWorkerContainer, timeoutMs: number) =>
  new Promise<boolean>((resolve) => {
    const finish = (changed: boolean) => {
      clearTimeout(timer);
      container.removeEventListener('controllerchange', onChange);
      resolve(changed);
    };
    const onChange = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    container.addEventListener('controllerchange', onChange);
  });

/** Whether `worker` runs the build of `version` (createServiceWorkerUrl names it). */
const isWorkerFor = (worker: ServiceWorker, version: string): boolean =>
  new URL(worker.scriptURL).searchParams.get('version') === version;

/**
 * The worker of `version`'s build, waiting or installing, else one this page registers for it now.
 * An older build's worker may still wait beside it, so it is picked by its version, not its slot.
 * Null when the page has no registration or nothing new to stage. Without a known version, the
 * waiting or installing worker, whichever build it is.
 */
const stageNewWorker = async (
  container: ServiceWorkerContainer,
  version: string | undefined
): Promise<ServiceWorker | null> => {
  const scope = ensureBasePathTrailingSlash(getAppBasePath());
  const registration = await container.getRegistration(scope);
  if (!registration) return null;
  if (version === undefined) return registration.waiting ?? registration.installing;
  const workerFor = ({ waiting, installing }: ServiceWorkerRegistration) =>
    [waiting, installing].find((worker) => worker && isWorkerFor(worker, version)) ?? null;
  return (
    workerFor(registration) ??
    // The version monitor stages a new build every five minutes at most; this one cannot wait.
    workerFor(
      await container.register(createServiceWorkerUrl(version), {
        scope,
        type: 'classic',
        updateViaCache: 'none',
      })
    )
  );
};

/**
 * Makes `version` ready once its worker has left `installing` (or could not be staged), or after
 * NEW_WORKER_READY_TIMEOUT_MS, whichever comes first.
 */
const awaitNewWorker = (container: ServiceWorkerContainer, version: string): void => {
  const ready = () => {
    clearTimeout(timer);
    // A newer version found meanwhile waits for its own worker.
    if (readyVersion !== undefined || version !== newVersion) return;
    readyVersion = version;
    notify();
  };
  const timer = setTimeout(ready, NEW_WORKER_READY_TIMEOUT_MS);
  stageNewWorker(container, version)
    .then((worker) => worker && waitWhile(worker, 'installing', NEW_WORKER_READY_TIMEOUT_MS))
    .catch(() => undefined)
    .finally(ready);
};

/**
 * Hands this page to the new build's worker. Resolves false when the new worker failed to install
 * or did not take over in time, and true otherwise, including when there was nothing to hand over.
 */
const handOverToNewWorker = async (timeoutMs: number): Promise<boolean> => {
  const container = serviceWorkers();
  if (!container) return true;
  const worker = await stageNewWorker(container, newVersion);
  if (!worker) return true;
  await waitWhile(worker, 'installing', timeoutMs);
  // An activating or activated worker claims the page itself.
  if (worker.state === 'activating' || worker.state === 'activated') return true;
  if (worker.state !== 'installed') return false;
  const takenOver = waitForNewController(container, timeoutMs);
  worker.postMessage({ type: 'takeOver' });
  return takenOver;
};

/**
 * Unregisters this page's worker when the server publishes another version than this page's, so
 * the reload comes from the server rather than from this build's shell.
 */
const retireWorker = async (): Promise<void> => {
  const published = await fetchPublishedAppVersion();
  if (!published || published === APP_BUILD_VERSION) return;
  const registration = await navigator.serviceWorker.getRegistration(
    ensureBasePathTrailingSlash(getAppBasePath())
  );
  await registration?.unregister();
};

/** Hands the page to the new worker, or retires the current one when the new one cannot take it. */
const prepareWorkerForReload = async (timeoutMs: number): Promise<void> => {
  if (isBundledApp()) return;
  const handedOver = await handOverToNewWorker(timeoutMs).catch(() => false);
  if (!handedOver) await retireWorker();
};

/**
 * Reloads the page after fetching files that failed to load. On the web it also prepares the worker
 * for the newest build. With an update the app itself downloaded, it installs that instead and
 * rejects when the app did not restart (see the header).
 */
export const reloadForNewVersion = async ({
  timeoutMs = TAKE_OVER_TIMEOUT_MS,
  reload = leavePage,
}: { timeoutMs?: number; reload?: () => void } = {}): Promise<void> => {
  if (appUpdate) {
    installing ??= installAppUpdate(appUpdate, timeoutMs).finally(() => {
      installing = undefined;
    });
    return installing;
  }
  try {
    await Promise.all([prepareWorkerForReload(timeoutMs), refetchFailedModules(timeoutMs)]);
  } catch {
    // Without the new worker the reload still runs; a page the old one serves can retry.
  }
  reload();
};
