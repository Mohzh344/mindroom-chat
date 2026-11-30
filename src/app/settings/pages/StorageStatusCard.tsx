import { ProgressBar, Spinner, Text } from 'folds';
import type { TFunction } from 'i18next';
import { useAtomValue } from 'jotai';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSyncEngine } from '../../event-store/engine/engineContext';
import { prefetchSettingsAtom } from '../../event-store/engine/prefetchSettings';
import type { AccountStorageStatus } from '../../event-store/engine/roomOfflineState';
import { formatNumber } from '../../lib/localDigits';
import { SettingTile } from '../../ui/SettingTile';
import { SettingsSection } from '../../ui/settings/SettingsSection';

const STORAGE = 'featureUi.settings.storage';
const UNITS = ['bytes', 'kilobytes', 'megabytes', 'gigabytes'] as const;
const POLL_INTERVAL_MS = 3000;

const formatBytes = (bytes: number, t: TFunction, language: string) => {
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < UNITS.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const rounded = unit > 0 && size < 10 ? Math.round(size * 10) / 10 : Math.round(size);
  return t(`${STORAGE}.${UNITS[unit]!}`, { size: formatNumber(rounded, language) });
};

const backgroundStatus = (status: AccountStorageStatus | null) => {
  if (!status) return 'checking';
  if (!status.available) return 'unavailable';
  if (!status.writable) return 'readOnly';
  if (status.scope === 'current-room-only') return 'currentRoomOnly';
  if (!status.live) return 'waitingForSync';
  if (!status.connected) return 'pausedOffline';
  if (!status.unmetered) return 'pausedMetered';
  if (status.storagePaused) return 'pausedStorage';
  if (status.foregroundActive) return 'pausedForeground';
  return status.phase;
};

export function StorageStatusCard() {
  const { t, i18n } = useTranslation();
  const { offline } = useSyncEngine();
  const { cacheBudgetBytes, prefetchScope } = useAtomValue(prefetchSettingsAtom);
  const [status, setStatus] = useState<AccountStorageStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    let reading = false;
    let timer: number | undefined;
    const refresh = async () => {
      if (document.hidden || reading) return;
      reading = true;
      const next = await offline.readStorageStatus().catch(() => undefined);
      reading = false;
      if (cancelled) return;
      if (next) setStatus(next);
      if (!document.hidden) timer = window.setTimeout(() => void refresh(), POLL_INTERVAL_MS);
    };
    const onVisibilityChange = () => {
      window.clearTimeout(timer);
      void refresh();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    void refresh();
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.clearTimeout(timer);
    };
  }, [offline, cacheBudgetBytes, prefetchScope]);

  const background = backgroundStatus(status);
  const syncing =
    background === 'recent' || background === 'history' || background === 'attachments';
  const bytes = (value: number) => formatBytes(value, t, i18n.language);
  const cache = status?.available ? status : null;
  const used = cache ? cache.textBytes + cache.mediaBytes : 0;
  const max = Math.max(1, cache?.configuredBudgetBytes ?? 0);
  const usage = cache
    ? t(`${STORAGE}.usage`, { used: bytes(used), limit: bytes(cache.configuredBudgetBytes) })
    : undefined;
  const title = t(`${STORAGE}.localCache`);

  return (
    <SettingsSection>
      <SettingTile
        title={title}
        description={status?.available === false ? t(`${STORAGE}.unavailable`) : undefined}
        after={status ? usage && <Text size="T200">{usage}</Text> : <Spinner size="100" />}
      >
        {cache && (
          <>
            <ProgressBar
              size="300"
              variant={used > cache.configuredBudgetBytes ? 'Warning' : 'Secondary'}
              min={0}
              max={max}
              value={Math.min(used, max)}
              aria-label={title}
              aria-valuetext={usage}
            />
            <Text size="T200" priority="300">
              {t(`${STORAGE}.breakdown`, {
                messages: bytes(cache.textBytes),
                media: bytes(cache.mediaBytes),
              })}
            </Text>
            {cache.quotaCapped && (
              <Text size="T200" priority="300">
                {t(`${STORAGE}.quotaCapped`, { size: bytes(cache.effectiveBudgetBytes) })}
              </Text>
            )}
          </>
        )}
      </SettingTile>
      <SettingTile
        title={t(`${STORAGE}.backgroundSync`)}
        description={t(
          background === 'currentRoomOnly'
            ? 'options.prefetchScope.currentRoomOnly'
            : `${STORAGE}.${background}`
        )}
        after={syncing && <Spinner size="100" />}
      >
        {cache && cache.scope !== 'current-room-only' && cache.eligibleRooms > 0 && (
          <Text size="T200" priority="300">
            {t(`${STORAGE}.roomsCached`, { cached: cache.cachedRooms, count: cache.eligibleRooms })}
          </Text>
        )}
      </SettingTile>
    </SettingsSection>
  );
}
