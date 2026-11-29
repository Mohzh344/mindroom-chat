export const DAY_MS = 24 * 60 * 60 * 1000;

export const THREAD_TIME_FILTER_MIN_DAYS = 1;
export const THREAD_TIME_FILTER_MAX_DAYS = 3650;

export const isThreadTimeFilterDays = (days: unknown): days is number =>
  typeof days === 'number' &&
  Number.isInteger(days) &&
  days >= THREAD_TIME_FILTER_MIN_DAYS &&
  days <= THREAD_TIME_FILTER_MAX_DAYS;
