import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Text } from 'folds';
import type { TriState } from '../../event-store/threads/roomThreadOverviewModel';
import { tagColor } from '../tags/threadTagColor';
import { ThreadFilterPanel } from './ThreadFilterDropdown';
import * as css from './ThreadFilterDropdown.css';
import { buildThreadTagOptions, matchesThreadTagSearch } from './threadTagOptions';

export type ThreadTagFilterProps = {
  /** Every tag of the room's threads. */
  tags: readonly string[];
  /** How many of the room's threads carry each tag. */
  counts?: Readonly<Record<string, number>>;
  /** The tag filters: an included tag keeps the threads that carry it, an excluded one hides them. */
  selected: ReadonlyMap<string, TriState>;
  onAdd: (tag: string) => void;
  onRemove: (tag: string) => void;
};

export function TagFilterPanel({ tags, counts, selected, onAdd, onRemove }: ThreadTagFilterProps) {
  const { t } = useTranslation();
  return (
    <ThreadFilterPanel
      name="tag"
      optionAttribute="data-tag-option"
      searchLabel={t('mindroomUi.threads.threadTagFilter.search')}
      noMatchLabel={t('mindroomUi.threads.threadTagFilter.noMatch')}
      options={(query) =>
        buildThreadTagOptions(tags, counts, selected)
          .filter((option) => matchesThreadTagSearch(option.tag, query))
          .map((option) => ({
            id: option.tag,
            checked: option.state !== 'any',
            excluded: option.state === 'exclude',
            count: option.count,
            content: (
              <>
                <span
                  className={css.Swatch}
                  style={{ backgroundColor: tagColor(option.tag) }}
                  aria-hidden="true"
                />
                <Text as="span" size="T300" truncate className={css.Name}>
                  {option.tag}
                </Text>
                {option.state === 'exclude' && (
                  <Text
                    as="span"
                    size="L400"
                    className={classNames(css.Marker, css.MarkerExcluded)}
                  >
                    {t('mindroomUi.threads.threadTagFilter.excluded')}
                  </Text>
                )}
              </>
            ),
          }))
      }
      onToggle={(tag) => (selected.has(tag) ? onRemove(tag) : onAdd(tag))}
    />
  );
}
