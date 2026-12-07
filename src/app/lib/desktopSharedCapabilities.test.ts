import { expect, it } from 'vitest';
import { PRIMARY_SCREEN } from './desktopAccessStatus';
import { resolveSharedDesktopCapabilities } from './desktopSharedCapabilities';

const enabled = { allowed_app_ids: [PRIMARY_SCREEN], shell_enabled: true };
const disabled = { allowed_app_ids: [], shell_enabled: false };
const turnOff = {
  mode: 'restricted',
  controllerKey: 'current',
  fullScreen: false,
  shellEnabled: false,
} as const;
const turnOn = { ...turnOff, fullScreen: true, shellEnabled: true };

it('always enables shell and full screen for Full Access, even when another controller locks them', () => {
  expect(
    resolveSharedDesktopCapabilities(disabled, { ...turnOff, mode: 'full' }, ['other'])
  ).toEqual({
    locked: true,
    fullScreen: true,
    shellEnabled: true,
  });
});

it('preserves both enabled and disabled settings when another controller has Full Access', () => {
  expect(resolveSharedDesktopCapabilities(enabled, turnOff, ['other'])).toEqual({
    locked: true,
    fullScreen: true,
    shellEnabled: true,
  });
  expect(resolveSharedDesktopCapabilities(disabled, turnOn, ['other'])).toEqual({
    locked: true,
    fullScreen: false,
    shellEnabled: false,
  });
});

it('uses draft values (or saved defaults) when there is no other Full Access consent', () => {
  expect(resolveSharedDesktopCapabilities(enabled, turnOff, ['current'])).toEqual({
    locked: false,
    fullScreen: false,
    shellEnabled: false,
  });
  expect(resolveSharedDesktopCapabilities(enabled, { controllerKey: 'current' }, [])).toEqual({
    locked: false,
    fullScreen: true,
    shellEnabled: true,
  });
});
