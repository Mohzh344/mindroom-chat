import { createContext, useCallback, useMemo, useRef } from 'react';
import { MsgType, RelationType, type MatrixEvent } from 'matrix-js-sdk';
import { isTag, type ChildNode } from 'domhandler';
import { isRecord } from '../lib/isRecord';
import { trimReplyFromBody } from '../matrix/room';
import { getLongTextSource } from '../matrix/protocol/longText';
import {
  getPasteAttachmentFile,
  parsePasteMarker,
  type PasteAttachmentFile,
} from '../matrix/protocol/pasteAttachmentMarker';
import { SUBMISSION_CONTENT_KEY } from '../matrix/protocol/submission';
import { parseHtmlToDom } from '../rich-text/parseHtml';
import { sanitizeCustomHtml } from '../rich-text/sanitize';
import { formatMessageTextBodyAsHtml } from './html/blocks';
import { extractTextFromChildren } from './agent-run/toolRefDom';

export type PasteAttachmentMatch = { event: MatrixEvent; attachment: PasteAttachmentFile };
type CaptionPastes = ReadonlyMap<string, PasteAttachmentMatch>;
export const PasteAttachmentsContext = createContext<
  { pastes: CaptionPastes; autoPreview: boolean } | undefined
>(undefined);

export type PasteAttachmentPlan = {
  byCaption: ReadonlyMap<string, CaptionPastes>;
  hiddenEventIds: ReadonlySet<string>;
};
const EMPTY_PLAN: PasteAttachmentPlan = { byCaption: new Map(), hiddenEventIds: new Set() };

export const PASTE_MARKER_ATTRIBUTE = 'data-mindroom-paste-marker';

export const getPasteMarkerFromNode = (node: ChildNode) => {
  if (!isTag(node) || node.name !== 'span' || node.attribs[PASTE_MARKER_ATTRIBUTE] !== 'true') {
    return undefined;
  }
  const marker = parsePasteMarker(extractTextFromChildren(node.children));
  return marker &&
    node.attribs['data-mindroom-paste-id'] === marker.id &&
    node.attribs['data-mindroom-paste-chars'] === String(marker.chars) &&
    node.attribs['data-mindroom-paste-file'] === marker.fileName
    ? marker
    : undefined;
};

// Only promote markers in flow content. Inline formatting, code, and reply fallbacks stay chips.
const FLOW_CONTAINERS = new Set(['div', 'li', 'ol', 'ul', 'blockquote']);
export const getBlockPasteMarker = (node: ChildNode) => {
  const marker = getPasteMarkerFromNode(node);
  if (!marker) return undefined;
  let parent = node.parent;
  if (parent && isTag(parent) && parent.name === 'p') parent = parent.parent;
  for (; parent && isTag(parent); parent = parent.parent) {
    if (!FLOW_CONTAINERS.has(parent.name) || 'data-mx-maths' in parent.attribs) return undefined;
  }
  return marker;
};

// A loaded window is planned again on edits and decryption. Reuse parsed markers on unchanged captions.
const readMarkers = (html: string) => {
  const markers = [];
  const nodes: ChildNode[] = [...parseHtmlToDom(sanitizeCustomHtml(html))];
  for (const node of nodes) {
    const marker = getBlockPasteMarker(node);
    if (marker) markers.push(marker);
    else if (isTag(node)) nodes.push(...node.children);
  }
  return markers;
};
const parsedMarkers = new WeakMap<
  MatrixEvent,
  { html: string; markers: ReturnType<typeof readMarkers> }
>();
const getCaptionMarkers = (event: MatrixEvent, html: string) => {
  const cached = parsedMarkers.get(event);
  if (cached?.html === html) return cached.markers;
  const markers = readMarkers(html);
  parsedMarkers.set(event, { html, markers });
  return markers;
};

const captionHtml = (content: Record<string, unknown>) => {
  if (typeof content.formatted_body === 'string') {
    return content.formatted_body.includes(PASTE_MARKER_ATTRIBUTE)
      ? content.formatted_body
      : undefined;
  }
  if (typeof content.body === 'string' && content.body.includes('[[mindroom-paste:')) {
    return formatMessageTextBodyAsHtml(trimReplyFromBody(content.body));
  }
  return undefined;
};

const submissionId = (event: MatrixEvent) => {
  const submission: unknown = event.getOriginalContent()[SUBMISSION_CONTENT_KEY];
  return isRecord(submission) && typeof submission.id === 'string' && submission.id
    ? submission.id
    : undefined;
};

type PasteMatchInput = {
  events: readonly MatrixEvent[];
  getContent: (event: MatrixEvent) => Record<string, unknown>;
  isHidden: (event: MatrixEvent) => boolean;
  hiddenCaptionIds?: ReadonlySet<string>;
};
type PastePlanInput = PasteMatchInput & {
  keepFile: (id: string, file: MatrixEvent, caption: MatrixEvent) => boolean;
};
type MatchedPasteFile = { id: string; file: MatrixEvent; caption: MatrixEvent };
type MatchedPastes = {
  byCaption: PasteAttachmentPlan['byCaption'];
  matches: readonly MatchedPasteFile[];
};
const EMPTY_MATCHES: MatchedPastes = { byCaption: EMPTY_PLAN.byCaption, matches: [] };

const matchPasteAttachments = ({
  events,
  getContent,
  isHidden,
  hiddenCaptionIds,
}: PasteMatchInput): MatchedPastes => {
  const files = new Map<string, PasteAttachmentMatch[]>();
  const captions: { event: MatrixEvent; html: string }[] = [];
  for (const event of events) {
    if (
      event.getType() !== 'm.room.message' ||
      event.isRedacted() ||
      !event.getId() ||
      !event.getSender() ||
      event.getRelation()?.rel_type === RelationType.Replace
    )
      continue;
    const content = getContent(event);
    const preview =
      content.msgtype === MsgType.File ? getLongTextSource(content)?.previewContent : undefined;
    if (content.msgtype === MsgType.File && !preview) {
      const attachment = getPasteAttachmentFile(content);
      if (!attachment || isHidden(event)) continue;
      const matches = files.get(attachment.id) ?? [];
      matches.push({ event, attachment });
      files.set(attachment.id, matches);
    } else if (
      preview ||
      content.msgtype === MsgType.Text ||
      content.msgtype === MsgType.Notice ||
      content.msgtype === MsgType.Emote
    ) {
      const html = captionHtml(preview ?? content);
      if (html && !hiddenCaptionIds?.has(event.getId() ?? '') && !isHidden(event))
        captions.push({ event, html });
    }
  }
  if (files.size === 0 || captions.length === 0) return EMPTY_MATCHES;

  const byCaption = new Map<string, CaptionPastes>();
  const matches: MatchedPasteFile[] = [];
  for (const { event, html } of captions) {
    const submission = submissionId(event);
    const pastes = new Map<string, PasteAttachmentMatch>();
    for (const marker of getCaptionMarkers(event, html)) {
      let match: PasteAttachmentMatch | undefined;
      for (const file of files.get(marker.id) ?? []) {
        const source = file.event;
        if (
          source.getSender() !== event.getSender() ||
          source.getRoomId() !== event.getRoomId() ||
          file.attachment.fileName !== marker.fileName
        )
          continue;
        const fileSubmission = submissionId(source);
        if (submission && fileSubmission === submission) {
          match = file;
          break;
        }
        // The room can draw in either direction. An old file must precede its caption by time.
        if (
          !submission &&
          !fileSubmission &&
          source.getTs() < event.getTs() &&
          (source.threadRootId === event.threadRootId || source.getId() === event.threadRootId) &&
          (!match || source.getTs() > match.event.getTs())
        )
          match = file;
      }
      if (!match) continue;
      pastes.set(marker.id, match);
      const id = match.event.getId();
      if (id) matches.push({ id, file: match.event, caption: event });
    }
    const id = event.getId();
    if (id && pastes.size > 0) byCaption.set(id, pastes);
  }
  return matches.length ? { byCaption, matches } : EMPTY_MATCHES;
};

const hiddenPasteFileIds = (
  matches: readonly MatchedPasteFile[],
  keepFile: PastePlanInput['keepFile']
) => {
  let hidden: Set<string> | undefined;
  for (const { id, file, caption } of matches) {
    if (!keepFile(id, file, caption)) (hidden ??= new Set()).add(id);
  }
  return hidden ?? EMPTY_PLAN.hiddenEventIds;
};

export const planPasteAttachments = ({
  keepFile,
  ...input
}: PastePlanInput): PasteAttachmentPlan => {
  const { byCaption, matches } = matchPasteAttachments(input);
  return matches.length
    ? { byCaption, hiddenEventIds: hiddenPasteFileIds(matches, keepFile) }
    : EMPTY_PLAN;
};

// The SDK can swap a cached event for a live one with the same id. Keep subscriptions current.
const eventKeys = new WeakMap<MatrixEvent, number>();
let nextEventKey = 0;
const eventKey = (event: MatrixEvent) => {
  let key = eventKeys.get(event);
  if (key === undefined) eventKeys.set(event, (key = ++nextEventKey));
  return key;
};

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a === b || (a.size === b.size && [...a].every((id) => b.has(id)));

export const usePasteAttachmentPlan = ({
  events,
  getContent,
  isHidden,
  hiddenCaptionIds,
  keepFile,
}: PastePlanInput) => {
  const previous = useRef<{ plan: PasteAttachmentPlan; captionKey: string }>(undefined);
  const matched = useMemo(() => {
    const result = matchPasteAttachments({ events, getContent, isHidden, hiddenCaptionIds });
    if (result.matches.length === 0) return undefined;
    const captionKey = JSON.stringify(
      [...result.byCaption].map(([id, pastes]) => [
        id,
        [...pastes].map(([key, { event, attachment }]) => [key, eventKey(event), attachment]),
      ])
    );
    return { ...result, captionKey };
  }, [events, getContent, isHidden, hiddenCaptionIds]);

  // Room and thread rows share mutable SDK reactions, which can change without a new row revision.
  // Match against the stable window, but decide who needs a file row from the live collections.
  if (matched) {
    const last = previous.current;
    const hidden = hiddenPasteFileIds(matched.matches, keepFile);
    const byCaption =
      last?.captionKey === matched.captionKey ? last.plan.byCaption : matched.byCaption;
    const hiddenEventIds =
      last && sameIds(last.plan.hiddenEventIds, hidden) ? last.plan.hiddenEventIds : hidden;
    if (last?.plan.byCaption !== byCaption || last.plan.hiddenEventIds !== hiddenEventIds) {
      previous.current = { captionKey: matched.captionKey, plan: { byCaption, hiddenEventIds } };
    }
  } else previous.current = undefined;
  const pasteAttachments = previous.current?.plan ?? EMPTY_PLAN;
  const { hiddenEventIds } = pasteAttachments;
  const isHiddenBeforeFolding = useCallback(
    (event: MatrixEvent) => hiddenEventIds.has(event.getId() ?? '') || isHidden(event),
    [isHidden, hiddenEventIds]
  );
  return { pasteAttachments, isHiddenBeforeFolding };
};

export const captionShowsHiddenPaste = (
  plan: PasteAttachmentPlan | undefined,
  captionId: string,
  fileId: string
): boolean =>
  !!plan?.hiddenEventIds.has(fileId) &&
  [...(plan.byCaption.get(captionId)?.values() ?? [])].some(
    ({ event }) => event.getId() === fileId
  );
