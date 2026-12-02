import { afterEach, describe, expect, it, vi } from 'vitest';
import { createShellApprovalWindow } from './shellApprovalWindow';

const electronMocks = vi.hoisted(() => ({
  BrowserWindow: vi.fn(),
  screen: { getPrimaryDisplay: vi.fn() },
  protocol: {},
}));

vi.mock('electron', () => electronMocks);

afterEach(() => vi.resetAllMocks());

describe('createShellApprovalWindow', () => {
  it.each([
    { work: [1440, 875], size: [640, 520], min: [460, 360], margins: [20, 20] },
    { work: [600, 470], size: [560, 430], min: [460, 360], margins: [20, 20] },
    { work: [480, 380], size: [460, 360], min: [460, 360], margins: [10, 10] },
    { work: [420, 320], size: [420, 320], min: [420, 320], margins: [0, 0] },
  ] as const)('fits a resizable panel to a $work work area', ({ work, size, min, margins }) => {
    const [workWidth, workHeight] = work;
    const [width, height] = size;
    const [rightMargin, topMargin] = margins;
    const [minWidth, minHeight] = min;
    const workArea = { x: -100, y: 25, width: workWidth, height: workHeight };
    electronMocks.screen.getPrimaryDisplay.mockReturnValue({ workArea });
    electronMocks.BrowserWindow.mockImplementation(function () {
      return {
        webContents: {
          on: vi.fn(),
          send: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          isDestroyed: () => false,
        },
        isDestroyed: () => false,
        loadURL: vi.fn(async () => undefined),
        on: vi.fn(),
        once: vi.fn(),
        setAlwaysOnTop: vi.fn(),
        setVisibleOnAllWorkspaces: vi.fn(),
      };
    });

    const panel = createShellApprovalWindow({
      preload: '/demo/preload.cjs',
      isQuitting: () => false,
    });
    panel.syncPending({ command_id: 'cmd-demo', command: 'echo demo', cwd: '/tmp/demo' });

    expect(electronMocks.BrowserWindow).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        x: workArea.x + workWidth - width - rightMargin,
        y: workArea.y + topMargin,
        width,
        height,
        minWidth,
        minHeight,
        resizable: true,
        frame: false,
      })
    );
  });
});
