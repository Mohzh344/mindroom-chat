import { Button, Spinner, Text } from 'folds';
import { needsDesktopAccessRevoke } from '../lib/desktopAccessStatus';
import type { DesktopAccessSnapshot } from '../lib/desktopBridge';
import { SettingTile } from '../ui/SettingTile';
import { SettingsSection } from '../ui/settings/SettingsSection';
import { extractAgentName, useDesktopT } from './desktopAccessHelpers';

type OtherAccountsSectionProps = {
  snapshot: DesktopAccessSnapshot | null;
  activeAccountKey: string;
  disabled: boolean;
  revokingAccountKey: string | null;
  onRevoke: (accountKey: string) => void;
};

/** Exposes other accounts' state and revoke actions without exposing their access controls. */
export function OtherAccountsSection({
  snapshot,
  activeAccountKey,
  disabled,
  revokingAccountKey,
  onRevoke,
}: OtherAccountsSectionProps) {
  const dt = useDesktopT();
  const accounts = Object.values(snapshot?.accounts ?? {}).filter(
    ({ accountKey, status }) =>
      accountKey !== activeAccountKey &&
      (needsDesktopAccessRevoke(status) || status.pairing.session_state === 'ready')
  );
  if (accounts.length === 0) return null;

  return (
    <SettingsSection
      title={dt('featureUi.desktopAccess.settings.otherAccounts', 'Other accounts on this Mac')}
    >
      {accounts.map((account) => {
        const { accountKey, homeserver, userId, status } = account;
        const accountLabel = userId ?? accountKey;
        const agents = status.config.controllers.flatMap((ctrl) =>
          ctrl.allowed_agent_names.length > 0
            ? ctrl.allowed_agent_names
            : [extractAgentName(ctrl.user_id)]
        );
        const connection =
          status.bridge.state === 'control' || status.bridge.state === 'observe_only'
            ? dt('featureUi.desktopAccess.settings.statusActive', 'Active')
            : dt('featureUi.desktopAccess.settings.statusStopped', 'Stopped');
        const summary = [
          dt(
            'featureUi.desktopAccess.settings.otherAccountConnection',
            'Computer access: {{connection}}',
            { connection }
          ),
        ];
        if (status.pairing.session_state === 'ready') {
          summary.push(dt('featureUi.desktopAccess.settings.otherAccountSignedIn', 'Signed in'));
        }
        if (status.browser?.extension === 'connected') {
          summary.push(
            dt('featureUi.desktopAccess.settings.otherAccountBrowserConnected', 'Browser connected')
          );
        }
        return (
          <SettingTile
            key={accountKey}
            title={accountLabel}
            description={homeserver ?? undefined}
            after={
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Critical"
                fill="None"
                aria-label={dt(
                  'featureUi.desktopAccess.settings.revokeAccessForAccount',
                  'Revoke access for {{userId}} ({{homeserver}})',
                  { userId: accountLabel, homeserver: homeserver ?? '' }
                )}
                disabled={disabled || !needsDesktopAccessRevoke(status)}
                before={revokingAccountKey === accountKey ? <Spinner size="100" /> : undefined}
                onClick={() => onRevoke(accountKey)}
              >
                <Text size="B300">
                  {dt('featureUi.desktopAccess.settings.revokeAccount', 'Revoke Access')}
                </Text>
              </Button>
            }
          >
            <Text size="T200" priority="300">
              {summary.join(' · ')}
            </Text>
            <Text size="T200" priority="300">
              {agents.length > 0
                ? dt(
                    'featureUi.desktopAccess.settings.otherAccountAgents',
                    'Paired agents: {{agents}}',
                    { agents: [...new Set(agents)].join(', ') }
                  )
                : dt(
                    'featureUi.desktopAccess.settings.noPairedAgentsTitle',
                    'No agents paired yet'
                  )}
            </Text>
          </SettingTile>
        );
      })}
    </SettingsSection>
  );
}
