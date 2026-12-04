import type { ScopedDesktopAccess } from '../lib/desktopAccessStatus';
import { type FormEvent, useEffect, useState } from 'react';
import classNames from 'classnames';
import { Box, Button, Input, Spinner, Switch, Text, color } from 'folds';
import { useTranslation } from 'react-i18next';
import type {
  DesktopAccessSetBrowserConfigRequest,
  DesktopAccessSnapshot,
  DesktopBrowserMode,
} from '../lib/desktopBridge';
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
  accountKey: string;
  snapshot: ScopedDesktopAccess | null;
  disabled?: boolean;
  onSnapshot: (snapshot: DesktopAccessSnapshot) => void;
};

type BrowserStatusPillInfo = {
  label: string;
  tone: keyof typeof css.StatusPillTone;
};

type BusyAction = 'toggle' | 'mode' | 'cdp' | 'loopback' | 'connect' | 'disconnect';

/** Settings -> This Mac -> Browser Control: toggle, mode selector, extension setup, Local CDP URL, loopback policy, and live status. */
export function BrowserControlSection({
  accountKey,
  snapshot,
  disabled = false,
  onSnapshot,
}: BrowserControlSectionProps) {
  const { t } = useTranslation();
  const dt = useDesktopT();
  const browser = snapshot?.status?.browser;
  const configReady = snapshot?.status?.config.state === 'ready';
  const bridgeState = snapshot?.status?.bridge.state ?? 'stopped';
  const bridgeActive = bridgeState === 'observe_only' || bridgeState === 'control';
  const enabled = browser?.configured ?? false;
  const advertisedMode = browser?.mode ?? null;
  const modeSupported = advertisedMode !== null;
  const savedCdpUrl = browser?.cdp_url ?? '';
  const allowLoopbackSupported = typeof browser?.allow_loopback === 'boolean';
  const allowLoopback = browser?.allow_loopback === true;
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

  const cdpRequiredMessage = t('featureUi.desktopAccess.browserControl.cdpUrlRequired');
  const cdpInvalidMessage = t('featureUi.desktopAccess.browserControl.cdpUrlInvalid');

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

  const setBrowserConfig = (request: DesktopAccessSetBrowserConfigRequest) =>
    setDesktopBrowserConfig(request, accountKey);

  const handleToggleEnabled = (nextEnabled: boolean): void => {
    if (!modeSupported) {
      void runAction('toggle', () => setBrowserConfig({ enabled: nextEnabled }));
      return;
    }
    if (selectedMode === 'cdp') {
      if (nextEnabled) {
        const validCdpUrl = validateRequiredLocalCdpUrl();
        if (!validCdpUrl) return;
        void runAction(
          'toggle',
          () => setBrowserConfig({ enabled: true, mode: 'cdp', cdpUrl: validCdpUrl }),
          () => setPendingMode(null)
        );
        return;
      }
      if (trimmedCdpDraft !== '' && isValidLocalCdpUrl(trimmedCdpDraft)) {
        void runAction(
          'toggle',
          () => setBrowserConfig({ enabled: false, mode: 'cdp', cdpUrl: trimmedCdpDraft }),
          () => setPendingMode(null)
        );
        return;
      }
      if (effectivePendingMode === 'cdp') {
        void runAction('toggle', () =>
          setBrowserConfig({
            enabled: false,
            mode: advertisedMode ?? 'profile',
            cdpUrl: null,
          })
        );
        return;
      }
      void runAction('toggle', () =>
        setBrowserConfig({
          enabled: false,
          mode: 'cdp',
          cdpUrl: savedCdpUrl.trim() || null,
        })
      );
      return;
    }

    void runAction(
      'toggle',
      () => setBrowserConfig({ enabled: nextEnabled, mode: selectedMode, cdpUrl: null }),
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
          () => setBrowserConfig({ enabled, mode: 'cdp', cdpUrl: trimmedCdpDraft }),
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
      () => setBrowserConfig({ enabled, mode: nextMode, cdpUrl: null }),
      () => setPendingMode(null)
    );
  };

  const handleCdpSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const validCdpUrl = validateRequiredLocalCdpUrl();
    if (!validCdpUrl) return;
    void runAction(
      'cdp',
      () => setBrowserConfig({ enabled, mode: 'cdp', cdpUrl: validCdpUrl }),
      () => setPendingMode(null)
    );
  };

  const handleToggleLoopback = (nextAllowLoopback: boolean): void => {
    void runAction('loopback', () =>
      setBrowserConfig({ enabled: true, allowLoopback: nextAllowLoopback })
    );
  };

  const handleConnect = (): void => {
    void runAction('connect', () => connectDesktopBrowser(accountKey));
  };

  const handleDisconnect = (): void => {
    void runAction('disconnect', () => disconnectDesktopBrowser(accountKey));
  };

  const modeChoices: ReadonlyArray<Choice<DesktopBrowserMode>> = [
    { value: 'profile', label: t('featureUi.desktopAccess.browserControl.modeProfile') },
    { value: 'cdp', label: t('featureUi.desktopAccess.browserControl.modeCdp') },
    { value: 'extension', label: t('featureUi.desktopAccess.browserControl.modeExtension') },
  ];

  const modeDescription =
    selectedMode === 'cdp'
      ? t('featureUi.desktopAccess.browserControl.modeCdpDescription')
      : selectedMode === 'extension'
        ? t('featureUi.desktopAccess.browserControl.modeExtensionDescription')
        : t('featureUi.desktopAccess.browserControl.modeProfileDescription');

  const runtimeMissingDescription =
    selectedMode === 'extension'
      ? t('featureUi.desktopAccess.browserControl.connectionRuntimeMissingExtension')
      : selectedMode === 'cdp'
        ? t('featureUi.desktopAccess.browserControl.connectionRuntimeMissingCdp')
        : t('featureUi.desktopAccess.browserControl.connectionRuntimeMissingProfile');

  const statusPill: BrowserStatusPillInfo = runtimeMissing
    ? {
        label: t('featureUi.desktopAccess.browserControl.statusRuntimeMissing'),
        tone: 'waiting',
      }
    : connectionState === 'connected'
      ? {
          label: t('featureUi.desktopAccess.browserControl.statusConnected'),
          tone: 'active',
        }
      : enabled
        ? {
            label: t('featureUi.desktopAccess.browserControl.statusDisconnected'),
            tone: 'neutral',
          }
        : {
            label: t('featureUi.desktopAccess.browserControl.statusDisabled'),
            tone: 'neutral',
          };

  const connectionDescription = runtimeMissing
    ? runtimeMissingDescription
    : effectivePendingMode === 'cdp'
      ? t('featureUi.desktopAccess.browserControl.connectionSaveCdpFirst')
      : !enabled
        ? t('featureUi.desktopAccess.browserControl.connectionDisabled')
        : !bridgeActive
          ? t('featureUi.desktopAccess.browserControl.connectionBridgeStopped')
          : connectionState === 'connected'
            ? t('featureUi.desktopAccess.browserControl.connectionReady')
            : modeSupported && selectedMode === 'extension' && !browser?.reconnect_token_configured
              ? t('featureUi.desktopAccess.browserControl.connectionExtensionHint')
              : t('featureUi.desktopAccess.browserControl.connectionIdle');

  const enableTitle = t('featureUi.desktopAccess.browserControl.enableTitle');
  const modeTitle = t('featureUi.desktopAccess.browserControl.modeTitle');
  const cdpUrlTitle = t('featureUi.desktopAccess.browserControl.cdpUrlTitle');
  const allowLoopbackTitle = t('featureUi.desktopAccess.browserControl.allowLoopbackTitle');
  const displayError = actionError ?? browser?.last_error ?? null;

  return (
    <SettingsSection
      title={dt(
        'featureUi.desktopAccess.browserControl.accountSectionTitle',
        'Browser Control for this account'
      )}
    >
      <SettingTile
        focusId="thisMacBrowserControl"
        title={enableTitle}
        description={
          configReady
            ? t('featureUi.desktopAccess.browserControl.enableDescription')
            : t('featureUi.desktopAccess.browserControl.setupRequired')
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
        {snapshot?.status && !modeSupported && (
          <Text size="T200" priority="400" role="note">
            {t('featureUi.desktopAccess.browserControl.legacyHelperNote')}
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
          description={t('featureUi.desktopAccess.browserControl.cdpUrlDescription')}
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
                <Text size="B300">{t('featureUi.desktopAccess.browserControl.save')}</Text>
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

      {enabled && allowLoopbackSupported && (
        <SettingTile
          title={allowLoopbackTitle}
          description={t('featureUi.desktopAccess.browserControl.allowLoopbackDescription')}
          after={
            <Box alignItems="Center" gap="200">
              {busyKey === 'loopback' && <Spinner size="100" />}
              <Switch
                variant="Primary"
                aria-label={allowLoopbackTitle}
                value={allowLoopback}
                disabled={controlsDisabled}
                onChange={handleToggleLoopback}
              />
            </Box>
          }
        />
      )}

      <SettingTile
        title={t('featureUi.desktopAccess.browserControl.connectionTitle')}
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
                <Text size="B300">{t('featureUi.desktopAccess.browserControl.disconnect')}</Text>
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
                <Text size="B300">{t('featureUi.desktopAccess.browserControl.connect')}</Text>
              </Button>
            )}
          </Box>
        }
      />
    </SettingsSection>
  );
}
