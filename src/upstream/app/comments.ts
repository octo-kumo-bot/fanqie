import { UpstreamError } from "../errors";

export type CommentSort = "hot" | "latest";

export interface CommentImage {
  url: string;
  width: number;
  height: number;
}

export interface CommentItem {
  id: string;
  text: string;
  author: string;
  userId: string;
  avatarUrl: string | null;
  isAuthor: boolean;
  isVip: boolean;
  badge: string | null;
  images: CommentImage[];
  createdAt: number | null;
  likes: number;
  liked: boolean;
  replyCount: number;
  replyTo: string | null;
  authorLiked: boolean;
  authorPinned: boolean;
}

export interface CommentPage {
  items: CommentItem[];
  total: number;
  cursor: string | null;
  hasMore: boolean;
  paraQuote: string | null;
}

export interface ReplyPage {
  items: CommentItem[];
  total: number;
  cursor: string | null;
  hasMore: boolean;
}

export interface ParagraphCommentMeta {
  count: number;
  authorCommented: boolean;
}

export interface ChapterCommentSummary {
  bookId: string;
  chapterId: string;
  paragraphs: Record<string, ParagraphCommentMeta>;
  chapterTitleCount: number;
  chapterTitleAuthorCommented: boolean;
  totalCount: number;
}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}

function int(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function bool(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

function truncateRunes(value: string, max: number): string {
  if (value.length <= max) return value;
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join("");
}

function httpUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function normalizeCursor(raw: unknown, hasMore: boolean): string | null {
  if (!hasMore) return null;
  const cursor = str(raw).trim();
  return /^\d{1,20}$/.test(cursor) ? cursor : null;
}

function assertSuccess(raw: unknown): Json {
  const root = asObject(raw);
  if (!root) {
    throw new UpstreamError("upstream_changed", "Fanqie comment API returned invalid data");
  }
  const code = root.code === undefined ? int(asObject(root.BaseResp)?.StatusCode) : int(root.code);
  if (code !== 0) {
    const message = str(root.message ?? root.msg) || "unknown error";
    throw new UpstreamError(
      "upstream_unavailable",
      `Fanqie comment API rejected the request (code ${code}: ${message})`,
      { retryable: false, httpStatus: 502 },
    );
  }
  return root;
}

function parseImages(content: Json): CommentImage[] {
  const holder = asObject(content.image_data_list);
  let rawList: unknown[] = asArray(holder?.image_data);
  if (rawList.length === 0 && asObject(holder?.image_data)) {
    rawList = Object.values(holder!.image_data as Json);
  }
  const images: CommentImage[] = [];
  for (const raw of rawList) {
    const image = asObject(raw);
    if (!image) continue;
    const url = httpUrl(
      str(image.web_url) ||
        str(image.expand_web_url) ||
        str(image.dynamic_url) ||
        str(image.web_uri),
    );
    if (!url) continue;
    images.push({
      url,
      width: Math.max(0, int(image.width)),
      height: Math.max(0, int(image.height)),
    });
    if (images.length >= 9) break;
  }
  return images;
}

interface ParsedAuthor {
  author: string;
  userId: string;
  avatarUrl: string | null;
  isAuthor: boolean;
  isVip: boolean;
  badge: string | null;
}

function parseAuthor(common: Json): ParsedAuthor {
  const userInfo = asObject(common.user_info) ?? {};
  const base = asObject(userInfo.base_info) ?? {};
  const tag = asObject(userInfo.user_tag) ?? {};
  const stickerWrap = asObject(tag.sticker);
  const sticker = asObject(stickerWrap?.sticker);
  const badge =
    stickerWrap && bool(stickerWrap.is_worn) && str(sticker?.name)
      ? truncateRunes(str(sticker?.name), 32)
      : null;
  const name = truncateRunes(str(base.user_name).trim() || "番茄书友", 200);
  return {
    author: name,
    userId: str(base.user_id) || str(userInfo.user_id),
    avatarUrl: httpUrl(str(base.user_avatar) || str(userInfo.expand_user_avatar)),
    isAuthor: bool(tag.is_author),
    isVip: bool(tag.is_vip) || bool(tag.is_blue_vip),
    badge,
  };
}

function parseCommentRow(row: unknown): CommentItem | null {
  const rowObj = asObject(row);
  const comment = asObject(rowObj?.comment);
  if (!rowObj || !comment) return null;
  const common = asObject(comment.common);
  if (!common) return null;
  const status = common.status;
  if (status !== undefined && int(status) !== 1) return null;
  const id = str(comment.comment_id).trim();
  if (!id || id.length > 120) return null;
  const content = asObject(common.content) ?? {};
  const text = truncateRunes(str(content.text), 20_000);
  const images = parseImages(content);
  if (!text.trim() && images.length === 0) return null;
  const authorInfo = parseAuthor(common);
  const stat = asObject(comment.stat) ?? asObject(rowObj.stat) ?? {};
  const expand = asObject(comment.expand) ?? {};
  const likesRaw = stat.digg_count ?? expand.digg_count ?? 0;
  const createdSec = int(common.create_timestamp);
  const action = asObject(comment.user_action) ?? {};
  return {
    id,
    text,
    ...authorInfo,
    images,
    createdAt: createdSec > 0 ? createdSec * 1000 : null,
    likes: Math.max(0, int(likesRaw)),
    liked: bool(action.user_digg),
    replyCount: Math.max(0, int(stat.reply_count)),
    replyTo: null,
    authorLiked: int(action.author) > 0 || bool(action.author_digg),
    authorPinned: bool(action.is_author_stick),
  };
}

export function parseCommentPage(raw: unknown): CommentPage {
  const root = assertSuccess(raw);
  const data = asObject(root.data) ?? {};
  const info =
    asObject(data.common_list_info) ?? asObject(data.comment_list_info) ?? {};
  const extra = asObject(data.extra) ?? {};
  const rows = asArray(data.data_list);
  const items: CommentItem[] = [];
  const seen = new Set<string>();
  for (const row of rows.slice(0, 100)) {
    const item = parseCommentRow(row);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  const hasMore = bool(info.has_more);
  const cursor = normalizeCursor(info.cursor, hasMore);
  const total = Math.max(0, int(info.total));
  const quote = str(extra.para_content).trim();
  return {
    items,
    total,
    cursor,
    hasMore: hasMore && cursor !== null,
    paraQuote: quote ? truncateRunes(quote, 2000) : null,
  };
}

export function parseReplyPage(raw: unknown): ReplyPage {
  const root = assertSuccess(raw);
  const data = asObject(root.data) ?? {};
  const info =
    asObject(data.comment_list_info) ?? asObject(data.common_list_info) ?? {};
  const rows = asArray(data.reply_list);
  const items: CommentItem[] = [];
  const seen = new Set<string>();
  for (const row of rows.slice(0, 100)) {
    const rowObj = asObject(row);
    if (!rowObj) continue;
    const common = asObject(rowObj.Common) ?? asObject(rowObj.common);
    if (!common) continue;
    if (common.status !== undefined && int(common.status) !== 1) continue;
    const id = str(rowObj.reply_id).trim();
    if (!id || id.length > 120) continue;
    const content = asObject(common.content) ?? {};
    const text = truncateRunes(str(content.text), 20_000);
    const images = parseImages(content);
    if (!text.trim() && images.length === 0) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const authorInfo = parseAuthor(common);
    const stat = asObject(rowObj.stat) ?? {};
    const action = asObject(rowObj.user_action) ?? {};
    const createdSec = int(common.create_timestamp);
    let replyTo: string | null = null;
    const toReplyId = str(rowObj.reply_to_reply_id);
    if (toReplyId && toReplyId !== "0") {
      const toBase = asObject(asObject(rowObj.reply_to_user_info)?.base_info);
      const toName = str(toBase?.user_name).trim();
      if (toName) replyTo = truncateRunes(toName, 200);
    }
    items.push({
      id,
      text,
      ...authorInfo,
      images,
      createdAt: createdSec > 0 ? createdSec * 1000 : null,
      likes: Math.max(0, int(stat.digg_count)),
      liked: bool(action.user_digg),
      replyCount: Math.max(0, int(stat.reply_count)),
      replyTo,
      authorLiked: int(action.author) > 0 || bool(action.author_digg),
      authorPinned: false,
    });
  }
  const hasMore = bool(info.has_more);
  const cursor = normalizeCursor(info.cursor, hasMore);
  return {
    items,
    total: Math.max(0, int(info.total)),
    cursor,
    hasMore: hasMore && cursor !== null,
  };
}

export function parseChapterCommentSummary(
  raw: unknown,
  bookId: string,
  chapterId: string,
): ChapterCommentSummary {
  const root = assertSuccess(raw);
  const data = asObject(root.data) ?? {};
  let inner = asObject(data.data);
  if (!inner) inner = data;
  const paragraphs: Record<string, ParagraphCommentMeta> = {};
  let chapterTitleCount = 0;
  let chapterTitleAuthorCommented = false;
  let totalCount = 0;
  for (const [key, value] of Object.entries(inner)) {
    const index = Number(key);
    if (!/^\d+$/.test(key) || !Number.isInteger(index) || index < 0 || index > 10_000) {
      continue;
    }
    const entry = asObject(value);
    if (!entry) continue;
    const count = Math.max(0, int(entry.count));
    const authorCommented = bool(entry.is_author_comment);
    if (count === 0 && !authorCommented) continue;
    totalCount += count;
    if (index === 10_000) {
      chapterTitleCount = count;
      chapterTitleAuthorCommented = authorCommented;
    } else {
      paragraphs[String(index)] = { count, authorCommented };
    }
  }
  return {
    bookId,
    chapterId,
    paragraphs,
    chapterTitleCount,
    chapterTitleAuthorCommented,
    totalCount,
  };
}
