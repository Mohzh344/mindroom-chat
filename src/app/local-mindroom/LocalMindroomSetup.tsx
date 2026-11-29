import { useEffect, useState } from 'react';
import { Box, Button, Text, toRem } from 'folds';
import { useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useClientConfig } from '../config/useClientConfig';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getLocalMindroomConnections } from './api';
import { getWelcomeSetupFirstSeenStorageKey } from '../preferences/accountStorageKeys';
import {
  isConnectionRevoked,
  resolveProvisioningRequest,
  shouldShowWelcomeSetupPrompt,
} from './provisioning';
import { LOCAL_MINDROOM_SETTINGS_PAGE } from './settingsPage';
import { useShowLocalMindroom } from './useShowLocalMindroom';
import { settingsModalAtom } from '../navigation/settingsModal';

const SETUP_COMMAND =
  'uvx mindroom config init --provider <anthropic|codex|llama.cpp|ollama|openai|openrouter|vertexai_claude>';
const ENV_FILE = '~/.mindroom/.env';
const CREDENTIALS_COMMAND = 'codex login';
const RUN_COMMAND = 'uvx mindroom run';

const readFirstSeen = (key: string): number | undefined => {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
};

const writeFirstSeen = (key: string, value: number | undefined): void => {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
  } catch {
    // Without storage the prompt simply waits for the next start.
  }
};

/**
 * Whether to show the Local MindRoom setup steps: for an account that has Local
 * MindRoom (the deployment offers it and the account can sign in to provisioning,
 * as for the rail tab), a day after the welcome page was first seen, while no
 * Local MindRoom device is connected.
 */
const useWelcomeSetupPrompt = (): boolean => {
  const mx = useMatrixClient();
  const { sidebar } = useClientConfig();
  const offered = useShowLocalMindroom();
  const [show, setShow] = useState(false);
  const userId = mx.getSafeUserId();
  const { provisioningBaseUrl } = resolveProvisioningRequest({
    sessionHomeserverUrl: mx.getHomeserverUrl(),
    provisioningOverrideUrl: sidebar?.mindRoomProvisioningUrl,
    accessToken: mx.getAccessToken() ?? undefined,
  });

  useEffect(() => {
    if (!offered) return undefined;
    const storageKey = getWelcomeSetupFirstSeenStorageKey(userId);
    let firstSeen = readFirstSeen(storageKey);
    if (firstSeen === undefined) {
      firstSeen = Date.now();
      writeFirstSeen(storageKey, firstSeen);
    }
    let cancelled = false;
    void (async () => {
      try {
        const { access_token: openIdToken } = await mx.getOpenIdToken();
        const { connections } = await getLocalMindroomConnections(openIdToken, provisioningBaseUrl);
        if (cancelled) return;
        const active = (connections ?? []).filter((connection) => !isConnectionRevoked(connection));
        if (active.length > 0) {
          writeFirstSeen(storageKey, undefined);
          setShow(false);
          return;
        }
        setShow(
          shouldShowWelcomeSetupPrompt({ activeConnectionCount: 0, firstSeenAtMs: firstSeen })
        );
      } catch {
        if (!cancelled) setShow(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mx, userId, offered, provisioningBaseUrl]);

  return offered && show;
};

/** A full welcome card, or a compact prompt for accounts already using All Threads. */
export function LocalMindroomSetup({ compact = false }: { compact?: boolean }) {
  const show = useWelcomeSetupPrompt();
  const { t } = useTranslation();
  const setSettingsModal = useSetAtom(settingsModalAtom);
  if (!show) return null;
  if (compact) {
    return (
      <Box alignItems="Center" gap="300" wrap="Wrap">
        <Text size="T300">{t('sharedUi.welcomePage.setUpLocalMindroom')}</Text>
        <Button
          variant="Secondary"
          fill="Soft"
          size="300"
          radii="300"
          aria-label={t('sharedUi.welcomePage.openLocalMindroomSettings')}
          onClick={() => setSettingsModal({ initialPage: LOCAL_MINDROOM_SETTINGS_PAGE })}
        >
          <Text size="B300">{t('allThreads.onboarding.openSetup')}</Text>
        </Button>
      </Box>
    );
  }
  return (
    <Box direction="Column" gap="200" style={{ maxWidth: toRem(560), margin: '0 auto' }}>
      <Text size="H4">{t('sharedUi.welcomePage.setUpLocalMindroom')}</Text>
      <Text size="T300">{t('sharedUi.welcomePage.setupStep1', { command: SETUP_COMMAND })}</Text>
      <Text size="T300">
        {t('sharedUi.welcomePage.setupStep2', { envFile: ENV_FILE, command: CREDENTIALS_COMMAND })}
      </Text>
      <Text size="T300">{t('sharedUi.welcomePage.setupStep3', { command: RUN_COMMAND })}</Text>
      <Box>
        <Button
          variant="Secondary"
          fill="Soft"
          size="300"
          radii="300"
          aria-label={t('sharedUi.welcomePage.openLocalMindroomSettings')}
          onClick={() => setSettingsModal({ initialPage: LOCAL_MINDROOM_SETTINGS_PAGE })}
        >
          <Text size="B300">{t('sharedUi.welcomePage.enterPairCode')}</Text>
        </Button>
      </Box>
    </Box>
  );
}
