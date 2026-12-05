import { useEffect, useId, useMemo, useState } from 'react';
import classNames from 'classnames';
import { Box, Button, Checkbox, Icon, Icons, Spinner, Switch, Text } from 'folds';
import {
  hasSharedFullAccessCapabilities,
  PRIMARY_SCREEN,
  type ScopedDesktopAccess,
} from '../lib/desktopAccessStatus';
import type { DesktopAccessMode, InstalledMacApp } from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import { desktopBridge } from '../lib/nativeShell';
import {
  requireDesktopAccess,
  unwrapDesktopResult,
  type DesktopAccessLimits,
} from './desktopAccessController';
import { isControllerFullAccess, useDesktopT } from './desktopAccessHelpers';
import * as css from './desktopAccess.css';

export type GuiControlChoice = 'observe' | '15m' | '1h' | 'full';
export type ShellApprovalChoice = 'ask' | '15m' | '1h' | 'until_revoked';

export type ChooseLimitsResult = {
  mode: DesktopAccessMode;
  limits: DesktopAccessLimits;
};

type ChooseLimitsFormProps = {
  agentName: string;
  agentUserId: string;
  snapshot: ScopedDesktopAccess | null;
  controllerKey?: string;
  reviewingResume?: boolean;
  busy?: boolean;
  saveDisabled?: boolean;
  error?: string | null;
  needsReconnectForFull?: boolean;
  progressText?: string | null;
  submitLabel?: string;
  onOpenBrowserSettings?: () => void;
  onRetry?: () => void;
  onSave: (result: ChooseLimitsResult) => void;
  onCancel: () => void;
};

const FIFTEEN_MINUTES = 900;
const ONE_HOUR = 3600;

const initialGuiChoice = (
  snapshot: ScopedDesktopAccess | null,
  reviewingResume: boolean,
  controllerKey?: string
): GuiControlChoice => {
  if (!controllerKey) return 'observe';
  const config = snapshot?.status?.config;
  if (
    !reviewingResume &&
    config?.state === 'ready' &&
    config.enabled &&
    config.allowed_app_ids.length === 0
  ) {
    return 'observe';
  }
  if (isControllerFullAccess(snapshot, controllerKey)) return 'full';
  const auth = snapshot?.status?.authority.controllers[controllerKey];
  if (auth?.control_available && auth.lease_remaining_seconds > 1200) return '1h';
  if (auth?.control_available && auth.lease_remaining_seconds > 0) return '15m';
  return 'observe';
};

const initialShellApproval = (
  snapshot: ScopedDesktopAccess | null,
  controllerKey?: string
): ShellApprovalChoice => {
  if (!controllerKey) return 'ask';
  if (isControllerFullAccess(snapshot, controllerKey)) return 'until_revoked';
  const shellCtrl = snapshot?.status?.shell.controllers[controllerKey];
  if (shellCtrl?.auto_approve_until_revoked) return 'until_revoked';
  if ((shellCtrl?.auto_approve_remaining_seconds ?? 0) > 1200) return '1h';
  if ((shellCtrl?.auto_approve_remaining_seconds ?? 0) > 0) return '15m';
  return 'ask';
};

const buildResult = (
  guiChoice: GuiControlChoice,
  shellApproval: ShellApprovalChoice,
  shellEnabled: boolean,
  fullScreen: boolean,
  selectedAppIds: string[],
  fileRoots: string[]
): ChooseLimitsResult => {
  const allowedAppIds = [
    ...(fullScreen || guiChoice === 'full' ? [PRIMARY_SCREEN] : []),
    ...selectedAppIds,
  ];
  if (guiChoice === 'full') {
    return {
      mode: 'full',
      limits: { allowedAppIds, fileRoots, shellEnabled: true, shellAutoApproveUntilRevoked: true },
    };
  }
  const controlDurationSeconds =
    guiChoice === '15m' ? FIFTEEN_MINUTES : guiChoice === '1h' ? ONE_HOUR : undefined;
  const shellAutoApproveSeconds =
    shellEnabled && shellApproval === '15m'
      ? FIFTEEN_MINUTES
      : shellEnabled && shellApproval === '1h'
        ? ONE_HOUR
        : undefined;
  return {
    mode: 'restricted',
    limits: {
      allowedAppIds,
      fileRoots,
      shellEnabled,
      ...(controlDurationSeconds !== undefined ? { controlDurationSeconds } : {}),
      ...(shellAutoApproveSeconds !== undefined ? { shellAutoApproveSeconds } : {}),
      ...(shellEnabled && shellApproval === 'until_revoked'
        ? { shellAutoApproveUntilRevoked: true }
        : {}),
    },
  };
};

function ChoiceGroup<V extends string>({
  label,
  value,
  options,
  disabled,
  hint,
  onChange,
}: {
  label: string;
  value: V;
  options: Array<{ value: V; label: string }>;
  disabled: boolean;
  hint?: string;
  onChange: (value: V) => void;
}) {
  return (
    <div className={css.LimitsSubsection}>
      <Text size="T200" className={css.LimitsSubsectionTitle}>
        {label}
      </Text>
      <div className={css.LimitsChoiceGrid} role="radiogroup" aria-label={label}>
        {options.map((option) => {
          const selected = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              className={classNames(css.LimitsOptionButton, selected && css.LimitsOptionSelected)}
              onClick={() => onChange(option.value)}
            >
              <Text as="span" size="T300">
                {option.label}
              </Text>
              {selected && <Icon size="100" src={Icons.Check} />}
            </button>
          );
        })}
      </div>
      {hint && (
        <Text size="T200" priority="400">
          {hint}
        </Text>
      )}
    </div>
  );
}

/** Per-agent control/shell approval limits and apps, folders & shell shared by the account. */
export function ChooseLimitsForm({
  agentName,
  agentUserId,
  snapshot,
  controllerKey,
  reviewingResume = false,
  busy = false,
  saveDisabled = false,
  error = null,
  needsReconnectForFull,
  progressText,
  submitLabel,
  onOpenBrowserSettings,
  onRetry,
  onSave,
  onCancel,
}: ChooseLimitsFormProps) {
  const dt = useDesktopT();
  const fullScreenLabelId = useId();
  const shellEnabledLabelId = useId();
  const browserSettingsNoteId = useId();
  const appIdPrefix = useId();
  const config = snapshot?.status?.config;
  const savedApps = config?.allowed_app_ids ?? [];
  const sharedCapabilitiesLocked = Object.keys(snapshot?.consent ?? {}).some(
    (key) => key !== controllerKey
  );

  const [guiChoice, setGuiChoice] = useState<GuiControlChoice>(() =>
    initialGuiChoice(snapshot, reviewingResume, controllerKey)
  );
  const [shellApproval, setShellApproval] = useState<ShellApprovalChoice>(() =>
    initialShellApproval(snapshot, controllerKey)
  );
  const [draftShellEnabled, setShellEnabled] = useState<boolean>(
    () => snapshot?.status?.config.shell_enabled ?? true
  );
  const [draftFullScreen, setFullScreen] = useState<boolean>(() =>
    savedApps.length > 0
      ? savedApps.includes(PRIMARY_SCREEN)
      : config?.state !== 'ready' || !config.enabled
  );
  const fullAccess = guiChoice === 'full';
  const enablesSharedCapabilities = fullAccess && !hasSharedFullAccessCapabilities(config);
  const shellEnabled =
    fullAccess || (sharedCapabilitiesLocked ? (config?.shell_enabled ?? false) : draftShellEnabled);
  const fullScreen =
    fullAccess || (sharedCapabilitiesLocked ? savedApps.includes(PRIMARY_SCREEN) : draftFullScreen);
  const [selectedAppIds, setSelectedAppIds] = useState<string[]>(() =>
    savedApps.filter((id) => id !== PRIMARY_SCREEN)
  );
  const [fileRoots, setFileRoots] = useState<string[]>(() => [
    ...(snapshot?.status?.config.file_roots ?? []),
  ]);
  const [installedApps, setInstalledApps] = useState<InstalledMacApp[]>([]);
  const [loadingApps, setLoadingApps] = useState(true);
  const [pickerError, setPickerError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const access = desktopBridge()?.desktopAccess;
    if (!access) {
      setLoadingApps(false);
      return undefined;
    }
    void access
      .listInstalledApps()
      .then((res) => {
        if (active) setInstalledApps(unwrapDesktopResult(res));
      })
      .catch((cause) => {
        if (active) setPickerError(errorMessage(cause));
      })
      .finally(() => {
        if (active) setLoadingApps(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const appEntries = useMemo<InstalledMacApp[]>(() => {
    const known = new Set(installedApps.map((app) => app.bundleId));
    const extras = selectedAppIds
      .filter((id) => !known.has(id))
      .map((bundleId) => ({ bundleId, name: bundleId, path: '' }));
    return [...installedApps, ...extras];
  }, [installedApps, selectedAppIds]);

  const handleGuiChange = (next: GuiControlChoice) => {
    setGuiChoice(next);
    if (next === 'full') {
      setShellEnabled(true);
      setShellApproval('until_revoked');
      setFullScreen(true);
    }
  };

  const handleShellApprovalChange = (next: ShellApprovalChoice) => {
    setShellApproval(next);
    if (guiChoice === 'full' && next !== 'until_revoked') setGuiChoice('1h');
  };

  const handleShellEnabledChange = (next: boolean) => {
    setShellEnabled(next);
    if (guiChoice === 'full' && !next) setGuiChoice('1h');
  };

  const handleFullScreenChange = (next: boolean) => {
    setFullScreen(next);
    if (!next) {
      if (selectedAppIds.length === 0) setGuiChoice('observe');
      else if (guiChoice === 'full') setGuiChoice('1h');
    }
  };

  const toggleApp = (bundleId: string) => {
    const next = selectedAppIds.includes(bundleId)
      ? selectedAppIds.filter((id) => id !== bundleId)
      : [...selectedAppIds, bundleId];
    setSelectedAppIds(next);
    if (!fullScreen && next.length === 0 && guiChoice !== 'observe') {
      setGuiChoice('observe');
    }
  };

  const addFolder = async () => {
    setPickerError(null);
    try {
      const picked = unwrapDesktopResult(await requireDesktopAccess().pickFolder());
      if (picked) setFileRoots((prev) => (prev.includes(picked) ? prev : [...prev, picked]));
    } catch (cause) {
      setPickerError(errorMessage(cause));
    }
  };

  const guiOptions: Array<{ value: GuiControlChoice; label: string }> = [
    { value: 'observe', label: dt('featureUi.desktopAccess.limits.guiObserve', 'Observe only') },
    {
      value: '15m',
      label: dt('featureUi.desktopAccess.limits.gui15m', 'Allow control for 15 min'),
    },
    {
      value: '1h',
      label: dt('featureUi.desktopAccess.limits.gui1h', 'Allow control for 1 hour'),
    },
    {
      value: 'full',
      label: dt('featureUi.desktopAccess.limits.guiFull', 'Full Access until revoked'),
    },
  ];

  const shellApprovalOptions: Array<{ value: ShellApprovalChoice; label: string }> = [
    {
      value: 'ask',
      label: dt('featureUi.desktopAccess.limits.shellAsk', 'Ask before each command'),
    },
    {
      value: '15m',
      label: dt('featureUi.desktopAccess.limits.shell15m', 'Auto-approve for 15 min'),
    },
    {
      value: '1h',
      label: dt('featureUi.desktopAccess.limits.shell1h', 'Auto-approve for 1 hour'),
    },
    {
      value: 'until_revoked',
      label: dt('featureUi.desktopAccess.limits.shellUntilRevoked', 'Auto-approve until revoked'),
    },
  ];

  const hasCapability =
    guiChoice === 'full' ||
    fullScreen ||
    selectedAppIds.length > 0 ||
    fileRoots.length > 0 ||
    shellEnabled;
  const reconnectForFull = guiChoice === 'full' && needsReconnectForFull;
  const hasStatusBanner = Boolean(progressText || error || pickerError || !hasCapability);

  return (
    <>
      <div className={css.ModalBody}>
        <div className={css.LimitsSection} data-testid="limits-per-agent-section">
          <Text size="L400" style={{ fontWeight: 600 }}>
            {dt(
              'featureUi.desktopAccess.limits.perAgentHeading',
              'Control & shell approval for {{agent}} (per-agent)',
              { agent: agentName }
            )}
          </Text>
          <Text size="T200" priority="300" className={css.MonospaceText} dir="ltr">
            {agentUserId}
          </Text>
          <ChoiceGroup
            label={dt('featureUi.desktopAccess.limits.guiLabel', 'Screen & input control')}
            value={guiChoice}
            options={guiOptions}
            disabled={busy}
            hint={
              guiChoice === 'full'
                ? reconnectForFull
                  ? dt(
                      'featureUi.desktopAccess.limits.fullReconnectNote',
                      'This connection needs a one-time reconnect before enabling persistent Full Access (full-screen control and auto-approved shell until revoked).'
                    )
                  : dt(
                      'featureUi.desktopAccess.limits.fullNote',
                      'Full Access until revoked enables full-screen control and auto-approved shell until revoked.'
                    )
                : undefined
            }
            onChange={handleGuiChange}
          />
          <ChoiceGroup
            label={dt('featureUi.desktopAccess.limits.shellApprovalLabel', 'Shell approval')}
            value={shellApproval}
            options={shellApprovalOptions}
            disabled={busy || !shellEnabled}
            hint={
              !shellEnabled
                ? dt(
                    'featureUi.desktopAccess.limits.shellDisabledHint',
                    'Turn on "Allow shell commands on this Mac" below to configure shell approval.'
                  )
                : undefined
            }
            onChange={handleShellApprovalChange}
          />
        </div>

        <div className={css.LimitsSection}>
          <Box alignItems="Center" justifyContent="SpaceBetween" gap="200" wrap="Wrap">
            <Box direction="Column" gap="100">
              <Text size="L400" style={{ fontWeight: 600 }}>
                {dt('featureUi.desktopAccess.browserControl.sectionTitle', 'Browser Control')}
              </Text>
              {config?.state === 'ready' && (
                <Text size="T200" priority="400">
                  {snapshot?.status?.browser?.configured
                    ? dt('featureUi.desktopAccess.browserControl.limitsOn', 'On for this account')
                    : dt('featureUi.desktopAccess.browserControl.limitsOff', 'Off for this account')}
                </Text>
              )}
              <Text id={browserSettingsNoteId} size="T200" priority="400">
                {onOpenBrowserSettings
                  ? dt(
                      'featureUi.desktopAccess.browserControl.limitsOpenNote',
                      'Opening Settings closes this dialog without saving limits.'
                    )
                  : dt(
                      'featureUi.desktopAccess.browserControl.limitsSetupNote',
                      'After pairing, manage browser control in Settings → This Mac.'
                    )}
              </Text>
            </Box>
            {onOpenBrowserSettings && (
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Secondary"
                fill="Soft"
                disabled={busy}
                aria-describedby={browserSettingsNoteId}
                onClick={onOpenBrowserSettings}
              >
                <Text size="B300">
                  {dt('featureUi.desktopAccess.browserControl.limitsOpenSettings', 'Open Settings')}
                </Text>
              </Button>
            )}
          </Box>
        </div>

        <div className={css.LimitsSection} data-testid="limits-shared-section">
          <Box direction="Column" gap="100">
            <Text size="L400" style={{ fontWeight: 600 }}>
              {dt(
                'featureUi.desktopAccess.limits.accountSharedHeading',
                'Shared apps, folders & shell (applies to all paired agents for this account)'
              )}
            </Text>
            {enablesSharedCapabilities ? (
              <Text size="T200" priority="400">
                {dt(
                  'featureUi.desktopAccess.limits.accountSharedFullAccessEnables',
                  'Saving Full Access turns on shell commands and full-screen access for all paired agents for this account.'
                )}
              </Text>
            ) : (
              sharedCapabilitiesLocked && (
                <Text size="T200" priority="400">
                  {dt(
                    'featureUi.desktopAccess.limits.sharedFullAccessLock',
                    'Shell and full-screen settings stay unchanged because another paired agent has Full Access. You can still set control and shell approval for this agent.'
                  )}
                </Text>
              )
            )}
          </Box>

          <div className={css.LimitsToggleGroup}>
            <div className={css.LimitsToggleRow}>
              <Text id={shellEnabledLabelId} size="T300">
                {dt(
                  'featureUi.desktopAccess.limits.allowShellOnMac',
                  'Allow shell commands on this Mac'
                )}
              </Text>
              <Switch
                variant="Primary"
                aria-labelledby={shellEnabledLabelId}
                value={shellEnabled}
                disabled={busy || sharedCapabilitiesLocked}
                onChange={handleShellEnabledChange}
              />
            </div>

            <div className={css.LimitsToggleRow}>
              <Text id={fullScreenLabelId} size="T300">
                {dt('featureUi.desktopAccess.limits.fullScreen', 'Full screen (primary-screen)')}
              </Text>
              <Switch
                variant="Primary"
                aria-labelledby={fullScreenLabelId}
                value={fullScreen}
                disabled={busy || sharedCapabilitiesLocked}
                onChange={handleFullScreenChange}
              />
            </div>
          </div>

          <div className={css.LimitsSubsection}>
            <Text size="T200" className={css.LimitsSubsectionTitle}>
              {dt('featureUi.desktopAccess.limits.installedApps', 'Allowed Mac apps')}
            </Text>
            {fullAccess ? (
              <Text size="T200" priority="400">
                {dt(
                  'featureUi.desktopAccess.limits.fullAccessAppsNote',
                  'Full Access includes every app on this Mac, except MindRoom and protected macOS apps such as Passwords and Keychain Access.'
                )}
              </Text>
            ) : loadingApps ? (
              <Box alignItems="Center" gap="200">
                <Spinner size="100" />
                <Text size="T200" priority="400">
                  {dt('featureUi.desktopAccess.limits.loadingApps', 'Loading installed apps...')}
                </Text>
              </Box>
            ) : appEntries.length === 0 ? (
              <Text size="T200" priority="400">
                {dt('featureUi.desktopAccess.limits.noAppsFound', 'No installed Mac apps found.')}
              </Text>
            ) : (
              <div className={css.ChecklistBox}>
                {appEntries.map((app, index) => {
                  const checkboxId = `${appIdPrefix}-app-${index}`;
                  return (
                    <label
                      key={app.bundleId}
                      htmlFor={checkboxId}
                      className={css.ChecklistRow}
                      data-disabled={busy || undefined}
                    >
                      <Checkbox
                        id={checkboxId}
                        variant="Primary"
                        size="200"
                        checked={selectedAppIds.includes(app.bundleId)}
                        aria-label={app.name}
                        readOnly
                        disabled={busy}
                        onClick={() => toggleApp(app.bundleId)}
                      />
                      <span className={css.ChecklistRowText}>
                        <Text as="span" size="T300" truncate>
                          {app.name}
                        </Text>
                        <Text as="span" size="T200" priority="400" truncate>
                          {app.bundleId}
                        </Text>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className={css.LimitsSubsection}>
            <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
              <Text size="T200" className={css.LimitsSubsectionTitle}>
                {dt('featureUi.desktopAccess.limits.foldersLabel', 'Read-only folders')}
              </Text>
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Secondary"
                fill="Soft"
                disabled={busy}
                onClick={() => void addFolder()}
              >
                <Text size="B300">
                  {dt('featureUi.desktopAccess.limits.addFolder', 'Add folder...')}
                </Text>
              </Button>
            </Box>
            {fileRoots.length === 0 ? (
              <Text size="T200" priority="400">
                {dt('featureUi.desktopAccess.limits.noFolders', 'No read-only folders added.')}
              </Text>
            ) : (
              <Box direction="Column" gap="100">
                {fileRoots.map((folder) => (
                  <div key={folder} className={css.FolderRow}>
                    <Text size="T200" className={classNames(css.MonospaceText, css.FolderPath)}>
                      {folder}
                    </Text>
                    <Button
                      type="button"
                      size="300"
                      radii="300"
                      variant="Secondary"
                      fill="None"
                      disabled={busy}
                      onClick={() => setFileRoots((prev) => prev.filter((item) => item !== folder))}
                    >
                      <Text size="B300">
                        {dt('featureUi.desktopAccess.limits.removeFolder', 'Remove')}
                      </Text>
                    </Button>
                  </div>
                ))}
              </Box>
            )}
          </div>
        </div>
      </div>

      {hasStatusBanner && (
        <div className={css.ModalStatusBar}>
          {progressText && (
            <Box alignItems="Center" gap="200" role="status">
              <Spinner size="100" />
              <Text size="T200" priority="300">
                {progressText}
              </Text>
            </Box>
          )}
          {error && (
            <div
              role="alert"
              className={classNames(css.StatusBanner, css.StatusBannerTone.critical)}
            >
              <Icon size="100" src={Icons.Warning} />
              <Text size="T200">{error}</Text>
            </div>
          )}
          {pickerError && (
            <div
              role="alert"
              className={classNames(css.StatusBanner, css.StatusBannerTone.critical)}
            >
              <Icon size="100" src={Icons.Warning} />
              <Text size="T200">{pickerError}</Text>
            </div>
          )}
          {!hasCapability && (
            <Text size="T200" priority="400">
              {dt(
                'featureUi.desktopAccess.limits.needCapability',
                'Enable full screen, at least one app, a folder, or shell commands.'
              )}
            </Text>
          )}
        </div>
      )}

      <div className={css.ModalFooter}>
        {onRetry && (
          <Button
            type="button"
            size="400"
            radii="300"
            variant="Secondary"
            fill="Soft"
            disabled={busy}
            onClick={onRetry}
          >
            <Text size="B400">{dt('featureUi.desktopAccess.actions.tryAgain', 'Try again')}</Text>
          </Button>
        )}
        <Button
          type="button"
          size="400"
          radii="300"
          variant="Secondary"
          fill="None"
          disabled={busy}
          onClick={onCancel}
        >
          <Text size="B400">{dt('featureUi.desktopAccess.actions.cancel', 'Cancel')}</Text>
        </Button>
        <Button
          type="button"
          size="400"
          radii="300"
          variant="Primary"
          fill="Solid"
          disabled={busy || saveDisabled || !hasCapability}
          before={busy ? <Spinner size="100" /> : undefined}
          onClick={() =>
            hasCapability &&
            onSave(
              buildResult(
                guiChoice,
                shellApproval,
                shellEnabled,
                fullScreen,
                selectedAppIds,
                fileRoots
              )
            )
          }
        >
          <Text size="B400">
            {reconnectForFull
              ? dt('featureUi.desktopAccess.actions.reconnectForFull', 'Reconnect for Full Access')
              : (submitLabel ?? dt('featureUi.desktopAccess.limits.save', 'Allow with limits'))}
          </Text>
        </Button>
      </div>
    </>
  );
}
