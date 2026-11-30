import { expect, it, vi } from 'vitest';
import { createBackgroundStorageGate } from '../backgroundStorageGate';

it('stops at 75%, stays paused until usage falls to 60%, and reads the latest configured budget', async () => {
  let bytes = 749;
  let budget = 1000;
  const gate = createBackgroundStorageGate({
    readTotalBytes: async () => bytes,
    getBudget: () => budget,
    estimateQuota: async () => undefined,
  });
  expect(await gate.canContinue()).toBe(true);
  bytes = 750;
  expect(await gate.canContinue()).toBe(false);
  bytes = 601;
  expect(await gate.canContinue()).toBe(false);
  bytes = 600;
  expect(await gate.canContinue()).toBe(true);
  budget = 800;
  expect(await gate.canContinue()).toBe(false);
});

it('limits background storage to half the estimated quota and refreshes estimates after 30s', async () => {
  let time = 100;
  const estimateQuota = vi.fn().mockResolvedValueOnce(1000).mockResolvedValueOnce(2000);
  const gate = createBackgroundStorageGate({
    readTotalBytes: async () => 375,
    getBudget: () => 1000,
    estimateQuota,
    now: () => time,
  });
  expect(await gate.canContinue()).toBe(false);
  time += 29_999;
  expect(await gate.canContinue()).toBe(false);
  expect(estimateQuota).toHaveBeenCalledOnce();
  time += 1;
  expect(await gate.canContinue()).toBe(true);
  expect(estimateQuota).toHaveBeenCalledTimes(2);
});

it('shares the quota estimate without admitting work or changing the pause', async () => {
  const readTotalBytes = vi.fn().mockResolvedValue(375);
  const estimateQuota = vi.fn().mockResolvedValue(1000);
  const gate = createBackgroundStorageGate({
    readTotalBytes,
    getBudget: () => 1000,
    estimateQuota,
  });
  expect(await gate.readStatus()).toEqual({
    configuredBudget: 1000,
    effectiveBudget: 500,
    quotaCapped: true,
    paused: false,
  });
  expect(readTotalBytes).not.toHaveBeenCalled();
  expect(await gate.canContinue()).toBe(false);
  readTotalBytes.mockResolvedValue(0);
  expect(await gate.readStatus()).toMatchObject({ paused: true });
  expect(readTotalBytes).toHaveBeenCalledOnce();
  expect(estimateQuota).toHaveBeenCalledOnce();
});

it.each([NaN, Infinity, -1, 0, undefined])(
  'uses the configured budget when quota is %s',
  async (quota) => {
    const gate = createBackgroundStorageGate({
      readTotalBytes: async () => 10,
      getBudget: () => 100,
      estimateQuota: async () => quota,
    });
    expect(await gate.canContinue()).toBe(true);
  }
);

it('fails closed on a total read error and falls back from a rejected quota estimate', async () => {
  const readTotalBytes = vi.fn().mockRejectedValueOnce(new Error('DB')).mockResolvedValue(25);
  const estimateQuota = vi.fn().mockRejectedValue(new Error('quota'));
  const gate = createBackgroundStorageGate({ readTotalBytes, getBudget: () => 100, estimateQuota });
  expect(await gate.canContinue()).toBe(false);
  expect(await gate.canContinue()).toBe(true);
  expect(estimateQuota).toHaveBeenCalledOnce();
});

it('uses recent headroom between writes without weakening exact admission or clear-to-resume', async () => {
  let time = 0;
  let budget = 1000;
  const readTotalBytes = vi.fn(async () => 700);
  const gate = createBackgroundStorageGate({
    readTotalBytes,
    getBudget: () => budget,
    now: () => time,
  });
  expect(gate.hasCachedHeadroom()).toBe(false);
  expect(await gate.canContinue()).toBe(true);
  gate.noteWrittenBytes(49);
  gate.noteWrittenBytes(-49);
  gate.noteWrittenBytes(Infinity);
  expect(gate.hasCachedHeadroom()).toBe(true);
  expect(readTotalBytes).toHaveBeenCalledOnce();
  budget = 999;
  expect(gate.hasCachedHeadroom()).toBe(false);
  budget = 1000;
  gate.noteWrittenBytes(1);
  expect(gate.hasCachedHeadroom()).toBe(false);
  readTotalBytes.mockResolvedValueOnce(750).mockResolvedValueOnce(600);
  expect(await gate.canContinue()).toBe(false);
  expect(gate.hasCachedHeadroom()).toBe(false);
  expect(await gate.canContinue()).toBe(true);
  expect(gate.hasCachedHeadroom()).toBe(true);
  time = 10_000;
  expect(gate.hasCachedHeadroom()).toBe(false);
});
