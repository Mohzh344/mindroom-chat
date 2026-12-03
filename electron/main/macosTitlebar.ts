import os from 'node:os';

// Matches --app-inset-top for the custom titlebar in src/index.css.
export const MACOS_TITLEBAR_HEIGHT = 36;

export type MacosTitlebarGeometry = {
  trafficLightPosition: { x: number; y: number };
  controlsLeft: number;
};

export const macosTitlebarGeometry = (darwinRelease = os.release()): MacosTitlebarGeometry => {
  const major = Number.parseInt(darwinRelease.split('.')[0] ?? '', 10);
  // Tahoe enlarged the AppKit buttons and widened the gaps between them.
  const isTahoeOrLater = Number.isFinite(major) && major >= 25;
  const buttonSize = isTahoeOrLater ? 14 : 12;
  const clusterWidth = isTahoeOrLater ? 60 : 52;
  const x = 14;
  return {
    trafficLightPosition: { x, y: (MACOS_TITLEBAR_HEIGHT - buttonSize) / 2 },
    controlsLeft: x + clusterWidth + 12,
  };
};
