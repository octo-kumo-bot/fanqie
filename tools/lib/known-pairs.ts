/**
 * Constants and validation helpers for the Fanqie PUA map tool.
 */

import { isPuaCodePoint } from './fanqie';

export const DEFAULT_READER_URL = 'https://fanqienovel.com/reader/7246248906823205411';

/** Sentence from chapter 1 used to sanity-check decoded sample text. */
export const DEFAULT_EXPECTED_PHRASE = '俞栀子，我屮你个dog太阳的';

/** Official Source Han Sans SC release (OTF, SimplifiedChinese). */
export const BASE_FONT_RELEASE_BASE_URL =
  'https://github.com/adobe-fonts/source-han-sans/raw/release/OTF/SimplifiedChinese/';

export const SOURCE_HAN_WEIGHT_NAMES = [
  'ExtraLight',
  'Light',
  'Normal',
  'Regular',
  'Medium',
  'SemiBold',
  'Bold',
  'Heavy',
] as const;

/**
 * Ground-truth pairs for the current Fanqie PUA font, keyed by font key. They
 * are enforced whenever the tool builds or reuses the map for that exact font.
 */
export const KNOWN_PAIRS_BY_FONT_KEY: Record<string, Record<string, string>> = {
  dc027189e0ba4cd: {
    e54c: '子',
    e521: '我',
    e487: '你',
    e449: '个',
    e502: 'd',
    e408: 'o',
    e3fa: 'g',
    e542: '太',
    e4f3: '的',
  },
};

export interface KnownPairMismatch {
  code: string;
  expected: string;
  actual: string | undefined;
}

export interface KnownPairCheck {
  applicable: boolean;
  checked: number;
  mismatches: KnownPairMismatch[];
}

/** Validate known ground-truth pairs against a computed map. */
export function checkKnownPairs(
  known: Record<string, string> | undefined,
  map: Record<string, string>,
): KnownPairCheck {
  if (!known) return { applicable: false, checked: 0, mismatches: [] };
  const mismatches: KnownPairMismatch[] = [];
  let checked = 0;
  for (const code of Object.keys(known).sort()) {
    checked++;
    const actual = map[code];
    if (actual !== known[code]) mismatches.push({ code, expected: known[code], actual });
  }
  return { applicable: true, checked, mismatches };
}

/** Map a subset font postscript name (e.g. SourceHanSansSCMedium) to a base weight. */
export function baseWeightNameFromSubsetPostscript(postscriptName: string | undefined): string | null {
  if (!postscriptName) return null;
  const m = /^SourceHanSansSC-?([A-Za-z]+)$/.exec(postscriptName.trim());
  if (!m) return null;
  const wanted = m[1].toLowerCase();
  for (const name of SOURCE_HAN_WEIGHT_NAMES) {
    if (name.toLowerCase() === wanted) return name;
  }
  return null;
}

export function baseFontUrlForWeight(weightName: string): string {
  return `${BASE_FONT_RELEASE_BASE_URL}SourceHanSansSC-${weightName}.otf`;
}

export function baseFontFileNameForWeight(weightName: string): string {
  return `SourceHanSansSC-${weightName}.otf`;
}

/** Lowercase PUA hex key (4 or 5 chars) for a code point. */
export function puaHexKey(cp: number): string {
  return cp.toString(16);
}

/** Validate a map key is a canonical lowercase 4-or-5-char hex PUA code. */
export function isValidPuaKey(key: string): boolean {
  if (!/^[0-9a-f]{4,5}$/.test(key)) return false;
  const cp = Number.parseInt(key, 16);
  return isPuaCodePoint(cp) && puaHexKey(cp) === key;
}

/** True when `value` is exactly one Unicode character (code point). */
export function isSingleUnicodeCharacter(value: string): boolean {
  if (typeof value !== 'string') return false;
  const cps = Array.from(value);
  return cps.length === 1;
}
