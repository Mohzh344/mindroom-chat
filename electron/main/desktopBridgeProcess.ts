import { spawn, type ChildProcessByStdio } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type {
  DesktopAccessAvailability,
  DesktopAccessDeviceStatus,
} from '../../src/app/lib/desktopBridge';
import { asNullableString, asString, isRecord, normalizeHelperStatus } from './desktopBridgeStatus';

export { normalizeHelperStatus };

const HELPER_APP_NAME = 'MindRoom Desktop Helper.app';
const HELPER_EXEC_REL = path.join('Contents', 'MacOS', 'MindRoom Desktop Helper');
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 3_000;
const KILL_GRACE_MS = 1_500;

export type DesktopHelperResolution =
  | { availability: 'available'; binaryPath: string }
  | { availability: Exclude<DesktopAccessAvailability, 'available'> };

export type ResolveDesktopHelperOptions = {
  platform: NodeJS.Platform;
  arch: string;
  isPackaged: boolean;
  resourcesPath: string;
  unpackagedRoot: string;
  envOverride?: string;
  existsSync?: (filePath: string) => boolean;
};

export const resolveDesktopHelperBinary = (
  options: ResolveDesktopHelperOptions
): DesktopHelperResolution => {
  const exists = options.existsSync ?? fs.existsSync;
  if (!options.isPackaged && options.envOverride?.trim()) {
    const resolved = path.resolve(options.envOverride.trim());
    return exists(resolved)
      ? { availability: 'available', binaryPath: resolved }
      : { availability: 'helper_missing' };
  }
  if (options.platform !== 'darwin') return { availability: 'unsupported_platform' };
  if (options.arch !== 'arm64') return { availability: 'unsupported_arch' };

  const candidate = options.isPackaged
    ? path.resolve(options.resourcesPath, '..', 'Helpers', HELPER_APP_NAME, HELPER_EXEC_REL)
    : path.resolve(options.unpackagedRoot, 'build', 'electron', HELPER_APP_NAME, HELPER_EXEC_REL);
  return exists(candidate)
    ? { availability: 'available', binaryPath: candidate }
    : { availability: 'helper_missing' };
};

export class DesktopHelperError extends Error {
  readonly code: string;
  readonly recovery: string | null;
  readonly retryable: boolean;

  constructor(code: string, message: string, recovery?: string | null, retryable = false) {
    super(message);
    this.name = 'DesktopHelperError';
    this.code = code;
    this.recovery = recovery ?? null;
    this.retryable = retryable;
  }
}

export type DesktopBridgeExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  unexpected: boolean;
  wasReady: boolean;
};

export type DesktopBridgeProcessOptions = {
  binaryPath: string;
  configPath?: string;
  storagePath?: string;
  testHomeDir?: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  stopTimeoutMs?: number;
  onStatus?: (status: DesktopAccessDeviceStatus) => void;
  onExit?: (info: DesktopBridgeExit) => void;
};

type PendingRequest = {
  action: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class DesktopBridgeProcess {
  private readonly binaryPath: string;
  private readonly configPath: string;
  private readonly storagePath: string;
  private readonly testHomeDir?: string;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly onStatus?: DesktopBridgeProcessOptions['onStatus'];
  private readonly onExit?: DesktopBridgeProcessOptions['onExit'];

  private child: ChildProcessByStdio<Writable, Readable, Readable> | undefined;
  private startPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private protocolVersion: 1 | 2 | null = null;
  private cachedStatus: DesktopAccessDeviceStatus | null = null;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(options: DesktopBridgeProcessOptions) {
    this.binaryPath = options.binaryPath;
    this.configPath = options.configPath ?? path.join(os.homedir(), '.mindroom', 'config.yaml');
    this.storagePath = options.storagePath ?? path.join(os.homedir(), '.mindroom', 'mindroom_data');
    this.testHomeDir = options.testHomeDir;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.onStatus = options.onStatus;
    this.onExit = options.onExit;
  }

  isRunning(): boolean {
    return this.protocolVersion !== null;
  }

  supportsBrowserExtensionInstall(): boolean {
    // The RPCs arrived with protocol v2. A v1 helper may reject unknown actions without a request ID.
    return this.protocolVersion === 2;
  }

  lastStatus(): DesktopAccessDeviceStatus | null {
    return this.cachedStatus;
  }

  start(): Promise<void> {
    if (this.isRunning()) return Promise.resolve();
    if (this.startPromise) return this.startPromise;

    if (this.stopPromise) {
      return Promise.reject(
        new DesktopHelperError('helper_stopped', 'Desktop helper is stopping.')
      );
    }

    this.startPromise = new Promise<void>((resolve, reject) => {
      const child = spawn(
        this.binaryPath,
        ['--config', this.configPath, '--storage-path', this.storagePath],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: this.testHomeDir
            ? {
                ...process.env,
                HOME: this.testHomeDir,
                // Override inherited settings and the helper's shared short-path fallback.
                MINDROOM_BROWSER_RELAY_SOCKET: path.join(this.testHomeDir, 'run', 's'),
              }
            : undefined,
        }
      );
      this.child = child;
      child.stdin.on('error', () => undefined);
      child.stderr.resume();

      let startupError: DesktopHelperError | undefined;
      const failStartup = (error: DesktopHelperError): void => {
        clearTimeout(startupTimer);
        startupError = error;
        // Keep startup pending until the helper no longer owns its storage.
        void this.stop();
      };
      const startupTimer = setTimeout(() => {
        if (!this.stopPromise) {
          failStartup(
            new DesktopHelperError('startup_timeout', 'Desktop helper did not say hello.')
          );
        }
      }, this.startupTimeoutMs);

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      const cleanup = (): void => {
        clearTimeout(startupTimer);
        rl.close();
        this.child = undefined;
        this.startPromise = undefined;
        this.stopPromise = undefined;
        this.protocolVersion = null;
        this.cachedStatus = null;
      };
      rl.on('line', (line) => {
        if (this.child !== child || this.stopPromise) return;
        const trimmed = line.trim();
        if (!trimmed) return;
        let frame: unknown;
        try {
          frame = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!isRecord(frame)) return;
        if (!this.isRunning()) {
          if (frame.type !== 'hello') return;
          const version = frame.protocol_version;
          if (version === 1 || version === 2) {
            clearTimeout(startupTimer);
            this.protocolVersion = version;
            this.startPromise = undefined;
            resolve();
          } else {
            const reported = typeof version === 'number' ? String(version) : 'missing or invalid';
            failStartup(
              new DesktopHelperError(
                'unsupported_protocol_version',
                `Unsupported Desktop Helper protocol version (${reported}); expected 1 or 2.`
              )
            );
          }
          return;
        }
        if (frame.type === 'status') {
          this.applyStatus(frame.status);
          return;
        }
        if (frame.type === 'response' || typeof frame.request_id === 'string') {
          this.handleResponse(frame);
        }
      });

      child.on('error', (error) => {
        // A failed spawn has no PID and will not emit exit.
        if (child.pid !== undefined || this.child !== child) return;
        cleanup();
        reject(
          new DesktopHelperError('spawn_failed', error.message || 'Failed to spawn desktop helper.')
        );
      });

      child.once('exit', (code, signal) => {
        if (this.child !== child) return;
        const unexpected = !this.stopPromise;
        const wasReady = this.isRunning();
        const message = !unexpected
          ? 'Desktop helper stopped.'
          : this.startPromise
            ? `Desktop helper exited before ready (code=${String(code)}, signal=${String(signal)}).`
            : 'Desktop helper exited unexpectedly.';
        cleanup();
        const exitError = new DesktopHelperError(
          unexpected ? 'helper_exited' : 'helper_stopped',
          message
        );
        reject(startupError ?? exitError);
        this.rejectAllPending(exitError);
        this.onExit?.({ code, signal, unexpected, wasReady });
      });
    });

    return this.startPromise;
  }

  request<T = Record<string, unknown>>(
    action: string,
    parameters: Record<string, unknown> = {},
    timeoutMs = this.requestTimeoutMs
  ): Promise<T> {
    const child = this.child;
    if (!child || !this.isRunning()) {
      return Promise.reject(
        new DesktopHelperError('helper_not_running', 'Desktop helper is not running.')
      );
    }
    const requestId = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new DesktopHelperError('timeout', `Desktop helper timed out on ${action}.`));
      }, timeoutMs);
      this.pending.set(requestId, {
        action,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      const payload = `${JSON.stringify({ v: 1, request_id: requestId, action, parameters })}\n`;
      child.stdin.write(payload, 'utf8', (error) => {
        if (!error) return;
        const entry = this.pending.get(requestId);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
        entry.reject(new DesktopHelperError('write_failed', error.message));
      });
    });
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const child = this.child;
    if (!child) return Promise.resolve();
    this.protocolVersion = null;
    this.rejectAllPending(new DesktopHelperError('helper_stopped', 'Desktop helper stopped.'));

    this.stopPromise = new Promise<void>((resolve) => {
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const termTimer = setTimeout(() => {
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      }, this.stopTimeoutMs);
      child.once(child.pid === undefined ? 'close' : 'exit', () => {
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      });
      child.stdin.end();
    });
    return this.stopPromise;
  }

  private applyStatus(raw: unknown): DesktopAccessDeviceStatus | null {
    const normalized = normalizeHelperStatus(raw);
    if (!normalized) return null;
    this.cachedStatus = normalized;
    this.onStatus?.(normalized);
    return normalized;
  }

  private handleResponse(frame: Record<string, unknown>): void {
    const requestId = typeof frame.request_id === 'string' ? frame.request_id : undefined;
    if (!requestId) return;
    const entry = this.pending.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);

    if (frame.ok === true) {
      const result = isRecord(frame.result) ? frame.result : {};
      // Installation is device-scoped. Do not let its reply overwrite account state after a revoke;
      // the helper publishes changed status independently.
      if (
        entry.action !== 'install_browser_extension' &&
        ('status' in result || entry.action === 'status')
      ) {
        const status = this.applyStatus(result.status);
        if (status) entry.resolve({ ...result, status });
        else
          entry.reject(
            new DesktopHelperError(
              'INCOMPATIBLE_HELPER',
              'Update MindRoom Desktop Helper to use Computer Access for Matrix accounts.'
            )
          );
        return;
      }
      entry.resolve(result);
      return;
    }

    const err = isRecord(frame.error) ? frame.error : {};
    entry.reject(
      new DesktopHelperError(
        asString(err.code, 'helper_error'),
        asString(err.message, 'Desktop helper request failed.'),
        asNullableString(err.recovery),
        Boolean(err.retryable)
      )
    );
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }
}
