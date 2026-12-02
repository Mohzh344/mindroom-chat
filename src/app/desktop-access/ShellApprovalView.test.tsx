// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DesktopAccessControllerConfig,
  DesktopAccessShellPending,
  DesktopAccessSnapshot,
  DesktopBridge,
  DesktopShellEvent,
} from '../lib/desktopBridge';

const mocks = vi.hoisted(() => ({
  bridge: undefined as DesktopBridge | undefined,
  shellListeners: new Set<(event: DesktopShellEvent) => void>(),
  status: vi.fn(),
  decideShell: vi.fn(),
}));

vi.mock('../lib/nativeShell', () => ({
  desktopBridge: () => mocks.bridge,
  isDesktopAccessAvailable: () => Boolean(mocks.bridge?.desktopAccess),
}));

import { ShellApprovalView } from './ShellApprovalView';
import { countShellCommandSize, tokenizeShellDisplay } from './desktopAccessHelpers';

const pairedController = (suffix: string): DesktopAccessControllerConfig => ({
  controller_key: `controller-${suffix}`,
  user_id: `@mindroom_code_${'a'.repeat(64)}_${suffix}:example.org`,
  device_id: 'DEV',
  ed25519: 'key',
  allowed_requester_ids: ['@alice:example.org'],
  allowed_agent_names: ['code'],
});

const makeSnapshot = (
  pending: DesktopAccessShellPending | null,
  controllers: DesktopAccessControllerConfig[] = [pairedController('legacy')]
): DesktopAccessSnapshot => ({
  availability: 'available',
  helperRunning: true,
  helperError: null,
  status: {
    config: {
      state: 'ready',
      revision: 1,
      enabled: true,
      controllers,
      allowed_app_ids: ['primary-screen'],
      file_roots: [],
      shell_enabled: true,
    },
    pairing: {
      state: 'ready',
      session_state: 'ready',
      homeserver: 'https://matrix.example.org',
      user_id: '@alice:example.org',
      device_id: 'HELPERDEV',
    },
    helper: { state: 'running', version: '1.2.3' },
    bridge: { state: 'control', active_action: null, last_error: null },
    authority: {
      control_available: true,
      lease_remaining_seconds: 0,
      control_scope: 'computer',
      controllers: {},
    },
    permissions: {
      accessibility: 'granted',
      screen_recording: 'granted',
      gui_permissions_ready: true,
    },
    shell: {
      enabled: true,
      ready: true,
      pending,
      auto_approve_remaining_seconds: 0,
      auto_approve_until_revoked: false,
      active_request_id: null,
      handles: [],
      controllers: {},
    },
  },
  consent: {},
  permissions: {
    accessibility: 'granted',
    screen_recording: 'granted',
    gui_permissions_ready: true,
  },
  relaunchRequired: false,
  browserExtension: null,
});

const installBridge = (
  pending: DesktopAccessShellPending | null,
  controllers?: DesktopAccessControllerConfig[]
) => {
  const snapshot = makeSnapshot(pending, controllers);
  mocks.status.mockResolvedValue({ ok: true, value: snapshot });
  mocks.decideShell.mockResolvedValue({ ok: true, value: makeSnapshot(null) });
  mocks.bridge = {
    onShellEvent: (listener) => {
      mocks.shellListeners.add(listener);
      return () => mocks.shellListeners.delete(listener);
    },
    startSignIn: vi.fn(),
    openSignIn: vi.fn(),
    showMainWindow: vi.fn(),
    setBadge: vi.fn(),
    isWindowFocused: () => false,
    screenShare: false,
    appUrl: { addListener: vi.fn(), getLaunchUrl: vi.fn() },
    shellApproval: {
      status: mocks.status,
      decideShell: mocks.decideShell,
    },
  };
};

const renderPending = async (
  pending: Partial<DesktopAccessShellPending>,
  controllers?: DesktopAccessControllerConfig[]
) => {
  installBridge(
    { command_id: 'cmd-demo', command: 'echo demo', cwd: '/tmp/demo', ...pending },
    controllers
  );
  render(<ShellApprovalView />);
  await act(async () => {
    await Promise.resolve();
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  mocks.bridge = undefined;
  mocks.shellListeners.clear();
  mocks.status.mockReset();
  mocks.decideShell.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const lineNumbers = (preview: Element) =>
  Array.from(preview.querySelectorAll('[data-line]'), (gutter) => gutter.getAttribute('data-line'));

describe('ShellApprovalView', () => {
  it('preserves command line breaks and ASCII spaces while visibly escaping hidden text', async () => {
    await renderPending({
      command: 'echo ok\\nlit\rnext\n\t\x1b[31mhi\u00ad\u200b\u202e\u{e0061}\n',
      cwd: '/tmp/my  dir\nfake\u00ad',
      agent_name: 'demo  assistant',
    });

    const preview = screen.getByTestId('shell-approval-command');
    expect(preview.textContent).toBe(
      'echo ok\\nlit\\rnext\n\\t\\x1b[31mhi\\xad\\u200b\\u202e\\u{e0061}\n'
    );
    expect(lineNumbers(preview)).toEqual(['1', '2', '3']);
    expect(preview.querySelector('[data-line="3"] + span')?.textContent).toBe('');
    expect(screen.getByTestId('shell-approval-cwd').textContent).toBe('/tmp/my  dir\\nfake\\xad');
    expect(screen.getByTestId('shell-approval-actor').textContent).toBe('demo  assistant');
  });

  it('makes trailing spaces visible so an escaped space cannot look like a line continuation', async () => {
    const continued = 'echo \\\nprintf demo';
    const separate = 'echo \\ \nprintf demo';
    await renderPending({ command: separate, cwd: '/tmp/demo ' });

    expect(tokenizeShellDisplay(continued, { preserveNewlines: true })).toEqual({
      tokens: [{ kind: 'text', text: continued }],
      hasWarningEscape: false,
    });
    expect(screen.getByTestId('shell-approval-command').textContent).toBe(
      `${String.raw`echo \\x20`}\nprintf demo`
    );
    expect(screen.getByTestId('shell-approval-cwd').textContent).toBe('/tmp/demo\\x20');
    expect(screen.getByTestId('shell-approval-size').textContent).toBe(
      'The command is 19 characters on 2 lines; read all of it before answering.'
    );
    expect(screen.getByTestId('shell-approval-warning').textContent).toContain(
      'highlighted as escapes.'
    );
    expect(
      screen.getByTestId('shell-approval-command').querySelector('[title="U+0020"]')?.textContent
    ).toBe('\\x20');
  });

  it('renders the full 8192-character script and its size before either approval button', async () => {
    const line = `echo ${'x'.repeat(58)}\n`;
    const tail = `echo tail-${'z'.repeat(54)}`;
    const command = line.repeat(127) + tail;
    await renderPending({ command });

    const preview = screen.getByTestId('shell-approval-command');
    const notice = screen.getByTestId('shell-approval-size');
    expect(preview.textContent).toBe(command);
    expect(notice.textContent).toBe(
      'The command is 8192 characters on 128 lines; read all of it before answering.'
    );
    expect(preview.compareDocumentPosition(notice)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    for (const name of [/Approve once/i, /Auto-approve 15 min/i]) {
      expect(notice.compareDocumentPosition(screen.getByRole('button', { name }))).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING
      );
    }
  });

  it('shows only affected command lines and keeps each ASCII-escaped field separate', async () => {
    await renderPending({
      command: `echo demo\n${String.raw`echo \n exаmple.org`}\nRequester: @spoof:example.org\necho café`,
      cwd: '/tmp/d\u0430ta',
      agent_name: 'pl\u0430nner',
      requester_id: '@s\u0430m:example.org',
    });

    const ascii = screen.getByTestId('shell-approval-ascii-fields');
    expect(screen.getByTestId('shell-approval-warning').textContent).toContain(
      'This request contains non-ASCII characters that can look like ASCII.'
    );
    expect(
      Array.from(ascii.children, (entry) => {
        const [label, preview] = entry.children;
        return [
          label?.textContent,
          preview?.tagName,
          preview?.getAttribute('dir'),
          preview?.textContent,
          preview && lineNumbers(preview),
        ];
      })
    ).toEqual([
      [
        'Command (lines with non-ASCII characters)',
        'PRE',
        'ltr',
        `${String.raw`echo \n ex\u0430mple.org`}\necho caf\\xe9`,
        ['2', '4'],
      ],
      ['Working directory', 'PRE', 'ltr', '/tmp/d\\u0430ta', []],
      ['Agent', 'PRE', 'ltr', 'pl\\u0430nner', []],
      ['Requester', 'PRE', 'ltr', '@s\\u0430m:example.org', []],
    ]);
    for (const field of ['command', 'cwd', 'actor']) {
      const primary = screen.getByTestId(`shell-approval-${field}`);
      expect(primary.getAttribute('dir')).toBe('ltr');
      expect(primary.querySelector('[data-shell-non-ascii][title="U+0430"]')?.textContent).toBe(
        'а'
      );
    }
    expect(ascii.querySelector('[data-shell-escape][title="U+0430"]')?.textContent).toBe('\\u0430');
  });

  it('escapes non-ASCII spaces, blank symbols, and default-ignorable characters and warns about both', async () => {
    await renderPending({ command: 'echo \u00a0\u3000\u3164\u2800\u034f\u{1d159}\ufe0f' });

    expect(
      screen.getByTestId('shell-approval-ascii-fields').firstElementChild?.firstElementChild
        ?.textContent
    ).toBe('Command');
    const escaped = 'echo \\xa0\\u3000\\u3164\\u2800\\u034f\\u{1d159}\\ufe0f';
    expect(screen.getByTestId('shell-approval-command').textContent).toBe(escaped);
    expect(
      screen.getByTestId('shell-approval-ascii-fields').querySelector('pre')?.textContent
    ).toBe(escaped);
    expect(screen.getByTestId('shell-approval-warning').textContent).toContain(
      'Hidden, control, invisible, or trailing whitespace characters are highlighted above.'
    );
  });

  it('warns about escaped ASCII in an actor field even when the command needs no escapes', async () => {
    await renderPending({ requester_id: '@demo:\n\texample.org' });

    expect(screen.getByTestId('shell-approval-actor').textContent).toBe('@demo:\\n\\texample.org');
    expect(screen.getByTestId('shell-approval-actor').querySelector('[data-shell-tab]')).toBeNull();
    expect(screen.getByTestId('shell-approval-warning').textContent).toContain(
      'highlighted as escapes.'
    );
    expect(screen.queryByTestId('shell-approval-ascii-fields')).toBeNull();
  });

  it('shows literal backslashes and interior tabs without an escape warning', async () => {
    const literal = String.raw`printf '\x1b\t'`;
    await renderPending({
      command: `cat <<-EOF\n\t${literal}\nEOF`,
      cwd: String.raw`/tmp/demo\path`,
    });

    const preview = screen.getByTestId('shell-approval-command');
    expect(preview.textContent).toBe(`cat <<-EOF\n\\t${literal}\nEOF`);
    expect(preview.querySelector('[data-shell-tab]')?.getAttribute('title')).toBe('U+0009');
    expect(preview.querySelector('[data-shell-escape]')).toBeNull();
    expect(screen.queryByTestId('shell-approval-warning')).toBeNull();
  });

  it('uses singular units and shows no warning for clean ASCII', async () => {
    await renderPending({ command: ':' });

    expect(screen.getByTestId('shell-approval-size').textContent).toBe(
      'The command is 1 character on 1 line; read all of it before answering.'
    );
    expect(screen.queryByTestId('shell-approval-warning')).toBeNull();
    expect(screen.queryByTestId('shell-approval-ascii-fields')).toBeNull();
  });

  it('shows the controller Matrix ID for same-named agents before auto-approval', async () => {
    const other = pairedController('abcd2345');
    const expected = pairedController('qrst6789');
    installBridge(
      {
        command_id: 'cmd-identity',
        command: 'pwd',
        cwd: '/tmp',
        agent_name: 'code',
        requester_id: '@alice:example.org',
        controller_key: expected.controller_key,
      },
      [other, expected]
    );
    render(<ShellApprovalView />);
    await act(async () => {
      await Promise.resolve();
    });

    const identity = screen.getByTestId('shell-approval-controller-id');
    expect(identity.textContent).toBe(expected.user_id);
    expect(identity.previousElementSibling).toBe(screen.getByTestId('shell-approval-actor'));
    expect(identity.closest('[data-testid="shell-approval-body"]')).toBeTruthy();
    expect(screen.queryByText(other.user_id)).toBeNull();
    const autoApprove = screen.getByRole<HTMLButtonElement>('button', {
      name: /Auto-approve 15 min/i,
    });
    expect(autoApprove.disabled).toBe(true);
    expect(
      identity.compareDocumentPosition(autoApprove) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('identifies a legacy shell request when exactly one controller is paired', async () => {
    const controller = pairedController('legacy');
    await renderPending({ agent_name: 'code' }, [controller]);
    const id = screen.getByTestId('shell-approval-controller-id');
    expect(id.textContent).toBe(controller.user_id);
    expect(id.getAttribute('dir')).toBe('ltr');
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Approve once/i }).disabled).toBe(
      false
    );
  });

  it('identifies a legacy controller by exact agent and requester when several are paired', async () => {
    const expected = pairedController('code');
    const otherAgent = { ...pairedController('calendar'), allowed_agent_names: ['calendar'] };
    const otherRequester = {
      ...pairedController('other'),
      allowed_requester_ids: ['@bob:example.org'],
    };
    await renderPending({ agent_name: 'code', requester_id: '@alice:example.org' }, [
      otherAgent,
      otherRequester,
      expected,
    ]);
    expect(screen.getByTestId('shell-approval-controller-id').textContent).toBe(expected.user_id);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    const approve = screen.getByRole<HTMLButtonElement>('button', { name: /Approve once/i });
    expect(approve.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(approve);
    });
    expect(mocks.decideShell).toHaveBeenCalledWith({ commandId: 'cmd-demo', approved: true });
  });

  it.each([
    { controllerKey: undefined, suffixes: ['one', 'two'] },
    { controllerKey: 'not-present', suffixes: ['one'] },
  ])(
    'blocks approval but permits denial for an unidentified controller ($controllerKey)',
    async ({ controllerKey, suffixes }) => {
      await renderPending(
        { agent_name: 'code', requester_id: '@alice:example.org', controller_key: controllerKey },
        suffixes.map(pairedController)
      );
      const deny = screen.getByRole<HTMLButtonElement>('button', { name: 'Deny' });
      expect(deny.disabled).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.queryByTestId('shell-approval-controller-id')).toBeNull();
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toMatch(/controller could not be identified/i);
      expect(alert.closest('[data-testid="shell-approval-body"]')).toBeTruthy();
      for (const action of [/Approve once/i, /Auto-approve 15 min/i]) {
        const button = screen.getByRole<HTMLButtonElement>('button', { name: action });
        expect(button.disabled).toBe(true);
        fireEvent.click(button);
      }
      expect(mocks.decideShell).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(deny);
      });
      expect(mocks.decideShell).toHaveBeenCalledWith({ commandId: 'cmd-demo', approved: false });
    }
  );

  it('includes a non-ASCII controller ID in the look-alike warning and ASCII preview', async () => {
    const user_id = '@mindroom_cоde:example.org'; // Cyrillic о.
    await renderPending({}, [{ ...pairedController('legacy'), user_id }]);
    const identity = screen.getByTestId('shell-approval-controller-id');
    expect(identity.textContent).toBe(user_id);
    expect(identity.querySelector('[data-shell-non-ascii][title="U+043E"]')?.textContent).toBe('о');
    expect(screen.getByTestId('shell-approval-warning').textContent).toMatch(/non-ASCII/i);
    expect(screen.getByTestId('shell-approval-ascii-fields').textContent).toContain(
      'Controller Matrix ID'
    );
    const ascii = screen.getByTestId('shell-approval-ascii-fields');
    expect(ascii.textContent).toContain('\\u043e');
    expect(
      ascii.querySelector('pre[dir="ltr"] [data-shell-escape][title="U+043E"]')?.textContent
    ).toBe('\\u043e');
  });

  it('highlights hidden characters and trailing whitespace in a controller ID', async () => {
    const user_id = '@mindroom_code:example.org\x1b \t';
    await renderPending({}, [{ ...pairedController('legacy'), user_id }]);
    const identity = screen.getByTestId('shell-approval-controller-id');
    expect(
      Array.from(identity.querySelectorAll('[data-shell-escape]'), (pill) => pill.textContent)
    ).toEqual(['\\x1b', '\\x20', '\\t']);
    expect(screen.getByTestId('shell-approval-warning').textContent).toContain(
      'highlighted as escapes.'
    );
  });

  it('re-arms when a status refresh changes the resolved identity for the same pending request', async () => {
    const pending = {
      command_id: 'cmd-demo',
      approval_id: 'approval-demo',
      command: 'pwd',
      cwd: '/tmp',
    };
    installBridge(pending, [pairedController('first')]);
    await act(async () => {
      render(<ShellApprovalView />);
    });
    const approve = () => screen.getByRole<HTMLButtonElement>('button', { name: /Approve once/ });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(approve().disabled).toBe(false);

    const second = pairedController('second');
    mocks.status.mockResolvedValue({ ok: true, value: makeSnapshot(pending, [second]) });
    await act(async () => {
      mocks.shellListeners.forEach((listener) => listener({ type: 'desktop-access-status' }));
    });
    expect(screen.getByTestId('shell-approval-controller-id').textContent).toBe(second.user_id);
    expect(approve().disabled).toBe(true);
  });

  it('disables Approve buttons during the 1 s arming delay while Deny works immediately, and re-locks immediately when switching from an armed command A to command B', async () => {
    installBridge({
      command_id: 'cmd-A',
      command: 'ls -la',
      cwd: '/Users/alice',
      agent_name: 'code',
      requester_id: '@alice:example.org',
    });

    render(<ShellApprovalView />);
    await act(async () => {
      await Promise.resolve();
    });

    const approveOnce = screen.getByRole<HTMLButtonElement>('button', { name: /Approve once/i });
    const autoApprove = screen.getByRole<HTMLButtonElement>('button', {
      name: /Auto-approve 15 min/i,
    });
    const deny = screen.getByRole<HTMLButtonElement>('button', { name: 'Deny' });

    expect(approveOnce.disabled).toBe(true);
    expect(autoApprove.disabled).toBe(true);
    expect(deny.disabled).toBe(false);

    // Still locked at 500 ms
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(approveOnce.disabled).toBe(true);
    expect(autoApprove.disabled).toBe(true);

    // Arm command A completely at 1000 ms
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(approveOnce.disabled).toBe(false);
    expect(autoApprove.disabled).toBe(false);

    // Switching straight from armed command A to a brand new command B immediately disables Approve
    mocks.status.mockResolvedValue({
      ok: true,
      value: makeSnapshot({
        command_id: 'cmd-B',
        command: 'printf demo',
        cwd: '/Users/alice/repo',
        agent_name: 'code',
      }),
    });
    await act(async () => {
      mocks.shellListeners.forEach((listener) => listener({ type: 'desktop-access-status' }));
      await Promise.resolve();
    });

    const approveB = screen.getByRole<HTMLButtonElement>('button', { name: /Approve once/i });
    const autoB = screen.getByRole<HTMLButtonElement>('button', {
      name: /Auto-approve 15 min/i,
    });
    const denyB = screen.getByRole<HTMLButtonElement>('button', { name: 'Deny' });

    expect(approveB.disabled).toBe(true);
    expect(autoB.disabled).toBe(true);
    expect(denyB.disabled).toBe(false);

    // Clicking disabled Approve during arming does not call decideShell
    fireEvent.click(approveB);
    expect(mocks.decideShell).not.toHaveBeenCalled();

    // Deny works immediately while command B is still arming
    await act(async () => {
      fireEvent.click(denyB);
      await Promise.resolve();
    });
    expect(mocks.decideShell).toHaveBeenCalledWith({
      commandId: 'cmd-B',
      approved: false,
    });

    // Command C arrives, waits 1000 ms, then Auto-approve 15 min succeeds
    mocks.decideShell.mockClear();
    mocks.status.mockResolvedValue({
      ok: true,
      value: makeSnapshot({
        command_id: 'cmd-C',
        command: 'git status',
        cwd: '/Users/alice/repo',
        agent_name: 'code',
      }),
    });
    await act(async () => {
      mocks.shellListeners.forEach((listener) => listener({ type: 'desktop-access-status' }));
      await Promise.resolve();
    });

    const autoC = screen.getByRole<HTMLButtonElement>('button', {
      name: /Auto-approve 15 min/i,
    });
    expect(autoC.disabled).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(autoC.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(autoC);
      await Promise.resolve();
    });
    expect(mocks.decideShell).toHaveBeenCalledWith({
      commandId: 'cmd-C',
      approved: true,
      autoApproveSeconds: 900,
    });
  });

  it('requires the overflowing tail after arming and resets review for the next request', async () => {
    await renderPending({ command: 'echo demo\n'.repeat(40), approval_id: 'approval-a' });
    const approve = () => screen.getByRole<HTMLButtonElement>('button', { name: /Approve once/ });
    const auto = () => screen.getByRole<HTMLButtonElement>('button', { name: /Auto-approve/ });
    const body = screen.getByTestId('shell-approval-body');
    const measure = (el: HTMLElement, clientHeight: number) => {
      Object.defineProperties(el, {
        clientHeight: { configurable: true, value: clientHeight },
        scrollHeight: { value: 500 },
      });
      fireEvent.resize(window);
    };
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(approve().disabled).toBe(false);

    measure(body, 100);
    body.scrollTop = 397;
    fireEvent.scroll(body);
    expect([approve().disabled, auto().disabled]).toEqual([true, true]);
    expect(screen.getByTestId('shell-approval-scroll-hint')).toBeTruthy();
    fireEvent.click(auto());
    expect(mocks.decideShell).not.toHaveBeenCalled();
    body.scrollTop = 398;
    fireEvent.scroll(body);
    expect([approve().disabled, auto().disabled]).toEqual([false, false]);
    expect(screen.queryByTestId('shell-approval-scroll-hint')).toBeNull();

    mocks.status.mockResolvedValue({
      ok: true,
      value: makeSnapshot({
        command_id: 'cmd-demo',
        approval_id: 'approval-b',
        cwd: '/tmp',
        command: 'echo next\n'.repeat(40),
      }),
    });
    await act(async () => {
      mocks.shellListeners.forEach((listener) => listener({ type: 'desktop-access-status' }));
    });
    const nextBody = screen.getByTestId('shell-approval-body');
    expect(nextBody).not.toBe(body);
    expect(nextBody.scrollTop).toBe(0);
    measure(nextBody, 100);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect([approve().disabled, auto().disabled]).toEqual([true, true]);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deny' }).disabled).toBe(false);
  });

  it('only counts the scroll hint toward fitting when the full body would fit without it', async () => {
    await renderPending({});
    const body = screen.getByTestId('shell-approval-body');
    const hint = () => screen.queryByTestId('shell-approval-scroll-hint');
    const approve = screen.getByRole<HTMLButtonElement>('button', { name: /Approve once/ });
    let contentHeight = 127;
    Object.defineProperties(body, {
      clientHeight: { get: () => (hint() ? 100 : 124) },
      scrollHeight: { get: () => Math.max(body.clientHeight, contentHeight) },
    });
    fireEvent.resize(window);
    Object.defineProperty(screen.getByTestId('shell-approval-scroll-hint'), 'offsetHeight', {
      value: 24,
    });
    fireEvent.resize(window);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(approve.disabled).toBe(true);

    contentHeight = 124;
    fireEvent.resize(window);
    expect(hint()).toBeNull();
    expect(approve.disabled).toBe(false);

    contentHeight = 127;
    fireEvent.resize(window);
    expect(hint()).toBeTruthy();
    expect(approve.disabled).toBe(true);
  });

  it('does not arm or credit scrolling in a hidden window', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await renderPending({});
    const approve = screen.getByRole<HTMLButtonElement>('button', { name: /Approve once/ });
    const body = screen.getByTestId('shell-approval-body');
    Object.defineProperties(body, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } });
    body.scrollTop = 400;
    fireEvent.scroll(body);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(approve.textContent).toContain('1.0s');
    expect(screen.getByTestId('shell-approval-scroll-hint')).toBeTruthy();

    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    fireEvent.scroll(body);
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(approve.disabled).toBe(true);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(approve.disabled).toBe(false);
  });

  it('restarts an unfinished arming delay when the hidden window becomes visible again', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    await renderPending({});
    const approve = screen.getByRole<HTMLButtonElement>('button', { name: /Approve once/ });
    const advance = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    const changeVisibility = (state: DocumentVisibilityState) => {
      visibility.mockReturnValue(state);
      fireEvent(document, new Event('visibilitychange'));
    };
    advance(200);
    expect(approve.textContent).toContain('0.8s');
    changeVisibility('hidden');
    advance(2000);
    expect(approve.textContent).toContain('1.0s');
    expect(approve.disabled).toBe(true);

    changeVisibility('visible');
    advance(999);
    expect(approve.disabled).toBe(true);
    advance(1);
    expect(approve.textContent).toBe('Approve once');
    expect(approve.disabled).toBe(false);
  });

  it.each([
    {
      field: 'approval ID',
      first: { approval_id: 'approval-1', controller_key: 'controller-1' },
      next: { approval_id: 'approval-2', controller_key: 'controller-2' },
    },
    { field: 'legacy command', next: { command: 'git status --short' } },
    { field: 'legacy cwd', next: { cwd: '/tmp/other' } },
    {
      field: 'legacy controller',
      first: { controller_key: 'controller-1' },
      next: { controller_key: 'controller-2' },
    },
    { field: 'legacy requester', next: { requester_id: '@bob:example.org' } },
    { field: 'legacy agent', next: { agent_name: 'calendar' } },
    { field: 'legacy expiration', next: { expires_at_ms: 1_760_000_001_000 } },
  ])('re-arms for a changed $field even when request_id is unchanged', async ({ first, next }) => {
    // Keep the command_id alias stable to test the arming key independently of normalization.
    const pending = {
      command_id: 'request-1',
      request_id: 'request-1',
      command: 'git status',
      cwd: '/tmp',
      requester_id: '@alice:example.org',
      agent_name: 'code',
      expires_at_ms: 1_760_000_000_000,
    };
    const controllers = first?.controller_key ? ['1', '2'].map(pairedController) : undefined;
    installBridge({ ...pending, ...first }, controllers);
    await act(async () => {
      render(<ShellApprovalView />);
    });
    const approve = screen.getByRole<HTMLButtonElement>('button', { name: /Approve once/ });
    const autoApprove = screen.getByRole<HTMLButtonElement>('button', { name: /Auto-approve/ });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect([approve.disabled, autoApprove.disabled]).toEqual([false, false]);

    mocks.status.mockResolvedValue({
      ok: true,
      value: makeSnapshot({ ...pending, ...next }, controllers),
    });
    await act(async () => {
      mocks.shellListeners.forEach((listener) => listener({ type: 'desktop-access-status' }));
    });
    const nextApprove = screen.getByRole<HTMLButtonElement>('button', { name: /Approve once/ });
    const nextAutoApprove = screen.getByRole<HTMLButtonElement>('button', {
      name: /Auto-approve/,
    });
    expect([nextApprove.disabled, nextAutoApprove.disabled]).toEqual([true, true]);
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect([nextApprove.disabled, nextAutoApprove.disabled]).toEqual([true, true]);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect([nextApprove.disabled, nextAutoApprove.disabled]).toEqual([false, false]);

    await act(async () => {
      fireEvent.click(nextApprove);
    });
    expect(mocks.decideShell).toHaveBeenCalledWith({
      commandId: 'request-1',
      ...(next.approval_id ? { approvalId: next.approval_id } : {}),
      approved: true,
    });
  });
});

it('marks every character of a trailing space/tab run, before both LF and EOF', () => {
  const tokens = tokenizeShellDisplay('echo \\ \t \nnext\\\t', { preserveNewlines: true });
  const space = { kind: 'escaped', text: '\\x20', codePoint: 'U+0020' };
  const tab = { kind: 'escaped', text: '\\t', codePoint: 'U+0009' };
  expect(tokens).toEqual({
    hasWarningEscape: true,
    tokens: [
      { kind: 'text', text: 'echo \\' },
      space,
      tab,
      space,
      { kind: 'text', text: '\nnext\\' },
      tab,
    ],
  });
});

it('keeps real newlines distinct from escaped text and counts Unicode code points, not UTF-16 units', () => {
  expect(tokenizeShellDisplay('printf "\\n"\nnext').tokens).toEqual([
    { kind: 'text', text: String.raw`printf "\n"` },
    { kind: 'escaped', text: '\\n', codePoint: 'U+000A' },
    { kind: 'text', text: 'next' },
  ]);
  expect(
    tokenizeShellDisplay('\u0378\u2028\u2029\ue000\ud800').tokens.map(({ text }) => text)
  ).toEqual(['\\u0378', '\\u2028', '\\u2029', '\\ue000', '\\ud800']);
  expect(tokenizeShellDisplay('é\u{1f680}  \n', { asciiOnly: true }).tokens).toEqual([
    { kind: 'escaped', text: '\\xe9', codePoint: 'U+00E9' },
    { kind: 'escaped', text: '\\u{1f680}', codePoint: 'U+1F680' },
    { kind: 'escaped', text: '\\x20', codePoint: 'U+0020' },
    { kind: 'escaped', text: '\\x20', codePoint: 'U+0020' },
    { kind: 'escaped', text: '\\n', codePoint: 'U+000A' },
  ]);
  expect(countShellCommandSize('x\u{1f680}\n')).toEqual({ characters: 3, lines: 2 });
});
