#!/usr/bin/env bun
/**
 * tools/build-pua-map.ts
 *
 * Builds (or refreshes) the Fanqie reader PUA-font decoding map in
 * src/upstream/pua-map.json. The mapping is derived independently from glyph
 * shapes: every private-use glyph in the subset WOFF2 is compared against all
 * candidate glyphs in Source Han Sans SC Normal (fontkit + a small built-in
 * rasterizer, shape matching by soft-IoU). No Python, external service or
 * third-party decoding data is involved.
 *
 * HOW TO REGENERATE WHEN THE SITE FONT CHANGES
 *   1. From the project root run:  bun run tools/build-pua-map.ts
 *      (dependencies are declared in tools/package.json; install once with
 *       `cd tools && bun install` if tools/node_modules is absent.)
 *   2. The tool fetches the sample reader page
 *      https://fanqienovel.com/reader/7246248906823205411 (or `--url <page>`),
 *      parses the @font-face CSS from that page, derives the font key from the
 *      regular weight-400 WOFF2 URL filename, downloads/caches the font under
 *      tools/.cache/fonts/, matches its PUA glyphs against Source Han Sans SC
 *      (cached under tools/.cache/base/), and merges/replaces that font key's
 *      entry in src/upstream/pua-map.json while keeping other font entries.
 *   3. If the site serves a new font file, the new filename produces a new
 *      font key and a new entry is added automatically. If the same URL's
 *      contents change, rerun with `--refresh --force` to re-download and
 *      rebuild. `--check-weights` additionally verifies that the weight 500/700
 *      variants map to the same characters (matching against the corresponding
 *      Source Han Sans weight). `--help` lists all options.
 *   4. The run validates all 9 known ground-truth pairs for the current font,
 *      decodes the sample chapter and checks that no PUA remains and that the
 *      text is coherent (including the expected chapter-1 sentence), and exits
 *      non-zero on any low-confidence/ambiguous glyph, mismatch or failure.
 *      A detailed JSON report is written to tools/.cache/reports/<fontKey>.json
 *      (or `--report <path>`), and the decoded chapter preview to
 *      tools/.cache/decoded/<fontKey>.txt. Nothing in src/ is overwritten on a
 *      failed run.
 */

import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fontkit from 'fontkit';

import {
  assertOtfMagic,
  assertWoff2Magic,
  decodePuaText,
  discoverReaderFonts,
  extractReaderContent,
  fontKeyFromUrl,
  isPuaCodePoint,
  textScriptStats,
  type ReaderFontDiscovery,
} from './lib/fanqie';
import {
  buildPuaMap,
  MATCH_DEFAULTS,
  puaCodesOf,
  type BuildMapResult,
  type BuildMapStats,
  type FontLike,
  type GlyphMatch,
  type MatchIssue,
} from './lib/matcher';
import {
  baseFontFileNameForWeight,
  baseFontUrlForWeight,
  baseWeightNameFromSubsetPostscript,
  checkKnownPairs,
  DEFAULT_EXPECTED_PHRASE,
  DEFAULT_READER_URL,
  isValidPuaKey,
  isSingleUnicodeCharacter,
  KNOWN_PAIRS_BY_FONT_KEY,
  type KnownPairCheck,
} from './lib/known-pairs';

const TOOLS_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(TOOLS_DIR, '..');
const CACHE_DIR = join(TOOLS_DIR, '.cache');
const PAGES_DIR = join(CACHE_DIR, 'pages');
const FONTS_DIR = join(CACHE_DIR, 'fonts');
const BASE_DIR = join(CACHE_DIR, 'base');
const REPORTS_DIR = join(CACHE_DIR, 'reports');
const DECODED_DIR = join(CACHE_DIR, 'decoded');
const MAP_FILE = join(PROJECT_ROOT, 'src', 'upstream', 'pua-map.json');

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const USAGE = `Usage: bun run tools/build-pua-map.ts [options]

Builds the Fanqie reader PUA glyph map and updates src/upstream/pua-map.json.

Options:
  --url <readerUrl>      Reader page to inspect for the @font-face CSS
                         (default: ${DEFAULT_READER_URL})
  --page-file <path>     Use a local reader HTML file instead of fetching --url
  --offline              Do not use the network; require cached page/fonts
  --refresh              Ignore cached page/font downloads and re-download them
  --force                Recompute the mapping even if a valid entry exists
  --min-iou <n>          Minimum soft-IoU for the best match (default ${MATCH_DEFAULTS.minIou})
  --min-margin <n>       Minimum margin vs the best distinct shape (default ${MATCH_DEFAULTS.minMargin})
  --check-weights        Also shape-match weight 500/700 variants and require the
                         same PUA -> character mapping
  --skip-page-check      Skip decoding/sanity-checking chapter paragraphs
  --report <path>        Write the JSON report to this path
                         (default: tools/.cache/reports/<fontKey>.json)
  -h, --help             Show this help

Exit code is non-zero if the page/font cannot be processed, any known pair
fails, any glyph is below the confidence thresholds, the chapter decode fails,
or a requested weight check fails. The map file is only updated on success.`;

type PageSource = 'network' | 'cache' | 'file';

interface CliOptions {
  help: boolean;
  url: string;
  pageFile?: string;
  offline: boolean;
  refresh: boolean;
  force: boolean;
  report?: string;
  minIou: number;
  minMargin: number;
  checkWeights: boolean;
  skipPageCheck: boolean;
}

interface MapEntry {
  url: string;
  generatedAt: string;
  glyphCount: number;
  map: Record<string, string>;
}

interface MapState {
  version: 1;
  fonts: Record<string, MapEntry>;
}

function log(message: string): void {
  console.log(`[build-pua-map] ${message}`);
}

function warn(message: string, warnings?: string[]): void {
  if (warnings) warnings.push(message);
  console.warn(`[build-pua-map] WARNING: ${message}`);
}

function errorLine(message: string): void {
  console.error(`[build-pua-map] ERROR: ${message}`);
}

function parseThreshold(name: 'minIou' | 'minMargin', raw: string | undefined): number {
  const fallback = name === 'minIou' ? MATCH_DEFAULTS.minIou : MATCH_DEFAULTS.minMargin;
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new Error(`--${name === 'minIou' ? 'min-iou' : 'min-margin'} must be a number in [0, 1]`);
  }
  return n;
}

function parseCli(argv: string[]): CliOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        url: { type: 'string' },
        'page-file': { type: 'string' },
        offline: { type: 'boolean', default: false },
        refresh: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        report: { type: 'string' },
        'min-iou': { type: 'string' },
        'min-margin': { type: 'string' },
        'check-weights': { type: 'boolean', default: false },
        'skip-page-check': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    throw new Error(`${(err as Error).message}\n\n${USAGE}`);
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  if (values.help) {
    return {
      help: true,
      url: DEFAULT_READER_URL,
      offline: false,
      refresh: false,
      force: false,
      minIou: MATCH_DEFAULTS.minIou,
      minMargin: MATCH_DEFAULTS.minMargin,
      checkWeights: false,
      skipPageCheck: false,
    };
  }
  if (values.url && values['page-file']) throw new Error('Cannot combine --url and --page-file');
  if (values.offline && values.refresh) throw new Error('Cannot combine --offline and --refresh');
  const url = typeof values.url === 'string' ? values.url : DEFAULT_READER_URL;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('not http(s)');
  } catch {
    throw new Error(`Invalid --url value: ${url}`);
  }
  return {
    help: false,
    url,
    pageFile: typeof values['page-file'] === 'string' ? values['page-file'] : undefined,
    offline: Boolean(values.offline),
    refresh: Boolean(values.refresh),
    force: Boolean(values.force),
    report: typeof values.report === 'string' ? values.report : undefined,
    minIou: parseThreshold('minIou', typeof values['min-iou'] === 'string' ? values['min-iou'] : undefined),
    minMargin: parseThreshold('minMargin', typeof values['min-margin'] === 'string' ? values['min-margin'] : undefined),
    checkWeights: Boolean(values['check-weights']),
    skipPageCheck: Boolean(values['skip-page-check']),
  };
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function atomicWrite(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

async function fetchBytes(url: string, timeoutMs: number, attempts = 2): Promise<Uint8Array> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': USER_AGENT, accept: '*/*' },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
        if (res.status >= 500 || res.status === 429 || res.status === 408) {
          lastErr = err;
          continue;
        }
        throw err;
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length === 0) throw new Error(`Empty response body for ${url}`);
      return buf;
    } catch (err) {
      lastErr = err;
    }
  }
  const message = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(`Request failed for ${url}: ${message}`);
}

interface PageAcquisition {
  html: string;
  source: PageSource;
  /** The page URL used for expected-phrase checks (undefined for local files without --url). */
  effectiveUrl: string | undefined;
}

async function acquirePage(cli: CliOptions, warnings: string[]): Promise<PageAcquisition> {
  if (cli.pageFile) {
    const filePath = resolve(process.cwd(), cli.pageFile);
    if (!existsSync(filePath)) throw new Error(`--page-file not found: ${filePath}`);
    const html = readFileSync(filePath, 'utf8');
    log(`using local reader page ${filePath}`);
    return { html, source: 'file', effectiveUrl: undefined };
  }
  const pageUrl = cli.url;
  const cachePath = join(PAGES_DIR, `${sha256Hex(pageUrl).slice(0, 16)}.html`);
  if (!cli.offline) {
    try {
      const bytes = await fetchBytes(pageUrl, 30000, 2);
      const html = new TextDecoder('utf-8').decode(bytes);
      atomicWrite(cachePath, html);
      log(`fetched reader page ${pageUrl}`);
      return { html, source: 'network', effectiveUrl: pageUrl };
    } catch (err) {
      if (existsSync(cachePath)) {
        warn(`failed to fetch reader page (${(err as Error).message}); using cached page ${cachePath}`, warnings);
        return { html: readFileSync(cachePath, 'utf8'), source: 'cache', effectiveUrl: pageUrl };
      }
      throw new Error(`Failed to fetch reader page ${pageUrl}: ${(err as Error).message}`);
    }
  }
  if (!existsSync(cachePath)) throw new Error(`Offline mode: no cached reader page for ${pageUrl} at ${cachePath}`);
  log(`offline: using cached reader page ${cachePath}`);
  return { html: readFileSync(cachePath, 'utf8'), source: 'cache', effectiveUrl: pageUrl };
}

interface AcquireFontOptions {
  cacheDir: string;
  offline: boolean;
  refresh: boolean;
  kind: 'woff2' | 'otf';
  label: string;
}

async function acquireFontFile(
  url: string,
  opts: AcquireFontOptions,
  warnings: string[],
): Promise<{ path: string; fromCache: boolean }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid ${opts.label} URL: ${url}`);
  }
  const baseName = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() ?? '');
  if (!baseName || !/^[A-Za-z0-9._-]+$/.test(baseName)) {
    throw new Error(`Unsupported ${opts.label} URL filename: ${url}`);
  }
  const path = join(opts.cacheDir, baseName);
  const validateMagics = (data: Uint8Array): void => {
    if (opts.kind === 'woff2') assertWoff2Magic(data, opts.label);
    else assertOtfMagic(data, opts.label);
  };
  if (!opts.refresh && existsSync(path)) {
    const cached = readFileSync(path);
    try {
      if (cached.length > 100) {
        validateMagics(cached);
        return { path, fromCache: true };
      }
    } catch {
      // fall through to invalid-cache handling
    }
    if (opts.offline) throw new Error(`Offline mode: cached ${opts.label} at ${path} is invalid`);
    warn(`cached ${opts.label} at ${path} is invalid; re-downloading`, warnings);
  }
  if (opts.offline) throw new Error(`Offline mode: ${opts.label} is not cached at ${path}`);
  log(`downloading ${opts.label}: ${url}`);
  const bytes = await fetchBytes(url, 90000, 2);
  validateMagics(bytes);
  atomicWrite(path, bytes);
  return { path, fromCache: false };
}

function loadFontkitFont(path: string, label: string): FontLike {
  try {
    return fontkit.create(readFileSync(path)) as unknown as FontLike;
  } catch (err) {
    throw new Error(`Failed to parse ${label} at ${path}: ${(err as Error).message}`);
  }
}

function fontVersion(font: any): string | undefined {
  const records = font?.name?.records;
  const v = records?.version;
  if (!v) return undefined;
  return v.en ?? v['0-0'];
}

function validateBaseFont(font: any, label: string): void {
  if (!font || !font.characterSet || typeof font.glyphForCodePoint !== 'function') {
    throw new Error(`${label} is not a usable font`);
  }
  const ps = font.postscriptName ?? '';
  if (!String(ps).startsWith('SourceHanSansSC')) {
    throw new Error(`${label} is not Source Han Sans SC (postscriptName=${JSON.stringify(ps)})`);
  }
  if (font.unitsPerEm !== 1000) {
    throw new Error(`${label} has unexpected unitsPerEm=${JSON.stringify(font.unitsPerEm)} (expected 1000)`);
  }
  if ((font.numGlyphs ?? 0) < 40000) {
    throw new Error(`${label} has unexpectedly few glyphs (${font.numGlyphs}); expected the full Source Han Sans SC OTF`);
  }
}

function readMapState(path: string): MapState {
  if (!existsSync(path)) return { version: 1, fonts: {} };
  let parsed: any;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`Existing ${path} is not valid JSON: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Existing ${path} must contain a JSON object`);
  }
  if (parsed.version !== 1) {
    throw new Error(`Existing ${path} has unsupported version ${JSON.stringify(parsed.version)} (expected 1)`);
  }
  if (!parsed.fonts || typeof parsed.fonts !== 'object' || Array.isArray(parsed.fonts)) {
    throw new Error(`Existing ${path} has an invalid "fonts" field`);
  }
  return parsed as MapState;
}

function validateEntryBasics(entry: any, puaCodes: number[]): { errors: string[]; map: Record<string, string> } {
  const errors: string[] = [];
  const map: Record<string, string> = entry && typeof entry.map === 'object' && !Array.isArray(entry.map) ? entry.map : {};
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { errors: ['entry is not an object'], map: {} };
  }
  if (typeof entry.url !== 'string' || !/^https?:\/\//i.test(entry.url)) errors.push('url is missing or not an http(s) URL');
  if (typeof entry.generatedAt !== 'string' || Number.isNaN(Date.parse(entry.generatedAt))) {
    errors.push('generatedAt is not a valid ISO timestamp');
  }
  if (entry.glyphCount !== puaCodes.length) {
    errors.push(`glyphCount ${JSON.stringify(entry.glyphCount)} != current font PUA count ${puaCodes.length}`);
  }
  if (!entry.map || typeof entry.map !== 'object' || Array.isArray(entry.map)) {
    errors.push('map is not an object');
    return { errors, map: {} };
  }
  const keys = Object.keys(entry.map);
  const expected = new Set(puaCodes.map((cp) => cp.toString(16)));
  if (keys.length !== puaCodes.length) {
    errors.push(`map has ${keys.length} entries but the font has ${puaCodes.length} PUA code points`);
  }
  for (const k of keys) {
    if (!isValidPuaKey(k)) errors.push(`map key ${JSON.stringify(k)} is not a canonical lowercase 4/5-char PUA hex code`);
    else if (!expected.has(k)) errors.push(`map key ${k} is not in the current font's PUA cmap`);
    const v = entry.map[k];
    if (!isSingleUnicodeCharacter(v)) {
      errors.push(`map[${k}] is not a single Unicode character`);
    } else if (isPuaCodePoint((Array.from(v)[0] as string).codePointAt(0) as number)) {
      errors.push(`map[${k}] maps to a private-use character`);
    }
  }
  for (const k of expected) {
    if (!(k in entry.map)) errors.push(`map is missing PUA code ${k}`);
  }
  return { errors, map };
}

function sortedMapFrom(codes: number[], map: Record<string, string>): Record<string, string> {
  const sorted: Record<string, string> = {};
  for (const cp of [...codes].sort((a, b) => a - b)) {
    const code = cp.toString(16);
    const ch = map[code];
    if (typeof ch !== 'string') throw new Error(`Internal error: missing mapping for ${code}`);
    sorted[code] = ch;
  }
  return sorted;
}

interface PageDecodeReport {
  skipped: boolean;
  pageSource: PageSource | null;
  pageUrl: string | null;
  title: string | null;
  paragraphCount: number;
  characterCount: number;
  puaReplaced: number;
  distinctPuaInPage: number;
  missingPuaCodes: string[];
  leftoverPua: boolean;
  hanCharacters: number;
  asciiAlphanumeric: number;
  visibleCharacters: number;
  hanRatio: number;
  expectedPhrase: string | null;
  expectedPhraseFound: boolean | null;
  firstParagraph: string | null;
  previewPath: string | null;
  errors: string[];
}

function decodeAndValidatePage(
  html: string,
  map: Record<string, string>,
  fontKey: string,
  pageSource: PageSource,
  pageUrl: string | undefined,
  skip: boolean,
  warnings: string[],
): PageDecodeReport {
  const base: PageDecodeReport = {
    skipped: skip,
    pageSource,
    pageUrl: pageUrl ?? null,
    title: null,
    paragraphCount: 0,
    characterCount: 0,
    puaReplaced: 0,
    distinctPuaInPage: 0,
    missingPuaCodes: [],
    leftoverPua: false,
    hanCharacters: 0,
    asciiAlphanumeric: 0,
    visibleCharacters: 0,
    hanRatio: 0,
    expectedPhrase: null,
    expectedPhraseFound: null,
    firstParagraph: null,
    previewPath: null,
    errors: [],
  };
  if (skip) {
    warn('--skip-page-check: chapter decode validation skipped', warnings);
    base.errors.push('skipped by --skip-page-check');
    return base;
  }
  const content = extractReaderContent(html);
  base.title = content.title;
  base.paragraphCount = content.paragraphs.length;
  if (content.paragraphs.length === 0) {
    base.errors.push('could not extract reader paragraphs (muye-reader-content / <p> markup not found)');
    return base;
  }
  const rawText = content.paragraphs.join('\n');
  const distinct = new Set<string>();
  for (const m of rawText.matchAll(/\p{Co}/gu)) {
    distinct.add((m[0].codePointAt(0) as number).toString(16));
  }
  base.distinctPuaInPage = distinct.size;
  const decoded = decodePuaText(rawText, map);
  base.characterCount = decoded.text.length;
  base.puaReplaced = decoded.replaced;
  base.missingPuaCodes = decoded.missing;
  base.leftoverPua = decoded.leftoverPua;
  if (decoded.missing.length > 0) {
    base.errors.push(
      `page contains ${decoded.missing.length} PUA code(s) not covered by the map: ${decoded.missing.slice(0, 12).join(', ')}${decoded.missing.length > 12 ? ', ...' : ''}`,
    );
  }
  if (decoded.leftoverPua) base.errors.push('decoded chapter text still contains private-use characters');
  if (decoded.text.includes('\ufffd')) base.errors.push('decoded chapter text contains U+FFFD replacement characters');
  const stats = textScriptStats(decoded.text);
  base.hanCharacters = stats.han;
  base.asciiAlphanumeric = stats.ascii;
  base.visibleCharacters = stats.visible;
  base.hanRatio = stats.visible > 0 ? stats.han / stats.visible : 0;
  if (stats.han < 20) base.errors.push(`decoded chapter text has too few Han characters (${stats.han})`);
  if (base.hanRatio < 0.5) base.errors.push(`decoded Han character ratio ${base.hanRatio.toFixed(3)} is implausibly low`);
  if (pageUrl === DEFAULT_READER_URL) {
    base.expectedPhrase = DEFAULT_EXPECTED_PHRASE;
    base.expectedPhraseFound = decoded.text.includes(DEFAULT_EXPECTED_PHRASE);
    if (!base.expectedPhraseFound) {
      base.errors.push(`expected phrase ${JSON.stringify(DEFAULT_EXPECTED_PHRASE)} was not found in the decoded chapter text`);
    }
  }
  const previewPath = join(DECODED_DIR, `${fontKey}.txt`);
  atomicWrite(previewPath, decoded.text + '\n');
  base.previewPath = previewPath;
  base.firstParagraph = content.paragraphs.length > 0 ? decoded.text.split('\n')[0] : null;
  return base;
}

interface WeightCheckResult {
  weight: number;
  url: string;
  fontKey: string;
  postscriptName: string | null;
  version: string | null;
  puaCount: number;
  cmapMatchesPrimary: boolean;
  baseFontWeight: string | null;
  baseFontFileName: string | null;
  mappingMatchesPrimary: boolean | null;
  mappingsCompared: number;
  mismatches: Array<{ code: string; primary: string | undefined; weight: string | undefined }>;
  minIou: number | null;
  minMargin: number | null;
  issues: MatchIssue[];
  errors: string[];
}

async function runWeightChecks(
  discovery: ReaderFontDiscovery,
  primaryPuaCodes: number[],
  primaryMap: Record<string, string>,
  cli: CliOptions,
  warnings: string[],
): Promise<{ checks: WeightCheckResult[]; errors: string[] }> {
  const checks: WeightCheckResult[] = [];
  const errors: string[] = [];
  const primary = discovery.primary;
  const sorted = [...discovery.weights.values()].sort((a, b) => a.weight - b.weight);
  log(`checking ${sorted.length} font weight variant(s): ${sorted.map((w) => `${w.weight} (${w.key})`).join(', ')}`);
  for (const w of sorted) {
    if (w.weight === primary.weight && w.url === primary.url) continue;
    const result: WeightCheckResult = {
      weight: w.weight,
      url: w.url,
      fontKey: w.key,
      postscriptName: null,
      version: null,
      puaCount: 0,
      cmapMatchesPrimary: false,
      baseFontWeight: null,
      baseFontFileName: null,
      mappingMatchesPrimary: null,
      mappingsCompared: 0,
      mismatches: [],
      minIou: null,
      minMargin: null,
      issues: [],
      errors: [],
    };
    const fail = (msg: string) => {
      result.errors.push(msg);
      errors.push(`weight ${w.weight}: ${msg}`);
    };
    try {
      if (w.key !== primary.key) {
        fail(`font key "${w.key}" differs from primary font key "${primary.key}"`);
      }
      const acquired = await acquireFontFile(
        w.url,
        { cacheDir: FONTS_DIR, offline: cli.offline, refresh: cli.refresh, kind: 'woff2', label: `weight ${w.weight} subset font` },
        warnings,
      );
      const font = loadFontkitFont(acquired.path, `weight ${w.weight} subset font`) as any;
      result.postscriptName = font.postscriptName ?? null;
      result.version = fontVersion(font) ?? null;
      const codes = puaCodesOf(font);
      result.puaCount = codes.length;
      result.cmapMatchesPrimary = codes.length === primaryPuaCodes.length && codes.every((c, i) => c === primaryPuaCodes[i]);
      if (!result.cmapMatchesPrimary) {
        fail(`PUA cmap code set (${codes.length} codes) differs from the primary font (${primaryPuaCodes.length} codes)`);
      }
      let weightName = baseWeightNameFromSubsetPostscript(font.postscriptName);
      if (!weightName) {
        const byCssWeight: Record<number, string> = { 400: 'Normal', 500: 'Medium', 700: 'Bold' };
        weightName = byCssWeight[w.weight] ?? null;
        if (weightName) warn(`weight ${w.weight}: unknown postscriptName ${JSON.stringify(font.postscriptName)}; assuming Source Han Sans ${weightName} base`, warnings);
      }
      result.baseFontWeight = weightName;
      if (!weightName) {
        fail(`cannot determine matching Source Han Sans weight for postscriptName ${JSON.stringify(font.postscriptName)}`);
        checks.push(result);
        continue;
      }
      const baseFileName = baseFontFileNameForWeight(weightName);
      result.baseFontFileName = baseFileName;
      const baseAcquired = await acquireFontFile(
        baseFontUrlForWeight(weightName),
        { cacheDir: BASE_DIR, offline: cli.offline, refresh: cli.refresh, kind: 'otf', label: `base font ${baseFileName}` },
        warnings,
      );
      const baseFont = loadFontkitFont(baseAcquired.path, `base font ${baseFileName}`);
      validateBaseFont(baseFont, `base font ${baseFileName}`);
      const matched = buildPuaMap(font, baseFont, { minIou: cli.minIou, minMargin: cli.minMargin });
      result.minIou = matched.stats.minIou;
      result.minMargin = matched.stats.minMargin;
      result.issues = matched.issues;
      if (matched.issues.length > 0) {
        // A weight variant is only a cross-check of the primary map. A narrow
        // margin that still resolves to the same character as the primary map
        // (e.g. Bold Latin "o" vs Greek "ο") is reported explicitly as a
        // warning rather than failing the check; actual mapping mismatches are
        // caught below.
        for (const issue of matched.issues) {
          const alts = issue.alternatives
            .map((a) => `${a.char}(U+${a.codePoint.toString(16)}, IoU ${a.iou.toFixed(4)})`)
            .join(', ');
          warn(
            `weight ${w.weight}: low-confidence glyph ${issue.code} -> ${JSON.stringify(issue.char)} (${issue.kind}, IoU ${issue.iou.toFixed(4)}, margin ${issue.margin.toFixed(4)}; alternatives: ${alts}); the chosen character still matches the primary map`,
            warnings,
          );
        }
      }
      result.mappingsCompared = primaryPuaCodes.length;
      for (const cp of primaryPuaCodes) {
        const code = cp.toString(16);
        const expected = primaryMap[code];
        const actual = matched.map[code];
        if (expected !== actual) result.mismatches.push({ code, primary: expected, weight: actual });
      }
      result.mappingMatchesPrimary = result.mismatches.length === 0;
      if (result.mismatches.length > 0) {
        fail(`${result.mismatches.length} PUA mapping mismatch(es) vs primary font: ${result.mismatches.slice(0, 8).map((m) => `${m.code} primary=${m.primary} weight=${m.weight}`).join(', ')}`);
      }
    } catch (err) {
      fail((err as Error).message);
    }
    checks.push(result);
  }
  return { checks, errors };
}

interface BuildReport {
  tool: string;
  schemaVersion: number;
  createdAt: string;
  fontKey: string;
  fontUrl: string;
  family: string;
  reusedExistingEntry: boolean;
  entry: {
    generatedAt: string | null;
    glyphCount: number;
    puaCountInFont: number;
    url: string | null;
  };
  font: {
    postscriptName: string | null;
    version: string | null;
    puaCount: number;
    totalCharsetCount: number;
    nonPuaCodes: string[];
    cmapPuaCodes: string[];
  };
  baseFont: {
    weightName: string | null;
    fileName: string | null;
    url: string | null;
    postscriptName: string | null;
    version: string | null;
    fromCache: boolean | null;
  } | null;
  thresholds: {
    minIou: number;
    minMargin: number;
    equivalenceEpsilon: number;
    coarseSize: number;
    coarseThreshold: number;
    topK: number;
    fineSize: number;
  };
  stats: BuildMapStats | null;
  knownPairs: KnownPairCheck & { fontKey: string };
  knownEquivalenceGroups: Array<{
    code: string;
    chosen: string;
    chars: Array<{ char: string; code: string; iou: number; sameGlyphAliases: string[] }>;
  }>;
  issues: MatchIssue[];
  pageDecode: PageDecodeReport;
  weightChecks: WeightCheckResult[];
  matches: GlyphMatch[] | null;
  errors: string[];
  warnings: string[];
}

function buildReportSkeleton(
  fontKey: string,
  fontUrl: string,
  family: string,
  puaCodes: number[],
  cli: CliOptions,
  knownPairCheck: KnownPairCheck,
): BuildReport {
  return {
    tool: 'tools/build-pua-map.ts',
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    fontKey,
    fontUrl,
    family,
    reusedExistingEntry: false,
    entry: { generatedAt: null, glyphCount: 0, puaCountInFont: puaCodes.length, url: null },
    font: {
      postscriptName: null,
      version: null,
      puaCount: puaCodes.length,
      totalCharsetCount: 0,
      nonPuaCodes: [],
      cmapPuaCodes: puaCodes.map((cp) => cp.toString(16)),
    },
    baseFont: null,
    thresholds: {
      minIou: cli.minIou,
      minMargin: cli.minMargin,
      equivalenceEpsilon: MATCH_DEFAULTS.equivalenceEpsilon,
      coarseSize: MATCH_DEFAULTS.coarseSize,
      coarseThreshold: MATCH_DEFAULTS.coarseThreshold,
      topK: MATCH_DEFAULTS.topK,
      fineSize: MATCH_DEFAULTS.fineSize,
    },
    stats: null,
    knownPairs: { ...knownPairCheck, fontKey },
    knownEquivalenceGroups: [],
    issues: [],
    pageDecode: {
      skipped: true,
      pageSource: null,
      pageUrl: null,
      title: null,
      paragraphCount: 0,
      characterCount: 0,
      puaReplaced: 0,
      distinctPuaInPage: 0,
      missingPuaCodes: [],
      leftoverPua: false,
      hanCharacters: 0,
      asciiAlphanumeric: 0,
      visibleCharacters: 0,
      hanRatio: 0,
      expectedPhrase: null,
      expectedPhraseFound: null,
      firstParagraph: null,
      previewPath: null,
      errors: [],
    },
    weightChecks: [],
    matches: null,
    errors: [],
    warnings: [],
  };
}

function equivalenceGroupsFromMatches(matches: GlyphMatch[]): BuildReport['knownEquivalenceGroups'] {
  const groups: BuildReport['knownEquivalenceGroups'] = [];
  for (const m of matches) {
    const chars = m.equivalence.map((e) => ({
      char: e.char,
      code: e.codePoint.toString(16),
      iou: Number(e.iou.toFixed(6)),
      sameGlyphAliases: e.sameGlyphAliases,
    }));
    const isGroup = m.equivalence.length > 1 || m.equivalence.some((e) => e.sameGlyphAliases.length > 0);
    if (!isGroup) continue;
    groups.push({ code: m.code, chosen: m.char, chars });
  }
  return groups;
}

function printIssues(issues: MatchIssue[]): void {
  for (const issue of issues) {
    const alts = issue.alternatives
      .map((a) => `${JSON.stringify(a.char)} (${a.codePoint.toString(16)}, IoU ${a.iou.toFixed(4)})`)
      .join(', ');
    console.error(
      `[build-pua-map] AMBIGUOUS/LOW-CONFIDENCE ${issue.kind}: ${issue.code} -> ${JSON.stringify(issue.char)} (best IoU ${issue.iou.toFixed(4)}, margin ${issue.margin.toFixed(4)}): ${issue.message}; alternatives: ${alts}`,
    );
  }
}

function printMatchSummary(result: BuildMapResult): void {
  const minMarginMatch = [...result.matches].sort((a, b) => a.margin - b.margin)[0];
  const minIouMatch = [...result.matches].sort((a, b) => a.iou - b.iou)[0];
  log(
    `matched ${result.matches.length}/${result.puaCodes.length} PUA glyphs against ${result.stats.candidateCount} base candidates ` +
      `(base raster ${result.stats.baseRasterMs.toFixed(0)} ms, coarse ${result.stats.coarseMatchMs.toFixed(0)} ms, fine ${result.stats.fineMatchMs.toFixed(0)} ms, total ${result.stats.totalMs.toFixed(0)} ms)`,
  );
  log(
    `confidence: min soft-IoU ${result.stats.minIou.toFixed(4)} (${minIouMatch?.char} ${minIouMatch?.code}), ` +
      `min margin ${result.stats.minMargin.toFixed(4)} (${minMarginMatch?.char} ${minMarginMatch?.code} vs ${minMarginMatch?.alternatives[0]?.char ?? 'n/a'}), ` +
      `median margin ${result.stats.medianMargin.toFixed(4)}, min cosine ${result.stats.minCosine.toFixed(4)}, max L2 ${result.stats.maxL2.toFixed(4)}`,
  );
  const groups = equivalenceGroupsFromMatches(result.matches);
  if (groups.length > 0) {
    log(`shape-equivalence groups (identical/near-identical distinct glyphs; canonical character chosen by priority): ${groups.length}`);
    for (const g of groups) {
      const members = g.chars
        .map((c) => `${c.char}(U+${c.code})${c.sameGlyphAliases.length ? ` alias:${c.sameGlyphAliases.join('')}` : ''}`)
        .join(' ~ ');
      log(`  ${g.code}: chose ${g.chosen}; ${members}`);
    }
  }
}

async function main(): Promise<number> {
  const cli = parseCli(process.argv.slice(2));
  if (cli.help) {
    console.log(USAGE);
    return 0;
  }
  const warnings: string[] = [];
  const nowIso = new Date().toISOString();

  // 1. Reader page and CSS discovery.
  const page = await acquirePage(cli, warnings);
  const discovery = discoverReaderFonts(page.html);
  for (const w of discovery.warnings) warn(w, warnings);
  const fontKey = discovery.primary.key;
  const fontUrl = discovery.primary.url;
  if (fontKeyFromUrl(fontUrl) !== fontKey) throw new Error('Internal error: inconsistent primary font key');
  log(`reader font family="${discovery.family}" (detected via ${discovery.familySource}), primary weight=${discovery.primary.weight}, key=${fontKey}`);
  log(`primary font URL: ${fontUrl}`);
  const weightSummary = [...discovery.weights.values()].sort((a, b) => a.weight - b.weight).map((w) => `${w.weight}:${w.key}`).join(', ');
  log(`weights discovered in CSS: ${weightSummary}`);

  // 2. Subset font (small WOFF2, needed for PUA cmap coverage checks even when reusing an entry).
  const subsetAcquired = await acquireFontFile(
    fontUrl,
    { cacheDir: FONTS_DIR, offline: cli.offline, refresh: cli.refresh, kind: 'woff2', label: 'subset font' },
    warnings,
  );
  const subsetFont = loadFontkitFont(subsetAcquired.path, 'subset font') as any;
  if (!subsetFont.characterSet || typeof subsetFont.glyphForCodePoint !== 'function') {
    throw new Error('Parsed subset font does not expose a cmap/glyph API');
  }
  const puaCodes = puaCodesOf(subsetFont);
  if (puaCodes.length === 0) throw new Error('Subset font cmap has no PUA codepoints; cannot build a map');
  const allCharsetCodes: number[] = Array.from(subsetFont.characterSet);
  const nonPuaCodes = allCharsetCodes.filter((cp) => !isPuaCodePoint(cp)).map((cp) => cp.toString(16));
  log(`subset font ${subsetFont.postscriptName ?? '(unknown name)'} (${fontVersion(subsetFont) ?? 'unknown version'}): ${puaCodes.length} PUA glyphs, ${nonPuaCodes.length} non-PUA cmap code(s)`);

  // 3. Existing JSON state and entry validation/reuse decision.
  const state = readMapState(MAP_FILE);
  let existingEntry = state.fonts[fontKey] as MapEntry | undefined;
  let reuse = false;
  let reuseReason = '';
  const knownForFont = KNOWN_PAIRS_BY_FONT_KEY[fontKey];
  if (cli.force) {
    if (existingEntry) log(`--force: rebuilding existing entry for ${fontKey}`);
  } else if (existingEntry) {
    const basics = validateEntryBasics(existingEntry, puaCodes);
    const knownCheck = checkKnownPairs(knownForFont, basics.map);
    if (knownCheck.mismatches.length > 0) {
      basics.errors.push(
        `known pair mismatches: ${knownCheck.mismatches.map((m) => `${m.code} expected ${m.expected} got ${m.actual ?? '(missing)'}`).join(', ')}`,
      );
    }
    if (basics.errors.length === 0) {
      reuse = true;
      reuseReason = 'existing entry is valid';
    } else {
      warn(`existing entry for ${fontKey} rejected, rebuilding: ${basics.errors.join('; ')}`, warnings);
    }
  } else {
    reuseReason = 'no existing entry';
  }

  // 4. Fresh computation path.
  let result: BuildMapResult | null = null;
  let baseInfo: BuildReport['baseFont'] = null;
  let activeMap: Record<string, string>;
  if (reuse && existingEntry) {
    activeMap = existingEntry.map;
    log(`reusing existing entry for ${fontKey} (${existingEntry.glyphCount} glyphs, generatedAt ${existingEntry.generatedAt}); pass --force to rebuild`);
    if (existingEntry.url !== fontUrl) {
      warn(`existing entry URL ${existingEntry.url} differs from discovered primary URL ${fontUrl}; updating entry URL`, warnings);
      existingEntry = { ...existingEntry, url: fontUrl };
    }
    const knownCheck = checkKnownPairs(knownForFont, activeMap);
    if (knownCheck.applicable && knownCheck.mismatches.length > 0) {
      throw new Error(`Existing map failed known-pair validation: ${knownCheck.mismatches.map((m) => `${m.code} expected ${m.expected} got ${m.actual ?? '(missing)'}`).join(', ')}`);
    }
  } else {
    log(`computing PUA map for ${fontKey} from glyph shapes...`);
    const detectedBaseWeight = baseWeightNameFromSubsetPostscript(subsetFont.postscriptName);
    let baseWeightName = detectedBaseWeight;
    if (!baseWeightName) {
      baseWeightName = 'Normal';
      warn(`could not infer base weight from postscriptName ${JSON.stringify(subsetFont.postscriptName)}; assuming SourceHanSansSC-Normal`, warnings);
    }
    const baseFileName = baseFontFileNameForWeight(baseWeightName);
    const baseUrl = baseFontUrlForWeight(baseWeightName);
    const baseAcquired = await acquireFontFile(
      baseUrl,
      { cacheDir: BASE_DIR, offline: cli.offline, refresh: cli.refresh, kind: 'otf', label: `base font ${baseFileName}` },
      warnings,
    );
    const baseFont = loadFontkitFont(baseAcquired.path, `base font ${baseFileName}`) as any;
    validateBaseFont(baseFont, `base font ${baseFileName}`);
    log(`base font: ${baseFont.postscriptName} (${fontVersion(baseFont) ?? 'unknown version'}), ${baseFont.numGlyphs} glyphs, cached=${baseAcquired.fromCache}`);
    baseInfo = {
      weightName: baseWeightName,
      fileName: baseFileName,
      url: baseUrl,
      postscriptName: baseFont.postscriptName ?? null,
      version: fontVersion(baseFont) ?? null,
      fromCache: baseAcquired.fromCache,
    };
    result = buildPuaMap(subsetFont, baseFont, {
      minIou: cli.minIou,
      minMargin: cli.minMargin,
      onProgress: (msg) => log(msg),
    });
    printMatchSummary(result);
    activeMap = result.map;
    if (result.issues.length > 0) printIssues(result.issues);
  }

  // 5. Known-pair validation.
  const knownCheck = checkKnownPairs(knownForFont, activeMap);
  if (knownCheck.applicable) {
    if (knownCheck.mismatches.length > 0) {
      for (const m of knownCheck.mismatches) {
        errorLine(`known pair ${m.code}: expected ${JSON.stringify(m.expected)} but map has ${JSON.stringify(m.actual ?? null)}`);
      }
      errorLine(`known-pair validation FAILED (${knownCheck.mismatches.length}/${knownCheck.checked} mismatches)`);
    } else {
      log(`known pairs: ${knownCheck.checked}/${knownCheck.checked} validated for ${fontKey}`);
    }
  } else {
    log(`known pairs: none registered for font key ${fontKey}; relying on shape-confidence thresholds and page decode`);
  }

  // 6. Chapter decode / coherence validation.
  const pageDecode = decodeAndValidatePage(
    page.html,
    activeMap,
    fontKey,
    page.source,
    page.effectiveUrl,
    cli.skipPageCheck,
    warnings,
  );
  if (!pageDecode.skipped) {
    if (pageDecode.errors.length === 0) {
      log(
        `page decode OK: ${pageDecode.paragraphCount} paragraphs, ${pageDecode.characterCount} chars, ${pageDecode.puaReplaced} PUA replacements, 0 PUA left, ` +
          `Han chars ${pageDecode.hanCharacters} (${(pageDecode.hanRatio * 100).toFixed(1)}% of visible), expected phrase found=${String(pageDecode.expectedPhraseFound)}`,
      );
      if (pageDecode.firstParagraph) log(`first paragraph: ${pageDecode.firstParagraph}`);
    } else {
      for (const e of pageDecode.errors) errorLine(`page decode: ${e}`);
    }
  }

  // 7. Optional cross-weight validation.
  let weightErrors: string[] = [];
  let weightChecks: WeightCheckResult[] = [];
  if (cli.checkWeights) {
    const primaryFailed = (result?.issues.length ?? 0) > 0 || (knownCheck.applicable && knownCheck.mismatches.length > 0);
    if (primaryFailed) {
      warn('skipping --check-weights because the primary map failed validation', warnings);
    } else {
      const weightResult = await runWeightChecks(discovery, puaCodes, activeMap, cli, warnings);
      weightChecks = weightResult.checks;
      weightErrors = weightResult.errors;
      for (const check of weightChecks) {
        if (check.errors.length === 0) {
          log(
              `weight ${check.weight}: ${check.postscriptName ?? '?'} (${check.version ?? 'unknown'}); cmap matches primary=${check.cmapMatchesPrimary}; ` +
              `mapping matches primary=${check.mappingMatchesPrimary} (${check.mappingsCompared} codes compared) against ${check.baseFontFileName}; ` +
              `min IoU ${check.minIou?.toFixed(4)}, min margin ${check.minMargin?.toFixed(4)}; matcher warnings ${check.issues.length}`,
          );
        } else {
          errorLine(`weight ${check.weight} check FAILED: ${check.errors.join('; ')}`);
        }
      }
      if (weightChecks.length === 0) log('weight check: no non-primary weight variants found in the page CSS');
      else if (weightErrors.length === 0) log(`weight check OK: all ${weightChecks.length} variant(s) share the primary font key and mapping`);
    }
  }

  // 8. Decide success/failure, write report and (on success) the map file.
  const failures: string[] = [];
  if (result && result.issues.length > 0) failures.push(`${result.issues.length} low-confidence PUA glyph match(es)`);
  if (knownCheck.applicable && knownCheck.mismatches.length > 0) failures.push('known-pair validation failed');
  if (!pageDecode.skipped && pageDecode.errors.length > 0) failures.push(`page decode validation failed: ${pageDecode.errors.join('; ')}`);
  if (weightErrors.length > 0) failures.push(`weight check failed: ${weightErrors.join('; ')}`);

  const report: BuildReport = buildReportSkeleton(fontKey, fontUrl, discovery.family, puaCodes, cli, knownCheck);
  report.createdAt = nowIso;
  report.reusedExistingEntry = reuse;
  report.font = {
    postscriptName: subsetFont.postscriptName ?? null,
    version: fontVersion(subsetFont) ?? null,
    puaCount: puaCodes.length,
    totalCharsetCount: allCharsetCodes.length,
    nonPuaCodes,
    cmapPuaCodes: puaCodes.map((cp) => cp.toString(16)),
  };
  report.baseFont = baseInfo;
  report.stats = result?.stats ?? null;
  report.knownPairs = { ...knownCheck, fontKey };
  report.knownEquivalenceGroups = result ? equivalenceGroupsFromMatches(result.matches) : [];
  report.issues = result?.issues ?? [];
  report.pageDecode = pageDecode;
  report.weightChecks = weightChecks;
  report.matches = result?.matches ?? null;
  report.errors = failures;
  report.warnings = warnings;
  report.entry = {
    generatedAt: reuse && existingEntry ? existingEntry.generatedAt : null,
    glyphCount: reuse && existingEntry ? existingEntry.glyphCount : 0,
    puaCountInFont: puaCodes.length,
    url: reuse && existingEntry ? existingEntry.url : null,
  };

  let mapWritten = false;
  if (failures.length === 0) {
    const entry: MapEntry = {
      url: fontUrl,
      generatedAt: reuse && existingEntry ? existingEntry.generatedAt : nowIso,
      glyphCount: puaCodes.length,
      map: sortedMapFrom(puaCodes, activeMap),
    };
    const nextState: MapState = {
      version: 1,
      fonts: { ...state.fonts, [fontKey]: entry },
    };
    atomicWrite(MAP_FILE, JSON.stringify(nextState, null, 2) + '\n');
    mapWritten = true;
    report.entry = {
      generatedAt: entry.generatedAt,
      glyphCount: entry.glyphCount,
      puaCountInFont: puaCodes.length,
      url: entry.url,
    };
    log(`wrote ${MAP_FILE} with font "${fontKey}" (${entry.glyphCount} glyphs)${reuse ? ' [existing map reused]' : ''}`);
  } else {
    for (const f of failures) errorLine(`FAILED: ${f}`);
    errorLine(`${MAP_FILE} was NOT modified`);
  }

  const reportPath = cli.report ? resolve(process.cwd(), cli.report) : join(REPORTS_DIR, `${fontKey}.json`);
  try {
    atomicWrite(reportPath, JSON.stringify(report, null, 2) + '\n');
    log(`report written to ${reportPath}`);
  } catch (err) {
    errorLine(`could not write report ${reportPath}: ${(err as Error).message}`);
    return 1;
  }
  return failures.length === 0 && mapWritten ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    errorLine(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  });
