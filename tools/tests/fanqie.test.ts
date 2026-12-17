import { describe, expect, test } from 'bun:test';
import {
  decodePuaText,
  discoverReaderFonts,
  extractFontFaces,
  extractReaderContent,
  fontKeyFromUrl,
  isPuaCodePoint,
  textScriptStats,
} from '../lib/fanqie';
import {
  baseWeightNameFromSubsetPostscript,
  checkKnownPairs,
  isValidPuaKey,
  isSingleUnicodeCharacter,
  puaHexKey,
} from '../lib/known-pairs';

const CSS_PLAIN =
  '@font-face{font-family:DNMrHsV173Pd4pgy;font-display:block;src:url(https://lf6-awef.bytetos.com/obj/awesome-font/c/dc027189e0ba4cd.woff2)format("woff2"),url(https://lf3-awef.bytetos.com/obj/awesome-font/c/dc027189e0ba4cd.woff2)format("woff2");font-weight:400;}' +
  '@font-face{font-family:DNMrHsV173Pd4pgy;font-display:block;src:url(https://lf6-awef.bytetos.com/obj/awesome-font/c/dc027189e0ba4cd-500.woff2)format("woff2");font-weight:500;}' +
  '@font-face{font-family:DNMrHsV173Pd4pgy;font-display:block;src:url(https://lf6-awef.bytetos.com/obj/awesome-font/c/dc027189e0ba4cd-700.woff2)format("woff2");font-weight:700;}';

const CSS_JSON_ESCAPED =
  '"css":"@font-face{font-family:DNMrHsV173Pd4pgy;font-display:block;src:url(https:\\u002F\\u002Flf6-awef.bytetos.com\\u002Fobj\\u002Fawesome-font\\u002Fc\\u002Fdc027189e0ba4cd.woff2)format(\\"woff2\\"),url(https:\\u002F\\u002Flf3-awef.bytetos.com\\u002Fobj\\u002Fawesome-font\\u002Fc\\u002Fdc027189e0ba4cd.woff2)format(\\"woff2\\");font-weight:400;}"';

const PAGE = `<!doctype html><html><head><title>Book</title><style>${CSS_PLAIN}</style></head><body>
<div class="muye-reader-box font-DNMrHsV173Pd4pgy muye-reader-content-16 " style="font-family:DNMrHsV173Pd4pgy, -apple-system, sans-serif">
  <div class="muye-reader-box-header"><h1 class="muye-reader-title">第1章 要挟校花</h1></div>
  <div class="muye-reader-content noselect"><div><p>“俞栀${String.fromCodePoint(0xe54c)}，我屮你个dog太阳的……”</p><p>陈澈&amp;朋友&lt;test&gt;</p></div><p></p></div>
  <div class="muye-reader-btns"><button><span>下一章</span></button></div>
</div>
<script>window.__STATE__ = {${CSS_JSON_ESCAPED}};</script>
</body></html>`;

describe('fontKeyFromUrl', () => {
  test('strips extension and weight suffix', () => {
    expect(fontKeyFromUrl('https://lf6-awef.bytetos.com/obj/awesome-font/c/dc027189e0ba4cd.woff2')).toBe('dc027189e0ba4cd');
    expect(fontKeyFromUrl('https://lf6-awef.bytetos.com/obj/awesome-font/c/dc027189e0ba4cd-500.woff2')).toBe('dc027189e0ba4cd');
    expect(fontKeyFromUrl('https://example.com/fonts/AbCd1234-700.woff2?x=1#y')).toBe('abcd1234');
  });
  test('rejects invalid URLs', () => {
    expect(() => fontKeyFromUrl('not a url')).toThrow();
    expect(() => fontKeyFromUrl('https://example.com/fonts/noextension')).toThrow();
    expect(() => fontKeyFromUrl('https://example.com/fonts/bad key!.woff2')).toThrow();
  });
});

describe('extractFontFaces / discoverReaderFonts', () => {
  test('parses plain and JSON-escaped CSS and de-duplicates', () => {
    const faces = extractFontFaces(PAGE);
    expect(faces.length).toBe(3);
    expect(faces.map((f) => f.weight).sort()).toEqual([400, 500, 700]);
    expect(faces.every((f) => f.family === 'DNMrHsV173Pd4pgy')).toBe(true);
    const regular = faces.find((f) => f.weight === 400)!;
    expect(regular.woff2Url).toBe('https://lf6-awef.bytetos.com/obj/awesome-font/c/dc027189e0ba4cd.woff2');
    expect(regular.sources.some((s) => s.url === 'https://lf3-awef.bytetos.com/obj/awesome-font/c/dc027189e0ba4cd.woff2')).toBe(true);
  });

  test('discovers primary regular font and weights', () => {
    const d = discoverReaderFonts(PAGE);
    expect(d.family).toBe('DNMrHsV173Pd4pgy');
    expect(d.primary.weight).toBe(400);
    expect(d.primary.key).toBe('dc027189e0ba4cd');
    expect(d.primary.url).toBe('https://lf6-awef.bytetos.com/obj/awesome-font/c/dc027189e0ba4cd.woff2');
    expect([...d.weights.keys()].sort()).toEqual([400, 500, 700]);
    expect([...d.weights.values()].every((w) => w.key === 'dc027189e0ba4cd')).toBe(true);
  });

  test('throws when no font-face CSS exists', () => {
    expect(() => discoverReaderFonts('<html><body>nothing</body></html>')).toThrow(/No @font-face/);
  });
});

describe('extractReaderContent', () => {
  test('extracts title and non-empty paragraphs, decodes entities, ignores buttons', () => {
    const c = extractReaderContent(PAGE);
    expect(c.title).toBe('第1章 要挟校花');
    expect(c.paragraphs.length).toBe(2);
    expect(c.paragraphs[0].startsWith('“俞栀')).toBe(true);
    expect(c.paragraphs[0]).toContain('dog太阳的');
    expect(c.paragraphs[1]).toBe('陈澈&朋友<test>');
  });
});

describe('decodePuaText', () => {
  test('replaces PUA codes and reports missing ones', () => {
    const map = { e54c: '子', e000: 'X' };
    const text = '俞栀\uE54C，\uE000\uDB80\uDC00';
    const r = decodePuaText(text, map);
    expect(r.text).toBe('俞栀子，X\uDB80\uDC00');
    expect(r.replaced).toBe(2);
    expect(r.missing).toEqual(['f0000']);
    expect(r.leftoverPua).toBe(true);
    const ok = decodePuaText('俞栀\uE54C', { e54c: '子' });
    expect(ok.text).toBe('俞栀子');
    expect(ok.missing).toEqual([]);
    expect(ok.leftoverPua).toBe(false);
  });
});

describe('known-pair and map key helpers', () => {
  test('known pairs catch mismatches', () => {
    const map = { e54c: '子', e521: '我' };
    const good = checkKnownPairs({ e54c: '子', e521: '我' }, map);
    expect(good.applicable).toBe(true);
    expect(good.checked).toBe(2);
    expect(good.mismatches).toEqual([]);
    const bad = checkKnownPairs({ e54c: '子', e521: '你' }, map);
    expect(bad.mismatches).toEqual([{ code: 'e521', expected: '你', actual: '我' }]);
    expect(checkKnownPairs(undefined, map).applicable).toBe(false);
  });

  test('PUA key/codepoint helpers', () => {
    expect(isPuaCodePoint(0xe000)).toBe(true);
    expect(isPuaCodePoint(0xf8ff)).toBe(true);
    expect(isPuaCodePoint(0xf0000)).toBe(true);
    expect(isPuaCodePoint(0x4e00)).toBe(false);
    expect(puaHexKey(0xe54c)).toBe('e54c');
    expect(puaHexKey(0xf0000)).toBe('f0000');
    expect(isValidPuaKey('e54c')).toBe(true);
    expect(isValidPuaKey('E54C')).toBe(false);
    expect(isValidPuaKey('e54')).toBe(false);
    expect(isValidPuaKey('f0000')).toBe(true); // supplementary-plane PUA code, 5 hex digits
    expect(isValidPuaKey('F0000')).toBe(false);
    expect(isValidPuaKey('e000f')).toBe(false); // in the gap between BMP and plane-15 PUA
    expect(isSingleUnicodeCharacter('子')).toBe(true);
    expect(isSingleUnicodeCharacter('子a')).toBe(false);
    expect(isSingleUnicodeCharacter('')).toBe(false);
  });

  test('base weight inference', () => {
    expect(baseWeightNameFromSubsetPostscript('SourceHanSansSCNormal')).toBe('Normal');
    expect(baseWeightNameFromSubsetPostscript('SourceHanSansSCMedium')).toBe('Medium');
    expect(baseWeightNameFromSubsetPostscript('SourceHanSansSCBold')).toBe('Bold');
    expect(baseWeightNameFromSubsetPostscript('SourceHanSansSC-Regular')).toBe('Regular');
    expect(baseWeightNameFromSubsetPostscript('OtherFont')).toBeNull();
  });

  test('text script stats', () => {
    const s = textScriptStats('你好，world 123!\n');
    expect(s.han).toBe(2);
    expect(s.ascii).toBe(8);
    expect(s.visible).toBe(12);
  });
});
