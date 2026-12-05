import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Button, Spinner, Text } from 'folds';
import { SettingTile } from '../../ui/SettingTile';
import { SettingsSection } from '../../ui/settings/SettingsSection';
import { SettingsPageFrame, type SettingsPageProps } from '../../ui/settings/SettingsPageFrame';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  getWatchStatus,
  isNativeWatchAvailable,
  onWatchSignedIn,
  onWatchStatusChanged,
  sendWatchCredentials,
  sendWatchSecrets,
  sendWatchServerConfig,
  signOutWatch,
  type WatchDevice,
  type WatchStatus,
} from '../../native/nativeWatch';
import { AuthenticationCancelled, useAuthenticatedAction } from '../uia/useAuthenticatedAction';
import { connectWatch, verifyWatch } from './connectWatch';
import { buildWatchServerConfig } from './watchServerConfig';

const W = 'featureUi.watch';

/**
 * The accounts this app sent a watch a login token for, until the watch reports in: only a sign-in
 * this iPhone started gets verified and the account's secrets. Kept outside the component, so a
 * report that arrives while Settings was closed (the plugin keeps it) still counts when it reopens.
 */
const pendingConnects = new Set<string>();

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

type Step =
  | { kind: 'idle' }
  | { kind: 'connecting' }
  /** `until`: when the login token the watch got runs out. */
  | { kind: 'waiting'; until: number }
  | { kind: 'verifying' }
  /** `retry`: verifying did not finish, so Verify is offered again. */
  | { kind: 'message'; text: string; retry?: boolean };

/** Hooks up the watch: mints its login, verifies its device when it reports in, disconnects it. */
function WatchSettingsSection() {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const userId = mx.getSafeUserId();
  const computers = useLatestRef(useOptionalClientConfig()?.mindroom?.computers);
  const { run, prompt } = useAuthenticatedAction();
  const [status, setStatus] = useState<WatchStatus>();
  const [step, setStep] = useState<Step>({ kind: 'idle' });

  /** Whether the account has cross-signed the connected watch; a watch it has not gets Verify. */
  const [crossSigned, setCrossSigned] = useState<boolean>();
  /**
   * The device `verify` cross-signed from this page. This device hears of its own signature only
   * when the homeserver announces it, a sync later, so its record still says unsigned until then.
   */
  const [signedDeviceId, setSignedDeviceId] = useState<string>();
  const mounted = useRef(true);

  const refresh = useCallback(() => getWatchStatus().then(setStatus), []);
  // Pairing includes the initial config; resend the latest config here and after verification.
  const sendConfig = useCallback(
    () =>
      sendWatchServerConfig(buildWatchServerConfig(userId, computers.current)).catch(
        () => undefined
      ),
    [computers, userId]
  );

  useEffect(() => {
    mounted.current = true;
    let alive = true;
    let stop: (() => void) | undefined;
    const checkStatus = () => {
      if (alive) void refresh().catch(() => undefined);
    };
    void onWatchStatusChanged(checkStatus).then((remove) => {
      if (alive) stop = remove;
      else remove();
      checkStatus();
    }, checkStatus);
    // The person may have installed the watch app, or paired a watch, while the app was in the back.
    const onVisible = () => {
      if (document.visibilityState === 'visible') checkStatus();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      stop?.();
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  const device = status?.device?.userId === userId ? status.device : undefined;
  const deviceId = device?.deviceId;

  useEffect(() => {
    setCrossSigned(undefined);
    if (!deviceId) return undefined;
    let alive = true;
    void mx
      .getCrypto()
      ?.getDeviceVerificationStatus(mx.getSafeUserId(), deviceId)
      .then((verification) => {
        if (alive) setCrossSigned(!!verification?.crossSigningVerified);
      });
    return () => {
      alive = false;
    };
  }, [mx, deviceId]);

  /** Cross-signs the watch's device and sends it the account's secrets. */
  const verify = useCallback(
    async (watch: WatchDevice) => {
      setStep({ kind: 'verifying' });
      let result: Awaited<ReturnType<typeof verifyWatch>>;
      try {
        result = await verifyWatch(mx, watch, sendWatchSecrets);
      } catch (error) {
        if (mounted.current)
          setStep({ kind: 'message', text: t(`${W}.failed`, { reason: describeError(error) }) });
        return;
      }
      if (mounted.current && (result === 'verified' || result === 'no-backup')) void sendConfig();
      if (!mounted.current) return;
      await refresh();
      if (result === 'no-cross-signing') {
        setStep({ kind: 'message', text: t(`${W}.noCrossSigning`) });
        return;
      }
      if (result !== 'timeout') setSignedDeviceId(watch.deviceId);
      if (result === 'verified') setStep({ kind: 'idle' });
      else if (result === 'no-backup')
        setStep({ kind: 'message', text: t(`${W}.noBackup`), retry: true });
      else setStep({ kind: 'message', text: t(`${W}.timeout`), retry: true });
    },
    [mx, refresh, sendConfig, t]
  );

  useEffect(() => {
    let stop: (() => void) | undefined;
    let alive = true;
    void onWatchSignedIn((signedIn: WatchDevice) => {
      if (!alive || signedIn.userId !== mx.getSafeUserId() || !pendingConnects.has(signedIn.userId))
        return;
      pendingConnects.delete(signedIn.userId);
      void verify(signedIn);
    }).then((remove) => {
      if (alive) stop = remove;
      else remove();
    });
    return () => {
      alive = false;
      stop?.();
    };
  }, [mx, verify]);

  // The watch can sign in only until its login token runs out: Connect is offered again then.
  const waitingUntil = step.kind === 'waiting' ? step.until : undefined;
  useEffect(() => {
    if (waitingUntil === undefined) return undefined;
    const timer = window.setTimeout(
      () => setStep({ kind: 'idle' }),
      Math.max(0, waitingUntil - Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [waitingUntil]);

  const connect = async () => {
    setStep({ kind: 'connecting' });
    const result = await connectWatch(
      mx,
      sendWatchCredentials,
      run,
      buildWatchServerConfig(userId, computers.current)
    );
    if (result.kind === 'sent') {
      pendingConnects.add(userId);
      setStep({ kind: 'waiting', until: result.expiresAt });
      // The config may have changed while the person finished interactive auth.
      void sendConfig();
    } else if (result.kind === 'cancelled') setStep({ kind: 'idle' });
    else if (result.kind === 'unsupported')
      setStep({ kind: 'message', text: t(`${W}.unsupported`) });
    else setStep({ kind: 'message', text: t(`${W}.failed`, { reason: result.reason }) });
  };

  /**
   * Signs the watch's device out on the server too, so a lost or unpaired watch, which never reads
   * the sign-out message, keeps no session (it holds the account's cross-signing and backup keys).
   */
  const disconnect = async (deviceId: string) => {
    try {
      await run((auth) => mx.deleteMultipleDevices([deviceId], auth));
    } catch (error) {
      if (error instanceof AuthenticationCancelled) return;
      setStep({ kind: 'message', text: t(`${W}.failed`, { reason: describeError(error) }) });
      return;
    }
    await signOutWatch();
    setStep({ kind: 'idle' });
    await refresh();
  };

  if (!status) return null;

  let description = t(`${W}.notConnected`);
  if (!status.paired) description = t(`${W}.noWatch`);
  else if (!status.installed) description = t(`${W}.notInstalled`);
  else if (step.kind === 'connecting') description = t(`${W}.connecting`);
  else if (step.kind === 'waiting') description = t(`${W}.waiting`);
  else if (step.kind === 'verifying') description = t(`${W}.verifying`);
  else if (step.kind === 'message') description = step.text;
  else if (deviceId) description = t(`${W}.connected`, { deviceId });

  const busy = step.kind === 'connecting' || step.kind === 'waiting' || step.kind === 'verifying';
  let action = null;
  // A remembered watch can always be disconnected: its device is deleted on the server even when the
  // watch is unpaired or gone.
  if (device) {
    action = (
      <Box gap="200">
        {((crossSigned === false && signedDeviceId !== deviceId) ||
          (step.kind === 'message' && step.retry)) && (
          <Button
            size="300"
            radii="300"
            variant="Primary"
            fill="Soft"
            disabled={busy}
            before={busy ? <Spinner size="50" variant="Primary" /> : undefined}
            onClick={() => void verify(device)}
          >
            <Text size="B300">{t(`${W}.verify`)}</Text>
          </Button>
        )}
        <Button
          size="300"
          radii="300"
          variant="Secondary"
          fill="Soft"
          onClick={() => void disconnect(device.deviceId)}
        >
          <Text size="B300">{t(`${W}.disconnect`)}</Text>
        </Button>
      </Box>
    );
  } else if (status.paired && status.installed) {
    action = (
      <Button
        size="300"
        radii="300"
        variant="Primary"
        fill="Soft"
        disabled={busy}
        before={busy ? <Spinner size="50" variant="Primary" /> : undefined}
        onClick={() => void connect()}
      >
        <Text size="B300">{t(`${W}.connect`)}</Text>
      </Button>
    );
  }

  return (
    <SettingsSection>
      <SettingTile
        focusId="appleWatch"
        title={t(`${W}.description`)}
        description={description}
        after={action}
      />
      {prompt}
    </SettingsSection>
  );
}

/** Settings → Apple Watch on the iOS app: connect an Apple Watch as a device of this account. */
export function AppleWatch({ requestClose }: SettingsPageProps) {
  const { t } = useTranslation();
  return (
    <SettingsPageFrame title={t(`${W}.title`)} requestClose={requestClose}>
      {isNativeWatchAvailable() && <WatchSettingsSection />}
    </SettingsPageFrame>
  );
}
