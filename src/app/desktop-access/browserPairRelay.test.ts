import { withTestAccount } from '../lib/desktopAccessTestFixtures';
// @vitest-environment jsdom
import { createElement } from 'react';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import {
  ClientEvent,
  type AuthDict,
  type MatrixClient,
  type MatrixEvent,
  type ReceivedToDeviceMessage,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopAccountKey } from '../lib/desktopAccountKey';
import type {
  DesktopAccessBridge,
  DesktopAccessSnapshot,
  DesktopBridge,
} from '../lib/desktopBridge';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import {
  DESKTOP_MAC_DEVICES_ACCOUNT_DATA,
  DESKTOP_PAIRING_CONFIRMED_EVENT,
  DESKTOP_PAIRING_CONFIRM_EVENT,
  DESKTOP_PAIR_INVITE_CONFIRMED_EVENT,
  DESKTOP_PAIR_INVITE_EVENT,
  DESKTOP_PAIR_INVITE_RESULT_EVENT,
  DESKTOP_SETUP_OFFER_EVENT,
  DESKTOP_SETUP_REQUEST_EVENT,
  controllerKeyOf,
  derivePairInviteSas,
} from './desktopPairingProtocol';
import {
  registerThisMacDevice,
  relayPairToMac,
  useRegisteredMacDevices,
  type RelayPairState,
} from './browserPairRelay';
import { mintDesktopLoginToken } from './mintDesktopLoginToken';
import {
  DesktopMacRelayFeature,
  approveIncomingPairInvite,
  declineIncomingPairInvite,
  incomingPairInviteAtom,
} from './macPairInvite';

vi.mock('./mintDesktopLoginToken', { spy: true });

const bridgeState = vi.hoisted(() => ({ current: undefined as DesktopBridge | undefined }));

vi.mock('../lib/nativeShell', () => ({
  desktopBridge: () => bridgeState.current,
  isDesktopAccessAvailable: () => Boolean(bridgeState.current?.desktopAccess),
}));

type DeviceSpec = {
  userId: string;
  deviceId: string;
  curveKey: string;
  ed25519: string;
  signedByOwner: boolean;
};

const USER_ID = '@alice:example.org';
const ACCOUNT_KEY = desktopAccountKey('https://example.org', USER_ID);
const AGENT_USER = '@mindroom_general:example.org';
const MAC_DEVICE: DeviceSpec = {
  userId: USER_ID,
  deviceId: 'MAC_DEV',
  curveKey: 'curve-mac',
  ed25519: 'ed-mac',
  signedByOwner: true,
};
const BROWSER_DEVICE: DeviceSpec = {
  userId: USER_ID,
  deviceId: 'BROWSER_DEV',
  curveKey: 'curve-browser',
  ed25519: 'ed-browser',
  signedByOwner: true,
};
const UNSIGNED_BROWSER: DeviceSpec = {
  userId: USER_ID,
  deviceId: 'UNSIGNED_DEV',
  curveKey: 'curve-unsigned',
  ed25519: 'ed-unsigned',
  signedByOwner: false,
};
const AGENT_DEVICE: DeviceSpec = {
  userId: AGENT_USER,
  deviceId: 'AGENT_DEV',
  curveKey: 'curve-agent',
  ed25519: 'ed-agent',
  signedByOwner: true,
};

type BusNode = {
  spec: DeviceSpec;
  mx: MatrixClient;
  emitToDevice: (payload: ReceivedToDeviceMessage) => void;
  setAccountDataLocal: (type: string, content: Record<string, unknown>) => void;
  setAccountDataMock: ReturnType<typeof vi.fn>;
  listenerCount: () => number;
};

/** In-memory Olm to-device router connecting multiple signed-in Matrix devices and an agent. */
const createRelayNetwork = (devices: DeviceSpec[]) => {
  const accountData = new Map<string, Record<string, unknown>>();
  const nodes = new Map<string, BusNode>();

  const makeNode = (self: DeviceSpec, homeserver = 'https://example.org'): BusNode => {
    const toDeviceListeners = new Set<(payload: ReceivedToDeviceMessage) => void>();
    const accountDataListeners = new Set<(event: MatrixEvent) => void>();

    const setAccountDataMock = vi.fn(async (type: string, content: Record<string, unknown>) => {
      accountData.set(type, content);
      const event = { getType: () => type, getContent: () => content } as unknown as MatrixEvent;
      for (const node of nodes.values()) {
        if (node.spec.userId === self.userId) {
          node.setAccountDataLocal(type, content);
        }
      }
      void event;
    });

    const emitToDevice = (payload: ReceivedToDeviceMessage) => {
      for (const fn of [...toDeviceListeners]) fn(payload);
    };

    const setAccountDataLocal = (type: string, content: Record<string, unknown>) => {
      accountData.set(type, content);
      const event = { getType: () => type, getContent: () => content } as unknown as MatrixEvent;
      for (const fn of [...accountDataListeners]) fn(event);
    };

    const crypto = {
      getUserDeviceInfo: vi.fn(async (users: string[]) => {
        const result = new Map<string, Map<string, unknown>>();
        for (const uid of users) {
          const map = new Map<string, unknown>();
          for (const d of devices.filter((entry) => entry.userId === uid)) {
            map.set(d.deviceId, {
              getIdentityKey: () => d.curveKey,
              getFingerprint: () => d.ed25519,
            });
          }
          result.set(uid, map);
        }
        return result;
      }),
      getDeviceVerificationStatus: vi.fn(async (uid: string, did: string) => {
        const found = devices.find((d) => d.userId === uid && d.deviceId === did);
        return found ? { signedByOwner: found.signedByOwner } : null;
      }),
      encryptToDeviceMessages: vi.fn(
        async (
          eventType: string,
          targets: Array<{ userId: string; deviceId: string }>,
          content: Record<string, unknown>
        ) => ({
          eventType: 'm.room.encrypted',
          batch: targets.map((t) => ({
            userId: t.userId,
            deviceId: t.deviceId,
            payload: { __type: eventType, __content: content },
          })),
        })
      ),
    };

    const mx = {
      getUserId: () => self.userId,
      getAccessToken: () => 'matrix-token',
      getOpenIdToken: async () => ({ access_token: 'openid' }),
      getDeviceId: () => self.deviceId,
      getHomeserverUrl: () => homeserver,
      getCrypto: () => crypto,
      getAccountData: (type: string) => {
        const content = accountData.get(type);
        return content
          ? ({ getType: () => type, getContent: () => content } as MatrixEvent)
          : undefined;
      },
      setAccountData: setAccountDataMock,
      on: vi.fn((event: ClientEvent, listener: (...args: any[]) => void) => {
        if (event === ClientEvent.ReceivedToDeviceMessage) toDeviceListeners.add(listener);
        if (event === ClientEvent.AccountData) accountDataListeners.add(listener);
      }),
      off: vi.fn((event: ClientEvent, listener: (...args: any[]) => void) => {
        if (event === ClientEvent.ReceivedToDeviceMessage) toDeviceListeners.delete(listener);
        if (event === ClientEvent.AccountData) accountDataListeners.delete(listener);
      }),
      removeListener: vi.fn((event: ClientEvent, listener: (...args: any[]) => void) => {
        if (event === ClientEvent.ReceivedToDeviceMessage) toDeviceListeners.delete(listener);
        if (event === ClientEvent.AccountData) accountDataListeners.delete(listener);
      }),
      makeTxnId: () => 'test-transaction',
      sendToDevice: vi.fn(
        async (
          _eventType: string,
          messages: Map<string, Map<string, { __type: string; __content: Record<string, unknown> }>>
        ) => {
          for (const [userId, devices] of messages) {
            for (const [deviceId, payload] of devices) {
              const target = nodes.get(`${userId}:${deviceId}`);
              if (!target) continue;
              queueMicrotask(() => {
                target.emitToDevice({
                  message: {
                    type: payload.__type,
                    sender: self.userId,
                    content: payload.__content,
                  },
                  encryptionInfo: {
                    sender: self.userId,
                    senderDevice: self.deviceId,
                    senderCurve25519KeyBase64: self.curveKey,
                    senderVerified: false,
                  },
                });
              });
            }
          }
          return {};
        }
      ),
    } as unknown as MatrixClient;

    const node: BusNode = {
      spec: self,
      mx,
      emitToDevice,
      setAccountDataLocal,
      setAccountDataMock,
      listenerCount: () => toDeviceListeners.size,
    };
    nodes.set(`${self.userId}:${self.deviceId}`, node);
    return node;
  };

  return { makeNode, accountData };
};

const makeReadySnapshot = (
  homeserver = 'https://example.org',
  userId = USER_ID
): DesktopAccessSnapshot =>
  withTestAccount({
    availability: 'available',
    helperRunning: true,
    helperError: null,
    helperVersion: '1.2.3',
    browserExtensionPeer: null,
    status: {
      config: {
        state: 'ready',
        revision: 1,
        enabled: true,
        controllers: [],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: true,
      },
      pairing: {
        state: 'paired',
        session_state: 'ready',
        homeserver,
        user_id: userId,
        device_id: 'HELPER_DEV',
      },

      bridge: { state: 'control', active_action: null, last_error: null },
      authority: {
        control_available: true,
        lease_remaining_seconds: 0,
        control_scope: 'computer',
        controllers: {},
      },
      shell: {
        enabled: true,
        ready: true,
        pending: null,
        auto_approve_remaining_seconds: 0,
        auto_approve_until_revoked: true,
        active_request_id: null,
        handles: [],
        controllers: {},
      },
    },
    consent: {},
    permissions: {
      accessibility: 'granted',
      screen_recording: 'granted',
      gui_permissions_ready: true,
    },
    relaunchRequired: false,
    browserExtension: null,
  });

const installMacBridge = (homeserver?: string, userId?: string) => {
  const snapshot = makeReadySnapshot(homeserver, userId);
  const showMainWindow = vi.fn(async () => ({ ok: true as const, value: undefined }));
  const desktopAccess: DesktopAccessBridge = {
    beginSetup: vi.fn(async () => ({ ok: true as const, value: undefined })),
    status: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    login: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    pair: vi.fn<DesktopAccessBridge['pair']>(async ({ controller }) => ({
      ok: true as const,
      value: {
        controllerKey: controllerKeyOf({
          user_id: controller.userId,
          device_id: controller.deviceId,
          ed25519: controller.ed25519,
        }),
        deviceId: 'HELPER_DEV',
        deviceEd25519: 'ed-helper',
        verification: 'ABCD1234EFGH5678',
        confirmationCommand: '!desktop confirm',
        snapshot,
      },
    })),
    abortSetup: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    finishSetup: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    updateLimits: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    removeController: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    revokeAccount: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    revokeAll: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    requestPermission: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    relaunch: vi.fn(async () => ({ ok: true as const, value: undefined })),
    listInstalledApps: vi.fn(async () => ({ ok: true as const, value: [] })),
    pickFolder: vi.fn(async () => ({ ok: true as const, value: null })),
    killShellHandle: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    setBrowserConfig: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    browserConnect: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    browserDisconnect: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    openBrowserExtensionDir: vi.fn(async () => ({
      ok: true as const,
      value: { ok: true, extensionDir: '/tmp/browser-extension' },
    })),
  };
  bridgeState.current = {
    onShellEvent: () => () => undefined,
    showMainWindow,
    desktopAccess,
  } as unknown as DesktopBridge;
  return { desktopAccess, showMainWindow, snapshot };
};

const directRunUia = <T>(request: (auth?: AuthDict) => Promise<T>) => request();

const renderMacRelay = (mx: MatrixClient, store: ReturnType<typeof createStore>) =>
  render(
    createElement(
      Provider,
      { store },
      createElement(MatrixClientProvider, { value: mx }, createElement(DesktopMacRelayFeature))
    )
  );

let activeConnections: { namespace: string; client_name?: string; revoked_at?: string }[];
const provision = vi.fn<typeof fetch>();

beforeEach(() => {
  activeConnections = [{ namespace: '' }, { namespace: 'ab12', client_name: 'Studio Mac' }];
  provision.mockReset().mockImplementation(async (url) => {
    if (String(url).endsWith('/owned-agents')) return new Response(null, { status: 404 });
    return String(url).endsWith('/check-agents')
      ? Response.json({ owned_usernames: ['mindroom_general'] })
      : Response.json({ connections: activeConnections });
  });
  vi.stubGlobal('fetch', provision);
  vi.clearAllMocks();
  bridgeState.current = undefined;
});

afterEach(() => vi.unstubAllGlobals());

describe('registerThisMacDevice and useRegisteredMacDevices', () => {
  it('merges mac_devices account data, prunes stale devices, and excludes the current device', async () => {
    const net = createRelayNetwork([MAC_DEVICE, BROWSER_DEVICE]);
    net.accountData.set(DESKTOP_MAC_DEVICES_ACCOUNT_DATA, {
      v: 1,
      devices: [
        { device_id: 'STALE_MAC', label: 'Old Mac', updated_at: 100 },
        { device_id: BROWSER_DEVICE.deviceId, label: 'Browser Self', updated_at: 200 },
      ],
    });
    const mac = net.makeNode(MAC_DEVICE);
    const browser = net.makeNode(BROWSER_DEVICE);

    await registerThisMacDevice(mac.mx, 'Example Mac', () => 1_700_000_000_000);

    expect(mac.setAccountDataMock).toHaveBeenCalledWith(DESKTOP_MAC_DEVICES_ACCOUNT_DATA, {
      v: 1,
      devices: [
        { device_id: MAC_DEVICE.deviceId, label: 'Example Mac', updated_at: 1_700_000_000_000 },
        { device_id: BROWSER_DEVICE.deviceId, label: 'Browser Self', updated_at: 200 },
      ],
    });

    const { result } = renderHook(() => useRegisteredMacDevices(browser.mx));
    await waitFor(() => {
      expect(result.current).toEqual([
        { device_id: MAC_DEVICE.deviceId, label: 'Example Mac', updated_at: 1_700_000_000_000 },
      ]);
    });
  });
});

describe('DesktopMacRelayFeature security and Browser-to-Mac relay flows', () => {
  it('rejects unencrypted, other-user, unsigned, tampered-SAS, and foreign-homeserver pair_invite.v1 events', async () => {
    const { showMainWindow } = installMacBridge();
    const net = createRelayNetwork([MAC_DEVICE, BROWSER_DEVICE, UNSIGNED_BROWSER]);
    const mac = net.makeNode(MAC_DEVICE);
    const store = createStore();

    const { unmount } = renderMacRelay(mac.mx, store);

    const nonce = 'abcdef0123456789abcdef0123456789';
    const goodSas = await derivePairInviteSas(nonce, 'pair-code-1', BROWSER_DEVICE.deviceId);
    const baseInvite = {
      v: 1,
      nonce,
      agent_name: 'general',
      agent_user_id: AGENT_USER,
      controller: {
        user_id: AGENT_USER,
        device_id: AGENT_DEVICE.deviceId,
        ed25519: AGENT_DEVICE.ed25519,
      },
      homeserver: 'https://example.org',
      user_id: USER_ID,
      code: 'pair-code-1',
      cloudflare_access: false,
      requester_label: 'Safari',
      sas_code: goodSas,
    };

    // 1. Unencrypted
    mac.emitToDevice({
      message: { type: DESKTOP_PAIR_INVITE_EVENT, sender: USER_ID, content: baseInvite },
      encryptionInfo: null,
    });
    // 2. Other Matrix user
    mac.emitToDevice({
      message: {
        type: DESKTOP_PAIR_INVITE_EVENT,
        sender: '@attacker:evil.example',
        content: baseInvite,
      },
      encryptionInfo: {
        sender: '@attacker:evil.example',
        senderCurve25519KeyBase64: 'curve-evil',
        senderVerified: false,
      },
    });
    // 3. Unsigned device of the same user
    const unsignedSas = await derivePairInviteSas(nonce, 'pair-code-1', UNSIGNED_BROWSER.deviceId);
    mac.emitToDevice({
      message: {
        type: DESKTOP_PAIR_INVITE_EVENT,
        sender: USER_ID,
        content: { ...baseInvite, sas_code: unsignedSas },
      },
      encryptionInfo: {
        sender: USER_ID,
        senderDevice: UNSIGNED_BROWSER.deviceId,
        senderCurve25519KeyBase64: UNSIGNED_BROWSER.curveKey,
        senderVerified: false,
      },
    });
    // 4. Tampered SAS code from genuine browser device
    mac.emitToDevice({
      message: {
        type: DESKTOP_PAIR_INVITE_EVENT,
        sender: USER_ID,
        content: { ...baseInvite, sas_code: goodSas === '000000' ? '111111' : '000000' },
      },
      encryptionInfo: {
        sender: USER_ID,
        senderDevice: BROWSER_DEVICE.deviceId,
        senderCurve25519KeyBase64: BROWSER_DEVICE.curveKey,
        senderVerified: false,
      },
    });

    // 5. Wrong account or invalid invite shape, from the genuine browser device with matching SAS.
    for (const forged of [
      { homeserver: 'https://evil.example' },
      { homeserver: 'https://example.org/other' },
      { user_id: '@mallory:example.org' },
      { agent_name: 'invalid name' },
      { agent_user_id: '@mindroom_other:evil.example' },
    ]) {
      mac.emitToDevice({
        message: {
          type: DESKTOP_PAIR_INVITE_EVENT,
          sender: USER_ID,
          content: { ...baseInvite, ...forged },
        },
        encryptionInfo: {
          sender: USER_ID,
          senderDevice: BROWSER_DEVICE.deviceId,
          senderCurve25519KeyBase64: BROWSER_DEVICE.curveKey,
          senderVerified: false,
        },
      });
    }

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(store.get(incomingPairInviteAtom)).toBeNull();
    expect(showMainWindow).not.toHaveBeenCalled();
    expect(provision).not.toHaveBeenCalled();

    // 6. Genuine Olm-encrypted invite from signed browser device with matching SAS
    mac.emitToDevice({
      message: { type: DESKTOP_PAIR_INVITE_EVENT, sender: USER_ID, content: baseInvite },
      encryptionInfo: {
        sender: USER_ID,
        senderDevice: BROWSER_DEVICE.deviceId,
        senderCurve25519KeyBase64: BROWSER_DEVICE.curveKey,
        senderVerified: false,
      },
    });

    await waitFor(() => {
      expect(store.get(incomingPairInviteAtom)).toMatchObject({
        senderDeviceId: BROWSER_DEVICE.deviceId,
        senderEd25519: BROWSER_DEVICE.ed25519,
        invite: baseInvite,
      });
    });
    expect(showMainWindow).toHaveBeenCalledTimes(1);

    unmount();
    expect(mac.listenerCount()).toBe(0);
  });

  it.each(['local retry', 'blocked', 'partial browser verification', 'hosted custom ID'] as const)(
    'completes a browser-to-Mac invite with %s',
    async (mode) => {
      const hostedAgent = mode === 'hosted custom ID';
      const blocked = mode === 'blocked';
      const partial = mode === 'partial browser verification';
      const exhausted = mode === 'local retry';
      const version = exhausted ? 1 : 2;
      const agentName = hostedAgent ? 'studio' : 'general';
      const server = version === 2 ? 'matrix.example.org' : 'mindroom.chat';
      const homeserver = `https://${server}`;
      const onServer = (device: DeviceSpec): DeviceSpec => ({
        ...device,
        userId: device.userId.replace('example.org', server),
      });
      const [macDevice, browserDevice, agentDevice] = [
        onServer(MAC_DEVICE),
        onServer(BROWSER_DEVICE),
        onServer(AGENT_DEVICE),
      ];
      if (hostedAgent) agentDevice.userId = `@z.alice.studio:${server}`;
      const net = createRelayNetwork([macDevice, browserDevice, agentDevice]);
      const mac = net.makeNode(macDevice, homeserver);
      const browser = net.makeNode(browserDevice, homeserver);
      const agent = net.makeNode(agentDevice, homeserver);
      const { desktopAccess, snapshot } = installMacBridge(homeserver, macDevice.userId);
      if (exhausted) {
        const stopped = {
          ...snapshot,
          helperRunning: false,
          helperError: 'MindRoom Desktop Helper exited unexpectedly.',
          helperVersion: null,
          accounts: {},
        };
        vi.mocked(desktopAccess.status).mockImplementation(async (statusMode) => ({
          ok: true,
          value: statusMode === 'reconnect' ? snapshot : stopped,
        }));
      }
      const macBridge = bridgeState.current!;
      const ownedAgents = {
        owned_agents: [{ user_id: agentDevice.userId, agent_name: agentName }],
      };
      const verifyOnMac = vi.fn<NonNullable<DesktopBridge['provisioningRequest']>>(
        async ({ url }) => {
          if (url.endsWith('/owned-agents')) {
            return {
              ok: true,
              value: hostedAgent
                ? { status: 200, text: JSON.stringify(ownedAgents) }
                : { status: 404, text: '' },
            };
          }
          const payload = url.endsWith('/check-agents')
            ? { owned_usernames: ['mindroom_general'] }
            : { connections: [{ namespace: '' }] };
          return { ok: true, value: { status: 200, text: JSON.stringify(payload) } };
        }
      );
      if (version === 2) {
        provision.mockImplementation(async (url) => {
          if (blocked) throw new TypeError('CORS blocked');
          const path = String(url);
          if (path.endsWith('/owned-agents')) {
            if (partial) throw new TypeError('CORS blocked');
            return Response.json(ownedAgents);
          }
          return path.endsWith('/check-agents')
            ? Response.json({ owned_usernames: ['mindroom_general'] })
            : Response.json({ connections: [{ namespace: '' }] });
        });
      }
      const store = createStore();

      // Agent responds to setup_request.v1 and pairing_confirm.v1 over Olm.
      agent.mx.on(ClientEvent.ReceivedToDeviceMessage, (payload: ReceivedToDeviceMessage) => {
        const { message } = payload;
        if (message.type === DESKTOP_SETUP_REQUEST_EVENT) {
          expect(message.content.agent_name).toBe(agentName);
          // The browser's probe has already completed. The receiving Mac uses its separate IPC transport.
          if (version === 2)
            bridgeState.current = { ...macBridge, provisioningRequest: verifyOnMac };
          browser.emitToDevice({
            message: {
              type: DESKTOP_SETUP_OFFER_EVENT,
              sender: agentDevice.userId,
              content: {
                v: 1,
                nonce: message.content.nonce,
                agent_name: agentName,
                eligible: true,
                homeserver,
                user_id: macDevice.userId,
                code: 'relay-code-42',
                cloudflare_access: false,
              },
            },
            encryptionInfo: {
              sender: agentDevice.userId,
              senderDevice: AGENT_DEVICE.deviceId,
              senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
              senderVerified: false,
            },
          });
        } else if (message.type === DESKTOP_PAIRING_CONFIRM_EVENT) {
          expect(message.content.token).toBe('relay-code-42');
          expect(message.content.device_id).toBe('HELPER_DEV');
          browser.emitToDevice({
            message: {
              type: DESKTOP_PAIRING_CONFIRMED_EVENT,
              sender: agentDevice.userId,
              content: { v: 1, nonce: message.content.nonce, agent_name: agentName, ok: true },
            },
            encryptionInfo: {
              sender: agentDevice.userId,
              senderDevice: AGENT_DEVICE.deviceId,
              senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
              senderVerified: false,
            },
          });
        }
      });

      const { unmount } = renderMacRelay(mac.mx, store);
      if (version === 2) bridgeState.current = undefined;

      const states: RelayPairState[] = [];
      const relayPromise = relayPairToMac(
        browser.mx,
        { device_id: MAC_DEVICE.deviceId, label: 'Example Mac', updated_at: 1_700_000_000_000 },
        agentDevice.userId,
        hostedAgent ? 'z.alice.studio' : agentName,
        (state) => states.push(state)
      );

      // Wait for Mac to receive the verified invite.
      await waitFor(() => {
        expect(store.get(incomingPairInviteAtom)).not.toBeNull();
      });
      const incoming = store.get(incomingPairInviteAtom)!;
      expect(incoming.invite).toMatchObject({ v: version, agent_name: agentName });
      if (version === 2) {
        expect(provision).toHaveBeenCalledTimes(partial ? 3 : 2);
        expect(verifyOnMac).toHaveBeenCalledWith(
          expect.objectContaining({ url: `${homeserver}/v1/local-mindroom/connections` })
        );
        expect(verifyOnMac).toHaveBeenCalledTimes(hostedAgent ? 2 : 3);
      }
      const awaiting = states.find((s) => s.phase === 'awaiting_mac');
      expect(awaiting).toBeDefined();
      if (awaiting && awaiting.phase === 'awaiting_mac') {
        expect(incoming.invite.sas_code).toBe(awaiting.sasCode);
      }

      // Approve on the Mac while Browser awaits pair_invite_result.v1 and sends pair_invite_confirmed.v1.
      const [relayResult, macSnapshot] = await Promise.all([
        relayPromise,
        approveIncomingPairInvite(
          mac.mx,
          incoming,
          directRunUia,
          'full',
          undefined,
          undefined,
          store
        ),
      ]);

      expect(relayResult).toMatchObject({
        deviceId: 'HELPER_DEV',
        deviceEd25519: 'ed-helper',
      });
      expect(macSnapshot).toBeDefined();
      if (version === 2) expect(verifyOnMac).toHaveBeenCalledTimes(hostedAgent ? 4 : 6);
      const accountKey = desktopAccountKey(homeserver, macDevice.userId);
      expect(desktopAccess.beginSetup).toHaveBeenCalledExactlyOnceWith(accountKey);
      expect(desktopAccess.status).toHaveBeenCalledExactlyOnceWith('reconnect');
      expect(mintDesktopLoginToken).not.toHaveBeenCalled();
      expect(desktopAccess.login).not.toHaveBeenCalled();
      expect(desktopAccess.pair).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          allowedRequesterIds: [macDevice.userId],
          allowedAgentNames: [agentName],
        }),
        accountKey
      );
      expect(desktopAccess.finishSetup).toHaveBeenCalledExactlyOnceWith(
        {
          controllerKey: `["${agentDevice.userId}", "AGENT_DEV", "ed-agent"]`,
          agentName,
          mode: 'full',
        },
        accountKey
      );
      expect(store.get(incomingPairInviteAtom)).toBeNull();
      expect(states.map((s) => s.phase)).toEqual([
        'requesting_offer',
        'awaiting_mac',
        'confirming',
        'paired',
      ]);

      unmount();
    }
  );

  it('forwards authoritative offer.agent_name in pair_invite.v1 for namespaced agents', async () => {
    const { desktopAccess } = installMacBridge();
    const namespacedUser = '@mindroom_writer_ab12:example.org';
    const namespacedAgentDevice = {
      userId: namespacedUser,
      deviceId: 'WRITER_DEV',
      curveKey: 'curve-writer',
      ed25519: 'ed-writer',
      signedByOwner: true,
    };
    const net = createRelayNetwork([MAC_DEVICE, BROWSER_DEVICE, namespacedAgentDevice]);
    const mac = net.makeNode(MAC_DEVICE);
    const browser = net.makeNode(BROWSER_DEVICE);
    const agent = net.makeNode(namespacedAgentDevice);
    const store = createStore();

    agent.mx.on(ClientEvent.ReceivedToDeviceMessage, (payload: ReceivedToDeviceMessage) => {
      const { message } = payload;
      if (message.type === DESKTOP_SETUP_REQUEST_EVENT) {
        const requested = message.content.agent_name as string;
        browser.emitToDevice({
          message: {
            type: DESKTOP_SETUP_OFFER_EVENT,
            sender: namespacedUser,
            content:
              requested === 'writer_ab12'
                ? {
                    v: 1,
                    nonce: message.content.nonce,
                    agent_name: 'writer',
                    eligible: false,
                    homeserver: null,
                    user_id: null,
                    code: null,
                    cloudflare_access: false,
                    error: 'Use configured agent name writer.',
                  }
                : {
                    v: 1,
                    nonce: message.content.nonce,
                    agent_name: 'writer',
                    eligible: true,
                    homeserver: 'https://example.org',
                    user_id: USER_ID,
                    code: 'ns-relay-code',
                    cloudflare_access: false,
                  },
          },
          encryptionInfo: {
            sender: namespacedUser,
            senderDevice: namespacedAgentDevice.deviceId,
            senderCurve25519KeyBase64: namespacedAgentDevice.curveKey,
            senderVerified: false,
          },
        });
      } else if (message.type === DESKTOP_PAIRING_CONFIRM_EVENT) {
        browser.emitToDevice({
          message: {
            type: DESKTOP_PAIRING_CONFIRMED_EVENT,
            sender: namespacedUser,
            content: { v: 1, nonce: message.content.nonce, agent_name: 'writer', ok: true },
          },
          encryptionInfo: {
            sender: namespacedUser,
            senderDevice: namespacedAgentDevice.deviceId,
            senderCurve25519KeyBase64: namespacedAgentDevice.curveKey,
            senderVerified: false,
          },
        });
      }
    });

    const { unmount } = renderMacRelay(mac.mx, store);

    const relayPromise = relayPairToMac(
      browser.mx,
      { device_id: MAC_DEVICE.deviceId, label: 'Example Mac', updated_at: 1_700_000_000_000 },
      namespacedUser,
      'writer_ab12'
    );

    await waitFor(() => {
      expect(store.get(incomingPairInviteAtom)).not.toBeNull();
    });
    const incoming = store.get(incomingPairInviteAtom)!;
    expect(incoming.invite.agent_name).toBe('writer');

    await Promise.all([
      relayPromise,
      approveIncomingPairInvite(
        mac.mx,
        incoming,
        directRunUia,
        'full',
        undefined,
        undefined,
        store
      ),
    ]);

    expect(desktopAccess.pair).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedAgentNames: ['writer'],
      }),
      ACCOUNT_KEY
    );
    expect(desktopAccess.finishSetup).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'writer',
      }),
      ACCOUNT_KEY
    );
    unmount();
  });

  it('notifies browser and clears invite atom when declined on Mac', async () => {
    installMacBridge();
    const net = createRelayNetwork([MAC_DEVICE, BROWSER_DEVICE, AGENT_DEVICE]);
    const mac = net.makeNode(MAC_DEVICE);
    const browser = net.makeNode(BROWSER_DEVICE);
    const agent = net.makeNode(AGENT_DEVICE);
    const store = createStore();

    agent.mx.on(ClientEvent.ReceivedToDeviceMessage, (payload: ReceivedToDeviceMessage) => {
      if (payload.message.type !== DESKTOP_SETUP_REQUEST_EVENT) return;
      browser.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: {
            v: 1,
            nonce: payload.message.content.nonce,
            agent_name: 'general',
            eligible: true,
            homeserver: 'https://example.org',
            user_id: USER_ID,
            code: 'decline-code-1',
            cloudflare_access: false,
          },
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderDevice: AGENT_DEVICE.deviceId,
          senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
          senderVerified: false,
        },
      });
    });

    const { unmount } = renderMacRelay(mac.mx, store);

    const relayPromise = relayPairToMac(
      browser.mx,
      { device_id: MAC_DEVICE.deviceId, label: 'Example Mac', updated_at: 1_700_000_000_000 },
      AGENT_USER,
      'general'
    );

    await waitFor(() => {
      expect(store.get(incomingPairInviteAtom)).not.toBeNull();
    });
    const incoming = store.get(incomingPairInviteAtom)!;

    await declineIncomingPairInvite(mac.mx, incoming, store);
    expect(store.get(incomingPairInviteAtom)).toBeNull();
    await expect(relayPromise).rejects.toThrow('Declined on Mac.');

    unmount();
  });

  it('rejects spoofed pair_invite_result.v1 and pair_invite_confirmed.v1 from wrong devices', async () => {
    installMacBridge();
    const otherSignedDevice: DeviceSpec = {
      userId: USER_ID,
      deviceId: 'OTHER_DEV',
      curveKey: 'curve-other',
      ed25519: 'ed-other',
      signedByOwner: true,
    };
    const net = createRelayNetwork([MAC_DEVICE, BROWSER_DEVICE, otherSignedDevice, AGENT_DEVICE]);
    const mac = net.makeNode(MAC_DEVICE);
    const browser = net.makeNode(BROWSER_DEVICE);
    const store = createStore();

    // Send a spoofed pair_invite_confirmed.v1 from OTHER_DEV while Mac waits for BROWSER_DEV.
    const nonce = 'fedcba9876543210fedcba9876543210';
    const sasCode = await derivePairInviteSas(nonce, 'code-99', BROWSER_DEVICE.deviceId);
    const incoming = {
      invite: {
        v: 1 as const,
        nonce,
        agent_name: 'general',
        agent_user_id: AGENT_USER,
        controller: {
          user_id: AGENT_USER,
          device_id: AGENT_DEVICE.deviceId,
          ed25519: AGENT_DEVICE.ed25519,
        },
        homeserver: 'https://example.org',
        user_id: USER_ID,
        code: 'code-99',
        cloudflare_access: false,
        requester_label: 'Safari',
        sas_code: sasCode,
      },
      senderDeviceId: BROWSER_DEVICE.deviceId,
      senderEd25519: BROWSER_DEVICE.ed25519,
      receivedAt: Date.now(),
    };
    store.set(incomingPairInviteAtom, incoming);

    browser.mx.on(ClientEvent.ReceivedToDeviceMessage, (payload: ReceivedToDeviceMessage) => {
      if (payload.message.type !== DESKTOP_PAIR_INVITE_RESULT_EVENT) return;
      // Spoofed confirmation from OTHER_DEV must be ignored.
      mac.emitToDevice({
        message: {
          type: DESKTOP_PAIR_INVITE_CONFIRMED_EVENT,
          sender: USER_ID,
          content: { v: 1, nonce, ok: true },
        },
        encryptionInfo: {
          sender: USER_ID,
          senderDevice: otherSignedDevice.deviceId,
          senderCurve25519KeyBase64: otherSignedDevice.curveKey,
          senderVerified: false,
        },
      });
    });

    await expect(
      approveIncomingPairInvite(
        mac.mx,
        incoming,
        directRunUia,
        'full',
        undefined,
        { confirmTimeoutMs: 60 },
        store
      )
    ).rejects.toThrow(/timed out/i);
  });
  it('ignores a pair_invite_result.v1 from another device of the account in the browser', async () => {
    const otherSignedDevice: DeviceSpec = {
      userId: USER_ID,
      deviceId: 'OTHER_DEV',
      curveKey: 'curve-other',
      ed25519: 'ed-other',
      signedByOwner: true,
    };
    const net = createRelayNetwork([MAC_DEVICE, BROWSER_DEVICE, otherSignedDevice, AGENT_DEVICE]);
    const mac = net.makeNode(MAC_DEVICE);
    const browser = net.makeNode(BROWSER_DEVICE);
    const agent = net.makeNode(AGENT_DEVICE);
    const confirms: unknown[] = [];
    agent.mx.on(ClientEvent.ReceivedToDeviceMessage, (payload: ReceivedToDeviceMessage) => {
      if (payload.message.type === DESKTOP_PAIRING_CONFIRM_EVENT) confirms.push(payload.message);
      if (payload.message.type !== DESKTOP_SETUP_REQUEST_EVENT) return;
      browser.emitToDevice({
        message: {
          type: DESKTOP_SETUP_OFFER_EVENT,
          sender: AGENT_USER,
          content: {
            v: 1,
            nonce: payload.message.content.nonce,
            agent_name: 'general',
            eligible: true,
            homeserver: 'https://example.org',
            user_id: USER_ID,
            code: 'spoof-code-7',
            cloudflare_access: false,
          },
        },
        encryptionInfo: {
          sender: AGENT_USER,
          senderDevice: AGENT_DEVICE.deviceId,
          senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
          senderVerified: false,
        },
      });
    });
    // The Mac app is not running its relay here; the test answers for it by hand.
    let inviteNonce: unknown;
    mac.mx.on(ClientEvent.ReceivedToDeviceMessage, (payload: ReceivedToDeviceMessage) => {
      if (payload.message.type === DESKTOP_PAIR_INVITE_EVENT)
        inviteNonce = payload.message.content.nonce;
    });

    const states: RelayPairState[] = [];
    const relayPromise = relayPairToMac(
      browser.mx,
      { device_id: MAC_DEVICE.deviceId, label: 'Example Mac', updated_at: 1_700_000_000_000 },
      AGENT_USER,
      'general',
      (state) => states.push(state)
    );
    const settled = vi.fn();
    relayPromise.then(settled, settled);
    await waitFor(() => {
      expect(inviteNonce).toBeDefined();
    });

    // Another signed device of the account names a helper of its own for the agent to trust.
    browser.emitToDevice({
      message: {
        type: DESKTOP_PAIR_INVITE_RESULT_EVENT,
        sender: USER_ID,
        content: {
          v: 1,
          nonce: inviteNonce,
          ok: true,
          device_id: 'EVIL_HELPER',
          device_ed25519: 'ed-evil-helper',
          verification: 'FFFF0000FFFF0000',
        },
      },
      encryptionInfo: {
        sender: USER_ID,
        senderDevice: otherSignedDevice.deviceId,
        senderCurve25519KeyBase64: otherSignedDevice.curveKey,
        senderVerified: false,
      },
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(settled).not.toHaveBeenCalled();
    expect(confirms).toEqual([]);
    expect(states.map((s) => s.phase)).toEqual(['requesting_offer', 'awaiting_mac']);

    // The browser still waits for the Mac it invited, and takes that Mac's answer.
    browser.emitToDevice({
      message: {
        type: DESKTOP_PAIR_INVITE_RESULT_EVENT,
        sender: USER_ID,
        content: { v: 1, nonce: inviteNonce, ok: false, error: 'Declined on Mac.' },
      },
      encryptionInfo: {
        sender: USER_ID,
        senderDevice: MAC_DEVICE.deviceId,
        senderCurve25519KeyBase64: MAC_DEVICE.curveKey,
        senderVerified: false,
      },
    });
    await expect(relayPromise).rejects.toThrow('Declined on Mac.');
    expect(confirms).toEqual([]);
  });

  it.each([
    ['another homeserver', { homeserver: 'https://evil.example' }, /homeserver/i],
    ['another account', { user_id: '@mallory:example.org' }, /account/i],
    ['an unrelated agent name', { agent_name: 'other' }, /Matrix ID/],
  ])(
    'sends no invite from the browser when the setup offer names %s',
    async (_label, forged, message) => {
      const net = createRelayNetwork([MAC_DEVICE, BROWSER_DEVICE, AGENT_DEVICE]);
      const mac = net.makeNode(MAC_DEVICE);
      const browser = net.makeNode(BROWSER_DEVICE);
      const agent = net.makeNode(AGENT_DEVICE);
      const invites: unknown[] = [];
      mac.mx.on(ClientEvent.ReceivedToDeviceMessage, (payload: ReceivedToDeviceMessage) => {
        invites.push(payload.message.type);
      });
      agent.mx.on(ClientEvent.ReceivedToDeviceMessage, (payload: ReceivedToDeviceMessage) => {
        if (payload.message.type !== DESKTOP_SETUP_REQUEST_EVENT) return;
        browser.emitToDevice({
          message: {
            type: DESKTOP_SETUP_OFFER_EVENT,
            sender: AGENT_USER,
            content: {
              v: 1,
              nonce: payload.message.content.nonce,
              agent_name: 'general',
              eligible: true,
              homeserver: 'https://example.org',
              user_id: USER_ID,
              code: 'forged-offer-1',
              cloudflare_access: false,
              ...forged,
            },
          },
          encryptionInfo: {
            sender: AGENT_USER,
            senderDevice: AGENT_DEVICE.deviceId,
            senderCurve25519KeyBase64: AGENT_DEVICE.curveKey,
            senderVerified: false,
          },
        });
      });
      const states: RelayPairState[] = [];

      await expect(
        relayPairToMac(
          browser.mx,
          { device_id: MAC_DEVICE.deviceId, label: 'Mac', updated_at: 1_700_000_000_000 },
          AGENT_USER,
          'general',
          (state) => states.push(state)
        )
      ).rejects.toThrow(message);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(states.map((s) => s.phase)).toEqual(['requesting_offer']);
      expect(invites).toEqual([]);
    }
  );

  it.each([
    ['another homeserver', { homeserver: 'https://evil.example' }, /homeserver/i],
    ['another account', { user_id: '@mallory:example.org' }, /account/i],
    ['an unrelated agent name', { agent_name: 'other' }, /valid agent/],
    ['a different hosted name', { agent_name: 'other' }, /verified agent name/, true],
  ])(
    'refuses to approve an invite that names %s without opening a setup or touching the helper',
    async (_label, forged, message, hostedMismatch = false) => {
      const server = hostedMismatch ? 'example.org' : 'mindroom.chat';
      const homeserver = `https://${server}`;
      const userId = MAC_DEVICE.userId.replace('example.org', server);
      const macDevice = { ...MAC_DEVICE, userId };
      const browserDevice = { ...BROWSER_DEVICE, userId };
      const agent = {
        ...AGENT_DEVICE,
        userId: hostedMismatch ? `@z.alice.studio:${server}` : `@mindroom_general:${server}`,
      };
      const { desktopAccess } = installMacBridge(homeserver, userId);
      const net = createRelayNetwork([macDevice, browserDevice, agent]);
      const mac = net.makeNode(macDevice, homeserver);
      if (hostedMismatch) {
        provision.mockImplementation(async (url) =>
          String(url).endsWith('/owned-agents')
            ? Response.json({ owned_agents: [{ user_id: agent.userId, agent_name: 'studio' }] })
            : new Response(null, { status: 404 })
        );
      }
      const store = createStore();
      const nonce = '0123456789abcdef0123456789abcdef';
      const incoming = {
        invite: {
          v: 1 as const,
          nonce,
          agent_name: 'general',
          agent_user_id: agent.userId,
          controller: {
            user_id: agent.userId,
            device_id: agent.deviceId,
            ed25519: agent.ed25519,
          },
          homeserver,
          user_id: macDevice.userId,
          code: 'code-forged',
          cloudflare_access: false,
          requester_label: 'Safari',
          sas_code: await derivePairInviteSas(nonce, 'code-forged', BROWSER_DEVICE.deviceId),
          ...forged,
        },
        senderDeviceId: BROWSER_DEVICE.deviceId,
        senderEd25519: BROWSER_DEVICE.ed25519,
        receivedAt: Date.now(),
      };
      store.set(incomingPairInviteAtom, incoming);

      await expect(
        approveIncomingPairInvite(
          mac.mx,
          incoming,
          directRunUia,
          'full',
          undefined,
          undefined,
          store
        )
      ).rejects.toThrow(message);

      expect(desktopAccess.beginSetup).not.toHaveBeenCalled();
      expect(desktopAccess.status).not.toHaveBeenCalled();
      expect(desktopAccess.login).not.toHaveBeenCalled();
      expect(desktopAccess.pair).not.toHaveBeenCalled();
      expect(store.get(incomingPairInviteAtom)).toBeNull();
    }
  );

  it('refuses an unowned target before the browser requests an offer', async () => {
    activeConnections = [{ namespace: 'ab12' }];
    const net = createRelayNetwork([MAC_DEVICE, BROWSER_DEVICE, AGENT_DEVICE]);
    const browser = net.makeNode(BROWSER_DEVICE);
    await expect(
      relayPairToMac(
        browser.mx,
        { device_id: MAC_DEVICE.deviceId, label: 'Mac', updated_at: 1 },
        AGENT_USER,
        'general'
      )
    ).rejects.toThrow(/does not belong/);
    expect(browser.mx.sendToDevice).not.toHaveBeenCalled();
  });

  it('rejects a verified but unowned invite and checks again at consent after revocation', async () => {
    const { desktopAccess, showMainWindow } = installMacBridge();
    const net = createRelayNetwork([MAC_DEVICE, BROWSER_DEVICE]);
    const mac = net.makeNode(MAC_DEVICE);
    const browser = net.makeNode(BROWSER_DEVICE);
    const result = vi.fn<(payload: ReceivedToDeviceMessage) => void>();
    browser.mx.on(ClientEvent.ReceivedToDeviceMessage, result);
    const store = createStore();
    renderMacRelay(mac.mx, store);
    const nonce = '0123456789abcdef0123456789abcdef';
    const agentUserId = '@mindroom_general_ab12:example.org';
    const invite = {
      v: 1,
      nonce,
      agent_name: 'general',
      agent_user_id: agentUserId,
      controller: {
        user_id: agentUserId,
        device_id: AGENT_DEVICE.deviceId,
        ed25519: AGENT_DEVICE.ed25519,
      },
      homeserver: 'https://example.org',
      user_id: USER_ID,
      code: 'code-revoked',
      cloudflare_access: false,
      requester_label: 'Safari',
      sas_code: await derivePairInviteSas(nonce, 'code-revoked', BROWSER_DEVICE.deviceId),
    };
    const receive = () =>
      mac.emitToDevice({
        message: { type: DESKTOP_PAIR_INVITE_EVENT, sender: USER_ID, content: invite },
        encryptionInfo: {
          sender: USER_ID,
          senderDevice: BROWSER_DEVICE.deviceId,
          senderCurve25519KeyBase64: BROWSER_DEVICE.curveKey,
          senderVerified: false,
        },
      });
    const failed = {
      message: expect.objectContaining({
        type: DESKTOP_PAIR_INVITE_RESULT_EVENT,
        content: expect.objectContaining({ nonce, ok: false }),
      }),
    };
    const revoked = [{ namespace: 'ab12', revoked_at: '2026-11-01' }];
    activeConnections = revoked;
    receive();
    await waitFor(() => expect(result).toHaveBeenCalledWith(expect.objectContaining(failed)));
    expect(store.get(incomingPairInviteAtom)).toBeNull();
    expect(showMainWindow).not.toHaveBeenCalled();

    activeConnections = [{ namespace: 'ab12', client_name: 'Studio Mac' }];
    receive();
    await waitFor(() => expect(store.get(incomingPairInviteAtom)?.installName).toBe('Studio Mac'));
    const incoming = store.get(incomingPairInviteAtom)!;
    activeConnections = revoked;
    await act(async () => {
      await expect(
        approveIncomingPairInvite(
          mac.mx,
          incoming,
          directRunUia,
          'full',
          undefined,
          undefined,
          store
        )
      ).rejects.toThrow(/does not belong/);
    });
    expect(store.get(incomingPairInviteAtom)).toBeNull();
    expect(result).toHaveBeenCalledTimes(2);
    expect(result).toHaveBeenLastCalledWith(expect.objectContaining(failed));
    for (const call of [
      desktopAccess.beginSetup,
      desktopAccess.login,
      desktopAccess.pair,
      desktopAccess.finishSetup,
    ]) {
      expect(call).not.toHaveBeenCalled();
    }
  });

  it('authorizes and rolls back the claimed slot without clearing another account’s invite', async () => {
    const { desktopAccess } = installMacBridge();
    const net = createRelayNetwork([MAC_DEVICE, BROWSER_DEVICE, AGENT_DEVICE]);
    const mac = net.makeNode(MAC_DEVICE);
    net.makeNode(BROWSER_DEVICE);
    const nonce = '00112233445566778899aabbccddeeff';
    const incoming = {
      invite: {
        v: 1 as const,
        nonce,
        agent_name: 'general',
        agent_user_id: AGENT_USER,
        controller: {
          user_id: AGENT_USER,
          device_id: AGENT_DEVICE.deviceId,
          ed25519: AGENT_DEVICE.ed25519,
        },
        homeserver: 'https://example.org',
        user_id: USER_ID,
        code: 'code-order',
        cloudflare_access: false,
        requester_label: 'Safari',
        sas_code: await derivePairInviteSas(nonce, 'code-order', BROWSER_DEVICE.deviceId),
      },
      senderDeviceId: BROWSER_DEVICE.deviceId,
      senderEd25519: BROWSER_DEVICE.ed25519,
      receivedAt: Date.now(),
    };

    const store = createStore();
    const otherInvite = {
      ...incoming,
      invite: { ...incoming.invite, homeserver: 'https://other.example.org' },
    };
    store.set(incomingPairInviteAtom, otherInvite);

    // Nobody answers for the browser, so the approval ends at the confirmation it waits for.
    await expect(
      approveIncomingPairInvite(
        mac.mx,
        incoming,
        directRunUia,
        'full',
        undefined,
        { confirmTimeoutMs: 30 },
        store
      )
    ).rejects.toThrow(/timed out/i);

    expect(desktopAccess.beginSetup).toHaveBeenCalledExactlyOnceWith(ACCOUNT_KEY);
    const [began] = vi.mocked(desktopAccess.beginSetup).mock.invocationCallOrder;
    const [status] = vi.mocked(desktopAccess.status).mock.invocationCallOrder;
    const [paired] = vi.mocked(desktopAccess.pair).mock.invocationCallOrder;
    expect(began).toBeLessThan(status ?? 0);
    expect(began).toBeLessThan(paired ?? 0);
    expect(desktopAccess.abortSetup).toHaveBeenCalledWith(
      '["@mindroom_general:example.org", "AGENT_DEV", "ed-agent"]',
      ACCOUNT_KEY
    );
    expect(desktopAccess.finishSetup).not.toHaveBeenCalled();
    expect(store.get(incomingPairInviteAtom)).toBe(otherInvite);
  });
});
