import { useId, useLayoutEffect, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { IconFilter } from '@tabler/icons-react';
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
import { ToolbarPopover } from './ToolbarPopover';
import { PeoplePanel, type ThreadPeopleFilterProps } from './ThreadPeopleFilter';
import { TagFilterPanel, type ThreadTagFilterProps } from './ThreadTagFilter';
import {
  isLiftedVisibility,
  VISIBILITY_ROWS,
  visibilityCount,
  visibilityLabels,
  visibilityRows,
  type RoomsFacet,
  type ThreadFilterView,
  type UpdateThreadFilters,
} from './threadFilterFacets';
import * as shared from './ThreadFilterDropdown.css';
import * as css from './UnifiedFiltersPopover.css';

export function UnifiedFiltersPopover({
  state,
  view,
  grouped,
  hasMindroomAgents = true,
  ignoredCount,
  roomsFacet,
  peopleFacet,
  tagsFacet,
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
  onUpdate: UpdateThreadFilters;
}) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const [tab, setTab] = useState<string>();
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
  const visibilityFacetCount = visibilityCount(state, view, grouped, hasMindroomAgents);
  const digits = (n: number) => localDigits(String(n), i18n.language);
  const name = (label: string, n: number) =>
    n ? t('threadFilter.activeCount', { label, number: digits(n) }) : label;
  const facets = [
    ...(roomsFacet
      ? [
          {
            id: 'rooms',
            label: t('spaceThreads.roomFilter.label'),
            count: (state.scope?.include?.length ?? 0) + (state.scope?.exclude?.length ?? 0),
            panel: roomsFacet.panel,
          },
        ]
      : []),
    ...(peopleFacet
      ? [
          {
            id: 'people',
            label: t('mindroomUi.threads.threadPeopleFilter.label'),
            count: state.people?.length ?? 0,
            panel: <PeoplePanel {...peopleFacet} />,
          },
        ]
      : []),
    {
      id: 'tags',
      label: t('mindroomUi.threads.threadTagFilter.label'),
      count: state.tags.size,
      panel: <TagFilterPanel {...tagsFacet} />,
    },
    {
      id: 'visibility',
      label: t('threadFilter.visibility'),
      count: visibilityFacetCount,
      panel: (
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
          {visibilityRows(grouped, hasMindroomAgents).map(({ key, label, values }) => {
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
                            return prev[key] === 'include'
                              ? { ...prev, [key]: defaults[key] }
                              : prev;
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
      ),
    },
  ];
  const active = facets.find((facet) => facet.id === tab) ?? facets[0]!;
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
    setTab(next.id);
    document.getElementById(`${id}-${next.id}`)?.focus();
  };

  return (
    <ToolbarPopover
      name="filters"
      label={name(label, count)}
      buttonLabel={null}
      active={count > 0}
      className={css.Popover}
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
      {() => (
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
                  data-initial-focus={facet === active ? '' : undefined}
                  onKeyDown={navigate}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.currentTarget.focus();
                    setTab(facet.id);
                  }}
                >
                  {facet.label}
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
                {facet === active && facet.panel}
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
                      VISIBILITY_ROWS.forEach(({ key }) => {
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
