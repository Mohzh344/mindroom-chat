// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const preview = '/_matrix/client/v1/media/preview_url?url=https://fixture-marker.test/';
const deniedBody = { errcode: 'M_FORBIDDEN', error: 'fixture-marker' };
const deniedText = JSON.stringify(deniedBody);
const matrixError = (body = deniedText) =>
  new Response(body, { status: 403, headers: { 'content-type': 'application/json' } });

const originalFetch = window.fetch;
const baseFetch = vi.fn<typeof fetch>();
const storage = window.localStorage;
let trace: typeof import('./deepTrace');
let dispose: () => void;
const httpErrors = (events = trace.readDeepTraceMemorySnapshot().events) =>
  events.filter(({ name }) => name.endsWith('.http_error'));

beforeEach(async () => {
  vi.resetModules();
  baseFetch.mockReset();
  window.fetch = baseFetch;
  storage.clear();
  trace = await import('./deepTrace');
  dispose = trace.initializeDeepTraceRecorder(storage);
  await trace.clearDeepTrace();
  expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);
});

afterEach(async () => {
  try {
    await trace.setDeepTraceEnabled(false, storage);
    dispose();
    await trace.clearDeepTrace();
  } finally {
    vi.restoreAllMocks();
    window.fetch = originalFetch;
  }
});

it('records one privacy-safe Matrix error per consumed response without cloning', async () => {
  const clone = vi.spyOn(Response.prototype, 'clone');
  // Fewer than 4,096 characters, but over 4 KiB in UTF-8.
  const oversized = JSON.stringify({ ...deniedBody, error: 'é'.repeat(2_100) });
  baseFetch
    .mockResolvedValueOnce(new Response('{}', { headers: { 'content-length': '2' } }))
    .mockResolvedValueOnce(matrixError(JSON.stringify({ errcode: 'M_FIXTURE_MARKER' })))
    .mockResolvedValueOnce(matrixError(oversized));
  await window.fetch('/config.json');
  await (await window.fetch(preview)).text();
  expect(await (await window.fetch(preview)).text()).toBe(oversized);

  const delegating = matrixError();
  delegating.json = async function (this: Response): Promise<unknown> {
    return JSON.parse(await this.text()) as unknown;
  };
  const reads = [
    [matrixError(), 'text', deniedText],
    [matrixError(), 'json', deniedBody],
    [delegating, 'json', deniedBody],
  ] as const;
  const init = { cache: 'no-cache' } as const;
  for (const [index, [response, reader, body]] of reads.entries()) {
    baseFetch.mockResolvedValueOnce(response);
    const returned = await window.fetch(preview, init);
    expect(returned).toBe(response);
    expect(returned.bodyUsed).toBe(false);
    expect(httpErrors()).toHaveLength(index);
    expect(await returned[reader]()).toEqual(body);
  }
  expect(clone).not.toHaveBeenCalled();

  const { events } = trace.readDeepTraceMemorySnapshot();
  expect(events.map(({ name }) => name)).toEqual(
    expect.arrayContaining(['network.app.get.start', 'network.app.get.complete'])
  );
  const completions = events.filter(({ name }) => name === 'network.matrix.media.get.complete');
  expect(completions).toHaveLength(5);
  expect(httpErrors(events)).toMatchObject(
    completions.slice(2).map(({ data }) => {
      expect(data).toMatchObject({ endpoint_kind: 'media_preview', status: 403 });
      expect(typeof data?.operation_id).toBe('number');
      return {
        name: 'network.matrix.media.get.http_error',
        data: {
          operation_id: data?.operation_id,
          endpoint_kind: 'media_preview',
          matrix_errcode: 'M_FORBIDDEN',
        },
      };
    })
  );
  expect(JSON.stringify(events)).not.toMatch(/fixture-marker|M_FIXTURE_MARKER/);
  expect(baseFetch).toHaveBeenCalledTimes(6);
  expect(baseFetch).toHaveBeenLastCalledWith(preview, init);
});

it('preserves reader results for malformed JSON', async () => {
  const malformed = '{"errcode":"M_FORBIDDEN",';
  baseFetch.mockImplementation(() => Promise.resolve(matrixError(malformed)));
  expect(await (await window.fetch(preview)).text()).toBe(malformed);
  await expect((await window.fetch(preview)).json()).rejects.toMatchObject({ name: 'SyntaxError' });
  expect(httpErrors()).toEqual([]);
});

it.each(['text', 'json'] as const)('preserves the exact rejected %s() promise', async (method) => {
  const reason = new TypeError('fixture reader failure');
  const response = matrixError();
  const read = vi.fn(() => Promise.reject(reason));
  response[method] = read;
  baseFetch.mockResolvedValueOnce(response);

  const returned = await window.fetch(preview);
  expect(returned).toBe(response);
  expect(read).not.toHaveBeenCalled();
  const result = returned[method]();
  await expect(result).rejects.toBe(reason);
  expect(read).toHaveBeenCalledOnce();
  expect(result).toBe(read.mock.results[0]?.value);
  expect(httpErrors()).toEqual([]);
});

it('does not report body reads from a previous trace session', async () => {
  baseFetch.mockResolvedValueOnce(matrixError());
  const stale = await window.fetch(preview);
  await trace.setDeepTraceEnabled(false, storage);
  expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);

  expect(await stale.json()).toEqual(deniedBody);
  expect(httpErrors()).toEqual([]);
});

it('leaves frozen responses readable without a clone fallback', async () => {
  const clone = vi.spyOn(Response.prototype, 'clone');
  const response = Object.freeze(matrixError());
  baseFetch.mockResolvedValueOnce(response);

  const returned = await window.fetch(preview);
  expect(returned).toBe(response);
  expect(await returned.json()).toEqual(deniedBody);
  expect(clone).not.toHaveBeenCalled();
});
