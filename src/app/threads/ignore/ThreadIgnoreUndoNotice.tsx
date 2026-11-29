import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAtomValue, useStore } from 'jotai';
import { Button, Icon, IconButton, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { unignoreThread } from '../../preferences/roamingIgnoredThreads';
import { Surface } from '../../ui/glass/GlassPrimitives';
import { coverNoticeSlotAtom, pageNoticeSlotAtom } from '../../ui/noticeSlots';
import { threadIgnoreUndoAtom } from './threadIgnoreUndo';
import * as css from './ThreadIgnoreUndoNotice.css';

const DISMISS_MS = 6_000;

export function ThreadIgnoreUndoNotice() {
  const { t } = useTranslation();
  const store = useStore();
  const notice = useAtomValue(threadIgnoreUndoAtom);
  const coverSlot = useAtomValue(coverNoticeSlotAtom);
  const pageSlot = useAtomValue(pageNoticeSlotAtom);
  const slot = coverSlot ?? pageSlot;
  const [interaction, setInteraction] = useState({ slot, hovered: false, focused: false });
  const paused = interaction.hovered || interaction.focused;
  if (interaction.slot !== slot || (!notice && paused)) {
    setInteraction({ slot, hovered: false, focused: false });
  }
  const countdown = useRef({ notice, remaining: DISMISS_MS });
  const dismiss = useCallback(() => {
    store.set(threadIgnoreUndoAtom, (current) => (current === notice ? undefined : current));
  }, [notice, store]);

  useEffect(() => {
    if (countdown.current.notice !== notice) {
      countdown.current = { notice, remaining: DISMISS_MS };
    }
    if (!notice || paused) return undefined;
    const time = countdown.current;
    const start = performance.now();
    const timer = window.setTimeout(dismiss, time.remaining);
    return () => {
      window.clearTimeout(timer);
      time.remaining = Math.max(0, time.remaining - (performance.now() - start));
    };
  }, [dismiss, notice, paused]);

  if (!notice || !slot) return null;

  return createPortal(
    <Surface
      className={css.Card}
      data-cover-notice=""
      data-thread-ignore-undo="true"
      onPointerEnter={(event) => {
        if (event.pointerType !== 'touch') setInteraction((state) => ({ ...state, hovered: true }));
      }}
      onPointerLeave={() => setInteraction((state) => ({ ...state, hovered: false }))}
      onFocus={() => setInteraction((state) => ({ ...state, focused: true }))}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setInteraction((state) => ({ ...state, focused: false }));
        }
      }}
    >
      <Icon size="200" src={Icons.EyeBlind} className={css.Control} aria-hidden="true" />
      <Text size="T300" className={css.Message}>
        {t('threadActions.ignoreUndoNotice')}
      </Text>
      <Button
        type="button"
        size="300"
        radii="300"
        fill="Soft"
        variant="Primary"
        className={css.Control}
        data-thread-ignore-undo-button="true"
        onClick={() => {
          unignoreThread(store, notice.roomId, notice.threadRootId);
          dismiss();
        }}
      >
        <Text as="span" size="B300">
          {t('sharedUi.imageTile.undo')}
        </Text>
      </Button>
      <IconButton
        type="button"
        size="300"
        radii="300"
        fill="None"
        className={css.Control}
        aria-label={t('mindroomUi.notices.dismiss')}
        onClick={dismiss}
      >
        <Icon size="100" src={Icons.Cross} aria-hidden="true" />
      </IconButton>
    </Surface>,
    slot
  );
}
