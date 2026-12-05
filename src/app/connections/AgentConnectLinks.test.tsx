// @vitest-environment jsdom
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentConnectLinkFeature, agentLinkTarget } from './AgentConnectLinks';

const mocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => false),
  openPortal: vi.fn(() => 'opened'),
  urls: ['https://app.example.org'],
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: mocks.isNativePlatform },
}));
vi.mock('../computer/useComputerApiUrl', () => ({
  useComputerApiUrls: () => ({
    urls: mocks.urls,
    discovered: false,
    pending: false,
    unavailable: false,
  }),
}));
vi.mock('./useOpenConnectionsPortal', () => ({
  useOpenConnectionsPortal: () => mocks.openPortal,
}));

const CONNECT_PATH =
  '/api/oauth/slack/authorize?connect_token=t&agent_name=mind_alice&execution_scope=user';

describe('agentLinkTarget', () => {
  const app = (path: string) => `https://app.example.org${path}`;
  const agentPath = '/api/oauth/slack/authorize?connect_token=t&execution_scope=user_agent';
  const resetPath =
    '/api/oauth/google_gmail/reset?agent_name=mind&execution_scope=user&reset_token=t';
  const backendUrl = 'https://app.example.org/';
  it.each([
    [app(CONNECT_PATH), CONNECT_PATH],
    [app(agentPath), agentPath],
    [app(resetPath), resetPath],
    [`https://other.example.org${CONNECT_PATH}`, undefined],
    [app('/api/oauth/slack/authorize?connect_token=t&execution_scope=shared'), undefined],
    [app('/api/oauth/google_gmail/reset?reset_token=t&execution_scope=shared'), undefined],
    [app('/api/oauth/slack/authorize?agent_name=mind'), undefined],
    [app('/api/oauth/slack/authorize?execution_scope=user'), undefined],
    [app('/api/oauth/slack/reset?connect_token=t&execution_scope=user'), undefined],
    [app('/api/oauth/slack/callback?code=c&execution_scope=user'), undefined],
    ['not a url', undefined],
  ])('maps %s to OAuth next=%s', (href, next) => {
    expect(agentLinkTarget(href, [backendUrl])).toEqual(next ? { backendUrl, next } : undefined);
  });
});

describe('AgentConnectLinkFeature', () => {
  let renderer: ReactTestRenderer | undefined;
  let anchor: HTMLAnchorElement;

  const render = () =>
    act(() => {
      renderer = create(<AgentConnectLinkFeature />);
    });
  const click = (init: MouseEventInit = {}, target: Element = anchor) => {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
    target.dispatchEvent(event);
    return event;
  };

  beforeEach(() => {
    mocks.isNativePlatform.mockReset().mockReturnValue(false);
    mocks.openPortal.mockReset().mockReturnValue('opened');
    mocks.urls = ['https://app.example.org'];
    anchor = document.createElement('a');
    anchor.href = `https://app.example.org${CONNECT_PATH}`;
    anchor.target = '_blank';
    anchor.innerHTML = '<span>link</span>';
    document.body.append(anchor);
  });
  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    anchor.remove();
  });

  it('opens a clicked connect link through the signed-in portal instead of the browser', () => {
    render();
    const event = click({}, anchor.querySelector('span')!);
    expect(mocks.openPortal).toHaveBeenCalledWith('https://app.example.org', {
      next: CONNECT_PATH,
    });
    expect(event.defaultPrevented).toBe(true);
  });

  it.each([
    ['/connections/', '/connections/'],
    ['/connections/#model-accounts', '/connections/#model-accounts'],
    ['/connections', '/connections/'],
    ['/connections/egress', '/connections/egress'],
    ['/connections/contacts', '/connections/contacts'],
  ])('opens %s through the signed-in portal', (path, portalPath) => {
    render();
    anchor.href = `https://app.example.org${path}`;
    expect(click().defaultPrevented).toBe(true);
    expect(mocks.openPortal).toHaveBeenCalledWith('https://app.example.org', { portalPath });
  });

  it.each([CONNECT_PATH, '/connections/#model-accounts'])(
    'leaves misleading links to %s for message confirmation',
    (path) => {
      render();
      anchor.href = `https://app.example.org${path}`;
      anchor.textContent = 'https://trusted.example';
      expect(click().defaultPrevented).toBe(false);
      expect(mocks.openPortal).not.toHaveBeenCalled();
    }
  );

  it.each([CONNECT_PATH, '/connections/'])('leaves %s to the browser when blocked', (path) => {
    mocks.openPortal.mockReturnValue('blocked');
    render();
    anchor.href = `https://app.example.org${path}`;
    expect(click().defaultPrevented).toBe(false);
    expect(mocks.openPortal).toHaveBeenCalledTimes(1);
  });

  it.each([
    { button: 1 },
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { altKey: true },
  ])('leaves %o clicks to the browser', (init) => {
    render();
    for (const path of [CONNECT_PATH, '/connections/']) {
      anchor.href = `https://app.example.org${path}`;
      expect(click(init).defaultPrevented).toBe(false);
    }
    expect(mocks.openPortal).not.toHaveBeenCalled();
  });

  it.each([
    `https://other.example.org${CONNECT_PATH}`,
    'https://other.example.org/connections/',
    'https://app.example.org/connections/?next=/api/oauth/slack/authorize',
    '/connections',
    'https://app.example.org/api/oauth/slack/authorize?connect_token=t&execution_scope=shared',
    'https://app.example.org/api/oauth/slack/reset?reset_token=t&execution_scope=shared',
    'https://app.example.org/api/oauth/slack/authorize?agent_name=mind',
  ])('leaves %s to the browser', (href) => {
    render();
    anchor.href = href;
    expect(click().defaultPrevented).toBe(false);
    expect(mocks.openPortal).not.toHaveBeenCalled();
  });

  it('follows the current backend list', () => {
    mocks.urls = [];
    render();
    expect(click().defaultPrevented).toBe(false);
    mocks.urls = ['https://app.example.org'];
    act(() => renderer!.update(<AgentConnectLinkFeature />));
    expect(click().defaultPrevented).toBe(true);
  });

  it('stays out of the native apps and stops listening when unmounted', () => {
    mocks.isNativePlatform.mockReturnValue(true);
    render();
    expect(click().defaultPrevented).toBe(false);
    act(() => renderer!.unmount());
    mocks.isNativePlatform.mockReturnValue(false);
    renderer = undefined;
    render();
    act(() => renderer!.unmount());
    renderer = undefined;
    expect(click().defaultPrevented).toBe(false);
    expect(mocks.openPortal).not.toHaveBeenCalled();
  });
});
