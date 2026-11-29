import classNames from 'classnames';
import { IconX } from '@tabler/icons-react';
import { Text } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import {
  removeTagFilter,
  THREAD_FILTER_KEYS,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import { serializeThreadTextTerm } from '../../event-store/threads/threadFilterDsl';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import {
  getScopeRuleChips,
  getScopeRuleLabel,
  removeScopeRule,
  SCOPE_GROUP_LABELS,
  type RoomScopeGroups,
} from './roomScopeGroups';
import * as css from './ActiveFilterChips.css';

export function ActiveFilterChips({
  state,
  groups,
  rooms,
  onChange,
  onReset,
}: {
  state: ThreadFilterState;
  groups: RoomScopeGroups;
  rooms: readonly Room[];
  onChange: (update: (state: ThreadFilterState) => ThreadFilterState) => void;
  onReset: () => void;
}) {
  const { t } = useTranslation();
  const chips: {
    key: string;
    label: string;
    excluded?: boolean;
    remove: (state: ThreadFilterState) => ThreadFilterState;
  }[] = [];
  for (const { id, mode } of getScopeRuleChips(state.scope)) {
    const name = getScopeRuleLabel(id, groups.options, (group) => t(SCOPE_GROUP_LABELS[group]));
    chips.push({
      key: id,
      label: t(mode === 'include' ? 'allThreads.scope.include' : 'allThreads.scope.exclude', {
        name,
      }),
      excluded: mode === 'exclude',
      remove: (prev) => ({ ...prev, scope: removeScopeRule(prev.scope, mode, id) }),
    });
  }
  const add = (
    key: string,
    label: string,
    remove: (typeof chips)[number]['remove'],
    excluded = false
  ) => {
    chips.push({
      key,
      label: excluded ? t('allThreads.scope.exclude', { name: label }) : label,
      excluded,
      remove,
    });
  };
  if (state.tab && state.tab !== 'all') {
    add('tab', t(`thread.workflow.${state.tab}`), (prev) => ({ ...prev, tab: undefined }));
  }
  for (const key of THREAD_FILTER_KEYS) {
    if (state[key] === 'any') continue;
    const unresolvedOnly = key === 'resolved' && state[key] === 'exclude';
    const label = unresolvedOnly ? t('thread.simpleFilter.unresolved') : t(`thread.status.${key}`);
    add(
      key,
      label,
      (prev) => ({ ...prev, [key]: 'any' }),
      !unresolvedOnly && state[key] === 'exclude'
    );
  }
  for (const [tag, mode] of state.tags) {
    if (mode !== 'any')
      add(
        `tag:${tag}`,
        t('allThreads.chips.tag', { tag: revealDirectionControls(tag) }),
        (prev) => removeTagFilter(prev, tag),
        mode === 'exclude'
      );
  }
  for (const id of state.people ?? []) {
    const name = rooms.find((room) => room.getMember(id))?.getMember(id)?.name ?? id;
    add(`person:${id}`, revealDirectionControls(name), (prev) => ({
      ...prev,
      people: prev.people?.filter((person) => person !== id),
    }));
  }
  if (state.forMe) add('forMe', t('threadNav.forMe'), (prev) => ({ ...prev, forMe: false }));
  if (state.recency) {
    const key = ({ today: 'today', '7d': 'last7Days', '30d': 'last30Days' } as const)[
      state.recency
    ];
    add('recency', t(`allThreads.recency.${key}`), (prev) => ({ ...prev, recency: undefined }));
  }
  if (isRestrictedTriState(state.waiting)) {
    add(
      'waiting',
      t('allThreads.views.waitingOnMe'),
      (prev) => ({ ...prev, waiting: undefined }),
      state.waiting === 'exclude'
    );
  }
  if (isRestrictedTriState(state.dm)) {
    add(
      'dm',
      t(SCOPE_GROUP_LABELS['group:dm']),
      (prev) => ({ ...prev, dm: undefined }),
      state.dm === 'exclude'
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
      chips.push({
        key,
        label: revealDirectionControls(key),
        excluded: term.state === 'exclude',
        remove: (prev) => ({
          ...prev,
          [field]: prev[field]?.filter(
            ({ value }) => value.toLowerCase() !== term.value.toLowerCase()
          ),
        }),
      });
    }
  }
  const query = [state.freeText, state.unsupportedQuery].filter(Boolean).join(' ');
  if (query) {
    add(
      'query',
      t('allThreads.chips.query', { query: revealDirectionControls(query) }),
      (prev) => ({ ...prev, freeText: '', unsupportedQuery: '' })
    );
  }
  if (!chips.length) return null;
  return (
    <div className={css.Chips} role="group" aria-label={t('allThreads.chips.label')}>
      {chips.map(({ key, label, excluded, remove }) => (
        <button
          key={key}
          className={classNames(css.Chip, excluded && css.Excluded)}
          type="button"
          title={label}
          aria-label={t('allThreads.chips.remove', { filter: label })}
          onClick={() => onChange(remove)}
        >
          <Text as="span" size="T200" truncate {...ownDirectionLine}>
            {label}
          </Text>
          <IconX size={13} aria-hidden="true" />
        </button>
      ))}
      <button type="button" className={css.Reset} onClick={onReset}>
        {t('mindroomUi.threads.roomThreadOverview.reset')}
      </button>
    </div>
  );
}
