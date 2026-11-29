import { type FormEvent, useEffect, useState } from 'react';
import classNames from 'classnames';
import { Box, Button, Input, Spinner, Switch, Text, color } from 'folds';
import type { DesktopAccessSnapshot, DesktopBrowserMode } from '../lib/desktopBridge';
import { errorMessage } from '../lib/errorMessage';
import { SettingTile } from '../ui/SettingTile';
import { ChoiceButton, type Choice } from '../ui/settings/ChoiceButton';
import { SettingsSection } from '../ui/settings/SettingsSection';
import {
  connectDesktopBrowser,
  disconnectDesktopBrowser,
  setDesktopBrowserConfig,
} from './desktopAccessController';
import { useDesktopT } from './desktopAccessHelpers';
import * as css from './desktopAccess.css';

const CDP_URL_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);
const LOOPBACK_CDP_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const isValidLocalCdpUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return (
      CDP_URL_PROTOCOLS.has(parsed.protocol) &&
      LOOPBACK_CDP_HOSTS.has(parsed.hostname.toLowerCase()) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
};

type BrowserControlSectionProps = {
  snapshot: DesktopAccessSnapshot;
  disabled?: boolean;
  onSnapshot: (snapshot: DesktopAccessSnapshot) => void;
};

type BrowserStatusPillInfo = {
  label: string;
  tone: keyof typeof css.StatusPillTone;
};

type BusyAction = 'toggle' | 'mode' | 'cdp' | 'connect' | 'disconnect';

/** Settings -> This Mac -> Browser Control: toggle, mode selector, Local CDP URL, and live status. */
export function BrowserControlSection({
  snapshot,
  disabled = false,
  onSnapshot,
}: BrowserControlSectionProps) {
  const dt = useDesktopT();
  const browser = snapshot.status?.browser;
  const configReady = snapshot.status?.config.state === 'ready';
  const bridgeState = snapshot.status?.bridge.state ?? 'stopped';
  const bridgeActive = bridgeState === 'observe_only' || bridgeState === 'control';
  const enabled = browser?.configured ?? false;
  const advertisedMode = browser?.mode ?? null;
  const modeSupported = advertisedMode !== null;
  const savedCdpUrl = browser?.cdp_url ?? '';
  const runtimeMissing = browser?.runtime === 'missing';
  const connectionState = browser?.extension ?? (enabled ? 'disconnected' : 'disabled');

  const [busyKey, setBusyKey] = useState<BusyAction | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingMode, setPendingMode] = useState<DesktopBrowserMode | null>(null);
  const [cdpDraft, setCdpDraft] = useState(savedCdpUrl);
  const [cdpError, setCdpError] = useState<string | null>(null);

  useEffect(() => {
    setCdpDraft(savedCdpUrl);
    setCdpError(null);
  }, [savedCdpUrl]);

  const effectivePendingMode =
    modeSupported && pendingMode !== null && pendingMode !== advertisedMode ? pendingMode : null;
  const selectedMode: DesktopBrowserMode = effectivePendingMode ?? advertisedMode ?? 'profile';

  const controlsDisabled = disabled || busyKey !== null || !configReady;
  const trimmedCdpDraft = cdpDraft.trim();
  const cdpDirty = trimmedCdpDraft !== savedCdpUrl.trim();
  const cdpNeedsSave = effectivePendingMode === 'cdp' || cdpDirty;

  const cdpRequiredMessage = dt(
    'featureUi.desktopAccess.browserControl.cdpUrlRequired',
    'Enter a local loopback CDP URL (for example http://127.0.0.1:9222) to use Local CDP mode.'
  );
  const cdpInvalidMessage = dt(
    'featureUi.desktopAccess.browserControl.cdpUrlInvalid',
    'Enter a valid loopback http://, https://, ws://, or wss:// URL (localhost, 127.0.0.1, or ::1) without credentials.'
  );

  const runAction = async (
    key: BusyAction,
    fn: () => Promise<DesktopAccessSnapshot>,
    onSuccess?: () => void
  ) => {
    setBusyKey(key);
    setActionError(null);
    try {
      const next = await fn();
      onSuccess?.();
      onSnapshot(next);
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setBusyKey(null);
    }
  };

  const validateRequiredLocalCdpUrl = (): string | null => {
    if (trimmedCdpDraft === '') {
      setCdpError(cdpRequiredMessage);
      return null;
    }
    if (!isValidLocalCdpUrl(trimmedCdpDraft)) {
      setCdpError(cdpInvalidMessage);
      return null;
    }
    setCdpError(null);
    return trimmedCdpDraft;
  };

  const handleToggleEnabled = (nextEnabled: boolean): void => {
    if (!modeSupported) {
      void runAction('toggle', () => setDesktopBrowserConfig({ enabled: nextEnabled }));
      return;
    }
    if (selectedMode === 'cdp') {
      if (nextEnabled) {
        const validCdpUrl = validateRequiredLocalCdpUrl();
        if (!validCdpUrl) return;
        void runAction(
          'toggle',
          () => setDesktopBrowserConfig({ enabled: true, mode: 'cdp', cdpUrl: validCdpUrl }),
          () => setPendingMode(null)
        );
        return;
      }
      if (trimmedCdpDraft !== '' && isValidLocalCdpUrl(trimmedCdpDraft)) {
        void runAction(
          'toggle',
          () => setDesktopBrowserConfig({ enabled: false, mode: 'cdp', cdpUrl: trimmedCdpDraft }),
          () => setPendingMode(null)
        );
        return;
      }
      if (effectivePendingMode === 'cdp') {
        void runAction('toggle', () =>
          setDesktopBrowserConfig({
            enabled: false,
            mode: advertisedMode ?? 'profile',
            cdpUrl: null,
          })
        );
        return;
      }
      void runAction('toggle', () =>
        setDesktopBrowserConfig({
          enabled: false,
          mode: 'cdp',
          cdpUrl: savedCdpUrl.trim() || null,
        })
      );
      return;
    }

    void runAction(
      'toggle',
      () => setDesktopBrowserConfig({ enabled: nextEnabled, mode: selectedMode, cdpUrl: null }),
      () => setPendingMode(null)
    );
  };

  const handleModeChange = (nextMode: DesktopBrowserMode): void => {
    if (nextMode === selectedMode) return;
    setCdpError(null);
    setActionError(null);

    if (nextMode === 'cdp') {
      if (trimmedCdpDraft !== '' && isValidLocalCdpUrl(trimmedCdpDraft)) {
        void runAction(
          'mode',
          () => setDesktopBrowserConfig({ enabled, mode: 'cdp', cdpUrl: trimmedCdpDraft }),
          () => setPendingMode(null)
        );
        return;
      }
      // Reveal the Local CDP URL input before saving so mode and cdp_url are persisted together.
      setPendingMode('cdp');
      return;
    }

    if (nextMode === advertisedMode) {
      setPendingMode(null);
      return;
    }

    void runAction(
      'mode',
      () => setDesktopBrowserConfig({ enabled, mode: nextMode, cdpUrl: null }),
      () => setPendingMode(null)
    );
  };

  const handleCdpSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const validCdpUrl = validateRequiredLocalCdpUrl();
    if (!validCdpUrl) return;
    void runAction(
      'cdp',
      () => setDesktopBrowserConfig({ enabled, mode: 'cdp', cdpUrl: validCdpUrl }),
      () => setPendingMode(null)
    );
  };

  const handleConnect = (): void => {
    void runAction('connect', () => connectDesktopBrowser());
  };

  const handleDisconnect = (): void => {
    void runAction('disconnect', () => disconnectDesktopBrowser());
  };

  const modeChoices: ReadonlyArray<Choice<DesktopBrowserMode>> = [
    {
      value: 'profile',
      label: dt('featureUi.desktopAccess.browserControl.modeProfile', 'Dedicated profile'),
    },
    {
      value: 'cdp',
      label: dt('featureUi.desktopAccess.browserControl.modeCdp', 'Local CDP'),
    },
    {
      value: 'extension',
      label: dt('featureUi.desktopAccess.browserControl.modeExtension', 'Browser extension'),
    },
  ];

  const modeDescription =
    selectedMode === 'cdp'
      ? dt(
          'featureUi.desktopAccess.browserControl.modeCdpDescription',
          'Connects to a local Chromium browser with remote debugging enabled.'
        )
      : selectedMode === 'extension'
        ? dt(
            'featureUi.desktopAccess.browserControl.modeExtensionDescription',
            'Controls your existing browser through the MindRoom browser extension.'
          )
        : dt(
            'featureUi.desktopAccess.browserControl.modeProfileDescription',
            'Launches an isolated browser profile managed by the desktop helper.'
          );

  const statusPill: BrowserStatusPillInfo = runtimeMissing
    ? {
        label: dt('featureUi.desktopAccess.browserControl.statusRuntimeMissing', 'Runtime missing'),
        tone: 'waiting',
      }
    : connectionState === 'connected'
      ? {
          label: dt('featureUi.desktopAccess.browserControl.statusConnected', 'Connected'),
          tone: 'active',
        }
      : enabled
        ? {
            label: dt('featureUi.desktopAccess.browserControl.statusDisconnected', 'Disconnected'),
            tone: 'neutral',
          }
        : {
            label: dt('featureUi.desktopAccess.browserControl.statusDisabled', 'Disabled'),
            tone: 'neutral',
          };

  const connectionDescription = runtimeMissing
    ? dt(
        'featureUi.desktopAccess.browserControl.connectionRuntimeMissing',
        'Node.js (npx) is required for desktop browser automation on this Mac.'
      )
    : effectivePendingMode === 'cdp'
      ? dt(
          'featureUi.desktopAccess.browserControl.connectionSaveCdpFirst',
          'Enter and save your Local CDP URL above before connecting the browser.'
        )
      : !enabled
        ? dt(
            'featureUi.desktopAccess.browserControl.connectionDisabled',
            'Enable desktop browser control above to connect.'
          )
        : !bridgeActive
          ? dt(
              'featureUi.desktopAccess.browserControl.connectionBridgeStopped',
              'Start computer access with a paired agent before connecting the browser.'
            )
          : connectionState === 'connected'
            ? dt(
                'featureUi.desktopAccess.browserControl.connectionReady',
                'Browser automation is connected and ready for paired agents.'
              )
            : modeSupported && selectedMode === 'extension' && !browser?.reconnect_token_configured
              ? dt(
                  'featureUi.desktopAccess.browserControl.connectionExtensionHint',
                  'Browser is disconnected. Connect to attach through the browser extension.'
                )
              : dt(
                  'featureUi.desktopAccess.browserControl.connectionIdle',
                  'Browser is disconnected. Click Connect to start browser control.'
                );

  const enableTitle = dt(
    'featureUi.desktopAccess.browserControl.enableTitle',
    'Allow desktop browser control'
  );
  const modeTitle = dt('featureUi.desktopAccess.browserControl.modeTitle', 'Browser mode');
  const cdpUrlTitle = dt('featureUi.desktopAccess.browserControl.cdpUrlTitle', 'Local CDP URL');
  const displayError = actionError ?? browser?.last_error ?? null;

  return (
    <SettingsSection
      title={dt('featureUi.desktopAccess.browserControl.sectionTitle', 'Browser Control')}
    >
      <SettingTile
        focusId="thisMacBrowserControl"
        title={enableTitle}
        description={
          configReady
            ? dt(
                'featureUi.desktopAccess.browserControl.enableDescription',
                'Let paired agents browse and interact with web pages through the desktop helper.'
              )
            : dt(
                'featureUi.desktopAccess.browserControl.setupRequired',
                'Pair an agent on this Mac first to configure desktop browser control.'
              )
        }
        after={
          <Box alignItems="Center" gap="200">
            {busyKey === 'toggle' && <Spinner size="100" />}
            <Switch
              variant="Primary"
              aria-label={enableTitle}
              value={enabled}
              disabled={controlsDisabled}
              onChange={handleToggleEnabled}
            />
          </Box>
        }
      >
        {!modeSupported && (
          <Text size="T200" priority="400" role="note">
            {dt(
              'featureUi.desktopAccess.browserControl.legacyHelperNote',
              'This Desktop Helper version supports basic browser control only. Update MindRoom Desktop Helper to choose a browser mode.'
            )}
          </Text>
        )}
        {displayError && (
          <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
            {displayError}
          </Text>
        )}
      </SettingTile>

      {modeSupported && (
        <SettingTile
          title={modeTitle}
          description={modeDescription}
          after={
            <Box alignItems="Center" gap="200">
              {busyKey === 'mode' && <Spinner size="100" />}
              <ChoiceButton
                label={modeTitle}
                value={selectedMode}
                choices={modeChoices}
                disabled={controlsDisabled}
                onChoose={handleModeChange}
              />
            </Box>
          }
        />
      )}

      {modeSupported && selectedMode === 'cdp' && (
        <SettingTile
          title={cdpUrlTitle}
          description={dt(
            'featureUi.desktopAccess.browserControl.cdpUrlDescription',
            'Required for Local CDP mode. Enter a loopback debugging endpoint such as http://127.0.0.1:9222, then click Save.'
          )}
        >
          <Box as="form" direction="Column" gap="100" onSubmit={handleCdpSubmit}>
            <Box gap="200" alignItems="Center">
              <Box grow="Yes" direction="Column">
                <Input
                  name="desktopBrowserCdpUrl"
                  aria-label={cdpUrlTitle}
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="http://127.0.0.1:9222"
                  value={cdpDraft}
                  disabled={controlsDisabled}
                  onChange={(event) => {
                    setCdpDraft(event.currentTarget.value);
                    setCdpError(null);
                  }}
                  variant="Background"
                  size="300"
                  radii="300"
                />
              </Box>
              <Button
                type="submit"
                size="300"
                radii="300"
                variant="Primary"
                fill="Soft"
                disabled={controlsDisabled || !cdpNeedsSave}
                before={busyKey === 'cdp' ? <Spinner size="100" /> : undefined}
              >
                <Text size="B300">{dt('featureUi.desktopAccess.browserControl.save', 'Save')}</Text>
              </Button>
            </Box>
            {cdpError && (
              <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
                {cdpError}
              </Text>
            )}
          </Box>
        </SettingTile>
      )}

      <SettingTile
        title={dt('featureUi.desktopAccess.browserControl.connectionTitle', 'Browser connection')}
        description={connectionDescription}
        after={
          <Box alignItems="Center" gap="200" wrap="Wrap">
            <span className={classNames(css.StatusPill, css.StatusPillTone[statusPill.tone])}>
              <span className={classNames(css.StatusDot, css.StatusDotTone[statusPill.tone])} />
              <Text as="span" size="T200">
                {statusPill.label}
              </Text>
            </span>
            {connectionState === 'connected' ? (
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Secondary"
                fill="Soft"
                disabled={disabled || busyKey !== null || !bridgeActive}
                before={busyKey === 'disconnect' ? <Spinner size="100" /> : undefined}
                onClick={handleDisconnect}
              >
                <Text size="B300">
                  {dt('featureUi.desktopAccess.browserControl.disconnect', 'Disconnect')}
                </Text>
              </Button>
            ) : (
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Primary"
                fill="Soft"
                disabled={
                  disabled ||
                  busyKey !== null ||
                  !configReady ||
                  !enabled ||
                  !bridgeActive ||
                  runtimeMissing ||
                  effectivePendingMode !== null
                }
                before={busyKey === 'connect' ? <Spinner size="100" /> : undefined}
                onClick={handleConnect}
              >
                <Text size="B300">
                  {dt('featureUi.desktopAccess.browserControl.connect', 'Connect')}
                </Text>
              </Button>
            )}
          </Box>
        }
      />
    </SettingsSection>
  );
}
