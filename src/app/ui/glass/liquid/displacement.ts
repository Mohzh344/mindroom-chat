export type CornerRadii = readonly [number, number, number, number];

export type DisplacementMap = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  scale: number;
};

// Express the pixel as bytes first, then fill in the platform's native word order.
const rgbaWord = (red: number, green: number): number => {
  const word = new Uint32Array(1);
  new Uint8Array(word.buffer).set([red, green, 128, 255]);
  return word[0]!;
};
const NEUTRAL_PIXEL = rgbaWord(128, 128);
const ZERO_SCALE_PIXEL = rgbaWord(0, 0);

const cleanRadius = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);

const clampCornerRadii = (
  radius: number | CornerRadii,
  width: number,
  height: number
): CornerRadii => {
  const [rawTl, rawTr, rawBr, rawBl] =
    typeof radius === 'number'
      ? [cleanRadius(radius), cleanRadius(radius), cleanRadius(radius), cleanRadius(radius)]
      : [
          cleanRadius(radius[0]),
          cleanRadius(radius[1]),
          cleanRadius(radius[2]),
          cleanRadius(radius[3]),
        ];
  // CSS Backgrounds & Borders proportional corner clamping.
  let radiusScale = 1;
  if (rawTl + rawTr > 0) radiusScale = Math.min(radiusScale, width / (rawTl + rawTr));
  if (rawBl + rawBr > 0) radiusScale = Math.min(radiusScale, width / (rawBl + rawBr));
  if (rawTl + rawBl > 0) radiusScale = Math.min(radiusScale, height / (rawTl + rawBl));
  if (rawTr + rawBr > 0) radiusScale = Math.min(radiusScale, height / (rawTr + rawBr));
  return [rawTl * radiusScale, rawTr * radiusScale, rawBr * radiusScale, rawBl * radiusScale];
};

export const createDisplacementMap = (
  width: number,
  height: number,
  radius: number | CornerRadii
): DisplacementMap | null => {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;

  const ratio = Math.min(1, Math.sqrt(262144 / (width * height)), 2048 / Math.max(width, height));
  const rasterWidth = Math.max(1, Math.floor(width * ratio));
  const rasterHeight = Math.max(1, Math.floor(height * ratio));
  const data = new Uint8ClampedArray(rasterWidth * rasterHeight * 4);
  const [tl, tr, br, bl] = clampCornerRadii(radius, width, height);
  const bezel = Math.min(18, width / 4, height / 4, Math.max(6, tl, tr, br, bl));
  const thickness = bezel * 1.5;

  // A convex squircle cross-section has a steep outer rim and a flat center.
  // Snell's law (air -> glass, index 1.5) gives the inward sample displacement.
  const profile = new Float32Array(128);
  let maximum = 0;
  for (let index = 0; index < profile.length; index += 1) {
    const inward = Math.max(0.001, index / (profile.length - 1));
    const remaining = 1 - inward;
    const height = (1 - remaining ** 4) ** 0.25;
    const slope = remaining ** 3 / Math.max(height ** 3, 0.001);
    const incident = Math.atan(slope);
    const refracted = Math.asin(Math.sin(incident) / 1.5);
    profile[index] = Math.tan(incident - refracted) * thickness * (height + 0.15);
    maximum = Math.max(maximum, profile[index]!);
  }

  // SVG samples at position + scale * (channel - 0.5), hence twice the
  // largest displacement is needed to use the complete 0..255 channel range.
  const scale = maximum * 2;
  new Uint32Array(data.buffer).fill(maximum > 0 ? NEUTRAL_PIXEL : ZERO_SCALE_PIXEL);
  if (maximum === 0) return { width: rasterWidth, height: rasterHeight, data, scale };

  const cornerMargin = Math.max(bezel, Math.max(tl, tr, br, bl));
  const bezelCols = Math.min(rasterWidth, Math.ceil((bezel / width) * rasterWidth) + 1);
  const cornerCols = Math.min(rasterWidth, Math.ceil((cornerMargin / width) * rasterWidth) + 1);
  for (let y = 0; y < rasterHeight; y += 1) {
    const py = ((y + 0.5) / rasterHeight - 0.5) * height;
    const dyEdge = height / 2 - Math.abs(py);
    const leftEnd = dyEdge < bezel ? rasterWidth : dyEdge < cornerMargin ? cornerCols : bezelCols;
    const rightStart = Math.max(leftEnd, rasterWidth - leftEnd);
    for (let x = 0; x < rasterWidth; x += 1) {
      if (x === leftEnd) x = rightStart; // The omitted interior is already neutral.
      const px = ((x + 0.5) / rasterWidth - 0.5) * width;
      const corner = py < 0 ? (px < 0 ? tl : tr) : px < 0 ? bl : br;
      const qx = Math.abs(px) - (width / 2 - corner);
      const qy = Math.abs(py) - (height / 2 - corner);
      const outerX = Math.max(qx, 0);
      const outerY = Math.max(qy, 0);
      const outerLength = Math.hypot(outerX, outerY);
      const distance = corner - outerLength - Math.min(Math.max(qx, qy), 0);
      if (!(distance >= 0 && distance < bezel)) continue;
      const magnitude = profile[Math.min(127, Math.round((distance / bezel) * 127))]!;
      let normalX: number;
      let normalY: number;
      if (outerLength > 0) {
        normalX = outerX / outerLength;
        normalY = outerY / outerLength;
      } else {
        // Smoothly rotate from orthogonal edge normals to 45° inside corners where bezel > corner.
        const wx = Math.max(0, bezel - corner + qx) * -qy;
        const wy = Math.max(0, bezel - corner + qy) * -qx;
        const wLen = Math.hypot(wx, wy);
        normalX = wLen > 0 ? wx / wLen : Math.SQRT1_2;
        normalY = wLen > 0 ? wy / wLen : Math.SQRT1_2;
      }
      const dx = -Math.sign(px) * normalX * magnitude;
      const dy = -Math.sign(py) * normalY * magnitude;
      const offset = (y * rasterWidth + x) * 4;
      data[offset] = Math.round(255 * (0.5 + dx / scale));
      data[offset + 1] = Math.round(255 * (0.5 + dy / scale));
    }
  }
  return { width: rasterWidth, height: rasterHeight, data, scale };
};
