import { Icons, Line } from 'folds';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { MenuEntry, MenuGroup } from '../../ui/MenuEntry';
import {
  getCanvasesPath,
  getDirectPath,
  getThreadsPath,
  getUsagePath,
} from '../../routes/pathUtils';
import { type RailButton, useOfferedRailButtons, useRailButtons } from '../../settings/railButtons';
import { useOpenCreateSpaceModal } from '../../navigation/useCreateSpaceModal';
import { useHasCanvases } from '../rail/CanvasesTab';
import { useHasProviderUsage } from '../rail/UsageTab';
import { useOpenExplore } from '../rail/useOpenExplore';

/**
 * The rail buttons the person hides (Settings > General > Sidebar), in rail order, so each stays
 * one menu away on any screen: Threads, Canvases (once there is one, as for its button), Explore
 * Community and Create Space. The command palette needs no entry: Mod+K opens it on any page, as
 * does the search field atop Home's list or in a phone's top bar.
 */
export function HiddenRailPages({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const offered = useOfferedRailButtons();
  const shown = useRailButtons();
  const openExplore = useOpenExplore();
  const openCreateSpace = useOpenCreateSpaceModal();
  const hasCanvases = useHasCanvases();
  const hasUsage = useHasProviderUsage();
  const hidden = (button: RailButton) => offered[button] && !shown[button];
  const direct = hidden('direct');
  const threads = hidden('threads');
  const canvases = hidden('canvases') && hasCanvases;
  const usage = hidden('usage') && hasUsage;
  const explore = hidden('explore');
  const createSpace = hidden('createSpace');
  if (!direct && !threads && !canvases && !usage && !explore && !createSpace) return null;

  const closeThen = (open: () => void) => () => {
    onClose();
    open();
  };
  return (
    <>
      <Line variant="Surface" size="300" />
      <MenuGroup>
        {direct && (
          <MenuEntry
            icon={Icons.User}
            label={t('nav.directMessages')}
            onSelect={closeThen(() => void navigate(getDirectPath()))}
          />
        )}
        {threads && (
          <MenuEntry
            icon={Icons.Thread}
            label={t('nav.threads')}
            onSelect={closeThen(() => void navigate(getThreadsPath()))}
          />
        )}
        {canvases && (
          <MenuEntry
            icon={Icons.Category}
            label={t('nav.canvases')}
            onSelect={closeThen(() => void navigate(getCanvasesPath()))}
          />
        )}
        {usage && (
          <MenuEntry
            icon={Icons.Clock}
            label={t('nav.usage')}
            onSelect={closeThen(() => void navigate(getUsagePath()))}
          />
        )}
        {explore && (
          <MenuEntry
            icon={Icons.Explore}
            label={t('nav.exploreCommunity')}
            onSelect={closeThen(openExplore)}
          />
        )}
        {createSpace && (
          <MenuEntry
            icon={Icons.Plus}
            label={t('nav.createSpace')}
            onSelect={closeThen(() => openCreateSpace(undefined, { navigateOnCreate: false }))}
          />
        )}
      </MenuGroup>
    </>
  );
}
