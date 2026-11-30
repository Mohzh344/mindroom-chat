import { describe, expect, it } from 'vitest';
import { createDisplacementMap, type CornerRadii, type DisplacementMap } from './displacement';

// Reference: the original full raster, without a neutral prefill or border skipping.
const bruteForceDisplacement = (
  width: number,
  height: number,
  radius: number | CornerRadii
): DisplacementMap => {
  const ratio = Math.min(1, Math.sqrt(262144 / (width * height)), 2048 / Math.max(width, height));
  const rasterWidth = Math.max(1, Math.floor(width * ratio));
  const rasterHeight = Math.max(1, Math.floor(height * ratio));
  const data = new Uint8ClampedArray(rasterWidth * rasterHeight * 4);
  const [a, b, c, d] =
    typeof radius === 'number' ? ([radius, radius, radius, radius] as const) : radius;
  const clamped = Math.min(1, width / (a + b), width / (d + c), height / (a + d), height / (b + c));
  const [tl, tr, br, bl] = [a * clamped, b * clamped, c * clamped, d * clamped] as const;
  const bezel = Math.min(18, width / 4, height / 4, Math.max(6, tl, tr, br, bl));
  const thickness = bezel * 1.5;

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

  const scale = maximum * 2;
  for (let y = 0; y < rasterHeight; y += 1) {
    for (let x = 0; x < rasterWidth; x += 1) {
      const px = ((x + 0.5) / rasterWidth - 0.5) * width;
      const py = ((y + 0.5) / rasterHeight - 0.5) * height;
      const corner = py < 0 ? (px < 0 ? tl : tr) : px < 0 ? bl : br;
      const qx = Math.abs(px) - (width / 2 - corner);
      const qy = Math.abs(py) - (height / 2 - corner);
      const outerX = Math.max(qx, 0);
      const outerY = Math.max(qy, 0);
      const outerLength = Math.hypot(outerX, outerY);
      const distance = corner - outerLength - Math.min(Math.max(qx, qy), 0);
      let dx = 0;
      let dy = 0;
      if (distance >= 0 && distance < bezel && maximum > 0) {
        const magnitude = profile[Math.min(127, Math.round((distance / bezel) * 127))]!;
        let normalX: number;
        let normalY: number;
        if (outerLength > 0) {
          normalX = outerX / outerLength;
          normalY = outerY / outerLength;
        } else {
          const wx = Math.max(0, bezel - corner + qx) * -qy;
          const wy = Math.max(0, bezel - corner + qy) * -qx;
          const wLen = Math.hypot(wx, wy);
          normalX = wLen > 0 ? wx / wLen : Math.SQRT1_2;
          normalY = wLen > 0 ? wy / wLen : Math.SQRT1_2;
        }
        dx = -Math.sign(px) * normalX * magnitude;
        dy = -Math.sign(py) * normalY * magnitude;
      }
      const offset = (y * rasterWidth + x) * 4;
      data[offset] = Math.round(255 * (0.5 + dx / scale));
      data[offset + 1] = Math.round(255 * (0.5 + dy / scale));
      data[offset + 2] = 128;
      data[offset + 3] = 255;
    }
  }
  return { width: rasterWidth, height: rasterHeight, data, scale };
};

describe('liquid glass displacement', () => {
  const shapes: [string, number, number, number | CornerRadii][] = [
    ['square corners', 160, 80, 0],
    ['rounded corners', 240.75, 80.5, 13.25],
    ['asymmetric corners', 84, 360, [27, 2, 120, 0]],
    ['capsule', 240, 44, 9999],
    ['tiny', 0.75, 2.125, [1, 0, 0.125, 0.5]],
    ['underflow', Number.MIN_VALUE, 1, 0],
    ['oversized', 4000, 2400, 65],
    ['very wide', 9000, 16, 8],
  ];
  it.each(shapes)(
    'matches the full raster byte for byte for %s',
    (_shape, width, height, radii) => {
      const { data: expected, ...dimensions } = bruteForceDisplacement(width, height, radii);
      const { data, ...actual } = createDisplacementMap(width, height, radii)!;
      expect(actual).toEqual(dimensions);
      expect(data).toHaveLength(expected.length);
      expect(data.findIndex((byte, i) => byte !== expected[i])).toBe(-1);
    }
  );

  // Decode the SVG contract, rather than repeating the map's geometry.
  const shiftAt = (
    map: NonNullable<ReturnType<typeof createDisplacementMap>>,
    x: number,
    y: number
  ): [number, number] => {
    const offset = (y * map.width + x) * 4;
    return [
      map.scale * (map.data[offset]! / 255 - 0.5),
      map.scale * (map.data[offset + 1]! / 255 - 0.5),
    ];
  };

  it('bends all four rims inward while keeping the middle clear', () => {
    const map = createDisplacementMap(200, 100, 20)!;
    const left = shiftAt(map, 3, 50);
    const right = shiftAt(map, 196, 50);
    const top = shiftAt(map, 100, 3);
    const bottom = shiftAt(map, 100, 96);
    expect(left[0]).toBeGreaterThan(3);
    expect(right[0]).toBeLessThan(-3);
    expect(top[1]).toBeGreaterThan(3);
    expect(bottom[1]).toBeLessThan(-3);
    expect(Math.abs(left[1])).toBeLessThan(0.1);
    expect(Math.abs(top[0])).toBeLessThan(0.1);
    expect(left[0] + right[0]).toBeCloseTo(0, 1);
    expect(top[1] + bottom[1]).toBeCloseTo(0, 1);
    expect(shiftAt(map, 100, 50).every((value) => Math.abs(value) < 0.1)).toBe(true);
  });

  it('curves the lens around rounded corners without warping clipped outside pixels', () => {
    const map = createDisplacementMap(200, 100, 20)!;
    const corner = shiftAt(map, 8, 8);
    expect(corner[0]).toBeGreaterThan(2);
    expect(corner[1]).toBeCloseTo(corner[0], 1);
    expect(shiftAt(map, 0, 0).every((value) => Math.abs(value) < 0.1)).toBe(true);
  });

  it('bounds raster work for large surfaces while preserving their aspect ratio', () => {
    const map = createDisplacementMap(4000, 2000, 32)!;
    expect(map.width * map.height).toBeLessThanOrEqual(262144);
    expect(map.width / map.height).toBeCloseTo(2, 1);
    expect(map.data.length).toBe(map.width * map.height * 4);
    expect(map.data.every((value, index) => index % 4 !== 3 || value === 255)).toBe(true);
  });

  it('clamps oversized radii into a capsule with finite, symmetric displacement', () => {
    const map = createDisplacementMap(44, 44, 9999)!;
    expect(shiftAt(map, 2, 22)[0]).toBeGreaterThan(2);
    expect(shiftAt(map, 41, 22)[0]).toBeLessThan(-2);
    expect(Number.isFinite(map.scale)).toBe(true);
  });

  it('supports asymmetric per-corner radii with CSS proportional clamping', () => {
    const sheet = createDisplacementMap(200, 100, [20, 20, 0, 0])!;
    // Rounded top corners leave clipped outside pixels neutral and bend along the arc.
    expect(shiftAt(sheet, 0, 0).every((value) => Math.abs(value) < 0.1)).toBe(true);
    expect(shiftAt(sheet, 199, 0).every((value) => Math.abs(value) < 0.1)).toBe(true);
    const topLeft = shiftAt(sheet, 8, 8);
    const topRight = shiftAt(sheet, 191, 8);
    expect(topLeft[0]).toBeGreaterThan(2);
    expect(topLeft[1]).toBeCloseTo(topLeft[0], 1);
    expect(topRight[0]).toBeCloseTo(-topLeft[0], 1);
    expect(topRight[1]).toBeCloseTo(topLeft[1], 1);

    // Square bottom corners reach all the way to the corner pixels and stay symmetric.
    const bottomLeft = shiftAt(sheet, 0, 99);
    const bottomRight = shiftAt(sheet, 199, 99);
    expect(bottomLeft[0]).toBeGreaterThan(2);
    expect(bottomLeft[1]).toBeCloseTo(-bottomLeft[0], 1);
    expect(bottomRight[0]).toBeCloseTo(-bottomLeft[0], 1);
    expect(bottomRight[1]).toBeCloseTo(bottomLeft[1], 1);
    expect(shiftAt(sheet, 8, 91)[0]).toBeLessThan(topLeft[0] / 2);

    // Straight edges remain continuous and orthogonal across quadrant boundaries.
    const aboveMid = shiftAt(sheet, 3, 49);
    const belowMid = shiftAt(sheet, 3, 50);
    expect(aboveMid[0]).toBeCloseTo(belowMid[0], 1);
    expect(Math.abs(aboveMid[1])).toBeLessThan(0.1);
    expect(Math.abs(belowMid[1])).toBeLessThan(0.1);

    // Oversized asymmetric radii clamp proportionally without breaking symmetry.
    const clamped = createDisplacementMap(200, 100, [150, 150, 0, 0])!;
    expect(Number.isFinite(clamped.scale)).toBe(true);
    expect(shiftAt(clamped, 0, 0).every((value) => Math.abs(value) < 0.1)).toBe(true);
    expect(shiftAt(clamped, 0, 99)[0]).toBeGreaterThan(2);
  });

  it('smooths corner normals across the 45° diagonal when bezel exceeds corner radius', () => {
    const map = createDisplacementMap(200, 100, 0)!;
    const diagonal = shiftAt(map, 1, 1);
    expect(diagonal[0]).toBeGreaterThan(1);
    expect(diagonal[1]).toBeCloseTo(diagonal[0], 1);

    // Off-diagonal pixels inside the square corner rotate smoothly instead of stepping 90°.
    const nearLeft = shiftAt(map, 1, 2);
    const nearTop = shiftAt(map, 2, 1);
    expect(nearLeft[0]).toBeGreaterThan(nearLeft[1]);
    expect(nearLeft[1]).toBeGreaterThan(0.3);
    expect(nearTop[0]).toBeCloseTo(nearLeft[1], 1);
    expect(nearTop[1]).toBeCloseTo(nearLeft[0], 1);

    // Straight edges far from corners remain strictly orthogonal.
    expect(Math.abs(shiftAt(map, 1, 50)[1])).toBeLessThan(0.1);
    expect(Math.abs(shiftAt(map, 100, 1)[0])).toBeLessThan(0.1);
  });

  it.each([
    [0, 100],
    [100, 0],
    [-1, 100],
    [NaN, 100],
    [100, Infinity],
  ])('skips unavailable dimensions %s × %s', (width, height) => {
    expect(createDisplacementMap(width, height, 12)).toBeNull();
  });
});
