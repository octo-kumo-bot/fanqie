import rawPuaMap from "./pua-map.json" with { type: "json" };
import { hasPua } from "../util";

export interface PuaFontEntry {
  url?: string;
  generatedAt?: string;
  glyphCount?: number;
  map: Record<string, string>;
}

export interface PuaMapFile {
  version: number;
  fonts: Record<string, PuaFontEntry>;
}

export class PuaDecodeError extends Error {
  readonly code: "unsupported_font" | "unmapped_glyphs";
  constructor(code: "unsupported_font" | "unmapped_glyphs", message: string) {
    super(message);
    this.name = "PuaDecodeError";
    this.code = code;
  }
}

/**
 * Extract the stable font key from an awesome-font URL:
 *   .../dc027189e0ba4cd.woff2    -> dc027189e0ba4cd
 *   .../dc027189e0ba4cd-500.woff2 -> dc027189e0ba4cd
 */
export function fontKeyFromUrl(url: string): string | null {
  let pathname = url;
  try {
    pathname = new URL(url, "https://fanqienovel.com").pathname;
  } catch {
    // keep raw value
  }
  const base = pathname.split("/").pop() ?? "";
  const withoutExt = base.replace(/\.(woff2?|otf|ttf)$/i, "");
  const key = withoutExt.replace(/-\d+$/, "");
  return /^[A-Za-z0-9_-]{3,80}$/.test(key) ? key : null;
}

const loadedMap = rawPuaMap as unknown as PuaMapFile;

export class PuaDecoder {
  private readonly fonts = new Map<string, Map<number, string>>();

  constructor(data: PuaMapFile = loadedMap) {
    for (const [key, entry] of Object.entries(data.fonts ?? {})) {
      const map = new Map<number, string>();
      for (const [hex, char] of Object.entries(entry.map ?? {})) {
        if (typeof char !== "string" || char.length === 0) continue;
        const codePoint = Number.parseInt(hex, 16);
        if (Number.isFinite(codePoint)) map.set(codePoint, char);
      }
      this.fonts.set(key, map);
    }
  }

  fontKeys(): string[] {
    return [...this.fonts.keys()];
  }

  hasFont(fontKey: string | null): boolean {
    return fontKey !== null && this.fonts.has(fontKey);
  }

  /** Decode all PUA characters. Throws rather than emitting partial garbage. */
  decode(text: string, fontKey: string | null): string {
    if (!hasPua(text)) return text;
    if (!fontKey) {
      throw new PuaDecodeError(
        "unsupported_font",
        "Chapter uses obfuscated glyphs but no font URL was found; regenerate the PUA map",
      );
    }
    const map = this.fonts.get(fontKey);
    if (!map) {
      throw new PuaDecodeError(
        "unsupported_font",
        `Unknown reader font "${fontKey}"; rebuild the PUA map with: bun run tools/build-pua-map.ts`,
      );
    }
    const missing = new Set<number>();
    let result = "";
    for (const ch of text) {
      const codePoint = ch.codePointAt(0)!;
      if (codePoint >= 0xe000 && codePoint <= 0xf8ff) {
        const replacement = map.get(codePoint);
        if (replacement === undefined) {
          missing.add(codePoint);
        } else {
          result += replacement;
        }
      } else {
        result += ch;
      }
    }
    if (missing.size > 0) {
      const list = [...missing].map((cp) => cp.toString(16).padStart(4, "0")).slice(0, 10);
      throw new PuaDecodeError(
        "unmapped_glyphs",
        `Font "${fontKey}" has ${missing.size} unmapped glyph(s): ${list.join(", ")}; rebuild the PUA map`,
      );
    }
    return result;
  }
}

export const defaultPuaDecoder = new PuaDecoder();
