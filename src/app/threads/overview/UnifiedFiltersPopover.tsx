import { useId, useLayoutEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { IconFilter, IconStarFilled } from '@tabler/icons-react';
import { Text } from 'folds';
import {
  createDefaultRoomThreadFilterState,
  effectiveIgnoredFilter,
  isIgnoredFilterActive,
  THREAD_FILTER_KEYS,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { localDigits } from '../../lib/localDigits';
import { iconSizeStyle } from '../../ui/iconSize';
import { SavedViewsPanel } from './SavedViewsPanel';
import { ToolbarPopover } from './ToolbarPopover';
import { PeoplePanel, type ThreadPeopleFilterProps } from './ThreadPeopleFilter';
import { TagFilterPanel, type ThreadTagFilterProps } from './ThreadTagFilter';
import {
  FILTER_FACET_LABELS,
  isLiftedVisibility,
  visibilityLabels,
  visibilityRows,
  type FilterFacetId,
  type RoomsFacet,
  type ThreadFilterView,
  type UpdateThreadFilters,
} from './threadFilterFacets';
import type { SavedViewsFacet } from './useSavedViewsFacet';
import * as shared from './ThreadFilterDropdown.css';
import * as css from './UnifiedFiltersPopover.css';

export function useFiltersPopover() {
  const [selection, setSelection] = useState<{
    open: boolean;
    tab?: FilterFacetId;
    focusSave: boolean;
    focusSeq: number;
  }>({ open: false, focusSave: false, focusSeq: 0 });
  return {
    popover: {
      ...selection,
      onOpenChange: (open: boolean) =>
        setSelection((prev) => ({ ...prev, open, focusSave: false })),
      onTabChange: (tab: FilterFacetId) =>
        setSelection((prev) => ({ ...prev, tab, focusSave: false })),
    },
    openFacet: (tab: FilterFacetId, options?: { focusSave?: boolean }) =>
      setSelection((prev) => ({
        open: true,
        tab,
        focusSave: options?.focusSave ?? false,
        focusSeq: prev.focusSeq + 1,
      })),
  };
}

export function UnifiedFiltersPopover({
  state,
  view,
  grouped,
  hasMindroomAgents = true,
  ignoredCount,
  roomsFacet,
  peopleFacet,
  tagsFacet,
  savedViewsFacet,
  popover: { open, tab, focusSave: saveFocusRequested, focusSeq, onOpenChange, onTabChange },
  onUpdate,
}: {
  state: ThreadFilterState;
  view: ThreadFilterView;
  grouped: boolean;
  hasMindroomAgents?: boolean;
  ignoredCount: number;
  roomsFacet?: RoomsFacet;
  peopleFacet?: ThreadPeopleFilterProps;
  tagsFacet: ThreadTagFilterProps;
  savedViewsFacet?: SavedViewsFacet | undefined;
  popover: ReturnType<typeof useFiltersPopover>['popover'];
  onUpdate: UpdateThreadFilters;
}) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const [tabList, setTabList] = useState<HTMLDivElement | null>(null);
  const [vertical, setVertical] = useState(false);
  useLayoutEffect(() => {
    if (!tabList) return undefined;
    const measure = () => setVertical(getComputedStyle(tabList).flexDirection === 'column');
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(tabList.closest('[role="toolbar"]') ?? tabList);
    return () => observer.disconnect();
  }, [tabList]);
  const orQuery = state.statusMode === 'or';
  const defaults = createDefaultRoomThreadFilterState(view);
  const rows = visibilityRows(grouped, hasMindroomAgents);
  const visibilityFacetCount = rows.filter(({ key }) =>
    key === 'ignored'
      ? isIgnoredFilterActive(state)
      : !isLiftedVisibility(key, state[key], grouped) && state[key] !== defaults[key]
  ).length;
  const digits = (n: number) => localDigits(String(n), i18n.language);
  const name = (label: string, n: number) =>
    n ? t('threadFilter.activeCount', { label, number: digits(n) }) : label;
  const facets: { id: FilterFacetId; label: string; count: number; panel: ReactNode }[] = [];
  const addFacet = (facet: FilterFacetId, count: number, panel: ReactNode) =>
    facets.push({ id: facet, label: t(FILTER_FACET_LABELS[facet]), count, panel });
  if (roomsFacet)
    addFacet(
      'rooms',
      (state.scope?.include?.length ?? 0) + (state.scope?.exclude?.length ?? 0),
      roomsFacet.panel
    );
  if (peopleFacet) addFacet('people', state.people?.length ?? 0, <PeoplePanel {...peopleFacet} />);
  addFacet(
    'tags',
    [...state.tags.values()].filter((value) => value !== 'any').length,
    <TagFilterPanel {...tagsFacet} />
  );
  addFacet(
    'visibility',
    visibilityFacetCount,
    <div className={css.Visibility}>
      {orQuery && (
        <div className={css.OrNotice}>
          <Text size="T200">{t('threadFilter.orQueryNote')}</Text>
          <button
            type="button"
            className={shared.Clear}
            onClick={() => {
              document.getElementById(`${id}-visibility`)?.focus();
              onUpdate((prev) => {
                if (prev.statusMode !== 'or') return prev;
                const next: ThreadFilterState = { ...prev, statusMode: 'and' };
                THREAD_FILTER_KEYS.forEach((key) => {
                  next[key] = defaults[key];
                });
                return next;
              });
            }}
          >
            {t('threadFilter.clearOrSearch')}
          </button>
        </div>
      )}
      {rows.map(({ key, label, values }) => {
        const rowLabel = name(t(label), key === 'ignored' ? ignoredCount : 0);
        const current = key === 'ignored' ? effectiveIgnoredFilter(state) : state[key];
        return (
          <div key={key} className={css.VisibilityRow} role="group" aria-label={rowLabel}>
            <Text as="span" size="T200" aria-hidden="true">
              {rowLabel}
            </Text>
            <div className={css.Segments}>
              {values.map((value) => (
                <button
                  key={value}
                  type="button"
                  className={css.Segment}
                  data-visibility-option={`${key}:${value}`}
                  aria-pressed={
                    current === value ||
                    (value === 'any' && isLiftedVisibility(key, current, grouped))
                  }
                  disabled={orQuery && key !== 'ignored'}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.currentTarget.focus();
                    // Room updates may first flush a newly typed OR query.
                    onUpdate((prev) => {
                      if (key === 'ignored') {
                        return effectiveIgnoredFilter(prev) === value
                          ? prev
                          : { ...prev, ignored: value };
                      }
                      if (prev.statusMode === 'or' || prev[key] === value) return prev;
                      if (value === 'any' && isLiftedVisibility(key, value, grouped)) {
                        // An already selected All leaves the stored List choice intact.
                        return prev[key] === 'include' ? { ...prev, [key]: defaults[key] } : prev;
                      }
                      return { ...prev, [key]: value };
                    });
                  }}
                >
                  {t(visibilityLabels[key][value])}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
  if (savedViewsFacet) addFacet('saved', 0, null);
  const active = facets.find((facet) => facet.id === tab) ?? facets[0]!;
  const focusSave = saveFocusRequested && active.id === 'saved' && savedViewsFacet?.canSave;
  const count = facets.reduce((sum, facet) => sum + facet.count, 0);
  const canClear = isIgnoredFilterActive(state) || count > (orQuery ? visibilityFacetCount : 0);
  const label = t('thread.filters.open');
  const navigate = (event: KeyboardEvent<HTMLButtonElement>) => {
    const at = facets.indexOf(active);
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const step = vertical
      ? Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp')
      : (Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft')) * (rtl ? -1 : 1);
    const next =
      event.key === 'Home'
        ? facets[0]
        : event.key === 'End'
          ? facets.at(-1)
          : step
            ? facets[(at + step + facets.length) % facets.length]
            : undefined;
    if (!next) return;
    event.preventDefault();
    onTabChange(next.id);
    document.getElementById(`${id}-${next.id}`)?.focus();
  };

  return (
    <ToolbarPopover
      name="filters"
      label={name(label, count)}
      buttonLabel={null}
      active={count > 0}
      className={css.Popover}
      open={open}
      onOpenChange={onOpenChange}
      focusSeq={focusSeq}
      trigger={
        <>
          <IconFilter style={iconSizeStyle(14)} aria-hidden="true" />
          <Text size="T200">{label}</Text>
          {count > 0 && (
            <>
              {' '}
              <span className={css.Badge}>{digits(count)}</span>
            </>
          )}
        </>
      }
    >
      {(close) => (
        <>
          <div className={css.Body}>
            <div
              ref={setTabList}
              className={css.Tabs}
              role="tablist"
              aria-label={label}
              aria-orientation={vertical ? 'vertical' : 'horizontal'}
            >
              {facets.map((facet) => (
                <button
                  key={facet.id}
                  type="button"
                  role="tab"
                  id={`${id}-${facet.id}`}
                  aria-controls={`${id}-panel-${facet.id}`}
                  className={css.Tab}
                  aria-selected={facet === active}
                  tabIndex={facet === active ? 0 : -1}
                  data-filter-facet={facet.id}
                  data-initial-focus={facet === active && !focusSave ? '' : undefined}
                  onKeyDown={navigate}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.currentTarget.focus();
                    onTabChange(facet.id);
                  }}
                >
                  {facet.label}
                  {facet.id === 'saved' && savedViewsFacet?.matchedSavedView && (
                    <IconStarFilled style={iconSizeStyle(13)} aria-hidden="true" />
                  )}
                  {facet.count > 0 && (
                    <>
                      {' '}
                      <span className={css.Badge}>{digits(facet.count)}</span>
                    </>
                  )}
                </button>
              ))}
            </div>
            {facets.map((facet) => (
              <div
                key={facet.id}
                role="tabpanel"
                id={`${id}-panel-${facet.id}`}
                aria-labelledby={`${id}-${facet.id}`}
                hidden={facet !== active}
                className={css.Panel}
              >
                {facet === active &&
                  (facet.id === 'saved' && savedViewsFacet ? (
                    <SavedViewsPanel
                      facet={savedViewsFacet}
                      autoFocusSave={focusSave}
                      onClose={close}
                    />
                  ) : (
                    facet.panel
                  ))}
              </div>
            ))}
          </div>
          {canClear && (
            <div className={shared.Footer} onMouseDown={(event) => event.preventDefault()}>
              <button
                type="button"
                className={shared.Clear}
                onClick={() => {
                  document.getElementById(`${id}-${active.id}`)?.focus();
                  onUpdate((prev) => {
                    const next: ThreadFilterState = {
                      ...prev,
                      scope: undefined,
                      people: undefined,
                      tags: defaults.tags,
                      ignored: 'exclude',
                    };
                    if (prev.statusMode !== 'or') {
                      rows.forEach(({ key }) => {
                        if (key !== 'ignored' && !isLiftedVisibility(key, prev[key], grouped)) {
                          next[key] = defaults[key];
                        }
                      });
                    }
                    return next;
                  });
                }}
              >
                {t('threadFilter.clearFacets')}
              </button>
            </div>
          )}
        </>
      )}
    </ToolbarPopover>
  );
}
