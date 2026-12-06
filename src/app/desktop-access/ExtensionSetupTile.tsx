import { useEffect, useRef, useState } from 'react';
import classNames from 'classnames';
import { Box, Button, Icon, Icons, Spinner, Text, color } from 'folds';
import { Trans, useTranslation } from 'react-i18next';
import type {
  DesktopAccessBrowserExtensionInstall,
  DesktopAccessExtensionPeer,
} from '../lib/desktopBridge';
import { copyToClipboard } from '../lib/dom';
import { errorMessage } from '../lib/errorMessage';
import { externalOpenProps, isDesktopApp } from '../lib/nativeShell';
import { SettingTile } from '../ui/SettingTile';
import { openBrowserExtensionDir } from './desktopAccessController';
import { useDesktopT } from './desktopAccessHelpers';
import * as css from './desktopAccess.css';

export const CHROME_WEB_STORE_URL =
  'https://chromewebstore.google.com/detail/mindroom-browser-control/fhemaejefdfpeohidegklmbpbnbbinij';

const COPIED_RESET_MS = 2000;
const BRAVE_EXTENSIONS_URL = 'brave://extensions';
const CHROME_EXTENSIONS_URL = 'chrome://extensions';
const MAC_GO_TO_FOLDER_SHORTCUT = 'Cmd+Shift+G';

type StatusPillInfo = {
  label: string;
  tone: keyof typeof css.StatusPillTone;
};

type ExtensionSetupTileProps = {
  browserExtension: DesktopAccessBrowserExtensionInstall | null;
  extensionPeer?: DesktopAccessExtensionPeer | null;
  disabled?: boolean;
};

const parseExtensionVersion = (version: string | null): bigint[] | null =>
  version && /^\d+(?:\.\d+)*$/.test(version) ? version.split('.').map(BigInt) : null;

const isExtensionVersionOutdated = (
  runningVersion: string | null,
  bundledVersion: string | null
): boolean => {
  const bundled = parseExtensionVersion(bundledVersion);
  if (!bundled) return false;
  const running = parseExtensionVersion(runningVersion);
  if (!running) return true;
  for (let index = 0; index < Math.max(running.length, bundled.length); index += 1) {
    const current = running[index] ?? 0n;
    const available = bundled[index] ?? 0n;
    if (current !== available) return current < available;
  }
  return false;
};

/** The connected peer and its attached tabs belong to the device-wide extension hub. */
function BrowserExtensionPeer({
  browserExtension,
  extensionPeer,
  title,
}: {
  browserExtension: DesktopAccessBrowserExtensionInstall | null;
  extensionPeer: DesktopAccessExtensionPeer | null;
  title: string;
}) {
  const { t } = useTranslation();
  const installed = Boolean(browserExtension?.installed);
  const syncError = browserExtension?.syncError ?? null;
  const extensionConnected = extensionPeer?.state === 'connected';
  const bundledVersion =
    extensionPeer?.bundledExtensionVersion ?? browserExtension?.bundledVersion ?? null;
  const runningVersion = extensionPeer?.extensionVersion ?? null;
  const extensionOutdated =
    extensionConnected &&
    (Boolean(extensionPeer.outdated) || isExtensionVersionOutdated(runningVersion, bundledVersion));

  const browserName =
    extensionPeer?.browserName?.trim() ||
    extensionPeer?.connectedBrowsers.find((name) => name.trim().length > 0)?.trim() ||
    null;

  const statusPill: StatusPillInfo = (() => {
    if (extensionPeer?.state === 'connected') {
      if (extensionPeer.paused) {
        return {
          label: browserName
            ? t('featureUi.desktopAccess.browserControl.extensionPeerPausedWithBrowser', {
                browser: browserName,
              })
            : t('featureUi.desktopAccess.browserControl.extensionPeerPaused'),
          tone: 'waiting',
        };
      }
      if (extensionPeer.attachedTabCount > 0) {
        return {
          label: browserName
            ? t('featureUi.desktopAccess.browserControl.extensionPeerConnectedWithBrowserTabs', {
                browser: browserName,
                count: extensionPeer.attachedTabCount,
              })
            : t('featureUi.desktopAccess.browserControl.extensionPeerConnectedTabs', {
                count: extensionPeer.attachedTabCount,
              }),
          tone: 'active',
        };
      }
      return {
        label: browserName
          ? t('featureUi.desktopAccess.browserControl.extensionPeerConnectedWithBrowser', {
              browser: browserName,
            })
          : t('featureUi.desktopAccess.browserControl.extensionPeerConnected'),
        tone: 'active',
      };
    }
    if (!installed) {
      return {
        label: t('featureUi.desktopAccess.browserControl.extensionPeerUnavailable'),
        tone: 'neutral',
      };
    }
    return {
      label: t('featureUi.desktopAccess.browserControl.extensionPeerWaiting'),
      tone: 'neutral',
    };
  })();

  return (
    <>
      <Box alignItems="Center" justifyContent="SpaceBetween" gap="200" wrap="Wrap">
        <Text size="T300">{title}</Text>
        <span
          role="status"
          className={classNames(css.StatusPill, css.StatusPillTone[statusPill.tone])}
        >
          <span className={classNames(css.StatusDot, css.StatusDotTone[statusPill.tone])} />
          <Text as="span" size="T200">
            {statusPill.label}
          </Text>
        </span>
      </Box>
      {extensionOutdated && (installed || !syncError) && (
        <div className={classNames(css.StatusBanner, css.StatusBannerTone.waiting)} role="alert">
          <Icon size="100" src={Icons.Warning} />
          <Text size="T200">
            <Trans
              i18nKey={
                runningVersion && bundledVersion && runningVersion !== bundledVersion
                  ? 'featureUi.desktopAccess.browserControl.extensionOutdatedWithVersions'
                  : 'featureUi.desktopAccess.browserControl.extensionOutdated'
              }
              values={{
                runningVersion,
                bundledVersion,
                braveUrl: BRAVE_EXTENSIONS_URL,
                chromeUrl: CHROME_EXTENSIONS_URL,
              }}
              components={{ code: <code className={css.MonospaceText} /> }}
            />
          </Text>
        </div>
      )}
    </>
  );
}

/** Chrome Web Store install and a collapsible guide for loading the bundled extension. */
export function ExtensionSetupTile({
  browserExtension,
  extensionPeer = null,
  disabled = false,
}: ExtensionSetupTileProps) {
  const { t } = useTranslation();
  const dt = useDesktopT();
  const installed = Boolean(browserExtension?.installed);
  const syncError = browserExtension?.syncError ?? null;
  const title = t('featureUi.desktopAccess.browserControl.extensionTitle');

  const [openingExtensionDir, setOpeningExtensionDir] = useState(false);
  const [extensionActionError, setExtensionActionError] = useState<string | null>(null);
  const [pathCopied, setPathCopied] = useState(false);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
      }
    },
    []
  );

  const handleOpenExtensionDir = (): void => {
    setOpeningExtensionDir(true);
    setExtensionActionError(null);
    void openBrowserExtensionDir()
      .then((result) => {
        if (!result.ok) {
          setExtensionActionError(
            result.error ?? t('featureUi.desktopAccess.browserControl.openExtensionFolderFailed')
          );
        }
      })
      .catch((cause) => {
        setExtensionActionError(errorMessage(cause));
      })
      .finally(() => {
        setOpeningExtensionDir(false);
      });
  };

  const handleCopyExtensionPath = (): void => {
    const extensionDir = browserExtension?.extensionDir;
    if (!extensionDir) return;
    setExtensionActionError(null);
    void copyToClipboard(extensionDir)
      .then((copied) => {
        if (!copied) {
          setExtensionActionError(t('featureUi.desktopAccess.browserControl.copyPathFailed'));
          return;
        }
        setPathCopied(true);
        if (copyResetTimerRef.current !== null) {
          clearTimeout(copyResetTimerRef.current);
        }
        copyResetTimerRef.current = setTimeout(() => {
          setPathCopied(false);
          copyResetTimerRef.current = null;
        }, COPIED_RESET_MS);
      })
      .catch((cause) => {
        setExtensionActionError(errorMessage(cause));
      });
  };

  const description =
    !installed && !syncError
      ? t('featureUi.desktopAccess.browserControl.extensionUpdateHelperNote')
      : t('featureUi.desktopAccess.browserControl.extensionDescription');

  return (
    <SettingTile>
      <BrowserExtensionPeer
        browserExtension={browserExtension}
        extensionPeer={extensionPeer}
        title={title}
      />
      <Text priority="300" size="T200">
        {description}
      </Text>
      <Text priority="300" size="T200">
        {dt(
          'featureUi.desktopAccess.settings.extensionOnThisMacDescription',
          'This extension status is shared by all accounts on this Mac. Each account has its own browser connection.'
        )}
      </Text>
      {!installed && syncError && (
        <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
          {syncError}
        </Text>
      )}
      {installed && (
        <div className={css.ExtensionPanelBody}>
          <Box alignItems="Center" gap="200" wrap="Wrap">
            <Button
              type="button"
              size="300"
              radii="300"
              variant="Primary"
              fill="Soft"
              disabled={disabled}
              after={<Icon size="100" src={Icons.External} aria-hidden />}
              {...externalOpenProps(CHROME_WEB_STORE_URL)}
              onClick={() => {
                if (!isDesktopApp())
                  window.open(CHROME_WEB_STORE_URL, '_blank', 'noopener,noreferrer');
              }}
            >
              <Text size="B300">
                {t('featureUi.desktopAccess.browserControl.installFromChromeWebStore')}
              </Text>
            </Button>
          </Box>
          {syncError && (
            <Text size="T200" priority="300" role="note">
              {syncError}
            </Text>
          )}
          <details className={css.ExtensionGuide}>
            <summary className={css.ExtensionGuideSummary}>
              <Text as="span" size="T200">
                {t('featureUi.desktopAccess.browserControl.extensionInstallGuideTitle')}
              </Text>
            </summary>
            <Box alignItems="Center" gap="200" wrap="Wrap" className={css.ExtensionGuideActions}>
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Secondary"
                fill="Soft"
                disabled={disabled || openingExtensionDir}
                before={openingExtensionDir ? <Spinner size="100" /> : undefined}
                onClick={handleOpenExtensionDir}
              >
                <Text size="B300">
                  {t('featureUi.desktopAccess.browserControl.openExtensionFolder')}
                </Text>
              </Button>
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Secondary"
                fill="Soft"
                disabled={disabled}
                onClick={handleCopyExtensionPath}
              >
                <Text size="B300">
                  {pathCopied
                    ? t('featureUi.desktopAccess.browserControl.copied')
                    : t('featureUi.desktopAccess.browserControl.copyPath')}
                </Text>
              </Button>
            </Box>
            {extensionActionError && (
              <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
                {extensionActionError}
              </Text>
            )}
            <ol className={css.ExtensionGuideList}>
              <li>
                <Text as="span" size="T200" priority="400">
                  <Trans
                    i18nKey="featureUi.desktopAccess.browserControl.extensionInstallStep1"
                    values={{
                      braveUrl: BRAVE_EXTENSIONS_URL,
                      chromeUrl: CHROME_EXTENSIONS_URL,
                    }}
                    components={{ code: <code className={css.MonospaceText} /> }}
                  />
                </Text>
              </li>
              <li>
                <Text as="span" size="T200" priority="400">
                  <Trans
                    i18nKey="featureUi.desktopAccess.browserControl.extensionInstallStep2"
                    components={{ strong: <strong /> }}
                  />
                </Text>
              </li>
              <li>
                <Text as="span" size="T200" priority="400">
                  <Trans
                    i18nKey="featureUi.desktopAccess.browserControl.extensionInstallStep3"
                    components={{ strong: <strong /> }}
                  />
                </Text>
              </li>
            </ol>
            <Text as="p" size="T200" priority="300" className={css.ExtensionGuideTip}>
              <Trans
                i18nKey="featureUi.desktopAccess.browserControl.extensionInstallMacTip"
                values={{ shortcut: MAC_GO_TO_FOLDER_SHORTCUT }}
                components={{ code: <code className={css.MonospaceText} /> }}
              />
            </Text>
          </details>
        </div>
      )}
    </SettingTile>
  );
}
