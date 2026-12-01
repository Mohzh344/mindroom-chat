import { getAiRunInfo, isFinishedAgentReply } from '../../matrix/protocol/aiRun';

/** Run metadata stays on the effective event, even when its body is stored in a sidecar. */
export const shouldShowSteeredSeam = (content: Record<string, unknown>): boolean => {
  const run = getAiRunInfo(content);
  return run?.endedFor === 'steer' && !run.error && isFinishedAgentReply(content);
};
