const ROOM_ACCENT_PALETTE = [
  '#4f8ff7',
  '#2aa89b',
  '#3ba66b',
  '#d99026',
  '#e06b50',
  '#d95f8c',
  '#916be0',
  '#6675e6',
] as const;

/** Deterministic accessible accent color for a room ID (legible in dark and light themes). */
export const getRoomAccentColor = (roomId: string): string => {
  let hash = 0;
  for (let i = 0; i < roomId.length; i += 1)
    hash = (Math.imul(31, hash) + roomId.charCodeAt(i)) | 0;
  return ROOM_ACCENT_PALETTE[Math.abs(hash) % ROOM_ACCENT_PALETTE.length]!;
};
