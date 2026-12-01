export const RESTART_MARKER_PREFIX = '[Response interrupted';

export const RESTART_MARKER_TEXTS: ReadonlySet<string> = new Set([
  '[Response interrupted by service restart]',
  '[Response interrupted: agent restarted to apply a config change]',
]);

export const isRestartMarkerText = (normalizedLine: string): boolean =>
  RESTART_MARKER_TEXTS.has(normalizedLine);

export const isRestartMarkerLine = (line: string): boolean => {
  const trimmed = line.trim();
  const bold = /^\*\*([\s\S]+)\*\*$/.exec(trimmed);
  return isRestartMarkerText(bold ? bold[1]!.trim() : trimmed);
};
