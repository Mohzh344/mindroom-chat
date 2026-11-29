import { IconX } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import {
  createDefaultRoomThreadFilterState,
  isIgnoredFilterActive,
  THREAD_FILTER_KEYS,
  removeTagFilter,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import { serializeThreadTextTerm } from '../../event-store/threads/threadFilterDsl';
import { getScopeRuleChips, removeScopeRule } from '../../event-store/threads/threadFilterScope';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { iconSizeStyle } from '../../ui/iconSize';
import { toggleThreadPerson } from '../../event-store/threads/threadPeopleFilter';
import { useThreadTimeLabels } from './ThreadTimeFilter';
import {
  isLiftedVisibility,
  visibilityChipLabel,
  type RoomsFacet,
  type ThreadFilterView,
  type UpdateThreadFilters,
} from './threadFilterFacets';
import * as shared from './ThreadFilterDropdown.css';
import * as css from './ActiveFilterChips.css';

export function ActiveFilterChips({
  state,
  view,
  grouped,
  roomsFacet,
  personLabels,
  onUpdate,
  onClear,
}: {
  state: ThreadFilterState;
  view: ThreadFilterView;
  grouped: boolean;
  roomsFacet?: RoomsFacet;
  personLabels?: ReadonlyMap<string, string>;
  onUpdate: UpdateThreadFilters;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const timeLabels = useThreadTimeLabels();
  const defaults = createDefaultRoomThreadFilterState(view);
  const chips: { key: string; label: string; remove: () => void }[] = [];
  const add = (
    key: string,
    label: string,
    update: (prev: ThreadFilterState) => ThreadFilterState
  ) => chips.push({ key, label, remove: () => onUpdate(update) });

  for (const { id, mode } of getScopeRuleChips(state.scope)) {
    add(
      `scope:${mode}:${id}`,
      t(mode === 'include' ? 'allThreads.scope.include' : 'allThreads.scope.exclude', {
        name: roomsFacet?.labels.get(id) ?? revealDirectionControls(id.slice(id.indexOf(':') + 1)),
      }),
      (prev) => ({ ...prev, scope: removeScopeRule(prev.scope, mode, id) })
    );
  }
  if (isRestrictedTriState(state.waiting)) {
    const label = t('allThreads.views.waitingOnMe');
    add(
      'waiting',
      state.waiting === 'include' ? label : t('allThreads.scope.exclude', { name: label }),
      (prev) => ({ ...prev, waiting: undefined })
    );
  }
  if (isRestrictedTriState(state.dm)) {
    const label = t('featureUi.homeNav.directMessages');
    add(
      'dm',
      state.dm === 'include' ? label : t('allThreads.scope.exclude', { name: label }),
      (prev) => ({ ...prev, dm: undefined })
    );
  }
  if (isRestrictedTriState(state.agent)) {
    add(
      'agent',
      t(state.agent === 'include' ? 'allThreads.views.agentsOnly' : 'allThreads.views.humansOnly'),
      (prev) => ({ ...prev, agent: undefined })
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
  state.people?.forEach((id) =>
    add(
      `person:${id}`,
      t('threadFilter.personChip', { value: revealDirectionControls(personLabels?.get(id) ?? id) }),
      (prev) => ({
        ...prev,
        people: prev.people?.includes(id) ? toggleThreadPerson(prev.people, id) : prev.people,
      })
    )
  );
  state.tags.forEach((status, tag) => {
    if (status !== 'any')
      add(
        `tag:${tag}`,
        t(status === 'exclude' ? 'threadFilter.excludedTagChip' : 'threadFilter.tagChip', {
          value: revealDirectionControls(tag),
        }),
        (prev) => removeTagFilter(prev, tag)
      );
  });
  if (state.time)
    add('time', t('threadFilter.timeChip', { value: timeLabels.long(state.time) }), (prev) => ({
      ...prev,
      time: undefined,
    }));
  if (state.freeText)
    add(
      'search',
      t('threadFilter.searchChip', { value: revealDirectionControls(state.freeText) }),
      (prev) => ({
        ...prev,
        freeText: '',
      })
    );
  if (state.unsupportedQuery)
    add(
      'unsupported',
      t('threadFilter.unsupportedChip', { value: revealDirectionControls(state.unsupportedQuery) }),
      (prev) => ({ ...prev, unsupportedQuery: '' })
    );
  if (isIgnoredFilterActive(state)) {
    add(
      'ignored',
      t(state.ignored === 'include' ? 'threadFilters.onlyIgnored' : 'threadFilters.showIgnored'),
      (prev) => ({ ...prev, ignored: 'exclude' })
    );
  }
  THREAD_FILTER_KEYS.forEach((key) => {
    const current = state[key];
    if (current === defaults[key] || isLiftedVisibility(key, current, grouped)) return;
    const labelKey = visibilityChipLabel(key, current);
    const label = labelKey
      ? t(labelKey)
      : t(current === 'include' ? 'threadFilter.statusChip' : 'threadFilter.excludedStatusChip', {
          value: t(`thread.status.${key}`),
        });
    add(key, label, (prev) => {
      const next = { ...prev, [key]: defaults[key] };
      if (
        next.statusMode === 'or' &&
        THREAD_FILTER_KEYS.filter((status) => next[status] === 'include').length < 2
      ) {
        next.statusMode = 'and';
      }
      return next;
    });
  });
  if (!chips.length) return null;

  return (
    <div
      className={css.Row}
      data-active-filter-chips="true"
      role="group"
      aria-label={t('threadFilter.activeFilters')}
    >
      {chips.map(({ key, label, remove }) => (
        <button
          key={key}
          type="button"
          className={css.Chip}
          aria-label={t('threadFilter.removeChip', { value: label })}
          onClick={(event) => {
            const row = event.currentTarget.parentElement;
            const next = event.currentTarget.nextElementSibling;
            // The last chip and Clear both disappear together.
            if (chips.length === 1)
              row?.parentElement?.querySelector<HTMLElement>('[data-filters-button]')?.focus();
            else if (next && next instanceof HTMLElement) next.focus();
            remove();
          }}
        >
          <Text as="span" size="T200" truncate {...ownDirectionLine}>
            {label}
          </Text>
          <IconX style={iconSizeStyle(13)} aria-hidden="true" />
        </button>
      ))}
      <button
        type="button"
        className={shared.Clear}
        onClick={(event) => {
          event.currentTarget.parentElement?.parentElement
            ?.querySelector<HTMLElement>('[data-filters-button]')
            ?.focus();
          onClear();
        }}
      >
        {t('thread.filters.clear')}
      </button>
    </div>
  );
}
