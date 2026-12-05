import { MsgType } from 'matrix-js-sdk';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { TFunction } from 'i18next';
import { getMemberDisplayName, trimReplyFromBody } from '../../matrix/room';
import { isVoiceMessageContent } from '../../matrix/protocol/voiceMessage';
import { hasMindroomAgentMessageMetadata } from '../../matrix/protocol/agentIdentity';
import { getAiRunInfo, isAiRunStreaming, isFinishedAgentReply } from '../../matrix/protocol/aiRun';
import { readCanvasNoticeTitle } from '../../matrix/protocol/chatUiProtocol';
import { hasLongTextMetadata } from '../../matrix/protocol/longText';
import { isRestartMarkerLine } from '../../matrix/protocol/restartMarker';
import { hasLikelyIncompleteStreamingBody } from './threadEditBackfill';
import { revealDirectionControls } from '../../ui/directional';
import { stripPreviewMath } from './previewMath';

export const VOICE_MESSAGE_PREVIEW_TEXT = 'Voice message';
const ENCRYPTED_MESSAGE_PREVIEW_TEXT = 'Encrypted message';
const ENCRYPTED_MSGTYPE = 'm.bad.encrypted';

// MindRoom serializes each tool call into the plain-text body as a
// standalone "🔧 `tool_name` [n]" line, with a trailing ⏳ while the call is
// still running (mindroom tool_system/events.py). Only root lines outside
// fences count; indented examples and a wrench + code span in prose stay prose.
const TOOL_CALL_MARKER_REGEX = /^🔧[^\S\n]*`[^`\n]+`[^\S\n]*\[\d+\](?:[^\S\n]*⏳)?[^\S\n]*$/u;

const mapPreviewLines = (
  body: string,
  mapLine: (line: string, context: 'prose' | 'code' | 'fence', lineIndex: number) => string
): string => {
  let fence: string | undefined;
  const lines = body.split(/\r?\n/).map((line, lineIndex) => {
    const match = fence
      ? (/^(`{3,})( *)$/.exec(line) ?? /^ {0,3}(~{3,})([ \t]*)$/.exec(line))
      : (/^(`{3,})(?!`)(\S*)$/.exec(line) ?? /^ {0,3}(~{3,})(.*)$/.exec(line));
    if (fence) {
      if (
        match &&
        match[1]![0] === fence[0] &&
        // Backticks mirror CodeBlockRule's exact-length closing grammar;
        // tilde fences remain a conservative preview-only boundary.
        (fence[0] === '`' ? match[1] === fence : match[1]!.length >= fence.length)
      ) {
        fence = undefined;
        return mapLine(line, 'fence', lineIndex);
      }
      return mapLine(line, 'code', lineIndex);
    }
    if (match) {
      // The message parser accepts backticks in info strings. Keep examples
      // protected here too, including conservative unmatched-fence handling.
      fence = match[1];
      return mapLine(line, 'fence', lineIndex);
    }
    return mapLine(line, 'prose', lineIndex);
  });
  return lines.join('\n');
};

const extractPreviewTools = (
  body: string,
  stripRestartMarkers: boolean
): {
  body: string;
  toolCallCount: number;
  lastToolLineIndex: number;
  afterLastTool: string;
  strippedRestartMarker: boolean;
} => {
  let toolCallCount = 0;
  let lastToolLineIndex = -1;
  let afterLines: string[] = [];
  let strippedRestartMarker = false;
  const text = mapPreviewLines(body, (line, context, lineIndex) => {
    if (context === 'prose' && TOOL_CALL_MARKER_REGEX.test(line)) {
      toolCallCount += 1;
      lastToolLineIndex = lineIndex;
      afterLines = [];
      return ' ';
    }
    if (stripRestartMarkers && context === 'prose' && isRestartMarkerLine(line)) {
      strippedRestartMarker = true;
      return ' ';
    }
    if (lastToolLineIndex >= 0) afterLines.push(line);
    return line;
  });
  return {
    body: text,
    toolCallCount,
    lastToolLineIndex,
    afterLastTool: afterLines.join('\n'),
    strippedRestartMarker,
  };
};

// Bound the text fed to the regex pipeline below: previews render as a single
// truncated line, and unbounded pathological bodies (e.g. tens of KB of "[")
// make the label/emphasis passes quadratic. Markers are counted and removed
// on the full body first with a linear line scan.
const PREVIEW_SOURCE_MAX_LENGTH = 2000;

const ORPHAN_SEPARATOR_EDGE_REGEX = /^[\s,;:·|]+|[\s,;:·|]+$/gu;
// Matching finishedWorkSplit.ts: pending tool mark and characters that show nothing.
const INVISIBLE_PREVIEW_TEXT_REGEX = /[\s⏳\u200B-\u200D\u2060\uFEFF]|\uFE0F/gu;

const boundPreviewSource = (source: string): string =>
  source.length > PREVIEW_SOURCE_MAX_LENGTH
    ? // Drop a split-off lone high surrogate at the cut point.
      source.slice(0, PREVIEW_SOURCE_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/, '')
    : source;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const formatToolCallSummary = (count: number): string =>
  `🔧 ${count} ${count === 1 ? 'tool' : 'tools'}`;

const toolCallPreview = (count: number, prose = ''): ThreadPreview => {
  const badge = formatToolCallSummary(count);
  return {
    text: prose ? `${badge} · ${prose}` : badge,
    localization: { kind: 'tools', count, prose },
  };
};

const positiveInteger = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;

// A GFM table's delimiter row carries no text, and its rows read as cells set
// apart by a middle dot. Only rows fenced by pipes count, so prose such as
// "a | b" stays as written. Fence lines and standalone thematic breaks drop out
// in prose, while fenced code blocks keep their literal lines.
const TABLE_DELIMITER_ROW_REGEX = /^\|(?:\s*:?-+:?\s*\|)+$/;
const TABLE_ROW_REGEX = /^\|.*\|$/;
const THEMATIC_BREAK_REGEX = /^\s*(?:[-*_]\s*){3,}$/;

const stripProseBlockPrefix = (line: string): string => {
  const withoutHeadingAndQuote = line.replace(/^#{1,6}\s+/, '').replace(/^\s*(?:>\s?)+/, '');
  // Keep standalone thematic breaks intact until previewLineText strips them in
  // prose context, so list-prefix removal never turns "* * *" or "- - -" into
  // leftover punctuation ("* *" / "- -").
  if (THEMATIC_BREAK_REGEX.test(withoutHeadingAndQuote)) {
    return withoutHeadingAndQuote.trimStart();
  }
  return withoutHeadingAndQuote
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*\d{1,3}[.)]\s+/, '')
    .trimStart();
};

const previewLineText = (): ((line: string, context: 'prose' | 'code' | 'fence') => string) => {
  let inTable = false;
  return (line, context) => {
    const row = line.trim();
    if (context === 'prose' && THEMATIC_BREAK_REGEX.test(row)) {
      inTable = false;
      return ' ';
    }
    if (context !== 'prose' || !TABLE_ROW_REGEX.test(row)) {
      inTable = false;
      return context === 'fence' ? ' ' : line;
    }
    if (TABLE_DELIMITER_ROW_REGEX.test(row)) return ' ';
    const cells = row
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim())
      .filter(Boolean)
      .join(' · ');
    const text = inTable ? `· ${cells}` : cells;
    inTable = true;
    return text;
  };
};

// One-line previews render markdown source as-is, so strip the syntax down to
// its text. Underscore emphasis (_x_, __x__) is intentionally left alone: in
// agent chat bare underscores are far more likely to be identifiers like
// snake_case or __init__ than emphasis, and LLM output uses asterisks.
export const stripPreviewMarkdown = (value: string): string =>
  mapPreviewLines(
    // Normalize prose block prefixes and indentation in a first pass so nested
    // code boundaries (e.g. inside blockquotes or list items) can be recognized
    // and stripped without altering lines inside top-level fenced code blocks.
    mapPreviewLines(value, (line, context) =>
      context === 'prose' ? stripProseBlockPrefix(line) : line
    ),
    previewLineText()
  )
    // Destinations may contain one level of balanced parens, e.g.
    // https://en.wikipedia.org/wiki/Foo_(bar). The inner alternation consumes
    // one char or one balanced group per step (no ambiguity, no exponential
    // backtracking); PREVIEW_SOURCE_MAX_LENGTH bounds the quadratic worst
    // case of the label scans.
    .replace(/!\[([^\]]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/\[([^\]]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    // Like the italic rule below, require non-word flanking so ** operators in
    // code (x**2 + y**2) are never paired as bold.
    .replace(/(^|[^\w*])\*\*([^\s*](?:[^\n]*?[^\s*])?)\*\*(?![\w*])/g, '$1$2')
    .replace(/(^|[^\w*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![\w*])/g, '$1$2')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1');

export type ThreadPreviewLocalization =
  | { kind: 'voice' | 'audio' | 'image' | 'video' | 'file' | 'encrypted' | 'thinking' }
  | { kind: 'tools'; count: number; prose: string };

/** Preview text and, for generated copy such as the tool badge, where it came from. */
export type ThreadPreview = {
  text: string | undefined;
  localization: ThreadPreviewLocalization | undefined;
};

const NO_PREVIEW: ThreadPreview = { text: undefined, localization: undefined };

type BodyPreviewAnalysis = { preview: ThreadPreview; strippedRestartMarker: boolean };

/** The text on one line, its runs of white space as one space. */
const toOneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * The text's lines, each on one line, with one blank line at most between them: the lines the
 * markers and fences leave blank go with the others.
 */
const toTidyLines = (text: string): string =>
  text
    .split('\n')
    .map(toOneLine)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const computeBodyPreview = (
  body: string,
  tidy: (text: string) => string,
  preferPostToolAnswer: boolean,
  stripRestartMarkers: boolean
): BodyPreviewAnalysis => {
  const withoutReply = trimReplyFromBody(body);
  const {
    body: withoutToolMarkers,
    toolCallCount,
    lastToolLineIndex,
    afterLastTool,
    strippedRestartMarker,
  } = extractPreviewTools(withoutReply, stripRestartMarkers);

  if (preferPostToolAnswer && toolCallCount > 0 && lastToolLineIndex >= 0 && afterLastTool) {
    const cleanedAnswer = tidy(
      stripPreviewMath(boundPreviewSource(afterLastTool), stripPreviewMarkdown)
    );
    if (
      cleanedAnswer.replace(INVISIBLE_PREVIEW_TEXT_REGEX, '').length > 0 &&
      !hasLikelyIncompleteStreamingBody(cleanedAnswer)
    ) {
      return { preview: { text: cleanedAnswer, localization: undefined }, strippedRestartMarker };
    }
  }

  const prose = tidy(
    stripPreviewMath(boundPreviewSource(withoutToolMarkers), stripPreviewMarkdown)
  );

  if (toolCallCount > 0) {
    const cleanedProse = prose.replace(ORPHAN_SEPARATOR_EDGE_REGEX, '');
    // Downstream streaming-repair checks (compactThreadRootData,
    // threadOverviewCacheHydration) run hasLikelyIncompleteStreamingBody on
    // this preview text; prefixing the badge would hide the "Thinking" prefix
    // they match on, so pass the placeholder through unbadged.
    if (hasLikelyIncompleteStreamingBody(cleanedProse)) {
      return { preview: { text: cleanedProse, localization: undefined }, strippedRestartMarker };
    }
    const badgeProse = /[\p{L}\p{N}]/u.test(cleanedProse) ? cleanedProse : '';
    return { preview: toolCallPreview(toolCallCount, badgeProse), strippedRestartMarker };
  }

  return {
    preview: { text: prose.length > 0 ? prose : undefined, localization: undefined },
    strippedRestartMarker,
  };
};

// Thread records, cross-room index entries and the minimap preview the root
// and latest replies of every thread on each rebuild. The analysis depends on
// the body, whether to prefer its post-tool answer, and whether to strip restart
// markers. A least-recently-used cache sized above one large room's working set (523
// threads) reuses it across rebuilds. The character budget bounds the strings
// it can keep alive.
const BODY_PREVIEW_CACHE_MAX_ENTRIES = 5000;
const BODY_PREVIEW_CACHE_MAX_CHARS = 4_000_000;
const bodyPreviewCache = new Map<string, BodyPreviewAnalysis>();
let bodyPreviewCacheChars = 0;

const analyzeBodyPreview = (
  body: string,
  tidy: (text: string) => string,
  preferPostToolAnswer: boolean,
  stripRestartMarkers: boolean
): BodyPreviewAnalysis => {
  if (tidy !== toOneLine) {
    return computeBodyPreview(body, tidy, preferPostToolAnswer, stripRestartMarkers);
  }
  const cacheKey = `${preferPostToolAnswer ? '1' : '0'}${stripRestartMarkers ? '1' : '0'}\0${body}`;
  const cached = bodyPreviewCache.get(cacheKey);
  if (cached) {
    // Map iteration follows insertion order, so re-inserting marks it recent.
    bodyPreviewCache.delete(cacheKey);
    bodyPreviewCache.set(cacheKey, cached);
    return cached;
  }

  const analysis = computeBodyPreview(body, toOneLine, preferPostToolAnswer, stripRestartMarkers);
  bodyPreviewCache.set(cacheKey, analysis);
  bodyPreviewCacheChars += cacheKey.length;
  for (const oldest of bodyPreviewCache.keys()) {
    if (
      bodyPreviewCache.size <= BODY_PREVIEW_CACHE_MAX_ENTRIES &&
      bodyPreviewCacheChars <= BODY_PREVIEW_CACHE_MAX_CHARS
    ) {
      break;
    }
    bodyPreviewCache.delete(oldest);
    bodyPreviewCacheChars -= oldest.length;
  }
  return analysis;
};

const getMediaFallbackPreview = (content: Record<string, unknown>): ThreadPreview | undefined => {
  switch (content.msgtype) {
    case MsgType.Audio:
      return { text: 'Audio', localization: { kind: 'audio' } };
    case MsgType.Image:
      return { text: 'Image', localization: { kind: 'image' } };
    case MsgType.Video:
      return { text: 'Video', localization: { kind: 'video' } };
    case MsgType.File:
      return { text: 'File', localization: { kind: 'file' } };
    default:
      return undefined;
  }
};

// Resolve the preview and the origin of any generated copy together.
const resolvePreview = (
  content: Record<string, unknown> | null | undefined,
  tidy: (text: string) => string,
  allowPostToolAnswer: boolean
): ThreadPreview => {
  if (!content || !isRecord(content)) return NO_PREVIEW;

  const newContent = isRecord(content['m.new_content']) ? content['m.new_content'] : undefined;
  const previewContent = newContent ? { ...content, ...newContent } : content;

  // The SDK leaves its error text as the body of an event it cannot decrypt.
  if (previewContent.msgtype === ENCRYPTED_MSGTYPE) {
    return { text: ENCRYPTED_MESSAGE_PREVIEW_TEXT, localization: { kind: 'encrypted' } };
  }

  if (previewContent.msgtype === MsgType.Audio && isVoiceMessageContent(previewContent)) {
    return { text: VOICE_MESSAGE_PREVIEW_TEXT, localization: { kind: 'voice' } };
  }

  // A canvas request's body is the fallback for other Matrix clients; Chat names the canvas.
  const canvasTitle = readCanvasNoticeTitle(previewContent);
  if (canvasTitle) return { text: canvasTitle, localization: undefined };

  const { body } = previewContent;
  if (typeof body === 'string') {
    const isAgentContent = hasMindroomAgentMessageMetadata(content);
    const aiRunToolCount = isAgentContent ? positiveInteger(getAiRunInfo(content)?.toolCount) : 0;
    const isLongText = hasLongTextMetadata(previewContent);
    const preferPostToolAnswer =
      allowPostToolAnswer && !isLongText && isFinishedAgentReply(content);
    const { preview, strippedRestartMarker } = analyzeBodyPreview(
      body,
      tidy,
      preferPostToolAnswer,
      isAgentContent
    );
    if (preview.text) return preview;

    if (strippedRestartMarker) {
      if (aiRunToolCount > 0) return toolCallPreview(aiRunToolCount);
      if (isAiRunStreaming(content)) {
        return { text: 'Thinking…', localization: { kind: 'thinking' } };
      }
      // The terminal notice is the only meaningful preview left.
      return analyzeBodyPreview(body, tidy, false, false).preview;
    }
  }

  return getMediaFallbackPreview(previewContent) ?? NO_PREVIEW;
};

export const resolveThreadPreview = (
  content: Record<string, unknown> | null | undefined
): ThreadPreview => resolvePreview(content, toOneLine, true);

/** The content-aware preview with its lines kept, for a view that shows the whole reply. */
export const resolveThreadBodyPreview = (
  content: Record<string, unknown> | null | undefined
): ThreadPreview => resolvePreview(content, toTidyLines, false);

export const getThreadMessagePreviewText = (
  content: Record<string, unknown> | null | undefined
): string | undefined => resolveThreadPreview(content).text;

const canProduceThreadPreviewLocalization = (
  content: Record<string, unknown> | null | undefined
): boolean => {
  if (!content || !isRecord(content)) return false;
  if (hasMindroomAgentMessageMetadata(content)) return true;
  const newContent = isRecord(content['m.new_content']) ? content['m.new_content'] : undefined;
  const msgtype = newContent && 'msgtype' in newContent ? newContent.msgtype : content.msgtype;
  if (
    msgtype === ENCRYPTED_MSGTYPE ||
    msgtype === MsgType.Audio ||
    msgtype === MsgType.Image ||
    msgtype === MsgType.Video ||
    msgtype === MsgType.File
  ) {
    return true;
  }
  const body = newContent && 'body' in newContent ? newContent.body : content.body;
  return typeof body === 'string' && body.includes('🔧');
};

/** Carry the origin of generated copy to the UI without translating user text or cached data. */
export const getThreadPreviewLocalization = (
  content: Record<string, unknown> | null | undefined,
  previewText: string | undefined
): ThreadPreviewLocalization | undefined => {
  if (!previewText || !canProduceThreadPreviewLocalization(content)) return undefined;
  const preview = resolveThreadPreview(content);
  return preview.text === previewText ? preview.localization : undefined;
};

export const localizeThreadPreview = (
  text: string | undefined,
  localization: ThreadPreviewLocalization | undefined,
  t?: TFunction
): string | undefined => {
  // Without `t` the text stays as stored: records keep it, and an edit of a summary starts from it.
  if (!t) return text;
  // On screen, the user's own text shows each direction control as its code point.
  if (!localization) return text && revealDirectionControls(text);
  switch (localization.kind) {
    case 'voice':
      return t('sharedUi.threadPreviews.voiceMessage');
    case 'encrypted':
      return t('sharedUi.threadPreviews.encrypted');
    case 'thinking':
      return t('mindroomUi.messages.mindroomThinkingPlaceholder.thinking');
    case 'audio':
      return t('mindroomUi.message-search.searchResultPreview.audio');
    case 'image':
      return t('mindroomUi.message-search.searchResultPreview.image');
    case 'video':
      return t('mindroomUi.message-search.searchResultPreview.video');
    case 'file':
      return t('mindroomUi.message-search.searchResultPreview.file');
    case 'tools': {
      const badge = `🔧 ${t('sharedUi.threadPreviews.tools', { count: localization.count })}`;
      return localization.prose
        ? `${badge} · ${revealDirectionControls(localization.prose)}`
        : badge;
    }
    default:
      return text;
  }
};

export const getLocalizedThreadMessagePreviewText = (
  content: Record<string, unknown> | null | undefined,
  t?: TFunction
): string | undefined => {
  const { text, localization } = resolveThreadPreview(content);
  return localizeThreadPreview(text, localization, t);
};

const MATRIX_USER_ID_CANDIDATE = /@[^\s:]+:\S+/;
const MATRIX_USER_ID_CANDIDATE_GLOBAL = new RegExp(MATRIX_USER_ID_CANDIDATE, 'g');
const MATRIX_USER_ID_TRAILING_PUNCTUATION_REGEXP = /[.,!?;:)\]}'"`*_~>]+$/;

export const hasMatrixUserId = (text: string): boolean => MATRIX_USER_ID_CANDIDATE.test(text);

export const replaceMatrixUserIds = (
  text: string,
  resolveDisplayName: (userId: string) => string | undefined,
  prefix = ''
): string =>
  text.replace(MATRIX_USER_ID_CANDIDATE_GLOBAL, (candidate) => {
    const exactDisplayName = resolveDisplayName(candidate);
    if (exactDisplayName) return `${prefix}${exactDisplayName}`;

    const trailingPunctuation =
      candidate.match(MATRIX_USER_ID_TRAILING_PUNCTUATION_REGEXP)?.[0] ?? '';
    for (let length = 1; length <= trailingPunctuation.length; length += 1) {
      const userId = candidate.slice(0, -length);
      const displayName = resolveDisplayName(userId);
      if (displayName) return `${prefix}${displayName}${candidate.slice(-length)}`;
    }

    return candidate;
  });

// MindRoom agents mention users by full Matrix ID in the plain body (the
// formatted body carries the pill), so previews built from the body name room
// members instead. `prefix` adds the `@` that a mention pill shows.
export const replaceMatrixUserIdsWithDisplayNames = (
  room: Room,
  text: string,
  prefix = ''
): string => replaceMatrixUserIds(text, (id) => getMemberDisplayName(room, id), prefix);

/** The one-line preview of a quoted reply, with mentions read as their pills. */
export const getReplyPreviewText = (
  room: Room,
  content: Record<string, unknown> | null | undefined,
  t?: TFunction
): string | undefined => {
  const text = getLocalizedThreadMessagePreviewText(content, t);
  return text && replaceMatrixUserIdsWithDisplayNames(room, text, '@');
};
