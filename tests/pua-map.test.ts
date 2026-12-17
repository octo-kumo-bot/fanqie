import { describe, expect, test } from "bun:test";
import rawMap from "../src/upstream/pua-map.json";
import { PuaDecoder, fontKeyFromUrl } from "../src/upstream/pua";
import { hasPua } from "../src/util";

interface RawMap {
  version: number;
  fonts: Record<
    string,
    { url?: string; generatedAt?: string; glyphCount?: number; map: Record<string, string> }
  >;
}

const map = rawMap as unknown as RawMap;

describe("bundled PUA map", () => {
  test("has the expected shape and covers the current awesome-font", () => {
    expect(map.version).toBe(1);
    const entries = Object.entries(map.fonts);
    expect(entries.length).toBeGreaterThan(0);
    const current = entries.find(([key, entry]) =>
      key === "dc027189e0ba4cd" || (entry.url ?? "").includes("dc027189e0ba4cd"),
    );
    expect(current).toBeDefined();
    const [key, entry] = current!;
    expect(fontKeyFromUrl(entry.url ?? "")).toBe(key);
    expect(Object.keys(entry.map)).toHaveLength(362);
    expect(Object.keys(entry.map).length).toBe(entry.glyphCount ?? 362);
    for (const [hex, char] of Object.entries(entry.map)) {
      expect(hex).toMatch(/^[0-9a-f]{4,5}$/);
      expect([...char]).toHaveLength(1);
      expect(hasPua(char)).toBe(false);
    }
  });

  test("resolves known current glyphs and decodes a real obfuscated sentence", () => {
    const decoder = new PuaDecoder();
    const known: Array<[string, string]> = [
      ["\ue54c", "子"],
      ["\ue521", "我"],
      ["\ue487", "你"],
      ["\ue449", "个"],
      ["\ue502", "d"],
      ["\ue408", "o"],
      ["\ue3fa", "g"],
      ["\ue542", "太"],
      ["\ue4f3", "的"],
    ];
    const key = "dc027189e0ba4cd";
    for (const [glyph, expected] of known) {
      expect(decoder.decode(glyph, key)).toBe(expected);
    }
    const encoded = "“俞栀\ue54c，\ue521屮\ue487\ue449\ue502\ue408\ue3fa\ue542阳\ue4f3……”";
    expect(decoder.decode(encoded, key)).toBe("“俞栀子，我屮你个dog太阳的……”");
  });
});
