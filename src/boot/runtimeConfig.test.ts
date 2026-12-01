import { runInNewContext } from 'node:vm';
import { execFileSync } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { buildAuthenticationRecoveryAssets } from '../../scripts/authentication-recovery-assets.mjs';

const assets = await buildAuthenticationRecoveryAssets();
const source = assets['runtime-config.js'];
const native = { Capacitor: { isNativePlatform: () => true } };
const marker = 'mindroom_native_sw_retired';

function load(settings: Record<string, unknown> = {}, prefix = '', scriptSource = source) {
  const scripts: HTMLScriptElement[] = [];
  const window = { ...settings } as Record<string, unknown> & {
    __AUTHENTICATION_RECOVERY_READY__: Promise<void>;
  };
  runInNewContext(scriptSource, {
    window,
    URL,
    document: {
      currentScript: { src: `https://chat.example${prefix}/runtime-config.js` },
      createElement: () => ({}),
      head: { appendChild: (script: HTMLScriptElement) => scripts.push(script) },
    },
  });
  return { window, scripts };
}

describe('runtime configuration bootstrap', () => {
  it('builds a working bootstrap when invoked outside the repository root', () => {
    const builder = new URL('../../scripts/authentication-recovery-assets.mjs', import.meta.url);
    const script = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { buildAuthenticationRecoveryAssets } from ${JSON.stringify(builder.href)};
         const assets = await buildAuthenticationRecoveryAssets();
         process.stdout.write(assets['runtime-config.js']);`,
      ],
      { cwd: new URL('../', import.meta.url), encoding: 'utf8' }
    );
    const { scripts } = load({}, '/chat', script);
    expect(scripts[0]!.src).toBe('https://chat.example/chat/authentication-recovery.js');
  });

  it('preserves deployment settings while loading recovery from the script directory', () => {
    const settings = {
      __APP_BASE_PATH__: '/chat/',
      __ENABLE_SERVICE_WORKER__: false,
      __SERVICE_WORKER_NAVIGATION_FALLBACK_EXCLUDE_PATHS__: ['/login'],
      __AUTHENTICATION_RECOVERY_CONFIG__: { probeUrl: '/probe', navigationUrl: '/login' },
    };
    const { window, scripts } = load(settings, '/chat');
    expect(window).toMatchObject(settings);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]!.src).toBe('https://chat.example/chat/authentication-recovery.js');
  });

  it('supplies web defaults without touching the service worker or caches', () => {
    const serviceWorker = vi.fn();
    const keys = vi.fn();
    const { window, scripts } = load({
      navigator: Object.defineProperty({}, 'serviceWorker', { get: serviceWorker }),
      caches: { keys },
    });
    expect(serviceWorker).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
    expect(window).toMatchObject({
      __APP_BASE_PATH__: '/',
      __ENABLE_SERVICE_WORKER__: true,
      __SERVICE_WORKER_NAVIGATION_FALLBACK_EXCLUDE_PATHS__: [],
      __AUTHENTICATION_RECOVERY_CONFIG__: null,
    });
    expect(scripts[0]!.src).toBe('https://chat.example/authentication-recovery.js');
  });

  it('disables the worker in the desktop shell even without worker or storage APIs', () => {
    expect(load({ mindroomDesktop: {} }).window.__ENABLE_SERVICE_WORKER__).toBe(false);
  });

  it('unregisters legacy Android workers and reloads only once while still controlled', async () => {
    const unregister = vi.fn().mockResolvedValue(true);
    const refused = vi.fn().mockResolvedValue(false);
    const getRegistrations = vi
      .fn()
      .mockResolvedValueOnce([{ unregister }, { unregister: refused }]);
    getRegistrations.mockResolvedValue([]);
    const reload = vi.fn();
    const keys = vi.fn().mockResolvedValue([]);
    const storage = new Map<string, string>();
    const settings = {
      ...native,
      __ENABLE_SERVICE_WORKER__: true,
      navigator: { serviceWorker: { controller: {}, getRegistrations } },
      sessionStorage: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) },
      location: { reload },
      caches: { keys },
    };

    expect(load(settings).window.__ENABLE_SERVICE_WORKER__).toBe(false);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(unregister).toHaveBeenCalledOnce();
    expect(refused).toHaveBeenCalledOnce();
    expect(storage.get(marker)).toBe('1');
    expect(keys).not.toHaveBeenCalled();

    load(settings);
    await setImmediate();
    expect(getRegistrations).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledOnce();
    expect(keys).not.toHaveBeenCalled();
  });

  it.each([
    'unregister returns false',
    'unregister rejects',
    'storage read fails',
    'storage write fails',
  ])('keeps the controlled page and its caches if %s', async (failure) => {
    const unavailable = () => {
      throw new Error(failure);
    };
    const unregister = vi.fn().mockResolvedValue(failure !== 'unregister returns false');
    if (failure === 'unregister rejects') unregister.mockRejectedValue(new Error(failure));
    const reload = vi.fn();
    const keys = vi.fn().mockResolvedValue([]);
    load({
      ...native,
      navigator: {
        serviceWorker: { controller: {}, getRegistrations: async () => [{ unregister }] },
      },
      sessionStorage: {
        getItem: failure === 'storage read fails' ? unavailable : () => null,
        setItem: failure === 'storage write fails' ? unavailable : vi.fn(),
      },
      location: { reload },
      caches: { keys },
    });
    await setImmediate();
    expect(unregister).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
  });

  it('unregisters an idle worker and clears only worker caches without reloading', async () => {
    const unregister = vi.fn().mockResolvedValue(true);
    const removeItem = vi.fn();
    const reload = vi.fn();
    const names = [
      'workbox-precache-v2-https://localhost/',
      'mindroom-build-assets',
      'mindroom-languages',
      'mindroom-development-offline',
    ];
    const keys = vi
      .fn()
      .mockResolvedValue([
        ...names,
        'mindroom-avatars-v1',
        `mindroom-avatars-v2:${encodeURIComponent('@alice:hs')}`,
        'unrelated',
      ]);
    const deleteCache = vi.fn().mockResolvedValue(true);
    load({
      ...native,
      navigator: {
        serviceWorker: { controller: null, getRegistrations: async () => [{ unregister }] },
      },
      sessionStorage: { removeItem },
      location: { reload },
      caches: { keys, delete: deleteCache },
    });
    await vi.waitFor(() => expect(deleteCache.mock.calls).toEqual(names.map((name) => [name])));
    expect(keys).toHaveBeenCalledOnce();
    expect(unregister).toHaveBeenCalledOnce();
    expect(removeItem).toHaveBeenCalledExactlyOnceWith(marker);
    expect(reload).not.toHaveBeenCalled();
  });

  it.each(['onload', 'onerror'] as const)('settles readiness after %s', async (event) => {
    const { window, scripts } = load();
    let settled = false;
    const ready = window.__AUTHENTICATION_RECOVERY_READY__.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    (scripts[0]![event] as () => void)();
    await ready;
    expect(settled).toBe(true);
  });
});
