import { isLoopbackOrigin, trustedServerOrigins } from '../../computer/agentServer';
import { resolveComputerApiUrl } from '../../computer/api';
import type { ClientConfig } from '../../config/useClientConfig';
import type { WatchServerConfig } from '../../native/nativeWatch';

/** The deployment's trusted origins, with a stable order and no device-local endpoints. */
export const buildWatchServerConfig = (
  userId: string,
  computers: NonNullable<ClientConfig['mindroom']>['computers']
): WatchServerConfig => {
  const configuredUrl: unknown = computers?.apiUrl;
  const defaultApiUrl =
    typeof configuredUrl === 'string' ? resolveComputerApiUrl(configuredUrl) : undefined;
  const trusted = trustedServerOrigins({
    apiUrl: defaultApiUrl,
    trustedApiUrls: computers?.trustedApiUrls,
  });
  return {
    userId,
    ...(defaultApiUrl && !isLoopbackOrigin(defaultApiUrl) ? { defaultApiUrl } : {}),
    ...(trusted && {
      trustedApiOrigins: [...trusted].filter((origin) => !isLoopbackOrigin(origin)).sort(),
    }),
  };
};
