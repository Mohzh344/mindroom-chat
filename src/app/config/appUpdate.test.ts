// @vitest-environment jsdom
import { Capacitor } from '@capacitor/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importBeforeTests } from '../../test/utils/importBeforeTests';

type AppUpdate = typeof import('./appUpdate');

const BUILD = 'development-build';

/** A fresh copy of the module, whose state is per page. */
const loadAppUpdate = async (): Promise<AppUpdate> => {
  vi.resetModules();
  return import('./appUpdate');
};

importBeforeTests(() => import('./appUpdate'));

const publishes = (version: string | null) =>
  vi.fn(async () => new Response(JSON.stringify({ version }), { status: 200 }));

const failChunk = () => window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));

/** Lets the version request and its handlers run. */
const settle = () => vi.waitFor(() => undefined);

describe('new version after a failed part', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('says so once a part fails to load and the server publishes another version', async () => {
    const fetchMock = publishes('build-2');
    vi.stubGlobal('fetch', fetchMock);
    const { getNewVersion, subscribeToNewVersion, watchForNewVersion } = await loadAppUpdate();
    const listener = vi.fn();
    subscribeToNewVersion(listener);
    const stop = watchForNewVersion();

    expect(getNewVersion()).toBeUndefined();
    failChunk();
    // The failure asks at once, before the start's own question.
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(getNewVersion()).toBe('build-2'));
    // After the start's own question, which gets the same answer.
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(listener).toHaveBeenCalledOnce();

    // A later failure asks again; the same answer is no news.
    const asked = fetchMock.mock.calls.length;
    failChunk();
    expect(fetchMock).toHaveBeenCalledTimes(asked + 1);
    await settle();
    expect(getNewVersion()).toBe('build-2');
    expect(listener).toHaveBeenCalledOnce();
    stop();
  });

  it('stays quiet when the server still has this version, has none, or cannot be reached', async () => {
    const answers = [
      publishes(BUILD),
      publishes(null),
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    ];
    for (const fetchMock of answers) {
      vi.stubGlobal('fetch', fetchMock);
      // eslint-disable-next-line no-await-in-loop
      const { getNewVersion, watchForNewVersion } = await loadAppUpdate();
      const stop = watchForNewVersion();
      failChunk();
      // eslint-disable-next-line no-await-in-loop
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      // eslint-disable-next-line no-await-in-loop
      await settle();
      expect(getNewVersion()).toBeUndefined();
      stop();
    }
  });

  it('asks again after a failure that was not a deployment', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: BUILD })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: 'build-2' })));
    vi.stubGlobal('fetch', fetchMock);
    const { checkForNewVersion, getNewVersion } = await loadAppUpdate();
    await checkForNewVersion();
    expect(getNewVersion()).toBeUndefined();
    await checkForNewVersion();
    expect(getNewVersion()).toBe('build-2');
  });

  it('stops listening when stopped', async () => {
    const fetchMock = publishes('build-2');
    vi.stubGlobal('fetch', fetchMock);
    const { watchForNewVersion } = await loadAppUpdate();
    watchForNewVersion()();
    failChunk();
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('new version without a failed part', () => {
  const setVisibility = (state: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setVisibility('visible');
  });

  it('says so when the page is shown again after a deployment', async () => {
    const fetchMock = publishes('build-2');
    vi.stubGlobal('fetch', fetchMock);
    const { getNewVersion, watchForNewVersion } = await loadAppUpdate();
    const stop = watchForNewVersion();
    setVisibility('hidden');
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();

    setVisibility('visible');
    await vi.waitFor(() => expect(getNewVersion()).toBe('build-2'));
    stop();
  });

  it('asks as soon as the page starts, so a page the old worker served after a deployment says so', async () => {
    const fetchMock = publishes('build-2');
    vi.stubGlobal('fetch', fetchMock);
    const { getNewVersion, watchForNewVersion } = await loadAppUpdate();
    const stop = watchForNewVersion();
    await vi.waitFor(() => expect(getNewVersion()).toBe('build-2'));
    expect(fetchMock).toHaveBeenCalledOnce();
    stop();
  });

  it('asks at the start only when the page is shown', async () => {
    const fetchMock = publishes('build-2');
    vi.stubGlobal('fetch', fetchMock);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    const { getNewVersion, watchForNewVersion } = await loadAppUpdate();
    const stop = watchForNewVersion();
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(fetchMock).not.toHaveBeenCalled();

    setVisibility('visible');
    await vi.waitFor(() => expect(getNewVersion()).toBe('build-2'));
    stop();
  });

  it('asks every five minutes while the page is shown, and when it comes back online', async () => {
    vi.useFakeTimers();
    const fetchMock = publishes(BUILD);
    vi.stubGlobal('fetch', fetchMock);
    const { watchForNewVersion } = await loadAppUpdate();
    const stop = watchForNewVersion();
    // The start asks once.
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    stop();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    setVisibility('visible');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

type WorkerState = ServiceWorkerState;

/** A service worker of `version`'s build whose state the test moves on. */
const fakeWorker = (state: WorkerState, version = 'build-2') => {
  const worker = Object.assign(new EventTarget(), {
    state,
    scriptURL: `https://app.example/sw.js?version=${version}`,
    postMessage: vi.fn(),
  });
  const moveTo = (next: WorkerState) => {
    worker.state = next;
    worker.dispatchEvent(new Event('statechange'));
  };
  return { worker, moveTo };
};

const fakeContainer = (registration: unknown) => {
  const container = Object.assign(new EventTarget(), {
    getRegistration: vi.fn(async () => registration),
    register: vi.fn(),
  });
  vi.stubGlobal('navigator', { serviceWorker: container });
  return container;
};

describe('reloadForNewVersion', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // The server still publishes this page's version unless a test says otherwise.
    vi.stubGlobal('fetch', publishes(BUILD));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('asks the waiting worker to take over and reloads once it controls the page', async () => {
    const { worker } = fakeWorker('installed');
    const container = fakeContainer({ waiting: worker, installing: null });
    worker.postMessage.mockImplementation(() => {
      container.dispatchEvent(new Event('controllerchange'));
    });
    const reload = vi.fn();
    const { reloadForNewVersion } = await loadAppUpdate();

    await reloadForNewVersion({ reload });

    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'takeOver' });
    expect(reload).toHaveBeenCalledOnce();
  });

  it('waits for a worker that is still installing', async () => {
    const { worker, moveTo } = fakeWorker('installing');
    const container = fakeContainer({ waiting: null, installing: worker });
    worker.postMessage.mockImplementation(() => {
      container.dispatchEvent(new Event('controllerchange'));
    });
    const reload = vi.fn();
    const { reloadForNewVersion } = await loadAppUpdate();

    const reloading = reloadForNewVersion({ reload });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(worker.postMessage).not.toHaveBeenCalled();
    moveTo('installed');
    await reloading;

    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'takeOver' });
    expect(reload).toHaveBeenCalledOnce();
  });

  it("stages the server's version first when the version monitor has not yet", async () => {
    vi.stubGlobal('fetch', publishes('build-2'));
    const { worker } = fakeWorker('installed');
    const container = fakeContainer({ waiting: null, installing: null, active: {} });
    container.register.mockResolvedValue({ waiting: worker, installing: null });
    worker.postMessage.mockImplementation(() => {
      container.dispatchEvent(new Event('controllerchange'));
    });
    const reload = vi.fn();
    const { checkForNewVersion, reloadForNewVersion } = await loadAppUpdate();
    await checkForNewVersion();

    await reloadForNewVersion({ reload });

    const [scriptUrl] = container.register.mock.calls[0] as unknown as [URL];
    expect(scriptUrl.searchParams.get('version')).toBe('build-2');
    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'takeOver' });
    expect(reload).toHaveBeenCalledOnce();
  });

  it('reloads after the time limit when the new worker never takes over', async () => {
    const { worker } = fakeWorker('installed');
    fakeContainer({ waiting: worker, installing: null });
    const reload = vi.fn();
    const { reloadForNewVersion, TAKE_OVER_TIMEOUT_MS } = await loadAppUpdate();

    const reloading = reloadForNewVersion({ reload });
    await vi.advanceTimersByTimeAsync(TAKE_OVER_TIMEOUT_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await reloading;
    expect(reload).toHaveBeenCalledOnce();
  });

  it('unregisters the worker and reloads once when the server now has an app whose worker never takes over', async () => {
    vi.stubGlobal('fetch', publishes('legacy-build'));
    const { worker } = fakeWorker('installed');
    const reload = vi.fn();
    const unregister = vi.fn(async () => {
      expect(reload).not.toHaveBeenCalled();
      return true;
    });
    fakeContainer({ waiting: worker, installing: null, unregister });
    const { reloadForNewVersion, TAKE_OVER_TIMEOUT_MS } = await loadAppUpdate();

    const reloading = reloadForNewVersion({ reload });
    await vi.advanceTimersByTimeAsync(TAKE_OVER_TIMEOUT_MS);
    await reloading;

    expect(worker.postMessage).toHaveBeenCalledWith({ type: 'takeOver' });
    expect(unregister).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('unregisters the worker when the new one fails to install or to register', async () => {
    vi.stubGlobal('fetch', publishes('build-2'));
    const reload = vi.fn();
    const { worker } = fakeWorker('redundant');
    const failedInstall = {
      waiting: null,
      installing: worker,
      unregister: vi.fn(async () => true),
    };
    fakeContainer(failedInstall);
    await (await loadAppUpdate()).reloadForNewVersion({ reload });

    const failedRegister = { waiting: null, installing: null, unregister: vi.fn(async () => true) };
    const container = fakeContainer(failedRegister);
    container.register.mockRejectedValue(new TypeError('Failed to register a ServiceWorker'));
    const update = await loadAppUpdate();
    await update.checkForNewVersion();
    await update.reloadForNewVersion({ reload });

    expect(failedInstall.unregister).toHaveBeenCalledOnce();
    expect(failedRegister.unregister).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('keeps the worker when the new one cannot take over and the server is out of reach or has this version', async () => {
    const reload = vi.fn();
    for (const fetchMock of [
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
      publishes(BUILD),
    ]) {
      vi.stubGlobal('fetch', fetchMock);
      const { worker } = fakeWorker('installed');
      const unregister = vi.fn(async () => true);
      fakeContainer({ waiting: worker, installing: null, unregister });
      // eslint-disable-next-line no-await-in-loop
      const { reloadForNewVersion, TAKE_OVER_TIMEOUT_MS } = await loadAppUpdate();

      const reloading = reloadForNewVersion({ reload });
      // eslint-disable-next-line no-await-in-loop
      await vi.advanceTimersByTimeAsync(TAKE_OVER_TIMEOUT_MS);
      // eslint-disable-next-line no-await-in-loop
      await reloading;

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(unregister).not.toHaveBeenCalled();
    }
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('just reloads without a service worker, a registration or a worker to hand over to', async () => {
    const reload = vi.fn();
    vi.stubGlobal('navigator', {});
    let update = await loadAppUpdate();
    await update.reloadForNewVersion({ reload });

    fakeContainer(undefined);
    update = await loadAppUpdate();
    await update.reloadForNewVersion({ reload });

    const { worker } = fakeWorker('redundant');
    fakeContainer({ waiting: null, installing: worker });
    update = await loadAppUpdate();
    await update.reloadForNewVersion({ reload });

    expect(reload).toHaveBeenCalledTimes(3);
    expect(worker.postMessage).not.toHaveBeenCalled();
  });
});

describe('ready new version', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', publishes('build-2'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('is ready only once the installing worker has left installing', async () => {
    const { worker, moveTo } = fakeWorker('installing');
    fakeContainer({ waiting: null, installing: worker });
    const { checkForNewVersion, getNewVersion, getReadyVersion, subscribeToNewVersion } =
      await loadAppUpdate();
    const listener = vi.fn();
    subscribeToNewVersion(listener);

    await checkForNewVersion();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getNewVersion()).toBe('build-2');
    expect(getReadyVersion()).toBeUndefined();
    expect(listener).toHaveBeenCalledOnce();

    moveTo('installed');
    await vi.advanceTimersByTimeAsync(0);
    expect(getReadyVersion()).toBe('build-2');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('stages the new worker itself and waits for its install', async () => {
    const { worker, moveTo } = fakeWorker('installing');
    const container = fakeContainer({ waiting: null, installing: null, active: {} });
    container.register.mockResolvedValue({ waiting: null, installing: worker });
    const { checkForNewVersion, getReadyVersion } = await loadAppUpdate();

    await checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    const [scriptUrl] = container.register.mock.calls[0] as unknown as [URL];
    expect(scriptUrl.searchParams.get('version')).toBe('build-2');
    expect(getReadyVersion()).toBeUndefined();

    moveTo('installed');
    await vi.advanceTimersByTimeAsync(0);
    expect(getReadyVersion()).toBe('build-2');
  });

  it("waits for the new build's worker, not an older build's that still waits, and reloads into it", async () => {
    const older = fakeWorker('installed', 'build-1.5').worker;
    const { worker: newer, moveTo } = fakeWorker('installing');
    const container = fakeContainer({ waiting: older, installing: newer });
    newer.postMessage.mockImplementation(() => {
      container.dispatchEvent(new Event('controllerchange'));
    });
    const { checkForNewVersion, getReadyVersion, reloadForNewVersion } = await loadAppUpdate();

    await checkForNewVersion();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getReadyVersion()).toBeUndefined();
    expect(container.register).not.toHaveBeenCalled();

    const reload = vi.fn();
    const reloading = reloadForNewVersion({ reload });
    await vi.advanceTimersByTimeAsync(1_000);
    moveTo('installed');
    await reloading;

    expect(getReadyVersion()).toBe('build-2');
    expect(older.postMessage).not.toHaveBeenCalled();
    expect(newer.postMessage).toHaveBeenCalledWith({ type: 'takeOver' });
    expect(reload).toHaveBeenCalledOnce();
  });

  it("registers the new build when only an older build's worker waits", async () => {
    const older = fakeWorker('installed', 'build-1.5').worker;
    const { worker: newer, moveTo } = fakeWorker('installing');
    const container = fakeContainer({ waiting: older, installing: null });
    container.register.mockResolvedValue({ waiting: older, installing: newer });
    const { checkForNewVersion, getReadyVersion } = await loadAppUpdate();

    await checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    const [scriptUrl] = container.register.mock.calls[0] as unknown as [URL];
    expect(scriptUrl.searchParams.get('version')).toBe('build-2');
    expect(getReadyVersion()).toBeUndefined();

    moveTo('installed');
    await vi.advanceTimersByTimeAsync(0);
    expect(getReadyVersion()).toBe('build-2');
  });

  it('reloads into a later deployment found after the card showed, whose worker replaced the first', async () => {
    const { worker: second } = fakeWorker('installed');
    const registration = { waiting: second, installing: null, unregister: vi.fn(async () => true) };
    const container = fakeContainer(registration);
    const update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBe('build-2');
    const listener = vi.fn();
    update.subscribeToNewVersion(listener);

    // The version monitor stages build 3, whose worker replaces build 2's.
    vi.stubGlobal('fetch', publishes('build-3'));
    const { worker: third } = fakeWorker('installed', 'build-3');
    registration.waiting = third;
    third.postMessage.mockImplementation(() => {
      container.dispatchEvent(new Event('controllerchange'));
    });
    await update.checkForNewVersion();
    expect(update.getNewVersion()).toBe('build-3');
    // The card stays.
    expect(update.getReadyVersion()).toBeDefined();
    expect(listener).toHaveBeenCalledOnce();

    const reload = vi.fn();
    await update.reloadForNewVersion({ reload });
    expect(third.postMessage).toHaveBeenCalledWith({ type: 'takeOver' });
    expect(second.postMessage).not.toHaveBeenCalled();
    expect(container.register).not.toHaveBeenCalled();
    expect(registration.unregister).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('waits for the later deployment when one is found before the first was ready', async () => {
    const { worker: second, moveTo: moveSecond } = fakeWorker('installing');
    const registration = { waiting: null, installing: second };
    fakeContainer(registration);
    const update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);

    vi.stubGlobal('fetch', publishes('build-3'));
    const { worker: third, moveTo: moveThird } = fakeWorker('installing', 'build-3');
    registration.installing = third;
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    // Build 3's install replaces build 2's, which is not ready for build 3.
    moveSecond('redundant');
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBeUndefined();

    moveThird('installed');
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBe('build-3');
  });

  it('is ready at once with a waiting worker, without a registration or a service worker', async () => {
    const { worker } = fakeWorker('installed');
    fakeContainer({ waiting: worker, installing: null });
    let update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBe('build-2');

    fakeContainer(undefined);
    update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBe('build-2');

    vi.stubGlobal('navigator', {});
    update = await loadAppUpdate();
    await update.checkForNewVersion();
    // Without a service worker it is ready as soon as it is known.
    expect(update.getReadyVersion()).toBe('build-2');
  });

  it('is ready when the install fails or the worker cannot be registered, so the reload can retire the old one', async () => {
    const { worker, moveTo } = fakeWorker('installing');
    fakeContainer({ waiting: null, installing: worker });
    let update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBeUndefined();
    moveTo('redundant');
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBe('build-2');

    const container = fakeContainer({ waiting: null, installing: null });
    container.register.mockRejectedValue(new TypeError('Failed to register a ServiceWorker'));
    update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(0);
    expect(update.getReadyVersion()).toBe('build-2');
  });

  it('is ready after the time limit when the worker never finishes installing or registering', async () => {
    const { worker } = fakeWorker('installing');
    fakeContainer({ waiting: null, installing: worker });
    let update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(update.NEW_WORKER_READY_TIMEOUT_MS - 1);
    expect(update.getReadyVersion()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(update.getReadyVersion()).toBe('build-2');

    const container = fakeContainer({ waiting: null, installing: null });
    container.register.mockReturnValue(new Promise(() => {}));
    update = await loadAppUpdate();
    await update.checkForNewVersion();
    await vi.advanceTimersByTimeAsync(update.NEW_WORKER_READY_TIMEOUT_MS);
    expect(update.getReadyVersion()).toBe('build-2');
  });
});

describe('failed modules', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.head.replaceChildren();
  });

  /** A module preload link of Vite's helper that failed to load. */
  const failPreload = (href: string, rel = 'modulepreload') => {
    const link = document.createElement('link');
    link.rel = rel;
    link.href = href;
    document.head.append(link);
    link.dispatchEvent(new Event('error'));
  };

  it('refetches failed preloads before a native shell reload without polling', async () => {
    const { reloadForNewVersion, watchForNewVersion } = await loadAppUpdate();
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const fetchMock = vi.fn(async (_url: RequestInfo | URL) => new Response(''));
    vi.stubGlobal('fetch', fetchMock);
    const getRegistration = vi.fn().mockRejectedValue(new Error('Service worker unavailable'));
    const register = vi.fn();
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration, register } });
    vi.useFakeTimers();

    const stop = watchForNewVersion();
    try {
      expect(vi.getTimerCount()).toBe(0);
      failChunk();
      failPreload('/assets/Board-a1.js');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      stop();
    }
    failPreload('/assets/Later-b2.js');
    const reload = vi.fn(() => {
      expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        '/assets/Board-a1.js',
      ]);
    });

    await reloadForNewVersion({ reload });

    expect(reload).toHaveBeenCalledOnce();
    expect(getRegistration).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it('fetches each module whose preload failed before the reload, once', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL) => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { reloadForNewVersion, watchForNewVersion } = await loadAppUpdate();
    const stop = watchForNewVersion();
    failPreload('/assets/Board-a1.js');
    failPreload('/assets/board-data-b2.js');
    failPreload('/assets/Board-c3.css', 'stylesheet');
    stop();
    failPreload('/assets/Later-d4.js');
    const reload = vi.fn(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    await reloadForNewVersion({ reload });

    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/assets/Board-a1.js',
      '/assets/board-data-b2.js',
    ]);
    expect(reload).toHaveBeenCalledOnce();
    await reloadForNewVersion({ reload: vi.fn() });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('an update the app itself downloaded', () => {
  const never = () => new Promise<void>(() => undefined);
  const notReady = () => Object.assign(new Error('No update is ready'), { code: 'NOT_READY' });
  const v10 = '2026.11.10';

  it('skips web version checks in Electron but still offers and installs desktop updates', async () => {
    const {
      checkForNewVersion,
      getReadyVersion,
      reloadForNewVersion,
      setAppUpdate,
      watchForNewVersion,
    } = await loadAppUpdate();
    const fetchMock = publishes('web-build');
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('mindroomDesktop', {});
    vi.useFakeTimers();
    try {
      const stop = watchForNewVersion();
      expect(vi.getTimerCount()).toBe(0);
      failChunk();
      await checkForNewVersion();
      stop();
      expect(getReadyVersion()).toBeUndefined();

      const install = vi.fn(never);
      const reload = vi.fn();
      setAppUpdate({ version: v10, install });
      expect(getReadyVersion()).toBe(v10);
      const attempt = expect(reloadForNewVersion({ timeoutMs: 30, reload })).rejects.toThrow(
        'did not restart'
      );
      await vi.advanceTimersByTimeAsync(30);
      await attempt;
      expect(install).toHaveBeenCalledOnce();
      expect(reload).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('is ready at once, tells the card once, and leaves when it is withdrawn', async () => {
    const { getNewVersion, getReadyVersion, setAppUpdate, subscribeToNewVersion } =
      await loadAppUpdate();
    const listener = vi.fn();
    subscribeToNewVersion(listener);
    setAppUpdate({ version: v10, install: never });
    setAppUpdate({ version: v10, install: never });
    expect([getNewVersion(), getReadyVersion()]).toEqual([v10, v10]);
    expect(listener).toHaveBeenCalledOnce();
    setAppUpdate();
    setAppUpdate();
    expect([getNewVersion(), getReadyVersion()]).toEqual([undefined, undefined]);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['never answers', never],
    ['answers, and the app stays', async () => undefined],
  ])(
    'bounds the whole attempt when the install %s, shares it, and can try again',
    async (_name, answer) => {
      const { getReadyVersion, setAppUpdate, reloadForNewVersion } = await loadAppUpdate();
      const install = vi.fn(answer);
      const reload = vi.fn();
      setAppUpdate({ version: v10, install });
      const started = Date.now();
      const attempts = [
        reloadForNewVersion({ timeoutMs: 30, reload }),
        reloadForNewVersion({ timeoutMs: 30, reload }),
      ];
      await expect(Promise.all(attempts)).rejects.toThrow('did not restart');
      expect(Date.now() - started).toBeLessThan(1000);
      expect(install).toHaveBeenCalledOnce();
      expect(getReadyVersion()).toBe(v10);
      await expect(reloadForNewVersion({ timeoutMs: 30, reload })).rejects.toThrow(
        'did not restart'
      );
      expect(install).toHaveBeenCalledTimes(2);
      expect(reload).not.toHaveBeenCalled();
    }
  );

  it('forgets an update the app says is not ready, and reloads the page from then on', async () => {
    const { getReadyVersion, setAppUpdate, reloadForNewVersion } = await loadAppUpdate();
    const reload = vi.fn();
    setAppUpdate({ version: v10, install: () => Promise.reject(notReady()) });
    await expect(reloadForNewVersion({ timeoutMs: 60_000, reload })).rejects.toThrow(
      'No update is ready'
    );
    expect(getReadyVersion()).toBeUndefined();
    await reloadForNewVersion({ timeoutMs: 10, reload });
    expect(reload).toHaveBeenCalledOnce();
  });

  it('keeps the update after any other rejection', async () => {
    const { getReadyVersion, setAppUpdate, reloadForNewVersion } = await loadAppUpdate();
    setAppUpdate({ version: v10, install: () => Promise.reject(new Error('bridge')) });
    await expect(reloadForNewVersion({ timeoutMs: 60_000, reload: vi.fn() })).rejects.toThrow(
      'bridge'
    );
    expect(getReadyVersion()).toBe(v10);
  });

  it('lets nothing an old attempt hears clear a newer offer', async () => {
    const { getReadyVersion, setAppUpdate, reloadForNewVersion } = await loadAppUpdate();
    const refusals: (() => void)[] = [];
    const install = () =>
      new Promise<void>((_, reject) => {
        refusals.push(() => reject(notReady()));
      });
    // Timed out, then replaced, then refused.
    setAppUpdate({ version: v10, install });
    await expect(reloadForNewVersion({ timeoutMs: 20, reload: vi.fn() })).rejects.toThrow(
      'did not restart'
    );
    setAppUpdate({ version: '2026.11.11', install: never });
    refusals[0]!();
    // Replaced while it ran, then refused before its timeout.
    setAppUpdate({ version: '2026.11.12', install });
    const attempt = reloadForNewVersion({ timeoutMs: 60_000, reload: vi.fn() });
    setAppUpdate({ version: '2026.11.13', install: never });
    refusals[1]!();
    await expect(attempt).rejects.toThrow('No update is ready');
    expect(getReadyVersion()).toBe('2026.11.13');
  });
});
