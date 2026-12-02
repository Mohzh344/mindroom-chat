type Point = { x: number; y: number };
type Rect = Point & { width: number; height: number };

export const isPointInsidePill = ({ x, y }: Point, rect: Rect): boolean => {
  const r = Math.min(rect.width, rect.height) / 2;
  const cx = Math.max(rect.x + r, Math.min(x, rect.x + rect.width - r));
  const cy = Math.max(rect.y + r, Math.min(y, rect.y + rect.height - r));
  return r > 0 && (x - cx) ** 2 + (y - cy) ** 2 <= r ** 2;
};

export const shadowPadding = (platform: NodeJS.Platform) =>
  platform === 'darwin'
    ? { top: 8, right: 12, bottom: 14, left: 12 }
    : { top: 0, right: 0, bottom: 0, left: 0 };
