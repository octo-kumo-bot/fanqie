import type { BookRecord } from "../types";
import { decodeChapterContent } from "./encoding";
import type { ExportChapter } from "./txt";
import { createZip, type ZipEntry } from "./zip";

const enc = new TextEncoder();

/** Escape text for XML and drop characters that are invalid in XML 1.0. */
export function escapeXml(value: string): string {
  return value
    .replace(
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,
      "",
    )
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xhtmlPage(title: string, body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN" lang="zh-CN">
<head>
<meta charset="UTF-8"/>
<title>${escapeXml(title)}</title>
<link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
${body}
</body>
</html>
`;
}

export function buildEpub(
  book: BookRecord,
  chapters: ExportChapter[],
  now: Date = new Date(),
): Uint8Array {
  const included: Array<{ id: string; href: string; title: string; paragraphs: string[] }> = [];
  for (const item of chapters) {
    if (item.chapter.status !== "done") continue;
    const decoded = decodeChapterContent(item.content);
    if (!decoded) continue;
    const ordinal = String(included.length + 1).padStart(5, "0");
    included.push({
      id: `chap${ordinal}`,
      href: `chap${ordinal}.xhtml`,
      title: decoded.title || item.chapter.title,
      paragraphs: decoded.paragraphs,
    });
  }
  if (included.length === 0) return new Uint8Array();

  const modified = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const entries: ZipEntry[] = [];
  entries.push({ name: "mimetype", data: enc.encode("application/epub+zip") });
  entries.push({
    name: "META-INF/container.xml",
    data: enc.encode(`<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`),
  });

  const manifestItems = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `<item id="css" href="style.css" media-type="text/css"/>`,
    ...included.map(
      (ch) => `<item id="${ch.id}" href="${ch.href}" media-type="application/xhtml+xml"/>`,
    ),
  ].join("\n    ");
  const spineItems = included.map((ch) => `<itemref idref="${ch.id}"/>`).join("\n    ");
  const description = book.description.trim()
    ? `\n    <dc:description>${escapeXml(book.description.trim())}</dc:description>`
    : "";
  const creator = book.author ? `\n    <dc:creator>${escapeXml(book.author)}</dc:creator>` : "";
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="zh-CN">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:fanqie:${escapeXml(book.bookId)}</dc:identifier>
    <dc:title>${escapeXml(book.title)}</dc:title>
    <dc:language>zh-CN</dc:language>${creator}${description}
    <meta property="dcterms:modified">${modified}</meta>
  </metadata>
  <manifest>
    ${manifestItems}
  </manifest>
  <spine>
    ${spineItems}
  </spine>
</package>
`;
  entries.push({ name: "OEBPS/content.opf", data: enc.encode(opf) });

  const navItems = included
    .map((ch) => `<li><a href="${ch.href}">${escapeXml(ch.title)}</a></li>`)
    .join("\n        ");
  const navBody = `<nav epub:type="toc" id="toc">
<h1>目录</h1>
<ol>
        ${navItems}
</ol>
</nav>`;
  entries.push({
    name: "OEBPS/nav.xhtml",
    data: enc.encode(
      xhtmlPage(`${book.title} — 目录`, navBody).replace(
        '<html xmlns="http://www.w3.org/1999/xhtml"',
        '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"',
      ),
    ),
  });
  entries.push({
    name: "OEBPS/style.css",
    data: enc.encode(
      `body { font-family: serif; line-height: 1.7; margin: 5%; }\nh1, h2 { line-height: 1.3; }\np { text-indent: 2em; margin: 0.55em 0; }\nnav ol { list-style: none; padding-left: 0; }\nnav li { margin: 0.35em 0; }\n`,
    ),
  });

  for (const ch of included) {
    const paragraphs = ch.paragraphs
      .flatMap((p) => p.split("\n"))
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => `<p>${escapeXml(p)}</p>`)
      .join("\n");
    entries.push({
      name: `OEBPS/${ch.href}`,
      data: enc.encode(xhtmlPage(ch.title, `<h1>${escapeXml(ch.title)}</h1>\n${paragraphs}`)),
    });
  }
  return createZip(entries, now);
}
