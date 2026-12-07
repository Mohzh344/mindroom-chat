import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { Icon, Icons } from 'folds';
import { IconSparkles } from '@tabler/icons-react';
import { ReactEditor } from 'slate-react';
import type { Editor, Range } from 'slate';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { IconTooltip } from '../../ui/IconTooltip';
import { shortcutAttributes } from '../../shortcuts/ShortcutKeys';
import { isComposingKey, matchesHotkey } from '../../shortcuts/shortcuts';
import { ComposerIconButton } from '../RoomInput.css';
import { presets, type useComposerAiEdit } from './useComposerAiEdit';
import { wordDiff } from './wordDiff';
import * as css from './ComposerAiEdit.css';

type AiEdit = ReturnType<typeof useComposerAiEdit>;
const keepSelection = (event: { preventDefault(): void }) => event.preventDefault();
const selectionPress = { onPointerDown: keepSelection, onMouseDown: keepSelection };
const focusInput = (node: HTMLInputElement | HTMLButtonElement | null) => node?.focus();
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

function SelectionActions({ ai, floating = false }: { ai: AiEdit; floating?: boolean }) {
  const { t } = useTranslation();
  const secondaryAction = floating ? css.GhostPill : css.PresetChip;
  return (
    <>
      <button
        type="button"
        className={css.PrimaryPill}
        {...selectionPress}
        onClick={() => ai.submit('fix')}
      >
        <IconSparkles size={13} stroke={1.8} aria-hidden /> {t('composer.aiEdit.actions.fix')}
      </button>
      {floating && <span className={css.Hairline} aria-hidden />}
      {ai.showVoice && (
        <button type="button" className={secondaryAction} {...selectionPress} onClick={ai.speak}>
          <Icon size="100" src={Icons.Mic} aria-hidden /> {t('composer.aiEdit.actions.voice')}
        </button>
      )}
      <button
        type="button"
        className={secondaryAction}
        {...selectionPress}
        onClick={() => ai.open(true)}
      >
        {t('composer.aiEdit.prompt')}
      </button>
    </>
  );
}

export function AiEditSelectionPill({
  ai,
  editor,
  root,
  range,
}: {
  ai: AiEdit;
  editor: Editor;
  root: RefObject<HTMLDivElement | null>;
  range: Range;
}) {
  const { t } = useTranslation();
  const pill = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = root.current;
    const element = pill.current;
    if (!element || !container) return undefined;
    const scrollport = container.querySelector('[data-composer-editor-scrollport]');
    const viewport = window.visualViewport;
    const place = () => {
      element.style.visibility = 'hidden';
      try {
        const rect = ReactEditor.toDOMRange(editor, range).getBoundingClientRect();
        const bounds = container.getBoundingClientRect();
        const port = scrollport?.getBoundingClientRect() ?? bounds;
        const viewportLeft = viewport?.offsetLeft ?? 0;
        const top = viewport?.offsetTop ?? 0;
        const right = Math.min(bounds.right, viewportLeft + (viewport?.width ?? window.innerWidth));
        const bottom = top + (viewport?.height ?? window.innerHeight);
        const left = Math.max(bounds.left, viewportLeft);
        const visibleLeft = Math.max(left, port.left, rect.left);
        const visibleRight = Math.min(right, port.right, rect.right);
        const visibleTop = Math.max(top, port.top, rect.top);
        const visibleBottom = Math.min(bottom, port.bottom, rect.bottom);
        if (visibleLeft >= visibleRight || visibleTop >= visibleBottom) return;

        element.style.maxInlineSize = `${right - left}px`;
        const { offsetWidth: w, offsetHeight: h } = element;
        const x = clamp((visibleLeft + visibleRight - w) / 2, left, right - w);
        // The scrollport clips the selection, not its toolbar. Put the pill above the text,
        // even outside the composer, rather than covering the selection in a short editor.
        const above = visibleTop - h - 8;
        const y = above >= top ? above : visibleBottom + 8;
        if (y + h > bottom) return;
        const origin =
          getComputedStyle(container).direction === 'rtl' ? bounds.right - w : bounds.left;
        element.style.transform = `translate(${x - origin}px, ${y - bounds.top}px)`;
        element.style.visibility = 'visible';
      } catch {
        // Slate may be replacing DOM nodes during a draft change.
      }
    };
    place();
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place);
    resize?.observe(container);
    resize?.observe(element);
    if (scrollport) resize?.observe(scrollport);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      resize?.disconnect();
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [editor, range, root]);
  return (
    <div
      ref={pill}
      className={css.FloatingPill}
      role="group"
      aria-label={t('composer.aiEdit.selection')}
    >
      <SelectionActions ai={ai} floating />
    </div>
  );
}

export function AiEditSparkle({ ai }: { ai: AiEdit }) {
  const { t } = useTranslation();
  if (!ai.showButton) return null;
  const label = t('composer.aiEdit.actions.custom');
  return (
    <IconTooltip label={label} position="Top" shortcut="aiEdit">
      {(ref) => (
        <IconButton
          ref={ref}
          type="button"
          size="300"
          radii="300"
          variant="SurfaceVariant"
          className={ComposerIconButton}
          aria-label={label}
          {...shortcutAttributes('aiEdit')}
          onMouseDown={keepSelection}
          onClick={() => ai.open()}
        >
          <IconSparkles className={css.SparkleIcon} stroke={1.65} aria-hidden />
        </IconButton>
      )}
    </IconTooltip>
  );
}

function Status({
  children,
  error,
  listening,
}: {
  children: ReactNode;
  error?: boolean;
  listening?: boolean;
}) {
  return (
    <div className={css.Status} role={error ? 'alert' : 'status'}>
      {listening ? (
        <span className={css.Listening} aria-hidden />
      ) : (
        <IconSparkles className={css.AccentIcon} size={14} stroke={1.75} aria-hidden />
      )}
      <span className={error ? css.ErrorText : css.StatusText}>{children}</span>
    </div>
  );
}

function Review({
  panel,
  keep,
  retry,
  undo,
}: {
  panel: Extract<NonNullable<AiEdit['panel']>, { kind: 'review' }>;
  keep: () => void;
  retry: () => void;
  undo: () => void;
}) {
  const { t } = useTranslation();
  const [diff, setDiff] = useState(false);
  const action = t(`composer.aiEdit.actions.${panel.action}`);
  return (
    <>
      <div className={css.Row}>
        <Status>
          {t(
            panel.selection ? 'composer.aiEdit.selectionApplied' : 'composer.aiEdit.draftApplied',
            { action }
          )}
        </Status>
        <div className={css.Actions}>
          <button
            type="button"
            className={css.GhostPill}
            aria-expanded={diff}
            onClick={() => setDiff((open) => !open)}
          >
            {t('composer.aiEdit.diff')}
          </button>
          <button type="button" className={css.GhostPill} onClick={retry}>
            {t('composer.aiEdit.retry')}
          </button>
          <button type="button" className={css.GhostPill} onClick={undo}>
            {t('composer.aiEdit.undo')}
          </button>
          <button type="button" className={css.PrimaryPill} onClick={keep}>
            {t('composer.aiEdit.keep')}
          </button>
        </div>
      </div>
      {diff && (
        <div className={css.Diff} role="region" aria-label={t('composer.aiEdit.diff')}>
          {wordDiff(panel.before, panel.after).map(({ kind, text }, index) => {
            if (kind === 'removed')
              return (
                <del key={index} className={css.Removed}>
                  {text}
                </del>
              );
            if (kind === 'added')
              return (
                <ins key={index} className={css.Added}>
                  {text}
                </ins>
              );
            return text;
          })}
        </div>
      )}
    </>
  );
}

export function ComposerAiEdit({ ai, phone }: { ai: AiEdit; phone: boolean }) {
  const { t } = useTranslation();
  const prompt = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const focusPrompt = useCallback((node: HTMLInputElement | null) => {
    prompt.current = node;
    focusInput(node);
  }, []);
  const { panel } = ai;
  if (!panel)
    return phone && ai.selection ? (
      <div
        className={classNames(css.Docked, css.Phone, css.PhoneSelection)}
        role="group"
        aria-label={t('composer.aiEdit.selection')}
      >
        <SelectionActions ai={ai} />
      </div>
    ) : null;
  const run = () => {
    const instruction = prompt.current?.value.trim();
    ai.submit(instruction ? 'custom' : 'fix', instruction);
  };
  const voiceLabel = t('composer.aiEdit.actions.voice');
  return (
    // This group handles Escape from its focused children; the group itself is not a tab stop.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      className={classNames(css.Docked, phone && css.Phone, panel.kind === 'prompt' && css.Prompt)}
      role="group"
      aria-label={t('composer.aiEdit.actions.custom')}
      onKeyDown={(event) => {
        if (event.defaultPrevented || isComposingKey(event.nativeEvent)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          ai.close();
        } else if (
          panel.kind === 'review' &&
          !event.shiftKey &&
          matchesHotkey('mod+z', event) &&
          !(
            event.target instanceof Element &&
            event.target.closest('input, textarea, [contenteditable="true"]')
          )
        ) {
          event.preventDefault();
          event.stopPropagation();
          ai.undo();
        } else if (
          event.key === 'Enter' &&
          !event.repeat &&
          panel.kind === 'prompt' &&
          event.target === prompt.current
        ) {
          event.preventDefault();
          run();
        }
      }}
    >
      {panel.kind === 'prompt' ? (
        <>
          <div className={css.Command}>
            <IconSparkles className={css.AccentIcon} size={16} stroke={1.7} aria-hidden />
            <input
              ref={focusPrompt}
              aria-invalid={panel.problem === 'instructionLimit' || undefined}
              className={css.Input}
              aria-label={t('composer.aiEdit.placeholder')}
              placeholder={t('composer.aiEdit.placeholder')}
            />
            {ai.showVoice && (
              <button
                type="button"
                className={css.GhostIcon}
                title={voiceLabel}
                aria-label={voiceLabel}
                onClick={ai.speak}
              >
                <Icon size="100" src={Icons.Mic} aria-hidden />
              </button>
            )}
            <button type="button" className={css.PrimaryPill} onClick={run}>
              {t('composer.aiEdit.run')}
            </button>
            <button
              type="button"
              className={css.GhostIcon}
              aria-label={t('composer.aiEdit.close')}
              onClick={ai.close}
            >
              <Icon size="100" src={Icons.Cross} aria-hidden />
            </button>
          </div>
          <div className={css.Presets}>
            <button type="button" className={css.PresetChip} onClick={() => ai.submit('fix')}>
              <IconSparkles size={12} stroke={1.8} aria-hidden /> {t('composer.aiEdit.actions.fix')}
            </button>
            {(Object.keys(presets) as Array<keyof typeof presets>).map((key) => (
              <button
                key={key}
                type="button"
                className={css.PresetChip}
                onClick={() => ai.submit(key, presets[key])}
              >
                {t(`composer.aiEdit.actions.${key}`)}
              </button>
            ))}
            <span className={css.Scope}>
              {t(panel.selection ? 'composer.aiEdit.selection' : 'composer.aiEdit.draft')}
            </span>
          </div>
          {panel.problem && (
            <div className={css.Validation} role="alert">
              {t(`composer.aiEdit.problems.${panel.problem}`)}
            </div>
          )}
        </>
      ) : panel.kind === 'review' ? (
        <Review panel={panel} retry={ai.retry} undo={ai.undo} keep={ai.close} />
      ) : (
        <div className={css.Row}>
          <Status error={panel.kind === 'error'} listening={panel.kind === 'listening'}>
            {panel.kind === 'error'
              ? t(`composer.aiEdit.problems.${panel.problem}`)
              : t(`composer.aiEdit.${panel.kind}`)}
          </Status>
          <div className={css.Actions}>
            <button type="button" className={css.GhostPill} ref={cancel} onClick={ai.close}>
              {t(panel.kind === 'error' ? 'composer.aiEdit.dismiss' : 'composer.aiEdit.cancel')}
            </button>
            {panel.kind === 'listening' && (
              <button
                type="button"
                className={css.PrimaryPill}
                ref={focusInput}
                onClick={() => {
                  cancel.current?.focus();
                  ai.applyVoice();
                }}
              >
                {t('composer.aiEdit.apply')}
              </button>
            )}
            {panel.kind === 'error' && panel.retry && (
              <button type="button" className={css.GhostPill} onClick={ai.retry}>
                {t('composer.aiEdit.retry')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
