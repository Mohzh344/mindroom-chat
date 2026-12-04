import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { formatWorkDuration } from '../lib/time';
import { getMxIdLocalPart } from '../matrix/matrix';
import {
  AGENT_USERNAME_PREFIX,
  isMindroomAgentUserIdForViewer,
} from '../matrix/protocol/agentIdentity';
import { getAiRunInfo } from '../matrix/protocol/aiRun';
import { getAiRunCompactModelLabel } from '../matrix/protocol/aiRunModelLabel';
import type { SilentRun } from '../matrix/protocol/silentScheduleRun';
import {
  getContentToolTraceEvents,
  toolEndedAt,
  toolStartedAt,
  toolTraceCallId,
  type ToolTraceEvent,
} from '../matrix/protocol/toolTrace';
import { formatCostUsd, getAiRunTokenParts } from '../messages/agent-run/aiRunDisplay';
import {
  extractPrimaryArg,
  extractStepDetail,
  LiveStepRow,
  normalizeToolOutput,
  StepCopyButton,
} from '../messages/agent-run/LiveStepRow';
import { DISCLOSURE_KEY_PREFIX, usePersistedDisclosure } from '../ui/manualExpansionState';
import { DashedTimelineDisclosure } from './MembershipBreak';
import * as css from './TurnBreak.css';

const DEFAULT_RUNS = 10;
const summarizeAudit = (run: SilentRun, viewerId?: string) => {
  const calls: ((ToolTraceEvent & { name: string }) | undefined)[] = [];
  const outstanding = new Map<string, number[]>();
  for (const frame of getContentToolTraceEvents(run.content) ?? []) {
    const name = frame.tool_name;
    if (typeof name !== 'string' || !name) continue;
    const id = toolTraceCallId(frame);
    const key = id && JSON.stringify([id, name]);
    let started: ToolTraceEvent | undefined;
    if (key) {
      const starts = outstanding.get(key) ?? [];
      if (frame.type === 'tool_call_started') {
        starts.push(calls.length);
        outstanding.set(key, starts);
      } else if (frame.type === 'tool_call_completed' || frame.type === undefined) {
        const index = starts.shift();
        if (index !== undefined) {
          started = calls[index];
          calls[index] = undefined;
        }
        if (!starts.length) outstanding.delete(key);
      }
    }
    calls.push({ ...started, ...frame, type: frame.type, name });
  }
  const senderLabel =
    isMindroomAgentUserIdForViewer(run.sender, viewerId) &&
    getMxIdLocalPart(run.sender) === `${AGENT_USERNAME_PREFIX}${run.agent}`
      ? `@${run.agent}`
      : run.sender;
  return {
    run,
    title: run.description ?? run.taskId,
    senderLabel,
    errors: calls.filter((call) => call?.is_error === true).length,
    calls: calls.flatMap((call, index) => (call ? [[index, call] as const] : [])),
  };
};
type Audit = ReturnType<typeof summarizeAudit>;
const started = (run: SilentRun, locale: string) =>
  new Date(run.startedAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
const duration = (run: SilentRun, locale: string) =>
  formatWorkDuration(run.endedAt - run.startedAt, locale);
const MIDDOT = ' · ';
const Dot = () => <span aria-hidden>·</span>;

function SilentRunAuditCard({
  run,
  calls,
  title,
  senderLabel,
  embedded,
  showSender = true,
}: Audit & {
  embedded?: boolean;
  showSender?: boolean;
}) {
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const info = getAiRunInfo(run.content);
  const tokens = info && getAiRunTokenParts(info)?.total;
  const metadata = [
    !embedded && started(run, locale),
    !embedded && duration(run, locale),
    info && getAiRunCompactModelLabel(info),
    tokens && t('mindroomUi.messages.compactionSeam.value.tokens', { n: tokens }),
    info?.costUsd !== undefined && formatCostUsd(info.costUsd, locale),
  ].filter(Boolean);
  return (
    <div
      className={embedded ? `${css.AuditCard} ${css.AuditInset}` : css.AuditCard}
      data-silent-run-card=""
    >
      <div className={css.AuditLine}>
        {!embedded && (
          <strong>
            <bdi>{title}</bdi>
          </strong>
        )}
        {showSender && <bdi className={css.AuditMuted}>{senderLabel}</bdi>}
        <span className={css.AuditOutcome}>
          {t(
            run.outcome === 'no_report'
              ? 'mindroomUi.messages.silentRun.noReport'
              : 'mindroomUi.messages.silentRun.suppressed'
          )}
        </span>
      </div>
      <div className={css.AuditMeta}>
        {metadata.length > 0 && (
          <>
            <bdi>{metadata.join(MIDDOT)}</bdi>
            <Dot />
          </>
        )}
        <span className={css.AuditId}>
          <bdi>
            <code>{run.taskId}</code>
          </bdi>
          <StepCopyButton text={run.taskId} copyLabel={t('roomSchedules.copyId')} />
        </span>
      </div>
      {run.prompt && (
        <div dir="auto" className={css.AuditPrompt}>
          {run.prompt}
        </div>
      )}
      {calls.length > 0 && (
        <div className={css.AuditTools}>
          {calls.map(([id, call]) => {
            const args = typeof call.args_preview === 'string' ? call.args_preview : undefined;
            return (
              <LiveStepRow
                key={id}
                state={
                  call.is_error === true
                    ? 'failed'
                    : call.type === 'tool_call_started'
                      ? 'waiting'
                      : 'done'
                }
                toolName={call.name}
                arg={extractPrimaryArg(args)}
                detailText={extractStepDetail(call.name, args)}
                startedAt={toolStartedAt(call)}
                endedAt={toolEndedAt(call)}
                output={normalizeToolOutput(call.progress)}
                result={normalizeToolOutput(call.result_preview)}
              />
            );
          })}
        </div>
      )}
      {run.truncated && (
        <div className={css.AuditMuted}>{t('mindroomUi.messages.silentRun.truncated')}</div>
      )}
    </div>
  );
}

function AuditRunRow({
  audit,
  sharedTitle,
  sharedSender,
}: {
  audit: Audit;
  sharedTitle?: string;
  sharedSender?: string;
}) {
  const { run, title, calls, errors } = audit;
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const [open, setOpen] = usePersistedDisclosure(`${DISCLOSURE_KEY_PREFIX}silent-card:${run.id}`);
  return (
    <div className={css.AuditItem}>
      <button
        type="button"
        className={css.AuditRowButton}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className={css.AuditMeta}>
          {!sharedTitle && (
            <>
              <bdi>{title}</bdi>
              <Dot />
            </>
          )}
          <bdi>{started(run, locale)}</bdi>
        </span>
        <span className={css.AuditRowStats}>
          <bdi>{duration(run, locale)}</bdi>
          {errors > 0 ? (
            <span className={css.AuditRowError}>
              {t('mindroomUi.messages.silentRun.errors', { count: errors })}
            </span>
          ) : calls.length > 0 ? (
            t('mindroomUi.backgroundJobs.tools', { count: calls.length })
          ) : null}
          <span className={css.Chevron} aria-hidden>
            {open ? '▾' : '▸'}
          </span>
        </span>
      </button>
      {open && <SilentRunAuditCard {...audit} embedded showSender={!sharedSender} />}
    </div>
  );
}

export function SilentRunBreak({
  runs,
  viewerId,
}: {
  runs: readonly SilentRun[];
  viewerId?: string;
}) {
  const { t } = useTranslation();
  const keys = useMemo(
    () => runs.map((run) => `${DISCLOSURE_KEY_PREFIX}silent-fold:${run.id}`),
    [runs]
  );
  const [open, setOpen] = usePersistedDisclosure(keys);
  const [all, setAll] = useState(false);
  const audits = useMemo(() => runs.map((run) => summarizeAudit(run, viewerId)), [runs, viewerId]);
  const count = audits.length;
  const first = audits[0];
  const only = count === 1 ? first : undefined;
  const sharedTitle =
    first && audits.every(({ title }) => title === first.title) ? first.title : undefined;
  const sharedSender =
    sharedTitle && first && audits.every(({ senderLabel }) => senderLabel === first.senderLabel)
      ? first.senderLabel
      : undefined;
  const errors = audits.reduce((total, audit) => total + audit.errors, 0);
  const label = (
    <>
      {t('mindroomUi.messages.silentRun.checks', { count })}
      {only && (
        <>
          {MIDDOT}
          <bdi>{only.run.description ?? only.senderLabel}</bdi>
        </>
      )}
    </>
  );
  return (
    <>
      <DashedTimelineDisclosure
        silent
        label={label}
        open={open}
        onToggle={() => setOpen(!open)}
        suffix={
          errors > 0 && (
            <span className={css.AuditError}>
              {MIDDOT}
              {t('mindroomUi.messages.silentRun.errors', { count: errors })}
            </span>
          )
        }
      />
      {open && (
        <div className={css.AuditPanel}>
          {only ? (
            <SilentRunAuditCard {...only} />
          ) : (
            <>
              {sharedTitle && (
                <div className={css.AuditGroupHeader}>
                  <bdi>{sharedTitle}</bdi>
                  {sharedSender && (
                    <>
                      {MIDDOT}
                      <bdi>{sharedSender}</bdi>
                    </>
                  )}
                </div>
              )}
              {audits
                .slice(all ? 0 : -DEFAULT_RUNS)
                .reverse()
                .map((audit) => (
                  <AuditRunRow
                    key={audit.run.id}
                    audit={audit}
                    sharedTitle={sharedTitle}
                    sharedSender={sharedSender}
                  />
                ))}
              {!all && count > DEFAULT_RUNS && (
                <button type="button" className={css.AuditFooter} onClick={() => setAll(true)}>
                  {t('mindroomUi.messages.silentRun.showAll', { count })}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}
