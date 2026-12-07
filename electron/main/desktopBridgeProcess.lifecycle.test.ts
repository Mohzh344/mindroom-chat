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
    pid: 123,
    kill: vi.fn<(signal: NodeJS.Signals) => boolean>(() => true),
  });

afterEach(() => vi.useRealTimers());

it.each(['unsupported_protocol_version', 'startup_timeout'])(
  'keeps retrying callers on the %s startup until the child exits',
  async (code) => {
    vi.useFakeTimers();
    const rejected = fakeChild();
    const replacement = fakeChild();
    vi.mocked(spawn)
      .mockReset()
      .mockReturnValueOnce(rejected as unknown as ChildProcess)
      .mockReturnValueOnce(replacement as unknown as ChildProcess);
    const onExit = vi.fn();
    const bridge = new DesktopBridgeProcess({ binaryPath: '/fake-helper', onExit });

    const first = bridge.start();
    const failed = first.then(
      () => null,
      (error: unknown) => error
    );
    if (code === 'startup_timeout') await vi.advanceTimersByTimeAsync(15_000);
    else rejected.stdout.write('{"type":"hello","protocol_version":3}\n');

    // The helper has received EOF, but hasn't exited yet.
    await vi.advanceTimersByTimeAsync(1_000);
    const retry = bridge.start();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(retry).toBe(first);
    expect(rejected.stdin.writableEnded).toBe(true);
    rejected.stdout.write('{"type":"hello","protocol_version":1}\n');
    expect(bridge.isRunning()).toBe(false);

    const teardown = bridge.stop();
    expect(bridge.stop()).toBe(teardown);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(rejected.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(bridge.start()).toBe(first);
    expect(onExit).not.toHaveBeenCalled();

    rejected.emit('exit', null, 'SIGKILL');
    expect(await failed).toMatchObject({ code });
    await teardown;
    expect(onExit).toHaveBeenCalledExactlyOnceWith({
      code: null,
      signal: 'SIGKILL',
      unexpected: false,
      wasReady: false,
    });

    const started = bridge.start();
    replacement.stdout.write('{"type":"hello","protocol_version":2}\n');
    await started;
    expect(bridge.isRunning()).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);

    const stopped = bridge.stop();
    replacement.emit('exit', 0, null);
    await stopped;
  }
);
