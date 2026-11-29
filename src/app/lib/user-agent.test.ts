import { afterEach, expect, it, vi } from 'vitest';
import { isIOS, isMacOS, mobileOrTablet } from './user-agent';

const MAC_SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  { device: 'a desktop Mac', maxTouchPoints: 0, mobile: false },
  { device: 'an iPad in desktop mode', maxTouchPoints: 5, mobile: true },
])('distinguishes $device with a Mac Safari user agent', ({ maxTouchPoints, mobile }) => {
  vi.stubGlobal('navigator', { userAgent: MAC_SAFARI_UA, platform: 'MacIntel', maxTouchPoints });
  expect(isIOS()).toBe(mobile);
  expect(isMacOS()).toBe(!mobile);
  expect(mobileOrTablet()).toBe(mobile);
});
