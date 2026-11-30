import { useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useAtomValue, useStore } from 'jotai';
import { Button, Icon, IconButton, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { unignoreThread } from '../../preferences/roamingIgnoredThreads';
import { Surface } from '../../ui/glass/GlassPrimitives';
import { coverNoticeSlotAtom, pageNoticeSlotAtom } from '../../ui/noticeSlots';
import { useNoticeCountdown } from '../../ui/useNoticeCountdown';
import { threadIgnoreUndoAtom } from './threadIgnoreUndo';
import * as css from './ThreadIgnoreUndoNotice.css';

export function ThreadIgnoreUndoNotice() {
  const { t } = useTranslation();
  const store = useStore();
  const notice = useAtomValue(threadIgnoreUndoAtom);
  const coverSlot = useAtomValue(coverNoticeSlotAtom);
  const pageSlot = useAtomValue(pageNoticeSlotAtom);
  const slot = coverSlot ?? pageSlot;
  const dismiss = useCallback(() => {
    store.set(threadIgnoreUndoAtom, (current) => (current === notice ? undefined : current));
  }, [notice, store]);
  const { interactionProps } = useNoticeCountdown(notice, slot, dismiss, 'all');

  if (!notice || !slot) return null;

  return createPortal(
    <Surface
      className={css.Card}
      data-cover-notice=""
      data-thread-ignore-undo="true"
      {...interactionProps}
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
