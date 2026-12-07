import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { AuthenticationCancelled } from '../account/uia/useAuthenticatedAction';
import type { UiaRunner } from '../account/watch/connectWatch';
import {
  desktopAccountKey,
  normalizeHomeserverUrl,
  tryDesktopAccountKey,
} from '../lib/desktopAccountKey';
import { scopeDesktopAccessSnapshot, selectAccountSnapshot } from '../lib/desktopAccessStatus';
import type {
  DesktopAccessBridge,
  DesktopAccessFinishSetupRequest,
  DesktopAccessMode,
  DesktopAccessOpenExtensionDirResult,
  DesktopAccessPairResult,
  DesktopAccessSetBrowserConfigRequest,
  DesktopAccessSnapshot,
  DesktopAccessUpdateLimitsRequest,
  DesktopBridge,
  DesktopResult,
} from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import { desktopBridge } from '../lib/nativeShell';
import { ownedAgentNameBinding, requireOwnedAgent } from './agentOwnership';
import {
  confirmAgentPairing,
  disconnectAgentPairing,
  requestAgentSetupOffer,
} from './desktopOlmTransport';
import { sameHomeserver, type DesktopPairInvite } from './desktopPairingProtocol';
import { mintDesktopLoginToken } from './mintDesktopLoginToken';

const ACCESSIBILITY_POLL_MS = 1000;
/** How long a disconnect waits for an agent that may be offline. */
const DISCONNECT_TIMEOUT_MS = 8000;

export type DesktopPairingStep =
  'requesting_offer' | 'signing_in' | 'pairing' | 'confirming' | 'finishing';

/** What Choose limits sets for a restricted agent. */
export type DesktopAccessLimits = Omit<
  DesktopAccessFinishSetupRequest,
  'controllerKey' | 'agentName' | 'mode'
>;

export type PairAgentParams = {
  agentUserId: string;
  agentName: string;
  mode: DesktopAccessMode;
  limits?: DesktopAccessLimits;
};

/** Where the helper signs in and what it claims: an eligible setup offer, or a relayed invite. */
type HelperPairingTarget = Pick<
  DesktopPairInvite,
  'controller' | 'agent_name' | 'homeserver' | 'user_id' | 'code' | 'cloudflare_access'
>;

/** The Mac Computer Access bridge of the desktop app; throws in a browser. */
export const requireDesktopAccess = (): DesktopAccessBridge => {
  const bridge = desktopBridge()?.desktopAccess;
  if (!bridge) throw new Error('Mac Computer Access needs the MindRoom Chat app for Mac.');
  return bridge;
};

/** The value of a bridge call, or its failure as an error. */
export const unwrapDesktopResult = <T>(result: DesktopResult<T>): T => {
  if (result.ok) return result.value;
  throw new Error(result.message ?? result.code);
};

const createSnapshotStore = (bridge?: DesktopBridge) => {
  const access = bridge?.desktopAccess;
  const listeners = new Set<() => void>();
  let state = {
    deviceSnapshot: null as DesktopAccessSnapshot | null,
    error: null as string | null,
    loading: Boolean(access),
  };
  let subscribed = false;
  let reading: 'passive' | 'reconnect' | undefined;
  let reconnectQueued = false;
  const update = (next: typeof state) => {
    if (!access) return;
    state = next;
    listeners.forEach((listener) => listener());
  };
  const applySnapshot = (deviceSnapshot: DesktopAccessSnapshot) =>
    update({ deviceSnapshot, error: null, loading: false });
  const setError = (error: string | null) => update({ ...state, error, loading: false });
  const refresh = async (...args: Parameters<DesktopAccessBridge['status']>): Promise<void> => {
    if (!access) return;
    if (reading) {
      if (reading === 'passive' && args[0] === 'reconnect') reconnectQueued = true;
      return;
    }
    reading = args[0] ?? 'passive';
    const before = state;
    try {
      const next = unwrapDesktopResult(await access.status(...args));
      // A snapshot that arrived during the read takes precedence over its reply.
      if (state === before) applySnapshot(next);
    } catch (cause) {
      if (state === before) setError(errorMessage(cause));
    } finally {
      reading = undefined;
      if (reconnectQueued) {
        reconnectQueued = false;
        void refresh('reconnect');
      }
    }
  };
  const subscribe = (probePermissions: boolean) => (listener: () => void) => {
    listeners.add(listener);
    // Keep the per-window cache current even between mounts. A new preload gets its own store.
    if (access && !subscribed) {
      subscribed = true;
      bridge?.onShellEvent((event) => {
        if (event.type === 'desktop-access-status') applySnapshot(event.snapshot);
      });
    }
    const snapshot = state.deviceSnapshot;
    // macOS permissions can change in either direction while the view is closed.
    if (probePermissions) void refresh('reconnect');
    else if (!snapshot || (!snapshot.helperRunning && snapshot.helperError)) void refresh();
    return () => {
      listeners.delete(listener);
    };
  };
  return {
    subscribe: subscribe(false),
    subscribeWithPermissionProbe: subscribe(true),
    getSnapshot: () => state,
    refresh,
  };
};

const snapshotStores = new WeakMap<DesktopBridge, ReturnType<typeof createSnapshotStore>>();
const inactiveStore = createSnapshotStore();

const getSnapshotStore = (bridge?: DesktopBridge) => {
  if (!bridge) return inactiveStore;
  let store = snapshotStores.get(bridge);
  if (!store) {
    store = createSnapshotStore(bridge);
    snapshotStores.set(bridge, store);
  }
  return store;
};

/** Shared live state, with optional permission probes for the views that display them. */
export const useDesktopAccessSnapshot = ({
  accountKey,
  pollAccessibility = false,
  enabled = true,
}: {
  accountKey: string | null;
  pollAccessibility?: boolean;
  enabled?: boolean;
}) => {
  const bridge = desktopBridge();
  const { subscribe, subscribeWithPermissionProbe, getSnapshot, refresh } = getSnapshotStore(
    enabled && bridge?.desktopAccess ? bridge : undefined
  );
  const { deviceSnapshot, error, loading } = useSyncExternalStore(
    pollAccessibility ? subscribeWithPermissionProbe : subscribe,
    getSnapshot
  );

  const needsAccessibility =
    pollAccessibility &&
    deviceSnapshot !== null &&
    deviceSnapshot.permissions.accessibility !== 'granted';
  const needsScreenRecording =
    pollAccessibility &&
    deviceSnapshot !== null &&
    deviceSnapshot.permissions.screen_recording !== 'granted';
  useEffect(() => {
    if (!needsAccessibility && !needsScreenRecording) return undefined;
    const probe = () => void refresh();
    const timer = needsAccessibility ? setInterval(probe, ACCESSIBILITY_POLL_MS) : undefined;
    window.addEventListener('focus', probe);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', probe);
    };
  }, [needsAccessibility, needsScreenRecording, refresh]);

  const snapshot = useMemo(
    () =>
      deviceSnapshot && accountKey ? scopeDesktopAccessSnapshot(deviceSnapshot, accountKey) : null,
    [accountKey, deviceSnapshot]
  );
  return { snapshot, deviceSnapshot, loading, error };
};

/** The canonical slot key for the signed-in Matrix session, never for an offer or controller. */
export const activeDesktopAccountKey = (mx: MatrixClient): string | null =>
  tryDesktopAccountKey(mx.getHomeserverUrl(), mx.getUserId());

export const requireDesktopAccountKey = (mx: MatrixClient): string =>
  desktopAccountKey(mx.getHomeserverUrl(), mx.getUserId() ?? '');

/**
 * Refuses a setup offer or relayed invite that names another homeserver or account than this
 * session's. The offer and the helper sign-in must agree on where the pairing belongs.
 */
export const requireOwnAccount = (mx: MatrixClient, homeserver: string, userId: string): void => {
  if (!sameHomeserver(homeserver, mx.getHomeserverUrl()))
    throw new Error('This pairing offer names another homeserver than the one you signed in to.');
  if (!tryDesktopAccountKey(homeserver, userId) || userId !== mx.getUserId())
    throw new Error('This pairing offer is for another account.');
};

/**
 * Opens the setup authorization after the bounded ownership check and before contacting the
 * agent. The agent may take longer to answer than the click authorization lasts.
 */
export const beginHelperSetup = async (accountKey: string): Promise<void> =>
  unwrapDesktopResult(await requireDesktopAccess().beginSetup(accountKey));

/**
 * Signs the helper in as this account unless it already is: silently with a one-time login token
 * where the homeserver mints one, else through the helper's browser sign-in.
 */
const ensureHelperSession = async (
  mx: MatrixClient,
  access: DesktopAccessBridge,
  accountKey: string,
  target: HelperPairingTarget,
  runUia: UiaRunner,
  onSignIn: () => void
): Promise<void> => {
  const snapshot = unwrapDesktopResult(await access.status('reconnect'));
  const session = selectAccountSnapshot(snapshot, accountKey)?.status.pairing;
  const { user_id: userId, cloudflare_access: cloudflareAccess } = target;
  const homeserver = normalizeHomeserverUrl(mx.getHomeserverUrl());
  const signedIn =
    session?.session_state === 'ready' &&
    session.user_id === userId &&
    session.homeserver !== null &&
    sameHomeserver(session.homeserver, homeserver);
  if (signedIn) return;
  onSignIn();
  const minted = await mintDesktopLoginToken(mx, runUia, {
    homeserverUrl: homeserver,
    cloudflareAccess,
  });
  if (minted.kind === 'cancelled') throw new AuthenticationCancelled();
  if (minted.kind === 'failed') throw new Error(minted.reason);
  unwrapDesktopResult(
    await access.login(
      {
        homeserver,
        userId,
        method: 'sso',
        ...(minted.kind === 'token' ? { loginToken: minted.loginToken } : {}),
        cloudflareAccess,
        // The helper refuses to sign in over a saved session, even an unreadable one.
        replace: session !== undefined && session.session_state !== 'missing',
      },
      accountKey
    )
  );
};

/**
 * Signs the helper in if needed and has it claim the pairing code from the controller. The agent
 * may ask only on behalf of this account, so a pairing never serves another user.
 */
export const pairHelperWithController = async (
  mx: MatrixClient,
  target: HelperPairingTarget,
  runUia: UiaRunner,
  accountKey: string,
  onStep?: (step: 'signing_in' | 'pairing') => void
): Promise<DesktopAccessPairResult> => {
  const { controller, user_id: userId } = target;
  requireOwnAccount(mx, target.homeserver, userId);
  const access = requireDesktopAccess();
  if (accountKey !== requireDesktopAccountKey(mx))
    throw new Error('The active Matrix account changed during pairing.');
  await ensureHelperSession(mx, access, accountKey, target, runUia, () => onStep?.('signing_in'));
  onStep?.('pairing');
  return unwrapDesktopResult(
    await access.pair(
      {
        controller: {
          userId: controller.user_id,
          deviceId: controller.device_id,
          ed25519: controller.ed25519,
        },
        allowedRequesterIds: [userId],
        allowedAgentNames: [target.agent_name],
        code: target.code,
        cloudflareAccess: target.cloudflare_access,
      },
      accountKey
    )
  );
};

/** Roll back a failed confirmation before applying the user's consent. */
export const completeHelperPairing = async (
  controllerKey: string,
  { agentName, mode, limits }: Pick<PairAgentParams, 'agentName' | 'mode' | 'limits'>,
  accountKey: string,
  confirm: () => Promise<void>,
  onStep?: (step: DesktopPairingStep) => void
): Promise<DesktopAccessSnapshot> => {
  try {
    onStep?.('confirming');
    await confirm();
  } catch (error) {
    await requireDesktopAccess()
      .abortSetup(controllerKey, accountKey)
      .catch(() => undefined);
    throw error;
  }
  onStep?.('finishing');
  return unwrapDesktopResult(
    await requireDesktopAccess().finishSetup(
      { controllerKey, agentName, mode, ...limits },
      accountKey
    )
  );
};

/**
 * Gives one agent access to this Mac after the user's consent click: opens the setup authorization,
 * asks the agent for a setup offer over Olm, signs the helper in, has it claim the offer's code,
 * confirms the claimed helper device to the agent, and applies the consented mode. A second agent
 * pairs while the bridge runs.
 */
export const pairAgentOnThisMac = async (
  mx: MatrixClient,
  { agentUserId, agentName, mode, limits }: PairAgentParams,
  runUia: UiaRunner,
  onStep?: (step: DesktopPairingStep) => void,
  signal?: AbortSignal
): Promise<DesktopAccessSnapshot> => {
  const accountKey = requireDesktopAccountKey(mx);
  const ownership = await requireOwnedAgent(mx, agentUserId, { forceRefresh: true, signal });
  signal?.throwIfAborted();
  await beginHelperSetup(accountKey);
  onStep?.('requesting_offer');
  const { offer, controller } = await requestAgentSetupOffer(
    mx,
    agentUserId,
    agentName,
    ownedAgentNameBinding(ownership),
    signal
  );
  if (!offer.eligible) throw new Error(offer.error);
  const paired = await pairHelperWithController(
    mx,
    { ...offer, controller },
    runUia,
    accountKey,
    onStep
  );
  return completeHelperPairing(
    paired.controllerKey,
    { agentName: offer.agent_name, mode, limits },
    accountKey,
    async () => {
      const { verification, deviceId, deviceEd25519 } = paired;
      const confirmed = await confirmAgentPairing(
        mx,
        controller,
        { token: offer.code, verification, deviceId, deviceEd25519 },
        signal
      );
      if (!confirmed.ok) throw new Error(confirmed.error);
      signal?.throwIfAborted();
    },
    onStep
  );
};

/**
 * Takes an agent's access to this Mac away. The helper drops the controller first, which is what
 * ends the access; telling the agent to forget the helper is a courtesy an offline agent may miss.
 */
export const disconnectAgentFromThisMac = async (
  mx: MatrixClient,
  controllerKey: string,
  agentUserId: string,
  agentName: string
): Promise<void> => {
  unwrapDesktopResult(
    await requireDesktopAccess().removeController(controllerKey, requireDesktopAccountKey(mx))
  );
  await disconnectAgentPairing(mx, agentUserId, agentName, undefined, DISCONNECT_TIMEOUT_MS).catch(
    () => undefined
  );
};

/** Updates the consent and limits of a controller in the active account's slot. */
export const updateDesktopAccessLimits = (
  request: DesktopAccessUpdateLimitsRequest,
  accountKey: string
): Promise<DesktopResult<DesktopAccessSnapshot>> =>
  requireDesktopAccess().updateLimits(request, accountKey);

/** Updates desktop browser automation configuration on the local helper. */
export const setDesktopBrowserConfig = async (
  request: DesktopAccessSetBrowserConfigRequest,
  accountKey: string
): Promise<DesktopAccessSnapshot> =>
  unwrapDesktopResult(await requireDesktopAccess().setBrowserConfig(request, accountKey));

/** Connects the configured desktop browser integration on the local helper. */
export const connectDesktopBrowser = async (accountKey: string): Promise<DesktopAccessSnapshot> =>
  unwrapDesktopResult(await requireDesktopAccess().browserConnect(accountKey));

/** Disconnects the active desktop browser integration on the local helper. */
export const disconnectDesktopBrowser = async (
  accountKey: string
): Promise<DesktopAccessSnapshot> =>
  unwrapDesktopResult(await requireDesktopAccess().browserDisconnect(accountKey));

/** Refreshes the installed browser extension files and opens the extension folder. */
export const openBrowserExtensionDir = async (): Promise<DesktopAccessOpenExtensionDirResult> =>
  unwrapDesktopResult(await requireDesktopAccess().openBrowserExtensionDir());
