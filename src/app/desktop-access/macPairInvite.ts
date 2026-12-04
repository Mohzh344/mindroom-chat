import { useEffect } from 'react';
import { useSetAtom, type createStore } from 'jotai';
import { ClientEvent, type MatrixClient } from 'matrix-js-sdk';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
import type { UiaRunner } from '../account/watch/connectWatch';
import type { DesktopAccessMode, DesktopAccessSnapshot } from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import { desktopBridge, isDesktopAccessAvailable } from '../lib/nativeShell';
import { getImperativeJotaiStore } from '../lib/state/jotaiStore';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { isMindroomAgentName } from '../matrix/protocol/agentIdentity';
import { ownedAgentNameBinding, requireOwnedAgent } from './agentOwnership';
import {
  canCheckDesktopAgent,
  isLocalOnlyDesktopAccount,
  isValidAgentNameForUserId,
  UNVERIFIED_AGENT_NAME,
} from './desktopAccessHelpers';
import { registerThisMacDevice } from './browserPairRelay';
import {
  beginHelperSetup,
  finishHelperSetup,
  pairHelperWithController,
  requireDesktopAccess,
  requireDesktopAccountKey,
  requireOwnAccount,
  type DesktopAccessLimits,
} from './desktopAccessController';
import {
  exchangeOverOlm,
  sendEncryptedToSingleDevice,
  signedDeviceOfKey,
} from './desktopOlmTransport';
import {
  DESKTOP_PAIR_INVITE_CONFIRMED_EVENT,
  DESKTOP_PAIR_INVITE_EVENT,
  DESKTOP_PAIR_INVITE_RESULT_EVENT,
  derivePairInviteSas,
  parseDesktopPairInvite,
  parseDesktopPairInviteConfirmed,
  sameHomeserver,
  type DesktopPairInvite,
} from './desktopPairingProtocol';

const isInviteAgentValid = (invite: DesktopPairInvite, viewerUserId: string): boolean =>
  invite.controller.user_id === invite.agent_user_id &&
  canCheckDesktopAgent(invite.agent_user_id, viewerUserId) &&
  isMindroomAgentName(invite.agent_name) &&
  (!isLocalOnlyDesktopAccount(viewerUserId) ||
    isValidAgentNameForUserId(invite.agent_name, invite.agent_user_id, UNVERIFIED_AGENT_NAME));

const verifyInviteOwnership = async (mx: MatrixClient, invite: DesktopPairInvite) => {
  const ownership = await requireOwnedAgent(mx, invite.agent_user_id, { forceRefresh: true });
  if (
    !isValidAgentNameForUserId(
      invite.agent_name,
      invite.agent_user_id,
      ownedAgentNameBinding(ownership)
    )
  )
    throw new Error(
      ownership.source === 'hosted'
        ? 'The pairing invite name does not match the verified agent name.'
        : 'The pairing invite name does not match the agent’s Matrix ID.'
    );
  return ownership;
};

type Store = ReturnType<typeof createStore>;

/** How long the Mac waits for the browser to report the agent's answer. */
const CONFIRM_TIMEOUT_MS = 60_000;

import { incomingPairInviteAtom, type IncomingPairInvite } from './incomingPairInviteAtom';

export { incomingPairInviteAtom, type IncomingPairInvite };

/** Answers the browser that sent the invite, and no other device. */
const answerInvite = async (
  mx: MatrixClient,
  { invite, senderDeviceId, senderEd25519 }: IncomingPairInvite,
  result: Record<string, unknown>,
  signal?: AbortSignal
): Promise<void> =>
  sendEncryptedToSingleDevice(
    mx,
    DESKTOP_PAIR_INVITE_RESULT_EVENT,
    { userId: invite.user_id, deviceId: senderDeviceId, ed25519: senderEd25519 },
    { v: 1, nonce: invite.nonce, ...result },
    signal
  );

const answerFailure = (mx: MatrixClient, incoming: IncomingPairInvite, error: unknown) =>
  answerInvite(mx, incoming, { ok: false, error: errorMessage(error).slice(0, 1024) }).catch(
    () => undefined
  );

const forgetInvite = (store: Store, { invite }: IncomingPairInvite): void => {
  const current = store.get(incomingPairInviteAtom)?.invite;
  if (
    current?.nonce === invite.nonce &&
    current.user_id === invite.user_id &&
    sameHomeserver(current.homeserver, invite.homeserver)
  )
    store.set(incomingPairInviteAtom, null);
};

/**
 * On the Mac, after the consent click: opens the setup authorization, signs the helper in, has it
 * claim the invite's code, tells the browser which helper device claimed it, and applies the
 * consented mode once the browser reports that the agent confirmed the pairing.
 */
export const approveIncomingPairInvite = async (
  mx: MatrixClient,
  incoming: IncomingPairInvite,
  runUia: UiaRunner,
  mode: DesktopAccessMode,
  limits?: DesktopAccessLimits,
  { confirmTimeoutMs = CONFIRM_TIMEOUT_MS }: { confirmTimeoutMs?: number } = {},
  store: Store = getImperativeJotaiStore()
): Promise<DesktopAccessSnapshot> => {
  const { invite, senderDeviceId, senderEd25519 } = incoming;
  const target = {
    controller: invite.controller,
    agentName: invite.agent_name,
    homeserver: invite.homeserver,
    userId: invite.user_id,
    code: invite.code,
    cloudflareAccess: invite.cloudflare_access,
  };
  try {
    const accountKey = requireDesktopAccountKey(mx);
    const paired = await (async () => {
      requireOwnAccount(mx, invite.homeserver, invite.user_id);
      const userId = mx.getUserId();
      if (!userId || !isInviteAgentValid(invite, userId))
        throw new Error('The pairing invite does not identify a valid agent.');
      await verifyInviteOwnership(mx, invite);
      await beginHelperSetup(accountKey);
      return pairHelperWithController(mx, target, runUia, accountKey);
    })().catch(async (error: unknown) => {
      await answerFailure(mx, incoming, error);
      throw error;
    });
    try {
      const claimed = {
        ok: true,
        device_id: paired.deviceId,
        device_ed25519: paired.deviceEd25519,
        verification: paired.verification,
      };
      const { reply: confirmed } = await exchangeOverOlm(
        mx,
        {
          replyType: DESKTOP_PAIR_INVITE_CONFIRMED_EVENT,
          parse: parseDesktopPairInviteConfirmed,
          nonce: invite.nonce,
          from: { userId: invite.user_id, deviceId: senderDeviceId, ed25519: senderEd25519 },
          timeoutMs: confirmTimeoutMs,
        },
        (ended) => answerInvite(mx, incoming, claimed, ended)
      );
      if (!confirmed.ok) throw new Error(confirmed.error);
    } catch (error) {
      await requireDesktopAccess()
        .abortSetup(paired.controllerKey, accountKey)
        .catch(() => undefined);
      throw error;
    }
    const { agent_name: agentName } = invite;
    return await finishHelperSetup(paired.controllerKey, { agentName, mode, limits }, accountKey);
  } finally {
    // The code is spent once the helper tried to claim it; a retry starts from the browser.
    forgetInvite(store, incoming);
  }
};

/** On the Mac: refuses the invite and tells the browser so. */
export const declineIncomingPairInvite = async (
  mx: MatrixClient,
  incoming: IncomingPairInvite,
  store: Store = getImperativeJotaiStore()
): Promise<void> => {
  requireOwnAccount(mx, incoming.invite.homeserver, incoming.invite.user_id);
  forgetInvite(store, incoming);
  await answerInvite(mx, incoming, { ok: false, error: 'Declined on Mac.' });
};

/**
 * In the Mac app: lists this device among the account's Macs and takes the pairing invites of the
 * account's browsers. An invite reaches the consent sheet only if it came Olm-encrypted from
 * another cross-signed device of this account and its six digits bind it to that device.
 */
export function DesktopMacRelayFeature(): null {
  const mx = useMatrixClient();
  const setInvite = useSetAtom(incomingPairInviteAtom);
  useEffect(() => {
    const userId = mx.getUserId();
    if (!isDesktopAccessAvailable() || !userId) return undefined;
    let mounted = true;
    const receive = async (invite: DesktopPairInvite, curveKey: string): Promise<void> => {
      const sender = await signedDeviceOfKey(mx, userId, curveKey);
      if (!sender || sender.device_id === mx.getDeviceId()) return;
      const sasCode = await derivePairInviteSas(invite.nonce, invite.code, sender.device_id);
      if (!mounted || sasCode !== invite.sas_code) return;
      const { device_id: senderDeviceId, ed25519: senderEd25519 } = sender;
      const incoming = { invite, senderDeviceId, senderEd25519, receivedAt: Date.now() };
      try {
        const { installName } = await verifyInviteOwnership(mx, invite);
        if (!mounted) return;
        setInvite({ ...incoming, installName });
      } catch (error) {
        if (mounted) await answerFailure(mx, incoming, error);
        return;
      }
      // The consent sheet is of no use in a hidden window.
      await desktopBridge()?.showMainWindow();
    };
    const onMessage = ({ message, encryptionInfo }: ReceivedToDeviceMessage): void => {
      if (message.type !== DESKTOP_PAIR_INVITE_EVENT || !encryptionInfo) return;
      if (encryptionInfo.sender !== userId || message.sender !== userId) return;
      const invite = parseDesktopPairInvite(message.content);
      if (!invite || !isInviteAgentValid(invite, userId)) return;
      // No consent sheet for an invite that would sign the helper in elsewhere or as someone else.
      if (invite.user_id !== userId || !sameHomeserver(invite.homeserver, mx.getHomeserverUrl()))
        return;
      void receive(invite, encryptionInfo.senderCurve25519KeyBase64).catch(() => undefined);
    };
    mx.on(ClientEvent.ReceivedToDeviceMessage, onMessage);
    void registerThisMacDevice(mx).catch(() => undefined);
    return () => {
      mounted = false;
      mx.removeListener(ClientEvent.ReceivedToDeviceMessage, onMessage);
    };
  }, [mx, setInvite]);
  return null;
}
