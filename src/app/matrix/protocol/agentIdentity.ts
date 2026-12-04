import { KnownMembership, type RoomMember } from 'matrix-js-sdk';
import { getMxIdLocalPart, getMxIdServer } from '../matrix';
import { AI_RUN_METADATA_KEY } from './aiRun';
import { isRecord } from '../../lib/isRecord';

/**
 * Matrix username localpart prefix the MindRoom platform assigns to
 * agent-like entities (see mindroom `matrix_identifiers.agent_username_localpart`).
 */
export const AGENT_USERNAME_PREFIX = 'mindroom_';

export const isMindroomAgentName = (name: unknown): name is string =>
  typeof name === 'string' && name.length <= 128 && /^[a-zA-Z0-9_]+$/.test(name);

const STREAM_STATUS_KEY = 'io.mindroom.stream_status';
const TOOL_TRACE_KEY = 'io.mindroom.tool_trace';

const AGENT_CONTENT_KEYS = [AI_RUN_METADATA_KEY, STREAM_STATUS_KEY, TOOL_TRACE_KEY];

export const isMindroomAgentUserId = (userId: unknown): boolean => {
  if (typeof userId !== 'string') return false;
  const localpart = getMxIdLocalPart(userId) ?? userId;
  return localpart.toLowerCase().startsWith(AGENT_USERNAME_PREFIX);
};

/** Only the bare owner ID is unambiguous; `router_<suffix>` can be an agent's name. */
export const isMindroomOwnerUserId = (userId: unknown): boolean =>
  typeof userId === 'string' &&
  getMxIdLocalPart(userId)?.toLowerCase() === `${AGENT_USERNAME_PREFIX}router`;

export const hasActiveMindroomAgent = (
  members: readonly Pick<RoomMember, 'membership' | 'userId'>[]
): boolean =>
  members.some(
    ({ membership, userId }) =>
      (membership === KnownMembership.Join || membership === KnownMembership.Invite) &&
      isMindroomAgentUserId(userId)
  );

/**
 * Whether a user id is a MindRoom agent AND belongs to the same homeserver as
 * the viewing user. The verified-agent affordance uses this to prevent
 * trust-spoofing by anyone who registers a `mindroom_`-prefixed account on a
 * foreign homeserver and bootstraps their own cross-signing: without a
 * same-server check, that account would earn the green shield in shared rooms
 * because `signedByOwner` is self-attestation. Residual risk: anyone who can
 * register a `mindroom_`-prefixed localpart on the viewer's OWN homeserver
 * still qualifies — operators must reserve the namespace (mindroom.chat does
 * so via registration tokens).
 */
export const isMindroomAgentUserIdForViewer = (userId: unknown, viewerUserId: unknown): boolean => {
  if (typeof userId !== 'string' || typeof viewerUserId !== 'string') return false;
  if (!isMindroomAgentUserId(userId)) return false;
  const targetServer = getMxIdServer(userId);
  const viewerServer = getMxIdServer(viewerUserId);
  return !!targetServer && targetServer === viewerServer;
};

/**
 * Accounts that can answer, for local timeline hints, not for trusting message content.
 * `mindroom_router_<ns>` can be a real agent named `router_<ns>`: MindRoom reserves only `router`.
 */
export const isMindroomResponderForViewer = (
  userId: unknown,
  viewerId: unknown,
  trustedAccountIds: ReadonlySet<string>
): boolean =>
  typeof userId === 'string' &&
  !!userId &&
  !isMindroomOwnerUserId(userId) &&
  (trustedAccountIds.has(userId) || isMindroomAgentUserIdForViewer(userId, viewerId));

const hasAgentContentKey = (content: Record<string, unknown>): boolean =>
  AGENT_CONTENT_KEYS.some((key) => content[key] !== undefined);

export const hasMindroomAgentMessageMetadata = (content: unknown): boolean => {
  if (!isRecord(content)) return false;
  if (hasAgentContentKey(content)) return true;

  const newContent = content['m.new_content'];
  return isRecord(newContent) && hasAgentContentKey(newContent);
};

export type AgentIdentityEvent = {
  getSender?(): string | undefined;
  getContent(): Record<string, unknown>;
};

/**
 * Whether a timeline event was produced by a MindRoom agent, detected by the
 * platform's agent username convention with `io.mindroom.*` run/stream/tool
 * message metadata as a fallback for renamed or bridged agent senders.
 */
export const isMindroomAgentMessageEvent = (mEvent: AgentIdentityEvent): boolean =>
  isMindroomAgentUserId(mEvent.getSender?.()) ||
  hasMindroomAgentMessageMetadata(mEvent.getContent());
