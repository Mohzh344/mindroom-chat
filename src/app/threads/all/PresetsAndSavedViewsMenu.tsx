import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { IconChevronDown, IconTrash } from '@tabler/icons-react';
import { FocusTrap } from 'focus-trap-react';
import { Box, Button, Input, Text, config, type RectCords } from 'folds';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { stopPropagation } from '../../lib/keyboard';
import { savedThreadViewsStorageKey } from '../../preferences/accountStorageKeys';
import { ownDirectionLine, PopOut, revealDirectionControls } from '../../ui/directional';
import { IconButton, Menu, MenuItem } from '../../ui/glass/GlassPrimitives';
import { iconSizeStyle } from '../../ui/iconSize';
import * as dialogCss from '../../ui/DialogChrome.css';
import * as menuCss from '../../ui/ScrollableMenu.css';
import * as overviewCss from '../overview/RoomThreadOverview.css';
import {
  deleteSavedThreadView,
  MAX_SAVED_THREAD_VIEWS,
  readSavedThreadViews,
  saveThreadView,
} from './savedViewsStore';

type PresetsAndSavedViewsMenuProps = {
  userId: string;
  onApply: (state: ThreadFilterState) => void;
  getCurrentState: () => ThreadFilterState;
};

type ViewError = 'duplicateName' | 'limit' | 'storageError';

function ViewsPanel({
  userId,
  onApply,
  getCurrentState,
  id,
  label,
  focusTrapOptions,
}: PresetsAndSavedViewsMenuProps & {
  id: string;
  label: string;
  focusTrapOptions: ComponentProps<typeof FocusTrap>['focusTrapOptions'];
}) {
  const { t } = useTranslation();
  const [views, setViews] = useState(() => readSavedThreadViews(userId));
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<ViewError>();
  const nameId = useId();
  const formId = useId();
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const nameFieldRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (editing) nameFieldRef.current?.focus({ preventScroll: true });
  }, [editing]);

  useEffect(() => {
    const key = savedThreadViewsStorageKey(userId);
    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === key) setViews(readSavedThreadViews(userId));
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, [userId]);

  const presets = [
    { name: t('allThreads.views.everything'), filter: {} },
    { name: t('allThreads.views.waitingOnMe'), filter: { waiting: 'include' } },
    { name: t('thread.status.unread'), filter: { unread: 'include' } },
    { name: t('allThreads.views.agentsOnly'), filter: { agent: 'include' } },
    { name: t('allThreads.views.humansOnly'), filter: { agent: 'exclude' } },
  ] satisfies { name: string; filter: Partial<ThreadFilterState> }[];

  const closeForm = () => {
    saveButtonRef.current?.focus({ preventScroll: true });
    setEditing(false);
    setName('');
    setError(undefined);
  };
  const save = () => {
    if (!name.trim()) return;
    // Read at submission: the controller may still have debounced search text to flush.
    const result = saveThreadView(userId, name, getCurrentState());
    if (result.status === 'ok') {
      setViews(result.views);
      closeForm();
    } else if (result.status !== 'invalidName') setError(result.status);
  };
  const remove = (viewId: string) => {
    const result = deleteSavedThreadView(userId, viewId);
    if (result.status === 'ok') {
      // The focused delete button is about to disappear; keep focus in the panel.
      saveButtonRef.current?.focus({ preventScroll: true });
      setViews(result.views);
      setError(undefined);
    } else setError(result.status);
  };
  const errorText =
    error &&
    {
      duplicateName: t('allThreads.views.duplicateName'),
      limit: t('allThreads.views.limit', { max: MAX_SAVED_THREAD_VIEWS }),
      storageError: t('allThreads.views.storageError'),
    }[error];

  return (
    <FocusTrap focusTrapOptions={focusTrapOptions}>
      <Menu
        id={id}
        role="dialog"
        aria-label={label}
        className={menuCss.ScrollableMenu}
        style={{ inlineSize: 'min(18rem, calc(100vw - 1rem))' }}
      >
        <div className={menuCss.ScrollableMenuRows}>
          <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
            {presets.map(({ name: presetName, filter }, index) => (
              <MenuItem
                key={index}
                type="button"
                size="300"
                radii="300"
                variant="Surface"
                onClick={() => onApply({ ...createDefaultThreadFilterState(), ...filter })}
              >
                <Text size="T300">{presetName}</Text>
              </MenuItem>
            ))}
            <MenuItem
              ref={saveButtonRef}
              type="button"
              size="300"
              radii="300"
              variant="Surface"
              aria-expanded={editing}
              aria-controls={editing ? formId : undefined}
              onClick={() => {
                if (editing) closeForm();
                else {
                  setError(undefined);
                  setEditing(true);
                }
              }}
            >
              <Text size="T300">{t('allThreads.views.saveCurrent')}</Text>
            </MenuItem>
            {editing && (
              <form
                id={formId}
                onSubmit={(event) => {
                  event.preventDefault();
                  save();
                }}
              >
                <Box direction="Column" gap="200" style={{ padding: config.space.S200 }}>
                  <Text as="label" htmlFor={nameId} size="L400">
                    {t('allThreads.views.name')}
                  </Text>
                  <Input
                    ref={nameFieldRef}
                    id={nameId}
                    dir="auto"
                    className={dialogCss.InsetField}
                    autoComplete="off"
                    size="300"
                    radii="300"
                    value={name}
                    onChange={(event) => {
                      setName(event.target.value);
                      setError(undefined);
                    }}
                  />
                  <Box justifyContent="End" gap="200">
                    <Button type="button" size="300" variant="Secondary" onClick={closeForm}>
                      <Text size="B300">{t('allThreads.views.cancel')}</Text>
                    </Button>
                    <Button type="submit" size="300" variant="Primary" disabled={!name.trim()}>
                      <Text size="B300">{t('allThreads.views.save')}</Text>
                    </Button>
                  </Box>
                </Box>
              </form>
            )}
            {errorText && (
              <Text as="p" size="T200" role="alert">
                {errorText}
              </Text>
            )}
            {views.length > 0 && (
              <Text as="div" size="L400" className={dialogCss.SheetSectionLabel}>
                {t('allThreads.views.savedViews')}
              </Text>
            )}
            {views.map((view) => {
              const viewName = revealDirectionControls(view.name);
              const deleteLabel = t('allThreads.views.delete', { name: viewName });
              return (
                <Box key={view.id} alignItems="Center" gap="100">
                  <MenuItem
                    type="button"
                    size="300"
                    radii="300"
                    variant="Surface"
                    style={{ flex: 1, minInlineSize: 0 }}
                    title={viewName}
                    onClick={() => onApply(view.state)}
                  >
                    <Text size="T300" truncate {...ownDirectionLine}>
                      {viewName}
                    </Text>
                  </MenuItem>
                  <IconButton
                    size="300"
                    radii="300"
                    type="button"
                    aria-label={deleteLabel}
                    title={deleteLabel}
                    onClick={() => remove(view.id)}
                  >
                    <IconTrash style={iconSizeStyle(16)} aria-hidden="true" />
                  </IconButton>
                </Box>
              );
            })}
          </Box>
        </div>
      </Menu>
    </FocusTrap>
  );
}

function AccountViewsMenu({ userId, getCurrentState, onApply }: PresetsAndSavedViewsMenuProps) {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<RectCords>();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const panelId = useId();
  const label = t('allThreads.views.label');
  const open = anchor !== undefined;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={overviewCss.SortButton}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={(event) => {
          refocus.current = open;
          setAnchor(open ? undefined : event.currentTarget.getBoundingClientRect());
        }}
      >
        <Text as="span" size="T200">
          {label}
        </Text>
        <IconChevronDown style={iconSizeStyle(14)} stroke={1.8} aria-hidden="true" />
      </button>
      <PopOut
        anchor={anchor}
        position="Bottom"
        align="End"
        offset={4}
        content={
          open ? (
            <ViewsPanel
              id={panelId}
              label={label}
              userId={userId}
              getCurrentState={getCurrentState}
              onApply={(state) => {
                refocus.current = true;
                setAnchor(undefined);
                onApply(state);
              }}
              focusTrapOptions={{
                onDeactivate: () => setAnchor(undefined),
                escapeDeactivates: (event) => {
                  if (!stopPropagation(event)) return false;
                  refocus.current = true;
                  return true;
                },
                clickOutsideDeactivates: true,
                setReturnFocus: () => (refocus.current ? (triggerRef.current ?? false) : false),
              }}
            />
          ) : null
        }
      />
    </>
  );
}

export function PresetsAndSavedViewsMenu(props: PresetsAndSavedViewsMenuProps) {
  // An account switch must discard the previous account's open panel and unsaved name.
  return <AccountViewsMenu key={props.userId} {...props} />;
}
