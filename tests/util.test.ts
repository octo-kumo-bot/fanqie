import { describe, expect, test } from "bun:test";
import {
  contentDisposition,
  decodeHtmlEntities,
  hasPua,
  htmlFragmentToText,
  safeFilename,
  singleLine,
} from "../src/util";

describe("text and filename utilities", () => {
  test("decodes named, decimal, and hex entities without turning invalid refs into junk", () => {
    expect(decodeHtmlEntities("A &amp; B &lt; C &#65; &#x4e2d; &nbsp; &unknown; &#x110000;")).toBe(
      "A & B < C A 中 \u00a0 &unknown; &#x110000;",
    );
  });

  test("converts HTML fragments into trimmed lines", () => {
    expect(htmlFragmentToText("  a <b>b</b><br/>c&nbsp;d  ")).toBe("a b\nc d");
  });

  test("safeFilename strips path separators and control characters", () => {
    expect(safeFilename('  ../a/b:c*?"<>|\u0001  ', "fallback")).toBe("a b c");
    expect(safeFilename("...", "fallback")).toBe("fallback");
    expect(safeFilename("", "fallback")).toBe("fallback");
  });

  test("contentDisposition carries an ASCII fallback and RFC 5987 UTF-8 name", () => {
    const header = contentDisposition("测试 小说.txt");
    expect(header).toContain('filename="__ __.txt"');
    expect(header).toContain("filename*=UTF-8''%E6%B5%8B%E8%AF%95%20%E5%B0%8F%E8%AF%B4.txt");
  });

  test("singleLine normalizes whitespace and hasPua detects private-use codepoints", () => {
    expect(singleLine(" a\n\tb   c ")).toBe("a b c");
    expect(hasPua("plain")).toBe(false);
    expect(hasPua("has \ue001 pua")).toBe(true);
  });
});
