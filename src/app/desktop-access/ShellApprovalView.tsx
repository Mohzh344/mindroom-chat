import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { Box, Button, Icon, Icons, Spinner, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type {
  DesktopAccessControllerConfig,
  DesktopAccessShellPending,
  DesktopAccessSnapshot,
} from '../lib/desktopBridge';
import {
  selectAccountSnapshot,
  selectPendingShellApproval,
  type AccountShellApproval,
} from '../lib/desktopAccessStatus';
import { errorMessage } from '../lib/errorMessage';
import { desktopBridge } from '../lib/nativeShell';
import { unwrapDesktopResult } from './desktopAccessController';
import {
  countShellCommandSize,
  getNonAsciiCommandLines,
  hasNonAsciiChars,
  tokenizeShellDisplay,
  type ShellDisplayToken,
} from './desktopAccessHelpers';
import { ShellTokens } from './ShellTokens';
import * as css from './desktopAccess.css';

const ARMING_DELAY_MS = 1000;
const COUNTDOWN_TICK_MS = 100;
const AUTO_APPROVE_15_MIN_SECONDS = 900;

const resolveControllerUserId = (
  { controller_key }: DesktopAccessShellPending,
  controllers: readonly DesktopAccessControllerConfig[]
): string | undefined =>
  controllers.find((controller) => controller.controller_key === controller_key)?.user_id;

const getShellWarningKey = (
  hasEscaped: boolean,
  hasNonAscii: boolean
): 'warningBoth' | 'warningEscaped' | 'warningNonAscii' | undefined => {
  if (hasEscaped && hasNonAscii) return 'warningBoth';
  if (hasEscaped) return 'warningEscaped';
  return hasNonAscii ? 'warningNonAscii' : undefined;
};

type ShellPreviewLine = { lineNumber: number; tokens: ShellDisplayToken[] };

const ShellCodePreview = memo(function ShellCodePreview({
  lines,
  testId,
}: {
  lines: ShellPreviewLine[];
  testId?: string;
}) {
  return (
    <pre dir="ltr" className={css.ShellNumberedCommandBox} data-testid={testId}>
      {lines.map(({ lineNumber, tokens }, index) => (
        <Fragment key={lineNumber}>
          <span className={css.ShellLineNumber} aria-hidden="true" data-line={lineNumber} />
          <span className={css.ShellLineContent}>
            <ShellTokens tokens={tokens} />
            {index < lines.length - 1 ? '\n' : null}
          </span>
        </Fragment>
      ))}
    </pre>
  );
});

const useShellApprovalT = () =>
  useTranslation('translation', { keyPrefix: 'featureUi.desktopAccess.shellApproval' }).t;

/** Floating non-focus-stealing window view for approving or denying a pending shell command. */
export function ShellApprovalView() {
  const t = useShellApprovalT();
  const [snapshot, setSnapshot] = useState<DesktopAccessSnapshot | null>(null);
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

  const pending = selectPendingShellApproval(snapshot);
  const controllers =
    selectAccountSnapshot(snapshot, pending?.account_key ?? null)?.status.config.controllers ?? [];
  const controllerUserId = pending ? resolveControllerUserId(pending, controllers) : undefined;
  const approvalKey = pending
    ? JSON.stringify([pending.account_key, pending.approval_id, controllerUserId])
    : null;

  const submitDecision = async (approved: boolean, autoApproveSeconds?: number) => {
    const approval = desktopBridge()?.shellApproval;
    if (!approval || !pending || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const request = {
        approvalId: pending.approval_id,
        approved,
        ...(autoApproveSeconds !== undefined ? { autoApproveSeconds } : {}),
      };
      const next = unwrapDesktopResult(await approval.decideShell(request, pending.account_key));
      setSnapshot(next);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className={css.ShellApprovalRoot}>
      <div className={css.ShellApprovalCard} role="main">
        <div className={css.ShellApprovalHeader}>
          <Icon size="200" src={Icons.Terminal} />
          <Text as="h1" size="H5" truncate>
            {t('title')}
          </Text>
        </div>
        {pending ? (
          <ShellApprovalPending
            key={approvalKey}
            pending={pending}
            controllerUserId={controllerUserId}
            submitting={submitting}
            error={error}
            submitDecision={submitDecision}
          />
        ) : (
          <Box grow="Yes" alignItems="Center" justifyContent="Center">
            <Text size="T300" priority="300">
              {t('empty')}
            </Text>
          </Box>
        )}
      </div>
    </div>
  );
}

function ShellApprovalPending({
  pending: {
    command,
    cwd,
    agent_name: agent = '',
    requester_id: requester = '',
    account_user_id: accountUserId = '',
    account_homeserver: accountHomeserver = '',
  },
  controllerUserId,
  submitting,
  error,
  submitDecision,
}: {
  pending: AccountShellApproval;
  controllerUserId: string | undefined;
  submitting: boolean;
  error: string | null;
  submitDecision: (approved: boolean, autoApproveSeconds?: number) => Promise<void>;
}) {
  const t = useShellApprovalT();
  const { t: tShared } = useTranslation();
  const accountLabel = tShared('settings.nav.account');
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const scrollHintRef = useRef<HTMLDivElement>(null);
  const [fitsWithoutScroll, setFitsWithoutScroll] = useState(false);
  const [scrolledToBottom, setScrolledToBottom] = useState(false);
  const [remainingMs, setRemainingMs] = useState(ARMING_DELAY_MS);
  const [isArmed, setIsArmed] = useState(false);
  const hasReviewedTail = fitsWithoutScroll || scrolledToBottom;
  const canApprove = Boolean(controllerUserId) && isArmed && hasReviewedTail;
  const countdownText = `${(remainingMs / 1000).toFixed(1)}s`;

  const { characters, lines, commandLines, asciiLines, metadata, warningKey } = useMemo(() => {
    const size = countShellCommandSize(command);
    const displayLines = command.split('\n').map((text, index) => ({
      lineNumber: index + 1,
      ...tokenizeShellDisplay(text, { preserveNewlines: true }),
    }));
    const metadataField = (
      label: 'cwdLabel' | 'agentLabel' | 'requesterLabel' | 'controllerLabel' | 'account',
      raw: string
    ) => ({
      label,
      ...tokenizeShellDisplay(raw),
      asciiTokens: hasNonAsciiChars(raw)
        ? tokenizeShellDisplay(raw, { asciiOnly: true }).tokens
        : null,
    });
    const fields = [
      metadataField('cwdLabel', cwd),
      metadataField('agentLabel', agent),
      metadataField('requesterLabel', requester),
      metadataField('controllerLabel', controllerUserId ?? ''),
      metadataField(
        'account',
        accountHomeserver ? `${accountUserId} (${accountHomeserver})` : accountUserId
      ),
    ] as const;
    const asciiCommandLines = getNonAsciiCommandLines(command).map(({ lineNumber, text }) => ({
      lineNumber,
      tokens: tokenizeShellDisplay(text, { preserveNewlines: true, asciiOnly: true }).tokens,
    }));
    return {
      ...size,
      commandLines: displayLines,
      asciiLines: asciiCommandLines,
      metadata: fields,
      warningKey: getShellWarningKey(
        displayLines.some((line) => line.hasWarningEscape) ||
          fields.some((field) => field.hasWarningEscape),
        asciiCommandLines.length > 0 || fields.some((field) => field.asciiTokens !== null)
      ),
    };
  }, [command, cwd, agent, requester, controllerUserId, accountUserId, accountHomeserver]);
  const [cwdDisplay, agentDisplay, requesterDisplay, controllerDisplay, accountDisplay] = metadata;

  useLayoutEffect(() => {
    const el = bodyRef.current;
    const content = contentRef.current;
    if (!el || !content) return undefined;
    const measureScroll = () => {
      if (document.visibilityState === 'hidden') {
        setFitsWithoutScroll(false);
        return;
      }
      const { clientHeight, scrollHeight } = el;
      const hasLayout = clientHeight > 0 || scrollHeight === 0;
      // The hint includes its own bottom spacing. It must not create the overflow it warns about.
      const hintHeight = scrollHintRef.current?.offsetHeight ?? 0;
      setFitsWithoutScroll(hasLayout && scrollHeight <= clientHeight + hintHeight + 2);
    };
    measureScroll();
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measureScroll);
    observer?.observe(el);
    observer?.observe(content);
    window.addEventListener('resize', measureScroll);
    document.addEventListener('visibilitychange', measureScroll);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measureScroll);
      document.removeEventListener('visibilitychange', measureScroll);
    };
  }, []);

  useEffect(() => {
    let armed = false;
    let stopArming: (() => void) | undefined;
    const syncArming = () => {
      if (armed) return;
      if (document.visibilityState === 'hidden') {
        stopArming?.();
        stopArming = undefined;
        setRemainingMs(ARMING_DELAY_MS);
        return;
      }
      if (stopArming) return;
      const deadline = Date.now() + ARMING_DELAY_MS;
      const interval = setInterval(
        () => setRemainingMs(Math.max(0, deadline - Date.now())),
        COUNTDOWN_TICK_MS
      );
      const timeout = setTimeout(() => {
        clearInterval(interval);
        stopArming = undefined;
        // The timeout and a queued visibilitychange event can arrive in either order.
        armed = document.visibilityState !== 'hidden';
        setIsArmed(armed);
        setRemainingMs(armed ? 0 : ARMING_DELAY_MS);
      }, ARMING_DELAY_MS);
      stopArming = () => {
        clearInterval(interval);
        clearTimeout(timeout);
      };
    };
    document.addEventListener('visibilitychange', syncArming);
    syncArming();
    return () => {
      document.removeEventListener('visibilitychange', syncArming);
      stopArming?.();
    };
  }, []);

  const decide = (approved: boolean, autoApproveSeconds?: number) => {
    if (approved && !canApprove) return;
    void submitDecision(approved, autoApproveSeconds);
  };

  return (
    <>
      <div
        className={css.ShellApprovalBody}
        ref={bodyRef}
        role="region"
        aria-label={t('commandLabel')}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users must be able to scroll the preview.
        tabIndex={0}
        data-testid="shell-approval-body"
        onScroll={({ currentTarget: el }) => {
          if (
            document.visibilityState !== 'hidden' &&
            el.scrollHeight > el.clientHeight + 2 &&
            el.scrollTop + el.clientHeight >= el.scrollHeight - 2
          )
            setScrolledToBottom(true);
        }}
      >
        <div ref={contentRef} className={css.ShellApprovalBodyContent}>
          {accountUserId && (
            <Text size="T200" priority="300">
              {accountLabel}
              {': '}
              <code
                dir="ltr"
                className={classNames(css.MonospaceText, css.ShellIsolatedText)}
                data-testid="shell-approval-account-id"
              >
                <ShellTokens tokens={accountDisplay.tokens} />
              </code>
            </Text>
          )}
          {(agent || requester) && (
            <Text
              size="T200"
              priority="300"
              dir="ltr"
              className={css.ShellIsolatedText}
              data-testid="shell-approval-actor"
            >
              <ShellTokens tokens={agentDisplay.tokens} />
              {agent && requester ? ' · ' : null}
              <ShellTokens tokens={requesterDisplay.tokens} />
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
              <ShellTokens tokens={controllerDisplay.tokens} />
            </Text>
          )}
          <Text size="T200" priority="300">
            {t('cwdLabel')}
            {': '}
            <code
              dir="ltr"
              className={classNames(css.MonospaceText, css.ShellIsolatedText)}
              data-testid="shell-approval-cwd"
            >
              <ShellTokens tokens={cwdDisplay.tokens} />
            </code>
          </Text>
          <ShellCodePreview lines={commandLines} testId="shell-approval-command" />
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
          {warningKey && warningKey !== 'warningEscaped' && (
            <Box direction="Column" gap="200" data-testid="shell-approval-ascii-fields">
              {asciiLines.length > 0 && (
                <Box direction="Column" gap="100">
                  <Text size="T200" priority="300">
                    {t(asciiLines.length < lines ? 'commandNonAsciiLinesLabel' : 'commandLabel')}
                  </Text>
                  <ShellCodePreview lines={asciiLines} />
                </Box>
              )}
              {metadata.map(
                ({ label, asciiTokens }) =>
                  asciiTokens && (
                    <Box key={label} direction="Column" gap="100">
                      <Text size="T200" priority="300">
                        {label === 'account' ? accountLabel : t(label)}
                      </Text>
                      <pre dir="ltr" className={css.ShellCommandBox}>
                        <ShellTokens tokens={asciiTokens} />
                      </pre>
                    </Box>
                  )
              )}
            </Box>
          )}
        </div>
      </div>
      <div className={css.ShellApprovalFooter} data-testid="shell-approval-footer">
        {error && (
          <Text size="T200" role="alert" className={css.ShellFooterError}>
            {error}
          </Text>
        )}
        {!hasReviewedTail && (
          <Box
            alignItems="Center"
            gap="200"
            className={css.ShellApprovalScrollHint}
            ref={scrollHintRef}
            data-testid="shell-approval-scroll-hint"
          >
            <Icon size="100" src={Icons.Warning} />
            <Text size="T200">{t('scrollToApprove')}</Text>
          </Box>
        )}
        <Box alignItems="Center" justifyContent="End" gap="200" wrap="Wrap">
          <Button
            type="button"
            size="300"
            radii="300"
            variant="Critical"
            fill="Soft"
            disabled={submitting}
            onClick={() => decide(false)}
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
            onClick={() => decide(true, AUTO_APPROVE_15_MIN_SECONDS)}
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
            onClick={() => decide(true)}
          >
            <Text size="B300">
              {isArmed ? t('approveOnce') : t('approveOnceCountdown', { seconds: countdownText })}
            </Text>
          </Button>
        </Box>
      </div>
    </>
  );
}
