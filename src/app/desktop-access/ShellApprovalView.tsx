import { Fragment, useCallback, useEffect, useState } from 'react';
import classNames from 'classnames';
import { Box, Button, Icon, Icons, Spinner, Text, color } from 'folds';
import { useTranslation } from 'react-i18next';
import type {
  DesktopAccessControllerConfig,
  DesktopAccessShellPending,
  DesktopAccessSnapshot,
} from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import { desktopBridge } from '../lib/nativeShell';
import { unwrapDesktopResult } from './desktopAccessController';
import {
  countShellCommandSize,
  escapeShellAscii,
  escapeShellDisplay,
  hasNonAsciiChars,
} from './desktopAccessHelpers';
import * as css from './desktopAccess.css';

export { escapeShellDisplay };

const ARMING_DELAY_MS = 1000;
const COUNTDOWN_TICK_MS = 100;
const AUTO_APPROVE_15_MIN_SECONDS = 900;

type ArmingState = {
  approvalKey: string | null;
  remainingMs: number;
  armedApprovalKey: string | null;
};

const resolveControllerUserId = (
  { controller_key, agent_name, requester_id }: DesktopAccessShellPending,
  controllers: readonly DesktopAccessControllerConfig[]
): string | undefined => {
  if (controller_key !== undefined)
    return controllers.find((controller) => controller.controller_key === controller_key)?.user_id;
  // Legacy helpers omit controller_key. Never choose between multiple matching installations.
  if (controllers.length === 1) return controllers[0]?.user_id;
  if (!agent_name || !requester_id) return undefined;
  const matches = controllers.filter(
    (controller) =>
      controller.allowed_agent_names.includes(agent_name) &&
      controller.allowed_requester_ids.includes(requester_id)
  );
  return matches.length === 1 ? matches[0]?.user_id : undefined;
};

const getShellWarningKey = (hasEscaped: boolean, hasNonAscii: boolean) => {
  if (hasEscaped && hasNonAscii) return 'warningBoth';
  if (hasEscaped) return 'warningEscaped';
  return hasNonAscii ? 'warningNonAscii' : undefined;
};

function ShellCodePreview({
  text,
  numbered = true,
  testId,
}: {
  text: string;
  numbered?: boolean;
  testId?: string;
}) {
  const lines = numbered ? text.split('\n') : undefined;
  return (
    <pre
      dir="ltr"
      className={numbered ? css.ShellNumberedCommandBox : css.ShellCommandBox}
      data-testid={testId}
    >
      {lines?.map((line, index) => (
        <Fragment key={index}>
          <span className={css.ShellLineNumber} aria-hidden="true" data-line={index + 1} />
          <span className={css.ShellLineContent}>
            {index < lines.length - 1 ? `${line}\n` : line}
          </span>
        </Fragment>
      )) ?? text}
    </pre>
  );
}

/** Floating non-focus-stealing window view for approving or denying a pending shell command. */
export function ShellApprovalView() {
  const { t } = useTranslation('translation', {
    keyPrefix: 'featureUi.desktopAccess.shellApproval',
  });
  const [snapshot, setSnapshot] = useState<DesktopAccessSnapshot | null>(null);
  const [arming, setArming] = useState<ArmingState>({
    approvalKey: null,
    remainingMs: ARMING_DELAY_MS,
    armedApprovalKey: null,
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const approval = desktopBridge()?.shellApproval;
    if (!approval) return;
    try {
      setSnapshot(unwrapDesktopResult(await approval.status()));
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const bridge = desktopBridge();
    return bridge?.onShellEvent((event) => {
      if (event.type === 'desktop-access-status') void refresh();
    });
  }, [refresh]);

  const pending = snapshot?.status?.shell.pending ?? null;
  const controllers = snapshot?.status?.config.controllers ?? [];
  const controllerUserId = pending ? resolveControllerUserId(pending, controllers) : undefined;
  const approvalKey = pending
    ? pending.approval_id ||
      JSON.stringify([
        pending.controller_key ?? '',
        pending.command_id,
        pending.command,
        pending.cwd,
        pending.requester_id ?? '',
        pending.agent_name ?? '',
        pending.expires_at_ms !== undefined ? String(pending.expires_at_ms) : '',
      ])
    : null;

  useEffect(() => {
    if (approvalKey === null) {
      setArming({ approvalKey: null, remainingMs: ARMING_DELAY_MS, armedApprovalKey: null });
      return undefined;
    }
    const deadline = Date.now() + ARMING_DELAY_MS;
    setArming({ approvalKey, remainingMs: ARMING_DELAY_MS, armedApprovalKey: null });
    setError(null);

    const interval = setInterval(() => {
      const remaining = Math.max(0, deadline - Date.now());
      setArming((prev) =>
        prev.approvalKey === approvalKey ? { ...prev, remainingMs: remaining } : prev
      );
    }, COUNTDOWN_TICK_MS);
    const done = setTimeout(() => {
      setArming({ approvalKey, remainingMs: 0, armedApprovalKey: approvalKey });
      clearInterval(interval);
    }, ARMING_DELAY_MS);

    return () => {
      clearInterval(interval);
      clearTimeout(done);
    };
  }, [approvalKey]);

  const isArmed =
    approvalKey !== null && arming.armedApprovalKey === approvalKey && arming.remainingMs === 0;
  const canApprove = Boolean(controllerUserId) && isArmed;
  const effectiveRemainingMs =
    approvalKey !== null && arming.approvalKey === approvalKey
      ? arming.remainingMs
      : ARMING_DELAY_MS;
  const countdownText = `${(effectiveRemainingMs / 1000).toFixed(1)}s`;

  const decide = async (approved: boolean, autoApproveSeconds?: number) => {
    const approval = desktopBridge()?.shellApproval;
    if (!approval || !pending || submitting) return;
    if (approved && !canApprove) return;
    setSubmitting(true);
    setError(null);
    try {
      const next = unwrapDesktopResult(
        await approval.decideShell({
          commandId: pending.command_id,
          ...(pending.approval_id ? { approvalId: pending.approval_id } : {}),
          approved,
          ...(autoApproveSeconds !== undefined ? { autoApproveSeconds } : {}),
        })
      );
      setSnapshot(next);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const command = pending?.command ?? '';
  const cwd = pending?.cwd ?? '';
  const agent = pending?.agent_name ?? '';
  const requester = pending?.requester_id ?? '';
  const controller = controllerUserId ?? '';
  const displayController = escapeShellDisplay(controller);
  const displayCommand = escapeShellDisplay(command, { preserveNewlines: true });
  const displayCwd = escapeShellDisplay(cwd);
  const displayAgent = escapeShellDisplay(agent);
  const displayRequester = escapeShellDisplay(requester);
  const actor = [displayAgent, displayRequester].filter(Boolean).join(' · ');
  const fields = [
    ['commandLabel', command, displayCommand, true],
    ['cwdLabel', cwd, displayCwd, false],
    ['agentLabel', agent, displayAgent, false],
    ['requesterLabel', requester, displayRequester, false],
    ['controllerLabel', controller, displayController, false],
  ] as const;
  const hasEscaped = fields.some(([, raw, display]) => raw !== display);
  const nonAsciiFields = fields.flatMap(([label, raw, , preserveNewlines]) =>
    hasNonAsciiChars(raw) ? [[label, raw, preserveNewlines] as const] : []
  );
  const hasNonAscii = nonAsciiFields.length > 0;
  const warningKey = getShellWarningKey(hasEscaped, hasNonAscii);
  const { characters, lines } = countShellCommandSize(command);

  // A new request starts at the top, even if the previous one was scrolled to its buttons.
  return (
    <div key={approvalKey} className={css.ShellApprovalRoot}>
      <div className={css.ShellApprovalCard} role="main">
        <div className={css.ShellApprovalHeader}>
          <Box alignItems="Center" gap="200" style={{ minWidth: 0 }}>
            <Icon size="200" src={Icons.Terminal} />
            <Text as="h1" size="H5">
              {t('title')}
            </Text>
          </Box>
          {actor && (
            <Text
              size="T200"
              priority="300"
              dir="ltr"
              className={css.ShellIsolatedText}
              data-testid="shell-approval-actor"
            >
              {actor}
            </Text>
          )}
          {controllerUserId && (
            <Text
              size="T200"
              priority="300"
              dir="ltr"
              className={classNames(css.MonospaceText, css.ShellIsolatedText)}
              data-testid="shell-approval-controller-id"
            >
              {displayController}
            </Text>
          )}
        </div>

        {!pending ? (
          <Box grow="Yes" alignItems="Center" justifyContent="Center">
            <Text size="T300" priority="300">
              {t('empty')}
            </Text>
          </Box>
        ) : (
          <>
            <Box direction="Column" gap="100" grow="Yes">
              <Text size="T200" priority="300">
                {t('cwdLabel')}
                {': '}
                <code
                  dir="ltr"
                  className={classNames(css.MonospaceText, css.ShellIsolatedText)}
                  data-testid="shell-approval-cwd"
                >
                  {displayCwd}
                </code>
              </Text>
              <ShellCodePreview text={displayCommand} testId="shell-approval-command" />
            </Box>

            <Text size="T200" priority="300" data-testid="shell-approval-size">
              {t('sizeNotice', {
                characters: t('characters', { count: characters }),
                lines: t('lines', { count: lines }),
              })}
            </Text>
            {!controllerUserId && (
              <div
                className={classNames(css.StatusBanner, css.StatusBannerTone.waiting)}
                role="alert"
              >
                <Icon size="100" src={Icons.Warning} />
                <Text size="T200">{t('unidentifiedController')}</Text>
              </div>
            )}
            {warningKey && (
              <div
                className={classNames(css.StatusBanner, css.StatusBannerTone.waiting)}
                data-testid="shell-approval-warning"
              >
                <Icon size="100" src={Icons.Warning} />
                <Text size="T200">{t(warningKey)}</Text>
              </div>
            )}
            {hasNonAscii && (
              <Box direction="Column" gap="200" data-testid="shell-approval-ascii-fields">
                {nonAsciiFields.map(([label, raw, preserveNewlines]) => (
                  <Box key={label} direction="Column" gap="100">
                    <Text size="T200" priority="300">
                      {t(label)}
                    </Text>
                    <ShellCodePreview
                      text={escapeShellAscii(raw, { preserveNewlines })}
                      numbered={preserveNewlines}
                    />
                  </Box>
                ))}
              </Box>
            )}

            {error && (
              <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
                {error}
              </Text>
            )}

            <Box alignItems="Center" justifyContent="End" gap="200" wrap="Wrap">
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Critical"
                fill="Soft"
                disabled={submitting}
                onClick={() => void decide(false)}
              >
                <Text size="B300">{t('deny')}</Text>
              </Button>
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Secondary"
                fill="Soft"
                disabled={!canApprove || submitting}
                onClick={() => void decide(true, AUTO_APPROVE_15_MIN_SECONDS)}
              >
                <Text size="B300">
                  {isArmed
                    ? t('autoApprove15m')
                    : t('autoApprove15mCountdown', { seconds: countdownText })}
                </Text>
              </Button>
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Primary"
                fill="Solid"
                disabled={!canApprove || submitting}
                before={submitting ? <Spinner size="100" /> : undefined}
                onClick={() => void decide(true)}
              >
                <Text size="B300">
                  {isArmed
                    ? t('approveOnce')
                    : t('approveOnceCountdown', { seconds: countdownText })}
                </Text>
              </Button>
            </Box>
          </>
        )}
      </div>
    </div>
  );
}
