import { describe, expect, test } from "bun:test";
import { PuaDecodeError, PuaDecoder, fontKeyFromUrl } from "../src/upstream/pua";
import {
  chapterFromReaderHtml,
  extractFontUrl,
  extractParagraphsFromContentHtml,
  extractReaderContentHtml,
  extractReaderTitle,
  looksLockedHtml,
  looksRiskControlledHtml,
} from "../src/upstream/reader";
import { TEST_FONT_KEY, TEST_PUA_MAP, readerHtml } from "./helpers";

const decoder = new PuaDecoder(TEST_PUA_MAP);

describe("font URL and key extraction", () => {
  test("prefers the regular font face and handles escaped slashes", () => {
    const html = `<style>@font-face{font-family:X;src:url(https:\\u002F\\u002Flf6-awef.bytetos.com\\u002Fobj\\u002Fawesome-font\\u002Fc\\u002Fdc027189e0ba4cd-500.woff2)format("woff2")}@font-face{font-family:X;font-weight:500;src:url(https://lf6-awef.bytetos.com/obj/awesome-font/c/dc027189e0ba4cd.woff2)format("woff2"),url(https://x/dc027189e0ba4cd.woff)}</style>`;
    expect(extractFontUrl(html)).toBe(
      "https://lf6-awef.bytetos.com/obj/awesome-font/c/dc027189e0ba4cd.woff2",
    );
    expect(fontKeyFromUrl("https://x/y/dc027189e0ba4cd.woff2")).toBe("dc027189e0ba4cd");
    expect(fontKeyFromUrl("https://x/y/dc027189e0ba4cd-500.woff2?v=2")).toBe(
      "dc027189e0ba4cd",
    );
    expect(fontKeyFromUrl("https://x/y/testfont.otf")).toBe("testfont");
  });
});

describe("reader HTML extraction", () => {
  test("extracts title, balanced content div, and paragraphs", () => {
    const html = `<html><head><title>第1章 测试_番茄小说</title></head><body>
      <h1 class="muye-reader-title">第1章 &amp; 测试</h1>
      <div class="muye-reader-content noselect"><div><p>第一段&lt;内容&gt;</p><div><p>第二段<br/>换行 &nbsp; 空格</p></div></div></div>
      <div class="muye-reader-btns">next</div>
    </body></html>`;
    expect(extractReaderTitle(html)).toBe("第1章 & 测试");
    const content = extractReaderContentHtml(html)!;
    expect(content).toContain("第二段");
    expect(content).not.toContain("muye-reader-btns");
    expect(extractParagraphsFromContentHtml(content)).toEqual(["第一段<内容>", "第二段\n换行   空格"]);
  });

  test("decodes PUA text using the font key from the page", () => {
    const html = readerHtml("第1章 测试", [
      "\ue005\ue006\ue007 \ue001\ue002\ue003\ue004。",
      "普通文字 &amp; 第二段",
    ]);
    const chapter = chapterFromReaderHtml(html, decoder)!;
    expect(chapter.title).toBe("第1章 测试");
    expect(chapter.paragraphs).toEqual(["第一章 测试小说。", "普通文字 & 第二段"]);
    expect(chapter.fontKey).toBe(TEST_FONT_KEY);
    expect(chapter.wordCount).toBe("第一章测试小说。普通文字&第二段".length);
  });

  test("passes through text with no PUA even when no font URL exists", () => {
    const html = `<h1 class="muye-reader-title">标题</h1><div class="muye-reader-content noselect"><p>纯文本</p></div>`;
    const chapter = chapterFromReaderHtml(html, decoder)!;
    expect(chapter.paragraphs).toEqual(["纯文本"]);
    expect(chapter.fontKey).toBeNull();
  });

  test("rejects unknown fonts and unmapped glyphs instead of emitting garbage", () => {
    const unknown = readerHtml("标题", ["\ue001"], "unknownfont");
    try {
      chapterFromReaderHtml(unknown, decoder);
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(PuaDecodeError);
      expect((error as PuaDecodeError).code).toBe("unsupported_font");
    }
    const missing = readerHtml("标题", ["\ue001\ue123"], TEST_FONT_KEY);
    try {
      chapterFromReaderHtml(missing, decoder);
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(PuaDecodeError);
      expect((error as PuaDecodeError).code).toBe("unmapped_glyphs");
      expect((error as Error).message).toContain("e123");
    }
  });

  test("returns null when the reader container is missing", () => {
    expect(chapterFromReaderHtml("<html><body>Nope</body></html>", decoder)).toBeNull();
    expect(
      chapterFromReaderHtml(
        `<div class="muye-reader-content noselect"><div></div></div>`,
        decoder,
      ),
    ).toBeNull();
  });

  test("distinguishes locked and risk-control pages from normal ones", () => {
    expect(looksLockedHtml(`<title>登录</title><div>请登录</div>`)).toBe(true);
    expect(looksLockedHtml(`<div class="pay-page"></div>`)).toBe(true);
    expect(looksLockedHtml(`<title>第1章</title><div class="muye-reader-btns"></div>`)).toBe(false);

    expect(looksRiskControlledHtml(`<title>安全验证</title>`)).toBe(true);
    expect(looksRiskControlledHtml(`<div id="captcha"></div>`)).toBe(true);
    const normal = readerHtml("第1章", ["正文"]);
    expect(looksRiskControlledHtml(normal)).toBe(false);
    expect(looksLockedHtml(normal)).toBe(false);
  });
});
