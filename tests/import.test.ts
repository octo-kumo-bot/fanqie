import { describe, expect, test } from "bun:test";
import {
  FanqieClient,
  isAllowedUpstreamHost,
  parseImportInput,
  type FetchLike,
} from "../src/upstream/fanqie";
import { UpstreamError } from "../src/upstream/errors";
import { testConfig } from "./helpers";

const ID = "7246248681131740175";

function clientWith(fetchImpl: FetchLike): FanqieClient {
  return new FanqieClient({ config: testConfig(), fetchImpl });
}

describe("parseImportInput", () => {
  test("accepts raw book IDs", () => {
    expect(parseImportInput(`  ${ID}  `)).toEqual({ kind: "bookId", bookId: ID });
  });

  test("extracts IDs from share text", () => {
    expect(parseImportInput(`推荐《测试》 ${ID} 快来看`)).toEqual({
      kind: "bookId",
      bookId: ID,
    });
  });

  test("accepts Fanqie page URLs inside share text", () => {
    expect(
      parseImportInput(`好书推荐 https://fanqienovel.com/page/${ID}?enter_from=share 快来`),
    ).toEqual({ kind: "bookId", bookId: ID });
  });

  test("accepts bookId query parameters and reader links", () => {
    expect(
      parseImportInput(`https://fanqienovel.com/page?book_id=${ID}`),
    ).toEqual({ kind: "bookId", bookId: ID });
    const parsed = parseImportInput(
      "https://fanqienovel.com/reader/7246248906823205411?from=share",
    );
    expect(parsed.kind).toBe("reader");
    if (parsed.kind === "reader") expect(parsed.itemId).toBe("7246248906823205411");
  });

  test("treats short links as links to resolve", () => {
    const parsed = parseImportInput("推荐好书 https://changdunovel.com/t/abcdef/ 来看");
    expect(parsed.kind).toBe("link");
  });

  test("rejects arbitrary domains, IPs, credentials, and invalid input", () => {
    for (const bad of [
      "",
      "not a link",
      "https://evil.example/page/7246248681131740175",
      "http://127.0.0.1:8080/page/7246248681131740175",
      "https://fanqienovel.com.evil.example/page/7246248681131740175",
      "https://user:pass@fanqienovel.com/page/7246248681131740175",
      "http://[::1]/page/7246248681131740175",
    ]) {
      expect(() => parseImportInput(bad)).toThrow(UpstreamError);
    }
  });

  test("allows only Fanqie/Changdunovel domains", () => {
    expect(isAllowedUpstreamHost("fanqienovel.com")).toBe(true);
    expect(isAllowedUpstreamHost("www.fanqienovel.com")).toBe(true);
    expect(isAllowedUpstreamHost("changdunovel.com")).toBe(true);
    expect(isAllowedUpstreamHost("fanqienovel.com.attacker.test")).toBe(false);
    expect(isAllowedUpstreamHost("notfanqienovel.com")).toBe(false);
  });
});

describe("resolveImport", () => {
  test("resolves a short-link 302 without touching other hosts", async () => {
    const calls: string[] = [];
    const client = clientWith(async (input) => {
      const url = String(input);
      calls.push(url);
      return new Response(null, {
        status: 302,
        headers: { location: `https://fanqienovel.com/page/${ID}?enter_from=share` },
      });
    });
    const resolved = await client.resolveImport("https://changdunovel.com/t/abc/");
    expect(resolved.bookId).toBe(ID);
    expect(calls).toHaveLength(1);
  });

  test("honors numeric book_id query parameters without fetching", async () => {
    const client = clientWith(async () => {
      throw new Error("should not fetch");
    });
    const resolved = await client.resolveImport(
      "https://changdunovel.com/wap/share-v2.html?book_id=1111111111111111111",
    );
    expect(resolved.bookId).toBe("1111111111111111111");
  });

  test("extracts bookId from a share page when no direct ID is present", async () => {
    const client = clientWith(async () =>
      new Response(`<html><script>window.__DATA__ = {"bookId":"${ID}"}</script></html>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    );
    const resolved = await client.resolveImport("https://changdunovel.com/wap/share-v2.html?x=1");
    expect(resolved.bookId).toBe(ID);
  });

  test("follows a reader link and reads the book ID from its page", async () => {
    let seen = "";
    const client = clientWith(async (input) => {
      seen = String(input);
      return new Response(`<html><script>{"chapterData":{"bookId":"${ID}","itemId":"1"}}</script></html>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });
    const resolved = await client.resolveImport(
      "https://fanqienovel.com/reader/7246248906823205411",
    );
    expect(resolved.bookId).toBe(ID);
    expect(seen).toContain("/reader/7246248906823205411");
  });

  test("rejects a redirect to a non-allowlisted host", async () => {
    const client = clientWith(async () =>
      new Response(null, { status: 302, headers: { location: "http://127.0.0.1:38520/secret" } }),
    );
    await expect(
      client.resolveImport("https://changdunovel.com/t/redir/"),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  test("rejects a share page with no book ID", async () => {
    const client = clientWith(async () =>
      new Response("<html>nothing useful</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    );
    await expect(
      client.resolveImport("https://changdunovel.com/t/empty/"),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});
