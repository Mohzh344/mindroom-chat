import type { ComponentProps } from 'react';
import classNames from 'classnames';
import { Box, Button, Icon, Icons, Spinner, Text, color } from 'folds';
import { fullAccessControlState, type ScopedDesktopAccess } from '../lib/desktopAccessStatus';
import type { DesktopAccessSnapshot } from '../lib/desktopBridge';
import type { DesktopPairingStep } from './desktopAccessController';
import {
  findPairedController,
  isControllerFullAccess,
  useDesktopT,
  type DesktopT,
  type RoomMindroomAgent,
} from './desktopAccessHelpers';
import { PermissionsRow } from './PermissionsRow';
import * as css from './desktopAccess.css';

export const desktopAccessProgressText = (
  dt: DesktopT,
  step: DesktopPairingStep,
  agent: string
): string => {
  const labels: Record<DesktopPairingStep, string> = {
    requesting_offer: dt(
      'featureUi.desktopAccess.steps.requestingOffer',
      'Contacting {{agent}}...',
      { agent }
    ),
    signing_in: dt('featureUi.desktopAccess.steps.signingIn', 'Signing in on this Mac...'),
    pairing: dt('featureUi.desktopAccess.steps.pairing', 'Pairing with {{agent}}...', { agent }),
    confirming: dt('featureUi.desktopAccess.steps.confirming', 'Confirming pairing...'),
    finishing: dt('featureUi.desktopAccess.steps.finishing', 'Activating access...'),
  };
  return labels[step];
};

const Progress = ({ message }: { message: string | null }) =>
  message && (
    <Box alignItems="Center" gap="200" role="status">
      <Spinner size="100" />
      <Text size="T200" priority="300">
        {message}
      </Text>
    </Box>
  );

type ActionProps = Pick<ComponentProps<typeof Button>, 'variant' | 'fill'> & {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pending?: boolean;
};

const Action = ({ label, pending, ...props }: ActionProps) => (
  <Button
    type="button"
    size="400"
    radii="300"
    variant="Secondary"
    fill="Soft"
    before={pending ? <Spinner size="100" /> : undefined}
    {...props}
  >
    <Text size="B400">{label}</Text>
  </Button>
);

const Warning = ({ message }: { message: string }) => (
  <div className={classNames(css.StatusBanner, css.StatusBannerTone.waiting)} role="alert">
    <Icon size="100" src={Icons.Warning} />
    <Text size="T300">{message}</Text>
  </div>
);

const Failure = ({ message }: { message: string | null }) =>
  message && (
    <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
      {message}
    </Text>
  );

const TryAgain = ({ onClick }: { onClick: () => void }) => {
  const dt = useDesktopT();
  return (
    <Action
      variant="Primary"
      label={dt('featureUi.desktopAccess.actions.tryAgain', 'Try again')}
      onClick={onClick}
    />
  );
};

export function DesktopAccessBlocked({
  message,
  loading,
  warning,
  onRetry,
  onClose,
}: {
  message: string;
  loading?: boolean;
  warning?: boolean;
  onRetry?: () => void;
  onClose: () => void;
}) {
  const dt = useDesktopT();
  return (
    <>
      <div className={css.ModalBody}>
        {loading ? (
          <Box alignItems="Center" gap="200" role="status">
            <Spinner size="200" />
            <Text size="T300">{message}</Text>
          </Box>
        ) : warning ? (
          <Warning message={message} />
        ) : (
          <Text size="T300" priority="300">
            {message}
          </Text>
        )}
      </div>
      <div className={css.ModalFooter}>
        {onRetry && <TryAgain onClick={onRetry} />}
        <Action
          onClick={onClose}
          label={
            loading
              ? dt('featureUi.desktopAccess.actions.cancel', 'Cancel')
              : dt('featureUi.desktopAccess.actions.close', 'Close')
          }
        />
      </div>
    </>
  );
}

const fullControlLabel = (dt: DesktopT, state: ReturnType<typeof fullAccessControlState>) => {
  if (state === 'active') {
    return dt('featureUi.desktopAccess.status.fullAccessActive', 'Full Access active');
  }
  if (state === 'paused') {
    return dt('featureUi.desktopAccess.status.controlPaused', 'Control paused');
  }
  return dt('featureUi.desktopAccess.settings.statusStopped', 'Stopped');
};

export function DesktopAccessAgentPicker({
  agents,
  snapshot,
  requesterId,
  ownershipError,
  onRetry,
  onChoose,
  onClose,
}: {
  agents: RoomMindroomAgent[];
  snapshot: ScopedDesktopAccess | null;
  requesterId?: string;
  ownershipError?: string;
  onRetry: () => void;
  onChoose: (agent: RoomMindroomAgent) => void;
  onClose: () => void;
}) {
  const dt = useDesktopT();
  const guiReady = snapshot?.permissions.gui_permissions_ready ?? false;
  const shellReady = Boolean(snapshot?.status?.shell.ready);
  return (
    <>
      <div className={css.ModalBody}>
        {ownershipError ? (
          <Box direction="Column" alignItems="Start" gap="200">
            <Warning message={ownershipError} />
            <TryAgain onClick={onRetry} />
          </Box>
        ) : (
          <Text size="T300" priority="300">
            {dt(
              'featureUi.desktopAccess.picker.subtitle',
              'Choose which agent in this room should connect to this Mac.'
            )}
          </Text>
        )}
        <Box direction="Column" gap="200">
          {agents.map((agent) => {
            const existing = findPairedController(snapshot, agent.userId, requesterId);
            const full = existing && isControllerFullAccess(snapshot, existing.controller_key);
            const control = existing
              ? fullAccessControlState(snapshot, existing.controller_key)
              : null;
            return (
              <button
                key={agent.userId}
                type="button"
                className={css.AgentPickerButton}
                onClick={() => onChoose(agent)}
              >
                <Box alignItems="Center" gap="200" style={{ minWidth: 0 }}>
                  {existing && (
                    <span className={classNames(css.StatusDot, css.StatusDotTone.active)} />
                  )}
                  <Box direction="Column" style={{ minWidth: 0 }}>
                    <Text size="T300" style={{ fontWeight: 600 }} truncate>
                      {agent.displayName}
                    </Text>
                    <Text size="T200" priority="300" className={css.MonospaceText} dir="ltr">
                      {agent.userId}
                    </Text>
                  </Box>
                </Box>
                {existing && (
                  <span
                    className={classNames(
                      css.StatusPill,
                      control === 'active' ? css.StatusPillTone.active : css.StatusPillTone.waiting
                    )}
                  >
                    <Text as="span" size="T200">
                      {!full
                        ? dt('featureUi.desktopAccess.status.restricted', 'Restricted')
                        : guiReady
                          ? fullControlLabel(dt, control)
                          : shellReady
                            ? dt('featureUi.desktopAccess.status.shellReady', 'Shell ready')
                            : dt(
                                'featureUi.desktopAccess.status.permissionsNeeded',
                                'Permissions needed'
                              )}
                    </Text>
                  </span>
                )}
              </button>
            );
          })}
        </Box>
      </div>
      <div className={css.ModalFooter}>
        <Action
          fill="None"
          label={dt('featureUi.desktopAccess.actions.cancel', 'Cancel')}
          onClick={onClose}
        />
      </div>
    </>
  );
}

const FullAccessDisclosure = ({
  agent,
  upgrade,
}: {
  agent: string;
  upgrade?: 'switch' | 'reconnect';
}) => {
  const dt = useDesktopT();
  return (
    <div className={css.DisclosureBox}>
      <Box direction="Column" gap="100">
        {upgrade && (
          <Text size="T200" style={{ fontWeight: 600 }}>
            {upgrade === 'reconnect'
              ? dt(
                  'featureUi.desktopAccess.consent.reconnectHeading',
                  'Reconnect required for Full Access'
                )
              : dt('featureUi.desktopAccess.consent.upgradeHeading', 'Switching to Full Access')}
          </Text>
        )}
        {upgrade === 'reconnect' && (
          <Text size="T300">
            {dt(
              'featureUi.desktopAccess.consent.reconnectDescription',
              'This connection was set up with an older version of MindRoom. Reconnect {{agent}} once to re-enable persistent Full Access.',
              { agent }
            )}
          </Text>
        )}
        <Text size="T300">
          {dt(
            'featureUi.desktopAccess.consent.fullDisclosure',
            '{{agent}} can see your screen, control every app, and run shell commands as your macOS user without asking, including after restart. Stop anytime from the menu bar.',
            { agent }
          )}
        </Text>
      </Box>
    </div>
  );
};

export function DesktopAccessManage({
  agent,
  controllerKey,
  snapshot,
  onSnapshot,
  restriction,
  needsReconnectForFull,
  progressText,
  onRetry,
  justPaired,
  busyAction,
  error,
  onDisconnect,
  onEdit,
  onUpgrade,
  onClose,
}: {
  agent: string;
  controllerKey: string;
  snapshot: ScopedDesktopAccess;
  onSnapshot: (snapshot: DesktopAccessSnapshot) => void;
  restriction?: string;
  needsReconnectForFull: boolean;
  progressText: string | null;
  onRetry?: () => void;
  justPaired: boolean;
  busyAction: 'pair' | 'update' | 'disconnect' | null;
  error: string | null;
  onDisconnect: () => void;
  onEdit: () => void;
  onUpgrade: () => void;
  onClose: () => void;
}) {
  const dt = useDesktopT();
  const isFullAccess = isControllerFullAccess(snapshot, controllerKey);
  const control = fullAccessControlState(snapshot, controllerKey);
  const guiReady = snapshot.permissions.gui_permissions_ready;
  const showActive = guiReady && (!isFullAccess || control === 'active');
  const shellReady = Boolean(snapshot.status?.shell.ready);
  const canEdit = !restriction && !justPaired;
  // The helper can publish a new pairing ID before the Full Access handshake finishes.
  const showReconnectForFull = needsReconnectForFull || busyAction === 'pair';
  const busy = busyAction !== null;
  return (
    <>
      <div className={css.ModalBody}>
        {snapshot.availability === 'available' && (
          <>
            {!isFullAccess && !guiReady && (
              <Box alignItems="Center" gap="200" wrap="Wrap">
                <span className={classNames(css.StatusPill, css.StatusPillTone.waiting)}>
                  <span className={classNames(css.StatusDot, css.StatusDotTone.waiting)} />
                  <Text as="span" size="T200">
                    {dt('featureUi.desktopAccess.status.restricted', 'Restricted')}
                  </Text>
                </span>
              </Box>
            )}
            <div
              className={classNames(
                css.StatusBanner,
                showActive ? css.StatusBannerTone.active : css.StatusBannerTone.waiting
              )}
            >
              <Icon size="100" src={showActive ? Icons.Check : Icons.Warning} />
              <Text size="T300">
                {!guiReady
                  ? shellReady
                    ? dt(
                        'featureUi.desktopAccess.banner.shellReadyWaitingPermissions',
                        'Shell ready - Waiting for macOS screen & input permissions'
                      )
                    : dt(
                        'featureUi.desktopAccess.banner.waitingPermissions',
                        'Waiting for macOS screen & input permissions'
                      )
                  : isFullAccess
                    ? fullControlLabel(dt, control)
                    : dt(
                        'featureUi.desktopAccess.banner.restrictedActive',
                        'Restricted access active on this Mac.'
                      )}
              </Text>
            </div>
          </>
        )}
        {restriction ? (
          <Box direction="Column" alignItems="Start" gap="200">
            <Warning message={restriction} />
            {onRetry && <TryAgain onClick={onRetry} />}
          </Box>
        ) : (
          <PermissionsRow snapshot={snapshot} onSnapshot={onSnapshot} />
        )}
        {canEdit && !isFullAccess && (
          <FullAccessDisclosure
            agent={agent}
            upgrade={needsReconnectForFull ? 'reconnect' : 'switch'}
          />
        )}
        <Progress message={progressText} />
        <Failure message={error} />
      </div>
      <div className={css.ModalFooter}>
        {(!justPaired || restriction) && (
          <Action
            variant="Critical"
            fill="None"
            disabled={busy}
            pending={busyAction === 'disconnect'}
            onClick={onDisconnect}
            label={dt('featureUi.desktopAccess.actions.disconnect', 'Disconnect')}
          />
        )}
        {canEdit && (
          <Action
            disabled={busy}
            onClick={onEdit}
            label={dt('featureUi.desktopAccess.actions.editLimits', 'Edit limits...')}
          />
        )}
        {canEdit && !isFullAccess && (
          <Action
            variant="Primary"
            disabled={busy}
            pending={busyAction === (showReconnectForFull ? 'pair' : 'update')}
            onClick={onUpgrade}
            label={
              showReconnectForFull
                ? dt(
                    'featureUi.desktopAccess.actions.reconnectForFull',
                    'Reconnect for Full Access'
                  )
                : dt('featureUi.desktopAccess.actions.switchToFull', 'Switch to Full Access')
            }
          />
        )}
        <Action
          variant="Primary"
          fill="Solid"
          disabled={busy}
          onClick={onClose}
          label={dt('featureUi.desktopAccess.actions.done', 'Done')}
        />
      </div>
    </>
  );
}

export function DesktopAccessConsent({
  agent,
  busy,
  progressText,
  error,
  onPair,
  onLimits,
  onClose,
}: {
  agent: string;
  busy: boolean;
  progressText: string | null;
  error: string | null;
  onPair: () => void;
  onLimits: () => void;
  onClose: () => void;
}) {
  const dt = useDesktopT();
  return (
    <>
      <div className={css.ModalBody}>
        <FullAccessDisclosure agent={agent} />
        <Progress message={progressText} />
        <Failure message={error} />
      </div>
      <div className={css.ModalFooter}>
        <Action
          fill="None"
          onClick={onClose}
          label={dt('featureUi.desktopAccess.actions.cancel', 'Cancel')}
        />
        <Action
          disabled={busy}
          onClick={onLimits}
          label={dt('featureUi.desktopAccess.actions.chooseLimits', 'Choose limits...')}
        />
        <Action
          variant="Primary"
          fill="Solid"
          disabled={busy}
          pending={busy}
          onClick={onPair}
          label={dt('featureUi.desktopAccess.actions.allowFullAccess', 'Allow Full Access')}
        />
      </div>
    </>
  );
}
