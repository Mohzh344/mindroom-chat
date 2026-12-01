import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAtomValue, useStore } from 'jotai';
import { Button, Icon, IconButton, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { ShortcutKeys, shortcutAttributes } from '../../shortcuts/ShortcutKeys';
import { useShortcut } from '../../shortcuts/useShortcut';
import { revealDirectionControls } from '../../ui/directional';
import { Surface } from '../../ui/glass/GlassPrimitives';
import {
  NOTICE_LEAVE_MS,
  bottomNoticeSlotAtom,
  composerNoticeSlotAtom,
  coverNoticeSlotAtom,
  pageNoticeSlotAtom,
} from '../../ui/noticeSlots';
import { useNoticeCountdown } from '../../ui/useNoticeCountdown';
import {
  BatchUndoError,
  makeThreadResolveUndoEntry,
  threadResolveUndoAccountGuard,
  threadResolveUndoStackAtom,
} from './threadResolveUndo';
import { undoThreadResolve } from './useMutateThreadTags';
import * as css from './ThreadResolveUndoNotice.css';

export function ThreadResolveUndoNotice() {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const store = useStore();
  const stack = useAtomValue(threadResolveUndoStackAtom);
  const coverSlot = useAtomValue(coverNoticeSlotAtom);
  const composerSlot = useAtomValue(composerNoticeSlotAtom);
  const bottomSlot = useAtomValue(bottomNoticeSlotAtom);
  const pageSlot = useAtomValue(pageNoticeSlotAtom);
  const slot = coverSlot ?? composerSlot ?? bottomSlot ?? pageSlot;
  const liveStack = stack.length ? stack : undefined;

  // Keep the last contents for the exit, and restart the track for every live stack change.
  const [display, setDisplay] = useState({ stack, revision: 0 });
  if (liveStack && liveStack !== display.stack) {
    setDisplay({ stack: liveStack, revision: display.revision + 1 });
  }
  const entry = display.stack.at(-1);
  const leaving = !liveStack && !!entry;
  useEffect(() => {
    if (!leaving) return undefined;
    const timer = window.setTimeout(() => setDisplay({ stack: [], revision: 0 }), NOTICE_LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  const dismiss = useCallback(() => {
    store.set(threadResolveUndoStackAtom, (current) => (current === stack ? [] : current));
  }, [stack, store]);
  const undo = () => {
    const current = store.get(threadResolveUndoStackAtom);
    const latest = current.at(-1);
    if (!latest) return false;
    const sameAccount = threadResolveUndoAccountGuard(store);
    store.set(threadResolveUndoStackAtom, current.slice(0, -1));
    undoThreadResolve(mx, latest).catch((error: unknown) => {
      if (error instanceof BatchUndoError && sameAccount()) {
        const retry = makeThreadResolveUndoEntry(error.roomId, error.failedItems);
        if (retry) store.set(threadResolveUndoStackAtom, (stack) => [...stack, retry]);
      }
      // eslint-disable-next-line no-console
      console.error('[ThreadResolveUndoNotice] Undo failed:', error);
    });
    return true;
  };
  // Block the shortcut in dialogs even if the overlay dispatcher misses them.
  const shortcut = slot?.hasAttribute('data-dialog-notice-slot') ? undefined : 'undoResolve';
  useShortcut('undoResolve', undo, !!liveStack && shortcut !== undefined);

  const countdown = useNoticeCountdown(liveStack, slot, dismiss, ':focus-visible');

  if (!entry || !slot) return null;
  const title = entry.title ? revealDirectionControls(entry.title) : undefined;
  const earlier = display.stack.length - 1;
  return createPortal(
    <Surface
      className={css.Card}
      data-cover-notice=""
      data-thread-resolve-undo="true"
      data-leaving={leaving || undefined}
      inert={leaving}
      {...countdown.interactionProps}
    >
      {!leaving && (
        <div
          key={display.revision}
          className={css.CountdownTrack}
          aria-hidden="true"
          {...countdown.trackProps}
        />
      )}
      <Icon size="200" src={Icons.Check} className={css.Check} aria-hidden="true" />
      <Text as="span" size="T300" truncate className={css.Message} title={title}>
        {title ? (
          <>
            {t('thread.resolved')}: <bdi>{title}</bdi>
          </>
        ) : entry.batch ? (
          t('threadActions.resolveBatchUndoNotice', { count: entry.batch.length })
        ) : (
          t('threadActions.resolveUndoNotice')
        )}
      </Text>
      {earlier > 0 && (
        <Text
          as="span"
          size="L400"
          priority="300"
          dir="ltr"
          className={css.CountBadge}
          title={t('threadNav.moreThreads', { count: earlier })}
        >
          +{earlier}
        </Text>
      )}
      <Button
        type="button"
        size="300"
        radii="Pill"
        fill="Soft"
        variant="Primary"
        className={css.Undo}
        {...shortcutAttributes(shortcut)}
        data-thread-resolve-undo-button="true"
        onClick={undo}
      >
        <Text as="span" size="B300">
          {t('sharedUi.imageTile.undo')}
        </Text>
        {shortcut && <ShortcutKeys id={shortcut} />}
      </Button>
      <IconButton
        type="button"
        size="300"
        radii="Pill"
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
