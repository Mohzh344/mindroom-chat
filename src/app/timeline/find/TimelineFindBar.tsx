import type { KeyboardEvent, RefObject } from 'react';
import { Icon, Icons, Spinner, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { useComposingCheck } from '../../lib/hooks/useComposingCheck';
import { hasOpenOverlay } from '../../lib/openOverlay';
import { ariaShortcut, isComposingKey } from '../../shortcuts/shortcuts';
import { Chip, IconButton, Surface } from '../../ui/glass/GlassPrimitives';
import { IconTooltip } from '../../ui/IconTooltip';
import * as css from './TimelineFindBar.css';

export type TimelineFindBarProps = {
  inputRef: RefObject<HTMLInputElement | null>;
  query: string;
  onQueryChange: (value: string) => void;
  matchCount: number;
  activeIndex: number;
  hasMoreOlder?: boolean;
  searchingOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  onNext: () => void;
  onPrevious: () => void;
  onClose: () => void;
};

export function TimelineFindBar({
  inputRef,
  query,
  onQueryChange,
  matchCount,
  activeIndex,
  hasMoreOlder,
  searchingOlder,
  loadingOlder,
  onLoadOlder,
  onNext,
  onPrevious,
  onClose,
}: TimelineFindBarProps) {
  const { t } = useTranslation();
  const composing = useComposingCheck();
  const hasQuery = query.trim().length > 0;
  const showCounter = hasQuery && matchCount > 0;
  const showSearching = hasQuery && !showCounter && searchingOlder;
  const counter = showCounter
    ? t(searchingOlder || hasMoreOlder ? 'timelineFind.counterPartial' : 'timelineFind.counter', {
        current: activeIndex + 1,
        total: matchCount,
      })
    : showSearching
      ? t('timelineFind.searchingOlder')
      : hasQuery
        ? t('timelineFind.noMatches')
        : '';

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || isComposingKey(event.nativeEvent)) return;
    if (event.key === 'Escape' && !hasOpenOverlay()) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (
      event.key === 'Enter' &&
      event.target === inputRef.current &&
      !composing(event.nativeEvent)
    ) {
      event.preventDefault();
      if (event.shiftKey) onPrevious();
      else onNext();
    }
  };

  return (
    <Surface
      role="search"
      aria-label={t('timelineFind.label')}
      className={css.Bar}
      data-owns-focus="true"
      onKeyDown={onKeyDown}
    >
      <div className={css.Field}>
        <Icon src={Icons.Search} size="100" aria-hidden />
        <input
          ref={inputRef}
          className={css.Input}
          type="text"
          role="searchbox"
          aria-label={t('timelineFind.label')}
          placeholder={t('timelineFind.placeholder')}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => onQueryChange(event.currentTarget.value)}
        />
      </div>
      <Text as="span" size="T200" priority="300" className={css.Status} aria-live="polite">
        {showSearching && <Spinner size="50" variant="Secondary" aria-hidden />}
        {counter}
      </Text>
      {onLoadOlder && hasMoreOlder && !searchingOlder && hasQuery && (
        <Chip type="button" radii="Pill" size="400" disabled={loadingOlder} onClick={onLoadOlder}>
          <Text size="L400">
            {t(loadingOlder ? 'timelineFind.loadingOlder' : 'timelineFind.loadOlder')}
          </Text>
        </Chip>
      )}
      <div className={css.Actions}>
        {(
          [
            ['findPrevious', t('timelineFind.previous'), Icons.ChevronTop, onPrevious],
            ['findNext', t('timelineFind.next'), Icons.ChevronBottom, onNext],
          ] as const
        ).map(([shortcut, label, icon, onClick]) => (
          <IconTooltip key={shortcut} label={label} shortcut={shortcut}>
            {(ref) => (
              <IconButton
                ref={ref}
                type="button"
                size="300"
                radii="Pill"
                aria-label={label}
                aria-keyshortcuts={ariaShortcut(shortcut)}
                disabled={matchCount === 0}
                onClick={onClick}
              >
                <Icon size="100" src={icon} aria-hidden />
              </IconButton>
            )}
          </IconTooltip>
        ))}
        <IconTooltip label={t('timelineFind.close')}>
          {(ref) => (
            <IconButton
              ref={ref}
              type="button"
              size="300"
              radii="Pill"
              aria-label={t('timelineFind.close')}
              onClick={onClose}
            >
              <Icon size="100" src={Icons.Cross} aria-hidden />
            </IconButton>
          )}
        </IconTooltip>
      </div>
    </Surface>
  );
}
