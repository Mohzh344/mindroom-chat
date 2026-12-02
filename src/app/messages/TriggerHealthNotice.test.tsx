// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomProvider } from '../matrix/hooks/useRoom';
import type { TriggerHealthInfo } from '../matrix/protocol/triggerHealth';
import { roomTriggersDialogAtom } from '../navigation/roomTriggersDialog';
import { TriggerHealthNotice } from './TriggerHealthNotice';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});

afterEach(cleanup);

const ROOM_ID = '!room:example.org';
const failed: TriggerHealthInfo = {
  status: 'failed',
  triggerId: 'daily-check',
  rawBody: 'The last check failed.',
};

describe('TriggerHealthNotice', () => {
  it('shows failed detail and code immediately and reveals untrusted direction controls', () => {
    render(
      <TriggerHealthNotice
        health={{
          ...failed,
          triggerId: 'daily\u202Echeck',
          errorCode: 'time\u202Eout',
          detail: 'فشل \u202Eالطلب',
        }}
      />
    );
    expect(
      screen.getByText('Trigger failed').closest('[data-trigger-health="failed"]')
    ).not.toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('daily<U+202E>check').closest('code')).not.toBeNull();
    expect(screen.getByText('time<U+202E>out').tagName).toBe('BDI');
    expect(screen.getByText('فشل <U+202E>الطلب').getAttribute('dir')).toBe('auto');
    expect(screen.queryByText(failed.rawBody)).toBeNull();
  });

  it('uses the plain body when a failure provides no detail', () => {
    render(<TriggerHealthNotice health={failed} />);
    expect(screen.getByText(failed.rawBody).tagName).toBe('P');
  });

  it('draws a recovered notice without a detail paragraph even when there is a raw body', () => {
    render(
      <TriggerHealthNotice health={{ ...failed, status: 'recovered', rawBody: 'Check is back.' }} />
    );
    expect(
      screen
        .getByText('Trigger recovered')
        .closest('[data-trigger-health="recovered"]')
        ?.querySelector('p')
    ).toBeNull();
  });

  it('opens the correct trigger with a focus-return opener only in the current room', () => {
    const store = createStore();
    const view = (roomId: string) => (
      <JotaiProvider store={store}>
        <RoomProvider value={{ roomId: ROOM_ID } as Room}>
          <TriggerHealthNotice health={failed} roomId={roomId} />
        </RoomProvider>
      </JotaiProvider>
    );
    const { rerender } = render(view('!other:example.org'));
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('daily-check').closest('code')).not.toBeNull();

    rerender(view(ROOM_ID));
    const button = screen.getByRole('button', { name: 'View trigger daily-check' });
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
    fireEvent.click(button);
    expect(store.get(roomTriggersDialogAtom)).toEqual({
      roomId: ROOM_ID,
      triggerId: 'daily-check',
      opener: button,
    });
  });
});
