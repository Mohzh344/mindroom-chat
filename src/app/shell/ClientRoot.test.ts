import { getEventListeners } from 'node:events';
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ClientEvent, SyncState } from 'matrix-js-sdk';
import type { ISyncStateData } from 'matrix-js-sdk/lib/sync';
import { QueryClient, useQueryClient } from '@tanstack/react-query';
import { ClientRoot, hasCachedClientShell } from './ClientRoot';
import { SpecVersions } from './SpecVersions';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { useClientConfig } from '../config/useClientConfig';
import { StoredSession } from '../matrix/session/sessions';
import { initClient } from '../account/lifecycle/initMatrix';
import {
  clearAllCacheAndReload,
  removeCurrentClientSessionAndReload,
} from '../account/lifecycle/sessionLifecycle';
import { startClient } from '../matrix/client/clientSyncPolicy';
import { MissingCryptoStoreError } from '../matrix/client/cryptoStoreContinuity';
import { clearSecretStorageKeys } from '../matrix/client/secretStorageKeys';
import { matchesEnum } from '../lib/matchesEnum';
import { claimClientStartup } from '../lib/startupTimeline';

const { passthrough } = vi.hoisted(() => ({
  passthrough: 'div',
}));

vi.mock('folds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('folds')>();
  return {
    ...actual,
    Box: passthrough,
    Button: passthrough,
    Dialog: passthrough,
    Icon: passthrough,
    IconButton: passthrough,
    Icons: {
      VerticalDots: 'VerticalDots',
    },
    Menu: passthrough,
    MenuItem: passthrough,
    PopOut: passthrough,
    Spinner: passthrough,
    Text: passthrough,
    config: {
      ...actual.config,
      space: {
        ...actual.config.space,
        S100: '4px',
        S400: '16px',
      },
    },
  };
});

vi.mock('matrix-js-sdk/lib/http-api/interface', () => ({
  HttpApiEvent: {
    SessionLoggedOut: 'Session.logged_out',
  },
}));

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('../lib/startupTimeline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/startupTimeline')>()),
  claimClientStartup: vi.fn(),
}));

vi.mock('../account/lifecycle/initMatrix', () => ({
  initClient: vi.fn(),
}));
vi.mock('../account/lifecycle/sessionLifecycle', () => ({
  clearAllCacheAndReload: vi.fn().mockResolvedValue(undefined),
  logoutClient: vi.fn().mockResolvedValue(undefined),
  removeCurrentClientSessionAndReload: vi.fn().mockResolvedValue(undefined),
  removeSessionAndReload: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../matrix/client/clientSyncPolicy', () => ({
  startClient: vi.fn(),
}));

vi.mock('../matrix/client/secretStorageKeys', () => ({
  clearSecretStorageKeys: vi.fn(),
}));

vi.mock('../ui/splash/SplashScreen', () => ({
  SplashScreen: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
vi.mock('../ui/splash/BrandedSplashScreen', () => ({
  MindRoomSplashScreen: ({
    children,
    loadingMessages,
  }: {
    children?: React.ReactNode;
    loadingMessages?: string[];
  }) => React.createElement('div', null, loadingMessages?.[0] ?? 'Loading MindRoom', children),
}));

vi.mock('../matrix/ServerConfigsLoader', () => ({
  ServerConfigsLoader: ({
    mx,
    children,
  }: {
    mx?: unknown;
    children: (config: unknown) => React.ReactNode;
  }) => {
    if (!mx) {
      throw new Error('ServerConfigsLoader missing mx prop');
    }

    return React.createElement(
      'div',
      null,
      children({ capabilities: {}, mediaConfig: {}, authMetadata: undefined })
    );
  },
}));

vi.mock('../matrix/hooks/useCapabilities', () => ({
  CapabilitiesProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('../matrix/hooks/useMediaConfig', () => ({
  MediaConfigProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  MatrixClientProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('./SpecVersions', () => ({
  SpecVersions: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('./SyncStatus', () => ({
  // Catching up until the sync loop has reported, as the real one says.
  SyncStatus: ({ reported }: { reported?: boolean }) =>
    React.createElement('div', null, reported === false ? 'Catching up...' : 'sync'),
}));

vi.mock('../matrix/session/useSessionStore', () => ({
  useActiveSession: vi.fn(),
  useStoredSessions: () => [],
}));

vi.mock('../config/useClientConfig', () => ({
  useClientConfig: vi.fn(() => ({})),
}));

let currentSession: StoredSession | undefined;

type SyncHandler = (
  current: SyncState | null,
  previous: SyncState | null,
  data?: ISyncStateData
) => void;

type MockClient = {
  stopClient: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  once: ReturnType<typeof vi.fn>;
  removeListener: ReturnType<typeof vi.fn>;
  getRooms: ReturnType<typeof vi.fn>;
  getSyncState: ReturnType<typeof vi.fn>;
  // SyncEngine (ISSUE-207 P3.1) reads these to derive its
  // session id at construction time.
  getHomeserverUrl: ReturnType<typeof vi.fn>;
  getSafeUserId: ReturnType<typeof vi.fn>;
  store: {
    getSyncToken: ReturnType<typeof vi.fn>;
  };
  emitSync: (
    current?: SyncState | null,
    previous?: SyncState | null,
    data?: ISyncStateData
  ) => void;
};

const createMockClient = (
  options: { cachedRooms?: number; syncToken?: string | null } = {}
): MockClient => {
  let syncHandler: SyncHandler | undefined;
  const cachedRooms = options.cachedRooms ?? 0;
  const syncToken = options.syncToken ?? null;
  let syncState: SyncState | null = null;

  return {
    stopClient: vi.fn(),
    on: vi.fn((event: string, handler: SyncHandler) => {
      if (matchesEnum(event, ClientEvent.Sync)) syncHandler = handler;
    }),
    once: vi.fn(),
    removeListener: vi.fn((event: string, handler: SyncHandler) => {
      if (matchesEnum(event, ClientEvent.Sync) && syncHandler === handler) {
        syncHandler = undefined;
      }
    }),
    getRooms: vi.fn(() =>
      Array.from({ length: cachedRooms }, (_, index) => ({ roomId: `!room${index}` }))
    ),
    getSyncState: vi.fn(() => syncState),
    getHomeserverUrl: vi.fn(() => 'https://example.test'),
    getSafeUserId: vi.fn(() => '@alice:example.test'),
    store: {
      getSyncToken: vi.fn(() => syncToken),
    },
    emitSync: (current = SyncState.Syncing, previous = SyncState.Prepared, data) => {
      syncState = current;
      syncHandler?.(current, previous, data);
    },
  };
};

const flushEffects = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const renderClientRoot = (children: React.ReactNode = React.createElement('div', null, 'child')) =>
  React.createElement(
    MemoryRouter,
    {
      initialEntries: ['/home/'],
    },
    React.createElement(
      Routes,
      null,
      React.createElement(Route, {
        path: '/login/*',
        element: React.createElement(React.Fragment, null, 'login page'),
      }),
      React.createElement(Route, {
        path: '*',
        element: React.createElement(ClientRoot, null, children),
      })
    )
  );

const hasRenderedText = (renderer: ReactTestRenderer | undefined, text: string): boolean =>
  !!renderer?.root.findAll((node) => typeof node.type === 'string' && node.children.includes(text))
    .length;

describe('ClientRoot', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
    currentSession = undefined;
    // Vitest 4's restoreAllMocks restores spies only; resetAllMocks clears the mocks' calls too.
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.mocked(useClientConfig).mockReturnValue({});
  });

  it('switches clients when the active session changes', async () => {
    vi.mocked(claimClientStartup).mockReturnValueOnce(vi.fn());
    vi.mocked(clearSecretStorageKeys).mockClear();
    const clientA = createMockClient();
    const clientB = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockImplementation(async (session) =>
      session.sessionId === 'session-a' ? (clientA as never) : (clientB as never)
    );
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(initClient).toHaveBeenCalledWith(currentSession, expect.anything());
    expect(vi.mocked(startClient)).toHaveBeenCalledTimes(1);

    currentSession = {
      sessionId: 'session-b',
      baseUrl: 'https://matrix.org',
      userId: '@bob:matrix.org',
      deviceId: 'DEVICE_B',
      accessToken: 'token-b',
      lastUsedAt: 2,
    };

    await act(async () => {
      renderer?.update(renderClientRoot());
      await flushEffects();
    });

    expect(initClient).toHaveBeenLastCalledWith(currentSession, undefined);
    expect(vi.mocked(startClient)).toHaveBeenCalledTimes(2);
    expect(clientA.stopClient).toHaveBeenCalledTimes(1);
    expect(clientB.stopClient).not.toHaveBeenCalled();
    expect(vi.mocked(clearSecretStorageKeys)).toHaveBeenCalledTimes(1);
  });

  it('unmounts the old account shell in the same render that switches sessions', async () => {
    const clientA = createMockClient({ cachedRooms: 1 });
    let resolveClientB: ((client: MockClient) => void) | undefined;
    const clientBPromise = new Promise<MockClient>((resolve) => {
      resolveClientB = resolve;
    });

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };
    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockImplementation(async (session) =>
      session.sessionId === 'session-a' ? (clientA as never) : (clientBPromise as never)
    );
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });
    expect(hasRenderedText(renderer, 'child')).toBe(true);

    currentSession = {
      sessionId: 'session-b',
      baseUrl: 'https://matrix.org',
      userId: '@bob:matrix.org',
      deviceId: 'DEVICE_B',
      accessToken: 'token-b',
      lastUsedAt: 2,
    };

    act(() => {
      renderer?.update(renderClientRoot());
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Loading MindRoom')).toBe(true);

    resolveClientB?.(createMockClient());
    await act(flushEffects);
  });

  it('uses a fresh authenticated query cache when the active account changes', async () => {
    const clientA = createMockClient({ cachedRooms: 1 });
    const clientB = createMockClient({ cachedRooms: 1 });
    const observations: Array<{
      sessionId: string;
      queryClient: QueryClient;
      cachedOwner: string | undefined;
    }> = [];

    const AccountQuery = () => {
      const renderedSession = currentSession;
      const accountQueryClient = useQueryClient();
      React.useEffect(() => {
        if (renderedSession?.sessionId === 'session-a') {
          accountQueryClient.setQueryData(['shared-account-query'], renderedSession.userId);
        }
      }, [accountQueryClient, renderedSession]);
      if (renderedSession) {
        observations.push({
          sessionId: renderedSession.sessionId,
          queryClient: accountQueryClient,
          cachedOwner: accountQueryClient.getQueryData(['shared-account-query']),
        });
      }
      return null;
    };

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };
    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockImplementation(async (session) =>
      session.sessionId === 'session-a' ? (clientA as never) : (clientB as never)
    );
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot(React.createElement(AccountQuery)));
      await flushEffects();
    });

    currentSession = {
      sessionId: 'session-b',
      baseUrl: 'https://matrix.org',
      userId: '@bob:matrix.org',
      deviceId: 'DEVICE_B',
      accessToken: 'token-b',
      lastUsedAt: 2,
    };

    await act(async () => {
      renderer?.update(renderClientRoot(React.createElement(AccountQuery)));
      await flushEffects();
    });

    const accountAObservation = observations.find(({ sessionId }) => sessionId === 'session-a');
    const accountBObservation = observations.find(({ sessionId }) => sessionId === 'session-b');
    expect(accountAObservation).toBeDefined();
    expect(accountBObservation).toBeDefined();
    expect(accountBObservation?.queryClient).not.toBe(accountAObservation?.queryClient);
    expect(accountBObservation?.cachedOwner).toBeUndefined();
  });

  it('does not restart the client when session metadata or rotated credentials change', async () => {
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
      lastKnownPath: '/home/',
      lastKnownDisplayName: 'Alice',
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });
    vi.mocked(clearSecretStorageKeys).mockClear();

    currentSession = {
      ...currentSession,
      lastUsedAt: 2,
      lastKnownPath: '/home/create/',
      lastKnownDisplayName: 'Alice Updated',
      accessToken: 'token-b',
      refreshToken: 'refresh-b',
    };

    await act(async () => {
      renderer?.update(renderClientRoot());
      await flushEffects();
    });

    expect(vi.mocked(initClient)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(startClient)).toHaveBeenCalledTimes(1);
    expect(client.stopClient).not.toHaveBeenCalled();
    expect(vi.mocked(clearSecretStorageKeys)).not.toHaveBeenCalled();
  });

  it('does not initialize a client when there is no active session', async () => {
    vi.mocked(useActiveSession).mockReturnValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(vi.mocked(initClient)).not.toHaveBeenCalled();
    expect(vi.mocked(startClient)).not.toHaveBeenCalled();
    expect(renderer?.toJSON()).toEqual('login page');
  });

  it('offers cache recovery when a created client fails to start', async () => {
    const client = createMockClient();
    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };
    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockRejectedValue(new Error('startup failed'));
    vi.mocked(clearAllCacheAndReload).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'Clear Cache and Reload')).toBe(true);
    const recoveryButton = renderer?.root.findAll(
      (node) =>
        typeof node.props.onClick === 'function' &&
        node.findAll((child) => child.children.includes('Clear Cache and Reload')).length > 0
    )[0];
    await act(async () => {
      await recoveryButton?.props.onClick();
    });

    expect(vi.mocked(clearAllCacheAndReload)).toHaveBeenCalledWith(client);
  });

  it('retries startup with the latest rotated session credentials', async () => {
    const firstClient = createMockClient();
    const retryClient = createMockClient();
    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      refreshToken: 'refresh-a',
      lastUsedAt: 1,
    };
    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient)
      .mockResolvedValueOnce(firstClient as never)
      .mockResolvedValueOnce(retryClient as never);
    vi.mocked(startClient)
      .mockRejectedValueOnce(new Error('temporary startup failure'))
      .mockResolvedValueOnce(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    currentSession = {
      ...currentSession,
      accessToken: 'token-b',
      refreshToken: 'refresh-b',
    };
    await act(async () => {
      renderer?.update(renderClientRoot());
      await flushEffects();
    });
    expect(vi.mocked(initClient)).toHaveBeenCalledTimes(1);

    const retryButton = renderer?.root.findAll(
      (node) =>
        typeof node.props.onClick === 'function' &&
        node.findAll((child) => child.children.includes('Retry')).length > 0
    )[0];
    await act(async () => {
      retryButton?.props.onClick();
      await flushEffects();
    });

    expect(vi.mocked(initClient)).toHaveBeenCalledTimes(2);
    expect(initClient).toHaveBeenLastCalledWith(currentSession, undefined);
  });

  describe('startup interrupted by a hidden page', () => {
    const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    const changeVisibility = (state: 'hidden' | 'visible') => {
      page.visibilityState = state;
      page.dispatchEvent(new Event('visibilitychange'));
    };
    const flushUpdate = (update: () => void) =>
      act(async () => {
        update();
        await flushEffects();
      });
    const mount = async () => {
      currentSession = {
        sessionId: 'session-a',
        baseUrl: 'https://example.org',
        userId: '@alice:example.org',
        deviceId: 'DEVICE_A',
        accessToken: 'token-a',
        lastUsedAt: 1,
      };
      vi.mocked(useActiveSession).mockReturnValue(currentSession);
      vi.stubGlobal('document', page);
      await flushUpdate(() => {
        renderer = create(renderClientRoot());
      });
    };
    const startupError = () => renderer?.root.findAllByProps({ role: 'alert' });

    it.each(['while hidden', 'after becoming visible', 'after briefly hiding'])(
      'starts successfully after an init failure %s',
      async (timing) => {
        page.visibilityState = timing === 'after briefly hiding' ? 'visible' : 'hidden';
        let rejectInit!: (error: Error) => void;
        const client = createMockClient();
        vi.mocked(initClient)
          .mockReturnValueOnce(
            new Promise((_resolve, reject) => {
              rejectInit = reject;
            })
          )
          .mockResolvedValueOnce(client as never);
        vi.mocked(startClient).mockResolvedValue(undefined);
        await mount();

        if (timing === 'after briefly hiding') changeVisibility('hidden');
        if (timing !== 'while hidden') changeVisibility('visible');
        await flushUpdate(() => rejectInit(new Error('selectQuery failed for users')));
        expect(startupError()).toHaveLength(0);
        if (timing === 'while hidden') {
          expect(initClient).toHaveBeenCalledTimes(1);
          expect(hasRenderedText(renderer, 'Loading MindRoom')).toBe(true);
          await flushUpdate(() => changeVisibility('visible'));
        }
        expect(initClient).toHaveBeenCalledTimes(2);
        act(() => client.emitSync());
        expect(hasRenderedText(renderer, 'child')).toBe(true);
      }
    );

    it('shows Retry after a second failure and restores the automatic retry after a click', async () => {
      page.visibilityState = 'hidden';
      const error = new Error('selectQuery failed for users');
      let rejectRetry!: (error: Error) => void;
      vi.mocked(initClient)
        .mockRejectedValueOnce(error)
        .mockReturnValueOnce(
          new Promise((_resolve, reject) => {
            rejectRetry = reject;
          })
        )
        .mockRejectedValue(error);
      await mount();
      await flushUpdate(() => changeVisibility('visible'));
      expect(initClient).toHaveBeenCalledTimes(2);

      changeVisibility('hidden');
      await flushUpdate(() => rejectRetry(error));
      await flushUpdate(() => changeVisibility('visible'));
      expect(initClient).toHaveBeenCalledTimes(2);
      expect(startupError()).toHaveLength(1);
      changeVisibility('hidden');
      const retryButton = renderer?.root.findAll(
        (node) =>
          typeof node.props.onClick === 'function' &&
          node.findAll((child) => child.children.includes('Retry')).length > 0
      )[0];
      await flushUpdate(() => retryButton?.props.onClick());
      expect(initClient).toHaveBeenCalledTimes(3);
      expect(startupError()).toHaveLength(0);
      await flushUpdate(() => changeVisibility('visible'));
      expect(initClient).toHaveBeenCalledTimes(4);
      expect(startupError()).toHaveLength(1);
    });

    it('shows Encryption keys lost immediately even while hidden', async () => {
      page.visibilityState = 'hidden';
      vi.mocked(initClient).mockRejectedValue(new MissingCryptoStoreError('@alice:example.org'));
      await mount();
      expect(hasRenderedText(renderer, 'Encryption keys lost')).toBe(true);
      await flushUpdate(() => changeVisibility('visible'));
      expect(initClient).toHaveBeenCalledTimes(1);
    });

    it('stops watching visibility when unmounted while waiting to retry', async () => {
      page.visibilityState = 'hidden';
      vi.mocked(initClient).mockRejectedValue(new Error('selectQuery failed for users'));
      await mount();
      expect(getEventListeners(page, 'visibilitychange')).toHaveLength(1);
      act(() => renderer?.unmount());
      renderer = undefined;
      expect(getEventListeners(page, 'visibilitychange')).toHaveLength(0);
    });
  });

  it('uses the session-aware cleanup helper when the server logs the client out', async () => {
    let logoutHandler: (() => Promise<void>) | undefined;
    const client = {
      stopClient: vi.fn(),
      on: vi.fn((event: string, handler: () => Promise<void>) => {
        if (event === 'Session.logged_out') {
          logoutHandler = handler;
        }
      }),
      once: vi.fn(),
      removeListener: vi.fn(),
      // Needed by SyncEngine (ISSUE-207 P3.1) to derive its
      // session id when ClientRoot's engine effect creates it.
      getHomeserverUrl: vi.fn(() => 'https://example.com'),
      getSafeUserId: vi.fn(() => '@alice:example.com'),
      getSyncState: vi.fn(() => null),
      getRooms: vi.fn(() => []),
      store: {
        getSyncToken: vi.fn(() => null),
      },
    };

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(logoutHandler).toBeTypeOf('function');

    await act(async () => {
      await logoutHandler?.();
    });

    expect(vi.mocked(removeCurrentClientSessionAndReload)).toHaveBeenCalledWith(
      client,
      currentSession
    );
  });

  it('redirects to login if the active session disappears after startup', async () => {
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    currentSession = undefined;

    await act(async () => {
      renderer?.update(renderClientRoot());
      await flushEffects();
    });

    expect(renderer?.toJSON()).toEqual('login page');
  });

  it('keeps the loading screen unobstructed until the first sync arrives', async () => {
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    let resolveStartClient: (() => void) | undefined;
    vi.mocked(startClient).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveStartClient = resolve;
        })
    );

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(false);
    expect(hasRenderedText(renderer, 'sync')).toBe(false);
    expect(
      renderer?.root.findAll((node) => node.props['aria-label'] === 'Startup recovery options')
    ).toHaveLength(1);

    await act(async () => {
      resolveStartClient?.();
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(false);
  });

  it('uses deployment-configured loading messages on the startup splash', async () => {
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useClientConfig).mockReturnValue({
      splash: {
        loadingMessages: ['Warming the agents'],
      },
    });
    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'Warming the agents')).toBe(true);
  });

  it('renders cached UI immediately after startup when cached rooms are restored from the store', async () => {
    const client = createMockClient({ cachedRooms: 1 });

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(true);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(true);
    expect(hasRenderedText(renderer, 'Loading MindRoom')).toBe(false);
    expect(
      renderer?.root.findAll((node) => node.props['aria-label'] === 'Startup recovery options')
    ).toHaveLength(0);
  });

  it.each([
    {
      label: 'an empty store after a sync error',
      cachedRooms: 0,
      state: SyncState.Error,
      allow: false,
    },
    {
      label: 'an empty newly synced account',
      cachedRooms: 0,
      state: SyncState.Prepared,
      allow: false,
    },
    {
      label: 'restored rooms before startup completes',
      cachedRooms: 1,
      state: SyncState.Prepared,
      allow: true,
    },
  ])(
    'only bypasses the versions gate for usable rooms: $label',
    async ({ cachedRooms, state, allow }) => {
      const client = createMockClient({ cachedRooms });
      currentSession = {
        sessionId: 'session-a',
        baseUrl: 'https://example.com',
        userId: '@alice:example.com',
        deviceId: 'DEVICE_A',
        accessToken: 'token-a',
        lastUsedAt: 1,
      };
      vi.mocked(useActiveSession).mockImplementation(() => currentSession);
      vi.mocked(initClient).mockResolvedValue(client as never);
      vi.mocked(startClient).mockReturnValue(new Promise(() => {}));

      await act(async () => {
        renderer = create(renderClientRoot());
        await flushEffects();
      });
      await act(async () => {
        client.emitSync(state, null);
        await flushEffects();
      });

      expect(renderer?.root.findByType(SpecVersions).props.allowCachedContent).toBe(allow);
    }
  );

  it('keeps the particle loading screen when only a saved sync token is restored', async () => {
    const client = createMockClient({ syncToken: 's123' });

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(false);
    expect(hasRenderedText(renderer, 'Loading MindRoom')).toBe(true);
  });

  it('does not treat a saved sync token as a renderable cached shell without loaded rooms', () => {
    const client = createMockClient({ syncToken: 's123' });

    expect(hasCachedClientShell(client as never)).toBe(false);
  });

  it('renders cached UI after the first sync event arrives', async () => {
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(startClient).mockResolvedValue(undefined);

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(false);

    await act(async () => {
      client.emitSync();
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(true);
    expect(hasRenderedText(renderer, 'sync')).toBe(true);
  });

  it('marks cache Prepared, then the started client, then live Prepared', async () => {
    const markStartup = vi.fn();
    vi.mocked(claimClientStartup).mockReturnValueOnce(markStartup);
    const client = createMockClient();

    currentSession = {
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE_A',
      accessToken: 'token-a',
      lastUsedAt: 1,
    };

    vi.mocked(useActiveSession).mockImplementation(() => currentSession);
    vi.mocked(initClient).mockResolvedValue(client as never);
    // The SDK replays the saved sync before startClient resolves.
    let started: () => void = () => undefined;
    vi.mocked(startClient).mockReturnValue(
      new Promise<void>((resolve) => {
        started = resolve;
      })
    );

    await act(async () => {
      renderer = create(renderClientRoot());
      await flushEffects();
    });

    expect(hasRenderedText(renderer, 'child')).toBe(false);
    expect(hasRenderedText(renderer, 'Catching up...')).toBe(false);
    expect(markStartup).not.toHaveBeenCalled();

    act(() => client.emitSync(SyncState.Prepared, null, { fromCache: true }));
    expect(markStartup.mock.calls).toEqual([['sync.prepared.cache']]);
    expect(hasRenderedText(renderer, 'child')).toBe(true);
    expect(hasRenderedText(renderer, 'sync')).toBe(true);

    await act(async () => {
      started();
      await flushEffects();
    });
    expect(markStartup.mock.calls).toEqual([['sync.prepared.cache'], ['sync.started']]);

    act(() => client.emitSync(SyncState.Prepared, SyncState.Prepared, {}));
    expect(markStartup.mock.calls).toEqual([
      ['sync.prepared.cache'],
      ['sync.started'],
      ['sync.first_live'],
    ]);
  });
});
