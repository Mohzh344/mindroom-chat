import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import React, { ReactNode, type JSX, use, useContext, useMemo, useRef } from 'react';
import {
  type DOMNode,
  Element,
  HTMLReactParserOptions,
  attributesToProps,
  domToReact,
} from 'html-react-parser';
import { cloneDomNodes } from '../agent-run/replyDomNodes';
import { ChildNode, isDocument } from 'domhandler';
import { Box, Icon, IconSrc, Icons, Text } from 'folds';
import { MINDROOM_TOOL_REF_ICON, ToolRefParseResult, parseToolRefHtml } from './blocks';
import {
  extractTextFromChildren,
  getToolRefPrefixFromElement,
  isDomElementNode,
  isDomTextNode,
  parseToolRefIndexFromTextPrefix,
  takeLeadingToolRefs,
  trimLeadingToolRefBoundary,
} from '../agent-run/toolRefDom';
import type { PasteMarker } from '../../matrix/protocol/pasteAttachmentMarker';
import { PasteInlinePreview } from '../content/PasteInlinePreview';
import * as htmlCss from '../../rich-text/CustomHtml.css';
import {
  getBlockPasteMarker,
  getPasteMarkerFromNode,
  PASTE_MARKER_ATTRIBUTE,
  PasteAttachmentsContext,
} from '../pasteAttachments';
import {
  MINDROOM_TOOL_TRACE_KEY,
  ToolTraceEvent,
  ToolMetadataStatus,
  getToolTraceV2Events,
  isToolTraceV2,
  toolStartedAt,
  toolTraceCallId,
} from '../../matrix/protocol/toolTrace';
import type { SecretRequest } from '../../matrix/protocol/secretRequest';
import {
  useInlineSecretRequests,
  useSecretRequestLine,
  type InlineSecretRequest,
} from '../inlineSecretRequests';
import { SecretRequestLine } from '../../approvals/SecretRequestLine';
import * as css from './HtmlBlocks.css';
import * as activityCss from '../../ui/ThreadActivity.css';
import { hasReplyEnded } from '../../matrix/protocol/compactions';
import { ActivityIcon, ActivityResult, ThreadActivity } from '../../ui/ThreadActivity';
import {
  ReasoningSegmentsContext,
  resolveToolCallStates,
  runningToolElapsed,
  summarizeToolCalls,
  TOOL_STATE_ICON,
  TOOL_STATE_TITLE,
  ToolCallClockContext,
  ToolCallMessageContext,
  ToolCallsFoldContext,
  ToolCallState,
  ToolCallWaitingStatusContext,
  useFoldedToolCalls,
  withFailures,
} from '../agent-run/toolCallStatus';
import { CompactionSeamsAt, ReasoningSegmentsAt } from '../agent-run/ReasoningAnchors';
import { normalizeToolOutput } from '../agent-run/LiveStepRow';
import { LiveToolPreview, type LiveToolItem } from '../agent-run/LiveToolPreview';
import { useThreadApprovals } from '../../approvals/ThreadApprovalProvider';
import {
  getEffectiveToolApprovalStatus,
  parseToolApprovalExpiryTimestamp,
} from '../../matrix/protocol/toolApproval';
import { parseToolJobHandle } from '../../matrix/protocol/toolJobHandle';
import { ApprovalArgumentFields } from '../../approvals/ApprovalArgumentFields';
import { toToolArgumentFields } from '../../approvals/argumentFields';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { formatWorkDuration } from '../../lib/time';
import { useRevealOnOpen } from '../../ui/disclosureReveal';
import { useGlassHighlight } from '../../ui/glass/liquid/useLiquidGlass';
import { revealDirectionControls } from '../../ui/directional';
import type { HtmlReactParserOptionsSource } from '../../rich-text/htmlReactParserOptions';
import { useToolCallsShown } from '../toolCallVisibility';
import { replyDisclosureScope, usePersistedDisclosure } from '../manualExpansionState';

type BlockTagName = 'think' | 'debug' | 'system' | 'plan' | 'analysis' | 'research';

const MINDROOM_BLOCK_META: Record<BlockTagName, { icon: IconSrc }> = {
  think: {
    icon: Icons.Bulb,
  },
  debug: {
    icon: Icons.Code,
  },
  system: {
    icon: Icons.Server,
  },
  plan: {
    icon: Icons.OrderList,
  },
  analysis: {
    icon: Icons.Search,
  },
  research: {
    icon: Icons.Explore,
  },
};

function PasteMarkerBadge({ marker }: { marker: PasteMarker }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const chars = new Intl.NumberFormat(language, {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(marker.chars);
  return (
    <span className={css.PasteMarkerBadge} data-mindroom-paste-badge contentEditable={false}>
      <Text as="span" size="T200" truncate>
        {t('mindroomUi.messages.mindroomHtmlBlocks.pastedText')}
        {' · '}
        {t('mindroomUi.messages.pasteInline.chars', { formattedCount: chars })}
      </Text>
    </span>
  );
}

function CollapsibleBlock({
  icon,
  label,
  disclosureKey,
  children,
}: {
  icon: IconSrc;
  label: string;
  disclosureKey?: string;
  children?: ReactNode;
}) {
  const [expanded, setExpanded] = usePersistedDisclosure(disclosureKey, false);
  const glassRef = useGlassHighlight<HTMLDivElement>();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const armReveal = useRevealOnOpen(expanded, toggleRef, bodyRef);

  return (
    <Text ref={glassRef} as="div" size="T300" className={css.Block}>
      <button
        ref={toggleRef}
        type="button"
        className={css.BlockHeader}
        aria-expanded={expanded}
        onClick={() => {
          if (!expanded) armReveal();
          setExpanded((v) => !v);
        }}
      >
        <Box grow="Yes" className={css.BlockHeaderMeta}>
          <Icon size="50" src={icon} />
          <Text size="L400" truncate>
            {label}
          </Text>
        </Box>
        <Icon
          size="50"
          className={css.BlockChevron}
          src={expanded ? Icons.ChevronTop : Icons.ChevronBottom}
          aria-hidden
        />
      </button>
      {expanded && (
        <Box ref={bodyRef} className={css.BlockBody}>
          {children}
        </Box>
      )}
    </Text>
  );
}

const getDomNodePath = (node: ChildNode): string => {
  const segments: number[] = [];
  for (
    let current: ChildNode | null = node;
    current && !isDocument(current);
    current = current.parent
  ) {
    let siblingIndex = 0;
    for (let prev = current.prev; prev; prev = prev.prev) {
      siblingIndex += 1;
    }
    segments.push(siblingIndex);
  }
  return segments.reverse().join('.');
};

export const renderHtmlBlock = (
  name: string,
  children: ChildNode[],
  opts: HTMLReactParserOptions,
  domNode?: ChildNode
): React.ReactElement | undefined => {
  if (!Object.prototype.hasOwnProperty.call(MINDROOM_BLOCK_META, name)) return undefined;

  const blockName = name as BlockTagName;
  const { icon } = MINDROOM_BLOCK_META[blockName];
  const blockPath = domNode ? getDomNodePath(domNode) : '0';

  return (
    <NamedBlock
      key={`mindroom-block-${blockName}-${blockPath}`}
      icon={icon}
      blockName={blockName}
      blockPath={blockPath}
    >
      {domToReact(children as DOMNode[], opts)}
    </NamedBlock>
  );
};

function NamedBlock({
  icon,
  blockName,
  blockPath,
  children,
}: {
  icon: IconSrc;
  blockName: BlockTagName;
  blockPath: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const message = useContext(ToolCallMessageContext);
  const scope = replyDisclosureScope(message?.roomId, message?.eventId);
  return (
    <CollapsibleBlock
      icon={icon}
      label={t(`mindroomUi.messages.mindroomHtmlBlocks.blocks.${blockName}`)}
      disclosureKey={scope ? `${scope}block:${blockName}:${blockPath}` : undefined}
    >
      {children}
    </CollapsibleBlock>
  );
}

type ToolBlockStatus = 'pending' | 'completed' | 'completed_with_result' | ToolMetadataStatus;

type ToolBlockRenderData = LiveToolItem & {
  status: ToolBlockStatus;
  result?: string;
  resultInline: boolean;
  /** Whether the completed call's trace entry says it did not succeed (`is_error`). */
  failed?: boolean;
};

// A tool's name, arguments and output show their direction controls as code points.
const asToolTraceText = (value: unknown): string | undefined =>
  typeof value === 'string' ? revealDirectionControls(value.trim()) || undefined : undefined;

const buildToolRefRenderData = (
  toolRef: ToolRefParseResult,
  eventRaw?: ToolTraceEvent,
  metadataStatus?: ToolMetadataStatus
): ToolBlockRenderData => {
  const traceType = asToolTraceText(eventRaw?.type);
  const traceToolName = asToolTraceText(eventRaw?.tool_name) ?? toolRef.toolName;
  const argsPreview = asToolTraceText(eventRaw?.args_preview);
  const resultPreview = asToolTraceText(eventRaw?.result_preview);
  const command = argsPreview ? `${traceToolName}(${argsPreview})` : traceToolName;

  if (!eventRaw && metadataStatus) {
    return {
      index: toolRef.index,
      status: metadataStatus,
      command,
      toolName: traceToolName,
      argsPreview,
      resultInline: false,
    };
  }

  if (
    traceType === 'tool_call_started' ||
    (traceType !== 'tool_call_completed' && toolRef.pending)
  ) {
    return {
      index: toolRef.index,
      status: 'pending',
      toolCallId: toolTraceCallId(eventRaw),
      command,
      toolName: traceToolName,
      argsPreview,
      resultInline: false,
      progress: normalizeToolOutput(eventRaw?.progress),
      startedAt: toolStartedAt(eventRaw),
    };
  }

  if (resultPreview) {
    return {
      index: toolRef.index,
      status: 'completed_with_result',
      toolCallId: toolTraceCallId(eventRaw),
      command,
      toolName: traceToolName,
      argsPreview,
      result: resultPreview,
      resultInline: !resultPreview.includes('\n'),
      failed: eventRaw?.is_error === true,
    };
  }

  return {
    index: toolRef.index,
    status: 'completed',
    toolCallId: toolTraceCallId(eventRaw),
    command,
    toolName: traceToolName,
    argsPreview,
    resultInline: false,
    failed: eventRaw?.is_error === true,
  };
};

/**
 * How long a running call has run, muted beside its name or on its run's line. Only it reads the
 * view's ticking clock, so a run of calls redraws each tick only while one of them shows a time.
 */
function ToolElapsed({ startedAt }: { startedAt: number }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const seconds = runningToolElapsed(startedAt, useContext(ToolCallClockContext));
  if (seconds === undefined) return null;
  const duration = formatWorkDuration(seconds * 1000, language);
  return (
    <span
      className={activityCss.Elapsed}
      title={t('mindroomUi.messages.mindroomHtmlBlocks.toolRunningFor', { duration })}
      data-tool-elapsed=""
    >
      {duration}
    </span>
  );
}

function ToolRefGroupItem({
  parsedTool,
  state,
  resultDisclosureKey,
}: {
  parsedTool: ToolBlockRenderData;
  state: ToolCallState;
  resultDisclosureKey?: string;
}) {
  const { t } = useTranslation();
  const { src, tone } = TOOL_STATE_ICON[state];
  return (
    <div className={activityCss.Row} data-tool-index={parsedTool.index}>
      <ActivityIcon src={src} tone={tone} pending={state === 'running'} />
      <div className={activityCss.RowBody}>
        <span className={activityCss.RowHead}>
          <span className={activityCss.RowName}>{parsedTool.toolName}</span>
          {state === 'running' && parsedTool.startedAt !== undefined && (
            <ToolElapsed startedAt={parsedTool.startedAt} />
          )}
          {/* In words too, so the failure is not only the icon's colour and shape. */}
          {state === 'failed' && (
            <span className={activityCss.Elapsed}>
              {t('mindroomUi.messages.mindroomHtmlBlocks.toolCallFailed')}
            </span>
          )}
        </span>
        {parsedTool.argsPreview && (
          <div className={activityCss.RowText}>
            <ApprovalArgumentFields value={parsedTool.argsPreview} parse={toToolArgumentFields} />
          </div>
        )}
        {parsedTool.result && (
          <ActivityResult text={parsedTool.result} disclosureKey={resultDisclosureKey} />
        )}
      </div>
    </div>
  );
}

const isLoadedTool = (tool: ToolBlockRenderData): boolean =>
  tool.status !== 'loading' && tool.status !== 'unavailable';

/**
 * The calls one parse of a reply draws, by marker index (a repeated marker once), which the parse
 * fills before any of its runs renders. Their states resolve together, so that a card goes to one
 * call of the reply and not to one in every run, and the runs share them while what they resolve
 * from stays the same (`last`).
 */
type ReplyToolCalls = {
  tools: Map<number, ToolBlockRenderData>;
  last?: { inputs: readonly unknown[]; states: ReadonlyMap<number, ToolCallState> };
};

// MindRoom's tools that ask for a secret (a service's key, a temporary secret).
const SECRET_REQUEST_TOOLS = ['request_secret', 'request_temporary_secret'];

/**
 * The marker each of the reply's secret requests may draw at, by its index: the first call with
 * the ID the request names whose tool asks for a secret. The ID alone does not say: providers
 * reuse call IDs within a reply.
 */
const secretRequestMarkers = (
  reply: ReplyToolCalls,
  secrets: ReadonlyMap<string, InlineSecretRequest>
): ReadonlyMap<number, InlineSecretRequest> => {
  const markers = new Map<number, InlineSecretRequest>();
  if (secrets.size === 0) return markers;
  const placed = new Set<InlineSecretRequest>();
  [...reply.tools.values()]
    .sort((a, b) => a.index - b.index)
    .forEach((tool) => {
      const secret = secrets.get(tool.toolCallId ?? '');
      if (!secret || placed.has(secret) || !SECRET_REQUEST_TOOLS.includes(tool.toolName)) return;
      placed.add(secret);
      markers.set(tool.index, secret);
    });
  return markers;
};

/**
 * The state of each of the reply's calls with trace details, by its index. Calls that needed
 * approval take theirs from the cards MindRoom posted for this reply: a paused reply's cards name
 * it, and a job's card names the job or replies to this message. A call whose secret request may
 * draw in its place (secretRequestMarkers) takes no card.
 */
const useToolCallStates = (reply: ReplyToolCalls): ReadonlyMap<number, ToolCallState> => {
  const eventId = useContext(ToolCallMessageContext)?.eventId;
  const context = useThreadApprovals();
  const secrets = useInlineSecretRequests(eventId);
  const inputs = [eventId, context?.records, context?.now, secrets];
  if (reply.last?.inputs.every((input, index) => input === inputs[index])) return reply.last.states;

  const secretMarkers = secretRequestMarkers(reply, secrets);
  const loaded = [...reply.tools.values()]
    .filter((tool) => isLoadedTool(tool) && !secretMarkers.has(tool.index))
    .sort((a, b) => a.index - b.index);
  const calls = loaded.map((tool) => ({
    toolName: tool.toolName,
    pending: tool.status === 'pending',
    failed: tool.failed,
    job: parseToolJobHandle(tool.result),
    toolCallId: tool.toolCallId,
  }));
  const jobIds = calls.flatMap(({ job }) => (job ? [job.jobId] : []));
  const approvals =
    eventId && context
      ? context.records
          .filter(({ approval }) =>
            approval.responseEventId
              ? approval.responseEventId === eventId
              : approval.replyToEventId === eventId ||
                (!!approval.jobId && jobIds.includes(approval.jobId))
          )
          .map(({ approval }) => ({
            toolName: approval.toolName,
            jobId: approval.jobId,
            toolCallId: approval.toolCallId,
            status: getEffectiveToolApprovalStatus(
              approval.status,
              parseToolApprovalExpiryTimestamp(approval.expiresAt),
              context.now
            ),
          }))
      : [];
  const resolved = resolveToolCallStates(calls, approvals);
  const states = new Map(loaded.map((tool, index) => [tool.index, resolved[index]!]));
  reply.last = { inputs, states };
  return states;
};

/**
 * A run of tool calls, of the reply's calls `replyTools`. While the reply's thread or room hides
 * tool calls (toolCallVisibility.ts), the run counts its calls on the cog at the top of the reply
 * (ToolCallsFold.tsx) and shows only while that cog is open. Each block reads the choice itself,
 * so changing it redraws the blocks without parsing the replies again.
 */
function ToolRefGroupBlock({
  parsedTools,
  replyTools,
  replyEnded = false,
}: {
  parsedTools: ToolBlockRenderData[];
  replyTools: ReplyToolCalls;
  replyEnded?: boolean;
}) {
  const { t } = useTranslation();
  const message = useContext(ToolCallMessageContext);
  const waitingStatus = useContext(ToolCallWaitingStatusContext);
  const [shown] = useToolCallsShown(message?.roomId, message?.threadId);
  const loadedTools = parsedTools.filter(isLoadedTool);
  const replyStates = useToolCallStates(replyTools);
  const metadataStatus = parsedTools.find((tool) => !isLoadedTool(tool))?.status;
  // Calls without their trace details count as done.
  const stateOf = (tool: ToolBlockRenderData) => replyStates.get(tool.index) ?? 'done';
  const states = loadedTools.map(stateOf);
  // A repeated marker shows on each of its lines, but counts as one call.
  const calls = parsedTools.filter(
    (tool, position) => parsedTools.findIndex(({ index }) => index === tool.index) === position
  );
  const summary = summarizeToolCalls(calls, calls.filter(isLoadedTool).map(stateOf));
  useFoldedToolCalls(
    shown ? undefined : calls.map((tool) => ({ toolName: tool.toolName, state: stateOf(tool) }))
  );
  // Without a cog to open them (no ToolCallsFold), the calls show.
  const fold = shown ? undefined : use(ToolCallsFoldContext);
  if (fold && !fold.open) return null;
  const running = calls.filter((tool) => isLoadedTool(tool) && stateOf(tool) === 'running');
  // Only a running call shows how long it has run; the line shows the one that started first.
  const starts = running.flatMap(({ startedAt }) => (startedAt === undefined ? [] : [startedAt]));
  // Without the trace details the calls' states are unknown, so only count them.
  const icon = metadataStatus
    ? { src: Icons.Terminal, tone: 'neutral' as const }
    : TOOL_STATE_ICON[summary.state];
  const scope = replyDisclosureScope(message?.roomId, message?.eventId);
  const seenToolIndexes = new Map<number, number>();

  return (
    <ThreadActivity
      rootRef={fold?.open ? fold.registerRun : undefined}
      disclosureKey={scope ? calls.map((call) => `${scope}tool-run:${call.index}`) : undefined}
      icon={
        <ActivityIcon
          src={icon.src}
          tone={icon.tone}
          pending={!metadataStatus && summary.state === 'running'}
        />
      }
      title={
        metadataStatus
          ? t('mindroomUi.messages.mindroomHtmlBlocks.usedToolCount', { count: calls.length })
          : withFailures(
              t,
              t(TOOL_STATE_TITLE[summary.state], { count: summary.count, failed: summary.failed }),
              summary
            )
      }
      detail={summary.names}
      aside={starts.length > 0 && <ToolElapsed startedAt={Math.min(...starts)} />}
      preview={
        running.length > 0 &&
        (!replyEnded || waitingStatus !== undefined) && (
          <LiveToolPreview
            running={running}
            roomId={message?.roomId}
            threadId={message?.threadId}
            sender={message?.sender}
          />
        )
      }
    >
      {loadedTools.map((parsedTool, index) => {
        const occurrence = seenToolIndexes.get(parsedTool.index) ?? 0;
        seenToolIndexes.set(parsedTool.index, occurrence + 1);
        const occSuffix = occurrence > 0 ? `#${occurrence}` : '';
        return (
          <ToolRefGroupItem
            key={`tool-group-item-${parsedTool.index}${occSuffix}`}
            parsedTool={parsedTool}
            state={states[index]!}
            resultDisclosureKey={
              scope ? `${scope}tool-result:${parsedTool.index}${occSuffix}` : undefined
            }
          />
        );
      })}
      {metadataStatus && (
        <div className={activityCss.Row}>
          <ActivityIcon src={Icons.Info} pending={metadataStatus === 'loading'} />
          <Text size="T200" role="status" className={activityCss.RowText}>
            {t(
              metadataStatus === 'loading'
                ? 'mindroomUi.messages.mindroomHtmlBlocks.loadingToolDetails'
                : 'mindroomUi.messages.mindroomHtmlBlocks.toolDetailsUnavailable'
            )}
          </Text>
        </div>
      )}
    </ThreadActivity>
  );
}

const SECRET_REQUEST_CALL_STATE = {
  pending: 'waiting',
  saved: 'done',
  declined: 'denied',
  expired: 'expired',
} as const satisfies Record<SecretRequest['status'], ToolCallState>;

/**
 * A done secret request the reply draws at the call that asked (`tool`), as that call's line.
 * The card's row hides while this line is mounted and at no other time (useSecretRequestLine): a
 * reply that hides its calls counts the request with them and keeps the line mounted but hidden,
 * as the done card asks nothing, and where another place has the card's line (the reply drawn
 * twice; a shown line takes it from a hidden one) or the place is in a `<details>`, the call
 * keeps its own line.
 */
function InlineSecretRequestBlock({
  secret,
  tool,
  replyTools,
  replyEnded,
}: {
  secret: InlineSecretRequest;
  tool: ToolBlockRenderData;
  replyTools: ReplyToolCalls;
  replyEnded: boolean;
}) {
  const message = useContext(ToolCallMessageContext);
  const [shown] = useToolCallsShown(message?.roomId, message?.threadId);
  const { eventId, request, agentUserId } = secret;
  const toolName = request.kind === 'key' ? request.displayName : (request.label ?? request.env);
  const roomId = message?.roomId;
  const fold = shown ? undefined : use(ToolCallsFoldContext);
  const hidden = !!fold && !fold.open;
  const { line, taken, lineRef } = useSecretRequestLine(eventId, !!roomId, hidden);
  useFoldedToolCalls(
    shown || taken ? undefined : [{ toolName, state: SECRET_REQUEST_CALL_STATE[request.status] }]
  );
  if (taken)
    return (
      <ToolRefGroupBlock parsedTools={[tool]} replyTools={replyTools} replyEnded={replyEnded} />
    );
  if (!roomId || !line) return null;
  if (hidden) return <div ref={lineRef} hidden />;
  const scope = replyDisclosureScope(roomId, message?.eventId);
  return (
    <SecretRequestLine
      lineRef={lineRef}
      rootRef={fold?.open ? fold.registerRun : undefined}
      eventId={eventId}
      request={request}
      roomId={roomId}
      agentUserId={agentUserId}
      disclosureKey={scope ? `${scope}secret:${eventId}` : undefined}
    />
  );
}

type ToolRunPart =
  | { tools: ToolBlockRenderData[]; secret?: undefined }
  | { secret: InlineSecretRequest; tool: ToolBlockRenderData };

/** A run of calls, split at each marker a secret request may draw at, in that call's place. */
const splitToolRunAtSecretRequests = (
  tools: ToolBlockRenderData[],
  secrets: ReadonlyMap<number, InlineSecretRequest>
): ToolRunPart[] => {
  if (secrets.size === 0) return [{ tools }];
  const parts: ToolRunPart[] = [];
  let run: ToolBlockRenderData[] = [];
  tools.forEach((tool) => {
    const secret = secrets.get(tool.index);
    // A repeated marker of the run draws the request once, and its call's own line after that.
    if (!secret || parts.some((part) => part.secret === secret)) {
      run.push(tool);
      return;
    }
    if (run.length > 0) parts.push({ tools: run });
    run = [];
    parts.push({ secret, tool });
  });
  if (run.length > 0) parts.push({ tools: run });
  return parts;
};

/**
 * A run of tool calls as the parser places it, then the compactions and the reasoning that
 * followed its last call (Reasoning.tsx), which show there also while the run itself is hidden. A
 * secret request for one of its calls splits it, drawn on its own line where that call was.
 */
function ToolRun({
  tools,
  replyTools,
  replyEnded,
}: {
  tools: ToolBlockRenderData[];
  replyTools: ReplyToolCalls;
  replyEnded: boolean;
}) {
  const secrets = secretRequestMarkers(
    replyTools,
    useInlineSecretRequests(useContext(ToolCallMessageContext)?.eventId)
  );
  const anchor = tools.at(-1)?.index ?? 0;
  return (
    <>
      {splitToolRunAtSecretRequests(tools, secrets).map((part) =>
        part.secret ? (
          <InlineSecretRequestBlock
            key={`secret-${part.tool.index}`}
            secret={part.secret}
            tool={part.tool}
            replyTools={replyTools}
            replyEnded={replyEnded}
          />
        ) : (
          <ToolRefGroupBlock
            key={`tools-${part.tools[0]!.index}`}
            parsedTools={part.tools}
            replyTools={replyTools}
            replyEnded={replyEnded}
          />
        )
      )}
      <CompactionSeamsAt anchor={anchor} />
      <ReasoningSegmentsAt anchor={anchor} />
    </>
  );
}

const normalizeLeadingToolRefBoundaryInPlace = (element: Element): boolean => {
  if (!['p', 'div', 'li'].includes(element.name)) return false;
  const children = element.children;

  let index = 0;
  while (index < children.length) {
    const child = children[index];
    if (!isDomTextNode(child) || child.data.trim()) break;
    index += 1;
  }

  const leadingChild = children[index];
  const hasLeadingBreak =
    index < children.length && isDomElementNode(leadingChild) && leadingChild.name === 'br';
  if (!hasLeadingBreak) return false;

  const trimmedChildren = trimLeadingToolRefBoundary(children);
  element.children = trimmedChildren;
  return true;
};

// Literal substring detection assumes MindRoom-emitted markers: a literal 🔧
// and lowercase paste-marker attributes. Entity-encoded or case-variant
// spellings from non-MindRoom senders fall back to plain rendering.
const valueHasMarkerCandidate = (value: unknown): boolean =>
  typeof value === 'string' &&
  (value.includes(MINDROOM_TOOL_REF_ICON) || value.includes(PASTE_MARKER_ATTRIBUTE));

const contentHasMarkerCandidate = (content: Record<string, unknown>): boolean =>
  isToolTraceV2(content) ||
  valueHasMarkerCandidate(content.formatted_body) ||
  valueHasMarkerCandidate(content.body);

const createToolTraceMarkerParserOptions = (
  baseOpts: HTMLReactParserOptions,
  traceEvents: ToolTraceEvent[] | undefined,
  metadataStatus: ToolMetadataStatus | undefined,
  // The markers a run of calls ends at, because reasoning or a compaction shows after them.
  splitAfter: ReadonlySet<number>,
  // Whether a tool marker draws a row. Anyone can type one, so only an agent's does.
  toolRows = true,
  // Whether the reply itself carries terminal stream/run metadata, so lingering started calls do not tick.
  replyEnded = false,
  pastes?: NonNullable<React.ContextType<typeof PasteAttachmentsContext>>['pastes'],
  autoPreview = false
): HTMLReactParserOptions => {
  const baseReplace = baseOpts.replace;
  const baseTransform = baseOpts.transform;
  const consumedToolIndexes = new Set<number>();
  const groupRootIndexes = new Set<number>();
  const replyTools: ReplyToolCalls = { tools: new Map() };
  const addReplyTool = (tool: ToolBlockRenderData) => {
    if (!replyTools.tools.has(tool.index)) replyTools.tools.set(tool.index, tool);
  };
  const matchPaste = (node: ChildNode) => {
    const marker = pastes && getBlockPasteMarker(node);
    const match = marker && pastes?.get(marker.id);
    return match && match.attachment.fileName === marker.fileName ? match : undefined;
  };
  const replacePaste = (domNode: DOMNode): JSX.Element | undefined => {
    if (!isDomElementNode(domNode)) return undefined;
    if (domNode.name === 'p' && domNode.children.some(matchPaste)) {
      const props = attributesToProps(domNode.attribs);
      return (
        <div
          {...props}
          className={classNames(htmlCss.Paragraph, htmlCss.MarginSpaced, props.className)}
        >
          {domToReact(domNode.children as DOMNode[], pasteOpts)}
        </div>
      );
    }
    const marker = getPasteMarkerFromNode(domNode);
    if (marker) {
      const match = matchPaste(domNode);
      return match ? (
        <PasteInlinePreview match={match} chars={marker.chars} autoPreview={autoPreview} />
      ) : (
        <PasteMarkerBadge marker={marker} />
      );
    }

    return undefined;
  };
  // A container's children can contain pastes, but keep their existing tool-marker semantics.
  const pasteOpts = {
    ...baseOpts,
    get childrenOptions(): HTMLReactParserOptions {
      return pasteOpts;
    },
    replace: (domNode: DOMNode, index: number) =>
      replacePaste(domNode) ?? baseReplace?.call(pasteOpts, domNode, index),
  };
  const nextOpts: HTMLReactParserOptions = {
    ...baseOpts,
    replace: (domNode, index) => {
      const isContainer = isDomElementNode(domNode) && ['p', 'div', 'li'].includes(domNode.name);

      if (isContainer) {
        const maybeChildren = domNode.children;
        const maybeToolIndex = parseToolRefIndexFromTextPrefix(
          extractTextFromChildren(maybeChildren)
        );
        if (maybeToolIndex !== undefined && consumedToolIndexes.has(maybeToolIndex)) {
          return null;
        }
      }

      if (isDomElementNode(domNode)) {
        const paste = replacePaste(domNode);
        if (paste) return paste;

        type ToolRefItem = {
          data: ToolBlockRenderData;
          trailingElement?: Element;
        };

        const buildItem = (element: Element): ToolRefItem | undefined => {
          const toolRefPrefix = toolRows && getToolRefPrefixFromElement(element);
          if (!toolRefPrefix) return undefined;

          const toolRef = parseToolRefHtml(toolRefPrefix.html);
          if (!toolRef) return undefined;

          const data = buildToolRefRenderData(
            toolRef,
            traceEvents?.[toolRef.index - 1],
            metadataStatus
          );
          const trailingElement =
            toolRefPrefix.trailingChildren.length > 0
              ? new Element(element.name, { ...element.attribs }, toolRefPrefix.trailingChildren)
              : undefined;

          return { data, trailingElement };
        };

        const firstItem = buildItem(domNode);
        if (firstItem) {
          // Render only the first marker in a consecutive run; later markers are
          // consumed by the first marker's grouped render.
          let previousSibling: ChildNode | null = domNode.prev;
          while (isDomTextNode(previousSibling) && !previousSibling.data.trim()) {
            previousSibling = previousSibling.prev;
          }
          const previousItem = isDomElementNode(previousSibling)
            ? buildItem(previousSibling)
            : undefined;
          if (
            previousItem &&
            !previousItem.trailingElement &&
            !splitAfter.has(previousItem.data.index)
          ) {
            return null;
          }

          const items: ToolRefItem[] = [firstItem];
          let { trailingElement } = firstItem;
          let boundaryFollower: Element | undefined;

          // A marker paragraph with trailing content is a narrative boundary.
          // Do not merge across that boundary, otherwise tool ordering appears
          // ahead of the narrative text that introduced each call.
          if (!firstItem.trailingElement) {
            // Reasoning that shows after a marker ends the run there. What follows the run is
            // still looked for, since its boundary is cleaned up either way.
            let merging = !splitAfter.has(firstItem.data.index);
            let sibling = domNode.next;
            while (sibling) {
              if (isDomTextNode(sibling) && !sibling.data.trim()) {
                sibling = sibling.next;
                continue;
              }

              if (!isDomElementNode(sibling)) break;

              const item = buildItem(sibling);
              if (!item) {
                boundaryFollower = sibling;
                break;
              }
              if (!merging) break;

              items.push(item);
              if (item.trailingElement) {
                trailingElement = item.trailingElement;
                break;
              }
              merging = !splitAfter.has(item.data.index);
              sibling = sibling.next;
            }
          }

          if (boundaryFollower) {
            normalizeLeadingToolRefBoundaryInPlace(boundaryFollower);
          }

          items.forEach((item) => {
            consumedToolIndexes.add(item.data.index);
            addReplyTool(item.data);
          });
          groupRootIndexes.add(firstItem.data.index);
          const toolBlock = (
            <ToolRun
              key={`tool-group-${firstItem.data.index}`}
              tools={items.map((item) => item.data)}
              replyTools={replyTools}
              replyEnded={replyEnded}
            />
          );
          const chainedToolBlocks: ReactNode[] = [];
          let restElement: Element | undefined;
          if (trailingElement) {
            // Each marker that starts the trailing content gets its own block, as
            // rendering that content would give it. Take them in one pass, since
            // rendering it would recurse once per marker.
            const restChildren = takeLeadingToolRefs(trailingElement, (html) => {
              const toolRef = parseToolRefHtml(html);
              // Leave content that repeats a consumed index to the check above.
              // The marker starts that content, so its first bracketed number is
              // in the marker.
              const textIndex = parseToolRefIndexFromTextPrefix(html);
              if (!toolRef || (textIndex !== undefined && consumedToolIndexes.has(textIndex))) {
                return false;
              }

              const data = buildToolRefRenderData(
                toolRef,
                traceEvents?.[toolRef.index - 1],
                metadataStatus
              );
              consumedToolIndexes.add(toolRef.index);
              groupRootIndexes.add(toolRef.index);
              addReplyTool(data);
              chainedToolBlocks.push(
                <ToolRun
                  key={`tool-group-${toolRef.index}`}
                  tools={[data]}
                  replyTools={replyTools}
                  replyEnded={replyEnded}
                />
              );
              return true;
            });
            restElement =
              restChildren.length > 0
                ? new Element(
                    trailingElement.name,
                    { ...trailingElement.attribs },
                    cloneDomNodes(restChildren)
                  )
                : undefined;
          }

          return (
            <React.Fragment key={`tool-group-${firstItem.data.index}`}>
              {toolBlock}
              {trailingElement ? chainedToolBlocks : null}
              {restElement ? domToReact([restElement], nextOpts) : null}
            </React.Fragment>
          );
        }
      }

      return baseReplace?.call(pasteOpts, domNode, index);
    },
    transform: (reactNode, domNode, index) => {
      const isContainer = isDomElementNode(domNode) && ['p', 'div', 'li'].includes(domNode.name);

      if (isContainer) {
        const maybeChildren = domNode.children;
        const maybeToolIndex = parseToolRefIndexFromTextPrefix(
          extractTextFromChildren(maybeChildren)
        );
        if (
          maybeToolIndex !== undefined &&
          consumedToolIndexes.has(maybeToolIndex) &&
          !groupRootIndexes.has(maybeToolIndex)
        ) {
          return null;
        }
      }

      return baseTransform
        ? baseTransform(reactNode, domNode, index)
        : (reactNode as JSX.Element | string | null);
    },
  };
  return nextOpts;
};

/** The indexes of the calls the React nodes draw as tool blocks, in the order they draw them. */
const collectToolRunIndexes = (node: ReactNode, into: number[]): void => {
  if (Array.isArray(node)) node.forEach((child) => collectToolRunIndexes(child, into));
  if (!React.isValidElement<{ children?: ReactNode; tools?: ToolBlockRenderData[] }>(node)) return;
  if (node.type === ToolRun) node.props.tools?.forEach(({ index }) => into.push(index));
  else collectToolRunIndexes(node.props.children, into);
};

type RenderedToolCalls = {
  /** The calls drawn as tool blocks, by index, in the order they are drawn. */
  indexes: number[];
  /**
   * The last top-level node index in `nodes` that draws a call, or that a run drawn before it
   * takes in and so draws nothing itself; -1 without a call.
   */
  lastNode: number;
};

/**
 * The tool calls the renderer draws for this already-parsed DOM with the message's base parser
 * options, so the reasoning, the compaction seams, and the fold of a reply's work go where its
 * calls show. Clones before drawing so in-place parser mutations never affect the caller's DOM.
 */
export const inspectRenderedToolCalls = (
  nodes: readonly ChildNode[],
  baseOpts: HTMLReactParserOptions
): RenderedToolCalls => {
  const cloned = cloneDomNodes(nodes);
  const opts = createToolTraceMarkerParserOptions(baseOpts, undefined, undefined, new Set());
  const indexes: number[] = [];
  let lastNode = -1;
  let inRun = false;
  cloned.forEach((node, nodeIndex) => {
    const count = indexes.length;
    const drawn = domToReact([node], opts);
    collectToolRunIndexes(drawn, indexes);
    if (indexes.length > count || (inRun && isDomElementNode(node) && drawn === null)) {
      lastNode = nodeIndex;
      inRun = true;
    } else if (isDomElementNode(node)) inRun = false;
  });
  return { indexes, lastNode };
};

/**
 * The marker parser options for one message, as a function that makes fresh ones for each parse
 * (they keep state while they parse). The function stays the same while the base options, whether
 * the content has markers, its tool trace, the metadata status and the markers that reasoning or
 * a compaction shows after do, so a memoized parse of a message that did not change is kept when
 * the timeline renders again, as it does for every streamed edit of another message.
 */
export const useToolTraceMarkerParserOptions = (
  baseOpts: HTMLReactParserOptions,
  content: Record<string, unknown>,
  metadataStatus?: ToolMetadataStatus,
  toolRows = true
): HtmlReactParserOptionsSource => {
  const { pastes, autoPreview } = useContext(PasteAttachmentsContext) ?? {};
  const hasMarkers = contentHasMarkerCandidate(content);
  const toolTrace = content[MINDROOM_TOOL_TRACE_KEY];
  const replyEnded = hasReplyEnded(content);
  // The markers that reasoning or a compaction shows after (withReasoning in Reasoning.tsx), where
  // a run of calls ends so that the thinking or the compaction between two calls shows between
  // them; none while none shows after a call, and runs then group as they do without them.
  // Compactions always show. As text, which stays the same while they do.
  const reasoning = useContext(ReasoningSegmentsContext);
  const splitAfterKey = reasoning
    ? [
        ...new Set([
          ...(reasoning.open ? reasoning.placement.keys() : []),
          ...reasoning.compactionsAt.keys(),
        ]),
      ]
        .filter((anchor) => anchor > 0)
        .sort((a, b) => a - b)
        .join()
    : '';
  return useMemo(() => {
    // Most messages carry no markers, and the base options keep the same identity.
    if (!hasMarkers) return baseOpts;
    const traceEvents = getToolTraceV2Events(toolTrace);
    const splitAfter = new Set(splitAfterKey ? splitAfterKey.split(',').map(Number) : []);
    return () =>
      createToolTraceMarkerParserOptions(
        baseOpts,
        traceEvents,
        metadataStatus,
        splitAfter,
        toolRows,
        replyEnded,
        pastes,
        autoPreview
      );
  }, [
    baseOpts,
    hasMarkers,
    toolTrace,
    metadataStatus,
    splitAfterKey,
    toolRows,
    replyEnded,
    pastes,
    autoPreview,
  ]);
};
