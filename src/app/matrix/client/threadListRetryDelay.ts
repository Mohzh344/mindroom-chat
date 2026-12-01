import { calculateRetryBackoff, ConnectionError } from 'matrix-js-sdk';

/** The wait doubles from 1 s up to 2^4 s. */
const LONGEST_WAIT_STEP = 4;

/** The wait before asking for a failed page again, or undefined when asking again cannot help. */
export const threadListRetryDelay = (error: unknown, failures: number): number | undefined => {
  const { errcode, httpStatus: status } =
    (error as { errcode?: string; httpStatus?: unknown } | null) ?? {};
  if (errcode === 'M_NOT_FOUND' || errcode === 'M_FORBIDDEN') return undefined;
  const transient =
    error instanceof ConnectionError ||
    status === 429 ||
    (typeof status === 'number' && status >= 500);
  if (!transient) return undefined;
  return calculateRetryBackoff(error, Math.min(failures, LONGEST_WAIT_STEP), true);
};
