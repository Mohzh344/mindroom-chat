import type { AuthenticationRecoveryWindow } from './authenticationRecovery';

const runtime = window as AuthenticationRecoveryWindow & {
  Capacitor?: { isNativePlatform?: () => boolean };
  __APP_BASE_PATH__?: string;
  __ENABLE_SERVICE_WORKER__?: boolean;
  __SERVICE_WORKER_NAVIGATION_FALLBACK_EXCLUDE_PATHS__?: string[];
};

const RETIRED_MARKER = 'mindroom_native_sw_retired';

function isBundledShell(): boolean {
  if (runtime.mindroomDesktop !== undefined) return true;
  try {
    return runtime.Capacitor?.isNativePlatform?.() === true;
  } catch {
    return false;
  }
}

async function clearSwCaches(): Promise<void> {
  try {
    const caches = runtime.caches;
    if (!caches) return;
    // Offline avatars live in a separate cache owned by the app, not the worker.
    const owned = new Set([
      'mindroom-build-assets',
      'mindroom-languages',
      'mindroom-development-offline',
    ]);
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith('workbox-precache-') || owned.has(name))
        .map((name) => caches.delete(name))
    );
  } catch {
    // CacheStorage is best effort and may be unavailable in this shell.
  }
}

async function retireServiceWorkers(): Promise<void> {
  let hadController = false;
  let released = false;
  try {
    const sw = runtime.navigator?.serviceWorker;
    hadController = Boolean(sw?.controller);
    if (sw?.getRegistrations) {
      const registrations = await sw.getRegistrations();
      const results = await Promise.all(registrations.map((reg) => reg.unregister()));
      released = registrations.length === 0 || results.some(Boolean);
    }
  } catch {
    // Do not reload if we could not tell whether the old worker was released.
  }

  if (!hadController) {
    try {
      runtime.sessionStorage?.removeItem(RETIRED_MARKER);
    } catch {
      // Storage may be blocked.
    }
    // A page still controlled by the old worker may need its cached files.
    await clearSwCaches();
  } else if (released) {
    try {
      const { sessionStorage, location } = runtime;
      if (sessionStorage && location && sessionStorage.getItem(RETIRED_MARKER) !== '1') {
        sessionStorage.setItem(RETIRED_MARKER, '1');
        // The fresh, uncontrolled page can clear the caches without delaying this reload.
        location.reload();
      }
    } catch {
      // Without a working one-shot guard, never reload.
    }
  }
}

// Docker and custom deployments can prepend settings to this same bootstrap.
runtime.__APP_BASE_PATH__ ??= '/';
if (isBundledShell()) {
  // This script is not precached, so it can retire the worker even from an old cached APK shell.
  runtime.__ENABLE_SERVICE_WORKER__ = false;
  void retireServiceWorkers();
} else {
  runtime.__ENABLE_SERVICE_WORKER__ ??= true;
}
runtime.__SERVICE_WORKER_NAVIGATION_FALLBACK_EXCLUDE_PATHS__ ??= [];
runtime.__AUTHENTICATION_RECOVERY_CONFIG__ ??= null;

const script = document.createElement('script');
script.src = new URL(
  'authentication-recovery.js',
  (document.currentScript as HTMLScriptElement).src
).href;
script.async = false;
runtime.__AUTHENTICATION_RECOVERY_READY__ = new Promise<void>((resolve) => {
  script.onload = () => resolve();
  script.onerror = () => resolve();
});
document.head.appendChild(script);
