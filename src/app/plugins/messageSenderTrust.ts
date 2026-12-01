import { getMxIdServer } from '../matrix/matrix';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';

export const trustsMessageSender = (trust: unknown, sender: string, viewerId: string): boolean => {
  if (trust !== 'server') return isMindroomAgentUserIdForViewer(sender, viewerId);
  const server = getMxIdServer(sender);
  return !!server && server === getMxIdServer(viewerId);
};
