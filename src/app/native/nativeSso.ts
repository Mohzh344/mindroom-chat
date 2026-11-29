import { Browser } from '@capacitor/browser';
import { Capacitor, registerPlugin } from '@capacitor/core';
import type { AppUrlPlugin } from '../lib/desktopBridge';
import { desktopBridge, isDesktopApp } from '../lib/nativeShell';
import {
  clearPendingUniversalLink,
  getAppPathFromUniversalLink,
  getWebOnlyUniversalLinkUrl,
  openUniversalLinkPath,
  writeAppPathToAddress,
} from './nativeUniversalLinks';

const NATIVE_SSO_SCHEME = 'mindroom';
const NATIVE_SSO_HOST = 'auth';
const SUPPORTED_NATIVE_APP_PLATFORMS = new Set(['android', 'ios']);
const LAUNCH_REPEAT_WINDOW_MS = 2000;
type StandaloneNavigator = Navigator & { standalone?: boolean };
type MindRoomAuthPlugin = {
  authenticate(options: {
    url: string;
    callbackScheme: string;
    ephemeral: boolean;
  }): Promise<{ url?: string }>;
  signInWithApple(options: {
    url: string;
    callbackScheme: string;
    ephemeral: boolean;
  }): Promise<NativeAppleCredential>;
};

let mindRoomAuthPlugin: MindRoomAuthPlugin | undefined;

type NativeAppleCredential = {
  url?: string;
  authorizationCode?: string;
  email?: string;
  familyName?: string;
  givenName?: string;
  identityToken?: string;
  nonce?: string;
  user?: string;
};

type NativeAppleLoginResponse = {
  expiresInMs?: number;
  loginToken?: string;
};

type NativeAppleLoginOptions = {
  baseUrl: string;
  ssoUrl: string;
  ephemeral?: boolean;
  providerId?: string;
  redirectUrl: string;
  request?: typeof fetch;
};

const normalizePath = (path: string): string => path.replace(/\/{2,}/g, '/');

const getMindRoomAuthPlugin = (): MindRoomAuthPlugin => {
  if (!mindRoomAuthPlugin) {
    mindRoomAuthPlugin = registerPlugin<MindRoomAuthPlugin>('MindRoomAuth');
  }

  return mindRoomAuthPlugin;
};

export const buildNativeSsoRedirectUrl = (webRedirectUrl: string): string => {
  const parsed = new URL(webRedirectUrl);
  return `${NATIVE_SSO_SCHEME}://${NATIVE_SSO_HOST}${parsed.pathname}${parsed.search}${parsed.hash}`;
};

const getPathFromHostlessNativeUrl = (pathname: string): string | undefined => {
  const normalizedPathname = normalizePath(pathname.startsWith('/') ? pathname : `/${pathname}`);
  const hostPrefix = `/${NATIVE_SSO_HOST}`;

  if (normalizedPathname === hostPrefix) return '/';
  if (normalizedPathname.startsWith(`${hostPrefix}/`)) {
    return normalizedPathname.slice(hostPrefix.length);
  }

  return undefined;
};

export const isNativeIOS = (): boolean =>
  Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios';

export const isNativeAndroid = (): boolean =>
  Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';

export const isNativeApp = (): boolean =>
  isDesktopApp() ||
  (Capacitor.isNativePlatform() && SUPPORTED_NATIVE_APP_PLATFORMS.has(Capacitor.getPlatform()));

const isIOSWebPlatform = (): boolean => {
  if (typeof window === 'undefined' || !window.navigator) return false;

  const { userAgent = '', platform = '', maxTouchPoints = 0 } = window.navigator;
  return /iPad|iPhone|iPod/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1);
};

export const isMobileTouchPlatform = (): boolean => {
  if (isNativeAndroid() || isNativeIOS()) return true;
  if (typeof window === 'undefined' || !window.navigator) return false;
  const { userAgent, maxTouchPoints } = window.navigator;
  const hasTouch = maxTouchPoints > 0 || window.matchMedia?.('(pointer: coarse)').matches === true;
  return hasTouch && (/Android/i.test(userAgent) || isIOSWebPlatform());
};

export const isIOSStandaloneWebApp = (): boolean => {
  if (isNativeIOS()) return false;
  if (typeof window === 'undefined') return false;
  if (!isIOSWebPlatform()) return false;

  const standaloneDisplayMode =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: standalone)').matches;

  return standaloneDisplayMode || (window.navigator as StandaloneNavigator).standalone === true;
};

/**
 * Opens the page a sign-in callback names. Always through the address, never the mounted router's
 * `navigate`: with a hash router the callback carries its route after `#` (`/#/login/...`), which
 * that router would put after a second `#`.
 */
export const routeNativeSsoCallback = (incomingUrl: string): boolean => {
  const appPath = getAppPathFromNativeSsoUrl(incomingUrl);
  if (!appPath || typeof window === 'undefined') return false;

  Promise.resolve(Browser.close()).catch(() => undefined);
  clearPendingUniversalLink();
  writeAppPathToAddress(appPath);

  return true;
};

// Capacitor keeps returning the last opened URL from `getLaunchUrl()` after the
// page reloads (for example to recover from a lost IndexedDB server). That URL
// was handled before the reload; later URLs arrive through `appUrlOpen`.
const isPageReload = (): boolean => {
  try {
    const [navigation] = performance.getEntriesByType(
      'navigation'
    ) as PerformanceNavigationTiming[];
    return navigation?.type === 'reload';
  } catch {
    return false;
  }
};

export const registerNativeAppUrlCallbacks = (nativeApp: AppUrlPlugin): void => {
  let handledOpenUrl = false;
  // Capacitor may replay the launch Universal Link on `appUrlOpen` right after `getLaunchUrl()`.
  let launchUrlToRepeat: string | undefined;
  let launchRepeatTimer: ReturnType<typeof setTimeout> | undefined;

  const clearLaunchRepeat = (): void => {
    launchUrlToRepeat = undefined;
    if (launchRepeatTimer !== undefined) {
      clearTimeout(launchRepeatTimer);
      launchRepeatTimer = undefined;
    }
  };

  const handleNativeAppUrl = (url: string): 'sso' | 'universal' | 'web' | undefined => {
    if (routeNativeSsoCallback(url)) return 'sso';
    const appPath = getAppPathFromUniversalLink(url);
    if (appPath && typeof window !== 'undefined') {
      openUniversalLinkPath(appPath);
      return 'universal';
    }
    const webOnlyUrl = isNativeAndroid() ? getWebOnlyUniversalLinkUrl(url) : undefined;
    if (webOnlyUrl) {
      Promise.resolve(Browser.open({ url: webOnlyUrl })).catch(() => undefined);
      return 'web';
    }
    // Keep rejected callbacks diagnosable without disclosing codes or credentials.
    // eslint-disable-next-line no-console
    console.warn('[MindRoom] Ignored unsupported app URL');
    return undefined;
  };

  nativeApp
    .getLaunchUrl()
    .then((launchUrl) => {
      const url = launchUrl?.url;
      const handled =
        url && !handledOpenUrl && !isPageReload() ? handleNativeAppUrl(url) : undefined;
      if (url && (handled === 'universal' || handled === 'web')) {
        clearLaunchRepeat();
        launchUrlToRepeat = url;
        launchRepeatTimer = setTimeout(() => {
          launchUrlToRepeat = undefined;
          launchRepeatTimer = undefined;
        }, LAUNCH_REPEAT_WINDOW_MS);
      }
    })
    .catch(() => undefined);

  nativeApp
    .addListener('appUrlOpen', (event) => {
      if (event.url && event.url === launchUrlToRepeat) {
        clearLaunchRepeat();
        handledOpenUrl = true;
        return;
      }
      clearLaunchRepeat();
      if (event.url && handleNativeAppUrl(event.url)) handledOpenUrl = true;
    })
    .catch(() => undefined);
};

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');

const buildLoginTokenRedirectUrl = (redirectUrl: string, loginToken: string): string => {
  const target = new URL(redirectUrl);
  target.searchParams.set('loginToken', loginToken);
  return target.toString();
};

const routeLoginTokenRedirect = (redirectUrl: string, loginToken: string): void => {
  const targetUrl = buildLoginTokenRedirectUrl(redirectUrl, loginToken);

  if (routeNativeSsoCallback(targetUrl)) return;

  window.location.replace(targetUrl);
};

/**
 * Opens `url` in an iOS authentication session and returns the callback URL it ends at.
 * An ephemeral session starts without Safari's cookies and keeps none of its own.
 */
export const authenticateInNativeBrowser = async (
  url: string,
  callbackScheme: string,
  ephemeral = false
): Promise<string | undefined> =>
  (await getMindRoomAuthPlugin().authenticate({ callbackScheme, ephemeral, url })).url;

export const openNativeSsoBrowser = async (
  url: string,
  ephemeral = false,
  homeserver?: string
): Promise<void> => {
  const bridge = desktopBridge();
  if (bridge) {
    const target = new URL(url);
    const rawRedirect = target.searchParams.get('redirectUrl');
    const callback = rawRedirect ? getAppPathFromNativeSsoUrl(rawRedirect) : undefined;
    if (!homeserver || !callback) throw new Error('Desktop SSO requires homeserver and callback');
    const started = await bridge.startSignIn({ homeserver, callback });
    if (!started.ok) throw new Error(`Desktop SSO could not start (${started.code})`);
    target.searchParams.set('redirectUrl', started.value);
    const opened = await bridge.openSignIn(target.toString());
    if (!opened.ok) throw new Error(`Desktop SSO could not open (${opened.code})`);
    return;
  }

  if (isNativeIOS() && Capacitor.isPluginAvailable('MindRoomAuth')) {
    const callbackUrl = await authenticateInNativeBrowser(url, NATIVE_SSO_SCHEME, ephemeral);

    if (callbackUrl) {
      routeNativeSsoCallback(callbackUrl);
    }

    return;
  }

  await Browser.open({ url, presentationStyle: 'fullscreen' });
};

export const signInWithNativeApple = async ({
  baseUrl,
  ssoUrl,
  ephemeral = false,
  providerId,
  redirectUrl,
  request = fetch,
}: NativeAppleLoginOptions): Promise<void> => {
  if (!isNativeIOS() || !Capacitor.isPluginAvailable('MindRoomAuth')) {
    throw new Error('Native Apple sign-in is unavailable');
  }

  const credential = await getMindRoomAuthPlugin().signInWithApple({
    url: ssoUrl,
    callbackScheme: NATIVE_SSO_SCHEME,
    ephemeral,
  });
  // The native shell chooses browser SSO when its signing profile cannot
  // authorize Apple's native API. Keep platform decisions out of web code.
  if (credential.url) {
    if (!routeNativeSsoCallback(credential.url)) {
      throw new Error('Apple browser sign-in returned an unsupported callback');
    }
    return;
  }

  if (!credential.identityToken) {
    throw new Error('Native Apple sign-in did not return an identity token');
  }

  const response = await request(
    `${trimTrailingSlash(baseUrl)}/_matrix/client/unstable/org.mindroom.login/apple`,
    {
      body: JSON.stringify({
        authorizationCode: credential.authorizationCode,
        identityToken: credential.identityToken,
        nonce: credential.nonce,
        providerId,
      }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    }
  );

  if (!response.ok) {
    throw new Error(`Native Apple sign-in exchange failed with HTTP ${response.status}`);
  }

  const body = (await response.json()) as NativeAppleLoginResponse;
  if (!body.loginToken) {
    throw new Error('Native Apple sign-in exchange did not return a Matrix login token');
  }

  routeLoginTokenRedirect(redirectUrl, body.loginToken);
};

const isSafeRelativeAppPath = (appPath: string): boolean => {
  if (!appPath.startsWith('/') || appPath.startsWith('//') || appPath.includes('\\')) {
    return false;
  }
  try {
    return new URL(appPath, 'https://mindroom.invalid').origin === 'https://mindroom.invalid';
  } catch {
    return false;
  }
};

export const getAppPathFromNativeSsoUrl = (incomingUrl: string): string | undefined => {
  if (incomingUrl.split(/[?#]/, 1)[0]?.includes('\\')) return undefined;
  try {
    const parsed = new URL(incomingUrl);

    if (parsed.protocol !== `${NATIVE_SSO_SCHEME}:` || parsed.username || parsed.password) {
      return undefined;
    }
    if (parsed.pathname.includes('\\')) return undefined;

    let path: string | undefined;
    if (parsed.host === NATIVE_SSO_HOST) {
      path = normalizePath(parsed.pathname || '/');
    } else if (!parsed.host) {
      // Some iOS URL open paths arrive as `mindroom:/auth/...` (no host) instead
      // of `mindroom://auth/...`. Accept both formats.
      path = getPathFromHostlessNativeUrl(parsed.pathname);
    }

    if (!path || !isSafeRelativeAppPath(path)) return undefined;
    const result = `${path}${parsed.search}${parsed.hash}`;
    return isSafeRelativeAppPath(result) ? result : undefined;
  } catch {
    return undefined;
  }
};
