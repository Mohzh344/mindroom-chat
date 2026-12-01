import React from 'react';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MatrixClient } from 'matrix-js-sdk';
import { clearAllCacheAndReload } from '../account/lifecycle/sessionLifecycle';
import { cancelConnectingSession } from '../account/lifecycle/initMatrix';
import { ClientConfigProvider } from '../config/useClientConfig';
import { SpecVersions } from './SpecVersions';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { putSession } from '../matrix/session/sessions';
import { specVersions } from '../matrix/cs-api';
import { readCachedSpecVersions, writeCachedSpecVersions } from '../matrix/cachedSpecVersions';
import { useSpecVersions } from '../matrix/hooks/useSpecVersions';

let specVersionsLoaderMode: 'fallback' | 'error' | 'success' = 'success';
let loadedSpecVersions = { versions: [] as string[] };
let specVersionsLoaderRenderCount = 0;
const storageState = new Map<string, string>();

vi.mock('folds', async () => {
  const reactModule = await import('react');

  return {
    Box: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('div', null, children),
    Dialog: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('div', null, children),
    Text: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('span', null, children),
    Button: ({
      children,
      onClick,
      disabled,
      before,
    }: {
      children: React.ReactNode;
      onClick?: () => void;
      disabled?: boolean;
      before?: React.ReactNode;
    }) => reactModule.createElement('button', { onClick, disabled }, before, children),
    Spinner: () => reactModule.createElement('div', null, 'spinner'),
    config: {
      space: {
        S400: '16px',
      },
    },
  };
});

vi.mock('../ui/splash/SplashScreen', () => ({
  SplashScreen: ({
    children,
    background,
  }: {
    children: React.ReactNode;
    background?: React.ReactNode;
  }) => React.createElement('div', { 'data-has-background': Boolean(background) }, children),
}));
vi.mock('../ui/splash/BrandedSplashScreen', () => ({
  MindRoomSplashScreen: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', { 'data-mindroom-splash': true }, children),
}));

vi.mock('../matrix/SpecVersionsLoader', () => ({
  SpecVersionsLoader: ({
    fallback,
    error,
    children,
  }: {
    fallback?: () => React.ReactNode;
    error?: (err: unknown, retry: () => void, ignore: () => void) => React.ReactNode;
    children: (versions: { versions: string[] }) => React.ReactNode;
  }) => {
    specVersionsLoaderRenderCount += 1;
    const [ignoreError, setIgnoreError] = React.useState(false);
    if (specVersionsLoaderMode === 'fallback') return fallback?.() ?? null;
    if (specVersionsLoaderMode === 'error' && !ignoreError) {
      return (
        error?.(
          new Error('request failed'),
          () => undefined,
          () => setIgnoreError(true)
        ) ?? null
      );
    }
    return children(specVersionsLoaderMode === 'error' ? { versions: [] } : loadedSpecVersions);
  },
}));

vi.mock('../matrix/cs-api', () => ({
  specVersions: vi.fn(),
}));

vi.mock('../account/lifecycle/sessionLifecycle', () => ({
  clearAllCacheAndReload: vi.fn(() => Promise.resolve()),
}));

vi.mock('../account/lifecycle/initMatrix', () => ({
  cancelConnectingSession: vi.fn(() => Promise.resolve()),
}));

vi.mock('../matrix/session/useSessionStore', () => ({
  useActiveSession: vi.fn(),
}));

describe('SpecVersions', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    storageState.clear();
    loadedSpecVersions = { versions: [] };
    specVersionsLoaderRenderCount = 0;
    vi.mocked(cancelConnectingSession).mockResolvedValue(undefined);
    vi.stubGlobal('localStorage', {
      getItem: vi.fn((key: string) => storageState.get(key) ?? null),
      removeItem: vi.fn((key: string) => {
        storageState.delete(key);
      }),
      setItem: vi.fn((key: string, value: string) => {
        storageState.set(key, value);
      }),
    });
  });

  afterEach(() => {
    // Vitest 4's restoreAllMocks restores spies only; resetAllMocks clears the mocks' calls too.
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    specVersionsLoaderMode = 'success';

    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, 'window');
    } else {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
      });
    }
  });

  it('shows cached content before versions arrive and updates capabilities without losing its draft', async () => {
    specVersionsLoaderMode = 'fallback';
    vi.mocked(useActiveSession).mockReturnValue({
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE',
      accessToken: 'token',
      lastUsedAt: 1,
    });
    let resolveRefresh!: (versions: { versions: string[] }) => void;
    vi.mocked(specVersions).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );
    let mounts = 0;
    const CachedRoom = () => {
      const { versions } = useSpecVersions();
      const [draft, setDraft] = React.useState('');
      React.useEffect(() => {
        mounts += 1;
      }, []);
      return React.createElement('input', {
        value: draft,
        'data-versions': versions.join(','),
        onChange: (value: string) => setDraft(value),
      });
    };
    const render = (allowCachedContent: boolean) =>
      React.createElement(
        SpecVersions,
        { baseUrl: 'https://example.com', allowCachedContent },
        React.createElement(CachedRoom)
      );
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(render(false));
    });
    expect(renderer.root.findAllByType('input')).toHaveLength(0);

    await act(async () => {
      renderer.update(render(true));
    });
    expect(renderer.root.findByType('input').props['data-versions']).toBe('');
    act(() => {
      renderer.root.findByType('input').props.onChange('unsent draft');
    });

    await act(async () => {
      resolveRefresh({ versions: ['v1.11'] });
    });

    expect(renderer.root.findByType('input').props['data-versions']).toBe('v1.11');
    expect(renderer.root.findByType('input').props.value).toBe('unsent draft');
    expect(mounts).toBe(1);
    expect(readCachedSpecVersions('https://example.com', '@alice:example.com')).toEqual({
      versions: ['v1.11'],
    });
    act(() => {
      renderer.unmount();
    });
  });

  it.each(['empty', 'failed'])(
    'keeps cached content visible after a %s versions refresh',
    async (result) => {
      specVersionsLoaderMode = 'fallback';
      vi.mocked(useActiveSession).mockReturnValue({
        sessionId: 'session-a',
        baseUrl: 'https://example.com',
        userId: '@alice:example.com',
        deviceId: 'DEVICE',
        accessToken: 'token',
        lastUsedAt: 1,
      });
      if (result === 'empty') vi.mocked(specVersions).mockResolvedValue({ versions: [] });
      else vi.mocked(specVersions).mockRejectedValue(new Error('offline'));
      const CachedRoom = () => {
        const { versions } = useSpecVersions();
        return React.createElement(
          'article',
          { 'data-versions': versions.join(',') },
          'cached messages'
        );
      };
      let renderer!: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(
          React.createElement(
            SpecVersions,
            { baseUrl: 'https://example.com', allowCachedContent: true },
            React.createElement(CachedRoom)
          )
        );
      });

      expect(renderer.root.findByType('article').children).toEqual(['cached messages']);
      expect(renderer.root.findByType('article').props['data-versions']).toBe('');
      expect(readCachedSpecVersions('https://example.com', '@alice:example.com')).toBeUndefined();
      act(() => {
        renderer.unmount();
      });
    }
  );

  it('renders cached versions immediately and refreshes only the stored copy', async () => {
    const fetchMock = vi.fn().mockResolvedValue({});
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(useActiveSession).mockReturnValue({
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE',
      accessToken: 'token',
      lastUsedAt: 1,
    });
    writeCachedSpecVersions('https://example.com', '@alice:example.com', {
      versions: ['v1.10'],
    });
    let resolveRefresh:
      | ((versions: { versions: string[]; unstable_features?: Record<string, boolean> }) => void)
      | undefined;
    vi.mocked(specVersions).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );
    const VersionText = () => {
      const { versions } = useSpecVersions();
      return React.createElement('div', null, versions.join(','));
    };

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          SpecVersions,
          {
            baseUrl: 'https://example.com',
          },
          React.createElement(VersionText)
        )
      );
    });

    expect(renderer.root.findByType('div').children).toEqual(['v1.10']);
    expect(specVersionsLoaderRenderCount).toBe(0);

    await act(async () => {
      await Promise.resolve();
    });
    // The mount effect starts the refresh. After the bare create() above, React's scheduler runs
    // it in a later task, which on a busy machine came after this act, so wait for it.
    await vi.waitFor(() => expect(specVersions).toHaveBeenCalled());
    expect(specVersions).toHaveBeenCalledWith(
      expect.any(Function),
      'https://example.com',
      undefined,
      expect.any(AbortSignal)
    );
    expect(specVersions).toHaveBeenCalledTimes(1);
    const request = vi.mocked(specVersions).mock.calls[0]?.[0];
    await request?.('https://example.com/_matrix/client/versions', { method: 'GET' });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/_matrix/client/versions',
      expect.objectContaining({
        method: 'GET',
        headers: {
          Authorization: 'Bearer token',
        },
      })
    );

    await act(async () => {
      resolveRefresh?.({ versions: ['v1.11'] });
      await Promise.resolve();
    });

    expect(readCachedSpecVersions('https://example.com', '@alice:example.com')).toEqual({
      versions: ['v1.11'],
    });
    expect(renderer.root.findByType('div').children).toEqual(['v1.10']);

    act(() => {
      renderer.update(
        React.createElement(
          SpecVersions,
          {
            baseUrl: 'https://example.com',
          },
          React.createElement(VersionText)
        )
      );
    });
    expect(specVersions).toHaveBeenCalledTimes(1);
  });

  it('keeps last-known-good versions when the background refresh returns empty versions', async () => {
    vi.mocked(useActiveSession).mockReturnValue({
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE',
      accessToken: 'token',
      lastUsedAt: 1,
    });
    const cached = { versions: ['v1.10'] };
    writeCachedSpecVersions('https://example.com', '@alice:example.com', cached);
    vi.mocked(specVersions).mockResolvedValue({ versions: [] });

    await act(async () => {
      create(
        React.createElement(
          SpecVersions,
          {
            baseUrl: 'https://example.com',
          },
          React.createElement('div', null, 'child')
        )
      );
      await Promise.resolve();
    });

    expect(readCachedSpecVersions('https://example.com', '@alice:example.com')).toEqual(cached);
  });

  it('falls back to the loader and removes a JSON-valid wrong-shape cache entry', () => {
    specVersionsLoaderMode = 'fallback';
    vi.mocked(useActiveSession).mockReturnValue({
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE',
      accessToken: 'token',
      lastUsedAt: 1,
    });
    const key = 'mindroom_client_spec_versions::https://example.com::@alice:example.com';
    storageState.set(key, '{"versions":1}');

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          SpecVersions,
          {
            baseUrl: 'https://example.com',
          },
          React.createElement('div', null, 'child')
        )
      );
    });

    expect(renderer.root.findByProps({ 'data-mindroom-splash': true })).toBeDefined();
    expect(storageState.has(key)).toBe(false);
  });

  it('keeps the loader path and writes successful versions on a cache miss', async () => {
    vi.mocked(useActiveSession).mockReturnValue({
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE',
      accessToken: 'token',
      lastUsedAt: 1,
    });
    loadedSpecVersions = { versions: ['v1.11'] };

    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
      renderer = create(
        React.createElement(
          SpecVersions,
          {
            baseUrl: 'https://example.com',
          },
          React.createElement('div', null, 'child')
        )
      );
      await Promise.resolve();
    });

    expect(renderer?.root.findByType('div').children).toEqual(['child']);
    expect(specVersionsLoaderRenderCount).toBe(1);
    expect(readCachedSpecVersions('https://example.com', '@alice:example.com')).toEqual({
      versions: ['v1.11'],
    });
    expect(specVersions).not.toHaveBeenCalled();
  });

  it('keeps loaded versions when cached content becomes available after a fresh login', async () => {
    vi.mocked(useActiveSession).mockReturnValue({
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE',
      accessToken: 'token',
      lastUsedAt: 1,
    });
    loadedSpecVersions = { versions: ['v1.11'] };
    vi.mocked(specVersions).mockReturnValue(
      new Promise(() => {
        // The background refresh stays pending, so only the loaded versions can be provided.
      })
    );
    const Client = () =>
      React.createElement('main', { 'data-versions': useSpecVersions().versions.join(',') });
    const render = (allowCachedContent: boolean) =>
      React.createElement(
        SpecVersions,
        { baseUrl: 'https://example.com', allowCachedContent },
        React.createElement(Client)
      );
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(render(false));
    });
    expect(renderer.root.findByType('main').props['data-versions']).toBe('v1.11');

    // The first sync adds rooms, so ClientRoot allows cached content; the client must not lose the versions it loaded.
    await act(async () => {
      renderer.update(render(true));
    });
    expect(renderer.root.findByType('main').props['data-versions']).toBe('v1.11');
    act(() => {
      renderer.unmount();
    });
  });

  it('does not restart a pending refresh when cached content becomes allowed and aborts on unmount', async () => {
    vi.mocked(useActiveSession).mockReturnValue({
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE',
      accessToken: 'token',
      lastUsedAt: 1,
    });
    writeCachedSpecVersions('https://example.com', '@alice:example.com', { versions: ['v1.10'] });
    vi.mocked(specVersions).mockReturnValue(
      new Promise(() => {
        // Keep the refresh pending; only the number of requests matters here.
      })
    );
    const render = (allowCachedContent: boolean) =>
      React.createElement(
        SpecVersions,
        { baseUrl: 'https://example.com', allowCachedContent },
        React.createElement('div', null, 'child')
      );
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(render(false));
    });
    await act(async () => {
      renderer.update(render(true));
    });

    expect(specVersions).toHaveBeenCalledTimes(1);
    const signal = vi.mocked(specVersions).mock.calls[0]?.[3];
    expect(signal?.aborted).toBe(false);
    act(() => {
      renderer.unmount();
    });
    expect(signal?.aborted).toBe(true);
  });

  it('aborts a pending foreground versions load on unmount', async () => {
    const { SpecVersionsLoader } = await vi.importActual<
      typeof import('../matrix/SpecVersionsLoader')
    >('../matrix/SpecVersionsLoader');
    vi.mocked(specVersions).mockReturnValue(new Promise(() => {}));
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        React.createElement(SpecVersionsLoader, {
          baseUrl: 'https://example.com',
          // eslint-disable-next-line react/no-children-prop -- This child is a render function.
          children: () => null,
        })
      );
    });

    const signal = vi.mocked(specVersions).mock.calls[0]?.[3];
    expect(signal?.aborted).toBe(false);
    act(() => renderer.unmount());
    expect(signal?.aborted).toBe(true);
  });

  it('does not cache the empty versions fallback used after an ignored loader error', async () => {
    specVersionsLoaderMode = 'error';
    vi.mocked(useActiveSession).mockReturnValue({
      sessionId: 'session-a',
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE',
      accessToken: 'token',
      lastUsedAt: 1,
    });

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          SpecVersions,
          {
            baseUrl: 'https://example.com',
          },
          React.createElement('div', null, 'child')
        )
      );
    });

    const continueButton = renderer.root
      .findAllByType('button')
      .find((node) =>
        node.findAllByType('span').some((textNode) => textNode.children.join('') === 'Continue')
      );

    await act(async () => {
      continueButton?.props.onClick();
      await Promise.resolve();
    });

    expect(readCachedSpecVersions('https://example.com', '@alice:example.com')).toBeUndefined();
  });

  it('does not serve another account cached versions on the same homeserver', () => {
    specVersionsLoaderMode = 'fallback';
    vi.mocked(useActiveSession).mockReturnValue({
      sessionId: 'session-b',
      baseUrl: 'https://example.com',
      userId: '@bob:example.com',
      deviceId: 'DEVICE',
      accessToken: 'token',
      lastUsedAt: 1,
    });
    writeCachedSpecVersions('https://example.com', '@alice:example.com', {
      versions: ['v1.11'],
    });

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          SpecVersions,
          {
            baseUrl: 'https://example.com',
          },
          React.createElement('div', null, 'child')
        )
      );
    });

    expect(renderer.root.findByProps({ 'data-mindroom-splash': true })).toBeDefined();
    expect(specVersionsLoaderRenderCount).toBe(1);
    expect(specVersions).not.toHaveBeenCalled();
  });

  const findCancelButton = (renderer: ReturnType<typeof create>) =>
    renderer.root
      .findAllByType('button')
      .find((node) =>
        node
          .findAllByType('span')
          .some((textNode) => textNode.children.join('') === 'Cancel and return to sign in')
      );

  const seedConnectingSession = () => {
    specVersionsLoaderMode = 'fallback';
    const session = putSession({
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE',
      accessToken: 'token',
    });
    vi.mocked(useActiveSession).mockReturnValue(session);
    return session;
  };

  it.each([
    { withOtherAccount: false, expectedHref: '/login/https%3A%2F%2Fexample.com' },
    { withOtherAccount: true, expectedHref: '/login/https%3A%2F%2Fexample.com?addAccount=1' },
  ])(
    'cancels to the homeserver login URL (other account: $withOtherAccount)',
    async ({ withOtherAccount, expectedHref }) => {
      const session = seedConnectingSession();
      if (withOtherAccount) {
        putSession(
          {
            baseUrl: 'https://other.example',
            userId: '@bob:other.example',
            deviceId: 'DEVICE_B',
            accessToken: 'token-b',
          },
          { setActive: false }
        );
      }

      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          React.createElement(
            SpecVersions,
            { baseUrl: 'https://example.com' },
            React.createElement('div', null, 'child')
          )
        );
      });

      const cancelButton = findCancelButton(renderer);
      expect(cancelButton).toBeDefined();

      await act(async () => {
        cancelButton?.props.onClick();
      });

      expect(cancelConnectingSession).toHaveBeenCalledTimes(1);
      expect(cancelConnectingSession).toHaveBeenCalledWith(session, expectedHref, undefined);
      act(() => {
        renderer.unmount();
      });
    }
  );

  it('uses the hash router prefix and forwards mx when canceling', async () => {
    const session = seedConnectingSession();
    const mx = { stopClient: vi.fn(), http: { abort: vi.fn() } } as unknown as MatrixClient;

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          ClientConfigProvider,
          { value: { hashRouter: { enabled: true } } },
          React.createElement(
            SpecVersions,
            { baseUrl: 'https://example.com', mx },
            React.createElement('div', null, 'child')
          )
        )
      );
    });

    await act(async () => {
      findCancelButton(renderer)?.props.onClick();
    });

    expect(cancelConnectingSession).toHaveBeenCalledWith(
      session,
      '/#/login/https%3A%2F%2Fexample.com',
      mx
    );
    act(() => {
      renderer.unmount();
    });
  });

  it('disables cancel with a spinner while pending and re-enables on rejection', async () => {
    seedConnectingSession();
    let rejectCancel: ((error: Error) => void) | undefined;
    vi.mocked(cancelConnectingSession).mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCancel = reject;
        })
    );

    const onCancellingChange = vi.fn();
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          SpecVersions,
          { baseUrl: 'https://example.com', onCancellingChange },
          React.createElement('div', null, 'child')
        )
      );
    });

    const initialButton = findCancelButton(renderer);
    expect(initialButton?.props.disabled).toBe(false);
    expect(initialButton?.findAllByType('div')).toHaveLength(0);

    act(() => {
      initialButton?.props.onClick();
    });

    const cancellingButton = findCancelButton(renderer);
    expect(cancelConnectingSession).toHaveBeenCalledTimes(1);
    expect(onCancellingChange).toHaveBeenLastCalledWith(true);
    expect(cancellingButton?.props.disabled).toBe(true);
    expect(cancellingButton?.findAllByType('div').map((node) => node.children.join(''))).toEqual([
      'spinner',
    ]);

    act(() => {
      cancellingButton?.props.onClick();
    });
    expect(cancelConnectingSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectCancel?.(new Error('cancel failed'));
      await Promise.resolve();
      await Promise.resolve();
    });

    const recoveredButton = findCancelButton(renderer);
    expect(onCancellingChange).toHaveBeenLastCalledWith(false);
    expect(recoveredButton?.props.disabled).toBe(false);
    expect(recoveredButton?.findAllByType('div')).toHaveLength(0);

    await act(async () => {
      recoveredButton?.props.onClick();
    });
    expect(cancelConnectingSession).toHaveBeenCalledTimes(2);

    act(() => {
      renderer.unmount();
    });
  });

  it.each([
    { name: 'versions load', mode: 'success', allowCachedContent: false },
    { name: 'versions fail', mode: 'error', allowCachedContent: false },
    { name: 'cached rooms arrive', mode: 'fallback', allowCachedContent: true },
  ] as const)(
    'keeps the connecting splash mounted while cancel is pending when $name',
    ({ mode, allowCachedContent }) => {
      seedConnectingSession();
      loadedSpecVersions = { versions: ['v1.11'] };
      vi.mocked(cancelConnectingSession).mockReturnValueOnce(new Promise<void>(() => undefined));

      const render = (cached = false) =>
        React.createElement(
          SpecVersions,
          { baseUrl: 'https://example.com', allowCachedContent: cached },
          React.createElement('main', null, 'app shell')
        );

      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(render());
      });

      act(() => {
        findCancelButton(renderer)?.props.onClick();
      });

      specVersionsLoaderMode = mode;
      act(() => {
        renderer.update(render(allowCachedContent));
      });

      expect(renderer.root.findByProps({ 'data-mindroom-splash': true })).toBeDefined();
      const cancelButton = findCancelButton(renderer);
      expect(cancelButton?.props.disabled).toBe(true);
      expect(cancelButton?.findAllByType('div').map((node) => node.children.join(''))).toEqual([
        'spinner',
      ]);
      expect(renderer.root.findAllByType('main')).toHaveLength(0);
      expect(
        renderer.root
          .findAllByType('span')
          .some((node) => node.children.join('') === 'Clear Cache and Reload')
      ).toBe(false);
      expect(specVersions).not.toHaveBeenCalled();

      act(() => {
        renderer.unmount();
      });
    }
  );

  it('uses the particle background while connecting to the server', () => {
    specVersionsLoaderMode = 'fallback';
    vi.mocked(useActiveSession).mockReturnValue(undefined);

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          SpecVersions,
          {
            baseUrl: 'https://example.com',
          },
          React.createElement('div', null, 'child')
        )
      );
    });

    expect(renderer.root.findByProps({ 'data-mindroom-splash': true })).toBeDefined();
  });

  it('shows clear-cache recovery on connection error', async () => {
    specVersionsLoaderMode = 'error';
    vi.mocked(useActiveSession).mockReturnValue(undefined);

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          SpecVersions,
          {
            baseUrl: 'https://example.com',
          },
          React.createElement('div', null, 'child')
        )
      );
    });

    const clearCacheButton = renderer.root
      .findAllByType('button')
      .find((node) =>
        node
          .findAllByType('span')
          .some((textNode) => textNode.children.join('') === 'Clear Cache and Reload')
      );

    expect(clearCacheButton).toBeDefined();

    await act(async () => {
      clearCacheButton?.props.onClick();
    });

    expect(vi.mocked(clearAllCacheAndReload)).toHaveBeenCalledTimes(1);
  });

  it('disables the clear-cache action and shows progress while clearing', () => {
    specVersionsLoaderMode = 'error';
    vi.mocked(useActiveSession).mockReturnValue(undefined);

    let resolveClear: (() => void) | undefined;
    vi.mocked(clearAllCacheAndReload).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveClear = resolve;
        })
    );

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          SpecVersions,
          {
            baseUrl: 'https://example.com',
          },
          React.createElement('div', null, 'child')
        )
      );
    });

    const getButtonByLabel = (label: string) =>
      renderer.root
        .findAllByType('button')
        .find((node) =>
          node.findAllByType('span').some((textNode) => textNode.children.join('') === label)
        );

    const initialButton = getButtonByLabel('Clear Cache and Reload');

    expect(initialButton?.props.disabled).toBeFalsy();

    act(() => {
      initialButton?.props.onClick();
    });

    const clearingButton = getButtonByLabel('Clearing...');

    expect(vi.mocked(clearAllCacheAndReload)).toHaveBeenCalledTimes(1);
    expect(clearingButton).toBeDefined();
    expect(clearingButton?.props.disabled).toBe(true);

    act(() => {
      clearingButton?.props.onClick();
    });

    expect(vi.mocked(clearAllCacheAndReload)).toHaveBeenCalledTimes(1);

    act(() => {
      resolveClear?.();
    });
  });
});
