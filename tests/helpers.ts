import { loadConfig, type Config, type ConfigOverrides } from "../src/config";
import { LibraryDb } from "../src/db";
import { EventHub } from "../src/events";
import { LibraryService } from "../src/library";
import { FanqieAppClient } from "../src/upstream/app/client";
import { APP_SHARED_KEY, aesCbcEncrypt } from "../src/upstream/app/signer";
import { FanqieClient, type FetchLike } from "../src/upstream/fanqie";
import { PuaDecoder, type PuaMapFile } from "../src/upstream/pua";
import type { BookRecord, DirectoryEntry } from "../src/types";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";

export const TEST_FONT_KEY = "testfont";

export const TEST_PUA_MAP: PuaMapFile = {
  version: 1,
  fonts: {
    [TEST_FONT_KEY]: {
      url: `https://example.test/awesome-font/${TEST_FONT_KEY}.woff2`,
      map: {
        e001: "测",
        e002: "试",
        e003: "小",
        e004: "说",
        e005: "第",
        e006: "一",
        e007: "章",
        e008: "。",
      },
    },
  },
};

export const BOOK_ID = "7246248681131740175";
export const BOOK_ID_2 = "7246249594810860092";

export function testConfig(overrides: ConfigOverrides = {}): Config {
  return loadConfig(
    {},
    {
      dataDir: "/tmp/fanqie-test-unused",
      webDir: "/tmp/fanqie-test-web-unused",
      minRequestIntervalMs: 0,
      requestJitterMs: 0,
      appMinRequestIntervalMs: 0,
      appRequestJitterMs: 0,
      commentMinRequestIntervalMs: 0,
      browseMinRequestIntervalMs: 0,
      updateIntervalMinutes: 60,
      requestTimeoutMs: 1000,
      ...overrides,
    },
  );
}

export function jsonUpstream(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
}

export function bookInfoPayload(
  bookId: string,
  overrides: Record<string, unknown> = {},
): unknown {
  return {
    code: 0,
    data: {
      bookId,
      bookName: "测试小说",
      authorName: "测试作者",
      abstract: "这是一本测试小说。",
      wordNumber: "1234",
      thumbUrl: "https://example.test/cover.jpg",
      lastChapterTitle: "第3章 终章",
      ...overrides,
    },
  };
}

export function directoryEntry(
  itemId: string,
  title: string,
  order: number,
  locked = false,
): Record<string, unknown> {
  return {
    itemId,
    title,
    volume_name: "第一卷",
    needPay: locked ? 1 : 0,
    isChapterLock: locked,
    isPaidPublication: false,
    isPaidStory: false,
    realChapterOrder: String(order + 1),
  };
}

export function directoryPayload(entries: Array<Record<string, unknown>>): unknown {
  return {
    code: 0,
    data: {
      allItemIds: entries.map((e) => e.itemId),
      volumeNameList: ["第一卷"],
      chapterListWithVolume: [entries],
    },
  };
}

export function readerHtml(
  title: string,
  paragraphs: string[],
  fontKey = TEST_FONT_KEY,
): string {
  return `<!DOCTYPE html><html lang="zh"><head><title>${title}_番茄小说</title>
<style>@font-face{font-family:TestFont;font-display:block;src:url(https://lf6-awef.bytetos.com/obj/awesome-font/c/${fontKey}.woff2)format("woff2")}</style>
</head><body><h1 class="muye-reader-title">${title}</h1>
<div class="muye-reader-content noselect"><div>${paragraphs
    .map((p) => `<p>${p}</p>`)
    .join("")}</div></div>
<div class="muye-reader-btns"></div></body></html>`;
}

export function appXhtml(title: string, paragraphs: string[]): string {
  const esc = (text: string) =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return (
    `<?xml version="1.0" encoding="utf-8" standalone="no"?>` +
    `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">` +
    `<html><head></head><body idx="40000"><h1 class="chapterTitle1"><blk>${esc(title)}</blk></h1>` +
    paragraphs
      .map((p, i) => `<p idx="${i}" p_idx="40000"><blk p_idx="${i}">${esc(p)}</blk></p>`)
      .join("") +
    `</body></html>`
  );
}

export interface FakeAppGatewayOptions {
  chapters?: Map<string, string> | Record<string, string>;
  omit?: Iterable<string>;
  emptyResponses?: number;
  invalidContentOnce?: boolean;
  authorSpeaks?: Map<string, string> | Record<string, string>;
  onBatch?: (itemIds: string[], bookId: string) => void;
  /** Raw app book objects served by multi-detail, keyed by book ID. */
  details?: Record<string, Record<string, unknown>>;
}

/** A raw app book object as returned by search, category and detail endpoints. */
export function appBookFixture(
  bookId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    book_id: bookId,
    book_name: "测试小说",
    author: "测试作者",
    abstract: "这是一本测试小说。",
    book_abstract_v2: "这是一本测试小说。\n第二行简介。",
    category: "都市日常",
    category_schema: JSON.stringify([
      { category_id: 261, name: "都市日常", schema: "dragon1967://x" },
      { category_id: 36, name: "重生", schema: "dragon1967://y" },
    ]),
    tags: "都市日常,重生",
    pure_category_tags: "都市日常,单女主",
    score: "9.3",
    read_count: "57972",
    read_cnt_text: "5.8万人在读",
    word_number: "526155",
    serial_count: "211",
    creation_status: "1",
    gender: "1",
    role: "夏黎",
    roles: JSON.stringify(["夏黎"]),
    high_quality_tags: "多人五星长评,新人作家",
    first_chapter_title: "第1章 开始",
    last_chapter_title: "第211章 最新",
    last_chapter_update_time: "1797503159",
    create_time: "2026-08-15T17:17:21+08:00",
    thumb_url: "https://p3-novel.example/cover.image?x=1",
    ...overrides,
  };
}

export interface FakeAppGateway {
  fetchImpl: FetchLike;
  chapters: Map<string, string>;
  omit: Set<string>;
  emptyResponses: number;
  invalidContentOnce: boolean;
  state: {
    deviceRegistrations: number;
    keyRegistrations: number;
    premiumRequests: number;
    batchRequests: number;
    batchSizes: number[];
    keyVersions: number[];
    detailRequests: number;
  };
}

/**
 * In-memory stand-in for the Fanqie app gateway. It speaks the real request
 * shapes and encrypts chapter payloads with the shared/registered keys, so the
 * app client can be exercised fully offline.
 */
export function createFakeAppGateway(options: FakeAppGatewayOptions = {}): FakeAppGateway {
  const chapters =
    options.chapters instanceof Map
      ? options.chapters
      : new Map(Object.entries(options.chapters ?? {}));
  const omit = new Set(options.omit ?? []);
  const authorSpeaks =
    options.authorSpeaks instanceof Map
      ? options.authorSpeaks
      : new Map(Object.entries(options.authorSpeaks ?? {}));
  const state = {
    deviceRegistrations: 0,
    keyRegistrations: 0,
    premiumRequests: 0,
    batchRequests: 0,
    batchSizes: [] as number[],
    keyVersions: [] as number[],
    detailRequests: 0,
  };
  let keyCounter = 0;
  let activeKey = new Uint8Array(16).fill(1);
  let activeKeyver = 1000;
  const gateway: FakeAppGateway = {
    chapters,
    omit,
    emptyResponses: options.emptyResponses ?? 0,
    invalidContentOnce: options.invalidContentOnce ?? false,
    state,
    fetchImpl: async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      if (
        parsed.hostname === "i.snssdk.com" &&
        parsed.pathname.startsWith("/service/2/device_register")
      ) {
        state.deviceRegistrations += 1;
        const deviceId = String(8100000000000000000n + BigInt(state.deviceRegistrations));
        const installId = String(8200000000000000000n + BigInt(state.deviceRegistrations));
        return json({
          device_id: Number(deviceId.slice(-15)),
          device_id_str: deviceId,
          install_id_str: installId,
          install_id: Number(installId.slice(-15)),
        });
      }
      if (parsed.pathname === "/reading/user/privilege/add/v") {
        state.premiumRequests += 1;
        return json({
          code: 0,
          data: { expire_time: String(Math.floor(Date.now() / 1000) + 2_592_000) },
        });
      }
      if (parsed.pathname === "/reading/crypt/registerkey") {
        state.keyRegistrations += 1;
        keyCounter += 1;
        activeKey = new Uint8Array(16).fill(keyCounter + 1);
        activeKeyver = 1000 + keyCounter;
        state.keyVersions.push(activeKeyver);
        const iv = randomBytes(16);
        const ct = aesCbcEncrypt(APP_SHARED_KEY, iv, activeKey);
        return json({
          code: 0,
          data: {
            key: Buffer.concat([iv, ct]).toString("base64"),
            keyver: activeKeyver,
          },
        });
      }
      if (parsed.pathname === "/reading/reader/batch_full/v") {
        state.batchRequests += 1;
        const itemIds = (parsed.searchParams.get("item_ids") ?? "").split(",").filter(Boolean);
        const bookId = parsed.searchParams.get("book_id") ?? "";
        state.batchSizes.push(itemIds.length);
        options.onBatch?.(itemIds, bookId);
        if (gateway.emptyResponses > 0) {
          gateway.emptyResponses -= 1;
          return new Response(new Uint8Array(0), { status: 200 });
        }
        if (gateway.invalidContentOnce) {
          gateway.invalidContentOnce = false;
          const invalid: Record<string, unknown> = {};
          for (const id of itemIds) {
            invalid[id] = { code: 0, content: "Invalid", key_version: activeKeyver };
          }
          return json({ code: 0, data: invalid });
        }
        const data: Record<string, unknown> = {};
        for (const id of itemIds) {
          if (omit.has(id)) continue;
          const xhtml = chapters.get(id);
          if (xhtml === undefined) continue;
          const iv = randomBytes(16);
          const gz = gzipSync(Buffer.from(xhtml, "utf8"));
          const ct = aesCbcEncrypt(activeKey, iv, gz);
          data[id] = {
            code: 0,
            item_id: id,
            compress_status: 1,
            key_version: activeKeyver,
            author_speak: authorSpeaks.get(id) ?? "",
            content: Buffer.concat([iv, ct]).toString("base64"),
          };
        }
        return json({ code: 0, data });
      }
      if (parsed.pathname === "/reading/bookapi/multi-detail/v/") {
        state.detailRequests += 1;
        const ids = (parsed.searchParams.get("book_id") ?? "").split(",").filter(Boolean);
        const data = ids.flatMap((id) => (options.details?.[id] ? [options.details[id]] : []));
        return json({ code: 0, message: "SUCCESS", data });
      }
      return new Response("not found", { status: 404 });
    },
  };
  return gateway;
}

export interface FakeUpstream {
  info?: (bookId: string) => Response | Promise<Response>;
  directory?: (bookId: string) => Response | Promise<Response>;
  reader?: (itemId: string) => Response | Promise<Response>;
  other?: (url: string, init?: RequestInit) => Response | Promise<Response>;
}

export function fakeFetch(upstream: FakeUpstream): FetchLike {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://fanqienovel.com/api/book/info")) {
      if (!upstream.info) throw new Error(`unexpected info request ${url}`);
      const bookId = new URL(url).searchParams.get("bookId") ?? "";
      return upstream.info(bookId);
    }
    if (url.startsWith("https://fanqienovel.com/api/reader/directory/detail")) {
      if (!upstream.directory) throw new Error(`unexpected directory request ${url}`);
      const bookId = new URL(url).searchParams.get("bookId") ?? "";
      return upstream.directory(bookId);
    }
    if (url.startsWith("https://fanqienovel.com/reader/")) {
      if (!upstream.reader) throw new Error(`unexpected reader request ${url}`);
      const itemId = url.split("/").pop() ?? "";
      return upstream.reader(itemId);
    }
    if (upstream.other) return upstream.other(url, init);
    throw new Error(`unexpected URL ${url}`);
  };
}

export interface TestEnv {
  config: Config;
  db: LibraryDb;
  hub: EventHub;
  client: FanqieClient;
  appClient: FanqieAppClient;
  service: LibraryService;
}

export function createTestEnv(options: {
  fetchImpl?: FetchLike;
  appFetchImpl?: FetchLike;
  now?: () => number;
  random?: () => number;
  chapterRetryDelaysMs?: number[];
  cooldownDelayMs?: (streak: number) => number;
  updateIntervalMinutes?: number;
  maxChapterAttempts?: number;
} = {}): TestEnv {
  const config = testConfig({
    updateIntervalMinutes: options.updateIntervalMinutes ?? 60,
    maxChapterAttempts: options.maxChapterAttempts,
  });
  const db = new LibraryDb(":memory:");
  const hub = new EventHub();
  const client = new FanqieClient({
    config,
    fetchImpl: options.fetchImpl,
  });
  const appClient = new FanqieAppClient({
    config,
    fetchImpl:
      options.appFetchImpl ??
      (async () => {
        throw new Error("unexpected app gateway request in this test");
      }),
    cachePath: null,
    roundDelayMs: 0,
    now: options.now,
    log: () => undefined,
  });
  const service = new LibraryService({
    config,
    db,
    client,
    appClient,
    hub,
    now: options.now,
    random: options.random ?? (() => 0.5),
    chapterRetryDelaysMs: options.chapterRetryDelaysMs ?? [5, 5, 5],
    cooldownDelayMs: options.cooldownDelayMs ?? (() => 50),
    checkFailureDelayMs: 5,
    checkFailureDelayMaxMs: 10,
    log: () => undefined,
  });
  return { config, db, hub, client, appClient, service };
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
  intervalMs = 10,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export function insertBookForWorker(
  env: TestEnv,
  entries: DirectoryEntry[],
  options: { queueNew?: boolean; bookId?: string; paused?: boolean } = {},
): BookRecord {
  const bookId = options.bookId ?? BOOK_ID;
  const now = Date.now();
  env.db.upsertBook(
    {
      bookId,
      title: "测试小说",
      author: "测试作者",
      coverUrl: null,
      description: "简介",
      serialStatus: "unknown",
      wordCount: 100,
      latestChapterTitle: entries.at(-1)?.title ?? null,
    },
    { sourceInput: bookId, autoUpdate: false, now, nextCheckAt: null },
  );
  env.db.refreshDirectory(bookId, entries, { now, queueNew: options.queueNew ?? true });
  if (options.paused) env.db.setBookPaused(bookId, true, now);
  return env.db.getBook(bookId)!;
}

export function waitTick(ms = 15): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
