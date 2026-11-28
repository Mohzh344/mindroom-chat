// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';

it('captures global fetches with bounded, privacy-safe Matrix error details', async () => {
  vi.resetModules();
  const originalFetch = window.fetch;
  const deniedBody = { errcode: 'M_FORBIDDEN', error: 'fixture-marker' };
  const headers = { 'content-type': 'application/json' };
  const denied = new Response(JSON.stringify(deniedBody), { status: 403, headers });
  const other = new Response(JSON.stringify({ errcode: 'M_FIXTURE_MARKER' }), {
    status: 403,
    headers,
  });
  const oversized = new Response(JSON.stringify({ ...deniedBody, error: 'x'.repeat(5_000) }), {
    status: 403,
    headers,
  });
  const baseFetch = vi
    .fn()
    .mockResolvedValueOnce(new Response('{}', { headers: { 'content-length': '2' } }))
    .mockResolvedValueOnce(other)
    .mockResolvedValueOnce(oversized)
    .mockResolvedValueOnce(denied);
  window.fetch = baseFetch;
  const trace = await import('./deepTrace');
  const storage = window.localStorage;
  storage.clear();
  const dispose = trace.initializeDeepTraceRecorder(storage);
  await trace.clearDeepTrace();

  try {
    expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);
    await window.fetch('/config.json');
    const preview = '/_matrix/client/v1/media/preview_url?url=https://fixture-marker.test/';
    await (await window.fetch(preview)).text();
    await (await window.fetch(preview)).text();
    const init = { cache: 'no-cache' } as const;
    const returned = await window.fetch(preview, init);
    expect(returned).toBe(denied);
    expect(await returned.json()).toEqual(deniedBody);

    await vi.waitFor(async () => {
      const { events } = await trace.readDeepTraceSnapshot();
      expect(events.map((event) => event.name)).toEqual(
        expect.arrayContaining(['network.app.get.start', 'network.app.get.complete'])
      );
      const completions = events.filter(
        (event) => event.name === 'network.matrix.media.get.complete'
      );
      expect(completions).toHaveLength(3);
      const data = completions[2]?.data;
      expect(data).toMatchObject({ endpoint_kind: 'media_preview', status: 403 });
      expect(events.filter((event) => event.name.endsWith('.http_error'))).toMatchObject([
        {
          data: {
            operation_id: data?.operation_id,
            endpoint_kind: 'media_preview',
            matrix_errcode: 'M_FORBIDDEN',
          },
        },
      ]);
      expect(JSON.stringify(events)).not.toMatch(/fixture-marker|M_FIXTURE_MARKER/);
    });
    expect(baseFetch).toHaveBeenCalledTimes(4);
    expect(baseFetch).toHaveBeenLastCalledWith(preview, init);
  } finally {
    await trace.setDeepTraceEnabled(false, storage);
    dispose();
    await trace.clearDeepTrace();
    window.fetch = originalFetch;
  }
});
