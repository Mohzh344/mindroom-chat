import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { DesktopBridgeProcess } from './desktopBridgeProcess';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

const fakeChild = () =>
  Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => true,
  });

const startReplacement = async (bridge: DesktopBridgeProcess) => {
  vi.useFakeTimers();
  const stale = fakeChild();
  const replacement = fakeChild();
  vi.mocked(spawn)
    .mockReset()
    .mockReturnValueOnce(stale as unknown as ChildProcess)
    .mockReturnValueOnce(replacement as unknown as ChildProcess);

  const timedOut = expect(bridge.start()).rejects.toMatchObject({ code: 'startup_timeout' });
  await vi.advanceTimersByTimeAsync(15_000);
  await timedOut;

  const started = bridge.start();
  replacement.stdout.write('{"type":"hello"}\n');
  await started;
  return { stale, replacement };
};

afterEach(() => vi.useRealTimers());

it('keeps the replacement RPC pending when the timed-out helper exits late', async () => {
  const onExit = vi.fn();
  const bridge = new DesktopBridgeProcess({ binaryPath: '/fake-helper', onExit });
  const { stale, replacement } = await startReplacement(bridge);

  const result = { source: 'replacement' };
  const response = expect(bridge.request('echo')).resolves.toEqual(result);
  const frame = replacement.stdin.setEncoding('utf8').read() as string;
  const { request_id } = JSON.parse(frame) as { request_id: string };
  stale.emit('exit', null, 'SIGTERM');
  const reply = { type: 'response', request_id, ok: true, result };
  replacement.stdout.write(`${JSON.stringify(reply)}\n`);
  await response;
  expect(onExit).not.toHaveBeenCalled();
});

it('ignores status from a timed-out helper after its replacement is ready', async () => {
  const onStatus = vi.fn();
  const bridge = new DesktopBridgeProcess({ binaryPath: '/fake-helper', onStatus });
  const { stale, replacement } = await startReplacement(bridge);
  const statusFrame = (version: string) => {
    const status = { device: { helper: { state: 'running', version } }, accounts: {} };
    return `${JSON.stringify({ v: 1, type: 'status', sequence: 1, status })}\n`;
  };

  replacement.stdout.write(statusFrame('replacement'));
  const status = bridge.lastStatus();
  expect(status?.device.helper.version).toBe('replacement');
  expect(onStatus).toHaveBeenCalledExactlyOnceWith(status);

  stale.stdout.write(statusFrame('stale'));
  expect(onStatus).toHaveBeenCalledTimes(1);
  expect(bridge.lastStatus()).toBe(status);
});
