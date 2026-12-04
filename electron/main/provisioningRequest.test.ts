import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseProvisioningRequest, performProvisioningRequest } from './provisioningRequest';

const PREFIX = '/v1/local-mindroom';
const OWNED_AGENTS = '/v1/desktop/owned-agents';
let server: Server;
let origin: string;
const received = vi.fn<(path: string, headers: Record<string, unknown>, body: string) => void>();

beforeEach(async () => {
  received.mockClear();
  server = createServer((req, res) => {
    const path = req.url ?? '';
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      received(path, req.headers, body);
      // Deliberately no CORS headers, as on an unconfigured custom homeserver.
      if (path.endsWith('/missing')) res.writeHead(404).end('not found');
      else if (path.endsWith('/redirect'))
        res.writeHead(302, { Location: `${PREFIX}/connections` }).end();
      else if (path.endsWith('/large')) res.end('x'.repeat(1024 * 1024 + 1));
      else if (path === OWNED_AGENTS) res.writeHead(200).end('{"owned_agents":[]}');
      else res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"connections":[]}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('HTTP fixture failed to bind');
  origin = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const request = (path: string, options = {}) => ({
  method: 'GET',
  url: `${origin}${path}`,
  openIdToken: 'test-openid',
  ...options,
});
const send = (path: string, options?: object) => {
  const parsed = parseProvisioningRequest([request(path, options)]);
  if (!parsed) throw new Error('Invalid fixture request');
  return performProvisioningRequest(parsed, fetch);
};

describe('desktop provisioning HTTP transport', () => {
  it('gets JSON without browser CORS and sends only provisioning credentials', async () => {
    await expect(send(`${PREFIX}/connections`)).resolves.toEqual({
      ok: true,
      value: { status: 200, text: '{"connections":[]}' },
    });
    expect(received).toHaveBeenCalledWith(
      `${PREFIX}/connections`,
      expect.objectContaining({
        accept: 'application/json',
        'x-matrix-openid-token': 'test-openid',
      }),
      ''
    );
    const headers = received.mock.calls[0]?.[1];
    expect(headers).not.toHaveProperty('cookie');
    expect(headers).not.toHaveProperty('authorization');
    await send(`${PREFIX}/check-agents`, { method: 'POST', body: '{"usernames":[]}' });
    expect(received).toHaveBeenLastCalledWith(
      `${PREFIX}/check-agents`,
      expect.objectContaining({ 'content-type': 'application/json' }),
      '{"usernames":[]}'
    );
  });

  it('preserves HTTP statuses, rejects redirects without following them, and bounds the response', async () => {
    await expect(send(`${PREFIX}/connections/missing`)).resolves.toEqual({
      ok: true,
      value: { status: 404, text: 'not found' },
    });
    await expect(send(`${PREFIX}/connections/redirect`)).resolves.toMatchObject({ ok: false });
    expect(received.mock.calls.map(([path]) => path)).toEqual([
      `${PREFIX}/connections/missing`,
      `${PREFIX}/connections/redirect`,
    ]);
    await expect(send(`${PREFIX}/connections/large`)).resolves.toEqual({
      ok: false,
      code: 'RESPONSE_TOO_LARGE',
    });
  });

  it('fetches hosted owned agents with an OpenID token and no body', async () => {
    await expect(send(OWNED_AGENTS)).resolves.toEqual({
      ok: true,
      value: { status: 200, text: '{"owned_agents":[]}' },
    });
    expect(received).toHaveBeenCalledWith(
      OWNED_AGENTS,
      expect.objectContaining({ 'x-matrix-openid-token': 'test-openid' }),
      ''
    );
  });

  it.each([{ method: 'POST' }, { method: 'DELETE' }, { body: '{}' }])(
    'rejects hosted owned-agent requests that are not bodyless GETs: %j',
    (options) => {
      expect(parseProvisioningRequest([request(OWNED_AGENTS, options)])).toBeUndefined();
      expect(received).not.toHaveBeenCalled();
    }
  );

  it.each([
    '/_matrix/client/versions',
    `${PREFIX}/../local-mindroom/connections`,
    `${PREFIX}/connections/..`,
    `${PREFIX}/connections/%2e%2e`,
    `${PREFIX}/connections/id%2Fother`,
    `${PREFIX}/connections/id%5cother`,
    `${PREFIX}/connections/id%252fother`,
    `${PREFIX}/connections?`,
    `${PREFIX}/connections#fragment`,
    '/v1/desktop/../desktop/owned-agents',
    '/v1/desktop/%6fwned-agents',
    `${OWNED_AGENTS}/extra`,
    `${OWNED_AGENTS}?foo=bar`,
  ])('rejects disallowed paths without HTTP: %s', (path) => {
    expect(parseProvisioningRequest([request(path)])).toBeUndefined();
    expect(received).not.toHaveBeenCalled();
  });

  it.each([
    { method: 'PATCH' },
    { openIdToken: '' },
    { openIdToken: 'bad\rtoken' },
    { openIdToken: 'a'.repeat(4097) },
    { body: '{}' },
    { method: 'POST', body: 1 },
    { method: 'POST', body: 'é'.repeat(32769) },
    { url: `https://user:pass@example.org${PREFIX}/connections` },
    { url: `file://${PREFIX}/connections` },
    { url: `http://example.org${PREFIX}/connections` },
  ])('validates the bridge request before network access', (options) => {
    expect(parseProvisioningRequest([request(`${PREFIX}/connections`, options)])).toBeUndefined();
    expect(received).not.toHaveBeenCalled();
  });
});
