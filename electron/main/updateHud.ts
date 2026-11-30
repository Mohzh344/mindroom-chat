import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

export const UPDATE_HUD_BINARY_NAME = 'mindroom-update-hud';
const TEMP_PREFIX = `${UPDATE_HUD_BINARY_NAME}-`;
const STALE_AFTER_MS = 10 * 60 * 1000;
const APP_ID = 'chat.mindroom.app';

export const resolveUpdateHudPath = (resourcesPath: string): string =>
  path.join(resourcesPath, UPDATE_HUD_BINARY_NAME);

export type UpdateHudHandle = { cancel(): void };

function cleanUp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // The next launch can sweep the directory if the HUD didn't clean it up.
  }
}

function sweepStaleHuds(root: string): void {
  try {
    const cutoff = Date.now() - STALE_AFTER_MS;
    for (const name of fs.readdirSync(root)) {
      if (!name.startsWith(TEMP_PREFIX)) continue;
      const dir = path.join(root, name);
      try {
        const stat = fs.lstatSync(dir);
        if (stat.isDirectory() && stat.mtimeMs < cutoff) cleanUp(dir);
      } catch {
        // Another HUD may already have removed it.
      }
    }
  } catch {
    // Sweeping must not prevent launching the HUD.
  }
}

export function launchUpdateHud(options: {
  resourcesPath: string;
  displayId?: number;
  platform?: NodeJS.Platform;
  parentPid?: number;
  tempRoot?: string;
  homeDir?: string;
}): UpdateHudHandle | undefined {
  if ((options.platform ?? process.platform) !== 'darwin') return undefined;
  let tempDir: string | undefined;
  const warn = (error: unknown): void => console.warn('[update HUD] Could not launch:', error);
  try {
    const binary = resolveUpdateHudPath(options.resourcesPath);
    if (!fs.existsSync(binary)) return undefined;
    const root = options.tempRoot ?? tmpdir();
    sweepStaleHuds(root);
    const dir = fs.mkdtempSync(path.join(root, TEMP_PREFIX));
    tempDir = dir;
    // ShipIt replaces the .app. Run the HUD from a copy that survives the swap.
    const executable = path.join(dir, UPDATE_HUD_BINARY_NAME);
    fs.copyFileSync(binary, executable);
    fs.chmodSync(executable, 0o755);
    const args = ['--parent-pid', String(options.parentPid ?? process.pid), '--bundle-id', APP_ID];
    if (options.displayId !== undefined) args.push('--display-id', String(options.displayId));
    const icon = path.join(options.resourcesPath, 'icon.icns');
    if (fs.existsSync(icon)) {
      const copy = path.join(dir, 'icon.icns');
      fs.copyFileSync(icon, copy);
      args.push('--icon', copy);
    }
    const shipitState = path.join(
      options.homeDir ?? homedir(),
      'Library',
      'Caches',
      `${APP_ID}.ShipIt`,
      'ShipItState.plist'
    );
    args.push('--shipit-state', shipitState, '--cleanup-dir', dir, '--timeout', '90');
    const child = spawn(executable, args, { cwd: dir, detached: true, stdio: 'ignore' });
    child.once('error', (error) => {
      warn(error);
      cleanUp(dir);
    });
    if (child.pid === undefined) {
      cleanUp(dir);
      return undefined;
    }
    child.unref();

    let cancelled = false;
    return {
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        } catch {
          // The process may exit concurrently.
        }
        cleanUp(dir);
      },
    };
  } catch (error) {
    warn(error);
    if (tempDir !== undefined) cleanUp(tempDir);
    return undefined;
  }
}
