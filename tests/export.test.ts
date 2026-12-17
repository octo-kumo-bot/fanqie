import { describe, expect, test } from "bun:test";
import { buildEpub, escapeXml } from "../src/export/epub";
import { encodeChapterContent } from "../src/export/encoding";
import { buildTxt } from "../src/export/txt";
import type { BookRecord, ChapterRecord } from "../src/types";

const book: BookRecord = {
  bookId: "1234567890123456789",
  title: "测试 & <小说>",
  author: "作者",
  coverUrl: null,
  description: "简介\n第二行",
  serialStatus: "unknown",
  wordCount: 100,
  chapterCount: 2,
  sourceInput: "x",
  autoUpdate: true,
  paused: false,
  addedAt: 1,
  updatedAt: 2,
  lastCheckedAt: 3,
  lastCheckError: null,
  nextCheckAt: null,
  latestChapterTitle: "第二章",
  score: null,
  readCount: null,
  category: "",
  tags: [],
  statsUpdatedAt: null,
};

function chapter(
  itemId: string,
  position: number,
  title: string,
  paragraphs: string[],
  status: ChapterRecord["status"] = "done",
): ChapterRecord {
  return {
    bookId: book.bookId,
    itemId,
    position,
    volume: "第一卷",
    title,
    wordCount: 10,
    isLocked: false,
    status,
    attempts: 1,
    notBefore: 0,
    errorCode: null,
    lastError: null,
    content:
      status === "done" ? encodeChapterContent({ title, paragraphs }) : null,
    queuedAt: null,
    fetchedAt: 5,
    updatedAt: 5,
  };
}

function readStoredZip(data: Uint8Array): Array<{ name: string; text: string; method: number }> {
  const decoder = new TextDecoder();
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const entries: Array<{ name: string; text: string; method: number }> = [];
  let offset = 0;
  while (offset + 30 <= data.length && view.getUint32(offset, true) === 0x04034b50) {
    const method = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const name = decoder.decode(data.subarray(offset + 30, offset + 30 + nameLen));
    const start = offset + 30 + nameLen + extraLen;
    const body = data.subarray(start, start + compressedSize);
    entries.push({ name, text: decoder.decode(body), method });
    offset = start + compressedSize;
  }
  return entries;
}

describe("TXT export", () => {
  test("includes metadata and only done chapters in order", () => {
    const chapters = [
      chapter("a", 0, "第一章", ["第一段", "第二段"]),
      chapter("b", 1, "未下载", ["x"], "queued"),
      chapter("c", 2, "第二章", ["结局"]),
    ];
    const data = buildTxt(book, chapters.map((c) => ({ chapter: c, content: c.content })));
    const text = new TextDecoder().decode(data);
    expect(text).toContain("测试 & <小说>\n\n作者：作者");
    expect(text).toContain("第一章\n\n第一段\n第二段");
    expect(text).not.toContain("未下载");
    expect(text.indexOf("第一章")).toBeLessThan(text.indexOf("第二章"));
  });

  test("returns empty bytes when nothing is downloaded", () => {
    const chapters = [chapter("b", 0, "未下载", ["x"], "pending")];
    expect(buildTxt(book, chapters.map((c) => ({ chapter: c, content: c.content }))).length).toBe(0);
  });
});

describe("EPUB export", () => {
  test("writes a valid stored-mimetype EPUB with escaped XHTML", () => {
    const chapters = [
      chapter("a", 0, "第一章 <script>", ["正文 & 内容 <b>", "第二行\u0001坏字符"]),
      chapter("b", 1, "未完成", ["x"], "failed"),
      chapter("c", 2, "第二章", ["结局"]),
    ];
    const data = buildEpub(book, chapters.map((c) => ({ chapter: c, content: c.content })), new Date(0));
    const entries = readStoredZip(data);
    const names = entries.map((e) => e.name);
    expect(names[0]).toBe("mimetype");
    expect(entries[0]!.method).toBe(0);
    expect(entries[0]!.text).toBe("application/epub+zip");
    expect(names).toContain("META-INF/container.xml");
    expect(names).toContain("OEBPS/content.opf");
    expect(names).toContain("OEBPS/nav.xhtml");
    expect(names).toContain("OEBPS/chap00001.xhtml");
    expect(names).toContain("OEBPS/chap00002.xhtml");
    expect(names).not.toContain("OEBPS/chap00003.xhtml");

    const container = entries.find((e) => e.name === "META-INF/container.xml")!.text;
    expect(container).toContain('full-path="OEBPS/content.opf"');
    const opf = entries.find((e) => e.name === "OEBPS/content.opf")!.text;
    expect(opf).toContain("<dc:title>测试 &amp; &lt;小说&gt;</dc:title>");
    expect(opf).toContain("<dc:creator>作者</dc:creator>");
    expect(opf).toContain("urn:fanqie:1234567890123456789");
    expect(opf.match(/<itemref /g)?.length).toBe(2);
    expect(opf).toContain('modified">1970-01-01T00:00:00Z</meta>');
    const nav = entries.find((e) => e.name === "OEBPS/nav.xhtml")!.text;
    expect(nav).toContain("第一章 &lt;script&gt;");
    expect(nav).toContain("xmlns:epub");
    const chap1 = entries.find((e) => e.name === "OEBPS/chap00001.xhtml")!.text;
    expect(chap1).toContain("<p>正文 &amp; 内容 &lt;b&gt;</p>");
    expect(chap1).toContain("第二行坏字符");
    expect(chap1).not.toContain("<script>");
    expect(chap1).not.toContain("\u0001");
    expect(chap1).toContain("</html>");
    expect(escapeXml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&apos;");
  });

  test("returns empty bytes when nothing is downloaded", () => {
    const chapters = [chapter("b", 0, "未下载", ["x"], "failed")];
    expect(buildEpub(book, chapters.map((c) => ({ chapter: c, content: c.content }))).length).toBe(0);
  });
});
