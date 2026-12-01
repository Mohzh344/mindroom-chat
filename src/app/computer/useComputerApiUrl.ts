import { useAtomValue } from 'jotai';
import { useClientConfig } from '../config/useClientConfig';
import { useAgentServerDiscovery } from './useAgentServers';
import { resolveComputerApiUrl } from './api';
import {
  computerServicePreferenceAtom,
  resolveComputerServiceUrl,
} from './computerServiceSettings';

/**
 * The MindRoom server origin: the user's setting, else the deployment's, else `discoveredUrl`, one that
 * the room's agents published. A user who turned computers off keeps them off.
 */
export const useComputerApiUrl = (discoveredUrl?: string): string | undefined => {
  const preference = useAtomValue(computerServicePreferenceAtom);
  const config = useClientConfig();
  // An unusable deployment value counts as unset, as it does in Settings.
  const deploymentUrl = resolveComputerApiUrl(config.mindroom?.computers?.apiUrl);
  return resolveComputerServiceUrl(preference, deploymentUrl ?? discoveredUrl);
};

/**
 * Every MindRoom server to offer outside a room: the configured one, else each one agents published,
 * which `discovered` marks so a token for one is requested only after the homeserver confirms binding.
 * `pending` and `unavailable` describe eligible published servers waiting on that check or blocked by
 * a failed check, respectively.
 */
export const useComputerApiUrls = () => {
  const preference = useAtomValue(computerServicePreferenceAtom);
  const configured = useComputerApiUrl();
  const discovery = useAgentServerDiscovery(preference !== '' && configured === undefined);
  return configured
    ? { urls: [configured], discovered: false, pending: false, unavailable: false }
    : { ...discovery, discovered: true };
};
