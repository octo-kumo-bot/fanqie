import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FanqieAppClient } from "../src/upstream/app/client";
import { sm3 } from "../src/upstream/app/sm3";
import {
  bytesToHex,
  md5Hex,
  signAppRequest,
  ttEncrypt,
} from "../src/upstream/app/signer";
import {
  normalizeAuthorNote,
  parseAppXhtmlContent,
  parseAppXhtmlParagraphs,
} from "../src/upstream/app/xhtml";
import { RiskControlError } from "../src/upstream/errors";
import {
  appXhtml,
  createFakeAppGateway,
  testConfig,
  waitTick,
} from "./helpers";

let tempRoot = "";
beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "fanqie-app-client-"));
});
afterAll(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

function clientWithDir(dir: string, fetchImpl: typeof fetch | any, roundDelayMs = 0) {
  return new FanqieAppClient({
    config: testConfig({ dataDir: dir }),
    fetchImpl,
    roundDelayMs,
    log: () => undefined,
  });
}

describe("SM3 and signing primitives", () => {
  test("SM3 matches published test vectors", () => {
    expect(bytesToHex(sm3(new TextEncoder().encode("abc")))).toBe(
      "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0",
    );
    expect(bytesToHex(sm3(new Uint8Array()))).toBe(
      "1ab21d8355cfa17f8e61194831e81a8f22bec8c728fefb747ed035eb5082aa2b",
    );
    expect(bytesToHex(sm3(new TextEncoder().encode("abcd".repeat(16))))).toBe(
      "debe9ff92275b8a138604889c18e5a4d6fdb70e5387e5765293dcba39c0c5732",
    );
  });

  test("signAppRequest returns gateway headers deterministically for fixed entropy", () => {
    const url =
      "https://reading.snssdk.com/reading/reader/batch_full/v?iid=1&device_id=2&version_name=7.0.1.32&device_type=P30&os_version=10";
    const rng = (size: number) => new Uint8Array(size).fill(7);
    const body = new TextEncoder().encode('{"hello":"world"}');
    const headers = signAppRequest(url, body, { nowMs: 1_700_000_000_123, rng });
    expect(headers["x-khronos"]).toBe("1700000000");
    expect(headers["x-ss-req-ticket"]).toBe("1700000000123");
    expect(headers["x-ss-stub"]).toBe(md5Hex(body));
    expect(headers["x-argus"]?.length).toBeGreaterThan(40);
    expect(headers["x-ladon"]?.length).toBeGreaterThan(20);
    const ladonPrefix = Buffer.from(headers["x-ladon"]!, "base64").subarray(0, 4);
    expect([...ladonPrefix]).toEqual([7, 7, 7, 7]);
    const again = signAppRequest(url, body, { nowMs: 1_700_000_000_123, rng });
    expect(again).toEqual(headers);
    const noBody = signAppRequest(url, undefined, { nowMs: 1_700_000_000_123, rng });
    expect(noBody["x-ss-stub"]).toBeUndefined();
    expect(noBody["x-argus"]).not.toBe(headers["x-argus"]);
  });

  test("TTEncrypt output has the v5 header framing and deterministic layout", () => {
    const rng = (size: number) => new Uint8Array(size).fill(3);
    const out = ttEncrypt(new TextEncoder().encode('{"a":1}'), rng);
    expect([...out.subarray(0, 6)]).toEqual([116, 99, 5, 16, 0, 0]);
    expect([...out.subarray(6, 38)]).toEqual(new Array(32).fill(3));
    expect(out.length).toBeGreaterThan(38 + 16);
  });

  test("app XHTML parser extracts paragraphs without the heading", () => {
    const xhtml = appXhtml("第11章 标题", ["第一段 & 内容。", "第二段 <标签>。"]);
    expect(parseAppXhtmlParagraphs(xhtml)).toEqual(["第一段 & 内容。", "第二段 <标签>。"]);
    expect(parseAppXhtmlParagraphs("<html><body><p>only text</p></body></html>")).toEqual([
      "only text",
    ]);
    expect(parseAppXhtmlParagraphs("<html><body><h1>只</h1></body></html>")).toEqual([]);
  });

  test("app XHTML parser preserves explicit paragraph indices and cleans author notes", () => {
    const xhtml =
      `<html><body><h1 class="chapterTitle1" idx="10000"><blk>标题</blk></h1>` +
      `<p idx="0"><blk>第一段</blk></p><p idx="4"><blk>第二段</blk></p></body></html>`;
    expect(parseAppXhtmlContent(xhtml)).toEqual({
      paragraphs: ["第一段", "第二段"],
      paragraphIndices: [0, 4],
    });
    expect(normalizeAuthorNote("<p>作者的话 &amp; 求票</p>")).toBe("作者的话 & 求票");
    expect(normalizeAuthorNote('{"text":"结构化作者说"}')).toBe("结构化作者说");
    expect(normalizeAuthorNote("   ")).toBeNull();
    expect(normalizeAuthorNote(null)).toBeNull();
  });
});

describe("FanqieAppClient", () => {
  test("provisions once, batches 30 chapters per request, decrypts, and reuses its cache", async () => {
    const chapters = new Map<string, string>();
    const ids: string[] = [];
    for (let i = 1; i <= 35; i++) {
      const id = String(1100000000 + i);
      ids.push(id);
      chapters.set(id, appXhtml(`第${i}章`, [`第${i}章正文。`]));
    }
    const gateway = createFakeAppGateway({ chapters });
    const dir = join(tempRoot, "cache-flow");
    const client = clientWithDir(dir, gateway.fetchImpl);
    const results = await client.fetchChapters(ids, "7246248681131740175");
    expect(results.size).toBe(35);
    for (let i = 0; i < ids.length; i++) {
      const res = results.get(ids[i]!)!;
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(parseAppXhtmlParagraphs(res.xhtml)).toEqual([`第${i + 1}章正文。`]);
      }
    }
    expect(gateway.state.deviceRegistrations).toBe(1);
    expect(gateway.state.premiumRequests).toBe(1);
    expect(gateway.state.keyRegistrations).toBe(1);
    expect(gateway.state.batchRequests).toBe(2);
    expect(gateway.state.batchSizes).toEqual([30, 5]);

    const cacheFile = join(dir, "app-session.json");
    expect(statSync(cacheFile).mode & 0o777).toBe(0o600);

    const client2 = clientWithDir(dir, gateway.fetchImpl);
    const second = await client2.fetchChapters([ids[0]!], "7246248681131740175");
    expect(second.get(ids[0]!)?.ok).toBe(true);
    expect(gateway.state.deviceRegistrations).toBe(1);
    expect(gateway.state.premiumRequests).toBe(1);
    expect(gateway.state.keyRegistrations).toBe(1);
    expect(gateway.state.batchRequests).toBe(3);
  });

  test("refreshes an expired chapter key and retries the batch", async () => {
    const gateway = createFakeAppGateway({
      chapters: { "1200000001": appXhtml("第1章", ["正文。"]) },
      invalidContentOnce: true,
    });
    const client = clientWithDir(join(tempRoot, "key-refresh"), gateway.fetchImpl);
    const results = await client.fetchChapters(["1200000001"], "7246248681131740175");
    expect(results.get("1200000001")?.ok).toBe(true);
    expect(gateway.state.keyRegistrations).toBe(2);
    expect(gateway.state.keyVersions).toHaveLength(2);
    expect(gateway.state.batchRequests).toBe(2);
    expect(gateway.state.deviceRegistrations).toBe(1);
  });

  test("recovers from a rejected device (empty response) and retries", async () => {
    const gateway = createFakeAppGateway({
      chapters: { "1300000001": appXhtml("第1章", ["正文。"]) },
      emptyResponses: 1,
    });
    const client = clientWithDir(join(tempRoot, "device-recovery"), gateway.fetchImpl);
    const results = await client.fetchChapters(["1300000001"], "7246248681131740175");
    expect(results.get("1300000001")?.ok).toBe(true);
    expect(gateway.state.deviceRegistrations).toBe(2);
    expect(gateway.state.keyRegistrations).toBe(2);
    expect(gateway.state.batchRequests).toBe(2);
  });

  test("throws RiskControlError if a fresh device is also rejected", async () => {
    const gateway = createFakeAppGateway({ emptyResponses: 10 });
    const client = clientWithDir(join(tempRoot, "device-rejected"), gateway.fetchImpl);
    await expect(
      client.fetchChapters(["1400000001"], "7246248681131740175"),
    ).rejects.toBeInstanceOf(RiskControlError);
    expect(gateway.state.deviceRegistrations).toBe(2);
    expect(gateway.state.batchRequests).toBe(2);
  });

  test("retries chapters omitted from a partial response in a later round", async () => {
    const gateway = createFakeAppGateway({
      chapters: {
        "1500000001": appXhtml("第1章", ["正文一。"]),
        "1500000002": appXhtml("第2章", ["正文二。"]),
      },
    });
    let dropSecondOnce = true;
    const appFetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const response = await gateway.fetchImpl(input, init);
      if (dropSecondOnce && url.includes("/reading/reader/batch_full/v")) {
        dropSecondOnce = false;
        const json = (await response.json()) as { data?: Record<string, unknown> };
        if (json.data) delete json.data["1500000002"];
        return new Response(JSON.stringify(json), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return response;
    };
    const client = clientWithDir(join(tempRoot, "partial"), appFetchImpl);
    const results = await client.fetchChapters(["1500000001", "1500000002"], "7246248681131740175");
    expect(results.get("1500000001")?.ok).toBe(true);
    expect(results.get("1500000002")?.ok).toBe(true);
    expect(gateway.state.batchRequests).toBe(2);
    expect(gateway.state.deviceRegistrations).toBe(1);
  });

  test("reports per-chapter gateway errors without failing the whole batch", async () => {
    const gateway = createFakeAppGateway({
      chapters: {
        "1600000001": appXhtml("第1章", ["正文一。"]),
        "1600000002": appXhtml("第2章", ["正文二。"]),
      },
    });
    const appFetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const response = await gateway.fetchImpl(input, init);
      if (url.includes("/reading/reader/batch_full/v")) {
        const json = (await response.json()) as { data?: Record<string, any> };
        if (json.data?.["1600000002"]) json.data["1600000002"] = { code: 9001, content: "" };
        return new Response(JSON.stringify(json), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return response;
    };
    const client = clientWithDir(join(tempRoot, "per-item-error"), appFetchImpl);
    const results = await client.fetchChapters(["1600000001", "1600000002"], "7246248681131740175");
    expect(results.get("1600000001")?.ok).toBe(true);
    const failed = results.get("1600000002")!;
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe("app_code_9001");
      expect(failed.retryable).toBe(false);
    }
  });
});
