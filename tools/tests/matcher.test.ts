import { describe, expect, test } from 'bun:test';
import { buildPuaMap, canonicalPriority, MATCH_DEFAULTS, puaCodesOf, type FontLike } from '../lib/matcher';
import type { PathCommandLike } from '../lib/raster';

function polygon(points: Array<[number, number]>): PathCommandLike[] {
  const cmds: PathCommandLike[] = [{ command: 'moveTo', args: [points[0][0], points[0][1]] }];
  for (let i = 1; i < points.length; i++) cmds.push({ command: 'lineTo', args: [points[i][0], points[i][1]] });
  cmds.push({ command: 'closePath', args: [] });
  return cmds;
}

function makeGlyph(id: number, commands: PathCommandLike[], advanceWidth = 1000) {
  return { id, advanceWidth, path: { commands } };
}

// Three visually distinct synthetic shapes in font units.
const SQUARE = polygon([[200, 200], [650, 200], [650, 650], [500, 650], [500, 300], [200, 300]]);
const TRIANGLE = polygon([[200, 150], [700, 700], [200, 700]]);
const OCTAGON = polygon([
  [450, 200], [650, 300], [700, 500], [600, 700],
  [400, 750], [250, 650], [150, 450], [250, 250],
]);

function fakeBaseFont(): FontLike {
  const glyphs = new Map<number, ReturnType<typeof makeGlyph>>([
    [0x4f, makeGlyph(10, SQUARE)], // "O"
    [0x39f, makeGlyph(11, SQUARE)], // Greek capital omicron, same outline (homoglyph)
    [0x5b50, makeGlyph(12, TRIANGLE)], // 子
    [0x53e3, makeGlyph(13, OCTAGON)], // 口
  ]);
  return {
    characterSet: [0x4f, 0x39f, 0x5b50, 0x53e3],
    glyphForCodePoint(cp: number) {
      const g = glyphs.get(cp);
      if (!g) throw new Error(`no glyph for ${cp.toString(16)}`);
      return g;
    },
    postscriptName: 'SourceHanSansSC-Test',
  };
}

function fakePuaFont(): FontLike {
  // Slightly scaled square to mimic the small transform between subset and base.
  const scaledSquare = polygon([[205, 205], [645, 205], [645, 645], [500, 645], [500, 305], [205, 305]]);
  const glyphs = new Map<number, ReturnType<typeof makeGlyph>>([
    [0xe000, makeGlyph(1, scaledSquare)],
    [0xe001, makeGlyph(2, TRIANGLE)],
    [0xe002, makeGlyph(3, OCTAGON)],
  ]);
  return {
    characterSet: [0, 0xe000, 0xe001, 0xe002, 0xffff],
    glyphForCodePoint(cp: number) {
      const g = glyphs.get(cp);
      if (!g) throw new Error(`no PUA glyph for ${cp.toString(16)}`);
      return g;
    },
    postscriptName: 'SourceHanSansSCNormal',
  };
}

describe('canonicalPriority', () => {
  test('prefers ASCII then CJK then punctuation and excludes compat/control/PUA', () => {
    expect(canonicalPriority(0x4f)).toBe(0);
    expect(canonicalPriority(0x5b50)).toBe(1);
    expect(canonicalPriority(0x3002)).toBe(2);
    expect(canonicalPriority(0x39f)).toBe(5);
    expect(canonicalPriority(0xf900)).toBeNull(); // CJK compatibility ideograph
    expect(canonicalPriority(0x2f00)).toBeNull(); // Kangxi radical
    expect(canonicalPriority(0x301)).toBeNull(); // combining mark
    expect(canonicalPriority(0x7)).toBeNull(); // control
    expect(canonicalPriority(0xe54c)).toBeNull(); // PUA
  });
});

describe('buildPuaMap', () => {
  test('finds PUA codepoints and ignores non-PUA sentinel codes', () => {
    const codes = puaCodesOf(fakePuaFont());
    expect(codes).toEqual([0xe000, 0xe001, 0xe002]);
  });

  test('matches synthetic glyphs, resolves homoglyphs by priority, and reports equivalence', () => {
    const result = buildPuaMap(fakePuaFont(), fakeBaseFont(), { minIou: 0.8, minMargin: 0.02 });
    expect(result.puaCodes).toEqual([0xe000, 0xe001, 0xe002]);
    expect(result.map).toEqual({ e000: 'O', e001: '子', e002: '口' });
    expect(result.issues).toEqual([]);
    expect(result.matches.length).toBe(3);
    // 'O' and Greek 'Ο' share the same outline: both must be reported in the equivalence set.
    const squareMatch = result.matches.find((m) => m.code === 'e000')!;
    expect(squareMatch.char).toBe('O');
    expect(squareMatch.equivalence.map((e) => e.char).sort()).toEqual(['O', 'Ο'].sort());
    expect(squareMatch.alternatives.length).toBeGreaterThan(0);
    expect(squareMatch.iou).toBeGreaterThan(0.9);
    expect(squareMatch.margin).toBeGreaterThan(0.02);
    expect(result.stats.equivalenceGroups).toBe(1);
    // Distinct shapes must not be in the equivalence band.
    const triangleMatch = result.matches.find((m) => m.code === 'e001')!;
    expect(triangleMatch.equivalence.length).toBe(1);
    expect(triangleMatch.char).toBe('子');
  });

  test('reports low-margin issues when thresholds are stricter than actual margins', () => {
    const result = buildPuaMap(fakePuaFont(), fakeBaseFont(), { minIou: 0.99, minMargin: 0.999 });
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues.some((i) => i.kind === 'low-margin')).toBe(true);
    expect(result.issues.some((i) => i.kind === 'low-iou')).toBe(true);
    // Even when issues are present the chosen map is still returned for diagnostics.
    expect(result.map.e001).toBe('子');
  });

  test('defaults are within sane bounds', () => {
    expect(MATCH_DEFAULTS.minIou).toBeGreaterThan(0.5);
    expect(MATCH_DEFAULTS.minMargin).toBeGreaterThan(0);
    expect(MATCH_DEFAULTS.equivalenceEpsilon).toBeLessThan(MATCH_DEFAULTS.minMargin);
  });
});
