import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultStore } from 'jotai';
import type { IOpenIDToken, MatrixClient } from 'matrix-js-sdk';
import type { ClientConfig } from '../config/useClientConfig';
import { requestAudienceOpenIdToken } from '../matrix/openidAudience';
import {
  ClientSessions,
  MindroomServerError,
  clientSessions,
  revokeClientSessions,
} from './clientSessions';
import { getComputerServicePreferenceAtom } from './computerServiceSettings';

const ANN = '@ann:one.example';
const BOB = '@bob:two.example';
const API_URL = 'https://mindroom.example.org';
const NOW = Date.UTC(2026, 10, 7, 9, 30);

const TOKEN = vi.hoisted((): IOpenIDToken => ({
  access_token: 'openid',
  token_type: 'Bearer',
  matrix_server_name: 'example.org',
  expires_in: 3600,
}));
vi.mock('../matrix/openidAudience', () => ({
  requestAudienceOpenIdToken: vi.fn(async () => TOKEN),
}));
const config = vi.hoisted(() => ({ current: undefined as ClientConfig | undefined }));
vi.mock('../config/useClientConfig', () => ({ getClientConfig: () => config.current }));
type Sent = { url: string; init: RequestInit };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const isSignIn = ({ url, init }: Sent) =>
  url.endsWith('/api/client-sessions') && init.method === 'POST';

/** MindRoom servers: client sessions, numbered across servers, and the answers a test sets. */
const fakeServer = () => {
  const sent: Sent[] = [];
  let sessions = 0;
  const route = vi.fn((): Response => json({}));
  return {
    sent,
    route,
    request: vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      sent.push({ url, init });
      if (isSignIn({ url, init })) {
        sessions += 1;
        return json({
          session_token: `session-${sessions}`,
          user_id: ANN,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        });
      }
      return route();
    }),
    signIns: () => sent.filter(isSignIn).length,
    /** Each request after the sign-ins, as `<method> <url> <bearer>`. */
    routes: () =>
      sent
        .filter((request) => !isSignIn(request))
        .map(
          ({ url, init }) =>
            `${init.method ?? 'GET'} ${url} ${new Headers(init.headers).get('Authorization')}`
        ),
  };
};

/** The websockets the page opened; a test opens or closes each as its server would. */
class FakeSocket extends EventTarget {
  static made: FakeSocket[] = [];

  readonly url: string;

  readonly protocols: string[];

  constructor(url: URL, protocols: string[]) {
    super();
    this.url = String(url);
    this.protocols = protocols;
    FakeSocket.made.push(this);
  }

  open() {
    this.dispatchEvent(new Event('open'));
  }

  closeWith(code: number) {
    this.dispatchEvent(Object.assign(new Event('close'), { code }));
  }
}

const pending = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

const sessions = (server: ReturnType<typeof fakeServer>, apiUrl = API_URL) =>
  new ClientSessions({ apiUrl, getOpenIdToken: async () => TOKEN, request: server.request });

beforeEach(() => {
  config.current = undefined;
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  getDefaultStore().set(getComputerServicePreferenceAtom(ANN), null);
  getDefaultStore().set(getComputerServicePreferenceAtom(BOB), null);
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  FakeSocket.made = [];
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('clientSessions', () => {
  it("is one per account and server, which signs in with a token bound to the server's origin", async () => {
    const server = fakeServer();
    vi.stubGlobal('fetch', server.request);
    const ann = { getUserId: () => ANN } as MatrixClient;
    const bob = { getUserId: () => BOB } as MatrixClient;

    getDefaultStore().set(getComputerServicePreferenceAtom(BOB), API_URL);
    const published = clientSessions(ann, API_URL);
    expect(clientSessions(ann, API_URL)).toBe(published);
    expect(clientSessions(bob, API_URL)).not.toBe(published);
    expect(clientSessions(ann, 'https://other.example.org')).not.toBe(published);

    await published.send('/api/plugins');
    await clientSessions(ann, API_URL).send('/api/plugins');
    expect(server.signIns()).toBe(1);
    // Bob's saved choice does not relax the binding requirement for Ann.
    expect(requestAudienceOpenIdToken).toHaveBeenLastCalledWith(ann, API_URL, {
      requireBinding: true,
    });
    await clientSessions(bob, API_URL).send('/api/plugins');
    expect(requestAudienceOpenIdToken).toHaveBeenLastCalledWith(bob, API_URL, {
      requireBinding: false,
    });
  });

  it.each([
    {
      where: "the deployment's",
      configure: () => {
        config.current = { mindroom: { computers: { apiUrl: `${API_URL}/` } } };
      },
    },
    {
      where: 'the one in Settings',
      configure: () => getDefaultStore().set(getComputerServicePreferenceAtom(ANN), API_URL),
    },
  ])(
    'signs in once, without the binding check, to a server the agents publish that is $where',
    async ({ configure }) => {
      const server = fakeServer();
      vi.stubGlobal('fetch', server.request);
      const ann = { getUserId: () => ANN } as MatrixClient;
      configure();

      await clientSessions(ann, API_URL).send('/api/plugins');
      await clientSessions(ann, API_URL).send('/api/plugins');

      expect(server.signIns()).toBe(1);
      expect(requestAudienceOpenIdToken).toHaveBeenLastCalledWith(ann, API_URL, {
        requireBinding: false,
      });
    }
  );

  it('asks for the binding check again once the server is no longer the one in Settings', async () => {
    const server = fakeServer();
    vi.stubGlobal('fetch', server.request);
    const ann = { getUserId: () => ANN } as MatrixClient;
    getDefaultStore().set(getComputerServicePreferenceAtom(ANN), API_URL);
    await clientSessions(ann, API_URL).send('/api/plugins');

    // Settings reset, so only the room's agents still publish it; the session then runs out.
    getDefaultStore().set(getComputerServicePreferenceAtom(ANN), null);
    vi.setSystemTime(NOW + 3_600_000);
    await clientSessions(ann, API_URL).send('/api/plugins');

    expect(server.signIns()).toBe(2);
    expect(requestAudienceOpenIdToken).toHaveBeenLastCalledWith(ann, API_URL, {
      requireBinding: true,
    });
  });

  it('ends at sign-out each session the account holds, and only those', async () => {
    const server = fakeServer();
    vi.stubGlobal('fetch', server.request);
    const ann = { getUserId: () => ANN } as MatrixClient;
    const bob = { getUserId: () => BOB } as MatrixClient;
    await clientSessions(ann, API_URL).send('/api/plugins');
    await clientSessions(ann, 'https://other.example.org').send('/api/plugins');
    await clientSessions(bob, API_URL).send('/api/plugins');
    // A server the account has not signed in to yet has nothing to end.
    clientSessions(ann, 'https://unused.example.org');
    server.sent.length = 0;

    await revokeClientSessions(ann);

    expect(server.routes()).toEqual([
      `DELETE ${API_URL}/api/client-sessions Bearer session-1`,
      'DELETE https://other.example.org/api/client-sessions Bearer session-2',
    ]);
    server.sent.forEach(({ init }) => {
      expect(init.keepalive).toBe(true);
      expect(init.credentials).toBe('omit');
    });
    // The page is about to reload: nothing signs in again.
    server.sent.length = 0;
    await expect(clientSessions(ann, API_URL).send('/api/plugins')).rejects.toMatchObject({
      status: 0,
    });
    expect(server.sent).toEqual([]);
  });
});

describe('ClientSessions.revoke', () => {
  it('ends the session once the requests asked to go first were answered, waiting 3 seconds at most', async () => {
    const server = fakeServer();
    const store = sessions(server);
    await store.send('/api/plugins');
    const leave = pending();
    const answered = vi.fn(() => leave.promise);
    store.beforeRevoke(answered);
    const takenBack = vi.fn(async () => undefined);
    store.beforeRevoke(takenBack)();
    server.sent.length = 0;

    const revoked = store.revoke();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.routes()).toEqual([]);
    leave.resolve();
    await revoked;
    expect(server.routes()).toEqual([`DELETE ${API_URL}/api/client-sessions Bearer session-1`]);
    expect(answered).toHaveBeenCalledTimes(1);
    expect(takenBack).not.toHaveBeenCalled();

    // A request that never answers holds sign-out back no longer than 3 seconds.
    const hanging = sessions(server);
    await hanging.send('/api/plugins');
    hanging.beforeRevoke(() => new Promise(() => undefined));
    server.sent.length = 0;
    let done = false;
    void hanging.revoke().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(server.routes()).toEqual([`DELETE ${API_URL}/api/client-sessions Bearer session-2`]);
  });

  it('ends a session whose sign-in was on its way, also one that arrives after the wait', async () => {
    const server = fakeServer();
    const token = pending();
    const slowToken = async () => {
      await token.promise;
      return TOKEN;
    };
    const store = new ClientSessions({
      apiUrl: API_URL,
      getOpenIdToken: slowToken,
      request: server.request,
    });
    const sent = store.send('/api/plugins');

    const revoked = store.revoke();
    token.resolve();
    await Promise.all([sent, revoked]);
    expect(server.routes()).toContain(`DELETE ${API_URL}/api/client-sessions Bearer session-1`);

    // A sign-in that outlasts sign-out's 3 seconds is ended as it arrives, and its request fails.
    const late = pending();
    const lateStore = new ClientSessions({
      apiUrl: API_URL,
      getOpenIdToken: async () => {
        await late.promise;
        return TOKEN;
      },
      request: server.request,
    });
    const lateSend = lateStore.send('/api/plugins').catch((error: unknown) => error);
    const lateRevoke = lateStore.revoke();
    await vi.advanceTimersByTimeAsync(3_000);
    await lateRevoke;
    server.sent.length = 0;
    late.resolve();
    await expect(lateSend).resolves.toMatchObject({ status: 0 });
    expect(server.routes()).toEqual([`DELETE ${API_URL}/api/client-sessions Bearer session-2`]);
  });

  it('ends the session a renewal replaced, which may still be live', async () => {
    const server = fakeServer();
    const store = sessions(server);
    await store.send('/api/plugins');
    vi.setSystemTime(NOW + 3_541_000);
    await store.send('/api/plugins');
    expect(server.signIns()).toBe(2);
    server.sent.length = 0;

    await store.revoke();

    expect(server.routes()).toEqual([
      `DELETE ${API_URL}/api/client-sessions Bearer session-1`,
      `DELETE ${API_URL}/api/client-sessions Bearer session-2`,
    ]);
    // Nothing more goes out with them, not even as the page goes away.
    await store.sendNow('/api/call-transcripts/v1/calls/call-1/leave', { method: 'POST' });
    expect(server.routes()).toHaveLength(2);
  });
});

describe('ClientSessions.send', () => {
  it('signs in again after a 401 and sends once more, and answers with a second 401', async () => {
    const server = fakeServer();
    server.route.mockImplementation(() => json({ detail: 'expired' }, 401));
    const store = sessions(server);

    const response = await store.send('/api/plugins/notes/rooms/!room/hello');

    expect(response.status).toBe(401);
    expect(server.routes()).toEqual([
      `GET ${API_URL}/api/plugins/notes/rooms/!room/hello Bearer session-1`,
      `GET ${API_URL}/api/plugins/notes/rooms/!room/hello Bearer session-2`,
    ]);

    // The refused one is ended already: sign-out ends only the other.
    server.sent.length = 0;
    await store.revoke();
    expect(server.routes()).toEqual([`DELETE ${API_URL}/api/client-sessions Bearer session-2`]);
  });

  it('shares one sign-in among requests at the same time', async () => {
    const server = fakeServer();
    const store = sessions(server);

    await Promise.all([store.send('/api/plugins/notes/a'), store.send('/api/plugins/notes/b')]);

    expect(server.signIns()).toBe(1);
    expect(server.routes()).toEqual([
      `GET ${API_URL}/api/plugins/notes/a Bearer session-1`,
      `GET ${API_URL}/api/plugins/notes/b Bearer session-1`,
    ]);
  });

  it('asks for JSON with no cookies, unless the caller asks for something else', async () => {
    const server = fakeServer();
    const store = sessions(server);

    await store.send('/api/plugins/notes/a');
    await store.send('/api/plugins/notes/b', {
      method: 'POST',
      headers: { Accept: 'text/plain', 'Content-Type': 'text/plain' },
      body: 'note',
    });

    const [, first, second] = server.sent;
    expect(new Headers(first?.init.headers).get('Accept')).toBe('application/json');
    expect(new Headers(second?.init.headers).get('Accept')).toBe('text/plain');
    expect(new Headers(second?.init.headers).get('Content-Type')).toBe('text/plain');
    expect(second?.init).toMatchObject({ body: 'note', credentials: 'omit', cache: 'no-store' });
  });

  it('sends nothing to a path that leads to another origin', async () => {
    const server = fakeServer();
    const store = sessions(server);

    await expect(store.send('//evil.example.org/steal')).rejects.toThrow(TypeError);
    await expect(store.send('https://evil.example.org/steal')).rejects.toThrow(TypeError);
    await expect(store.openSocket('wss://evil.example.org/steal')).rejects.toThrow(TypeError);

    expect(server.sent).toEqual([]);
    expect(FakeSocket.made).toEqual([]);
  });

  it('rejects with status 0 when the sign-in answers without a session', async () => {
    const server = fakeServer();
    server.request.mockImplementationOnce(async () => json({ user_id: ANN }));

    await expect(sessions(server).send('/api/plugins')).rejects.toMatchObject({ status: 0 });
    expect(server.routes()).toEqual([]);
  });

  it('rejects with the refused sign-in, its status and body', async () => {
    const server = fakeServer();
    server.request.mockImplementationOnce(async () =>
      json({ detail: 'Client sessions need a homeserver that binds OpenID tokens.' }, 403)
    );

    const error = await sessions(server)
      .send('/api/plugins')
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(MindroomServerError);
    expect(error).toMatchObject({
      status: 403,
      body: { detail: 'Client sessions need a homeserver that binds OpenID tokens.' },
    });
  });
});

describe('ClientSessions.token', () => {
  it('signs in again for a refused token, which sign-out then leaves alone', async () => {
    const server = fakeServer();
    const store = sessions(server);

    await expect(store.token()).resolves.toBe('session-1');
    await expect(store.token({ refused: 'session-1' })).resolves.toBe('session-2');

    server.sent.length = 0;
    await store.revoke();
    expect(server.routes()).toEqual([`DELETE ${API_URL}/api/client-sessions Bearer session-2`]);
  });

  it('refuses a signal that already aborted without signing in, and gives a held session', async () => {
    const server = fakeServer();
    const getOpenIdToken = vi.fn(async () => TOKEN);
    const store = new ClientSessions({ apiUrl: API_URL, getOpenIdToken, request: server.request });

    await expect(store.token({ signal: AbortSignal.abort() })).rejects.toMatchObject({
      status: 0,
    });
    expect(getOpenIdToken).not.toHaveBeenCalled();
    expect(server.sent).toEqual([]);

    await expect(store.token()).resolves.toBe('session-1');
    await expect(store.token({ signal: AbortSignal.abort() })).resolves.toBe('session-1');
    expect(server.signIns()).toBe(1);
  });
});

describe('ClientSessions.openSocket', () => {
  it('opens a websocket to the path that offers the session as both subprotocols', async () => {
    const server = fakeServer();

    const socket = await sessions(server).openSocket('/api/plugins/notes/rooms/!room/echo?x=1');
    await sessions(server, 'http://127.0.0.1:8765').openSocket('/api/plugins/notes/live');

    expect(socket).toBe(FakeSocket.made[0]);
    expect(FakeSocket.made.map(({ url, protocols }) => ({ url, protocols }))).toEqual([
      {
        url: 'wss://mindroom.example.org/api/plugins/notes/rooms/!room/echo?x=1',
        protocols: ['mindroom-session', 'mindroom-session.session-1'],
      },
      {
        url: 'ws://127.0.0.1:8765/api/plugins/notes/live',
        protocols: ['mindroom-session', 'mindroom-session.session-2'],
      },
    ]);
  });

  it('signs in again for the next socket once the server ended the session (4401)', async () => {
    const server = fakeServer();
    const store = sessions(server);
    const first = (await store.openSocket('/api/plugins/notes/live')) as unknown as FakeSocket;
    first.open();
    first.closeWith(1012);
    await store.openSocket('/api/plugins/notes/live');
    expect(server.signIns()).toBe(1);

    FakeSocket.made[1]?.open();
    FakeSocket.made[1]?.closeWith(4401);
    await store.openSocket('/api/plugins/notes/live');

    expect(server.signIns()).toBe(2);
    expect(FakeSocket.made[2]?.protocols).toEqual([
      'mindroom-session',
      'mindroom-session.session-2',
    ]);
    expect(server.routes()).toEqual([]);

    // Sign-out ends only the session the server still accepts.
    await store.revoke();
    expect(server.routes()).toEqual([`DELETE ${API_URL}/api/client-sessions Bearer session-2`]);
  });

  it('asks whether the session lives after a socket that closed before it opened, and keeps a live one', async () => {
    const server = fakeServer();
    server.route.mockImplementation(() => json({ plugin_api_version: '1.8', plugins: [] }));
    const store = sessions(server);
    const refused = (await store.openSocket('/api/plugins/notes/live')) as unknown as FakeSocket;
    // A refused origin or membership looks the same as an ended session.
    refused.closeWith(1006);

    await store.openSocket('/api/plugins/notes/live');

    expect(server.routes()).toEqual([`GET ${API_URL}/api/plugins Bearer session-1`]);
    expect(server.signIns()).toBe(1);
    expect(FakeSocket.made[1]?.protocols).toEqual([
      'mindroom-session',
      'mindroom-session.session-1',
    ]);
  });

  it('still asks after a refused socket when one of a replaced session closes later', async () => {
    const server = fakeServer();
    const store = sessions(server);
    const old = (await store.openSocket('/api/plugins/notes/live')) as unknown as FakeSocket;
    // A 401 ends session-1; a socket with session-2 is then refused before session-1's closes.
    server.route.mockImplementationOnce(() => json({}, 401));
    await store.send('/api/plugins');
    const refused = (await store.openSocket('/api/plugins/notes/live')) as unknown as FakeSocket;
    refused.closeWith(1006);
    old.closeWith(1006);
    server.sent.length = 0;

    await store.openSocket('/api/plugins/notes/live');

    expect(server.routes()).toEqual([`GET ${API_URL}/api/plugins Bearer session-2`]);
  });

  it('signs in again when the check after a socket that never opened says the session ended', async () => {
    const server = fakeServer();
    server.route.mockImplementationOnce(() => json({ detail: 'expired' }, 401));
    const store = sessions(server);
    ((await store.openSocket('/api/plugins/notes/live')) as unknown as FakeSocket).closeWith(1006);

    await store.openSocket('/api/plugins/notes/live');

    expect(server.signIns()).toBe(2);
    expect(FakeSocket.made[1]?.protocols).toEqual([
      'mindroom-session',
      'mindroom-session.session-2',
    ]);
  });
});
