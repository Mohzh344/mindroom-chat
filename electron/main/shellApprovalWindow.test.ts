import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from './bundleProtocol';
import { computeShellApprovalWindowBounds, createShellApprovalWindow } from './shellApprovalWindow';

const electronMocks = vi.hoisted(() => ({
  BrowserWindow: vi.fn(),
  screen: { getPrimaryDisplay: vi.fn(), getDisplayMatching: vi.fn() },
  protocol: {},
}));

vi.mock('electron', () => electronMocks);

afterEach(() => vi.resetAllMocks());

const demo = {
  approval_id: 'cmd-demo',
  command: 'echo demo',
  cwd: '/tmp/demo',
  account_key: 'demo',
  account_user_id: '',
  account_homeserver: '',
};
const area = { x: 0, y: 0, width: 1440, height: 875 };
const mockPanel = () => {
  const panel = {
    webContents: Object.assign(new EventEmitter(), {
      mainFrame: { url: `${APP_ORIGIN}/shell-approval/`, origin: APP_ORIGIN, send: vi.fn() },
      setWindowOpenHandler: vi.fn(),
      isDestroyed: () => false,
    }),
    isDestroyed: () => false,
    isVisible: vi.fn(() => false),
    loadURL: vi.fn(async () => undefined),
    on: vi.fn(),
    getBounds: vi.fn(),
    setMinimumSize: vi.fn(),
    setBounds: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    showInactive: vi.fn(),
    hide: vi.fn(),
  };
  electronMocks.BrowserWindow.mockImplementation(function () {
    return panel;
  });
  return panel;
};

it.each([
  [{ command: 'pwd' }, 340],
  [
    {
      command: 'pwd',
      account_user_id: '@demo:example.test',
      account_homeserver: 'https://example.test/chat',
    },
    372,
  ],
  [{ command: 'echo\tdemo\n' }, 340],
  [{ command: 'echo one\necho two\necho three\necho four' }, 380],
  [{ command: 'a'.repeat(7 * 72) }, 440],
  [{ command: 'echo \t\nnext' }, 480],
  [{ cwd: '/Users/demo/café' }, 460],
  [{ requester_id: '@alice:example.org ' }, 460],
  [{ agent_name: 'demo\tassistant' }, 460],
  [{ command: 'echo café\x1b\n' + ':\n'.repeat(4) + ':' }, 540],
  [{ command: 'echo demo\n'.repeat(40) }, 540],
] as const)('estimates preview height for %j', (overrides, height) => {
  expect(computeShellApprovalWindowBounds(area, { ...demo, ...overrides }).height).toBe(height);
});

describe('createShellApprovalWindow', () => {
  it.each([
    { work: [1440, 875], size: [640, 540], min: [460, 300], margins: [20, 20] },
    { work: [600, 470], size: [560, 430], min: [460, 300], margins: [20, 20] },
    { work: [480, 330], size: [460, 300], min: [460, 300], margins: [10, 15] },
    { work: [420, 260], size: [420, 260], min: [420, 260], margins: [0, 0] },
  ] as const)('fits a resizable panel to a $work work area', ({ work, size, min, margins }) => {
    const [workWidth, workHeight] = work;
    const [width, height] = size;
    const [rightMargin, topMargin] = margins;
    const [minWidth, minHeight] = min;
    const workArea = { x: -100, y: 25, width: workWidth, height: workHeight };
    electronMocks.screen.getPrimaryDisplay.mockReturnValue({ workArea });
    mockPanel();

    const panel = createShellApprovalWindow({
      preload: '/demo/preload.cjs',
      isQuitting: () => false,
    });
    panel.syncPending({ ...demo, command: 'echo demo\n'.repeat(40) });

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
        show: false,
        paintWhenInitiallyHidden: false,
        webPreferences: expect.objectContaining({
          additionalArguments: ['--mindroom-shell-approval=1'],
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        }),
      })
    );
  });

  it.each([
    {
      workArea: { x: -1600, y: -100, width: 1600, height: 900 },
      current: { x: -1370, y: 120, width: 950, height: 340 },
      next: { x: -1370, y: 120, width: 950, height: 540 },
    },
    {
      workArea: { x: -800, y: 50, width: 800, height: 500 },
      current: { x: -810, y: 120, width: 950, height: 340 },
      next: { x: -800, y: 50, width: 800, height: 500 },
    },
  ])(
    'adapts hidden bounds on the matching display ($workArea), but never resizes a visible panel',
    ({ workArea, current, next }) => {
      electronMocks.screen.getPrimaryDisplay.mockReturnValue({ workArea: area });
      electronMocks.screen.getDisplayMatching.mockReturnValue({ workArea });
      const panel = mockPanel();
      panel.getBounds.mockReturnValue(current);
      const handle = createShellApprovalWindow({
        preload: '/demo/preload.cjs',
        isQuitting: () => false,
      });
      handle.syncPending(demo);
      expect(panel.showInactive).not.toHaveBeenCalled();
      panel.webContents.emit('did-finish-load');
      panel.isVisible.mockReturnValue(true);
      handle.syncPending({ ...demo, command: 'echo next' });
      expect(panel.setBounds).not.toHaveBeenCalled();
      expect(electronMocks.screen.getDisplayMatching).not.toHaveBeenCalled();

      handle.syncPending(null);
      panel.isVisible.mockReturnValue(false);
      handle.syncPending({ ...demo, command: 'echo demo\n'.repeat(40) });
      expect(panel.setMinimumSize).toHaveBeenCalledExactlyOnceWith(460, 300);
      expect(electronMocks.screen.getDisplayMatching).toHaveBeenCalledExactlyOnceWith(current);
      expect(panel.setBounds).toHaveBeenCalledExactlyOnceWith(next);
      expect(panel.setMinimumSize.mock.invocationCallOrder[0]).toBeLessThan(
        panel.setBounds.mock.invocationCallOrder[0]!
      );
      expect(panel.setBounds.mock.invocationCallOrder[0]).toBeLessThan(
        panel.showInactive.mock.invocationCallOrder.at(-1)!
      );
    }
  );
});
