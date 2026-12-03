import { expect, it } from 'vitest';
import { macosTitlebarGeometry } from './macosTitlebar';

it.each([
  ['macOS 15', '24.6.0', 12, 78],
  ['macOS 26 Tahoe', '25.5.0', 11, 86],
  ['macOS 27', '26.0.0', 11, 86],
  ['malformed release', 'invalid.5.0', 12, 78],
  ['empty release', '', 12, 78],
])('uses the expected traffic-light geometry for %s', (_name, release, y, controlsLeft) => {
  expect(macosTitlebarGeometry(release)).toEqual({
    trafficLightPosition: { x: 14, y },
    controlsLeft,
  });
});
