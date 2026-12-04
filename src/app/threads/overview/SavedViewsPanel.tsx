import { IconCheck, IconPencil, IconStar, IconTrash, IconX } from '@tabler/icons-react';
import { Button, Text } from 'folds';
import { useRef, useState, type KeyboardEvent, type SubmitEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  canonicalFilterMatchKey,
  MAX_SAVED_THREAD_VIEWS,
  MAX_SAVED_THREAD_VIEW_NAME_LENGTH,
  type DeleteSavedViewResult,
  type RenameSavedViewResult,
  type SavedThreadView,
  type SaveSavedViewResult,
} from '../../event-store/threads/savedThreadViews';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { iconSizeStyle } from '../../ui/iconSize';
import * as shared from './ThreadFilterDropdown.css';
import type { SavedViewsFacet } from './useSavedViewsFacet';
import * as css from './UnifiedFiltersPopover.css';

const presets = [
  { label: 'allThreads.views.everything', filter: {}, room: true },
  { label: 'allThreads.views.waitingOnMe', filter: { waiting: 'include' } },
  { label: 'thread.status.unread', filter: { unread: 'include' }, room: true },
  { label: 'allThreads.views.agentsOnly', filter: { agent: 'include' } },
  { label: 'allThreads.views.humansOnly', filter: { agent: 'exclude' } },
] as const;

type ViewError = Extract<
  SaveSavedViewResult | RenameSavedViewResult | DeleteSavedViewResult,
  { ok: false }
>['reason'];
const errors = {
  empty: 'allThreads.views.emptyName',
  tooLong: 'allThreads.views.nameTooLong',
  duplicateName: 'allThreads.views.duplicateName',
  limit: 'allThreads.views.limit',
  unavailable: 'allThreads.views.storageError',
  storage: 'allThreads.views.storageError',
  notFound: 'allThreads.views.storageError',
} as const satisfies Record<ViewError, string>;

const focusRename = (input: HTMLInputElement | null) => input?.focus({ preventScroll: true });
const nameInput = {
  className: css.SavedViewInput,
  maxLength: MAX_SAVED_THREAD_VIEW_NAME_LENGTH,
  autoComplete: 'off',
  ...ownDirectionLine,
};

export function SavedViewsPanel({
  facet,
  autoFocusSave,
  onClose,
}: {
  facet: SavedViewsFacet;
  autoFocusSave?: boolean | undefined;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { views, canSave, matchKey, matchedSavedView, crossRoomDsl, hasMindroomAgents, defaults } =
    facet;
  const [editingId, setEditingId] = useState<string>();
  const [error, setError] = useState<ViewError>();
  const saveInput = useRef<HTMLInputElement>(null);
  const firstPreset = useRef<HTMLButtonElement>(null);
  const clearError = () => setError(undefined);
  const editView = (id?: string) => {
    setEditingId(id);
    clearError();
  };
  const finishRename = (row: HTMLFormElement) => {
    row.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus({ preventScroll: true });
    editView();
  };
  const submitName = (event: SubmitEvent<HTMLFormElement>, id?: string) => {
    event.preventDefault();
    if (id ? id !== editingId : !canSave) return;
    const row = event.currentTarget;
    const name = row.querySelector('input')?.value ?? '';
    const result = id ? facet.onRenameView(id, name) : facet.onSaveView(name);
    if (!result.ok) return setError(result.reason);
    if (id) return finishRename(row);
    row.reset();
    clearError();
  };
  const saveLabel = t('allThreads.views.save');
  const applyButton = (label: string, filter: ThreadFilterState, key: string, preset = false) => {
    const active = preset
      ? !matchedSavedView && matchKey === canonicalFilterMatchKey(filter, facet)
      : key === matchedSavedView?.id;
    const Glyph = active ? IconCheck : preset ? undefined : IconStar;
    return (
      <button
        key={key}
        type="button"
        className={css.SavedViewApply}
        aria-pressed={active}
        ref={preset && key === presets[0].label ? firstPreset : undefined}
        title={preset ? undefined : label}
        onClick={() => {
          facet.onApplyView(filter);
          onClose();
        }}
      >
        {Glyph && <Glyph style={iconSizeStyle(14)} aria-hidden="true" />}
        <Text as="span" size="T300" truncate {...ownDirectionLine}>
          {label}
        </Text>
      </button>
    );
  };
  const savedRow = (view: SavedThreadView) => {
    const name = revealDirectionControls(view.name);
    const renameLabel = t('threadFilter.renameView', { name });
    const editing = view.id === editingId;
    const EditIcon = editing ? IconCheck : IconPencil;
    const EndIcon = editing ? IconX : IconTrash;
    const cancelOnEscape = (event: KeyboardEvent<HTMLInputElement | HTMLButtonElement>) => {
      const row = event.currentTarget.form;
      if (!editing || event.key !== 'Escape' || !row) return;
      event.preventDefault();
      event.stopPropagation();
      finishRename(row);
    };
    return (
      <form
        key={view.id}
        className={shared.OptionRow}
        onSubmit={(event) => submitName(event, view.id)}
      >
        {editing ? (
          <input
            {...nameInput}
            ref={focusRename}
            aria-label={renameLabel}
            onKeyDown={cancelOnEscape}
            defaultValue={view.name}
          />
        ) : (
          applyButton(name, view.state, view.id)
        )}
        <IconButton
          type={editing ? 'submit' : 'button'}
          size="300"
          className={css.SavedViewAction}
          aria-label={editing ? saveLabel : renameLabel}
          onKeyDown={cancelOnEscape}
          onClick={(event) => {
            if (editing) return;
            // This button becomes a submitter when editing starts. Cancel the original click.
            event.preventDefault();
            editView(view.id);
          }}
        >
          <EditIcon style={iconSizeStyle(14)} aria-hidden="true" />
        </IconButton>
        <IconButton
          type="button"
          size="300"
          className={css.SavedViewAction}
          aria-label={
            editing ? t('allThreads.views.cancel') : t('allThreads.views.delete', { name })
          }
          onKeyDown={cancelOnEscape}
          onClick={(event) => {
            const row = event.currentTarget.form;
            if (!row) return;
            if (editing) return finishRename(row);
            const adjacent = row.nextElementSibling ?? row.previousElementSibling;
            const fallback = canSave ? saveInput.current : firstPreset.current;
            const nextFocus = adjacent?.querySelector<HTMLElement>('input, button') ?? fallback;
            const result = facet.onDeleteView(view.id);
            if (!result.ok) return setError(result.reason);
            nextFocus?.focus();
            clearError();
          }}
        >
          <EndIcon style={iconSizeStyle(14)} aria-hidden="true" />
        </IconButton>
      </form>
    );
  };
  return (
    <div
      className={shared.Panel}
      onChange={clearError}
      onMouseDown={(event) => {
        // Safari blurs the focused control before a clicked button can submit or apply.
        const { target } = event;
        if (target instanceof Element && target.closest('button')) event.preventDefault();
      }}
    >
      <form className={shared.OptionRow} onSubmit={submitName}>
        <input
          {...nameInput}
          ref={saveInput}
          disabled={!canSave}
          aria-label={t('allThreads.views.name')}
          placeholder={
            canSave ? t('allThreads.views.saveCurrent') : t('threadFilter.saveCurrentHint')
          }
          data-initial-focus={autoFocusSave ? '' : undefined}
        />
        <Button
          type="submit"
          size="300"
          variant="Primary"
          className={css.SavedViewAction}
          disabled={!canSave}
        >
          <Text size="B300">{saveLabel}</Text>
        </Button>
      </form>
      {error && (
        <Text as="p" size="T200" role="alert">
          {t(errors[error], {
            max: error === 'limit' ? MAX_SAVED_THREAD_VIEWS : MAX_SAVED_THREAD_VIEW_NAME_LENGTH,
          })}
        </Text>
      )}
      {views.length > 0 && (
        <>
          <Text as="div" size="L400" className={shared.SectionLabel}>
            {t('allThreads.views.savedViews')}
          </Text>
          <div className={shared.List}>{views.map(savedRow)}</div>
        </>
      )}
      <Text as="div" size="L400" className={shared.SectionLabel}>
        {t('threadFilter.presets')}
      </Text>
      {presets
        .filter(
          (preset) =>
            crossRoomDsl || 'room' in preset || (hasMindroomAgents && 'agent' in preset.filter)
        )
        .map(({ label, filter }) =>
          applyButton(
            t(label),
            {
              // Keep room defaults so the Agents only preset matches the toolbar robot.
              ...('agent' in filter ? defaults : createDefaultThreadFilterState()),
              sortBy: defaults.sortBy,
              sortDirection: defaults.sortDirection,
              ...filter,
            },
            label,
            true
          )
        )}
    </div>
  );
}
