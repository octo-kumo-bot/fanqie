import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FanqieAppClient } from "../src/upstream/app/client";
import {
  parseChapterCommentSummary,
  parseCommentPage,
  parseReplyPage,
} from "../src/upstream/app/comments";
import { UpstreamError } from "../src/upstream/errors";
import { createFakeAppGateway, testConfig } from "./helpers";

const BOOK_ID = "7246248681131740175";
const CHAPTER_ID = "7246248906823205411";

function summaryFixture() {
  return {
    BaseResp: { StatusCode: 0 },
    code: 0,
    data: {
      item_version: "",
      data: {
        "0": { count: 3, is_author_comment: true },
        "10": { count: 7, is_author_comment: false },
        "90": { count: 0, is_author_comment: true },
        "10000": { count: 169, is_author_comment: false },
        "86": { count: 0, is_author_comment: false },
        bad: { count: 99 },
      },
    },
  };
}

function paragraphListFixture() {
  return {
    BaseResp: { StatusCode: 0 },
    code: 0,
    message: "success",
    data: {
      common_list_info: { cursor: "20", has_more: true, total: 3 },
      extra: { fold_type: 0, para_content: "第一段正文" },
      data_list: [
        {
          comment: {
            comment_id: "7254078665902146364",
            common: {
              content: {
                text: "哈哈哈 <&>",
                image_data_list: {
                  image_data: [
                    {
                      web_url: "https://img.example/a.webp",
                      dynamic_url: "javascript:alert(1)",
                      width: 140,
                      height: 112,
                    },
                  ],
                },
              },
              create_timestamp: 1692347592,
              group_id: CHAPTER_ID,
              status: 1,
              user_info: {
                base_info: {
                  user_name: "书友甲",
                  user_avatar: "https://img.example/a.png",
                  user_id: "123",
                },
                user_tag: {
                  is_author: false,
                  is_vip: true,
                  is_blue_vip: false,
                  sticker: { is_worn: true, sticker: { name: "金粉" } },
                },
              },
            },
            expand: {
              book_id: BOOK_ID,
              para_src_content: "第一段正文",
              digg_count: 99,
            },
            stat: { digg_count: 5, reply_count: 2 },
            user_action: { author: 0, is_author_stick: true, user_digg: false },
          },
          data_type: 4,
        },
        {
          comment: {
            comment_id: "7254078665902146365",
            common: {
              content: { text: "作者回复" },
              create_timestamp: 1692347600,
              status: 1,
              user_info: {
                base_info: { user_name: "作者君", user_id: "456" },
                user_tag: { is_author: true, is_vip: false },
              },
            },
            stat: { digg_count: 100, reply_count: 0 },
            user_action: { author: 1, user_digg: true },
          },
        },
        {
          comment: {
            comment_id: "hidden-status",
            common: { content: { text: "已删除" }, status: 0 },
          },
        },
        {
          comment: {
            comment_id: "empty-content",
            common: { content: { text: "" }, status: 1 },
          },
        },
      ],
    },
  };
}

function replyListFixture() {
  return {
    BaseResp: { StatusCode: 0 },
    code: 0,
    data: {
      comment_list_info: { cursor: "1", has_more: true, total: 11 },
      reply_list: [
        {
          Common: {
            status: 1,
            content: {
              text: "回复[奸笑]",
              image_data_list: {
                image_data: [{ web_url: "https://img.example/b.webp", width: 463, height: 180 }],
              },
            },
            create_timestamp: 1714227532,
            user_info: {
              base_info: { user_name: "用户名52556310", user_id: "378660881706872" },
              user_tag: { is_author: false, is_vip: false },
            },
          },
          reply_id: "7362542788255400729",
          reply_to_comment_id: "7254078665902146364",
          reply_to_reply_id: "7362542788255400700",
          reply_to_user_info: { base_info: { user_name: "书友甲" } },
          stat: { digg_count: 2, reply_count: 0 },
          user_action: { author: 0, user_digg: false },
        },
        {
          common: {
            status: 1,
            content: { text: "第二条回复" },
            create_timestamp: 1714227600,
            user_info: {
              base_info: { user_name: "书友乙", user_id: "999" },
              user_tag: { is_author: true, is_vip: true },
            },
          },
          reply_id: "7362542788255400730",
          reply_to_reply_id: "",
          stat: { digg_count: 0, reply_count: 0 },
          user_action: {},
        },
      ],
    },
  };
}

describe("comment parsers", () => {
  test("summary splits paragraph counts and chapter-title comments", () => {
    const summary = parseChapterCommentSummary(summaryFixture(), BOOK_ID, CHAPTER_ID);
    expect(summary.bookId).toBe(BOOK_ID);
    expect(summary.chapterId).toBe(CHAPTER_ID);
    expect(summary.paragraphs).toEqual({
      "0": { count: 3, authorCommented: true },
      "10": { count: 7, authorCommented: false },
      "90": { count: 0, authorCommented: true },
    });
    expect(summary.chapterTitleCount).toBe(169);
    expect(summary.chapterTitleAuthorCommented).toBe(false);
    expect(summary.totalCount).toBe(179);
  });

  test("paragraph comment page parses users, badges, images, stats, and quote", () => {
    const page = parseCommentPage(paragraphListFixture());
    expect(page.total).toBe(3);
    expect(page.cursor).toBe("20");
    expect(page.hasMore).toBe(true);
    expect(page.paraQuote).toBe("第一段正文");
    expect(page.items).toHaveLength(2);
    const first = page.items[0]!;
    expect(first).toMatchObject({
      id: "7254078665902146364",
      text: "哈哈哈 <&>",
      author: "书友甲",
      userId: "123",
      avatarUrl: "https://img.example/a.png",
      isAuthor: false,
      isVip: true,
      badge: "金粉",
      createdAt: 1692347592000,
      likes: 5,
      liked: false,
      replyCount: 2,
      replyTo: null,
      authorLiked: false,
      authorPinned: true,
    });
    expect(first.images).toEqual([
      { url: "https://img.example/a.webp", width: 140, height: 112 },
    ]);
    const second = page.items[1]!;
    expect(second).toMatchObject({
      id: "7254078665902146365",
      author: "作者君",
      isAuthor: true,
      likes: 100,
      liked: true,
      authorLiked: true,
      authorPinned: false,
    });
  });

  test("reply page handles Common/common casing and reply-to-user names", () => {
    const page = parseReplyPage(replyListFixture());
    expect(page.total).toBe(11);
    expect(page.cursor).toBe("1");
    expect(page.hasMore).toBe(true);
    expect(page.items).toHaveLength(2);
    const first = page.items[0]!;
    expect(first).toMatchObject({
      id: "7362542788255400729",
      text: "回复[奸笑]",
      author: "用户名52556310",
      likes: 2,
      replyTo: "书友甲",
      isAuthor: false,
    });
    expect(first.images[0]).toEqual({ url: "https://img.example/b.webp", width: 463, height: 180 });
    const second = page.items[1]!;
    expect(second.replyTo).toBeNull();
    expect(second.isAuthor).toBe(true);
    expect(second.isVip).toBe(true);
  });

  test("non-zero API codes throw UpstreamError and unusable cursors are not advertised", () => {
    expect(() => parseCommentPage({ code: 103001, message: "参数错误" })).toThrow(UpstreamError);
    const page = parseCommentPage({
      code: 0,
      data: {
        common_list_info: { cursor: "not-numeric", has_more: true, total: 1 },
        data_list: [],
      },
    });
    expect(page.hasMore).toBe(false);
    expect(page.cursor).toBeNull();
  });
});

describe("FanqieAppClient comment methods", () => {
  test("sends the expected signed payloads and parses summary, lists, chapter comments, and replies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fanqie-comments-"));
    const gateway = createFakeAppGateway({ chapters: {} });
    const calls: Array<{
      kind: string;
      url: URL;
      headers: Record<string, string>;
      body?: any;
    }> = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(rawUrl);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      let body: any;
      if (url.pathname.startsWith("/novel/commentapi/")) {
        if (typeof init?.body === "string") body = JSON.parse(init.body);
        else if (init?.body instanceof Uint8Array) {
          body = JSON.parse(new TextDecoder().decode(init.body));
        }
      }
      if (url.pathname.startsWith("/novel/commentapi/idea/list/")) {
        calls.push({ kind: "summary", url, headers });
        return new Response(JSON.stringify(summaryFixture()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname.startsWith("/novel/commentapi/comment/list/")) {
        calls.push({ kind: "comments", url, headers, body });
        return new Response(JSON.stringify(paragraphListFixture()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname.startsWith("/novel/commentapi/reply/list/")) {
        calls.push({ kind: "replies", url, headers, body });
        return new Response(JSON.stringify(replyListFixture()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return gateway.fetchImpl(input, init);
    };
    const client = new FanqieAppClient({
      config: testConfig({ dataDir: dir }),
      fetchImpl,
      cachePath: join(dir, "app-session.json"),
      roundDelayMs: 0,
      log: () => undefined,
    });

    const summary = await client.getChapterCommentSummary(BOOK_ID, CHAPTER_ID);
    expect(summary.paragraphs["10"]).toEqual({ count: 7, authorCommented: false });
    expect(summary.chapterTitleCount).toBe(169);

    const para = await client.getParagraphComments(BOOK_ID, CHAPTER_ID, 0, { sort: "hot" });
    expect(para.items).toHaveLength(2);
    expect(para.cursor).toBe("20");

    const chapter = await client.getChapterComments(BOOK_ID, CHAPTER_ID, {
      sort: "latest",
      cursor: "20",
    });
    expect(chapter.items).toHaveLength(2);

    const replies = await client.getCommentReplies(BOOK_ID, CHAPTER_ID, "7254078665902146364", {
      cursor: "1",
    });
    expect(replies.items[0]!.replyTo).toBe("书友甲");
    expect(replies.hasMore).toBe(true);

    const summaryCall = calls.find((c) => c.kind === "summary")!;
    expect(summaryCall.url.searchParams.get("book_id")).toBe(BOOK_ID);
    expect(summaryCall.url.searchParams.get("item_id")).toBe(CHAPTER_ID);
    expect(summaryCall.url.searchParams.get("device_id")).toMatch(/^\d+$/);
    expect(summaryCall.headers["x-argus"]).toBeTruthy();
    expect(summaryCall.headers["x-ladon"]).toBeTruthy();
    expect(summaryCall.headers["x-khronos"]).toMatch(/^\d+$/);

    const commentCalls = calls.filter((c) => c.kind === "comments");
    expect(commentCalls).toHaveLength(2);
    expect(commentCalls[0]!.body).toMatchObject({
      comment_source: 2,
      server_channel: 0,
      group_id: CHAPTER_ID,
      group_type: 15,
      comment_type: 1,
      sort: 1,
      count: 20,
      business_param: {
        book_id: BOOK_ID,
        item_id: CHAPTER_ID,
        para_index: 0,
        version: "1",
        item_version: "1",
        need_count: true,
      },
    });
    expect(commentCalls[0]!.headers["Comment-Source"]).toBe("2");
    expect(commentCalls[0]!.headers["Server-Channel"]).toBe("0");
    expect(commentCalls[0]!.headers["x-ss-stub"]).toHaveLength(32);
    expect(commentCalls[1]!.body).toMatchObject({
      sort: 3,
      cursor: "20",
      business_param: { para_index: 10000 },
    });

    const replyCall = calls.find((c) => c.kind === "replies")!;
    expect(replyCall.url.pathname).toContain("/novel/commentapi/reply/list/7254078665902146364/v1/");
    expect(replyCall.body).toMatchObject({
      comment_id: "7254078665902146364",
      comment_source: 502,
      comment_type: 1,
      count: 10,
      group_id: CHAPTER_ID,
      group_type: 15,
      server_channel: 0,
      cursor: "1",
      business_param: {
        book_id: BOOK_ID,
        item_id: CHAPTER_ID,
        version: "1",
        item_version: "1",
        need_count: false,
      },
    });
    expect(replyCall.headers["Comment-Source"]).toBe("502");
  });

  test("validates paragraph indices, cursors, and IDs before making requests", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fanqie-comments-invalid-"));
    let fetchCalls = 0;
    const client = new FanqieAppClient({
      config: testConfig({ dataDir: dir }),
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response("not expected", { status: 500 });
      },
      cachePath: null,
      roundDelayMs: 0,
      log: () => undefined,
    });
    await expect(client.getParagraphComments(BOOK_ID, CHAPTER_ID, 10000)).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(client.getParagraphComments(BOOK_ID, CHAPTER_ID, -1)).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(
      client.getParagraphComments(BOOK_ID, CHAPTER_ID, 0, { cursor: "abc" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      client.getChapterComments(BOOK_ID, CHAPTER_ID, { sort: "top" as any }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      client.getCommentReplies(BOOK_ID, CHAPTER_ID, "bad-id"),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      client.getChapterCommentSummary("bad", CHAPTER_ID),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(fetchCalls).toBe(0);
  });
});
