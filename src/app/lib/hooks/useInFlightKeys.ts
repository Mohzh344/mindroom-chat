import { useCallback, useRef, useState } from 'react';

export const useInFlightKeys = () => {
  const keysRef = useRef(new Set<string>());
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => new Set());
  const run = useCallback(
    async (key: string, task: () => Promise<void>, onError: (err: unknown) => void) => {
      if (keysRef.current.has(key)) return false;
      keysRef.current.add(key);
      setKeys(new Set(keysRef.current));
      try {
        await task();
        return true;
      } catch (err) {
        onError(err);
        return false;
      } finally {
        keysRef.current.delete(key);
        setKeys(new Set(keysRef.current));
      }
    },
    []
  );
  return [keys, run] as const;
};
