import { Capacitor, CapacitorHttp } from '@capacitor/core';
import type { DesktopProvisioningRequest } from '../lib/desktopBridge';
import { isRecord } from '../lib/isRecord';
import { isStrictMatrixUserId } from '../lib/matrixIds';
import { desktopBridge } from '../lib/nativeShell';
import { isMindroomAgentName } from '../matrix/protocol/agentIdentity';
import { getCloudflareAccessToken } from '../native/cloudflareAccess';

export type LocalMindroomConnection = {
  id?: string;
  client_name?: string;
  created_at?: string;
  last_seen_at?: string;
  namespace?: string;
  revoked_at?: string | null;
  [key: string]: unknown;
};

export type LocalMindroomPairDevice = {
  client_name: string;
  // Optional because provisioning services deployed before this field omit it.
  client_ip?: string | null;
  created_at: string;
  expires_at: string;
  status: 'pending' | 'approved';
};

export type LocalMindroomConnectionsResponse = {
  connections: LocalMindroomConnection[];
};

const LOCAL_MINDROOM_API_PATH = '/v1/local-mindroom';
const LOCAL_MINDROOM_TRANSPORT_ERROR =
  'Unable to reach the provisioning API. Verify the server/proxy is reachable from this app.';

export class LocalMindroomApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'LocalMindroomApiError';
    this.status = status;
  }
}

export class HomeserverSignedOutError extends LocalMindroomApiError {
  constructor() {
    super('Account is no longer signed in', 401);
    this.name = 'HomeserverSignedOutError';
  }
}

const toPayloadErrorMessage = (payload: unknown, status: number): string => {
  if (payload && typeof payload === 'object') {
    if ('message' in payload && typeof payload.message === 'string') return payload.message;
    if ('error' in payload && typeof payload.error === 'string') return payload.error;
    if ('detail' in payload && typeof payload.detail === 'string') return payload.detail;
  }

  if (typeof payload === 'string' && payload.trim()) return payload;
  return `Request failed (${status})`;
};

const getApiBaseUrl = (provisioningBaseUrl?: string): string => {
  const baseUrl = provisioningBaseUrl?.trim();
  if (!baseUrl) return LOCAL_MINDROOM_API_PATH;
  return `${baseUrl.replace(/\/+$/, '')}${LOCAL_MINDROOM_API_PATH}`;
};

const shouldUseNativeHttp = (request?: typeof fetch): boolean =>
  request === undefined && Capacitor.isNativePlatform();

const parseJson = (data: unknown): unknown => (typeof data === 'string' ? JSON.parse(data) : data);

type TransportResponse = { status: number; readPayload: () => Promise<unknown> | unknown };
type RequestData =
  Omit<DesktopProvisioningRequest, 'url'> | { method: 'POST'; accessToken: string; body: string };

const resolveRequestUrl = (url: string) => {
  try {
    return new URL(url, globalThis.location?.href);
  } catch {
    return undefined;
  }
};

// A browser rejects CORS and ordinary network failures alike. Keep this distinct from
// native transport failures, JSON errors and aborts so only optional browser probes can fall back.
export class BrowserProvisioningNetworkError extends LocalMindroomApiError {
  constructor() {
    super(LOCAL_MINDROOM_TRANSPORT_ERROR, 0);
  }
}

const requestResponse = async (
  request: typeof fetch | undefined,
  url: string,
  data: RequestData,
  signal?: AbortSignal
): Promise<TransportResponse> => {
  try {
    signal?.throwIfAborted();
    const { body, method } = data;
    const auth = 'openIdToken' in data ? data : undefined;
    const desktop = auth ? desktopBridge() : undefined;
    const desktopRequest = request === undefined ? desktop?.provisioningRequest : undefined;
    if (desktopRequest && auth) {
      const response = await desktopRequest({ url, ...auth });
      signal?.throwIfAborted();
      if (!response.ok) throw new LocalMindroomApiError(LOCAL_MINDROOM_TRANSPORT_ERROR, 0);
      const { status, text } = response.value;
      return { status, readPayload: () => parseJson(text) };
    }

    const resolvedUrl = auth && resolveRequestUrl(url);
    const sameOrigin = resolvedUrl?.origin === globalThis.location?.origin && Boolean(resolvedUrl);
    const crossOrigin =
      Boolean(globalThis.location?.origin) && resolvedUrl?.origin !== globalThis.location?.origin;
    const cfToken = resolvedUrl ? getCloudflareAccessToken(resolvedUrl) : undefined;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if ('openIdToken' in data) headers['X-Matrix-OpenID-Token'] = data.openIdToken;
    else headers.Authorization = `Bearer ${data.accessToken}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (cfToken) headers['cf-access-token'] = cfToken;
    const jsonBody = body === undefined ? {} : { body };
    if (shouldUseNativeHttp(request)) {
      const response = await CapacitorHttp.request({
        url,
        method,
        headers,
        responseType: 'json',
        ...(body === undefined ? {} : { data: body }),
        ...(auth ? { disableRedirects: true } : {}),
      });
      signal?.throwIfAborted();
      return { status: response.status, readPayload: () => parseJson(response.data) };
    }

    try {
      const response = await (request ?? fetch)(url, {
        method,
        headers,
        ...jsonBody,
        credentials: sameOrigin ? 'include' : 'omit',
        ...(auth ? { redirect: 'error', cache: 'no-store' } : {}),
        ...(signal ? { signal } : {}),
      });
      return { status: response.status, readPayload: () => response.json() };
    } catch (error) {
      if (auth && !desktop && crossOrigin && !signal?.aborted && error instanceof TypeError)
        throw new BrowserProvisioningNetworkError();
      throw error;
    }
  } catch (error) {
    if (error instanceof LocalMindroomApiError) throw error;
    throw new LocalMindroomApiError(LOCAL_MINDROOM_TRANSPORT_ERROR, 0);
  }
};

const requestOk = async (
  request: typeof fetch | undefined,
  url: string,
  data: RequestData,
  signal?: AbortSignal,
  strict = false
): Promise<TransportResponse> => {
  const response = await requestResponse(request, url, data, signal);
  const { status } = response;
  if (strict ? status !== 200 : status < 200 || status >= 300) {
    const payload = await Promise.resolve()
      .then(response.readPayload)
      .catch(() => undefined);
    throw new LocalMindroomApiError(toPayloadErrorMessage(payload, status), status);
  }
  return response;
};

const requestJson = async <T>(
  request: typeof fetch | undefined,
  url: string,
  data: RequestData,
  signal?: AbortSignal,
  strict = signal !== undefined
): Promise<T> => {
  const response = await requestOk(request, url, data, signal, strict);
  try {
    return (await response.readPayload()) as T;
  } catch {
    throw new LocalMindroomApiError(
      'Provisioning API returned invalid JSON. Verify provisioning URL/proxy configuration.',
      response.status
    );
  }
};

export type MatrixOpenIdSession = {
  baseUrl: string;
  userId: string;
  accessToken: string;
};

// Exchanges an account's access token at its own homeserver for a short-lived
// OpenID token that proves who the user is without granting account access.
// Provisioning requests carry only this token, never the access token.
export const requestMatrixOpenIdToken = async (
  { baseUrl, userId, accessToken }: MatrixOpenIdSession,
  request?: typeof fetch
): Promise<string> => {
  const url = `${baseUrl.replace(/\/+$/, '')}/_matrix/client/v3/user/${encodeURIComponent(
    userId
  )}/openid/request_token`;
  const { access_token: openIdToken } = await requestJson<{ access_token?: unknown }>(
    request,
    url,
    { method: 'POST', accessToken, body: '{}' }
  );
  if (typeof openIdToken !== 'string' || !openIdToken) {
    throw new LocalMindroomApiError('Homeserver returned no OpenID token', 502);
  }
  return openIdToken;
};

const pairDeviceRequest = (
  action: 'inspect' | 'approve',
  pairCode: string,
  openIdToken: string,
  provisioningBaseUrl: string | undefined,
  request: typeof fetch | undefined
): Promise<LocalMindroomPairDevice> =>
  requestJson<LocalMindroomPairDevice>(
    request,
    `${getApiBaseUrl(provisioningBaseUrl)}/pair/device/${action}`,
    { method: 'POST', openIdToken, body: JSON.stringify({ pair_code: pairCode }) }
  );

export const inspectLocalMindroomPairCode = (
  pairCode: string,
  openIdToken: string,
  provisioningBaseUrl?: string,
  request?: typeof fetch
): Promise<LocalMindroomPairDevice> =>
  pairDeviceRequest('inspect', pairCode, openIdToken, provisioningBaseUrl, request);

export const approveLocalMindroomPairCode = (
  pairCode: string,
  openIdToken: string,
  provisioningBaseUrl?: string,
  request?: typeof fetch
): Promise<LocalMindroomPairDevice> =>
  pairDeviceRequest('approve', pairCode, openIdToken, provisioningBaseUrl, request);

export const getLocalMindroomConnections = async (
  openIdToken: string,
  provisioningBaseUrl?: string,
  request?: typeof fetch,
  signal?: AbortSignal
): Promise<LocalMindroomConnectionsResponse> =>
  requestJson<LocalMindroomConnectionsResponse>(
    request,
    `${getApiBaseUrl(provisioningBaseUrl)}/connections`,
    { method: 'GET', openIdToken },
    signal
  );

export const getHostedDesktopOwnedAgents = async (
  openIdToken: string,
  baseUrl: string,
  request?: typeof fetch,
  signal?: AbortSignal
): Promise<ReadonlyMap<string, string>> => {
  const payload = await requestJson<unknown>(
    request,
    `${baseUrl.trim().replace(/\/+$/, '')}/v1/desktop/owned-agents`,
    { method: 'GET', openIdToken },
    signal,
    true
  );
  const agents = isRecord(payload) ? payload.owned_agents : undefined;
  const invalidPayload = () =>
    new LocalMindroomApiError('Provisioning API returned invalid hosted agent ownership.', 200);
  if (!Array.isArray(agents)) throw invalidPayload();
  const ownedAgents = new Map<string, string>();
  for (const agent of agents as unknown[]) {
    if (!isRecord(agent)) throw invalidPayload();
    const { user_id: userId, agent_name: agentName } = agent;
    if (
      typeof userId !== 'string' ||
      !isStrictMatrixUserId(userId) ||
      !isMindroomAgentName(agentName)
    )
      throw invalidPayload();
    const previous = ownedAgents.get(userId);
    if (previous !== undefined && previous !== agentName) throw invalidPayload();
    ownedAgents.set(userId, agentName);
  }
  return ownedAgents;
};

export const checkLocalMindroomAgents = (
  usernames: string[],
  openIdToken: string,
  provisioningBaseUrl?: string,
  request?: typeof fetch,
  signal?: AbortSignal
): Promise<{ owned_usernames: string[] }> =>
  requestJson(
    request,
    `${getApiBaseUrl(provisioningBaseUrl)}/check-agents`,
    { method: 'POST', openIdToken, body: JSON.stringify({ usernames }) },
    signal,
    true
  );

export const revokeLocalMindroomConnection = async (
  connectionId: string,
  openIdToken: string,
  provisioningBaseUrl?: string,
  request?: typeof fetch
): Promise<void> => {
  await requestOk(
    request,
    `${getApiBaseUrl(provisioningBaseUrl)}/connections/${encodeURIComponent(connectionId)}`,
    { method: 'DELETE', openIdToken }
  );
};

export const getLocalMindroomErrorMessage = (
  error: unknown,
  fallback = 'Request failed. Please try again.'
): string => {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
};
