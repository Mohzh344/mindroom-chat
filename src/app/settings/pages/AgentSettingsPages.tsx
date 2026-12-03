import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Button, Text, color } from 'folds';
import { isBundledApp } from '../../lib/nativeShell';
import { SettingTile } from '../../ui/SettingTile';
import { SettingsPageFrame, type SettingsPageProps } from '../../ui/settings/SettingsPageFrame';
import { SettingsSection } from '../../ui/settings/SettingsSection';
import { SettingSwitchTile } from '../../ui/settings/SettingSwitchTile';
import { ChoiceButton } from '../../ui/settings/ChoiceButton';
import { AdvancedFold } from '../../ui/settings/AdvancedFold';
import { SequenceCardStyle } from '../../ui/settings/styles.css';
import { useSetting } from '../../preferences/useSetting';
import { settingsAtom } from '../../preferences/settings';
import { MID_TURN_CHOICES } from '../../composer/ComposerSendButton';
import { useComputerApiUrls } from '../../computer/useComputerApiUrl';
import { ComputerSettings } from '../../computer/ComputerSettings';
import { useComputerServicePreference } from '../../computer/computerServiceSettings';
import { ConnectedAccountsTile } from '../../connections/ConnectionsSettings';

/** The mode a tap on Send or Enter sends with while an agent replies; a hold picks another. */
function MidTurnSendTile() {
  const { t } = useTranslation();
  const [mode, setMode] = useSetting(settingsAtom, 'midTurnSend');
  const label = t('composer.midTurn.settingTitle');

  return (
    <SettingTile
      focusId="midTurnSend"
      title={label}
      description={t('composer.midTurn.settingDescription')}
      after={
        <ChoiceButton
          label={label}
          value={mode}
          choices={MID_TURN_CHOICES.map((choice) => ({
            value: choice.mode,
            label: t(choice.label),
          }))}
          onChoose={setMode}
        />
      }
    />
  );
}

/**
 * MindRoom › Agents & servers: replying and message defaults for agents, connected accounts,
 * and the MindRoom server this account uses on this device for agents' computers.
 */
export function MindroomSettingsPage({ requestClose }: SettingsPageProps) {
  const { t } = useTranslation();
  const { urls, discovered } = useComputerApiUrls();
  const [, setPreference] = useComputerServicePreference();
  const [saveFailed, setSaveFailed] = useState(false);
  // Servers found from the agents are in use for computers but not saved, and secret requests
  // accept only a saved origin. Offer each found server so the user can pick one even when rooms'
  // agents publish several; saving one sets the account's server for every room on this device.
  const foundServers = (discovered ? urls : []).map((url) => ({ url, parsed: new URL(url) }));
  const hostCounts = new Map<string, number>();
  foundServers.forEach(({ parsed }) =>
    hostCounts.set(parsed.host, (hostCounts.get(parsed.host) ?? 0) + 1)
  );
  const singleFound = foundServers.length === 1 ? foundServers[0] : undefined;
  const multipleFound = foundServers.length > 1;
  let description = t('featureUi.settings.computers.inUseNone');
  if (multipleFound) description = t('featureUi.settings.computers.foundNotSavedChoose');
  else if (urls.length > 0) description = urls.join(', ');

  const saveServerButton = ({ url, parsed }: { url: string; parsed: URL }) => (
    <Button
      onClick={() => setSaveFailed(!setPreference(url))}
      variant="Secondary"
      fill="Soft"
      size="300"
      radii="300"
    >
      <Text size="B300">
        {t('featureUi.settings.computers.useServer', {
          host: (hostCounts.get(parsed.host) ?? 0) > 1 ? parsed.origin : parsed.host,
        })}
      </Text>
    </Button>
  );

  return (
    <SettingsPageFrame
      title={t('featureUi.settings.menu.pages.agentsServers')}
      requestClose={requestClose}
    >
      <SettingsSection title={t('featureUi.settings.sections.replying')}>
        <MidTurnSendTile />
      </SettingsSection>
      <SettingsSection title={t('settings.general.messages.sectionTitle')}>
        <SettingSwitchTile
          focusId="showToolCalls"
          setting="showToolCalls"
          title={t('mindroomUi.messages.showToolCalls')}
          description={t('mindroomUi.messages.showToolCallsDescription')}
        />
        <SettingSwitchTile
          focusId="showUsageDetails"
          setting="showUsageDetails"
          title={t('mindroomUi.subagents.showUsageDetails')}
          description={t('mindroomUi.subagents.showUsageDetailsDescription')}
        />
      </SettingsSection>
      <SettingsSection title={t('featureUi.settings.sections.connectionsComputers')}>
        {!isBundledApp() && <ConnectedAccountsTile />}
        <SettingTile
          focusId="computerServerInUse"
          title={t('featureUi.settings.computers.inUse')}
          description={description}
          after={singleFound !== undefined && saveServerButton(singleFound)}
        >
          {singleFound !== undefined && (
            <Text priority="300" size="T200">
              {t('featureUi.settings.computers.foundNotSaved')}
            </Text>
          )}
          {multipleFound && (
            <Box direction="Column" gap="300">
              {foundServers.map((server) => (
                <SettingTile
                  key={server.url}
                  description={server.url}
                  after={saveServerButton(server)}
                />
              ))}
            </Box>
          )}
          {foundServers.length > 0 && saveFailed && (
            <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
              {t('settings.general.computers.saveFailed')}
            </Text>
          )}
        </SettingTile>
      </SettingsSection>
      <AdvancedFold>
        <ComputerSettings className={SequenceCardStyle} />
      </AdvancedFold>
    </SettingsPageFrame>
  );
}
