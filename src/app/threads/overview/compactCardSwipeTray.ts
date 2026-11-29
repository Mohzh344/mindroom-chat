export type SwipeAction = { id: 'ignore' | 'snooze' | 'resolve'; label: string; active: boolean };

type PersonalTrayLabels = {
  ignoreLabel: string | undefined;
  snoozeLabel: string | undefined;
  ignored?: boolean | undefined;
  snoozed?: boolean;
};

type SwipeActionInput = PersonalTrayLabels & {
  resolved: boolean;
  label: string;
  onSwipe?: ((wasResolved: boolean) => void) | undefined;
};

export const getSwipeActions = (p: SwipeActionInput): SwipeAction[] => {
  const actions: SwipeAction[] = [];
  if (p.ignoreLabel !== undefined)
    actions.push({ id: 'ignore', label: p.ignoreLabel, active: !!p.ignored });
  if (p.snoozeLabel !== undefined)
    actions.push({ id: 'snooze', label: p.snoozeLabel, active: !!p.snoozed });
  if (p.onSwipe) actions.push({ id: 'resolve', label: p.label, active: p.resolved });
  return actions;
};

/** Ignore and Snooze stay live while parked; Resolve/Reopen is captured at swipe start. */
export const liveActions = (actions: readonly SwipeAction[], p: PersonalTrayLabels) =>
  actions.map((action) => {
    if (action.id === 'ignore')
      return { ...action, label: p.ignoreLabel ?? action.label, active: !!p.ignored };
    if (action.id === 'snooze')
      return { ...action, label: p.snoozeLabel ?? action.label, active: !!p.snoozed };
    return action;
  });

// The legacy Snooze tray reserves two slots; Resolve by itself is a non-parkable strip.
export const getSwipeSlots = (actions: readonly SwipeAction[]): number => {
  const first = actions[0]?.id;
  return first === 'ignore' ? actions.length : first === 'snooze' ? 2 : 0;
};

const PARK_GAP = 12;

export function getSwipeLayout(width: number, actions: readonly SwipeAction[]) {
  const slots = getSwipeSlots(actions);
  const preferredWidth = slots * (slots === 3 ? 64 : 78);
  // Personal ignore never arms. Leave a gap past its tray before Resolve/Reopen arms.
  const deepThreshold =
    actions[0]?.id === 'ignore'
      ? actions.at(-1)?.id === 'resolve'
        ? Math.min(width, preferredWidth + PARK_GAP)
        : Infinity
      : slots
        ? Math.min(200, width * 0.65, Math.max(preferredWidth + PARK_GAP, width * 0.52))
        : Math.min(160, Math.max(72, width * 0.35));
  const parkWidth = slots
    ? Math.max(0, Math.min(preferredWidth, width - 40, Math.floor(deepThreshold - PARK_GAP)))
    : 0;
  return { parkWidth, deepThreshold };
}
