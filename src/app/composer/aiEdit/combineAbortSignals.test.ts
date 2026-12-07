import { expect, it, vi } from 'vitest';
import { combineAbortSignals } from './combineAbortSignals';

it('combines abort signals and removes listeners without native AbortSignal.any', () => {
  const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
  try {
    const caller = new AbortController();
    const request = new AbortController();
    const removeCaller = vi.spyOn(caller.signal, 'removeEventListener');
    const removeRequest = vi.spyOn(request.signal, 'removeEventListener');
    const combined = combineAbortSignals(caller.signal, request.signal);
    const onAbort = vi.fn();
    combined.signal.addEventListener('abort', onAbort);
    const reason = new Error('request cancelled');
    request.abort(reason);
    expect(combined.signal.reason).toBe(reason);
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(removeCaller).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(removeRequest).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(combineAbortSignals(caller.signal, request.signal).signal.aborted).toBe(true);

    const settled = combineAbortSignals(caller.signal);
    settled.cleanup();
    caller.abort();
    expect(settled.signal.aborted).toBe(false);
  } finally {
    if (original) Object.defineProperty(AbortSignal, 'any', original);
    else Reflect.deleteProperty(AbortSignal, 'any');
  }
});
