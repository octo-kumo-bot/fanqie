import { UpstreamError } from "../errors";

/**
 * Parsers for Fanqie's book discovery data: app search, search suggestions,
 * the category directory, category listings, batch book details, and the
 * public web rankings. All upstream text is treated as untrusted and returned
 * as plain strings; URLs are restricted to http(s).
 */

export type DiscoverGender = "male" | "female";
export type SerialState = "ongoing" | "completed" | "unknown";

export interface DiscoverCategoryRef {
  id: number;
  name: string;
}

export interface DiscoverBook {
  id: string;
  title: string;
  author: string;
  coverUrl: string | null;
  abstract: string;
  /** Main category name as shown by the app (e.g. 都市日常). */
  category: string;
  /** Categories with IDs, usable for category browsing. */
  categories: DiscoverCategoryRef[];
  tags: string[];
  /** Reader score 0–10, or null when Fanqie has not rated the book yet. */
  score: number | null;
  /** Current readers ("在读人数"). */
  readCount: number;
  wordCount: number;
  chapterCount: number | null;
  serialStatus: SerialState;
  gender: DiscoverGender | null;
  roles: string[];
  /** Editorial highlight tags from the detail endpoint (e.g. 多人五星长评). */
  qualityTags: string[];
  firstChapterTitle: string | null;
  lastChapterTitle: string | null;
  /** Milliseconds since epoch. */
  lastUpdatedAt: number | null;
  createdAt: number | null;
}

export interface RankedBook extends DiscoverBook {
  rank: number;
  /** Positions moved since the previous ranking (positive = up). */
  rankChange: number;
}

export interface SearchPage {
  query: string;
  items: DiscoverBook[];
  nextOffset: number | null;
}

export interface SearchSuggestion {
  text: string;
  /** Present when the suggestion is a specific book title. */
  bookId: string | null;
  kind: "title" | "author" | "keyword";
}

export type CategoryGroup = "theme" | "role" | "plot" | "other";

export interface CategoryEntry {
  id: number;
  name: string;
  group: CategoryGroup;
  coverUrl: string | null;
}

export interface CategoryDirectory {
  gender: DiscoverGender;
  categories: CategoryEntry[];
}

export interface FilterOption {
  value: string;
  label: string;
}

export interface CategoryPage {
  category: { id: number; name: string; description: string };
  items: DiscoverBook[];
  nextOffset: number | null;
  filters: {
    sort: FilterOption[];
    status: FilterOption[];
    words: FilterOption[];
    sub: FilterOption[];
  };
}

export interface RankIdPage {
  entries: Array<{ bookId: string; rank: number; rankChange: number; readCount: number }>;
  total: number;
  version: string | null;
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
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function int(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  return Array.from(value).slice(0, max).join("");
}

function line(value: unknown, max = 200): string {
  return clip(str(value).replace(/\s+/g, " ").trim(), max);
}

function httpUrl(value: unknown): string | null {
  const raw = str(value).trim();
  if (!raw) return null;
  try {
    const url = new URL(raw.startsWith("//") ? `https:${raw}` : raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function list(value: unknown, max = 20): string[] {
  const out: string[] = [];
  for (const part of str(value).split(/[,，]/)) {
    const item = line(part, 40);
    if (item && !out.includes(item)) out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

function parseJsonString(value: unknown): unknown {
  if (typeof value !== "string" || !value.trim()) return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

const BOOK_ID_RE = /^\d{6,25}$/;

export function isDiscoverBookId(value: string): boolean {
  return BOOK_ID_RE.test(value);
}

function assertOk(raw: unknown, action: string): Json {
  const root = asObject(raw);
  if (!root) {
    throw new UpstreamError("upstream_changed", `Fanqie ${action} returned invalid data`);
  }
  const code = int(root.code);
  if (code !== 0) {
    const message = line(root.message ?? root.msg, 200) || "unknown error";
    throw new UpstreamError(
      "upstream_unavailable",
      `Fanqie ${action} was rejected (code ${code}: ${message})`,
      { retryable: false, httpStatus: 502 },
    );
  }
  return root;
}

function parseCategories(raw: Json): DiscoverCategoryRef[] {
  const out: DiscoverCategoryRef[] = [];
  const seen = new Set<number>();
  for (const entry of asArray(parseJsonString(raw.category_schema))) {
    const obj = asObject(entry);
    const id = int(obj?.category_id);
    const name = line(obj?.name, 40);
    if (id <= 0 || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name });
  }
  if (out.length === 0) {
    for (const entry of asArray(parseJsonString(raw.category_v2))) {
      const obj = asObject(entry);
      const id = int(obj?.ObjectId);
      const name = line(obj?.Name, 40);
      if (id <= 0 || !name || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, name });
    }
  }
  return out.slice(0, 12);
}

function parseSeconds(value: unknown): number | null {
  const n = int(value);
  return n > 1_000_000_000 ? n * 1000 : null;
}

function parseIsoTime(value: unknown): number | null {
  const raw = str(value).trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function parseRoles(raw: Json): string[] {
  const fromJson = asArray(parseJsonString(raw.roles))
    .map((role) => line(role, 40))
    .filter(Boolean);
  if (fromJson.length > 0) return [...new Set(fromJson)].slice(0, 8);
  return list(raw.role, 8);
}

/** Normalize one book object from any app discovery endpoint. */
export function parseAppBook(value: unknown): DiscoverBook | null {
  const raw = asObject(value);
  if (!raw) return null;
  const id = str(raw.book_id).trim();
  if (!BOOK_ID_RE.test(id)) return null;
  const title = line(raw.book_name ?? raw.original_book_name, 200);
  if (!title) return null;
  const scoreRaw = Number(str(raw.score));
  const score = Number.isFinite(scoreRaw) && scoreRaw > 0 && scoreRaw <= 10 ? scoreRaw : null;
  const status = str(raw.creation_status);
  const gender = str(raw.gender);
  const chapters = int(raw.content_chapter_number) || int(raw.serial_count);
  const abstract = clip(str(raw.book_abstract_v2 || raw.abstract).trim(), 4000);
  const tags = list(raw.tags);
  for (const extra of list(raw.pure_category_tags)) if (!tags.includes(extra)) tags.push(extra);
  return {
    id,
    title,
    author: line(raw.author, 100),
    coverUrl: httpUrl(raw.thumb_url) ?? httpUrl(raw.expand_thumb_url) ?? httpUrl(raw.detail_page_thumb_url),
    abstract,
    category: line(raw.category, 40),
    categories: parseCategories(raw),
    tags: tags.slice(0, 20),
    score,
    readCount: Math.max(0, int(raw.read_count)),
    wordCount: Math.max(0, int(raw.word_number)),
    chapterCount: chapters > 0 ? chapters : null,
    serialStatus: status === "0" ? "completed" : status === "1" ? "ongoing" : "unknown",
    gender: gender === "1" ? "male" : gender === "0" ? "female" : null,
    roles: parseRoles(raw),
    qualityTags: list(raw.high_quality_tags, 10),
    firstChapterTitle: line(raw.first_chapter_title) || null,
    lastChapterTitle: line(raw.last_chapter_title) || null,
    lastUpdatedAt: parseSeconds(raw.last_chapter_update_time) ?? parseSeconds(raw.last_publish_time),
    createdAt: parseIsoTime(raw.create_time),
  };
}

function uniqueBooks(values: unknown[], max: number): DiscoverBook[] {
  const out: DiscoverBook[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const book = parseAppBook(value);
    if (!book || seen.has(book.id)) continue;
    seen.add(book.id);
    out.push(book);
    if (out.length >= max) break;
  }
  return out;
}

/** `/reading/bookapi/search/page/v/` */
export function parseSearchPage(raw: unknown, query: string): SearchPage {
  const root = assertOk(raw, "search");
  const books: unknown[] = [];
  for (const cell of asArray(root.data)) {
    const obj = asObject(cell);
    if (!obj) continue;
    for (const book of asArray(obj.book_data)) books.push(book);
  }
  const items = uniqueBooks(books, 50);
  const hasMore = root.has_more === true || str(root.has_more) === "true";
  const next = int(root.next_offset);
  return { query, items, nextOffset: hasMore && next > 0 ? next : null };
}

/** `/reading/bookapi/search/suggest/v/` */
export function parseSuggestions(raw: unknown): SearchSuggestion[] {
  const root = assertOk(raw, "search suggestions");
  const data = asObject(root.data) ?? {};
  const out: SearchSuggestion[] = [];
  const seen = new Set<string>();
  const rich = asArray(data.query_result_v2);
  for (const entry of rich) {
    const obj = asObject(entry);
    const text = line(obj?.name, 80);
    if (!obj || !text || seen.has(text)) continue;
    seen.add(text);
    const wordType = str(obj.word_type_str);
    const keyword = str(obj.keyword);
    out.push({
      text,
      bookId: wordType === "title" && BOOK_ID_RE.test(keyword) ? keyword : null,
      kind: wordType === "title" ? "title" : wordType === "author" ? "author" : "keyword",
    });
    if (out.length >= 10) break;
  }
  if (out.length === 0) {
    for (const entry of asArray(data.query_result)) {
      const text = line(entry, 80);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      out.push({ text, bookId: null, kind: "keyword" });
      if (out.length >= 10) break;
    }
  }
  return out;
}

const DIM_GROUPS: Record<string, CategoryGroup> = {
  "1048576": "theme",
  "3145728": "role",
  "2097152": "plot",
};

/** `/reading/bookapi/new_category/front/v/` */
export function parseCategoryDirectory(raw: unknown, gender: DiscoverGender): CategoryDirectory {
  const root = assertOk(raw, "category list");
  const data = asObject(root.data) ?? {};
  const categories: CategoryEntry[] = [];
  const seen = new Set<number>();
  for (const entry of [...asArray(data.hot_category), ...asArray(data.down_category)]) {
    const obj = asObject(entry);
    const id = int(obj?.id);
    const name = line(obj?.name, 40);
    if (!obj || id <= 0 || !name || seen.has(id)) continue;
    seen.add(id);
    categories.push({
      id,
      name,
      group: DIM_GROUPS[str(obj.dim)] ?? "other",
      coverUrl: httpUrl(obj.cover),
    });
    if (categories.length >= 400) break;
  }
  return { gender, categories };
}

function parseOptions(value: unknown, valueKey = "value", labelKey = "name"): FilterOption[] {
  const out: FilterOption[] = [];
  const seen = new Set<string>();
  for (const entry of asArray(value)) {
    const obj = asObject(entry);
    const v = str(obj?.[valueKey]).trim();
    const label = line(obj?.[labelKey], 40);
    if (!/^-?\d{1,12}$/.test(v) || !label || seen.has(v)) continue;
    seen.add(v);
    out.push({ value: v, label });
    if (out.length >= 80) break;
  }
  return out;
}

/** `/reading/bookapi/new_category/landing/v/` */
export function parseCategoryPage(raw: unknown, categoryId: number): CategoryPage {
  const root = assertOk(raw, "category listing");
  const data = asObject(root.data);
  if (!data) {
    // Fanqie answers a filter combination with no books with `data: null`.
    return {
      category: { id: categoryId, name: "", description: "" },
      items: [],
      nextOffset: null,
      filters: { sort: [], status: [], words: [], sub: [] },
    };
  }
  const category = asObject(data.category) ?? {};
  const rule = asObject(data.rule) ?? {};
  const items = uniqueBooks(asArray(data.book_info), 60);
  const hasMore = data.has_more === true || str(data.has_more) === "true";
  const next = int(data.offset);
  return {
    category: {
      id: int(category.id) || categoryId,
      name: line(category.name, 40),
      description: line(category.description, 200),
    },
    items,
    nextOffset: hasMore && next > 0 ? next : null,
    filters: {
      sort: parseOptions(rule.sort_by),
      status: parseOptions(rule.book_status),
      words: parseOptions(rule.word_type),
      sub: parseOptions(rule.sub_category),
    },
  };
}

/** `/reading/bookapi/multi-detail/v/` — keyed by book ID. */
export function parseBookDetails(raw: unknown): Map<string, DiscoverBook> {
  const root = assertOk(raw, "book details");
  const out = new Map<string, DiscoverBook>();
  for (const entry of asArray(root.data)) {
    const book = parseAppBook(entry);
    if (book) out.set(book.id, book);
  }
  return out;
}

/**
 * fanqienovel.com `/api/rank/category/list`. The web response obfuscates
 * titles and abstracts with a private-use font, so only IDs, positions and
 * reader counts are taken from it; text comes from the app detail endpoint.
 */
export function parseRankIds(raw: unknown): RankIdPage {
  const root = assertOk(raw, "ranking");
  const data = asObject(root.data) ?? {};
  const entries: RankIdPage["entries"] = [];
  const seen = new Set<string>();
  for (const entry of asArray(data.book_list)) {
    const obj = asObject(entry);
    const bookId = str(obj?.bookId).trim();
    if (!obj || !BOOK_ID_RE.test(bookId) || seen.has(bookId)) continue;
    seen.add(bookId);
    entries.push({
      bookId,
      rank: Math.max(0, int(obj.currentPos)),
      rankChange: int(obj.rankPosDiff),
      readCount: Math.max(0, int(obj.read_count)),
    });
    if (entries.length >= 100) break;
  }
  const version = str(data.rankVersion).trim();
  return { entries, total: Math.max(0, int(data.total_num)), version: version || null };
}

// ---------------------------------------------------------------------------
// Ranking boards (the official fanqienovel.com 排行榜)

export type RankType = "read" | "new";

export interface RankBoardConfig {
  genders: Array<{
    gender: DiscoverGender;
    categories: DiscoverCategoryRef[];
  }>;
  types: RankType[];
}

const MALE_RANK_CATEGORIES: Array<[number, string]> = [
  [1141, "西方奇幻"],
  [1140, "东方仙侠"],
  [8, "科幻末世"],
  [261, "都市日常"],
  [124, "都市修真"],
  [1014, "都市高武"],
  [273, "历史古代"],
  [27, "战神赘婿"],
  [263, "都市种田"],
  [258, "传统玄幻"],
  [272, "历史脑洞"],
  [539, "悬疑脑洞"],
  [262, "都市脑洞"],
  [257, "玄幻脑洞"],
  [751, "悬疑灵异"],
  [504, "抗战谍战"],
  [746, "游戏体育"],
  [718, "动漫衍生"],
  [1016, "男频衍生"],
];

const FEMALE_RANK_CATEGORIES: Array<[number, string]> = [
  [1139, "古风世情"],
  [8, "科幻末世"],
  [746, "游戏体育"],
  [1015, "女频衍生"],
  [248, "玄幻言情"],
  [23, "种田"],
  [79, "年代"],
  [267, "现言脑洞"],
  [246, "宫斗宅斗"],
  [539, "悬疑脑洞"],
  [253, "古言脑洞"],
  [24, "快穿"],
  [749, "青春甜宠"],
  [745, "星光璀璨"],
  [747, "女频悬疑"],
  [750, "职场婚恋"],
  [748, "豪门总裁"],
  [1017, "民国言情"],
];

export const RANK_BOARDS: RankBoardConfig = {
  genders: [
    { gender: "male", categories: MALE_RANK_CATEGORIES.map(([id, name]) => ({ id, name })) },
    { gender: "female", categories: FEMALE_RANK_CATEGORIES.map(([id, name]) => ({ id, name })) },
  ],
  types: ["read", "new"],
};

export function isRankCategory(gender: DiscoverGender, categoryId: number): boolean {
  const board = RANK_BOARDS.genders.find((entry) => entry.gender === gender);
  return !!board?.categories.some((category) => category.id === categoryId);
}
