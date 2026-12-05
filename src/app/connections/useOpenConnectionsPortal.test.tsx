// @vitest-environment jsdom
import { act, create } from 'react-test-renderer';
import type { IOpenIDToken } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { useConnectionsHandoff, useOpenConnectionsPortal } from './useOpenConnectionsPortal';

const TOKEN: IOpenIDToken = {
  access_token: 'openid-token',
  token_type: 'Bearer',
  matrix_server_name: 'example.org',
  expires_in: 3600,
};

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  submit: vi.fn(),
  resolveToken: undefined as ((token: IOpenIDToken) => void) | undefined,
}));

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ clientRunning: true }),
}));
vi.mock('../matrix/openidAudience', () => ({
  requestAudienceOpenIdToken: () =>
    new Promise<IOpenIDToken>((resolve) => {
      mocks.resolveToken = resolve;
    }),
}));
vi.mock('./openConnections', () => ({
  openConnectionsPortal: mocks.open,
  submitConnectionsHandoff: mocks.submit,
}));

it('forwards optional destinations to the portal opener', () => {
  let openPortal: ReturnType<typeof useOpenConnectionsPortal> | undefined;
  function Harness() {
    openPortal = useOpenConnectionsPortal(false);
    return null;
  }
  act(() => {
    create(<Harness />);
  });
  const backendUrl = 'https://backend.example.org';
  const next = '/api/oauth/slack/authorize?connect_token=t';
  const portalPath = '/connections/#model-accounts';
  openPortal!(backendUrl);
  openPortal!(backendUrl, { next });
  openPortal!(backendUrl, { portalPath });
  const base = { backendUrl, getOpenIdToken: expect.any(Function) };
  expect(mocks.open.mock.calls).toEqual([[base], [{ ...base, next }], [{ ...base, portalPath }]]);
});

const handOffOnce = async (abortFirst: boolean) => {
  let handOff: ReturnType<typeof useConnectionsHandoff> | undefined;
  function Harness() {
    handOff = useConnectionsHandoff(false);
    return null;
  }
  await act(async () => {
    create(<Harness />);
  });
  const controller = new AbortController();
  const pending = handOff!('https://backend.example.org', controller.signal, '/');
  if (abortFirst) controller.abort();
  mocks.resolveToken!(TOKEN);
  await pending;
};

describe('useConnectionsHandoff', () => {
  it('submits the token once it arrives', async () => {
    mocks.submit.mockClear();
    await handOffOnce(false);
    expect(mocks.submit).toHaveBeenCalledWith('https://backend.example.org', TOKEN, '/');
  });

  it('submits nothing when aborted before the token arrives', async () => {
    mocks.submit.mockClear();
    await handOffOnce(true);
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});
