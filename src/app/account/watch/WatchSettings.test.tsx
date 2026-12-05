// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import type { WatchDevice, WatchStatus } from '../../native/nativeWatch';
import { AppleWatch } from './WatchSettings';

const native = vi.hoisted(() => ({
  available: true,
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  status: { paired: true, installed: true, reachable: true } as WatchStatus,
  signedIn: undefined as ((device: WatchDevice) => void) | undefined,
  signOut: vi.fn(async () => undefined),
  send: vi.fn(async () => undefined),
  sendSecrets: vi.fn(async () => undefined),
  sendConfig: vi.fn(async () => undefined),
}));
vi.mock('../../native/nativeWatch', () => ({
  isNativeWatchAvailable: () => native.available,
  getWatchStatus: async () => native.status,
  onWatchStatusChanged: async () => () => undefined,
  sendWatchCredentials: native.send,
  sendWatchSecrets: native.sendSecrets,
  sendWatchServerConfig: native.sendConfig,
  signOutWatch: native.signOut,
  onWatchSignedIn: async (listener: (device: WatchDevice) => void) => {
    native.signedIn = listener;
    return () => {
      native.signedIn = undefined;
    };
  },
}));

const flow = vi.hoisted(() => ({
  connect: vi.fn(),
  verify: vi.fn(),
}));
vi.mock('./connectWatch', () => ({ connectWatch: flow.connect, verifyWatch: flow.verify }));

const server = vi.hoisted(() => {
  const state = {
    deleteMultipleDevices: vi.fn(async () => ({})),
    crossSigned: true,
  };
  // One client, as the app's context gives it.
  const client = {
    getSafeUserId: () => '@bas:mindroom.chat',
    deleteMultipleDevices: state.deleteMultipleDevices,
    getCrypto: () => ({
      getDeviceVerificationStatus: async () => ({ crossSigningVerified: state.crossSigned }),
    }),
  };
  return Object.assign(state, { client });
});
vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => server.client,
}));
vi.mock('../uia/useAuthenticatedAction', () => ({
  useAuthenticatedAction: () => ({
    run: <T,>(request: () => Promise<T>) => request(),
    prompt: null,
  }),
}));
vi.mock('../../ui/settings/SettingsPageFrame', () => ({
  SettingsPageFrame: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../../ui/SettingTile', () => ({
  SettingTile: ({
    title,
    description,
    after,
  }: {
    title?: React.ReactNode;
    description?: React.ReactNode;
    after?: React.ReactNode;
  }) => (
    <div>
      <span>{title}</span>
      <span>{description}</span>
      {after}
    </div>
  ),
}));

const WATCH: WatchDevice = { userId: '@bas:mindroom.chat', deviceId: 'WATCH', deviceKey: 'KEY' };

const renderSettings = async (config?: ClientConfig) => {
  render(
    <ClientConfigProvider value={config}>
      <AppleWatch requestClose={() => undefined} />
    </ClientConfigProvider>
  );
  await act(async () => undefined);
};

const connectThenSignIn = async (device = WATCH) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  });
  await act(async () => {
    native.signedIn?.(device);
  });
};

describe('AppleWatch', () => {
  beforeEach(() => {
    server.crossSigned = true;
    native.available = true;
    native.status = { paired: true, installed: true, reachable: true };
    flow.connect.mockResolvedValue({ kind: 'sent', expiresAt: Date.now() + 120_000 });
    flow.verify.mockResolvedValue('verified');
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders nothing outside the iOS app', async () => {
    native.available = false;
    const { container } = render(<AppleWatch requestClose={() => undefined} />);
    await act(async () => undefined);
    expect(container.textContent).toBe('');
  });

  it('says when no watch is paired', async () => {
    native.status = { paired: false, installed: false, reachable: false };
    await renderSettings();
    expect(screen.getByText('No Apple Watch is paired with this iPhone.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
  });

  it('still disconnects a watch that is no longer paired', async () => {
    native.status = {
      paired: false,
      installed: false,
      reachable: false,
      device: WATCH,
    };
    await renderSettings();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy();
  });

  it('verifies again a connected watch the account has not cross-signed', async () => {
    server.crossSigned = false;
    native.status = {
      ...native.status,
      device: WATCH,
    };
    await renderSettings();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    });
    expect(flow.verify).toHaveBeenCalledWith(expect.anything(), WATCH, native.sendSecrets);
    expect(native.sendConfig).toHaveBeenCalledWith({ userId: WATCH.userId });
  });

  it('offers no Verify for a cross-signed watch', async () => {
    native.status = {
      ...native.status,
      device: WATCH,
    };
    await renderSettings();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  });

  it('says to install the watch app', async () => {
    native.status = { paired: true, installed: false, reachable: false };
    await renderSettings();
    expect(
      screen.getByText('Install MindRoom on your Apple Watch from the Watch app on this iPhone.')
    ).toBeTruthy();
  });

  it('connects, then verifies the device the watch reports', async () => {
    await renderSettings();
    expect(screen.getByText('Not connected.')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    });
    expect(flow.connect).toHaveBeenCalledExactlyOnceWith(
      server.client,
      native.send,
      expect.any(Function),
      { userId: WATCH.userId }
    );
    expect(native.sendConfig).toHaveBeenCalledExactlyOnceWith({ userId: WATCH.userId });
    expect(screen.getByText('Open MindRoom on your Apple Watch to finish.')).toBeTruthy();

    native.status = {
      ...native.status,
      device: WATCH,
    };
    await act(async () => {
      native.signedIn?.(WATCH);
    });
    expect(flow.verify).toHaveBeenCalledWith(expect.anything(), WATCH, native.sendSecrets);
    expect(native.sendConfig).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Connected as WATCH.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy();
  });

  it('passes deployment policy into pairing before resending it separately', async () => {
    await renderSettings({
      mindroom: {
        computers: { apiUrl: 'https://api.example.org', trustedApiUrls: ['https://other.test'] },
      },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    });
    const config = {
      userId: WATCH.userId,
      defaultApiUrl: 'https://api.example.org',
      trustedApiOrigins: ['https://api.example.org', 'https://other.test'],
    };
    expect(flow.connect).toHaveBeenCalledExactlyOnceWith(
      server.client,
      native.send,
      expect.any(Function),
      config
    );
    expect(native.sendConfig).toHaveBeenCalledExactlyOnceWith(config);
    expect(flow.connect).toHaveBeenCalledBefore(native.sendConfig);
  });

  it('offers no Verify after connecting while this device has not heard of its own signature', async () => {
    // The homeserver announces the new signature a sync later: until then the local record says unsigned.
    server.crossSigned = false;
    await renderSettings();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    });
    native.status = { ...native.status, device: WATCH };
    await act(async () => {
      native.signedIn?.(WATCH);
    });
    expect(screen.getByText('Connected as WATCH.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  });

  it('reads the watch again when the app comes back to the front', async () => {
    native.status = { paired: true, installed: false, reachable: false };
    await renderSettings();
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
    // The person installed the watch app from the Watch app and came back.
    native.status = { paired: true, installed: true, reachable: true };
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByRole('button', { name: 'Connect' })).toBeTruthy();
  });

  it('offers no second Connect while the watch signs in', async () => {
    await renderSettings();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    });
    expect(screen.getByRole('button', { name: 'Connect' })).toHaveProperty('disabled', true);
  });

  it('offers Connect again once the login token has expired', async () => {
    flow.connect.mockResolvedValue({ kind: 'sent', expiresAt: Date.now() + 20 });
    await renderSettings();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    });
    expect(screen.getByRole('button', { name: 'Connect' })).toHaveProperty('disabled', true);
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 60);
      });
    });
    expect(screen.getByRole('button', { name: 'Connect' })).toHaveProperty('disabled', false);
    expect(screen.getByText('Not connected.')).toBeTruthy();
  });

  it('ignores a sign-in of another account', async () => {
    await renderSettings();
    await connectThenSignIn({ userId: '@other:mindroom.chat', deviceId: 'X', deviceKey: 'K' });
    expect(flow.verify).not.toHaveBeenCalled();
  });

  it('ignores a sign-in it did not start', async () => {
    // A fresh module: the connects other tests started do not count here.
    vi.resetModules();
    const { AppleWatch: FreshSettings } = await import('./WatchSettings');
    render(<FreshSettings requestClose={() => undefined} />);
    await act(async () => undefined);
    await act(async () => {
      native.signedIn?.(WATCH);
    });
    expect(flow.verify).not.toHaveBeenCalled();
  });

  it('says when verifying fails', async () => {
    flow.verify.mockRejectedValue(new Error('NO_WATCH'));
    await renderSettings();
    await connectThenSignIn();
    expect(screen.getByText('Could not connect: NO_WATCH')).toBeTruthy();
  });

  it('shows why connecting failed', async () => {
    flow.connect.mockResolvedValue({ kind: 'unsupported' });
    await renderSettings();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    });
    expect(screen.getByText('This homeserver cannot sign in an Apple Watch.')).toBeTruthy();
    expect(native.sendConfig).not.toHaveBeenCalled();
  });

  it('says the watch stays unverified without cross-signing keys', async () => {
    flow.verify.mockResolvedValue('no-cross-signing');
    await renderSettings();
    await connectThenSignIn();
    expect(
      screen.getByText(
        'The watch is connected but unverified: set up encryption on this iPhone to verify it.'
      )
    ).toBeTruthy();
  });

  it('sends the keys again once there is a key backup', async () => {
    flow.verify.mockResolvedValue('no-backup');
    await renderSettings();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    });
    native.status = {
      ...native.status,
      device: WATCH,
    };
    await act(async () => {
      native.signedIn?.(WATCH);
    });
    flow.verify.mockResolvedValue('verified');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    });
    expect(flow.verify).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  });

  it('says when there is no key backup to share', async () => {
    flow.verify.mockResolvedValue('no-backup');
    await renderSettings();
    await connectThenSignIn();
    expect(
      screen.getByText(
        'The watch is verified, but it cannot read messages from before it was connected: turn on key backup on this iPhone.'
      )
    ).toBeTruthy();
  });

  it('disconnects the watch', async () => {
    native.status = {
      paired: true,
      installed: true,
      reachable: true,
      device: WATCH,
    };
    await renderSettings();
    native.status = { paired: true, installed: true, reachable: true };
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    });
    expect(server.deleteMultipleDevices).toHaveBeenCalledWith(['WATCH'], undefined);
    expect(native.signOut).toHaveBeenCalled();
    expect(screen.getByText('Not connected.')).toBeTruthy();
  });
});
