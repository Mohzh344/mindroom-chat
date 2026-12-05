import { isTag, isText, type ChildNode } from 'domhandler';
import {
  EventType,
  MsgType,
  RelationType,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { TEXT_MSGTYPES } from '../../event-store/timeline/timelineRowTypes';
import { matchesEnum } from '../../lib/matchesEnum';
import { getEditedEvent, getLatestMessageContent, trimReplyFromBody } from '../../matrix/room';
import { getAiRunInfo } from '../../matrix/protocol/aiRun';
import { readInteractiveQuestion } from '../../matrix/protocol/interactiveQuestion';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import { getCachedLongTextContent } from '../../matrix/protocol/longText';
import { sanitizeContent } from '../../matrix/protocol/untrustedContent';
import {
  getReplySlot,
  parseRenderedHtml,
  prepareAgentReplyDom,
} from '../../messages/agent-run/replyDom';
import { stripTrailingRunErrorText } from '../../messages/agent-run/runErrorHtml';
import { parseToolBlockMarker, takeLeadingToolRefs } from '../../messages/agent-run/toolRefDom';
import { getRenderableLongTextSource } from '../../messages/content/renderableLongText';
import { withTextBodyHtmlFallback } from '../../messages/content/textBodyHtmlFallback';
import { visibleAttachmentFilename } from '../../messages/content/MsgTypeRenderers';
import { getFormattedMessageBody, getMediaCaption } from '../../messages/content/bodyUrls';
import { sanitizeCustomHtml } from '../../rich-text/sanitize';
import { createFindText, isFindBlock, isFindPreformatted } from './timelineFindText';

export type TimelineFindField = 'sender' | 'body' | 'caption' | 'transcript';
export type TimelineFindOccurrence = {
  eventId: string;
  field: TimelineFindField;
  occurrenceInField: number;
  occurrenceInEvent: number;
};
export type TimelineFindEntry = {
  event: MatrixEvent;
  timelineSet?: EventTimelineSet;
  senderName?: string;
  voiceTranscript?: string;
};

type SearchableField = { field: TimelineFindField; text: string };
export type PreparedTimelineFindEntry = { eventId: string; fields: readonly SearchableField[] };

const MEDIA_TYPES = new Set<string>([MsgType.Image, MsgType.Video, MsgType.Audio, MsgType.File]);
const VISIBLE_BODY_CACHE_LIMIT = 2000;
const visibleBodyCache = new Map<string, string>();

const cachedVisibleBodyText = (key: string, project: () => string): string => {
  const cached = visibleBodyCache.get(key);
  if (cached !== undefined) {
    visibleBodyCache.delete(key);
    visibleBodyCache.set(key, cached);
    return cached;
  }
  const text = project();
  if (visibleBodyCache.size >= VISIBLE_BODY_CACHE_LIMIT) {
    const oldest = visibleBodyCache.keys().next().value;
    if (oldest !== undefined) visibleBodyCache.delete(oldest);
  }
  visibleBodyCache.set(key, text);
  return text;
};

const projectHtmlText = (
  dom: readonly ChildNode[],
  agentReply?: { questionText?: string }
): string => {
  const projection = createFindText();
  const read = (nodes: readonly ChildNode[], preserve = false, toolBlocks = !!agentReply) => {
    for (const node of nodes) {
      if (isText(node)) projection.add(node.data, preserve);
      if (!isTag(node)) continue;
      const slot = getReplySlot(node);
      if (slot) {
        if (slot.kind === 'questionCard' && agentReply?.questionText) {
          projection.blockBreak();
          projection.add(agentReply.questionText, false);
          projection.blockBreak();
        }
        continue;
      }
      const block = isFindBlock(node.name);
      if (block) projection.blockBreak();
      const children = toolBlocks
        ? takeLeadingToolRefs(node, (marker) => parseToolBlockMarker(marker) !== undefined)
        : node.children;
      // Lists, quotes and other custom blocks render their interior with the base parser.
      read(
        children,
        preserve || isFindPreformatted(node.name),
        toolBlocks && (node.name === 'div' || node.name === 'details')
      );
      if (block) projection.blockBreak();
    }
  };
  read(dom);
  return projection.text();
};

const parseFindHtml = (html: string) => parseRenderedHtml(sanitizeCustomHtml(html), {});

export const visibleHtmlText = (html: string): string =>
  cachedVisibleBodyText(`p:${html}`, () => projectHtmlText(parseFindHtml(html)));

const visibleBodyText = (
  display: Record<string, unknown>,
  content: Record<string, unknown>,
  event: MatrixEvent,
  agentReply: boolean
): string => {
  const html = getFormattedMessageBody(display);
  const runError = agentReply ? (getAiRunInfo(display) ?? getAiRunInfo(content))?.error : undefined;
  if (!html) {
    const body = trimReplyFromBody(typeof display.body === 'string' ? display.body : '');
    return runError ? stripTrailingRunErrorText(body, runError).body : body;
  }
  if (!agentReply) return visibleHtmlText(html);
  const question = readInteractiveQuestion(content, event.getOriginalContent());
  const project = () => {
    const plan = prepareAgentReplyDom({
      canonicalDom: parseFindHtml(html),
      runErrorEnabled: true,
      runError,
      question,
    });
    // Only inline slots show question text. The appended fallback card is controls-only.
    return plan.bodyEmpty ? '' : projectHtmlText(plan.nodes, { questionText: question?.text });
  };
  if (!runError && !question) {
    // A NUL in raw HTML must not be mistaken for the metadata separator.
    return html.includes('\0') ? project() : cachedVisibleBodyText(`a:${html}`, project);
  }
  return cachedVisibleBodyText(
    `a:${JSON.stringify([runError ?? null, question ?? null])}\0${html}`,
    project
  );
};

export function extractSearchableFields(
  entry: TimelineFindEntry,
  mx?: MatrixClient
): SearchableField[] {
  const { event, timelineSet, senderName, voiceTranscript } = entry;
  if (
    event.isRedacted() ||
    !matchesEnum(event.getType(), EventType.RoomMessage) ||
    event.isRelation(RelationType.Replace) ||
    event.isRelation(RelationType.Annotation)
  )
    return [];

  const content = getLatestMessageContent(
    event,
    getEditedEvent(event.getId() ?? '', event, timelineSet)
  );
  if (content.msgtype === 'm.bad.encrypted') return [];
  const fields: SearchableField[] = [];
  const add = (field: TimelineFindField, text: unknown) => {
    if (typeof text === 'string' && text.trim()) fields.push({ field, text });
  };
  add('sender', senderName);
  const fromAgent = isMindroomAgentUserIdForViewer(event.getSender(), mx?.getUserId());
  const sidecar = getRenderableLongTextSource(content, fromAgent, event);
  const msgType = typeof content.msgtype === 'string' ? content.msgtype : '';
  const isText = TEXT_MSGTYPES.has(msgType);
  const isMedia = MEDIA_TYPES.has(msgType);
  if (sidecar || isText || isMedia || matchesEnum(msgType, MsgType.Location)) {
    // Hydration replaces the preview. Read the same in-memory content as the renderer without
    // downloading a sidecar just to search it (or counting the preview twice).
    const display = sidecar
      ? sanitizeContent(
          (mx && getCachedLongTextContent(sidecar, mx)) ?? sidecar.previewContent,
          fromAgent
        )
      : fromAgent && isText
        ? withTextBodyHtmlFallback(content, fromAgent)
        : content;
    const body = visibleBodyText(display, content, event, fromAgent && (!!sidecar || isText));
    if (!sidecar && isMedia) {
      add('body', visibleAttachmentFilename(content));
      if (getMediaCaption(content)) add('caption', body);
    } else {
      add('body', body);
    }
  }
  add('transcript', voiceTranscript);
  return fields;
}

const escapeFindTerm = (term: string): string => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A literal Unicode case-insensitive search for both the index and the rendered text. */
export const timelineFindPattern = (query: string): RegExp | undefined =>
  query.trim() ? new RegExp(escapeFindTerm(query), 'giu') : undefined;

export const timelineFindTermsPattern = (terms: readonly string[]): RegExp | undefined => {
  const alternatives = [...new Set(terms.filter((term) => term.trim()))]
    .sort((a, b) => b.length - a.length)
    .map(escapeFindTerm);
  return alternatives.length ? new RegExp(alternatives.join('|'), 'giu') : undefined;
};

export function prepareTimelineFindEntries(
  entries: readonly TimelineFindEntry[],
  mx?: MatrixClient
): PreparedTimelineFindEntry[] {
  const prepared: PreparedTimelineFindEntry[] = [];
  for (const entry of entries) {
    const eventId = entry.event.getId();
    if (eventId) prepared.push({ eventId, fields: extractSearchableFields(entry, mx) });
  }
  return prepared;
}

export function matchTimelineFindEntries(
  entries: readonly PreparedTimelineFindEntry[],
  rawQuery: string
): TimelineFindOccurrence[] {
  const pattern = timelineFindPattern(rawQuery);
  if (!pattern) return [];
  const occurrences: TimelineFindOccurrence[] = [];
  for (const { eventId, fields } of entries) {
    let occurrenceInEvent = 0;
    for (const { field, text } of fields) {
      let occurrenceInField = 0;
      while (pattern.test(text)) {
        occurrences.push({
          eventId,
          field,
          occurrenceInField,
          occurrenceInEvent,
        });
        occurrenceInField += 1;
        occurrenceInEvent += 1;
      }
    }
  }
  return occurrences;
}

export function buildTimelineFindIndex(
  entries: readonly TimelineFindEntry[],
  rawQuery: string,
  mx?: MatrixClient
): TimelineFindOccurrence[] {
  return matchTimelineFindEntries(prepareTimelineFindEntries(entries, mx), rawQuery);
}

export const sameTimelineFindOccurrence = (
  a: TimelineFindOccurrence,
  b: TimelineFindOccurrence | undefined
) => a.eventId === b?.eventId && a.field === b.field && a.occurrenceInField === b.occurrenceInField;

export function resolveActiveMatchIndex(
  occurrences: readonly TimelineFindOccurrence[],
  previous: TimelineFindOccurrence | undefined,
  visibleEventIds?: ReadonlySet<string>
): number {
  if (previous) {
    const exact = occurrences.findIndex((match) => sameTimelineFindOccurrence(match, previous));
    if (exact >= 0) return exact;
    let closest = -1;
    let distance = Infinity;
    occurrences.forEach((match, index) => {
      if (match.eventId !== previous.eventId) return;
      const delta = Math.abs(match.occurrenceInEvent - previous.occurrenceInEvent);
      if (delta < distance) {
        closest = index;
        distance = delta;
      }
    });
    if (closest >= 0) return closest;
  }
  const visible = visibleEventIds?.size
    ? occurrences.findIndex(({ eventId }) => visibleEventIds.has(eventId))
    : -1;
  return visible >= 0 ? visible : occurrences.length - 1;
}
