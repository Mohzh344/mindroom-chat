import { type CSSProperties, type HTMLAttributes, type RefObject } from 'react';
import { Icon, Icons, Text } from 'folds';
import * as css from './CompactCardSwipe.css';
import { getSwipeSlots, type SwipeAction } from './compactCardSwipeTray';

export type SwipePointerHandlers = Pick<
  HTMLAttributes<HTMLDivElement>,
  'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel' | 'onLostPointerCapture'
>;

const NO_ACTIONS: readonly SwipeAction[] = [];
const buttons = {
  ignore: { style: css.IgnoreButton, icon: Icons.EyeBlind, activeIcon: Icons.Eye },
  snooze: { style: css.SnoozeButton, icon: Icons.Clock, activeIcon: Icons.Clock },
  resolve: { style: css.ResolveButton, icon: Icons.Check, activeIcon: Icons.Reload },
};

export type CompactCardSwipeStripProps = {
  resolved: boolean;
  label: string;
  actions?: readonly SwipeAction[];
  armed?: boolean;
  parked?: boolean;
  parkWidth?: number;
  onAction?: (id: SwipeAction['id']) => void;
  stripRef?: RefObject<HTMLDivElement | null>;
  'data-tour-swipe'?: string;
} & SwipePointerHandlers &
  Pick<HTMLAttributes<HTMLDivElement>, 'onClickCapture'>;

/** The action strip or split tray revealed behind a swiped compact card; shared with the tour. */
export function CompactCardSwipeStrip({
  resolved,
  label,
  actions = NO_ACTIONS,
  armed = false,
  parked = false,
  parkWidth,
  onAction,
  stripRef,
  ...props
}: CompactCardSwipeStripProps) {
  const slots = getSwipeSlots(actions);
  if (slots) {
    const hasIgnore = actions[0]?.id === 'ignore';
    return (
      <div
        ref={stripRef}
        className={css.SwipeTray}
        style={
          {
            '--swipe-tray-width': parkWidth === undefined ? undefined : `${parkWidth}px`,
            '--swipe-tray-slots': slots,
          } as CSSProperties
        }
        data-compact-card-swipe="action"
        data-no-body-swipe=""
        data-armed={armed ? 'true' : undefined}
        data-parked={parked ? 'true' : undefined}
        data-snoozed={
          actions.some(({ id, active }) => id === 'snooze' && active) ? 'true' : undefined
        }
        data-has-ignore={hasIgnore ? 'true' : undefined}
        data-resolved={resolved ? 'true' : undefined}
        aria-hidden={parked ? undefined : true}
        {...props}
      >
        {actions.map(({ id, label: text, active }) => {
          const { style, icon, activeIcon } = buttons[id];
          return (
            <button
              key={id}
              type="button"
              className={`${css.TrayButton} ${style}`}
              data-compact-card-swipe-action={id}
              tabIndex={parked ? 0 : -1}
              onClick={() => onAction?.(id)}
            >
              <Icon size="200" src={active ? activeIcon : icon} />
              <Text size="T200" className={css.TrayLabel}>
                {text}
              </Text>
            </button>
          );
        })}
      </div>
    );
  }
  return (
    <div
      ref={stripRef}
      className={css.SwipeAction}
      data-compact-card-swipe="action"
      data-no-body-swipe=""
      data-armed={armed ? 'true' : undefined}
      data-resolved={resolved ? 'true' : undefined}
      aria-hidden
      {...props}
    >
      <Icon size="200" src={resolved ? Icons.Reload : Icons.Check} />
      <Text size="B300">{label}</Text>
    </div>
  );
}
