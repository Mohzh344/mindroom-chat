import { MatrixClient } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  MINDROOM_ACCOUNT_SETTINGS_EVENT_TYPE,
  type AccountSettings,
} from '../../preferences/accountSettings';
import { enqueueAccountSettingsPatch } from './useAccountSettings';

const makeClient = (initial: Record<string, unknown>) => {
  let content = initial;
  const setAccountData = vi.fn(async (_type: string, next: Record<string, unknown>) => {
    content = next;
  });
  const mx = {
    getAccountData: vi.fn(() => ({ getContent: () => content })),
    setAccountData,
  } as unknown as MatrixClient;
  return { mx, setAccountData };
};

describe('enqueueAccountSettingsPatch', () => {
  it('serializes same-turn patches and keeps the last value for each setting', async () => {
    const { mx, setAccountData } = makeClient({ showCanvasesInSidebar: false, futureKey: 'keep' });

    const first = enqueueAccountSettingsPatch(mx, { showCanvasesInSidebar: true });
    const second = enqueueAccountSettingsPatch(mx, { showCanvasesInSidebar: false });
    await Promise.all([first, second]);

    expect(setAccountData).toHaveBeenCalledTimes(2);
    expect(setAccountData).toHaveBeenLastCalledWith(MINDROOM_ACCOUNT_SETTINGS_EVENT_TYPE, {
      showCanvasesInSidebar: false,
      futureKey: 'keep',
    });
  });

  it('runs a queued updater with sanitized echo data and merges its patch over the raw echo', async () => {
    let content: Record<string, unknown> = { showCanvasesInSidebar: false, futureKey: 'v1' };
    let releaseFirst: (() => void) | undefined;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const setAccountData = vi
      .fn()
      .mockImplementationOnce(async (_type: string, next: Record<string, unknown>) => {
        await firstWrite;
        content = {
          ...next,
          futureKey: 'server-v2',
          shownPluginRailTabs: [' example/reviews ', null, ''],
        };
      })
      .mockImplementationOnce(async (_type: string, next: Record<string, unknown>) => {
        content = next;
      });
    const mx = {
      getAccountData: vi.fn(() => ({ getContent: () => content })),
      setAccountData,
    } as unknown as MatrixClient;

    const first = enqueueAccountSettingsPatch(mx, { showCanvasesInSidebar: true });
    await vi.waitFor(() => expect(setAccountData).toHaveBeenCalledTimes(1));
    const second = enqueueAccountSettingsPatch(mx, (current: AccountSettings) => ({
      shownPluginRailTabs: [...current.shownPluginRailTabs, 'example/builds'],
    }));
    releaseFirst?.();
    await Promise.all([first, second]);

    expect(setAccountData).toHaveBeenCalledTimes(2);
    expect(setAccountData).toHaveBeenLastCalledWith(MINDROOM_ACCOUNT_SETTINGS_EVENT_TYPE, {
      showCanvasesInSidebar: true,
      shownPluginRailTabs: ['example/reviews', 'example/builds'],
      futureKey: 'server-v2',
    });
  });

  it('continues with a later patch after a failed batch', async () => {
    const { mx, setAccountData } = makeClient({ showCanvasesInSidebar: false });
    setAccountData.mockRejectedValueOnce(new Error('offline'));

    await expect(enqueueAccountSettingsPatch(mx, { showCanvasesInSidebar: true })).rejects.toThrow(
      'offline'
    );
    await expect(
      enqueueAccountSettingsPatch(mx, { showCanvasesInSidebar: false })
    ).resolves.toBeUndefined();

    expect(setAccountData).toHaveBeenCalledTimes(2);
  });
});
