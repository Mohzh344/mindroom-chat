// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../../config/useClientConfig';
import type { WatchServerConfig, WatchStatus, WatchThread } from '../../native/nativeWatch';
import { OPENED_FROM_OUTSIDE_STATE } from '../../routes/historyStack';
import { WatchHandoffFeature } from './WatchHandoffFeature';

const state = vi.hoisted(() => ({
  listener: undefined as ((thread: WatchThread) => void) | undefined,
  synced: false,
  joined: new Set<string>(['!room:x']),
  navigateRoom: vi.fn(),
}));
const native = vi.hoisted(() => ({
  available: false,
  statusChanged: undefined as (() => void) | undefined,
  status: vi.fn<() => Promise<WatchStatus>>(),
  send: vi.fn<(config: WatchServerConfig) => Promise<void>>(),
}));
vi.mock('../../native/nativeWatch', () => ({
  isNativeWatchAvailable: () => native.available,
  getWatchStatus: native.status,
  sendWatchServerConfig: native.send,
  onWatchStatusChanged: async (listener: () => void) => {
    native.statusChanged = listener;
    return () => {
      if (native.statusChanged === listener) native.statusChanged = undefined;
    };
  },
  onWatchOpenThread: async (listener: (thread: WatchThread) => void) => {
    state.listener = listener;
    return () => {
      state.listener = undefined;
    };
  },
}));
vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoom: state.navigateRoom }),
}));
vi.mock('../../matrix/ClientStartupContext', () => ({
  useClientStartupContext: () => ({ hasCompletedInitialSync: state.synced }),
}));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getSafeUserId: () => '@bas:x',
    getRoom: (roomId: string) =>
      state.joined.has(roomId) ? { getMyMembership: () => 'join' } : null,
  }),
}));

const signedIn: WatchStatus = {
  paired: true,
  installed: true,
  reachable: false,
  device: { userId: '@bas:x', deviceId: 'WATCH', deviceKey: 'KEY' },
};

const configured = (apiUrl: string) => (
  <ClientConfigProvider value={{ mindroom: { computers: { apiUrl } } }}>
    <WatchHandoffFeature />
  </ClientConfigProvider>
);

describe('WatchHandoffFeature', () => {
  beforeEach(() => {
    native.available = false;
    native.status.mockReset().mockResolvedValue(signedIn);
    native.send.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    state.synced = false;
  });

  it('opens a handed-off thread once the first sync is done', async () => {
    const view = render(<WatchHandoffFeature />);
    await act(async () => undefined);
    await act(async () => state.listener?.({ roomId: '!room:x', threadId: '$root' }));
    expect(state.navigateRoom).not.toHaveBeenCalled();
    state.synced = true;
    view.rerender(<WatchHandoffFeature />);
    expect(state.navigateRoom).toHaveBeenCalledWith('!room:x', '$root', {
      state: OPENED_FROM_OUTSIDE_STATE,
    });
  });

  it('ignores a thread the watch opened as another account', async () => {
    state.synced = true;
    render(<WatchHandoffFeature />);
    await act(async () => undefined);
    await act(async () =>
      state.listener?.({ roomId: '!room:x', threadId: '$root', userId: '@anna:x' })
    );
    expect(state.navigateRoom).not.toHaveBeenCalled();
  });

  it('ignores a room this account is not in', async () => {
    state.synced = true;
    render(<WatchHandoffFeature />);
    await act(async () => undefined);
    await act(async () => state.listener?.({ roomId: '!other:x', threadId: '$root' }));
    expect(state.navigateRoom).not.toHaveBeenCalled();
  });

  it('does not check the native watch on other platforms', async () => {
    render(configured('https://example.org'));
    await act(async () => undefined);
    expect(native.status).not.toHaveBeenCalled();
    expect(native.send).not.toHaveBeenCalled();
  });

  it.each([
    { ...signedIn, paired: false },
    { ...signedIn, installed: false },
    { ...signedIn, device: undefined },
    { ...signedIn, device: { userId: '@anna:x', deviceId: 'WATCH', deviceKey: 'KEY' } },
  ])('skips config when no installed watch for this account is available: %j', async (status) => {
    native.available = true;
    native.status.mockResolvedValue(status);
    render(configured('https://example.org'));
    await act(async () => undefined);
    expect(native.send).not.toHaveBeenCalled();
  });

  it('syncs the current config once and sends changes even when the watch is unreachable', async () => {
    native.available = true;
    const view = render(configured('https://example.org'));
    await act(async () => undefined);
    view.rerender(configured('HTTPS://EXAMPLE.ORG/'));
    await act(async () => undefined);
    expect(native.send).toHaveBeenCalledExactlyOnceWith({
      userId: '@bas:x',
      defaultApiUrl: 'https://example.org',
      trustedApiOrigins: ['https://example.org'],
    });

    view.rerender(configured('https://other.example.org'));
    await act(async () => undefined);
    expect(native.send).toHaveBeenCalledTimes(2);
    expect(native.send).toHaveBeenLastCalledWith({
      userId: '@bas:x',
      defaultApiUrl: 'https://other.example.org',
      trustedApiOrigins: ['https://other.example.org'],
    });
  });

  it('syncs when WatchConnectivity activates after the initial status check', async () => {
    native.available = true;
    native.status.mockResolvedValueOnce({ ...signedIn, paired: false, installed: false });
    const view = render(configured('https://example.org'));
    await act(async () => undefined);
    expect(native.send).not.toHaveBeenCalled();
    await act(async () => native.statusChanged?.());
    expect(native.send).toHaveBeenCalledExactlyOnceWith({
      userId: '@bas:x',
      defaultApiUrl: 'https://example.org',
      trustedApiOrigins: ['https://example.org'],
    });
    view.unmount();
    expect(native.statusChanged).toBeUndefined();
  });

  it('does not send stale config when an older watch status check finishes last', async () => {
    native.available = true;
    let resolveOlder!: (status: WatchStatus) => void;
    native.status.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOlder = resolve;
        })
    );
    const view = render(configured('https://example.org'));
    await act(async () => undefined);
    view.rerender(configured('https://other.example.org'));
    await act(async () => {
      resolveOlder(signedIn);
    });
    expect(native.send).toHaveBeenCalledExactlyOnceWith({
      userId: '@bas:x',
      defaultApiUrl: 'https://other.example.org',
      trustedApiOrigins: ['https://other.example.org'],
    });
  });
});
