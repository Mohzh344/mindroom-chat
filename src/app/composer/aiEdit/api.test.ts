import { afterEach, expect, it, vi } from 'vitest';
import { MindroomServerError, type ClientSessions } from '../../computer/clientSessions';
import { invalidateComposerAiStatus, probeComposerAiStatus, rewrite, STATUS_TTL } from './api';

const available = {
  enabled: true,
  model: 'writer',
  max_text_chars: 8000,
  max_instruction_chars: 500,
};
const signal = () => new AbortController().signal;
const session = (send: ClientSessions['send']) => ({ send }) as ClientSessions;

afterEach(() => vi.restoreAllMocks());

it('shares room-scoped probes and refreshes the status after the TTL', async () => {
  const send = vi.fn(async () => Response.json(available));
  const sessions = session(send);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const room = '!room:example.org';
  await expect(
    Promise.all([
      probeComposerAiStatus(sessions, room, signal()),
      probeComposerAiStatus(sessions, room, signal()),
    ])
  ).resolves.toEqual([available, available]);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    '/api/composer/v1/status?room_id=!room%3Aexample.org',
    { method: 'GET' }
  );
  clock.mockReturnValue(STATUS_TTL - 1);
  await probeComposerAiStatus(sessions, room, signal());
  expect(send).toHaveBeenCalledTimes(1);
  await probeComposerAiStatus(sessions, '!other:example.org', signal());
  expect(send).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(STATUS_TTL);
  await probeComposerAiStatus(sessions, room, signal());
  expect(send).toHaveBeenCalledTimes(3);
});

it.each([
  ['HTTP 403', () => new Response(null, { status: 403 })],
  ['HTTP 404', () => new Response(null, { status: 404 })],
  ['thrown 403', () => Promise.reject(new MindroomServerError('Refused', 403))],
  ['thrown 404', () => Promise.reject(new MindroomServerError('Not found', 404))],
  ['disabled', () => Response.json({ ...available, enabled: false, model: null })],
] as const)('caches %s as unavailable until the status TTL', async (_reason, answer) => {
  const send = vi
    .fn(async () => Response.json(available))
    .mockImplementationOnce(async () => answer());
  const sessions = session(send);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  await expect(probeComposerAiStatus(sessions, '!room', signal())).resolves.toBeNull();
  clock.mockReturnValue(STATUS_TTL - 1);
  await expect(probeComposerAiStatus(sessions, '!room', signal())).resolves.toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(STATUS_TTL);
  await expect(probeComposerAiStatus(sessions, '!room', signal())).resolves.toEqual(available);
  expect(send).toHaveBeenCalledTimes(2);
});

it('lets callers abort independently without cancelling the shared status probe', async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  const send = vi.fn<ClientSessions['send']>().mockReturnValue(pending);
  const sessions = session(send);
  const one = new AbortController();
  const two = new AbortController();
  const first = probeComposerAiStatus(sessions, '!room', one.signal);
  const second = probeComposerAiStatus(sessions, '!room', two.signal);
  one.abort();
  await expect(first).rejects.toThrow('cancelled');
  two.abort();
  await expect(second).rejects.toThrow('cancelled');
  const third = probeComposerAiStatus(sessions, '!room', signal());
  resolve(Response.json(available));
  await expect(third).resolves.toEqual(available);
  await expect(probeComposerAiStatus(sessions, '!room', signal())).resolves.toEqual(available);
  expect(send).toHaveBeenCalledTimes(1);
});

it('does not let an invalidated in-flight probe overwrite a fresh result', async () => {
  let resolve!: (response: Response) => void;
  const send = vi
    .fn<ClientSessions['send']>()
    .mockReturnValueOnce(
      new Promise<Response>((done) => {
        resolve = done;
      })
    )
    .mockResolvedValueOnce(Response.json(available));
  const sessions = session(send);
  const old = probeComposerAiStatus(sessions, '!room', signal());
  invalidateComposerAiStatus(sessions, '!room');
  await expect(probeComposerAiStatus(sessions, '!room', signal())).resolves.toEqual(available);
  resolve(new Response(null, { status: 404 }));
  await expect(old).resolves.toBeNull();
  await expect(probeComposerAiStatus(sessions, '!room', signal())).resolves.toEqual(available);
  expect(send).toHaveBeenCalledTimes(2);
});

it('posts the exact rewrite wire payload and forwards cancellation to ClientSessions', async () => {
  const controller = new AbortController();
  const request = {
    mode: 'prompt',
    target_text: 'rough prose',
    context_before: 'Before ',
    context_after: ' after',
    room_id: '!room',
    instruction: 'Simplify',
  } as const;
  const send = vi
    .fn<ClientSessions['send']>()
    .mockResolvedValueOnce(Response.json({ text: 'clear prose', model: 'writer' }));
  const sessions = session(send);
  await expect(rewrite(sessions, request, controller.signal)).resolves.toEqual({
    text: 'clear prose',
    model: 'writer',
  });
  expect(send).toHaveBeenCalledExactlyOnceWith('/api/composer/v1/rewrite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal: controller.signal,
  });
  send.mockImplementationOnce(
    async (_path, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      })
  );
  const pending = rewrite(sessions, request, controller.signal);
  controller.abort();
  await expect(pending).rejects.toHaveProperty('name', 'AbortError');
});
