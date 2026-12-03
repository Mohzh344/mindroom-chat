import { Suspense, type ComponentProps } from 'react';
import { Icons } from 'folds';
import { ErrorBoundary } from 'react-error-boundary';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { MenuEntry } from '../../ui/MenuEntry';
import {
  getCanvasesPath,
  getDirectPath,
  getThreadsPath,
  getUsagePath,
} from '../../routes/pathUtils';
import {
  type RailButton,
  useOfferedRailButtons,
  usePluginRailTabShown,
  useRailButtons,
} from '../../settings/railButtons';
import { useOpenCreateSpaceModal } from '../../navigation/useCreateSpaceModal';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import { pluginFailure } from '../../plugins/pluginFailure';
import { pluginRoutePath } from '../../plugins/pluginPages';
import { type RegisteredRailTab, usePluginRailTabs } from '../../plugins/railTabs';
import { registeredPlugins } from '../../plugins/registry';
import { useHasCanvases } from '../rail/CanvasesTab';
import { useHasProviderUsage } from '../rail/UsageTab';
import { useOpenExplore } from '../rail/useOpenExplore';
import { HiddenPageRow } from './HiddenRailPages.css';

function HiddenPageEntry(props: ComponentProps<typeof MenuEntry>) {
  return (
    <div className={HiddenPageRow}>
      <MenuEntry {...props} />
    </div>
  );
}

type HiddenPluginPageProps = { tab: RegisteredRailTab; onClose: () => void };
const useDefaultTabState = () => undefined;

function PluginPageEntry({ tab, onClose }: HiddenPluginPageProps) {
  const navigate = useNavigate();
  const useTabState = tab.useState ?? useDefaultTabState;
  if (useTabState()?.visible === false) return null;

  return (
    <HiddenPageEntry
      label={tab.label}
      icon={Icons.Category}
      after={<tab.icon active={false} />}
      onSelect={() => {
        onClose();
        void navigate(pluginRoutePath(tab.pluginId, tab.path));
      }}
    />
  );
}

function HiddenPluginPage({ tab, onClose }: HiddenPluginPageProps) {
  const shown = usePluginRailTabShown(tab.key);
  if (shown) return null;
  return (
    <ErrorBoundary
      fallback={null}
      onError={(thrown: unknown, { componentStack }) =>
        reportBoundaryError(pluginFailure(tab.tag, thrown), componentStack)
      }
    >
      <Suspense fallback={null}>
        <PluginPageEntry tab={tab} onClose={onClose} />
      </Suspense>
    </ErrorBoundary>
  );
}

/**
 * The rail pages the person hides (Settings > Sidebar), in rail order. The command palette
 * needs no entry: Mod+K opens it on any page, as does Home's search field or a phone's top bar.
 */
export function HiddenRailPages({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const offered = useOfferedRailButtons();
  const shown = useRailButtons();
  const pluginTabs = usePluginRailTabs(registeredPlugins, usePluginClientConfig());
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
  if (
    !direct &&
    !threads &&
    !canvases &&
    !usage &&
    !explore &&
    !createSpace &&
    !pluginTabs.length
  ) {
    return null;
  }

  const closeThen = (open: () => void) => () => {
    onClose();
    open();
  };
  return (
    <>
      {direct && (
        <HiddenPageEntry
          icon={Icons.User}
          label={t('nav.directMessages')}
          onSelect={closeThen(() => void navigate(getDirectPath()))}
        />
      )}
      {threads && (
        <HiddenPageEntry
          icon={Icons.Thread}
          label={t('nav.threads')}
          onSelect={closeThen(() => void navigate(getThreadsPath()))}
        />
      )}
      {canvases && (
        <HiddenPageEntry
          icon={Icons.Category}
          label={t('nav.canvases')}
          onSelect={closeThen(() => void navigate(getCanvasesPath()))}
        />
      )}
      {usage && (
        <HiddenPageEntry
          icon={Icons.Clock}
          label={t('nav.usage')}
          onSelect={closeThen(() => void navigate(getUsagePath()))}
        />
      )}
      {pluginTabs.map((tab) => (
        <HiddenPluginPage key={tab.key} tab={tab} onClose={onClose} />
      ))}
      {explore && (
        <HiddenPageEntry
          icon={Icons.Explore}
          label={t('nav.exploreCommunity')}
          onSelect={closeThen(openExplore)}
        />
      )}
      {createSpace && (
        <HiddenPageEntry
          icon={Icons.Plus}
          label={t('nav.createSpace')}
          onSelect={closeThen(() => openCreateSpace(undefined, { navigateOnCreate: false }))}
        />
      )}
    </>
  );
}
