import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchUpdateHud, resolveUpdateHudPath, UPDATE_HUD_BINARY_NAME } from './updateHud';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

class FakeChild extends EventEmitter {
  pid: number | undefined = 99;
  exitCode = null;
  signalCode = null;
  unref = vi.fn();
  kill = vi.fn(() => true);
}

describe('launchUpdateHud', () => {
  let root: string;
  let resourcesPath: string;
  let tempRoot: string;
  let child: FakeChild;
  const mockedSpawn = vi.mocked(spawn);
  const launch = (displayId?: number) =>
    launchUpdateHud({
      resourcesPath,
      platform: 'darwin',
      parentPid: 42,
      tempRoot,
      homeDir: root,
      displayId,
    });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'mindroom-hud-test-'));
    resourcesPath = path.join(root, 'MindRoom Chat.app', 'Contents', 'Resources');
    tempRoot = path.join(root, 'tmp');
    fs.mkdirSync(resourcesPath, { recursive: true });
    fs.mkdirSync(tempRoot);
    child = new FakeChild();
    mockedSpawn.mockReset().mockReturnValue(child as unknown as ChildProcess);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('runs a detached executable copy with display, icon and cleanup paths; can cancel a vetoed quit', () => {
    const binary = resolveUpdateHudPath(resourcesPath);
    fs.writeFileSync(binary, 'helper-bytes', { mode: 0o644 });
    fs.writeFileSync(path.join(resourcesPath, 'icon.icns'), 'icon-bytes');
    const hud = launch(77);
    expect(hud).toBeDefined();
    const [entry] = fs.readdirSync(tempRoot);
    expect(entry).toMatch(/^mindroom-update-hud-/);
    const dir = path.join(tempRoot, entry ?? '');
    const copy = path.join(dir, UPDATE_HUD_BINARY_NAME);
    const icon = path.join(dir, 'icon.icns');
    expect(mockedSpawn).toHaveBeenCalledExactlyOnceWith(
      copy,
      [
        '--parent-pid',
        '42',
        '--bundle-id',
        'chat.mindroom.app',
        '--display-id',
        '77',
        '--icon',
        icon,
        '--shipit-state',
        path.join(root, 'Library/Caches/chat.mindroom.app.ShipIt/ShipItState.plist'),
        '--cleanup-dir',
        dir,
        '--timeout',
        '90',
      ],
      { cwd: dir, detached: true, stdio: 'ignore' }
    );
    expect(child.unref).toHaveBeenCalledOnce();
    expect(fs.readFileSync(copy, 'utf8')).toBe('helper-bytes');
    expect(fs.statSync(copy).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(icon, 'utf8')).toBe('icon-bytes');
    hud?.cancel();
    hud?.cancel();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(binary)).toBe(true);
  });

  it('skips Linux and missing helpers without spawning or creating scratch dirs', () => {
    expect(launch()).toBeUndefined();
    fs.writeFileSync(resolveUpdateHudPath(resourcesPath), 'helper-bytes');
    expect(launchUpdateHud({ resourcesPath, platform: 'linux', tempRoot })).toBeUndefined();
    expect(mockedSpawn).not.toHaveBeenCalled();
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  });

  it('sweeps only stale HUD directories and cleans up even when spawn fails asynchronously', () => {
    fs.writeFileSync(resolveUpdateHudPath(resourcesPath), 'helper-bytes');
    const old = new Date(Date.now() - 11 * 60 * 1000);
    const stale = path.join(tempRoot, 'mindroom-update-hud-stale');
    const fresh = path.join(tempRoot, 'mindroom-update-hud-fresh');
    const unrelated = path.join(tempRoot, 'unrelated');
    const symlink = path.join(tempRoot, 'mindroom-update-hud-link');
    for (const dir of [stale, fresh, unrelated]) fs.mkdirSync(dir);
    fs.utimesSync(stale, old, old);
    fs.utimesSync(unrelated, old, old);
    fs.symlinkSync(unrelated, symlink);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = new Error('spawn EACCES');
    child.pid = undefined;
    expect(launch()).toBeUndefined();
    child.emit('error', error);
    expect(warn).toHaveBeenCalledWith(expect.any(String), error);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.readdirSync(tempRoot).sort()).toEqual([
      'mindroom-update-hud-fresh',
      'mindroom-update-hud-link',
      'unrelated',
    ]);
  });
});
