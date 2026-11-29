import { vi } from 'vitest';

type Listener = (...args: unknown[]) => void;

export const createEmitter = () => {
  const map = new Map<string, Set<Listener>>();
  const remove = vi.fn((event: string, fn: Listener) => {
    map.get(event)?.delete(fn);
  });
  return {
    on: vi.fn((event: string, fn: Listener) => {
      const set = map.get(event) ?? new Set<Listener>();
      set.add(fn);
      map.set(event, set);
    }),
    off: remove,
    removeListener: remove,
    emit: (event: string, ...args: unknown[]) => {
      map.get(event)?.forEach((fn) => fn(...args));
    },
  };
};
