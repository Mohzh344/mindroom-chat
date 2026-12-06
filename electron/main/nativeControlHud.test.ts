import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveControlHudIconPath,
  resolveControlHudPath,
  startNativeControlHud,
} from './nativeControlHud';

vi.mock('node:child_process', { spy: true });

it('resolves the native executable and icon without enabling the helper in unpackaged tests', () => {
  const paths = {
    isPackaged: false,
    resourcesPath: '/resources',
    unpackagedDir: '/build/electron',
  };
  expect(resolveControlHudPath(paths)).toBe(path.join('/build/electron', 'mindroom-control-hud'));
  expect(resolveControlHudPath({ ...paths, isTest: true })).toBeUndefined();
  expect(resolveControlHudPath({ ...paths, isTest: true, testOverride: './fixture' })).toBe(
    path.resolve('fixture')
  );
  expect(resolveControlHudPath({ ...paths, isPackaged: true, testOverride: './fixture' })).toBe(
    path.join('/resources', 'mindroom-control-hud')
  );
  expect(resolveControlHudIconPath(paths)).toBe(path.join('/build/electron', 'icon.png'));
  expect(resolveControlHudIconPath({ ...paths, isPackaged: true })).toBe(
    path.join('/resources', 'icon.icns')
  );
});

const state = {
  label: 'Controlling Notes',
  stopHint: '⌘⇧Esc',
  collapsed: false,
  ariaLabel: 'MindRoom is controlling Notes',
  tooltip: '',
};

// Use real process pipes to exercise framing, asynchronous errors and child teardown.
describe.skipIf(process.platform === 'win32')('native HUD transport', () => {
  let dir: string;
  let binary: string;
  let log: string;
  let hud: ReturnType<typeof startNativeControlHud> | undefined;
  let pid: number | undefined;
  const onEvent = vi.fn();
  const onFailure = vi.fn();
  const exited = () => {
    if (!pid) return true;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  };
  const start = async (code: string) => {
    writeFileSync(
      binary,
      `#!${process.execPath}
const fs = require('node:fs');
const log = (obj) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(obj) + '\\n');
${code}
log({ pid: process.pid, args: process.argv.slice(2) });
`,
      { mode: 0o755 }
    );
    hud = startNativeControlHud(binary, '/test/icon.png', { onEvent, onFailure });
    await vi.waitFor(() => {
      const first: { pid: number } = JSON.parse(readFileSync(log, 'utf8').split('\n')[0] ?? '');
      pid = first.pid;
    });
    return hud;
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'mindroom-control-hud-test-'));
    binary = path.join(dir, 'hud');
    log = path.join(dir, 'log');
    onEvent.mockClear();
    onFailure.mockClear();
  });
  afterEach(async () => {
    hud?.dispose();
    try {
      await vi.waitFor(() => expect(exited()).toBe(true), { timeout: 2000 });
    } finally {
      if (pid && !exited()) process.kill(pid, 'SIGKILL');
      hud = undefined;
      pid = undefined;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses one child across show/hide, parses split NDJSON and quits gracefully', async () => {
    const helper = await start(`
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const cmd = JSON.parse(line);
  log(cmd);
  if (cmd.type === 'show' && !cmd.collapsed) {
    process.stdout.write('garbage\\n{"type":"unknown"}\\n{"type":');
    setImmediate(() => process.stdout.write('"toggle-collapse"}\\n{"type":"drag-start"}\\n{"type":"drag-end"}\\n{"type":"stop"}\\n'));
  }
  if (cmd.type === 'quit') process.exit(0);
});`);
    expect(helper.pid()).toBe(pid);
    helper.show(state);
    helper.show(state);
    await vi.waitFor(() =>
      expect(onEvent.mock.calls.flat()).toEqual([
        'toggle-collapse',
        'drag-start',
        'drag-end',
        'stop',
      ])
    );
    helper.hide();
    expect(helper.pid()).toBe(pid);
    helper.show({ ...state, collapsed: true });
    helper.dispose();
    expect(helper.pid()).toBeUndefined();
    await vi.waitFor(() => expect(exited()).toBe(true));
    expect(onFailure).not.toHaveBeenCalled();
    const commands: unknown[] = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(commands).toEqual([
      { pid, args: ['--parent-pid', String(process.pid), '--icon', '/test/icon.png'] },
      { type: 'show', ...state },
      { type: 'hide' },
      { type: 'show', ...state, collapsed: true },
      { type: 'quit' },
    ]);
  });

  it('ignores an EPIPE from stdin after the child closes', async () => {
    const helper = await start('process.stdin.resume();');
    const child: ChildProcess | undefined = vi.mocked(spawn).mock.results.at(-1)?.value;
    if (!child?.stdin) throw new Error('expected a child with stdin');
    const { stdin } = child;
    const closed = once(child, 'close');
    helper.dispose();
    await closed;

    const lateError = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
    expect(() => stdin.emit('error', lateError)).not.toThrow();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('reports an executable that cannot spawn', async () => {
    writeFileSync(binary, 'not executable');
    hud = startNativeControlHud(binary, undefined, { onEvent, onFailure });
    hud.show(state);
    await vi.waitFor(() =>
      expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'EACCES' }))
    );
  });

  it('reports and reaps a child whose stdin breaks while it is still alive', async () => {
    const helper = await start(`
fs.closeSync(0);
process.on('SIGTERM', () => { log('SIGTERM'); process.exit(0); });
setInterval(() => {}, 10000);
`);
    helper.show(state);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(exited()).toBe(true));
    expect(readFileSync(log, 'utf8')).toContain('"SIGTERM"');
  });

  it('reports unexpected exit even when no write is pending', async () => {
    const helper = await start(
      `require('node:readline').createInterface({ input: process.stdin }).once('line', () => process.exit(12));`
    );
    helper.show(state);
    await vi.waitFor(() =>
      expect(onFailure).toHaveBeenCalledExactlyOnceWith(new Error('Native HUD exited (12)'))
    );
    expect(helper.pid()).toBeUndefined();
  });
});
