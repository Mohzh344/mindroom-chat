import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { HudViewState } from './desktopControlHudView';

const BINARY = 'mindroom-control-hud';
const QUIT_GRACE_MS = 500;

type HudPaths = { isPackaged: boolean; resourcesPath: string; unpackagedDir: string };

export const resolveControlHudPath = ({
  isPackaged,
  resourcesPath,
  unpackagedDir,
  isTest,
  testOverride,
}: HudPaths & { isTest?: boolean; testOverride?: string }): string | undefined => {
  if (isPackaged) return path.join(resourcesPath, BINARY);
  if (testOverride) return path.resolve(testOverride);
  return isTest ? undefined : path.join(unpackagedDir, BINARY);
};

export const resolveControlHudIconPath = ({
  isPackaged,
  resourcesPath,
  unpackagedDir,
}: HudPaths): string =>
  isPackaged ? path.join(resourcesPath, 'icon.icns') : path.join(unpackagedDir, 'icon.png');

export type NativeHudEvent = 'stop' | 'toggle-collapse' | 'drag-start' | 'drag-end';
export type StartNativeHud = (callbacks: {
  onEvent: (event: NativeHudEvent) => void;
  onFailure: (error: unknown) => void;
}) => {
  show(state: HudViewState): void;
  hide(): void;
  dispose(): void;
  pid(): number | undefined;
};

export const startNativeControlHud = (
  binaryPath: string,
  iconPath: string | undefined,
  { onEvent, onFailure }: Parameters<StartNativeHud>[0]
): ReturnType<StartNativeHud> => {
  if (!existsSync(binaryPath)) throw new Error(`Missing native HUD at ${binaryPath}`);
  const args = ['--parent-pid', String(process.pid)];
  if (iconPath) args.push('--icon', iconPath);
  const child = spawn(binaryPath, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let disposed = false;
  let ended = false;
  let lastLine = '';
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    lines.close();
    if (ended) return;
    child.stdin.end('{"type":"quit"}\n');
    killTimer = setTimeout(() => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), QUIT_GRACE_MS).unref();
    }, QUIT_GRACE_MS).unref();
  };
  const fail = (error: unknown) => {
    if (disposed) return;
    dispose();
    onFailure(error);
  };
  const onLine = (line: string) => {
    let message: { type?: unknown } | null;
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    const type = message?.type;
    if (
      type === 'stop' ||
      type === 'toggle-collapse' ||
      type === 'drag-start' ||
      type === 'drag-end'
    )
      onEvent(type);
  };
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    ended = true;
    clearTimeout(killTimer);
    fail(new Error(`Native HUD exited (${signal ?? code})`));
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  lines.on('error', fail);
  lines.on('line', onLine);
  child.once('exit', onExit);
  child.once('close', () => {
    ended = true;
    clearTimeout(killTimer);
    child.off('exit', onExit);
    child.off('error', fail);
    child.stdin.off('error', fail);
    // An in-flight write can still report EPIPE after the child has closed.
    child.stdin.on('error', () => {});
    lines.off('error', fail);
    lines.off('line', onLine);
  });

  const send = (command: { type: 'hide' } | ({ type: 'show' } & HudViewState)) => {
    const line = `${JSON.stringify(command)}\n`;
    if (disposed || line === lastLine) return;
    lastLine = line;
    child.stdin.write(line);
  };
  return {
    show: (state) => send({ type: 'show', ...state }),
    hide: () => send({ type: 'hide' }),
    dispose,
    pid: () => (!disposed && !ended ? child.pid : undefined),
  };
};
