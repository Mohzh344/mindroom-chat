import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { sameHomeserver, type PinnedDevice } from './desktopPairingProtocol';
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
export type HelperPairingTarget = {
  controller: PinnedDevice;
  agentName: string;
  homeserver: string;
  userId: string;
  code: string;
  cloudflareAccess: boolean;
};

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

/**
 * The live Mac Computer Access state: loaded once, again on every status event of the shell, and
 * every second while Accessibility is not granted (with `pollAccessibility`), so the row turns
 * green the moment the user allows it in System Settings.
 */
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
  const access = bridge?.desktopAccess;
  const active = enabled && access !== undefined;
  const [deviceSnapshot, setDeviceSnapshot] = useState<DesktopAccessSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(active);
  const revision = useRef(0);

  // IPC replies are device snapshots too. All account views go through the same projection,
  // whether the snapshot arrived via status polling, a permission request, or a slot mutation.
  const applySnapshot = useCallback((next: DesktopAccessSnapshot): void => {
    revision.current += 1;
    setDeviceSnapshot(next);
    setError(null);
    setLoading(false);
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    if (!active || !access) return;
    const request = ++revision.current;
    try {
      const next = unwrapDesktopResult(await access.status());
      if (request === revision.current) applySnapshot(next);
    } catch (cause) {
      if (request === revision.current) {
        setError(errorMessage(cause));
        setLoading(false);
      }
    }
  }, [access, active, applySnapshot]);

  useEffect(() => {
    if (!active) return undefined;
    void refresh();
    const unsubscribe = bridge?.onShellEvent((event) => {
      if (event.type === 'desktop-access-status') void refresh();
    });
    return () => {
      revision.current += 1;
      unsubscribe?.();
    };
  }, [active, bridge, refresh]);

  const polling =
    active &&
    pollAccessibility &&
    deviceSnapshot !== null &&
    deviceSnapshot.permissions.accessibility !== 'granted';
  useEffect(() => {
    if (!polling) return undefined;
    const timer = setInterval(() => void refresh(), ACCESSIBILITY_POLL_MS);
    return () => clearInterval(timer);
  }, [polling, refresh]);

  const refreshOnFocus =
    active &&
    pollAccessibility &&
    deviceSnapshot !== null &&
    (deviceSnapshot.permissions.accessibility !== 'granted' ||
      deviceSnapshot.permissions.screen_recording !== 'granted');
  useEffect(() => {
    if (!refreshOnFocus) return undefined;
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshOnFocus, refresh]);

  const snapshot = useMemo(
    () =>
      active && deviceSnapshot && accountKey
        ? scopeDesktopAccessSnapshot(deviceSnapshot, accountKey)
        : null,
    [accountKey, active, deviceSnapshot]
  );
  return {
    snapshot,
    deviceSnapshot: active ? deviceSnapshot : null,
    loading,
    error,
    applySnapshot,
    refresh,
  };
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
  const snapshot = unwrapDesktopResult(await access.status());
  const session = selectAccountSnapshot(snapshot, accountKey)?.status.pairing;
  const { userId, cloudflareAccess } = target;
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
  const access = requireDesktopAccess();
  const { controller, userId } = target;
  requireOwnAccount(mx, target.homeserver, userId);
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
        allowedAgentNames: [target.agentName],
        code: target.code,
        cloudflareAccess: target.cloudflareAccess,
      },
      accountKey
    )
  );
};

/** Applies the mode the user consented to, the last step of a pairing. */
export const finishHelperSetup = async (
  controllerKey: string,
  { agentName, mode, limits }: Pick<PairAgentParams, 'agentName' | 'mode' | 'limits'>,
  accountKey: string
): Promise<DesktopAccessSnapshot> =>
  unwrapDesktopResult(
    await requireDesktopAccess().finishSetup(
      { controllerKey, agentName, mode, ...limits },
      accountKey
    )
  );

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
  requireOwnAccount(mx, offer.homeserver, offer.user_id);
  const resolvedAgentName = offer.agent_name;
  const target: HelperPairingTarget = {
    controller,
    agentName: resolvedAgentName,
    homeserver: offer.homeserver,
    userId: offer.user_id,
    code: offer.code,
    cloudflareAccess: offer.cloudflare_access,
  };
  const paired = await pairHelperWithController(mx, target, runUia, accountKey, onStep);
  try {
    onStep?.('confirming');
    const claimed = {
      token: offer.code,
      verification: paired.verification,
      deviceId: paired.deviceId,
      deviceEd25519: paired.deviceEd25519,
    };
    const confirmed = await confirmAgentPairing(mx, controller, claimed, signal);
    if (!confirmed.ok) throw new Error(confirmed.error);
    signal?.throwIfAborted();
  } catch (error) {
    await requireDesktopAccess()
      .abortSetup(paired.controllerKey, accountKey)
      .catch(() => undefined);
    throw error;
  }
  onStep?.('finishing');
  return finishHelperSetup(
    paired.controllerKey,
    {
      agentName: resolvedAgentName,
      mode,
      limits,
    },
    accountKey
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
): Promise<DesktopAccessSnapshot> => {
  const snapshot = unwrapDesktopResult(
    await requireDesktopAccess().removeController(controllerKey, requireDesktopAccountKey(mx))
  );
  await disconnectAgentPairing(mx, agentUserId, agentName, undefined, DISCONNECT_TIMEOUT_MS).catch(
    () => undefined
  );
  return snapshot;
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
