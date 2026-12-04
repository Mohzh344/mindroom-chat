import type {
  DesktopProvisioningRequest,
  DesktopProvisioningResponse,
  DesktopResult,
} from '../../src/app/lib/desktopBridge';
import { isAllowedHomeserverBaseUrl } from '../../src/app/matrix/cs-api';

const RAW_URL = /^https?:\/\/[^/\\@?#\s]+(\/[^?#\s]*)$/i;
const LOCAL_MINDROOM_ROUTE =
  /^\/v1\/local-mindroom\/(?:connections(?:\/[A-Za-z0-9._~%-]+)?|check-agents|pair\/device\/(?:inspect|approve))$/;
const OWNED_AGENTS_ROUTE = '/v1/desktop/owned-agents';
const TRAVERSAL = /\.\.|%(?:25)*(?:2e|2f|5c)/i;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const TIMEOUT_MS = 15_000;

export const parseProvisioningRequest = ([arg, ...extra]: unknown[]):
  DesktopProvisioningRequest | undefined => {
  if (extra.length !== 0 || !arg || typeof arg !== 'object') return undefined;
  const { method, url, openIdToken, body } = arg as Record<string, unknown>;
  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') return undefined;
  if (typeof url !== 'string' || !isAllowedHomeserverBaseUrl(url)) return undefined;
  // Validate the original path: URL normalizes literal and percent-encoded dot segments.
  const path = RAW_URL.exec(url)?.[1];
  if (!path || TRAVERSAL.test(path)) return undefined;
  if (path === OWNED_AGENTS_ROUTE ? method !== 'GET' : !LOCAL_MINDROOM_ROUTE.test(path))
    return undefined;
  const parsed = new URL(url);
  if (parsed.username || parsed.password || parsed.pathname !== path) return undefined;
  if (
    typeof openIdToken !== 'string' ||
    !openIdToken.trim() ||
    openIdToken.length > 4096 ||
    /[\r\n]/.test(openIdToken)
  )
    return undefined;
  if (
    body !== undefined &&
    (method !== 'POST' || typeof body !== 'string' || Buffer.byteLength(body) > MAX_REQUEST_BYTES)
  )
    return undefined;
  return { method, url, openIdToken, body };
};

/** Privileged, cookie-free transport for the bundled app's provisioning routes only. */
export const performProvisioningRequest = async (
  request: DesktopProvisioningRequest,
  fetchRequest: (url: string, init: RequestInit) => Promise<Response>
): Promise<DesktopResult<DesktopProvisioningResponse>> => {
  const { method, url, openIdToken, body } = request;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchRequest(url, {
      method,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'X-Matrix-OpenID-Token': openIdToken,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body,
    });
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) {
            controller.abort();
            return { ok: false, code: 'RESPONSE_TOO_LARGE' };
          }
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
      } finally {
        reader.releaseLock();
      }
    }
    return { ok: true, value: { status: response.status, text } };
  } catch {
    return {
      ok: false,
      code: controller.signal.aborted ? 'TIMEOUT' : 'PROVISIONING_REQUEST_FAILED',
    };
  } finally {
    clearTimeout(timer);
  }
};
