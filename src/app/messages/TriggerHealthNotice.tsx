import { Icon, Icons, Text } from 'folds';
import { useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useRoomOptionally } from '../matrix/hooks/useRoom';
import type { TriggerHealthInfo } from '../matrix/protocol/triggerHealth';
import { roomTriggersDialogAtom } from '../navigation/roomTriggersDialog';
import { ownDirectionBlock, revealDirectionControls } from '../ui/directional';
import * as css from './TriggerHealthNotice.css';

type Props = { health: TriggerHealthInfo; roomId?: string };

export function TriggerHealthNotice({ health, roomId }: Props) {
  const { t } = useTranslation();
  const currentRoom = useRoomOptionally();
  const openTriggers = useSetAtom(roomTriggersDialogAtom);
  const failed = health.status === 'failed';
  const id = revealDirectionControls(health.triggerId);
  const detail = health.detail ?? (failed && health.rawBody.trim() ? health.rawBody : undefined);

  return (
    <div className={css.Banner[health.status]} data-trigger-health={health.status}>
      <span className={css.IconTile} aria-hidden>
        <Icon size="50" src={failed ? Icons.Warning : Icons.Check} />
      </span>
      <div className={css.Copy}>
        <div className={css.TitleRow}>
          <span className={css.Title}>
            {failed
              ? t('mindroomUi.messages.triggerHealthNotice.failedTitle')
              : t('mindroomUi.messages.triggerHealthNotice.recoveredTitle')}
          </span>
          {roomId && currentRoom?.roomId === roomId ? (
            <button
              type="button"
              className={css.TriggerButton}
              aria-haspopup="dialog"
              aria-label={t('mindroomUi.messages.triggerWakeMarker.openTriggerLabel', { id })}
              onClick={(event) =>
                openTriggers({ roomId, triggerId: health.triggerId, opener: event.currentTarget })
              }
            >
              <bdi>{id}</bdi>
            </button>
          ) : (
            <code className={css.TriggerId}>
              <bdi>{id}</bdi>
            </code>
          )}
          {health.errorCode && (
            <span className={css.Chip}>
              <bdi>{revealDirectionControls(health.errorCode)}</bdi>
            </span>
          )}
        </div>
        {detail && (
          <Text as="p" size="T200" className={css.Detail} {...ownDirectionBlock}>
            {revealDirectionControls(detail)}
          </Text>
        )}
      </div>
    </div>
  );
}
