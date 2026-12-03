import { EventEmitter } from 'node:events';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isNewerVersion,
  isUpdaterSupported,
  MIN_AUTO_CHECK_COOLDOWN_MS,
  startUpdater,
  UPDATE_CHECK_INTERVAL_MS,
  type AutoUpdaterLike,
} from './updater';

const offered = (version: unknown) => ({ isUpdateAvailable: true, updateInfo: { version } });
const A = '2026.11.9';
const B = '2026.11.10';

class FakeAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  checkForUpdates = vi.fn<AutoUpdaterLike['checkForUpdates']>(() => Promise.resolve(null));
  downloadUpdate = vi.fn<AutoUpdaterLike['downloadUpdate']>(() => Promise.resolve([]));
  quitAndInstall = vi.fn<AutoUpdaterLike['quitAndInstall']>();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('startUpdater', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for Squirrel before arming Reload, and restores it when quit is cancelled', async () => {
    const fake = new FakeAutoUpdater();
    const native = new EventEmitter();
    const order: string[] = [];
    Object.defineProperty(fake, 'autoDownload', {
      set: (value: boolean) => {
        expect(value).toBe(false);
        native.on('update-downloaded', () => order.push('MacUpdater'));
      },
    });
    fake.checkForUpdates.mockResolvedValueOnce(offered(A));
    fake.quitAndInstall.mockImplementation(() => {
      order.push('quitAndInstall');
    });
    const updater = startUpdater(fake, () => order.push('onChange'), {
      nativeUpdater: native,
      onBeforeInstall: () => order.push('onBeforeInstall'),
    });
    expect(fake.autoInstallOnAppQuit).toBe(true);
    await expect(updater.check()).resolves.toBe('found');
    native.emit('update-downloaded'); // Ignore an unsolicited event before handing off the ZIP.
    fake.emit('update-downloaded', { version: A });
    updater.install();
    expect(updater.readyVersion()).toBeUndefined();
    expect(order).toEqual(['MacUpdater']);

    native.emit('update-downloaded');
    expect(order.slice(-2)).toEqual(['MacUpdater', 'onChange']);
    expect(updater.readyVersion()).toBe(A);

    const fresh = deferred<ReturnType<typeof offered>>();
    fake.checkForUpdates.mockReturnValueOnce(fresh.promise);
    const recheck = updater.check({ force: true });
    updater.install();
    updater.install();
    expect(order.slice(-3)).toEqual(['onChange', 'onBeforeInstall', 'quitAndInstall']);
    expect(updater.readyVersion()).toBeUndefined();
    fresh.resolve(offered(B));
    await expect(recheck).resolves.toBe('found');
    expect(fake.downloadUpdate).toHaveBeenCalledOnce(); // The metadata arrived during quit.

    updater.cancelInstallAttempt();
    expect(updater.readyVersion()).toBe(A);
    updater.install();
    expect(fake.quitAndInstall).toHaveBeenCalledTimes(2);
    updater.stop();
  });

  it('periodically withdraws a staged macOS update when a newer release starts preparing', async () => {
    const fake = new FakeAutoUpdater();
    const native = new EventEmitter();
    fake.checkForUpdates.mockResolvedValueOnce(offered(A)).mockResolvedValueOnce(offered(B));
    const updater = startUpdater(fake, vi.fn(), { nativeUpdater: native });
    await updater.check();
    fake.emit('update-downloaded', { version: A });
    native.emit('update-downloaded');
    expect(updater.readyVersion()).toBe(A);

    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS);
    expect(fake.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(updater.readyVersion()).toBeUndefined();
    fake.emit('update-downloaded', { version: A });
    native.emit('update-downloaded');
    expect(updater.readyVersion()).toBeUndefined(); // Stale events cannot arm Reload.
    fake.emit('update-downloaded', { version: B });
    native.emit('update-downloaded');
    expect(updater.readyVersion()).toBe(B);
    updater.stop();
  });

  it.each(['error', 'update-not-available', 'timeout'] as const)(
    'allows a fresh check after Squirrel staging ends with %s',
    async (failure) => {
      const fake = new FakeAutoUpdater();
      const native = new EventEmitter();
      const logError = vi.fn();
      native.on('error', (error: Error) => fake.emit('error', error));
      fake.checkForUpdates.mockResolvedValueOnce(offered(A));
      const updater = startUpdater(fake, vi.fn(), { nativeUpdater: native, logError });
      await updater.check();
      fake.emit('update-downloaded', { version: A });
      await expect(updater.check({ force: true })).resolves.toBe('found');
      expect(fake.checkForUpdates).toHaveBeenCalledOnce();

      if (failure === 'timeout') {
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      } else if (failure === 'error') {
        const error = new Error('native staging failed');
        native.emit('error', error);
        expect(logError.mock.calls).toEqual([[error]]);
      } else {
        native.emit(failure);
      }
      native.emit('update-downloaded');
      expect(updater.readyVersion()).toBeUndefined();
      await expect(updater.check({ force: true })).resolves.toBe('none');
      expect(fake.checkForUpdates).toHaveBeenCalledTimes(2);
      updater.stop();
    }
  );

  it('keeps a ready AppImage installable through no-op and failed metadata checks', async () => {
    const fake = new FakeAutoUpdater();
    expect(fake.autoDownload).toBe(true);
    fake.checkForUpdates.mockResolvedValueOnce(offered(` ${A} `));
    const onChange = vi.fn(() => expect(fake.autoInstallOnAppQuit).toBe(true));
    const logError = vi.fn();
    const updater = startUpdater(fake, onChange, { logError });
    expect(fake.autoDownload).toBe(false);
    expect(fake.autoInstallOnAppQuit).toBe(false);
    await updater.check();
    expect(fake.autoInstallOnAppQuit).toBe(false);
    fake.emit('update-downloaded', { version: A });
    // BaseUpdater registers its quit handler only if this is already true after emit().
    expect(fake.autoInstallOnAppQuit).toBe(true);
    expect(updater.readyVersion()).toBe(A);

    for (const response of [
      offered(A),
      offered('2026.11.8'),
      offered('broken'),
      offered(12),
      null,
    ]) {
      fake.checkForUpdates.mockResolvedValueOnce(response);
      await expect(updater.check({ force: true })).resolves.toBe('found');
      expect(updater.readyVersion()).toBe(A);
    }
    const error = new Error('offline');
    fake.checkForUpdates.mockImplementationOnce(async () => {
      fake.emit('error', error);
      throw error;
    });
    await expect(updater.check({ force: true })).resolves.toBe('error');
    expect(logError.mock.calls).toEqual([[error]]);
    expect(fake.downloadUpdate).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledOnce();
    expect(updater.readyVersion()).toBe(A);
    expect(fake.autoInstallOnAppQuit).toBe(true);
    updater.stop();
  });

  it.each(['AppImage', 'Squirrel', 'synchronous throw'] as const)(
    'recovers from an install error without dropping a ready update on unrelated errors (%s)',
    async (platform) => {
      const fake = new FakeAutoUpdater();
      const native = platform === 'Squirrel' ? new EventEmitter() : undefined;
      native?.on('error', (error: Error) => fake.emit('error', error));
      const events = native ?? fake;
      const logError = vi.fn();
      const onChange = vi.fn();
      const onInstallFailed = vi.fn();
      const finishDownload = (): void => {
        fake.emit('update-downloaded', { version: A });
        native?.emit('update-downloaded');
      };
      fake.checkForUpdates.mockResolvedValue(offered(A));
      const updater = startUpdater(fake, onChange, {
        nativeUpdater: native,
        logError,
        onInstallFailed,
      });
      await updater.check();
      finishDownload();

      const unrelatedError = new Error('metadata request failed');
      events.emit('error', unrelatedError);
      expect(updater.readyVersion()).toBe(A);
      expect(onChange).toHaveBeenCalledOnce();
      expect(onInstallFailed).not.toHaveBeenCalled();

      const installError = new Error('installer could not write to the app directory');
      fake.quitAndInstall.mockImplementationOnce(() => {
        if (platform === 'synchronous throw') throw installError;
        events.emit('error', installError);
      });
      updater.install();
      expect(updater.readyVersion()).toBeUndefined();
      expect(fake.autoInstallOnAppQuit).toBe(Boolean(native));
      expect(onInstallFailed).toHaveBeenCalledOnce();
      expect(onChange).toHaveBeenCalledTimes(3);
      expect(logError.mock.calls).toEqual([[unrelatedError], [installError]]);

      await expect(updater.check()).resolves.toBe('found');
      expect(fake.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(fake.downloadUpdate).toHaveBeenCalledTimes(2);
      finishDownload();
      expect(updater.readyVersion()).toBe(A);
      updater.stop();
    }
  );

  it('does not install a withdrawn AppImage while replacing it or after a failed download', async () => {
    const fake = new FakeAutoUpdater();
    const logError = vi.fn();
    const onChange = vi.fn();
    fake.checkForUpdates.mockResolvedValueOnce(offered(A));
    const updater = startUpdater(fake, onChange, { logError });
    await updater.check();
    fake.emit('update-downloaded', { version: A });

    const replacement = deferred<unknown>();
    fake.checkForUpdates.mockResolvedValueOnce(offered(B));
    fake.downloadUpdate.mockImplementationOnce(() => {
      expect(fake.autoInstallOnAppQuit).toBe(false);
      expect(updater.readyVersion()).toBeUndefined();
      return replacement.promise;
    });
    await expect(updater.check({ force: true })).resolves.toBe('found');
    updater.install();
    expect(fake.quitAndInstall).not.toHaveBeenCalled();
    const error = new Error('partial AppImage');
    replacement.reject(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(logError.mock.calls).toEqual([[error]]);
    expect(fake.autoInstallOnAppQuit).toBe(false);
    expect(updater.readyVersion()).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(2);

    fake.checkForUpdates.mockResolvedValueOnce(offered(B));
    await expect(updater.check({ force: true })).resolves.toBe('found');
    fake.emit('update-downloaded', { version: B });
    expect(updater.readyVersion()).toBe(B);
    expect(fake.autoInstallOnAppQuit).toBe(true);
    updater.stop();
  });

  it('shares in-flight checks, throttles background checks, and lets manual checks bypass cooldown', async () => {
    const fake = new FakeAutoUpdater();
    const startup = deferred<null>();
    fake.checkForUpdates.mockReturnValueOnce(startup.promise);
    let now = 0;
    const updater = startUpdater(fake, vi.fn(), { now: () => now });
    const joined = updater.check();
    expect(updater.check({ force: true })).toBe(joined);
    expect(fake.checkForUpdates).toHaveBeenCalledOnce();
    startup.resolve(null);
    await expect(joined).resolves.toBe('none');

    now = MIN_AUTO_CHECK_COOLDOWN_MS - 1;
    await expect(updater.check()).resolves.toBe('none');
    expect(fake.checkForUpdates).toHaveBeenCalledOnce();
    await expect(updater.check({ force: true })).resolves.toBe('none');
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(2);

    now += MIN_AUTO_CHECK_COOLDOWN_MS;
    await expect(updater.check()).resolves.toBe('none');
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(3);
    updater.stop();
  });

  it('cleans up listeners and both timers if stopped while waiting for Squirrel', async () => {
    const fake = new FakeAutoUpdater();
    const native = new EventEmitter();
    fake.checkForUpdates.mockResolvedValueOnce(offered(A));
    const updater = startUpdater(fake, vi.fn(), { nativeUpdater: native });
    await updater.check();
    fake.emit('update-downloaded', { version: A });
    expect(vi.getTimerCount()).toBe(2);
    updater.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.eventNames()).toEqual([]);
    expect(native.eventNames()).toEqual([]);
    await expect(updater.check({ force: true })).resolves.toBe('none');
  });
});

describe('isNewerVersion', () => {
  it.each<[string, string, boolean]>([
    [B, A, true],
    ['2026.12.0', B, true],
    [A, B, false],
    [A, A, false],
    [A, `${A}-rc.2`, true],
    [`${A}-rc.2`, A, false],
    [`${A}-rc.10`, `${A}-rc.2`, true],
    [`${A}+metadata`, A, false],
    ['2026.12', A, false],
    ['2026.12.0-rc..1', A, false],
    [B, 'malformed', false],
  ])('orders %s against %s (newer: %s)', (candidate, current, expected) => {
    expect(isNewerVersion(candidate, current)).toBe(expected);
  });
});

describe('isUpdaterSupported', () => {
  it('returns false when unpackaged on every platform', () => {
    expect(isUpdaterSupported({ isPackaged: false, platform: 'darwin' })).toBe(false);
    expect(
      isUpdaterSupported({
        isPackaged: false,
        platform: 'linux',
        appImageEnv: '/tmp/MindRoom-Chat.AppImage',
        resourcesPath: '/tmp/resources',
        existsSync: () => false,
      })
    ).toBe(false);
    expect(isUpdaterSupported({ isPackaged: false, platform: 'win32' })).toBe(false);
  });

  it('supports packaged macOS and Linux AppImage only, rejecting .deb with APPIMAGE', () => {
    expect(isUpdaterSupported({ isPackaged: true, platform: 'darwin' })).toBe(true);
    expect(isUpdaterSupported({ isPackaged: true, platform: 'win32' })).toBe(false);

    const existsAppImage = vi.fn(() => false);
    expect(
      isUpdaterSupported({
        isPackaged: true,
        platform: 'linux',
        appImageEnv: '/home/user/MindRoom-Chat-x86_64.AppImage',
        resourcesPath: '/tmp/.mount_MindRoom/resources',
        existsSync: existsAppImage,
      })
    ).toBe(true);
    expect(existsAppImage).toHaveBeenCalledWith(
      path.join('/tmp/.mount_MindRoom/resources', 'package-type')
    );

    // A .deb install creates resources/package-type; stay disabled even if APPIMAGE is inherited.
    const existsDeb = vi.fn(() => true);
    expect(
      isUpdaterSupported({
        isPackaged: true,
        platform: 'linux',
        appImageEnv: '/home/user/other.AppImage',
        resourcesPath: '/opt/MindRoom Chat/resources',
        existsSync: existsDeb,
      })
    ).toBe(false);

    // Missing or blank APPIMAGE or resourcesPath fails closed on Linux.
    expect(
      isUpdaterSupported({
        isPackaged: true,
        platform: 'linux',
        appImageEnv: '   ',
        resourcesPath: '/tmp/resources',
        existsSync: () => false,
      })
    ).toBe(false);
    expect(
      isUpdaterSupported({
        isPackaged: true,
        platform: 'linux',
        appImageEnv: '/home/user/MindRoom-Chat-x86_64.AppImage',
        existsSync: () => false,
      })
    ).toBe(false);
    expect(
      isUpdaterSupported({
        isPackaged: true,
        platform: 'linux',
        appImageEnv: '/home/user/MindRoom-Chat-x86_64.AppImage',
        resourcesPath: '  ',
        existsSync: () => false,
      })
    ).toBe(false);
  });
});
