import { useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useAtom, useAtomValue, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Box, Button, Icon, Icons, Text, config } from 'folds';
import { Dialog, IconButton } from '../../ui/glass/GlassPrimitives';
import { IconTooltip } from '../../ui/IconTooltip';
import { ModalLayer } from '../../ui/ModalLayer';
import { coverNoticeSlotAtom, pageNoticeSlotAtom } from '../../ui/noticeSlots';
import { formatClockDurationMs } from '../../lib/time';
import { localizeVoiceErrorMessage } from '../voice/voiceErrorMessage';
import { DiscardCaptureDialog } from './DiscardCaptureDialog';
import {
  discardLiveCapture,
  liveCaptureAtom,
  liveCaptureCapsulesShownAtom,
  liveCaptureErrorAtom,
  shouldConfirmCaptureDiscard,
  type LiveCapture,
  type LiveCaptureSession,
} from './liveCapture';
import * as css from './LiveCaptureIndicator.css';

const subscribeToNothing = () => () => undefined;

type LiveCapturePhase = ReturnType<LiveCaptureSession['getSnapshot']>['phase'];

const useLiveCaptureStatus = (session: LiveCaptureSession | undefined) => {
  const subscribe = session?.subscribe ?? subscribeToNothing;
  const getPhase = (): LiveCapturePhase => session?.getSnapshot().phase ?? 'idle';
  const getRecovered = (): boolean => {
    const snap = session?.getSnapshot();
    return Boolean(snap && 'recovered' in snap && snap.recovered);
  };
  const phase = useSyncExternalStore(subscribe, getPhase, getPhase);
  const recovered = useSyncExternalStore(subscribe, getRecovered, getRecovered);
  return { phase, recovered };
};

const captureTextKeys = (
  kind: LiveCapture['kind'],
  phase: LiveCapturePhase,
  recovered: boolean
) => {
  if (kind === 'voice') {
    if (phase === 'requesting') return ['mindroomUi.voice.statusStarting'] as const;
    if (phase === 'paused') {
      return ['mindroomUi.voice.statusPaused', 'composer.voiceIndicator.paused'] as const;
    }
    return ['mindroomUi.voice.statusActive', 'composer.voiceIndicator.recording'] as const;
  }
  if (phase === 'requesting') return ['composer.dictation.statusStarting'] as const;
  if (phase === 'finishing') return ['composer.dictation.indicator.finishing'] as const;
  if (phase === 'failed') return ['composer.dictation.indicator.failed'] as const;
  if (phase === 'paused') {
    return recovered
      ? (['composer.dictation.statusRecovered', 'composer.dictation.indicator.recovered'] as const)
      : (['composer.dictation.statusPaused', 'composer.dictation.indicator.paused'] as const);
  }
  return ['composer.dictation.statusListening', 'composer.dictation.indicator.recording'] as const;
};

function LiveCapturePill({
  capture,
  labelKey,
  paused,
  onDiscard,
}: {
  capture: LiveCapture;
  labelKey: ReturnType<typeof captureTextKeys>[number];
  paused: boolean;
  onDiscard: () => void;
}) {
  const { t } = useTranslation();
  const getTime = () => formatClockDurationMs(capture.session.getSnapshot().elapsedMs);
  const time = useSyncExternalStore(capture.session.subscribe, getTime, getTime);
  const discardLabel =
    capture.kind === 'dictation'
      ? t('composer.dictation.discardDictation')
      : t('mindroomUi.voice.discardRecording');

  return (
    // `data-cover-notice`: it moves into what covers the page (sidebar/PhoneNavDrawer.tsx).
    <div
      className={css.Pill}
      aria-live="off"
      data-testid={
        capture.kind === 'voice' ? 'live-voice-recording-indicator' : 'live-dictation-indicator'
      }
      data-capture-kind={capture.kind}
      data-cover-notice=""
    >
      <span className={css.Dot({ paused })} aria-hidden />
      <Text className={css.Label} size="B300">
        {t(labelKey, { time })}
      </Text>
      <IconTooltip label={discardLabel} position="Bottom">
        {(triggerRef) => (
          <IconButton
            ref={triggerRef}
            variant="SurfaceVariant"
            size="300"
            radii="Pill"
            onClick={onDiscard}
            aria-label={discardLabel}
          >
            <Icon src={Icons.Delete} size="50" />
          </IconButton>
        )}
      </IconTooltip>
    </div>
  );
}

/**
 * The account's live capture (voice recording or dictation) where no composer shows it (the
 * Threads page, settings, a phone's room list): a pill with its time and a Discard button. It
 * has no Send, because a capture has no destination until Finish or Send is pressed in a
 * composer. It shows in the app's notice places (`ui/noticeSlots.tsx`): the one inside what
 * covers the page (a large dialog, a phone's members sheet or drawer), where the keyboard still
 * reaches it, else the page's. Mounted once in the signed-in shell, it also shows why a capture
 * could not complete, once for every composer.
 */
export function LiveCaptureIndicator() {
  const { t } = useTranslation();
  const store = useStore();
  const capture = useAtomValue(liveCaptureAtom);
  const { phase, recovered } = useLiveCaptureStatus(capture?.session);
  const capsulesShown = useAtomValue(liveCaptureCapsulesShownAtom);
  const [error, setError] = useAtom(liveCaptureErrorAtom);
  // The capture whose Discard was pressed here, kept until confirmation finishes deleting it.
  const [discarding, setDiscarding] = useState<LiveCapture>();
  const coverSlot = useAtomValue(coverNoticeSlotAtom);
  const pageSlot = useAtomValue(pageNoticeSlotAtom);
  const slot = coverSlot ?? pageSlot;
  const shown = capture !== undefined && capsulesShown === 0 && slot !== null;
  const paused = phase === 'paused' || phase === 'finishing' || phase === 'failed';
  const [statusKey, labelKey = statusKey] = capture
    ? captureTextKeys(capture.kind, phase, recovered)
    : [];

  const errorTitle =
    error?.kind === 'dictation'
      ? t('composer.dictation.errorTitle')
      : t('mindroomUi.voice.voiceRecorderDialog.voiceRecordingError');

  return (
    <>
      {/* A modal layer, so OK answers over a bottom sheet or the command palette too. */}
      <ModalLayer open={error !== undefined} onClose={() => setError(undefined)}>
        <Dialog variant="Surface" role="dialog" aria-modal="true" aria-label={errorTitle}>
          <Box direction="Column" gap="300" style={{ padding: config.space.S400, maxWidth: 360 }}>
            <Text size="H5">{errorTitle}</Text>
            <Text size="T300">{localizeVoiceErrorMessage(t, error?.message)}</Text>
            <Box justifyContent="End" gap="200">
              <Button
                variant="Primary"
                onClick={() => setError(undefined)}
                fill="Soft"
                outlined
                radii="300"
              >
                {t('mindroomUi.voice.voiceRecorderDialog.ok')}
              </Button>
            </Box>
          </Box>
        </Dialog>
      </ModalLayer>
      <DiscardCaptureDialog
        kind={discarding?.kind ?? capture?.kind ?? 'voice'}
        open={capture !== undefined && discarding?.session === capture.session}
        onCancel={() => setDiscarding(undefined)}
        onDiscard={() =>
          discardLiveCapture(store, discarding?.session).finally(() => setDiscarding(undefined))
        }
      />
      {/* Announce state once even when several capsules show it. Timers are never live. */}
      <span className={css.Announcement} role="status">
        {statusKey && t(statusKey)}
      </span>
      {shown &&
        labelKey &&
        createPortal(
          <LiveCapturePill
            capture={capture}
            labelKey={labelKey}
            paused={paused}
            onDiscard={() => {
              if (shouldConfirmCaptureDiscard(capture.session.getSnapshot().elapsedMs)) {
                setDiscarding(capture);
              } else {
                void discardLiveCapture(store, capture.session);
              }
            }}
          />,
          slot
        )}
    </>
  );
}
