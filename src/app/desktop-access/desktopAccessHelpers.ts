import { useCallback } from 'react';
import type { RoomMember } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import type { DesktopAccessControllerConfig } from '../lib/desktopBridge';
import type { ScopedDesktopAccess } from '../lib/desktopAccessStatus';
import { isStrictMatrixUserId } from '../lib/matrixIds';
import { getMxIdLocalPart, getMxIdServer } from '../matrix/matrix';
import {
  AGENT_USERNAME_PREFIX,
  isMindroomAgentName,
  isMindroomAgentUserIdForViewer,
  isMindroomOwnerUserId,
} from '../matrix/protocol/agentIdentity';

export type RoomMindroomAgent = {
  userId: string;
  agentName: string;
  displayName: string;
};

/**
 * Translates `featureUi.desktopAccess.*` keys with English fallbacks while keeping i18next
 * overload resolution fast and cleanly typed before all 17 locale addition catalogs land.
 */
export const useDesktopT = () => {
  const { t } = useTranslation();
  return useCallback(
    (
      key: `featureUi.desktopAccess.${string}`,
      defaultValue: string,
      values?: Record<string, string | number>
    ): string => {
      const rawKey: string = key;
      return t(rawKey, { ...values, defaultValue });
    },
    [t]
  );
};

export type DesktopT = ReturnType<typeof useDesktopT>;

/** Derives the MindRoom agent name from a Matrix user ID (stripping the `mindroom_` prefix). */
export const extractAgentName = (userId: string): string => {
  const localpart = getMxIdLocalPart(userId) ?? userId;
  return localpart.toLowerCase().startsWith(AGENT_USERNAME_PREFIX) &&
    localpart.length > AGENT_USERNAME_PREFIX.length
    ? localpart.slice(AGENT_USERNAME_PREFIX.length)
    : localpart;
};

export const isLocalDesktopAgentCandidate = (agentUserId: string, viewerUserId?: string): boolean =>
  isMindroomAgentUserIdForViewer(agentUserId, viewerUserId) && !isMindroomOwnerUserId(agentUserId);

export const isLocalOnlyDesktopAccount = (userId?: string): boolean =>
  getMxIdServer(userId)?.toLowerCase() === 'mindroom.chat';

/** A custom localpart is only a candidate; it still needs an exact hosted ownership match. */
export const canCheckDesktopAgent = (userId: string, viewerUserId?: string): boolean =>
  userId !== viewerUserId &&
  (isLocalOnlyDesktopAccount(viewerUserId)
    ? isLocalDesktopAgentCandidate(userId, viewerUserId)
    : isStrictMatrixUserId(userId) &&
      getMxIdServer(userId) === getMxIdServer(viewerUserId) &&
      !isMindroomOwnerUserId(userId));

export const AGENT_NAMESPACE_RE = /^[a-z0-9]{4,32}$/;

export type AgentNameBinding = {
  expectedAgentName?: string;
  expectedNamespace?: string;
  allowAnyNamespaceSuffix?: boolean;
};

// Only for the protocol shape check, before an offer or invite can be resolved to ownership.
export const UNVERIFIED_AGENT_NAME: AgentNameBinding = { allowAnyNamespaceSuffix: true };

export const isValidAgentNameForUserId = (
  agentName: string,
  agentUserId: string,
  { expectedAgentName, expectedNamespace, allowAnyNamespaceSuffix = false }: AgentNameBinding = {}
): boolean => {
  if (!isMindroomAgentName(agentName)) return false;
  if (expectedAgentName !== undefined) return agentName === expectedAgentName;
  const localpart = getMxIdLocalPart(agentUserId)?.toLowerCase();
  if (!localpart?.startsWith(AGENT_USERNAME_PREFIX)) return false;
  const rest = localpart.slice(AGENT_USERNAME_PREFIX.length);
  if (!rest || rest === 'router') return false;
  const name = agentName.toLowerCase();
  if (rest === name) return true;
  if (expectedNamespace) return rest === `${name}_${expectedNamespace.toLowerCase()}`;
  return (
    allowAnyNamespaceSuffix &&
    rest.startsWith(`${name}_`) &&
    AGENT_NAMESPACE_RE.test(rest.slice(name.length + 1))
  );
};

const NAMESPACED_ROUTER_RE = /^mindroom_router_([a-z0-9]{4,32})$/i;

export type RoomAgentMember = Pick<RoomMember, 'userId' | 'name' | 'membership'> &
  Partial<Pick<RoomMember, 'rawDisplayName'>>;

export const roomDesktopAgentCandidates = (
  members: readonly RoomAgentMember[],
  viewerUserId?: string
): RoomAgentMember[] =>
  members.filter(
    ({ membership, userId }) => membership === 'join' && canCheckDesktopAgent(userId, viewerUserId)
  );

/**
 * Resolves a clean human-facing display name for a room member, preferring rawDisplayName over
 * disambiguated name and falling back when unset or equal to the Matrix user ID.
 */
export const resolveMemberDisplayName = (
  member: Pick<RoomMember, 'userId' | 'name'> & Partial<Pick<RoomMember, 'rawDisplayName'>>,
  fallback: string
): string => {
  const raw = member.rawDisplayName?.trim();
  if (raw && raw !== member.userId) return raw;
  const name = member.name?.trim();
  if (name && name !== member.userId) return name;
  return fallback;
};

/**
 * Resolves joined local, verified hosted, and previously paired agents on the viewer's server.
 * A local namespaced router is hidden when a sibling agent shares its suffix.
 */
export const resolveRoomAgents = (
  members: readonly RoomAgentMember[],
  viewerUserId?: string,
  {
    owned,
    snapshot,
  }: {
    owned?: ReadonlyMap<string, { agentName?: string }>;
    snapshot?: ScopedDesktopAccess | null;
  } = {}
): RoomMindroomAgent[] => {
  const seen = new Set<string>();
  const candidates: Array<RoomMindroomAgent & { localpart: string; verifiedHosted: boolean }> = [];
  for (const member of roomDesktopAgentCandidates(members, viewerUserId)) {
    const { userId } = member;
    if (seen.has(userId)) continue;
    const hostedName = owned?.get(userId)?.agentName;
    const local = isLocalDesktopAgentCandidate(userId, viewerUserId);
    const paired = !local && findPairedController(snapshot ?? null, userId, viewerUserId);
    if (!local && !hostedName && !paired) continue;
    seen.add(userId);
    const localpart = local ? (getMxIdLocalPart(userId) ?? '').toLowerCase() : '';
    const agentName =
      hostedName ??
      (paired ? paired.allowed_agent_names[0] : undefined) ??
      extractAgentName(userId);
    candidates.push({
      userId,
      agentName,
      displayName: resolveMemberDisplayName(member, agentName),
      localpart,
      verifiedHosted: hostedName !== undefined,
    });
  }

  const agents: RoomMindroomAgent[] = [];
  for (const candidate of candidates) {
    const ns = NAMESPACED_ROUTER_RE.exec(candidate.localpart)?.[1];
    if (ns && !candidate.verifiedHosted) {
      const suffix = `_${ns.toLowerCase()}`;
      const hasSiblingAgent = candidates.some(
        (other) =>
          other.userId !== candidate.userId &&
          other.localpart.endsWith(suffix) &&
          other.localpart.length > AGENT_USERNAME_PREFIX.length + suffix.length
      );
      if (hasSiblingAgent) continue;
    }
    agents.push({
      userId: candidate.userId,
      agentName: candidate.agentName,
      displayName: candidate.displayName,
    });
  }

  return agents.sort((a, b) => a.agentName.localeCompare(b.agentName));
};

/**
 * Finds the paired controller entry for an agent by exact Matrix user ID and, when provided,
 * matching allowed requester ID. Prefer active consent, then a modern pairing.
 */
export const findPairedController = (
  snapshot: ScopedDesktopAccess | null,
  agentUserId: string,
  requesterId?: string,
  controllerKey?: string
): DesktopAccessControllerConfig | undefined => {
  const controllers = snapshot?.status?.config.controllers ?? [];
  const matches = controllers.filter(
    (ctrl) =>
      ctrl.user_id === agentUserId &&
      (controllerKey === undefined || ctrl.controller_key === controllerKey) &&
      (requesterId === undefined || ctrl.allowed_requester_ids.includes(requesterId))
  );
  return (
    matches.find((ctrl) => isControllerFullAccess(snapshot, ctrl.controller_key)) ??
    matches.find((ctrl) => !controllerNeedsReconnectForFullAccess(ctrl)) ??
    matches[0]
  );
};

/** Whether a controller holds Full Access consent on this Mac. */
export const isControllerFullAccess = (
  snapshot: ScopedDesktopAccess | null,
  controllerKey: string
): boolean => snapshot?.consent[controllerKey]?.mode === 'full';

export const controllerNeedsReconnectForFullAccess = (
  controller: Pick<DesktopAccessControllerConfig, 'pairing_id'>
): boolean => !controller.pairing_id?.trim();

const INVISIBLE_OR_CONTROL_RE =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Cn}\p{Zs}\p{Default_Ignorable_Code_Point}\u2800\u{1d159}]/u;

type ShellDisplayOptions = { preserveNewlines?: boolean; asciiOnly?: boolean };

export type ShellDisplayToken =
  | { kind: 'text'; text: string }
  | { kind: 'tab'; text: '\\t'; codePoint: 'U+0009' }
  | { kind: 'nonAscii'; text: string; codePoint: string }
  | { kind: 'escaped'; text: string; codePoint: string };

export type ShellDisplayTokenized = {
  tokens: ShellDisplayToken[];
  hasWarningEscape: boolean;
};

const formatCodePoint = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

const formatEscape = (cp: number): string => {
  if (cp === 0x09) return '\\t';
  if (cp === 0x0a) return '\\n';
  if (cp === 0x0d) return '\\r';
  const hex = cp.toString(16);
  if (cp <= 0xff) return `\\x${hex.padStart(2, '0')}`;
  if (cp <= 0xffff) return `\\u${hex.padStart(4, '0')}`;
  return `\\u{${hex}}`;
};

export const tokenizeShellDisplay = (
  value: string,
  { preserveNewlines = false, asciiOnly = false }: ShellDisplayOptions = {}
): ShellDisplayTokenized => {
  const tokens: ShellDisplayToken[] = [];
  let hasWarningEscape = false;
  const appendText = (text: string) => {
    const last = tokens.at(-1);
    if (last?.kind === 'text') last.text += text;
    else tokens.push({ kind: 'text', text });
  };
  const escape = (cp: number) => {
    tokens.push({ kind: 'escaped', text: formatEscape(cp), codePoint: formatCodePoint(cp) });
    hasWarningEscape = true;
  };

  let whitespace = '';
  const flushWhitespace = (trailing: boolean) => {
    for (const ch of whitespace) {
      if (trailing) escape(ch === ' ' ? 0x20 : 0x09);
      else if (ch === ' ') appendText(ch);
      else if (preserveNewlines) tokens.push({ kind: 'tab', text: '\\t', codePoint: 'U+0009' });
      else escape(0x09);
    }
    whitespace = '';
  };

  for (const ch of value) {
    if (ch === ' ' || ch === '\t') {
      whitespace += ch;
      continue;
    }
    flushWhitespace(ch === '\n');
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === '\n' && preserveNewlines) appendText(ch);
    else if ((asciiOnly && cp > 0x7f) || INVISIBLE_OR_CONTROL_RE.test(ch)) escape(cp);
    else if (cp > 0x7f) tokens.push({ kind: 'nonAscii', text: ch, codePoint: formatCodePoint(cp) });
    else appendText(ch);
  }
  flushWhitespace(true);
  return { tokens, hasWarningEscape };
};

// eslint-disable-next-line no-control-regex -- the ASCII range includes control characters.
export const hasNonAsciiChars = (value: string): boolean => /[^\x00-\x7f]/u.test(value);

export const getNonAsciiCommandLines = (
  command: string
): Array<{ lineNumber: number; text: string }> =>
  command
    .split('\n')
    .flatMap((text, index) => (hasNonAsciiChars(text) ? [{ lineNumber: index + 1, text }] : []));

export const countShellCommandSize = (command: string) => ({
  characters: Array.from(command).length,
  lines: command.split('\n').length,
});
