/**
 * Derive the PUA -> Unicode character mapping for a Fanqie subset font by
 * shape-matching every PUA glyph against all candidate glyphs in Source Han
 * Sans SC.
 *
 * Pipeline per PUA glyph:
 *   1. Rasterize at 32x32 and build a binary bitmap (coverage >= 0.3).
 *   2. Rank all candidate base glyphs by 32x32 Hamming distance and keep the
 *      closest 64. This is a cheap recall filter; on the current font the true
 *      match is ranked first by the coarse filter for all 362 glyphs.
 *   3. Rasterize the PUA glyph and the 64 candidates at 128x128 with
 *      anti-aliasing and compare centred coverage bitmaps in a fixed 1200x1200
 *      font-unit em box. Primary score is soft IoU:
 *        sum(min(a,b)) / sum(max(a,b))
 *      We also record cosine similarity and normalized L2 distance.
 *   4. Candidates within `equivalenceEpsilon` (0.003) of the best score are
 *      considered shape-equivalent (e.g. Latin "O" vs Greek "Ο" vs Cyrillic
 *      "О"). If more than one distinct character is shape-equivalent, the
 *      canonical character is chosen by `canonicalPriority` (ASCII printable >
 *      CJK Unified Ideographs > CJK punctuation > general punctuation/Latin-1 >
 *      full-width/Ext-A > other) and the whole equivalence set is reported.
 *   5. `margin` is the best score minus the highest score of the best
 *      shape-distinct candidate. If the best score is below `minIou` or the
 *      margin is below `minMargin`, the glyph is reported as an issue and the
 *      caller must fail instead of silently accepting the guess.
 */

import { rasterizeGlyph, type GlyphLike } from './raster';
import { isPuaCodePoint } from './fanqie';

export interface FontLike {
  characterSet: Iterable<number>;
  glyphForCodePoint(cp: number): GlyphLike & { id?: number; advanceWidth?: number };
  postscriptName?: string;
  numGlyphs?: number;
  unitsPerEm?: number;
  name?: { records?: Record<string, { en?: string }> };
}

export const MATCH_DEFAULTS = {
  coarseSize: 32,
  coarseSubsamples: 3,
  coarseThreshold: 0.3,
  topK: 64,
  fineSize: 128,
  fineSubsamples: 4,
  equivalenceEpsilon: 0.003,
  minIou: 0.85,
  minMargin: 0.03,
} as const;

export interface BuildMapOptions {
  coarseSize?: number;
  coarseSubsamples?: number;
  coarseThreshold?: number;
  topK?: number;
  fineSize?: number;
  fineSubsamples?: number;
  equivalenceEpsilon?: number;
  minIou?: number;
  minMargin?: number;
  onProgress?: (message: string) => void;
}

type ResolvedOptions = Required<Omit<BuildMapOptions, 'onProgress'>>;

function resolveOptions(options: BuildMapOptions): ResolvedOptions {
  const resolved: ResolvedOptions = {
    coarseSize: options.coarseSize ?? MATCH_DEFAULTS.coarseSize,
    coarseSubsamples: options.coarseSubsamples ?? MATCH_DEFAULTS.coarseSubsamples,
    coarseThreshold: options.coarseThreshold ?? MATCH_DEFAULTS.coarseThreshold,
    topK: options.topK ?? MATCH_DEFAULTS.topK,
    fineSize: options.fineSize ?? MATCH_DEFAULTS.fineSize,
    fineSubsamples: options.fineSubsamples ?? MATCH_DEFAULTS.fineSubsamples,
    equivalenceEpsilon: options.equivalenceEpsilon ?? MATCH_DEFAULTS.equivalenceEpsilon,
    minIou: options.minIou ?? MATCH_DEFAULTS.minIou,
    minMargin: options.minMargin ?? MATCH_DEFAULTS.minMargin,
  };
  if (!Number.isInteger(resolved.coarseSize) || resolved.coarseSize < 8) throw new Error('coarseSize must be an integer >= 8');
  if (!Number.isInteger(resolved.fineSize) || resolved.fineSize < 16) throw new Error('fineSize must be an integer >= 16');
  if (!Number.isInteger(resolved.topK) || resolved.topK < 2) throw new Error('topK must be an integer >= 2');
  for (const key of ['minIou', 'minMargin', 'equivalenceEpsilon', 'coarseThreshold'] as const) {
    const v = resolved[key];
    if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error(`${key} must be a number in [0, 1]`);
  }
  return resolved;
}

/**
 * Canonical priority for collapsing shape-equivalent characters. Lower is
 * preferred. Compatibility ideographs, radicals, compatibility forms,
 * variation selectors, control/format characters and combining marks are
 * excluded from the candidate set entirely (returns null).
 */
export function canonicalPriority(cp: number): number | null {
  if (isPuaCodePoint(cp)) return null;
  if (cp >= 0xf900 && cp <= 0xfaff) return null; // CJK compatibility ideographs
  if (cp >= 0x2e80 && cp <= 0x2fdf) return null; // CJK radicals / Kangxi radicals
  if (cp >= 0x2f800 && cp <= 0x2fa1f) return null; // CJK compatibility supplement
  if (cp >= 0xfe30 && cp <= 0xfe6f) return null; // CJK compatibility forms / small variants
  if (cp >= 0xe0100 && cp <= 0xe01ef) return null; // variation selectors supplement
  let ch: string;
  try {
    ch = String.fromCodePoint(cp);
  } catch {
    return null;
  }
  if (/[\p{C}\p{M}\p{Zl}\p{Zp}]/u.test(ch)) return null;
  if (cp <= 0x7e) return cp >= 0x20 ? 0 : null; // ASCII printable
  if (cp >= 0x4e00 && cp <= 0x9fff) return 1; // CJK Unified Ideographs
  if (cp >= 0x3000 && cp <= 0x303f) return 2; // CJK symbols and punctuation
  if (cp >= 0x2000 && cp <= 0x206f) return 3; // General punctuation
  if (cp >= 0xa0 && cp <= 0xff) return 3; // Latin-1 printable / punctuation
  if (cp >= 0xff00 && cp <= 0xffef) return 4; // Full-width forms
  if (cp >= 0x3400 && cp <= 0x4dbf) return 4; // CJK Ext A
  if (cp >= 0x20000 && cp <= 0x3ffff) return 5; // CJK Ext B+
  return 5;
}

export interface Candidate {
  candIndex: number;
  gid: number;
  cp: number;
  char: string;
  /** All kept Unicode code points using this exact base glyph (canonical first). */
  aliases: number[];
  kind: number;
  advanceWidth: number;
  glyph: GlyphLike;
  coarseBits: Uint32Array;
}

export interface FineCandidate {
  candIndex: number;
  cp: number;
  char: string;
  kind: number;
  gid: number;
  aliases: number[];
  iou: number;
  cosine: number;
  l2: number;
}

export interface EquivalenceEntry {
  char: string;
  codePoint: number;
  iou: number;
  /** Other Unicode characters mapped to this exact same base glyph. */
  sameGlyphAliases: string[];
}

export interface AlternativeEntry {
  char: string;
  codePoint: number;
  iou: number;
}

export interface GlyphMatch {
  pua: number;
  /** Lowercase hex PUA code without 0x (4 or 5 chars). */
  code: string;
  char: string;
  codePoint: number;
  kind: number;
  iou: number;
  cosine: number;
  l2: number;
  margin: number;
  /** All shape-equivalent candidates within equivalenceEpsilon of the best IoU. */
  equivalence: EquivalenceEntry[];
  /** Best shape-distinct alternatives (outside the equivalence band). */
  alternatives: AlternativeEntry[];
  /** Position of the chosen candidate in the coarse top-K pool (0 = closest). */
  coarsePoolIndex: number;
}

export type MatchIssueKind = 'low-iou' | 'low-margin';

export interface MatchIssue {
  pua: number;
  code: string;
  char: string;
  kind: MatchIssueKind;
  iou: number;
  margin: number;
  alternatives: AlternativeEntry[];
  message: string;
}

export interface BuildMapStats {
  puaCount: number;
  candidateCount: number;
  minIou: number;
  minMargin: number;
  medianMargin: number;
  minCosine: number;
  maxL2: number;
  equivalenceGroups: number;
  baseRasterMs: number;
  coarseMatchMs: number;
  fineMatchMs: number;
  totalMs: number;
}

export interface BuildMapResult {
  map: Record<string, string>;
  puaCodes: number[];
  matches: GlyphMatch[];
  issues: MatchIssue[];
  stats: BuildMapStats;
  threshold: {
    minIou: number;
    minMargin: number;
    equivalenceEpsilon: number;
    coarseSize: number;
    coarseThreshold: number;
    topK: number;
    fineSize: number;
  };
}

export function puaCodesOf(font: FontLike): number[] {
  return Array.from(font.characterSet).filter(isPuaCodePoint).sort((a, b) => a - b);
}

function bitsFromCoverage(img: Float32Array, threshold: number): Uint32Array {
  const wordCount = Math.ceil(img.length / 32);
  const bits = new Uint32Array(wordCount);
  for (let i = 0; i < img.length; i++) {
    if (img[i] >= threshold) bits[i >>> 5] |= 1 << (i & 31);
  }
  return bits;
}

let popcountTable: Uint8Array | null = null;
function getPopcountTable(): Uint8Array {
  if (!popcountTable) {
    const table = new Uint8Array(65536);
    for (let i = 1; i < 65536; i++) table[i] = table[i >>> 1] + (i & 1);
    popcountTable = table;
  }
  return popcountTable;
}

function compareCoverage(a: Float32Array, b: Float32Array, aEnergy: number): { iou: number; cosine: number; l2: number } {
  let inter = 0;
  let uni = 0;
  let dot = 0;
  let b2 = 0;
  let sq = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    inter += x < y ? x : y;
    uni += x > y ? x : y;
    dot += x * y;
    b2 += y * y;
    const d = x - y;
    sq += d * d;
  }
  const energy = aEnergy + b2;
  const iou = uni > 0 ? inter / uni : 1;
  const cosine = aEnergy > 0 && b2 > 0 ? dot / Math.sqrt(aEnergy * b2) : aEnergy === 0 && b2 === 0 ? 1 : 0;
  const l2 = energy > 0 ? Math.sqrt(sq / energy) : 0;
  return { iou, cosine, l2 };
}

function energyOf(img: Float32Array): number {
  let e = 0;
  for (let i = 0; i < img.length; i++) e += img[i] * img[i];
  return e;
}

function buildCandidates(baseFont: FontLike, opts: ResolvedOptions): Candidate[] {
  const byGid = new Map<number, number[]>();
  for (const cp of baseFont.characterSet) {
    if (canonicalPriority(cp) === null) continue;
    const glyph = baseFont.glyphForCodePoint(cp);
    const gid = glyph.id ?? 0;
    let list = byGid.get(gid);
    if (!list) {
      list = [];
      byGid.set(gid, list);
    }
    list.push(cp);
  }
  const candidates: Candidate[] = [];
  for (const [gid, cps] of byGid) {
    cps.sort((a, b) => (canonicalPriority(a) as number) - (canonicalPriority(b) as number) || a - b);
    const cp = cps[0];
    const glyph = baseFont.glyphForCodePoint(cp);
    const aliases = [...cps].sort((a, b) => (a === cp ? -1 : b === cp ? 1 : a - b));
    candidates.push({
      candIndex: candidates.length,
      gid,
      cp,
      char: String.fromCodePoint(cp),
      aliases,
      kind: canonicalPriority(cp) as number,
      advanceWidth: glyph.advanceWidth ?? 0,
      glyph,
      coarseBits: bitsFromCoverage(
        rasterizeGlyph(glyph, opts.coarseSize, undefined, opts.coarseSubsamples),
        opts.coarseThreshold,
      ),
    });
  }
  return candidates;
}

/**
 * Build the PUA -> character map for one subset font against a Source Han Sans
 * base font. Returns all matches, stats and any low-confidence issues; it does
 * not throw on low confidence so callers can write diagnostics and fail.
 */
export function buildPuaMap(font: FontLike, baseFont: FontLike, options: BuildMapOptions = {}): BuildMapResult {
  const opts = resolveOptions(options);
  const progress = options.onProgress ?? (() => {});
  const started = performance.now();
  const puaCodes = puaCodesOf(font);
  if (puaCodes.length === 0) throw new Error('Subset font cmap contains no private-use (PUA) code points');

  const baseStart = performance.now();
  const candidates = buildCandidates(baseFont, opts);
  if (candidates.length === 0) throw new Error('Base font has no usable candidate glyphs');
  const baseRasterMs = performance.now() - baseStart;
  progress(`rasterized ${candidates.length} base candidates at ${opts.coarseSize}px in ${baseRasterMs.toFixed(0)} ms`);

  const pop = getPopcountTable();
  const words = Math.ceil((opts.coarseSize * opts.coarseSize) / 32);
  const k = Math.min(opts.topK, candidates.length);
  const matches: GlyphMatch[] = [];
  const issues: MatchIssue[] = [];
  const map: Record<string, string> = {};
  let coarseMatchMs = 0;
  let fineMatchMs = 0;

  for (let pi = 0; pi < puaCodes.length; pi++) {
    const pua = puaCodes[pi];
    const code = pua.toString(16);
    const glyph = font.glyphForCodePoint(pua);

    // --- Coarse 32x32 binary Hamming filter ---
    const coarseStart = performance.now();
    const puaBits = bitsFromCoverage(
      rasterizeGlyph(glyph, opts.coarseSize, undefined, opts.coarseSubsamples),
      opts.coarseThreshold,
    );
    const top: { idx: number; d: number }[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const cw = candidates[i].coarseBits;
      let d = 0;
      for (let w = 0; w < words; w++) {
        const x = puaBits[w] ^ cw[w];
        d += pop[x & 0xffff] + pop[(x >>> 16) & 0xffff];
      }
      if (top.length < k) {
        top.push({ idx: i, d });
        if (top.length === k) top.sort((a, b) => a.d - b.d || a.idx - b.idx);
      } else if (d < top[k - 1].d || (d === top[k - 1].d && i < top[k - 1].idx)) {
        top[k - 1] = { idx: i, d };
        let j = k - 1;
        while (j > 0 && (top[j].d < top[j - 1].d || (top[j].d === top[j - 1].d && top[j].idx < top[j - 1].idx))) {
          const tmp = top[j];
          top[j] = top[j - 1];
          top[j - 1] = tmp;
          j--;
        }
      }
    }
    top.sort((a, b) => a.d - b.d || a.idx - b.idx);
    coarseMatchMs += performance.now() - coarseStart;

    // --- Fine 128x128 anti-aliased comparison ---
    const fineStart = performance.now();
    const puaImg = rasterizeGlyph(glyph, opts.fineSize, undefined, opts.fineSubsamples);
    const puaEnergy = energyOf(puaImg);
    const fine: FineCandidate[] = [];
    for (const t of top) {
      const c = candidates[t.idx];
      const cimg = rasterizeGlyph(c.glyph, opts.fineSize, undefined, opts.fineSubsamples);
      const metric = compareCoverage(puaImg, cimg, puaEnergy);
      fine.push({
        candIndex: c.candIndex,
        cp: c.cp,
        char: c.char,
        kind: c.kind,
        gid: c.gid,
        aliases: c.aliases,
        iou: metric.iou,
        cosine: metric.cosine,
        l2: metric.l2,
      });
    }
    fine.sort((a, b) => b.iou - a.iou || a.kind - b.kind || a.cp - b.cp || a.gid - b.gid);
    fineMatchMs += performance.now() - fineStart;

    const bestIou = fine[0].iou;
    const eqThreshold = bestIou - opts.equivalenceEpsilon;
    const equivalenceCands = fine.filter((f) => f.iou >= eqThreshold);
    const distinctCands = fine.filter((f) => f.iou < eqThreshold);
    // Canonical preference among shape-equivalent candidates.
    const chosen = [...equivalenceCands].sort((a, b) => a.kind - b.kind || a.cp - b.cp || a.gid - b.gid)[0];
    const nextDistinct = distinctCands[0];
    const margin = nextDistinct ? bestIou - nextDistinct.iou : 1;

    const equivalence: EquivalenceEntry[] = equivalenceCands.map((f) => ({
      char: f.char,
      codePoint: f.cp,
      iou: f.iou,
      sameGlyphAliases: f.aliases.filter((a) => a !== f.cp).map((a) => String.fromCodePoint(a)),
    }));
    const alternatives: AlternativeEntry[] = distinctCands.slice(0, 3).map((f) => ({
      char: f.char,
      codePoint: f.cp,
      iou: f.iou,
    }));
    const coarsePoolIndex = top.findIndex((t) => t.idx === chosen.candIndex);
    const match: GlyphMatch = {
      pua,
      code,
      char: chosen.char,
      codePoint: chosen.cp,
      kind: chosen.kind,
      iou: chosen.iou,
      cosine: chosen.cosine,
      l2: chosen.l2,
      margin,
      equivalence,
      alternatives,
      coarsePoolIndex,
    };
    matches.push(match);
    map[code] = chosen.char;

    if (bestIou < opts.minIou) {
      issues.push({
        pua,
        code,
        char: chosen.char,
        kind: 'low-iou',
        iou: bestIou,
        margin,
        alternatives,
        message: `best soft IoU ${bestIou.toFixed(4)} is below minIou ${opts.minIou.toFixed(4)}`,
      });
    }
    if (margin < opts.minMargin) {
      issues.push({
        pua,
        code,
        char: chosen.char,
        kind: 'low-margin',
        iou: bestIou,
        margin,
        alternatives,
        message: `margin ${margin.toFixed(4)} between equivalence group and best distinct shape (${nextDistinct?.char ?? 'n/a'}) is below minMargin ${opts.minMargin.toFixed(4)}`,
      });
    }
    if ((pi + 1) % 100 === 0) progress(`matched ${pi + 1}/${puaCodes.length} PUA glyphs`);
  }

  const marginsSorted = matches.map((m) => m.margin).sort((a, b) => a - b);
  const medianMargin = marginsSorted.length === 0
    ? 0
    : marginsSorted.length % 2 === 1
      ? marginsSorted[(marginsSorted.length - 1) / 2]
      : (marginsSorted[marginsSorted.length / 2 - 1] + marginsSorted[marginsSorted.length / 2]) / 2;
  const equivalenceGroups = matches.filter(
    (m) => m.equivalence.length > 1 || m.equivalence.some((e) => e.sameGlyphAliases.length > 0),
  ).length;
  const stats: BuildMapStats = {
    puaCount: puaCodes.length,
    candidateCount: candidates.length,
    minIou: matches.reduce((min, m) => Math.min(min, m.iou), Infinity),
    minMargin: marginsSorted[0] ?? 0,
    medianMargin,
    minCosine: matches.reduce((min, m) => Math.min(min, m.cosine), Infinity),
    maxL2: matches.reduce((max, m) => Math.max(max, m.l2), 0),
    equivalenceGroups,
    baseRasterMs,
    coarseMatchMs,
    fineMatchMs,
    totalMs: performance.now() - started,
  };
  return {
    map,
    puaCodes,
    matches,
    issues,
    stats,
    threshold: {
      minIou: opts.minIou,
      minMargin: opts.minMargin,
      equivalenceEpsilon: opts.equivalenceEpsilon,
      coarseSize: opts.coarseSize,
      coarseThreshold: opts.coarseThreshold,
      topK: opts.topK,
      fineSize: opts.fineSize,
    },
  };
}
