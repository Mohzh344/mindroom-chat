import { useLayoutEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { IconStarFilled, IconX } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import classNames from 'classnames';
import {
  createDefaultRoomThreadFilterState,
  isIgnoredFilterActive,
  THREAD_FILTER_KEYS,
  removeTagFilter,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import type { SavedThreadView } from '../../event-store/threads/savedThreadViews';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import { serializeThreadTextTerm } from '../../event-store/threads/threadFilterDsl';
import { getScopeRuleChips, removeScopeRule } from '../../event-store/threads/threadFilterScope';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { iconSizeStyle } from '../../ui/iconSize';
import { toggleThreadPerson } from '../../event-store/threads/threadPeopleFilter';
import { localDigits } from '../../lib/localDigits';
import { tagColor } from '../tags/threadTagColor';
import { useThreadTimeLabels } from './ThreadTimeFilter';
import {
  FILTER_FACET_LABELS,
  isLiftedVisibility,
  isPopoverOwnedAgentFilter,
  visibilityChipLabel,
  type FilterFacetId,
  type RoomsFacet,
  type ThreadFilterView,
  type UpdateThreadFilters,
} from './threadFilterFacets';
import * as shared from './ThreadFilterDropdown.css';
import * as css from './ActiveFilterChips.css';

type FilterUpdate = Parameters<UpdateThreadFilters>[0];
type Chip = {
  key: string;
  label: string;
  ariaLabel?: string;
  icon?: ReactNode;
  facet?: FilterFacetId | undefined;
  update: FilterUpdate | 'clear';
};

export function useActiveFilterChips({
  state,
  view,
  grouped,
  roomsFacet,
  personLabels,
  matchedSavedView,
  hasAgentsOnlyToggle = false,
}: {
  state: ThreadFilterState;
  view: ThreadFilterView;
  grouped: boolean;
  roomsFacet?: RoomsFacet | undefined;
  personLabels?: ReadonlyMap<string, string> | undefined;
  matchedSavedView?: SavedThreadView | undefined;
  hasAgentsOnlyToggle?: boolean;
}): Chip[] {
  const { t, i18n } = useTranslation();
  const timeLabels = useThreadTimeLabels();
  if (matchedSavedView) {
    return [
      {
        key: 'saved',
        label: revealDirectionControls(matchedSavedView.name),
        icon: <IconStarFilled style={iconSizeStyle(13)} aria-hidden="true" />,
        facet: 'saved',
        update: 'clear',
      },
    ];
  }
  const defaults = createDefaultRoomThreadFilterState(view);
  const chips: Chip[] = [];
  const reset = (key: keyof ThreadFilterState) => (prev: ThreadFilterState) => ({
    ...prev,
    [key]: defaults[key],
  });
  const add = (key: string, label: string, update: FilterUpdate, facet?: FilterFacetId) =>
    chips.push({ key, label, update, facet });
  const addReset = (key: keyof ThreadFilterState, label: string) => add(key, label, reset(key));
  const addFacet = <T,>(
    facet: 'rooms' | 'people' | 'tags',
    values: readonly T[],
    single: (value: T) => Omit<Chip, 'key' | 'facet'>
  ) => {
    const [first] = values;
    if (values.length > 1) {
      const label = t(FILTER_FACET_LABELS[facet]);
      const number = localDigits(String(values.length), i18n.language);
      const update = reset(facet === 'rooms' ? 'scope' : facet);
      add(facet, t('threadFilter.activeCount', { label, number }), update, facet);
    } else if (first) {
      chips.push({ key: facet, facet, ...single(first) });
    }
  };

  addFacet('rooms', getScopeRuleChips(state.scope), ({ id, mode }) => {
    // Preserve translation-supplied direction isolates in the catalog label.
    const name = roomsFacet?.labelOf(id) ?? revealDirectionControls(id.slice(id.indexOf(':') + 1));
    const ariaLabel = t(
      mode === 'include' ? 'allThreads.scope.include' : 'allThreads.scope.exclude',
      { name }
    );
    return {
      label: mode === 'include' ? name : ariaLabel,
      ariaLabel,
      update: (prev) => ({ ...prev, scope: removeScopeRule(prev.scope, mode, id) }),
    };
  });
  for (const [key, labelKey] of [
    ['waiting', 'allThreads.views.waitingOnMe'],
    ['dm', 'featureUi.homeNav.directMessages'],
  ] as const) {
    const value = state[key];
    if (!isRestrictedTriState(value)) continue;
    const label = t(labelKey);
    addReset(key, value === 'include' ? label : t('allThreads.scope.exclude', { name: label }));
  }
  if (isPopoverOwnedAgentFilter(state.agent, hasAgentsOnlyToggle)) {
    addReset(
      'agent',
      t(state.agent === 'include' ? 'allThreads.views.agentsOnly' : 'allThreads.views.humansOnly')
    );
  }
  for (const [field, token] of [
    ['inTerms', 'in'],
    ['fromTerms', 'from'],
  ] as const) {
    for (const term of state[field] ?? []) {
      const key = serializeThreadTextTerm(token, term);
      add(key, revealDirectionControls(key), (prev) => {
        const terms = prev[field]?.filter(
          ({ value }) => value.toLowerCase() !== term.value.toLowerCase()
        );
        return { ...prev, [field]: terms?.length ? terms : undefined };
      });
    }
  }
  addFacet('people', state.people ?? [], (person) => {
    const label = revealDirectionControls(personLabels?.get(person) ?? person);
    return {
      label,
      ariaLabel: t('threadFilter.personChip', { value: label }),
      update: (prev) => ({
        ...prev,
        people: prev.people?.includes(person)
          ? toggleThreadPerson(prev.people, person)
          : prev.people,
      }),
    };
  });
  const tags = [...state.tags].filter(([, status]) => status !== 'any');
  addFacet('tags', tags, ([tag, status]) => {
    const value = revealDirectionControls(tag);
    const ariaLabel = t(
      status === 'exclude' ? 'threadFilter.excludedTagChip' : 'threadFilter.tagChip',
      { value }
    );
    return {
      label: status === 'exclude' ? ariaLabel : value,
      ariaLabel,
      update: (prev) => removeTagFilter(prev, tag),
      icon: (
        <span
          className={shared.Swatch}
          style={{ backgroundColor: tagColor(tag) }}
          aria-hidden="true"
        />
      ),
    };
  });
  if (state.time)
    addReset('time', t('threadFilter.timeChip', { value: timeLabels.long(state.time) }));
  for (const [key, labelKey] of [
    ['freeText', 'threadFilter.searchChip'],
    ['unsupportedQuery', 'threadFilter.unsupportedChip'],
  ] as const) {
    const value = state[key];
    if (value) addReset(key, t(labelKey, { value: revealDirectionControls(value) }));
  }
  if (isIgnoredFilterActive(state)) {
    add(
      'ignored',
      t(state.ignored === 'include' ? 'threadFilters.onlyIgnored' : 'threadFilters.showIgnored'),
      (prev) => ({ ...prev, ignored: 'exclude' }),
      'visibility'
    );
  }
  THREAD_FILTER_KEYS.forEach((key) => {
    const current = state[key];
    if (current === defaults[key] || isLiftedVisibility(key, current, grouped)) return;
    const labelKey = visibilityChipLabel(key, current);
    const label = labelKey
      ? t(labelKey)
      : current === 'include'
        ? t(`thread.status.${key}`)
        : t('threadFilter.excludedStatusChip', { value: t(`thread.status.${key}`) });
    add(
      key,
      label,
      (prev) => {
        const next = { ...prev, [key]: defaults[key] };
        return next.statusMode === 'or' &&
          THREAD_FILTER_KEYS.filter((status) => next[status] === 'include').length < 2
          ? { ...next, statusMode: 'and' }
          : next;
      },
      key === 'scheduled' || key === 'idle' ? undefined : 'visibility'
    );
  });
  return chips;
}

// Safari can blur the panel before a click on its buttons.
const keepPanelFocus = (event: MouseEvent<HTMLButtonElement>) => event.preventDefault();

export function ActiveFilterChips({
  className,
  chips,
  onOpenFacet,
  canOpenPeopleFacet,
  canOpenRoomsFacet,
  onUpdate,
  onClear,
}: {
  className?: string;
  chips: readonly Chip[];
  onOpenFacet?: ((facet: FilterFacetId) => void) | undefined;
  canOpenPeopleFacet?: boolean | undefined;
  canOpenRoomsFacet?: boolean | undefined;
  onUpdate: UpdateThreadFilters;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const pendingFocus = useRef<{
    button: HTMLButtonElement;
    row: Element;
    panel: Element | null;
    index: number;
  }>(undefined);
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    pendingFocus.current = undefined;
    if (!pending || pending.button.isConnected) return;
    const { row, panel, index } = pending;
    const chips = row.isConnected ? row.querySelectorAll('[data-active-filter-chip]') : [];
    const chip = chips[Math.min(index, chips.length - 1)];
    const next =
      chip?.querySelector('button') ??
      panel?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    next?.focus();
  });
  const removeWithFocus =
    (remove: () => void, index = 0) =>
    ({ currentTarget: button }: MouseEvent<HTMLButtonElement>) => {
      const row = button.closest('[data-active-filter-chips]');
      const panel = row?.closest('[data-filters-popover]') ?? null;
      if (panel) button.focus({ preventScroll: true });
      if (!row || button.ownerDocument.activeElement !== button) {
        remove();
        return;
      }
      const pending = { button, row, panel, index };
      pendingFocus.current = pending;
      remove();
      // A no-op removal must not affect focus on a later render.
      queueMicrotask(() => {
        if (pendingFocus.current === pending) pendingFocus.current = undefined;
      });
    };
  if (!chips.length) return null;

  return (
    <div
      className={classNames(css.Row, className)}
      data-active-filter-chips="true"
      role="group"
      aria-label={t('threadFilter.activeFilters')}
    >
      {chips.map(({ key, label, ariaLabel, facet, icon, update }, index) => {
        const canOpen =
          facet &&
          onOpenFacet &&
          (facet !== 'rooms' || canOpenRoomsFacet) &&
          (facet !== 'people' || canOpenPeopleFacet);
        const remove = update === 'clear' ? onClear : () => onUpdate(update);
        const content = (
          <>
            {icon}
            <Text
              as="span"
              size="T200"
              className={css.Label}
              title={label}
              truncate
              {...ownDirectionLine}
            >
              {label}
            </Text>
          </>
        );
        return (
          <span key={key} className={css.Chip} data-active-filter-chip="">
            {facet &&
              (canOpen ? (
                <button
                  type="button"
                  className={css.Open}
                  aria-label={ariaLabel}
                  onMouseDown={keepPanelFocus}
                  onClick={() => onOpenFacet(facet)}
                >
                  {content}
                </button>
              ) : (
                <span className={css.Part}>{content}</span>
              ))}
            <button
              type="button"
              className={facet ? css.Remove : css.RemoveOnly}
              aria-label={t('threadFilter.removeChip', { value: ariaLabel ?? label })}
              onMouseDown={keepPanelFocus}
              onClick={removeWithFocus(remove, index)}
            >
              {!facet && content}
              <IconX style={iconSizeStyle(13)} aria-hidden="true" />
            </button>
          </span>
        );
      })}
    </div>
  );
}
