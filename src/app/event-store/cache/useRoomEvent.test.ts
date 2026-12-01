import React, { useEffect } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useRoomEvent } from './useRoomEvent';
import { usePinnedThreadEvents } from '../../threads/usePinnedThreadEvents';

const pins = vi.hoisted(() => ({ ids: ['$old', '$reply', '$deleted'] }));
vi.mock('../threads/useThreadPinning', () => ({ usePinnedEventIds: () => pins.ids }));

const fetchRoomEventMock = vi.fn();
const getCryptoMock = vi.fn();
const loadCachedRoomEventMock = vi.fn();
const loadCachedThreadEventMock = vi.fn();
const useActiveSessionMock = vi.fn();
const matrixClientMock = createClient({
  baseUrl: 'https://example.org',
  userId: '@alice:example.org',
});
vi.spyOn(matrixClientMock, 'fetchRoomEvent').mockImplementation((...args) =>
  fetchRoomEventMock(...args)
);
vi.spyOn(matrixClientMock, 'getCrypto').mockImplementation(() => getCryptoMock());

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => matrixClientMock,
}));

vi.mock('../../matrix/session/useSessionStore', () => ({
  useActiveSession: () => useActiveSessionMock(),
}));

vi.mock('./eventRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./eventRepository')>()),
  loadCachedRoomEvent: (...args: unknown[]) => loadCachedRoomEventMock(...args),
  loadCachedThreadEvent: (...args: unknown[]) => loadCachedThreadEventMock(...args),
}));

const flushAsyncWork = async (ticks = 5) => {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
};

const makeRoom = () =>
  ({
    findEventById: vi.fn(() => undefined),
    getUnfilteredTimelineSet: () => ({ getTimelines: () => [] }),
    on: vi.fn(),
    removeListener: vi.fn(),
    roomId: '!room:example.org',
  }) as any;

const makeRawEvent = (eventId: string) => ({
  content: { body: `body-${eventId}` },
  event_id: eventId,
  origin_server_ts: 123,
  type: 'm.room.message',
});

const EventProbe = ({
  eventId,
  getLocally,
  onEvent,
  options,
}: {
  eventId: string;
  getLocally?: () => MatrixEvent | undefined;
  onEvent: (event: MatrixEvent | undefined | null) => void;
  options?: { threadId?: string };
}) => {
  const event = useRoomEvent(makeRoom(), eventId, getLocally, options);

  useEffect(() => {
    onEvent(event);
  }, [event, onEvent]);

  return null;
};

describe('useRoomEvent', () => {
  it('skips reading a pin from IndexedDB without an active session', async () => {
    pins.ids = ['$old'];
    useActiveSessionMock.mockReturnValue(undefined);
    fetchRoomEventMock.mockResolvedValue(makeRawEvent('$old'));
    const room = new Room('!room:example.org', matrixClientMock, '@alice:example.org');
    function Probe() {
      usePinnedThreadEvents(room, true);
      return null;
    }
    let renderer!: ReturnType<typeof create>;
    try {
      await act(async () => {
        renderer = create(React.createElement(Probe));
      });
      expect(loadCachedRoomEventMock).not.toHaveBeenCalled();
      expect(fetchRoomEventMock).toHaveBeenCalledOnce();
      expect(room.getKnownEvent('$old')?.getId()).toBe('$old');
    } finally {
      act(() => renderer.unmount());
    }
  });
  afterEach(() => {
    pins.ids = ['$old', '$reply', '$deleted'];
    fetchRoomEventMock.mockReset();
    getCryptoMock.mockReset();
    loadCachedRoomEventMock.mockReset();
    loadCachedThreadEventMock.mockReset();
    useActiveSessionMock.mockReset();
  });

  it('uses local thread event lookups before cache or network', async () => {
    const localEvent = new MatrixEvent(makeRawEvent('$local'));
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue({ sessionId: 'session-1' });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$local',
              getLocally: () => localEvent,
              onEvent,
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork();
      });

      expect(onEvent).toHaveBeenLastCalledWith(localEvent);
      expect(loadCachedThreadEventMock).not.toHaveBeenCalled();
      expect(loadCachedRoomEventMock).not.toHaveBeenCalled();
      expect(fetchRoomEventMock).not.toHaveBeenCalled();
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });

  it('hydrates a thread reply target from thread cache before network', async () => {
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue({ sessionId: 'session-1' });
    loadCachedThreadEventMock.mockResolvedValue(makeRawEvent('$thread-reply'));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$thread-reply',
              onEvent,
              options: { threadId: '$thread-root' },
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork(10);
      });

      const resolvedEvent = onEvent.mock.calls.at(-1)?.[0] as MatrixEvent | undefined;
      expect(resolvedEvent?.getId()).toBe('$thread-reply');
      expect(loadCachedThreadEventMock).toHaveBeenCalledWith(
        'session-1',
        '!room:example.org',
        '$thread-root',
        '$thread-reply'
      );
      expect(fetchRoomEventMock).not.toHaveBeenCalled();
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });

  it('hydrates a reply target from room cache before network', async () => {
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue({ sessionId: 'session-1' });
    loadCachedThreadEventMock.mockResolvedValue(undefined);
    loadCachedRoomEventMock.mockResolvedValue(makeRawEvent('$room-reply'));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$room-reply',
              onEvent,
              options: { threadId: '$thread-root' },
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork(10);
      });

      const resolvedEvent = onEvent.mock.calls.at(-1)?.[0] as MatrixEvent | undefined;
      expect(resolvedEvent?.getId()).toBe('$room-reply');
      expect(loadCachedRoomEventMock).toHaveBeenCalledWith(
        'session-1',
        '!room:example.org',
        '$room-reply'
      );
      expect(fetchRoomEventMock).not.toHaveBeenCalled();
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });

  it('falls back to network when cache reads fail', async () => {
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue({ sessionId: 'session-1' });
    loadCachedThreadEventMock.mockRejectedValue(new Error('thread cache unavailable'));
    loadCachedRoomEventMock.mockRejectedValue(new Error('room cache unavailable'));
    fetchRoomEventMock.mockResolvedValue(makeRawEvent('$network-reply'));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$network-reply',
              onEvent,
              options: { threadId: '$thread-root' },
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork(10);
      });

      const resolvedEvent = onEvent.mock.calls.at(-1)?.[0] as MatrixEvent | undefined;
      expect(resolvedEvent?.getId()).toBe('$network-reply');
      expect(fetchRoomEventMock).toHaveBeenCalledWith('!room:example.org', '$network-reply');
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });

  // The retry behavior below is driven by the hook's own per-query `retry`
  // predicate: these QueryClients deliberately do NOT set a default `retry`
  // (per-query options take precedence over defaults anyway), only a zero
  // retry delay, which the hook does not override.

  it('does not retry M_NOT_FOUND fetches and settles to null', async () => {
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue(undefined);
    fetchRoomEventMock.mockRejectedValue(
      Object.assign(new Error('event not found'), { errcode: 'M_NOT_FOUND' })
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: () => 0 } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$missing-forever',
              onEvent,
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork(20);
      });

      expect(onEvent).toHaveBeenLastCalledWith(null);
      expect(fetchRoomEventMock).toHaveBeenCalledTimes(1);
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });

  it('retries transient fetch failures before settling to null', async () => {
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue(undefined);
    fetchRoomEventMock.mockRejectedValue(new Error('gateway timeout'));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: () => 0 } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$flaky-fetch',
              onEvent,
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork(30);
      });

      expect(onEvent).toHaveBeenLastCalledWith(null);
      // Initial attempt plus the predicate's failureCount < 3 retries.
      expect(fetchRoomEventMock).toHaveBeenCalledTimes(4);
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });
});
