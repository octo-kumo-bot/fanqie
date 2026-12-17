/**
 * Small, dependency-free glyph rasterizer used to compare PUA glyph outlines
 * in the Fanqie subset font against candidate glyphs in Source Han Sans SC.
 *
 * The rasterizer takes a fontkit-style glyph path (font units, y-up), flattens
 * cubic/quadratic curves adaptively in pixel space, and fills contours with the
 * non-zero winding rule. Anti-aliasing comes from analytic horizontal coverage
 * combined with `verticalSubsamples` vertical samples per pixel row.
 *
 * Output is a size x size Float32Array of coverage values in [0, 1], row-major
 * from top-left to bottom-right. Every glyph is rendered through the same fixed
 * em-box window, so glyph position and advance/width differences are preserved
 * (important for distinguishing e.g. ASCII punctuation from full-width forms).
 */

export interface RasterBox {
  /** Left edge in font units. */
  x0: number;
  /** Bottom edge in font units (font y-up). */
  y0: number;
  /** Right edge in font units. */
  x1: number;
  /** Top edge in font units (font y-up). */
  y1: number;
}

/**
 * Fixed em-box window in font units. Source Han Sans uses a 1000 unit em; the
 * current Fanqie subset glyphs stay within x [-42, 974], y [-251, 847]. The
 * window adds a margin while preserving a 1:1 aspect ratio (1200 x 1200 units).
 */
export const DEFAULT_EM_BOX: RasterBox = { x0: -100, y0: -300, x1: 1100, y1: 900 };

export interface PathCommandLike {
  command: string;
  args: number[];
}

export interface GlyphLike {
  path?: { commands?: PathCommandLike[] };
  advanceWidth?: number;
  bbox?: { minX: number; minY: number; maxX: number; maxY: number };
}

type Edge = {
  x0: number;
  y0: number;
  dxdy: number;
  ymin: number;
  y1: number;
  dir: number;
};

/** Squared distance to the line through p0 -> p3, in pixels^2. */
function controlFlatness(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): number {
  const dx = x3 - x0;
  const dy = y3 - y0;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) {
    // Degenerate baseline (loop): measure distance to the start point.
    const e1x = x1 - x0;
    const e1y = y1 - y0;
    const e2x = x2 - x0;
    const e2y = y2 - y0;
    return Math.max(e1x * e1x + e1y * e1y, e2x * e2x + e2y * e2y);
  }
  const c1 = (x1 - x0) * dy - (y1 - y0) * dx;
  const c2 = (x2 - x0) * dy - (y2 - y0) * dx;
  const l2 = len2;
  const d1 = (c1 * c1) / l2;
  const d2 = (c2 * c2) / l2;
  return d1 > d2 ? d1 : d2;
}

/** Squared distance of the quadratic control point to the baseline p0 -> p2. */
function quadFlatness(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x0;
  const dy = y2 - y0;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) {
    const ex = x1 - x0;
    const ey = y1 - y0;
    return ex * ex + ey * ey;
  }
  const c = (x1 - x0) * dy - (y1 - y0) * dx;
  return (c * c) / len2;
}

/**
 * Rasterize one glyph into a `size * size` coverage bitmap.
 *
 * @param glyph   fontkit glyph (or compatible object exposing `path.commands`)
 * @param size    output width/height in pixels
 * @param box     em-box window in font units (default: 1200x1200 unit window)
 * @param verticalSubsamples  vertical samples per pixel row (2-8 sensible)
 */
export function rasterizeGlyph(
  glyph: GlyphLike | null | undefined,
  size: number,
  box: RasterBox = DEFAULT_EM_BOX,
  verticalSubsamples = 4,
): Float32Array {
  if (!Number.isInteger(size) || size <= 0) throw new Error(`rasterizeGlyph: invalid size ${size}`);
  if (!Number.isInteger(verticalSubsamples) || verticalSubsamples < 1) {
    throw new Error(`rasterizeGlyph: invalid verticalSubsamples ${verticalSubsamples}`);
  }
  if (!(box.x1 > box.x0) || !(box.y1 > box.y0)) throw new Error('rasterizeGlyph: invalid box');

  const out = new Float32Array(size * size);
  const commands = glyph?.path?.commands;
  if (!commands || commands.length === 0) return out;

  const sx = size / (box.x1 - box.x0);
  const sy = size / (box.y1 - box.y0);
  const toX = (x: number) => (x - box.x0) * sx;
  const toY = (y: number) => (box.y1 - y) * sy;

  // Contours in pixel space, each a flat [x0, y0, x1, y1, ...] array.
  const contours: number[][] = [];
  let contour: number[] | null = null;
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;

  const pushPx = (x: number, y: number) => {
    (contour as number[]).push(x, y);
  };
  const pushFont = (x: number, y: number) => {
    pushPx(toX(x), toY(y));
  };
  const beginContour = () => {
    if (!contour) contour = [];
    return contour;
  };
  const ensureContour = () => {
    if (!contour) {
      contour = [];
      pushPx(toX(curX), toY(curY));
    }
  };
  const flushContour = () => {
    if (contour && contour.length >= 6) {
      const n = contour.length;
      // Drop an explicit duplicate closing vertex.
      if (contour[n - 2] === contour[0] && contour[n - 1] === contour[1]) contour.length = n - 2;
      if (contour.length >= 6) contours.push(contour);
    }
    contour = null;
  };

  // Curve flattening tolerance in pixels (squared): 0.2 px.
  const TOL2 = 0.04;
  const MAX_DEPTH = 12;

  const flattenCubic = (
    x0: number, y0: number, x1: number, y1: number,
    x2: number, y2: number, x3: number, y3: number,
    depth: number,
  ): void => {
    if (depth >= MAX_DEPTH || controlFlatness(x0, y0, x1, y1, x2, y2, x3, y3) <= TOL2) {
      pushPx(x3, y3);
      return;
    }
    // de Casteljau subdivision at t = 0.5
    const x01 = (x0 + x1) * 0.5;
    const y01 = (y0 + y1) * 0.5;
    const x12 = (x1 + x2) * 0.5;
    const y12 = (y1 + y2) * 0.5;
    const x23 = (x2 + x3) * 0.5;
    const y23 = (y2 + y3) * 0.5;
    const x012 = (x01 + x12) * 0.5;
    const y012 = (y01 + y12) * 0.5;
    const x123 = (x12 + x23) * 0.5;
    const y123 = (y12 + y23) * 0.5;
    const xm = (x012 + x123) * 0.5;
    const ym = (y012 + y123) * 0.5;
    flattenCubic(x0, y0, x01, y01, x012, y012, xm, ym, depth + 1);
    flattenCubic(xm, ym, x123, y123, x23, y23, x3, y3, depth + 1);
  };

  const flattenQuad = (
    x0: number, y0: number, x1: number, y1: number,
    x2: number, y2: number, depth: number,
  ): void => {
    if (depth >= MAX_DEPTH || quadFlatness(x0, y0, x1, y1, x2, y2) <= TOL2) {
      pushPx(x2, y2);
      return;
    }
    const x01 = (x0 + x1) * 0.5;
    const y01 = (y0 + y1) * 0.5;
    const x12 = (x1 + x2) * 0.5;
    const y12 = (y1 + y2) * 0.5;
    const xm = (x01 + x12) * 0.5;
    const ym = (y01 + y12) * 0.5;
    flattenQuad(x0, y0, x01, y01, xm, ym, depth + 1);
    flattenQuad(xm, ym, x12, y12, x2, y2, depth + 1);
  };

  for (const cmd of commands) {
    const a = cmd.args ?? [];
    switch (cmd.command) {
      case 'moveTo': {
        flushContour();
        beginContour();
        curX = a[0];
        curY = a[1];
        startX = curX;
        startY = curY;
        pushFont(curX, curY);
        break;
      }
      case 'lineTo': {
        ensureContour();
        curX = a[0];
        curY = a[1];
        pushFont(curX, curY);
        break;
      }
      case 'quadraticCurveTo': {
        ensureContour();
        const qx = a[0];
        const qy = a[1];
        const x = a[2];
        const y = a[3];
        // Exact degree elevation to cubic, then flatten.
        const c1x = curX + (2 / 3) * (qx - curX);
        const c1y = curY + (2 / 3) * (qy - curY);
        const c2x = x + (2 / 3) * (qx - x);
        const c2y = y + (2 / 3) * (qy - y);
        flattenCubic(toX(curX), toY(curY), toX(c1x), toY(c1y), toX(c2x), toY(c2y), toX(x), toY(y), 0);
        curX = x;
        curY = y;
        break;
      }
      case 'bezierCurveTo': {
        ensureContour();
        const x1 = a[0];
        const y1 = a[1];
        const x2 = a[2];
        const y2 = a[3];
        const x = a[4];
        const y = a[5];
        flattenCubic(toX(curX), toY(curY), toX(x1), toY(y1), toX(x2), toY(y2), toX(x), toY(y), 0);
        curX = x;
        curY = y;
        break;
      }
      case 'closePath': {
        flushContour();
        curX = startX;
        curY = startY;
        break;
      }
      default:
        throw new Error(`rasterizeGlyph: unsupported path command "${cmd.command}"`);
    }
  }
  flushContour();
  if (contours.length === 0) return out;

  // Convert contours to non-horizontal edges. Pixel y grows downwards.
  const edges: Edge[] = [];
  for (const c of contours) {
    for (let i = 0; i < c.length; i += 2) {
      const j = (i + 2) % c.length;
      const px0 = c[i];
      const py0 = c[i + 1];
      const px1 = c[j];
      const py1 = c[j + 1];
      if (py0 === py1) continue;
      let ax = px0;
      let ay = py0;
      let bx = px1;
      let by = py1;
      let dir = 1;
      if (ay > by) {
        ax = px1;
        ay = py1;
        bx = px0;
        by = py0;
        dir = -1;
      }
      // Half-open [ymin, ymax) crossing rule; also cull off-canvas edges.
      if (by <= 0 || ay >= size) continue;
      edges.push({ x0: ax, y0: ay, dxdy: (bx - ax) / (by - ay), ymin: ay, y1: by, dir });
    }
  }
  if (edges.length === 0) return out;
  edges.sort((a, b) => a.ymin - b.ymin);

  const active: Edge[] = [];
  let nextEdge = 0;
  const rowAcc = new Float32Array(size);

  const addHorizontalSpan = (xa: number, xb: number, acc: Float32Array) => {
    if (xb <= xa) return;
    if (xa < 0) xa = 0;
    if (xb > size) xb = size;
    if (xb <= xa) return;
    let col = Math.floor(xa);
    while (col < size && col < xb) {
      const left = xa > col ? xa : col;
      const right = xb < col + 1 ? xb : col + 1;
      if (right > left) acc[col] += right - left;
      col++;
    }
  };

  const crossX: number[] = [];
  const crossDir: number[] = [];

  for (let row = 0; row < size; row++) {
    rowAcc.fill(0);
    for (let s = 0; s < verticalSubsamples; s++) {
      const y = row + (s + 0.5) / verticalSubsamples;

      // Activate edges whose ymin has been reached.
      while (nextEdge < edges.length && edges[nextEdge].ymin <= y) {
        active.push(edges[nextEdge]);
        nextEdge++;
      }

      crossX.length = 0;
      crossDir.length = 0;
      for (let k = 0; k < active.length; ) {
        const e = active[k];
        if (e.y1 <= y) {
          // Swap-remove finished edge.
          active[k] = active[active.length - 1];
          active.pop();
          continue;
        }
        crossX.push(e.x0 + (y - e.y0) * e.dxdy);
        crossDir.push(e.dir);
        k++;
      }
      const n = crossX.length;
      if (n === 0) continue;

      // Sort crossings by x (insertion sort; n is small for typographic outlines).
      for (let i = 1; i < n; i++) {
        const x = crossX[i];
        const d = crossDir[i];
        let j = i - 1;
        while (j >= 0 && crossX[j] > x) {
          crossX[j + 1] = crossX[j];
          crossDir[j + 1] = crossDir[j];
          j--;
        }
        crossX[j + 1] = x;
        crossDir[j + 1] = d;
      }

      // Non-zero winding fill between pairs of crossings where winding != 0.
      let winding = 0;
      let prevX = 0;
      for (let i = 0; i < n; i++) {
        const x = crossX[i];
        if (winding !== 0 && x > prevX) addHorizontalSpan(prevX, x, rowAcc);
        winding += crossDir[i];
        prevX = x;
      }
    }

    // Average the vertical subsamples and clamp to [0, 1].
    const inv = 1 / verticalSubsamples;
    const base = row * size;
    for (let x = 0; x < size; x++) {
      let v = rowAcc[x] * inv;
      if (v < 0) v = 0;
      else if (v > 1) v = 1;
      out[base + x] = v;
    }
  }
  return out;
}
