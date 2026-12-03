import { Box, color, Switch, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { SequenceCard } from '../../ui/SequenceCard';
import { SettingTile } from '../../ui/SettingTile';
import {
  type RailButton,
  useOfferedRailButtons,
  usePluginRailTabToggle,
  useRailButtonToggle,
} from '../railButtons';
import { getCommandPaletteShortcutLabel } from '../../shortcuts/paletteShortcut';
import { formatShortcut } from '../../shortcuts/shortcuts';
import { SIDEBAR_SWITCH_SETTINGS } from '../../preferences/settingsRegistry';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import { type RegisteredRailTab, usePluginRailTabs } from '../../plugins/railTabs';
import { registeredPlugins } from '../../plugins/registry';
import { pluginRailTabSettingId } from '../settingsSearchIndex';

type AgentInterfaceSettingsProps = {
  className?: string;
};

type SidebarSettingSwitchProps = {
  focusId: string;
  title: string;
  description: string;
};

function SidebarSettingSwitch({
  focusId,
  title,
  description,
  toggle: { checked, saveFailed, setChecked },
}: SidebarSettingSwitchProps & { toggle: ReturnType<typeof useRailButtonToggle> }) {
  const { t } = useTranslation();

  return (
    <SettingTile
      focusId={focusId}
      title={title}
      description={description}
      after={<Switch variant="Primary" value={checked} onChange={setChecked} />}
    >
      {saveFailed && (
        <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
          {t('settings.general.interface.saveFailed')}
        </Text>
      )}
    </SettingTile>
  );
}

function AccountSettingSwitch({
  button,
  ...tile
}: SidebarSettingSwitchProps & { button: RailButton }) {
  return <SidebarSettingSwitch {...tile} toggle={useRailButtonToggle(button)} />;
}

function PluginSettingSwitch({ tab }: { tab: RegisteredRailTab }) {
  const { t } = useTranslation();
  return (
    <SidebarSettingSwitch
      focusId={pluginRailTabSettingId(tab.key)}
      title={tab.label}
      description={tab.description || t('mindroomUi.sidebar.visibilityMenu.showInSidebar')}
      toggle={usePluginRailTabToggle(tab.key)}
    />
  );
}

/**
 * Settings › Sidebar: switches for each icon rail button the deployment offers, split into
 * Navigation, MindRoom and Plugins sections and backed by `io.mindroom.settings` account data.
 */
export function AgentInterfaceSettings({ className }: AgentInterfaceSettingsProps) {
  const { t } = useTranslation();
  const offered = useOfferedRailButtons();
  const pluginTabs = usePluginRailTabs(registeredPlugins, usePluginClientConfig());
  const shortcut = getCommandPaletteShortcutLabel();
  const helpShortcut = formatShortcut('help');
  const sections: Array<{
    id: 'navigation' | 'mindroom';
    title: string;
    switches: Array<[RailButton, string, string]>;
  }> = [
    {
      id: 'navigation',
      title: t('featureUi.settings.sidebar.navigation'),
      switches: [
        [
          'direct',
          t('featureUi.settings.sidebar.direct'),
          t('featureUi.settings.sidebar.directDescription'),
        ],
        [
          'threads',
          t('featureUi.settings.sidebar.threads'),
          t('featureUi.settings.sidebar.threadsDescription'),
        ],
        [
          'explore',
          t('featureUi.settings.sidebar.explore'),
          t('featureUi.settings.sidebar.exploreDescription'),
        ],
        [
          'createSpace',
          t('featureUi.settings.sidebar.createSpace'),
          t('featureUi.settings.sidebar.createSpaceDescription', { shortcut }),
        ],
        [
          'search',
          t('featureUi.settings.sidebar.search'),
          t('featureUi.settings.sidebar.searchDescription', { shortcut }),
        ],
        [
          'help',
          t('featureUi.settings.sidebar.help'),
          t('featureUi.settings.sidebar.helpDescription', { shortcut, helpShortcut }),
        ],
      ],
    },
    {
      id: 'mindroom',
      title: t('featureUi.settings.menu.groups.mindroom'),
      switches: [
        [
          'canvases',
          t('settings.general.interface.showCanvasesInSidebar'),
          t('featureUi.settings.sidebar.canvasesDescription'),
        ],
        [
          'usage',
          t('featureUi.settings.sidebar.usage'),
          t('featureUi.settings.sidebar.usageDescription'),
        ],
        [
          'localMindroom',
          t('featureUi.settings.sidebar.localMindroom'),
          t('featureUi.settings.sidebar.localMindroomDescription'),
        ],
      ],
    },
  ];

  return (
    <>
      {sections
        .map(({ id, title, switches }) => ({
          id,
          title,
          switches: switches.filter(([button]) => offered[button]),
        }))
        .filter(({ switches }) => switches.length > 0)
        .map(({ id, title, switches }) => (
          <Box key={id} direction="Column" gap="100">
            <Text size="L400" data-settings-heading="">
              {title}
            </Text>
            <SequenceCard
              className={className}
              variant="SurfaceVariant"
              direction="Column"
              gap="400"
            >
              {switches.map(([button, label, description]) => (
                <AccountSettingSwitch
                  key={button}
                  focusId={SIDEBAR_SWITCH_SETTINGS[button]}
                  button={button}
                  title={label}
                  description={description}
                />
              ))}
            </SequenceCard>
          </Box>
        ))}
      {pluginTabs.length > 0 && (
        <Box direction="Column" gap="100">
          <Text size="L400" data-settings-heading="">
            {t('featureUi.settings.plugins.title')}
          </Text>
          <SequenceCard className={className} variant="SurfaceVariant" direction="Column" gap="400">
            {pluginTabs.map((tab) => (
              <PluginSettingSwitch key={tab.key} tab={tab} />
            ))}
          </SequenceCard>
        </Box>
      )}
    </>
  );
}
