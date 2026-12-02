import {
  FormEventHandler,
  ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Button, Spinner, Text, color } from 'folds';
import type { UIAuthCallback } from 'matrix-js-sdk';
import type { ImportRoomKeyProgressData } from 'matrix-js-sdk/lib/crypto-api';
import { PasswordInput } from '../../ui/PasswordInput';
import { ErrorDetail } from '../../ui/ErrorDetail';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useAlive } from '../../lib/hooks/useAlive';
import { AsyncStatus, useAsyncCallback } from '../../lib/hooks/useAsyncCallback';
import { progressPercent } from '../devices/KeyBackupTile';
import { AuthenticationCancelled, useAuthenticatedAction } from '../uia/useAuthenticatedAction';
import { isCrossSigningMismatch, repairCrossSigning } from './repairCrossSigning';
import { keyFromRecoveryInput } from './recoveryInput';
import type { DefaultSecretStorageKey } from './recoveryState';
import { unlockWithRecoveryKey } from './unlockWithRecoveryKey';
import { useRecoveryFailureText } from './useRecoveryFailureText';

const KEY = 'sharedUi.recoveryPassword';

/** Where the restore of the backed up room keys stands once the device is unlocked. */
type Restore =
  { phase: 'running'; progress?: ImportRoomKeyProgressData } | { phase: 'done' | 'failed' };

type StatusProps = { tone: 'Success' | 'Critical'; children: ReactNode; detailOf?: unknown };

function Status({ tone, children, detailOf }: StatusProps) {
  return (
    <Text
      size="T200"
      role={tone === 'Critical' ? 'alert' : 'status'}
      style={{ color: color[tone].Main }}
    >
      <b>{children}</b>
      <ErrorDetail error={detailOf} />
    </Text>
  );
}

type RecoveryUnlockProps = {
  secretStorageKey: DefaultSecretStorageKey;
  /** Offered to an account that has a recovery key but no recovery password. */
  onSetPassword?: () => void;
  /** Called when an unlock attempt starts, so a parent keeps this form on screen until it ends. */
  onUnlockStarted?: () => void;
  /** Called when an unlock or repair attempt fails, so a parent no longer holds the form for it. */
  onUnlockFailed?: () => void;
  /** Called once the device is unlocked, before the restore starts (not after unmounting). */
  onUnlocked?: () => void;
};

/**
 * One field for the recovery password or the recovery key. Unlocking verifies this device and
 * then restores the backed up room keys; a restore that fails leaves the device unlocked.
 */
export function RecoveryUnlock({
  secretStorageKey,
  onSetPassword,
  onUnlockStarted,
  onUnlockFailed,
  onUnlocked,
}: RecoveryUnlockProps) {
  const { keyId, keyContent, hasPassphrase } = secretStorageKey;
  const { t } = useTranslation();
  const client = useMatrixClient();
  const alive = useAlive();
  const inputId = useId();
  const [restore, setRestore] = useState<Restore>();
  const describeFailure = useRecoveryFailureText();
  // Keep a key only for a verified mismatch with the current recovery key ID.
  const repairKey = useRef<{ keyId: string; key: Uint8Array }>(undefined);
  useEffect(() => {
    repairKey.current = undefined;
  }, [keyId]);
  // Publishing a new identity asks for the account password (or SSO) when the server wants it.
  const { run, prompt } = useAuthenticatedAction();
  const authUploadDeviceSigningKeys = useCallback<UIAuthCallback<void>>(
    (makeRequest) => run((auth) => makeRequest(auth ?? null)),
    [run]
  );

  const restoreMessages = useCallback(async () => {
    const crypto = client.getCrypto();
    if (!crypto) return;
    try {
      // An account without a usable backup has nothing to restore, which is not a failure.
      if (!(await crypto.getActiveSessionBackupVersion())) return;
      if (alive()) setRestore({ phase: 'running' });
      await crypto.restoreKeyBackup({
        progressCallback: (progress) => alive() && setRestore({ phase: 'running', progress }),
      });
      if (alive()) setRestore({ phase: 'done' });
    } catch {
      if (alive()) setRestore({ phase: 'failed' });
    }
  }, [client, alive]);

  const [unlockState, unlock] = useAsyncCallback(
    useCallback(
      async (input: string) => {
        repairKey.current = undefined;
        const key = await keyFromRecoveryInput(input, keyContent);
        try {
          await unlockWithRecoveryKey(client, keyId, key);
        } catch (error) {
          if (isCrossSigningMismatch(error)) repairKey.current = { keyId, key };
          throw error;
        }
      },
      [client, keyId, keyContent]
    )
  );

  const [repairState, repair] = useAsyncCallback(
    useCallback(async () => {
      const pending = repairKey.current;
      if (pending?.keyId !== keyId) throw new Error('No recovery key to repair with');
      await repairCrossSigning(client, keyId, pending.key, authUploadDeviceSigningKeys);
      repairKey.current = undefined;
    }, [client, keyId, authUploadDeviceSigningKeys])
  );

  const loading =
    unlockState.status === AsyncStatus.Loading || repairState.status === AsyncStatus.Loading;
  const repaired = repairState.status === AsyncStatus.Success;
  const mismatchError =
    unlockState.status === AsyncStatus.Error && isCrossSigningMismatch(unlockState.error);
  const mismatch = mismatchError && repairKey.current?.keyId === keyId;

  /** After an unlock or a repair: the parent learns it, and the history is restored. */
  const finishUnlock = () => {
    // The restore runs even when the form is gone by now; its state updates are guarded.
    if (alive()) onUnlocked?.();
    return restoreMessages();
  };

  const startRepair = () => {
    if (loading) return;
    onUnlockStarted?.();
    repair()
      .then(finishUnlock)
      .catch(() => onUnlockFailed?.());
  };

  const submit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    const field = new FormData(evt.currentTarget).get('recoveryInput');
    const value = typeof field === 'string' ? field.trim() : '';
    if (!value || loading) return;
    onUnlockStarted?.();
    unlock(value)
      .then(finishUnlock)
      .catch(() => onUnlockFailed?.());
  };

  if (unlockState.status === AsyncStatus.Success || repaired) {
    return (
      <Box direction="Column" gap="200">
        <Status tone="Success">{t(`${KEY}.deviceVerified`)}</Status>
        {repaired && <Text size="T200">{t(`${KEY}.repaired`)}</Text>}
        {restore?.phase === 'running' && (
          <Box alignItems="Center" gap="200">
            <Spinner size="100" variant="Secondary" />
            <Text size="T200">
              {t(`${KEY}.restoring`, {
                progress: restore.progress ? progressPercent(restore.progress) : 0,
              })}
            </Text>
          </Box>
        )}
        {restore?.phase === 'done' && <Status tone="Success">{t(`${KEY}.restored`)}</Status>}
        {restore?.phase === 'failed' && (
          <Status tone="Critical">{t(`${KEY}.restoreFailed`)}</Status>
        )}
        {!hasPassphrase && onSetPassword && (
          <Button type="button" variant="Secondary" fill="Soft" onClick={onSetPassword}>
            <Text as="span" size="B400">
              {t(`${KEY}.setPassword`)}
            </Text>
          </Button>
        )}
      </Box>
    );
  }

  const failure =
    unlockState.status === AsyncStatus.Error && !mismatchError
      ? describeFailure(unlockState.error)
      : undefined;
  const repairFailure =
    repairState.status === AsyncStatus.Error
      ? repairState.error instanceof AuthenticationCancelled
        ? { text: t(`${KEY}.repairCancelled`), detailOf: undefined }
        : describeFailure(repairState.error)
      : undefined;

  return (
    <>
      <Box as="form" direction="Column" gap="300" onSubmit={submit}>
        <Box direction="Column" gap="100">
          <Text as="label" htmlFor={inputId} size="L400">
            {t(hasPassphrase ? `${KEY}.passwordLabel` : `${KEY}.keyLabel`)}
          </Text>
          <PasswordInput
            id={inputId}
            name="recoveryInput"
            size="400"
            variant="Background"
            outlined
            required
            autoFocus
            autoComplete="off"
            readOnly={loading}
          />
          {failure && (
            <Status tone="Critical" detailOf={failure.detailOf}>
              {failure.text}
            </Status>
          )}
        </Box>
        {mismatch && (
          <Box direction="Column" gap="200">
            <Text size="T200">{t(`${KEY}.repairIntro`)}</Text>
            <Button
              type="button"
              variant="Warning"
              fill="Solid"
              disabled={loading}
              before={
                repairState.status === AsyncStatus.Loading ? (
                  <Spinner size="200" variant="Warning" fill="Solid" />
                ) : undefined
              }
              onClick={startRepair}
            >
              <Text as="span" size="B400">
                {t(`${KEY}.repairButton`)}
              </Text>
            </Button>
            {repairFailure && (
              <Status tone="Critical" detailOf={repairFailure.detailOf}>
                {repairFailure.text}
              </Status>
            )}
          </Box>
        )}
        <Button
          type="submit"
          variant="Primary"
          disabled={loading}
          before={loading ? <Spinner size="200" variant="Primary" fill="Solid" /> : undefined}
        >
          <Text as="span" size="B400">
            {t(`${KEY}.unlock`)}
          </Text>
        </Button>
      </Box>
      {/* Outside the form: the prompt holds a form of its own. */}
      {prompt}
    </>
  );
}
