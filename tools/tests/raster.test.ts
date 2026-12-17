import { describe, expect, test } from 'bun:test';
import { DEFAULT_EM_BOX, rasterizeGlyph, type GlyphLike, type PathCommandLike } from '../lib/raster';

function polygon(points: Array<[number, number]>): PathCommandLike[] {
  const cmds: PathCommandLike[] = [{ command: 'moveTo', args: [points[0][0], points[0][1]] }];
  for (let i = 1; i < points.length; i++) cmds.push({ command: 'lineTo', args: [points[i][0], points[i][1]] });
  cmds.push({ command: 'closePath', args: [] });
  return cmds;
}

function glyph(commands: PathCommandLike[]): GlyphLike {
  return { path: { commands } };
}

function sumCoverage(img: Float32Array): number {
  let s = 0;
  for (let i = 0; i < img.length; i++) s += img[i];
  return s;
}

function coverageAt(img: Float32Array, size: number, x: number, y: number): number {
  return img[y * size + x];
}

const UNIT_TO_PX_32 = 32 / (DEFAULT_EM_BOX.x1 - DEFAULT_EM_BOX.x0);

describe('rasterizeGlyph', () => {
  test('empty glyph renders all zeroes', () => {
    const img = rasterizeGlyph(glyph([]), 16);
    expect(img.length).toBe(256);
    expect(sumCoverage(img)).toBe(0);
    expect(img.every((v) => v === 0)).toBe(true);
    expect(sumCoverage(rasterizeGlyph(null, 16))).toBe(0);
  });

  test('square coverage equals its area within tolerance', () => {
    const size = 32;
    const img = rasterizeGlyph(glyph(polygon([[200, 200], [600, 200], [600, 600], [200, 600]])), size);
    expect(img.every((v) => v >= 0 && v <= 1)).toBe(true);
    const expectedArea = (400 * UNIT_TO_PX_32) ** 2;
    expect(Math.abs(sumCoverage(img) - expectedArea) / expectedArea).toBeLessThan(0.02);
  });

  test('non-zero winding fills holes (opposite contour orientation)', () => {
    const size = 48;
    const cmds: PathCommandLike[] = [
      ...polygon([[200, 200], [800, 200], [800, 800], [200, 800]]),
      ...polygon([[350, 350], [350, 650], [650, 650], [650, 350]]),
    ];
    const img = rasterizeGlyph(glyph(cmds), size);
    const unit = 48 / 1200;
    const expectedArea = (600 * 600 - 300 * 300) * unit * unit;
    expect(Math.abs(sumCoverage(img) - expectedArea) / expectedArea).toBeLessThan(0.02);
    // Center of the hole (font units 450,450 -> pixel 22,18) is empty; outer band (300,300 -> 16,24) is filled.
    expect(coverageAt(img, size, 22, 18)).toBe(0);
    expect(coverageAt(img, size, 16, 24)).toBeGreaterThan(0.9);
  });

  test('cubic bezier circle area and position are correct', () => {
    const size = 64;
    const cx = 550;
    const cy = 300;
    const r = 200;
    const k = 0.5522847498 * r;
    const cmds: PathCommandLike[] = [
      { command: 'moveTo', args: [cx + r, cy] },
      { command: 'bezierCurveTo', args: [cx + r, cy + k, cx + k, cy + r, cx, cy + r] },
      { command: 'bezierCurveTo', args: [cx - k, cy + r, cx - r, cy + k, cx - r, cy] },
      { command: 'bezierCurveTo', args: [cx - r, cy - k, cx - k, cy - r, cx, cy - r] },
      { command: 'bezierCurveTo', args: [cx + k, cy - r, cx + r, cy - k, cx + r, cy] },
      { command: 'closePath', args: [] },
    ];
    const img = rasterizeGlyph(glyph(cmds), size);
    const unit = size / 1200;
    const expectedArea = Math.PI * r * r * unit * unit;
    expect(Math.abs(sumCoverage(img) - expectedArea) / expectedArea).toBeLessThan(0.02);
    // Centre coverage is full.
    const px = Math.floor((cx - DEFAULT_EM_BOX.x0) * unit);
    const py = Math.floor((DEFAULT_EM_BOX.y1 - cy) * unit);
    expect(coverageAt(img, size, px, py)).toBeGreaterThan(0.95);
    // Nothing rendered far outside the circle bounds (also catches coordinate double-transforms).
    let minX = size;
    let maxX = -1;
    let minY = size;
    let maxY = -1;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (img[y * size + x] > 0.01) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    const expectedMinX = Math.floor((cx - r - DEFAULT_EM_BOX.x0) * unit) - 1;
    const expectedMaxX = Math.ceil((cx + r - DEFAULT_EM_BOX.x0) * unit) + 1;
    const expectedMinY = Math.floor((DEFAULT_EM_BOX.y1 - (cy + r)) * unit) - 1;
    const expectedMaxY = Math.ceil((DEFAULT_EM_BOX.y1 - (cy - r)) * unit) + 1;
    expect(minX).toBeGreaterThanOrEqual(expectedMinX);
    expect(maxX).toBeLessThanOrEqual(expectedMaxX);
    expect(minY).toBeGreaterThanOrEqual(expectedMinY);
    expect(maxY).toBeLessThanOrEqual(expectedMaxY);
  });

  test('quadratic curves are supported and stay inside their bounds', () => {
    const size = 40;
    const cmds: PathCommandLike[] = [
      { command: 'moveTo', args: [200, 200] },
      { command: 'quadraticCurveTo', args: [500, 800, 800, 200] },
      { command: 'lineTo', args: [200, 200] },
      { command: 'closePath', args: [] },
    ];
    const img = rasterizeGlyph(glyph(cmds), size);
    // Area of a smooth parabola segment = 2/3 * base * height = 2/3 * 600 * 300.
    const unit = size / 1200;
    const expectedArea = ((2 / 3) * 600 * 300) * unit * unit;
    expect(Math.abs(sumCoverage(img) - expectedArea) / expectedArea).toBeLessThan(0.03);
    expect(coverageAt(img, size, 20, 36)).toBe(0); // far below the shape
  });

  test('rejects invalid sizes and unsupported commands', () => {
    expect(() => rasterizeGlyph(glyph([]), 0)).toThrow();
    expect(() => rasterizeGlyph(glyph([{ command: 'bogus', args: [] }]), 8)).toThrow(/unsupported path command/);
  });
});
