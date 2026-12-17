/**
 * Pure parsing helpers for Fanqie reader pages: @font-face CSS discovery, font
 * URL key derivation, chapter paragraph extraction, and PUA text decoding.
 * No network or filesystem access happens here, which keeps the logic easy to
 * unit test.
 */

export interface FontSource {
  url: string;
  /** Declared CSS format (e.g. "woff2"), or inferred from the URL extension. */
  format?: string;
}

export interface FontFace {
  family: string;
  /** Numeric CSS font-weight (defaults to 400 when omitted). */
  weight: number;
  sources: FontSource[];
  /** First WOFF2 URL in the src list, if any. */
  woff2Url?: string;
}

export interface ReaderFontWeight {
  weight: number;
  url: string;
  key: string;
  face: FontFace;
}

export interface ReaderFontDiscovery {
  faces: FontFace[];
  family: string;
  familySource: 'reader-box' | 'single-family' | 'first-with-regular';
  primary: ReaderFontWeight;
  /** All weights of the chosen family that expose a WOFF2 URL, keyed by weight. */
  weights: Map<number, ReaderFontWeight>;
  /** Human-readable warnings (e.g. weight variants using a different font key). */
  warnings: string[];
}

/** True for any Unicode private-use code point (BMP or supplementary planes). */
export function isPuaCodePoint(cp: number): boolean {
  return (
    (cp >= 0xe000 && cp <= 0xf8ff) ||
    (cp >= 0xf0000 && cp <= 0xffffd) ||
    (cp >= 0x100000 && cp <= 0x10fffd)
  );
}

const WOFF2_MAGIC = Buffer.from('wOF2', 'ascii');
const OTF_MAGIC = Buffer.from('OTTO', 'ascii');

/** Validate that a downloaded WOFF2 byte buffer really is a WOFF2 font. */
export function assertWoff2Magic(data: Uint8Array, label = 'font'): void {
  if (data.length < 4 || !Buffer.from(data.buffer, data.byteOffset, 4).equals(WOFF2_MAGIC)) {
    throw new Error(`${label}: downloaded file is not a WOFF2 font (missing wOF2 magic)`);
  }
}

/** Validate that a downloaded OTF byte buffer really is an OpenType/CFF font. */
export function assertOtfMagic(data: Uint8Array, label = 'base font'): void {
  if (data.length < 4 || !Buffer.from(data.buffer, data.byteOffset, 4).equals(OTF_MAGIC)) {
    throw new Error(`${label}: downloaded file is not an OpenType font (missing OTTO magic)`);
  }
}

/**
 * Derive the font key from a font URL as required by src/upstream/pua-map.json:
 * the URL filename without extension, without a trailing `-<digits>` weight
 * suffix, lowercased. Examples:
 *   .../dc027189e0ba4cd.woff2      -> dc027189e0ba4cd
 *   .../dc027189e0ba4cd-500.woff2  -> dc027189e0ba4cd
 */
export function fontKeyFromUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid font URL: ${url}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Font URL must use http(s): ${url}`);
  }
  const lastSegment = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
  const base = decodeURIComponent(lastSegment);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) throw new Error(`Font URL has no filename extension: ${url}`);
  let stem = base.slice(0, dot);
  stem = stem.replace(/-\d+$/, '');
  const key = stem.toLowerCase();
  if (!/^[0-9a-z]+$/.test(key)) {
    throw new Error(`Cannot derive a valid font key from URL: ${url}`);
  }
  return key;
}

function normaliseCssBlock(block: string): string {
  // The same CSS appears inline (plain) and inside JSON state strings with
  // escapes such as \u002F for "/" and \" for quotes.
  return block
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\u003[dD]/g, '=')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'");
}

function urlExtension(url: string): string {
  try {
    const path = new URL(url).pathname.toLowerCase();
    const base = path.split('/').pop() ?? '';
    const dot = base.lastIndexOf('.');
    return dot >= 0 ? base.slice(dot + 1) : '';
  } catch {
    const clean = url.split(/[?#]/)[0].toLowerCase();
    const dot = clean.lastIndexOf('.');
    return dot >= 0 ? clean.slice(dot + 1) : '';
  }
}

function parseFontWeight(value: string | undefined): number {
  if (!value) return 400;
  const first = value.trim().split(/[\s,]+/)[0]?.toLowerCase() ?? '';
  if (first === 'normal') return 400;
  if (first === 'bold') return 700;
  if (first === 'bolder') return 700;
  if (first === 'lighter') return 300;
  const n = Number.parseFloat(first);
  return Number.isFinite(n) && n >= 1 && n <= 1000 ? n : 400;
}

/**
 * Extract @font-face rules from a reader page HTML. Handles both inline CSS and
 * JSON-escaped CSS (e.g. `https:\u002F\u002F...`) in the page initial state,
 * de-duplicating faces that appear in both places.
 */
export function extractFontFaces(html: string): FontFace[] {
  const faces: FontFace[] = [];
  const seen = new Set<string>();
  const faceRe = /@font-face\s*\{([^}]*)\}/gi;
  const urlRe = /url\(\s*(['"]?)([^)'"]+?)\1\s*\)(?:\s*format\(\s*(['"]?)([^)'"]+?)\3\s*\))?/gi;
  let match: RegExpExecArray | null;
  while ((match = faceRe.exec(html)) !== null) {
    const block = normaliseCssBlock(match[1]);
    const familyMatch = /font-family\s*:\s*(?:'([^']*)'|"([^"]*)"|([^;}]+))/i.exec(block);
    const family = (familyMatch?.[1] ?? familyMatch?.[2] ?? familyMatch?.[3] ?? '').trim();
    if (!family) continue;
    const weightMatch = /font-weight\s*:\s*([^;}]+)/i.exec(block);
    const weight = parseFontWeight(weightMatch?.[1]);
    const sources: FontSource[] = [];
    const sourceKeys = new Set<string>();
    let um: RegExpExecArray | null;
    urlRe.lastIndex = 0;
    while ((um = urlRe.exec(block)) !== null) {
      let rawUrl = um[2].trim();
      if (rawUrl.startsWith('data:')) continue;
      // Unescape remaining JSON/CSS slash escapes in URLs.
      rawUrl = rawUrl.replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/');
      const declared = um[4]?.trim().toLowerCase();
      const ext = urlExtension(rawUrl);
      const format = declared || ext || undefined;
      if (!/^https?:\/\//i.test(rawUrl)) {
        // Relative URLs are not expected for Fanqie's CDN-hosted fonts, but
        // resolve them defensively against a placeholder if needed.
        continue;
      }
      const dedupeKey = `${rawUrl}|${format ?? ''}`;
      if (sourceKeys.has(dedupeKey)) continue;
      sourceKeys.add(dedupeKey);
      sources.push({ url: rawUrl, format });
    }
    if (sources.length === 0) continue;
    const woff2 = sources.find((s) => (s.format ?? '').split(',').includes('woff2') || urlExtension(s.url) === 'woff2');
    const face: FontFace = { family, weight, sources, woff2Url: woff2?.url };
    const faceKey = `${family.toLowerCase()}|${weight}|${sources.map((s) => s.url).join(',')}`;
    if (seen.has(faceKey)) continue;
    seen.add(faceKey);
    faces.push(face);
  }
  return faces;
}

/** Detect the font family applied to the reader box element, if present. */
export function detectReaderFamily(html: string): string | null {
  const marker = 'muye-reader-box';
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const tagStart = html.lastIndexOf('<', idx);
  const tagEnd = html.indexOf('>', idx);
  if (tagStart < 0 || tagEnd < 0) return null;
  const tag = html.slice(tagStart, tagEnd + 1);
  // Inline style like style="font-family:DNMrHsV173Pd4pgy, -apple-system, ..."
  const styleMatch = /font-family\s*:\s*(?:'([^']*)'|"([^"]*)"|([^,;]+))/i.exec(tag);
  if (styleMatch) {
    const value = (styleMatch[1] ?? styleMatch[2] ?? styleMatch[3] ?? '').trim();
    if (value) return value;
  }
  // Class token like class="muye-reader-box font-DNMrHsV173Pd4pgy ..."
  const classMatch = /\bfont-([A-Za-z0-9_-]+)/i.exec(tag);
  return classMatch?.[1] ?? null;
}

/**
 * Discover the PUA font used by the reader page. The primary (regular, weight
 * 400) WOFF2 URL is selected from the page CSS itself; all weight variants of
 * the same family are returned so callers can check their keys/cmaps.
 */
export function discoverReaderFonts(html: string): ReaderFontDiscovery {
  const faces = extractFontFaces(html);
  if (faces.length === 0) {
    throw new Error('No @font-face rules found in the reader page (site markup may have changed)');
  }
  const families = [...new Set(faces.map((f) => f.family))];
  const detected = detectReaderFamily(html);
  let family: string | undefined;
  let familySource: ReaderFontDiscovery['familySource'];
  if (detected) {
    const found = families.find((f) => f.toLowerCase() === detected.toLowerCase());
    if (found) {
      family = found;
      familySource = 'reader-box';
    }
  }
  if (!family && families.length === 1) {
    family = families[0];
    familySource = 'single-family';
  }
  if (!family) {
    // Fall back to the first family with a regular WOFF2 face.
    for (const f of faces) {
      if (f.weight === 400 && f.woff2Url) {
        family = f.family;
        break;
      }
    }
    if (!family) family = families[0];
    familySource = 'first-with-regular';
  }
  const familyFaces = faces.filter((f) => f.family === family);
  const warnings: string[] = [];

  const weights = new Map<number, ReaderFontWeight>();
  for (const face of familyFaces) {
    if (!face.woff2Url) {
      warnings.push(`font face ${family} weight ${face.weight} has no WOFF2 source; skipped`);
      continue;
    }
    let key: string;
    try {
      key = fontKeyFromUrl(face.woff2Url);
    } catch (err) {
      warnings.push(`font face ${family} weight ${face.weight}: ${(err as Error).message}`);
      continue;
    }
    const existing = weights.get(face.weight);
    if (existing) {
      if (existing.url !== face.woff2Url) {
        warnings.push(`multiple WOFF2 URLs for ${family} weight ${face.weight}; keeping ${existing.url}`);
      }
      continue;
    }
    weights.set(face.weight, { weight: face.weight, url: face.woff2Url, key, face });
  }
  if (weights.size === 0) {
    throw new Error(`No WOFF2 @font-face sources found for reader font family "${family}"`);
  }
  let primary = weights.get(400);
  if (!primary) {
    // Pick the closest weight to regular and warn.
    const sorted = [...weights.values()].sort((a, b) => Math.abs(a.weight - 400) - Math.abs(b.weight - 400) || a.weight - b.weight);
    primary = sorted[0];
    warnings.push(`no weight-400 WOFF2 face found for "${family}"; using weight ${primary.weight} as primary`);
  }
  for (const w of weights.values()) {
    if (w.key !== primary.key) {
      warnings.push(`weight ${w.weight} uses font key "${w.key}" which differs from primary key "${primary.key}"`);
    }
  }
  return { faces, family, familySource, primary, weights, warnings };
}

function decodeHtmlEntities(text: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: '\u00a0',
    hellip: '\u2026',
    mdash: '\u2014',
    ndash: '\u2013',
    ldquo: '\u201c',
    rdquo: '\u201d',
    lsquo: '\u2018',
    rsquo: '\u2019',
    middot: '\u00b7',
  };
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const cp = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return whole;
        }
      }
      return whole;
    }
    return named[body] ?? named[body.toLowerCase()] ?? whole;
  });
}

/** Strip inline tags and decode HTML entities to plain text. */
export function htmlToText(fragment: string): string {
  return decodeHtmlEntities(fragment.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ''));
}

/** Extract the inner HTML of the first balanced <div> whose opening tag contains `marker`. */
export function extractBalancedDivByMarker(html: string, marker: string): string | null {
  const markerIdx = html.indexOf(marker);
  if (markerIdx < 0) return null;
  const openMatch = /<div\b[^>]*$/i.exec(html.slice(0, markerIdx));
  if (!openMatch || openMatch.index === undefined) return null;
  const openStart = openMatch.index;
  const openEnd = html.indexOf('>', openStart);
  if (openEnd < 0) return null;
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = openStart;
  let depth = 0;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    if (/^<\//.test(m[0])) depth--;
    else depth++;
    if (depth === 0) return html.slice(openEnd + 1, m.index);
    if (depth < 0) return null;
  }
  return null;
}

export interface ReaderContent {
  title: string | null;
  paragraphs: string[];
  /** Raw inner HTML of the content container, or null if not found. */
  contentHtml: string | null;
}

/**
 * Extract chapter title and paragraph text from a Fanqie reader page. Only the
 * `<div class="muye-reader-content ...">` subtree is considered; the header h1
 * is plaintext on the site and is not part of the obfuscated body text.
 */
export function extractReaderContent(html: string): ReaderContent {
  const titleMatch =
    /<h1[^>]*class="[^"]*muye-reader-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i.exec(html) ??
    /<h1[^>]*muye-reader-title[^>]*>([\s\S]*?)<\/h1>/i.exec(html) ??
    /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? htmlToText(titleMatch[1]).trim() : null;
  const contentHtml = extractBalancedDivByMarker(html, 'muye-reader-content');
  if (contentHtml === null) return { title, paragraphs: [], contentHtml: null };
  const paragraphs: string[] = [];
  const pRe = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(contentHtml)) !== null) {
    const text = htmlToText(pm[1]);
    if (text.trim().length > 0) paragraphs.push(text);
  }
  return { title, paragraphs, contentHtml };
}

export interface DecodeResult {
  text: string;
  replaced: number;
  missing: string[];
  leftoverPua: boolean;
}

/**
 * Replace private-use characters with the mapped characters. Missing codes are
 * left in place and reported (and the result flags whether any PUA remains), so
 * callers can fail loudly instead of emitting garbled text.
 */
export function decodePuaText(text: string, map: Record<string, string>): DecodeResult {
  const missing = new Set<string>();
  let replaced = 0;
  const puaRe = /\p{Co}/gu;
  const out = text.replace(puaRe, (ch: string) => {
    const cp = ch.codePointAt(0) as number;
    const hex = cp.toString(16);
    const repl = map[hex];
    if (repl === undefined || repl.length === 0) {
      missing.add(hex);
      return ch;
    }
    replaced++;
    return repl;
  });
  return {
    text: out,
    replaced,
    missing: [...missing].sort(),
    leftoverPua: /\p{Co}/u.test(out),
  };
}

/** Count Han characters and visible non-whitespace characters for sanity checks. */
export function textScriptStats(text: string): { han: number; ascii: number; visible: number } {
  let han = 0;
  let ascii = 0;
  let visible = 0;
  for (const ch of text) {
    if (/\s/u.test(ch)) continue;
    visible++;
    if (/\p{Script=Han}/u.test(ch)) han++;
    else if (/[0-9A-Za-z]/.test(ch)) ascii++;
  }
  return { han, ascii, visible };
}
