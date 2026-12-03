// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AuthType, type IAuthData } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionUIA, ActionUIAFlowsLoader, pickUIAFlow } from './ActionUIA';

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getFallbackAuthUrl: (stage: string, session: string) =>
      `https://hs.example/fallback/${stage}?session=${session}`,
  }),
}));

// What Tuwunel answers an OIDC session that replaces its cross-signing keys (MSC4312).
const RESET_URL = 'https://hs.example/_tuwunel/oidc/account?action=org.matrix.cross_signing_reset';
const OAUTH: IAuthData = {
  session: 'oauth-session',
  flows: [{ stages: [AuthType.OAuth] }],
  params: { [AuthType.OAuth]: { url: RESET_URL } },
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([
  {
    stage: AuthType.Sso,
    authData: { session: 'sso-session' },
    url: 'https://hs.example/fallback/m.login.sso?session=sso-session',
    initialLabel: 'Continue with SSO',
    initialDescription: 'To perform this action you need to authenticate yourself by SSO login.',
    reopenLabel: 'Open SSO again',
    returnDescription: 'Sign in using your browser, then return here and click Continue.',
  },
  {
    stage: AuthType.OAuth,
    authData: OAUTH,
    url: RESET_URL,
    initialLabel: 'Open account page',
    initialDescription:
      'Your server asks you to approve this on your account page. Open it, approve, then come back here and continue.',
    reopenLabel: 'Open account page again',
    returnDescription: 'Finish approving on your account page, then click Continue.',
  },
])('guides the return from $stage and lets users reopen without submitting', (flow) => {
  const { stage, authData, url, initialLabel, initialDescription, reopenLabel, returnDescription } =
    flow;
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const action = vi.fn();
  render(
    <ActionUIA
      authData={authData}
      ongoingFlow={{ stages: [stage] }}
      action={action}
      onCancel={vi.fn()}
    />
  );

  const cancel = screen.getByRole('button', { name: 'Cancel' });
  const stageButtons = () => screen.getAllByRole('button').filter((button) => button !== cancel);
  expect(screen.getByText(initialDescription)).toBeDefined();
  const initialButton = screen.getByRole('button', { name: initialLabel });
  expect(stageButtons()).toEqual([initialButton]);
  fireEvent.click(initialButton);
  expect(open).toHaveBeenNthCalledWith(1, url, '_blank', 'noopener');

  expect(screen.getByText(returnDescription)).toBeDefined();
  expect(screen.queryByText(initialDescription)).toBeNull();
  const continueButton = screen.getByRole('button', { name: 'Continue' });
  const reopenButton = screen.getByRole('button', { name: reopenLabel });
  expect(stageButtons()).toEqual([continueButton, reopenButton]);
  expect(document.activeElement).toBe(continueButton);

  fireEvent.click(reopenButton);
  expect(open).toHaveBeenNthCalledWith(2, url, '_blank', 'noopener');
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(continueButton);
  expect(action).toHaveBeenCalledExactlyOnceWith({ session: authData.session });
  expect(open).toHaveBeenCalledTimes(2);
});

describe('m.oauth stage', () => {
  it('is a flow this client can complete', () => {
    const unsupported = vi.fn(() => null);
    const children = vi.fn(() => null);
    render(
      <ActionUIAFlowsLoader authData={OAUTH} unsupported={unsupported}>
        {children}
      </ActionUIAFlowsLoader>
    );
    expect(unsupported).not.toHaveBeenCalled();
    expect(children).toHaveBeenCalledWith({ stages: [AuthType.OAuth] });
    expect(pickUIAFlow(OAUTH.flows ?? [])).toEqual({ stages: [AuthType.OAuth] });
  });

  it('takes the unstable stage name and its params the same way', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const action = vi.fn();
    const unstable: IAuthData = {
      session: 'oauth-session',
      flows: [{ stages: ['org.matrix.cross_signing_reset'] }],
      params: { 'org.matrix.cross_signing_reset': { url: RESET_URL } },
    };
    const children = vi.fn(() => null);
    render(
      <ActionUIAFlowsLoader authData={unstable} unsupported={() => null}>
        {children}
      </ActionUIAFlowsLoader>
    );
    expect(children).toHaveBeenCalledWith({ stages: ['org.matrix.cross_signing_reset'] });
    cleanup();
    render(
      <ActionUIA
        authData={unstable}
        ongoingFlow={{ stages: ['org.matrix.cross_signing_reset'] }}
        action={action}
        onCancel={vi.fn()}
      />
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open account page' }));
    });
    expect(open).toHaveBeenCalledWith(RESET_URL, '_blank', 'noopener');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    });
    expect(action).toHaveBeenCalledWith({ session: 'oauth-session' });
  });

  it('never opens a URL from the server that is not http(s)', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    render(
      <ActionUIA
        authData={{ ...OAUTH, params: { [AuthType.OAuth]: { url: 'javascript:alert(1)' } } }}
        ongoingFlow={{ stages: [AuthType.OAuth] }}
        action={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open account page' }));
    });
    expect(open).toHaveBeenCalledWith(
      'https://hs.example/fallback/m.oauth?session=oauth-session',
      '_blank',
      'noopener'
    );
  });

  it('falls back to the fallback page when the server names no URL', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    render(
      <ActionUIA
        authData={{ ...OAUTH, params: {} }}
        ongoingFlow={{ stages: [AuthType.OAuth] }}
        action={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open account page' }));
    });
    expect(open).toHaveBeenCalledWith(
      'https://hs.example/fallback/m.oauth?session=oauth-session',
      '_blank',
      'noopener'
    );
  });
});
