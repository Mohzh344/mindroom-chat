import { Icon, Icons } from 'folds';
import type { MatrixClient } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { usePendingMidTurnStatus } from '../live/usePendingMidTurnStatus';
import * as css from './MidTurnLiveChip.css';

export function MidTurnLiveChip({
  mx,
  roomId,
  eventId,
}: {
  mx: MatrixClient;
  roomId: string;
  eventId: string;
}) {
  const { t } = useTranslation();
  const state = usePendingMidTurnStatus(mx, roomId, eventId);
  const steering = state === 'steering';
  return (
    <div
      className={state ? css.Chip[state] : 'visually-hidden'}
      aria-live="polite"
      aria-atomic="true"
      data-mid-turn-status={state}
    >
      {state && (
        <>
          <Icon
            className={css.Icon}
            src={steering ? Icons.ArrowGoRight : Icons.RecentClock}
            size="50"
            data-directional={steering ? 'true' : undefined}
            aria-hidden
          />
          <span className={css.Label}>
            {steering
              ? t('mindroomUi.messages.midTurn.steeringChip')
              : t('mindroomUi.messages.midTurn.queuedChip')}
          </span>
        </>
      )}
    </div>
  );
}
