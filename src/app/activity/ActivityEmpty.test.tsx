// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { ActivityEmpty } from './ActivityEmpty';

afterEach(cleanup);

describe('the empty Activity page', () => {
  it('points to the list beside it, and on a phone to the menu that holds it', () => {
    render(
      <ScreenSizeProvider value={ScreenSize.Desktop}>
        <ActivityEmpty />
      </ScreenSizeProvider>
    );
    expect(screen.getByText(/beside the list/)).toBeTruthy();
    cleanup();
    render(
      <ScreenSizeProvider value={ScreenSize.Mobile}>
        <ActivityEmpty />
      </ScreenSizeProvider>
    );
    expect(screen.queryByText(/beside the list/)).toBeNull();
    expect(screen.getByText('Open the menu to pick one.')).toBeTruthy();
  });
});
