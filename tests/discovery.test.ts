import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFetchHandler } from "../src/http/server";
import {
  parseAppBook,
  parseCategoryDirectory,
  parseCategoryPage,
  parseRankIds,
  parseSearchPage,
  parseSuggestions,
} from "../src/upstream/app/discovery";
import { UpstreamError } from "../src/upstream/errors";
import {
  BOOK_ID,
  BOOK_ID_2,
  appBookFixture,
  createFakeAppGateway,
  createTestEnv,
  fakeFetch,
  jsonUpstream,
} from "./helpers";

const BOOK_ID_3 = "7246249594810860093";

describe("discovery parsers", () => {
  test("parseAppBook normalizes scores, status, tags, categories and URLs", () => {
    const book = parseAppBook(appBookFixture(BOOK_ID))!;
    expect(book).toMatchObject({
      id: BOOK_ID,
      title: "测试小说",
      author: "测试作者",
      abstract: "这是一本测试小说。\n第二行简介。",
      category: "都市日常",
      categories: [
        { id: 261, name: "都市日常" },
        { id: 36, name: "重生" },
      ],
      tags: ["都市日常", "重生", "单女主"],
      score: 9.3,
      readCount: 57972,
      wordCount: 526155,
      chapterCount: 211,
      serialStatus: "ongoing",
      gender: "male",
      roles: ["夏黎"],
      qualityTags: ["多人五星长评", "新人作家"],
      firstChapterTitle: "第1章 开始",
      lastChapterTitle: "第211章 最新",
      lastUpdatedAt: 1797503159000,
      coverUrl: "https://p3-novel.example/cover.image?x=1",
    });
    expect(book.createdAt).toBe(Date.parse("2026-08-15T17:17:21+08:00"));

    const unrated = parseAppBook(
      appBookFixture(BOOK_ID, {
        score: "0",
        creation_status: "0",
        gender: "0",
        thumb_url: "javascript:alert(1)",
        expand_thumb_url: "",
        roles: null,
        role: "甲,乙",
      }),
    )!;
    expect(unrated.score).toBeNull();
    expect(unrated.serialStatus).toBe("completed");
    expect(unrated.gender).toBe("female");
    expect(unrated.coverUrl).toBeNull();
    expect(unrated.roles).toEqual(["甲", "乙"]);

    expect(parseAppBook({ book_id: "abc", book_name: "x" })).toBeNull();
    expect(parseAppBook({ book_id: BOOK_ID, book_name: "" })).toBeNull();
  });

  test("parseSearchPage flattens result cells, skips non-books and duplicates", () => {
    const page = parseSearchPage(
      {
        code: 0,
        has_more: true,
        next_offset: 10,
        data: [
          { cell_id: 1000, book_data: [appBookFixture(BOOK_ID)] },
          { cell_id: 1001, show_type: 7, cell_name: "相关话题" },
          { cell_id: 1002, book_data: [appBookFixture(BOOK_ID), appBookFixture(BOOK_ID_2, { book_name: "第二本" })] },
        ],
      },
      "测试",
    );
    expect(page.items.map((b) => b.title)).toEqual(["测试小说", "第二本"]);
    expect(page.nextOffset).toBe(10);
    expect(parseSearchPage({ code: 0, has_more: false, next_offset: 20, data: [] }, "x").nextOffset).toBeNull();
    expect(() => parseSearchPage({ code: 110, message: "denied" }, "x")).toThrow(UpstreamError);
  });

  test("parseSuggestions keeps book IDs only for title suggestions", () => {
    const suggestions = parseSuggestions({
      code: 0,
      data: {
        query_result: ["诡秘之主", "诡秘复苏"],
        query_result_v2: [
          { name: "诡秘之主", keyword: "0", word_type_str: "hot_word" },
          { name: "诡秘复苏", keyword: "6918022276038265863", word_type_str: "title" },
          { name: "诡秘复苏", keyword: "6918022276038265863", word_type_str: "title" },
          { name: "爱潜水的乌贼", keyword: "1", word_type_str: "author" },
        ],
      },
    });
    expect(suggestions).toEqual([
      { text: "诡秘之主", bookId: null, kind: "keyword" },
      { text: "诡秘复苏", bookId: "6918022276038265863", kind: "title" },
      { text: "爱潜水的乌贼", bookId: null, kind: "author" },
    ]);
    expect(parseSuggestions({ code: 0, data: { query_result: ["甲", "乙"] } }).map((s) => s.text)).toEqual(["甲", "乙"]);
  });

  test("parseCategoryDirectory groups categories by dimension", () => {
    const dir = parseCategoryDirectory(
      {
        code: 0,
        data: {
          hot_category: null,
          down_category: [
            { id: 7, name: "玄幻", dim: "1048576", cover: "http://p3.example/a.image" },
            { id: 19, name: "系统", dim: "2097152" },
            { id: 91, name: "多女主", dim: "3145728" },
            { id: 62, name: "文化历史", dim: "1" },
            { id: 7, name: "玄幻", dim: "1048576" },
            { id: 0, name: "坏数据" },
          ],
        },
      },
      "male",
    );
    expect(dir.categories).toEqual([
      { id: 7, name: "玄幻", group: "theme", coverUrl: "http://p3.example/a.image" },
      { id: 19, name: "系统", group: "plot", coverUrl: null },
      { id: 91, name: "多女主", group: "role", coverUrl: null },
      { id: 62, name: "文化历史", group: "other", coverUrl: null },
    ]);
  });

  test("parseCategoryPage reads books, paging and filter options; null data means no results", () => {
    const page = parseCategoryPage(
      {
        code: 0,
        data: {
          offset: 20,
          has_more: true,
          category: { id: 261, name: "都市日常", description: "轻松愉快的都市二三事" },
          rule: {
            sort_by: [
              { name: "综合", value: "0" },
              { name: "评分", value: "12" },
            ],
            book_status: [
              { name: "全部", value: "2" },
              { name: "完结", value: "0" },
            ],
            word_type: [{ name: "100万字以下", value: "1" }],
            sub_category: [
              { name: "全部", value: "0" },
              { name: "打脸", value: "522" },
              { name: "bad", value: "x" },
            ],
          },
          book_info: [appBookFixture(BOOK_ID)],
        },
      },
      261,
    );
    expect(page.category).toEqual({ id: 261, name: "都市日常", description: "轻松愉快的都市二三事" });
    expect(page.nextOffset).toBe(20);
    expect(page.items).toHaveLength(1);
    expect(page.filters.sort.map((o) => o.value)).toEqual(["0", "12"]);
    expect(page.filters.sub).toEqual([
      { value: "0", label: "全部" },
      { value: "522", label: "打脸" },
    ]);
    const empty = parseCategoryPage({ code: 0, message: "SUCCESS", data: null }, 261);
    expect(empty.items).toEqual([]);
    expect(empty.nextOffset).toBeNull();
  });

  test("parseRankIds takes IDs, positions and reader counts only", () => {
    const rank = parseRankIds({
      code: 0,
      data: {
        rankVersion: "1797546000",
        total_num: 100,
        book_list: [
          { bookId: BOOK_ID, bookName: "伪", currentPos: 1, rankPosDiff: 0, read_count: "453724" },
          { bookId: BOOK_ID_2, currentPos: 2, rankPosDiff: -3, read_count: "1000" },
          { bookId: "bad", currentPos: 3 },
        ],
      },
    });
    expect(rank).toEqual({
      total: 100,
      version: "1797546000",
      entries: [
        { bookId: BOOK_ID, rank: 1, rankChange: 0, readCount: 453724 },
        { bookId: BOOK_ID_2, rank: 2, rankChange: -3, readCount: 1000 },
      ],
    });
  });
});

// ---------------------------------------------------------------------------
// Service + HTTP

function discoveryEnv(options: { rankResponse?: unknown } = {}) {
  const details = {
    [BOOK_ID]: appBookFixture(BOOK_ID, { book_name: "第一名" }),
    [BOOK_ID_2]: appBookFixture(BOOK_ID_2, { book_name: "第二名", score: "8.1" }),
  };
  const gateway = createFakeAppGateway({ details });
  const calls: string[] = [];
  const urls: URL[] = [];
  const appFetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    calls.push(url.pathname);
    urls.push(url);
    const json = (data: unknown) => jsonUpstream(data);
    if (url.pathname === "/reading/bookapi/search/page/v/") {
      return json({
        code: 0,
        has_more: true,
        next_offset: 10,
        query: url.searchParams.get("query"),
        data: [{ book_data: [details[BOOK_ID]] }, { book_data: [details[BOOK_ID_2]] }],
      });
    }
    if (url.pathname === "/reading/bookapi/search/suggest/v/") {
      return json({ code: 0, data: { query_result: ["测试小说"] } });
    }
    if (url.pathname === "/reading/bookapi/new_category/front/v/") {
      return json({
        code: 0,
        data: {
          down_category: [
            { id: url.searchParams.get("gender") === "1" ? 261 : 3, name: "分类", dim: "1048576" },
          ],
        },
      });
    }
    if (url.pathname === "/reading/bookapi/new_category/landing/v/") {
      return json({
        code: 0,
        data: {
          offset: 20,
          has_more: false,
          category: { id: Number(url.searchParams.get("category_id")), name: "都市日常" },
          rule: { sort_by: [{ name: "评分", value: "12" }] },
          book_info: [details[BOOK_ID_2]],
          echo: Object.fromEntries(url.searchParams),
        },
      });
    }
    return gateway.fetchImpl(input, init);
  };
  const webCalls: string[] = [];
  const fetchImpl = fakeFetch({
    other: (url) => {
      webCalls.push(url);
      if (url.startsWith("https://fanqienovel.com/api/rank/category/list")) {
        return jsonUpstream(
          options.rankResponse ?? {
            code: 0,
            data: {
              total_num: 3,
              rankVersion: "1797546000",
              book_list: [
                { bookId: BOOK_ID_2, currentPos: 1, rankPosDiff: 2, read_count: "900000" },
                // Missing from the detail response: dropped from the board.
                { bookId: BOOK_ID_3, currentPos: 2, rankPosDiff: 0, read_count: "800000" },
                { bookId: BOOK_ID, currentPos: 3, rankPosDiff: -1, read_count: "700000" },
              ],
            },
          },
        );
      }
      throw new Error(`unexpected web request ${url}`);
    },
  });
  const env = createTestEnv({ fetchImpl, appFetchImpl });
  return { env, gateway, calls, urls, webCalls };
}

describe("discovery service", () => {
  test("rankings are enriched with app details, keep rank order and mark library books", async () => {
    const { env, gateway, webCalls } = discoveryEnv();
    env.db.upsertBook(
      {
        bookId: BOOK_ID,
        title: "第一名",
        author: "测试作者",
        coverUrl: null,
        description: "",
        serialStatus: "unknown",
        wordCount: 1,
        latestChapterTitle: null,
      },
      { sourceInput: BOOK_ID, autoUpdate: false, now: 1, nextCheckAt: null },
    );
    const events: string[] = [];
    env.hub.subscribe((event) => events.push(event));

    const rank = await env.service.discoverRank({ gender: "female", type: "new", categoryId: 1139, offset: 0 });
    expect(rank.items.map((b) => [b.rank, b.title, b.rankChange, b.readCount, b.inLibrary])).toEqual([
      [1, "第二名", 2, 900000, false],
      [3, "第一名", -1, 700000, true],
    ]);
    expect(rank.total).toBe(3);
    expect(rank.nextOffset).toBeNull();
    const url = new URL(webCalls[0]!);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      gender: "0",
      rankMold: "1",
      category_id: "1139",
      offset: "0",
      limit: "20",
    });
    expect(gateway.state.detailRequests).toBe(1);

    // Seeing a library book in discovery refreshes its stored stats.
    expect(env.service.getBookDetail(BOOK_ID).book).toMatchObject({
      score: 9.3,
      readCount: 700000,
      category: "都市日常",
      serialStatus: "ongoing",
    });
    expect(events).toContain("book.updated");

    // Cached: no further upstream requests.
    await env.service.discoverRank({ gender: "female", type: "new", categoryId: 1139, offset: 0 });
    expect(webCalls).toHaveLength(1);
    expect(gateway.state.detailRequests).toBe(1);

    await expect(
      env.service.discoverRank({ gender: "male", type: "read", categoryId: 1139, offset: 0 }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      env.service.discoverRank({ gender: "female", type: "read", categoryId: 1139, offset: 5 }),
    ).rejects.toMatchObject({ status: 400 });
    env.db.close();
  });

  test("search is cached and deduplicated while in flight", async () => {
    const { env, calls } = discoveryEnv();
    const [a, b] = await Promise.all([
      env.service.discoverSearch("  测试   小说 ", 0),
      env.service.discoverSearch("测试 小说", 0),
    ]);
    expect(a.query).toBe("测试 小说");
    expect(a.items.map((x) => x.title)).toEqual(["第一名", "第二名"]);
    expect(b).toEqual(a);
    expect(a.nextOffset).toBe(10);
    await env.service.discoverSearch("测试 小说", 0);
    expect(calls.filter((p) => p === "/reading/bookapi/search/page/v/")).toHaveLength(1);
    await expect(env.service.discoverSearch("   ", 0)).rejects.toMatchObject({ status: 400 });
    env.db.close();
  });
});

describe("discovery HTTP API", () => {
  const BASE = "http://127.0.0.1:38520";
  let tmpRoot = "";
  let webDir = "";
  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "fanqie-disc-"));
    webDir = join(tmpRoot, "dist");
    mkdirSync(webDir, { recursive: true });
    writeFileSync(join(webDir, "index.html"), "<!doctype html><div id=app></div>");
  });
  afterAll(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  const get = (handler: (req: Request) => Promise<Response>, path: string) =>
    handler(new Request(`${BASE}${path}`, { headers: { Host: "127.0.0.1:38520" } }));

  test("routes return discovery data and validate parameters", async () => {
    const { env, urls } = discoveryEnv();
    const handler = createFetchHandler(env.service, { ...env.config, webDir });

    const search = await get(handler, `/api/discover/search?q=${encodeURIComponent("测试")}&offset=0`);
    expect(search.status).toBe(200);
    const searchBody = (await search.json()) as any;
    expect(searchBody.items).toHaveLength(2);
    expect(searchBody.items[0]).toMatchObject({ id: BOOK_ID, score: 9.3, inLibrary: false });

    const suggest = await get(handler, `/api/discover/suggest?q=${encodeURIComponent("测")}`);
    expect(((await suggest.json()) as any).suggestions).toEqual([{ text: "测试小说", bookId: null, kind: "keyword" }]);
    const emptySuggest = await get(handler, "/api/discover/suggest?q=");
    expect(((await emptySuggest.json()) as any).suggestions).toEqual([]);

    const cats = await get(handler, "/api/discover/categories?gender=female");
    expect(((await cats.json()) as any).categories[0].id).toBe(3);

    const list = await get(handler, "/api/discover/categories/261?gender=male&sort=12&status=0&words=1&sub=522&offset=20");
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as any;
    expect(listBody.items[0].id).toBe(BOOK_ID_2);
    expect(listBody.nextOffset).toBeNull();
    expect(listBody.filters.sort).toEqual([{ value: "12", label: "评分" }]);

    const boards = await get(handler, "/api/discover/ranks");
    const boardsBody = (await boards.json()) as any;
    expect(boardsBody.types).toEqual(["read", "new"]);
    expect(boardsBody.genders.map((g: any) => g.gender)).toEqual(["male", "female"]);

    const rank = await get(handler, "/api/discover/ranks/male/read/261");
    expect(rank.status).toBe(200);
    expect(((await rank.json()) as any).items.map((b: any) => b.rank)).toEqual([1, 3]);

    const book = await get(handler, `/api/discover/books/${BOOK_ID_2}`);
    expect(((await book.json()) as any).book).toMatchObject({ id: BOOK_ID_2, score: 8.1, inLibrary: false });
    const missing = await get(handler, `/api/discover/books/${BOOK_ID_3}`);
    expect(missing.status).toBe(404);

    for (const bad of [
      "/api/discover/search?q=",
      "/api/discover/search?q=x&offset=-1",
      "/api/discover/categories?gender=other",
      "/api/discover/categories/abc",
      "/api/discover/categories/261?sort=1;2",
      "/api/discover/ranks/male/hot/261",
      "/api/discover/books/not-a-number",
    ]) {
      const res = await get(handler, bad);
      expect([bad, res.status]).toEqual([bad, 400]);
    }
    const post = await handler(
      new Request(`${BASE}/api/discover/search?q=x`, {
        method: "POST",
        headers: { Host: "127.0.0.1:38520", Origin: BASE },
      }),
    );
    expect(post.status).toBe(405);

    // Category filters are forwarded to the app with the verified parameter names.
    const landing = urls.find((u) => u.pathname === "/reading/bookapi/new_category/landing/v/")!;
    expect(Object.fromEntries(landing.searchParams)).toMatchObject({
      category_id: "261",
      gender: "1",
      offset: "20",
      sort_by: "12",
      book_status: "0",
      word_number: "1",
      sub_category_id: "522",
    });
    env.db.close();
  });

  test("upstream verification during discovery starts the shared cooldown", async () => {
    const env = createTestEnv({
      appFetchImpl: async () => new Response("", { status: 429 }),
    });
    await expect(env.service.discoverSearch("测试", 0)).rejects.toMatchObject({ code: "upstream_captcha" });
    expect(env.service.upstreamView().state).toBe("cooldown");
    env.db.close();
  });
});
