import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Config } from "../../config";
import { RiskControlError, UpstreamError } from "../errors";
import { SerializedLimiter } from "../limiter";
import type { FetchLike } from "../fanqie";
import { errorMessage, sleep } from "../../util";
import { generateAppDeviceBody } from "./deviceBody";
import {
  parseChapterCommentSummary,
  parseCommentPage,
  parseReplyPage,
  type ChapterCommentSummary,
  type CommentPage,
  type CommentSort,
  type ReplyPage,
} from "./comments";
import {
  isDiscoverBookId,
  parseBookDetails,
  parseCategoryDirectory,
  parseCategoryPage,
  parseSearchPage,
  parseSuggestions,
  type CategoryDirectory,
  type CategoryPage,
  type DiscoverBook,
  type DiscoverGender,
  type SearchPage,
  type SearchSuggestion,
} from "./discovery";
import {
  APP_SHARED_KEY,
  aesCbcDecrypt,
  aesCbcEncrypt,
  signAppRequest,
  ttEncrypt,
  type RandomSource,
} from "./signer";

const READING_BASE = "https://reading.snssdk.com";
const REGISTER_URL = "https://i.snssdk.com/service/2/device_register/?tt_data=a";
const APP_UA = "com.dragon.read";
const REGISTER_UA = "okhttp/4.10.0";
const BATCH_SIZE = 30;
const MAX_BATCH_ROUNDS = 3;
const COMMENT_ID_RE = /^\d{6,32}$/;
const COMMENT_CURSOR_RE = /^\d{1,20}$/;
const CHAPTER_TITLE_PARA_INDEX = 10_000;

function commentInputError(message: string): UpstreamError {
  return new UpstreamError("invalid_input", message, {
    retryable: false,
    httpStatus: 400,
  });
}

export interface AppChapterSuccess {
  ok: true;
  xhtml: string;
  authorSpeak: string | null;
}

export interface AppChapterFailure {
  ok: false;
  code: string;
  message: string;
  retryable: boolean;
}

export type AppChapterResult = AppChapterSuccess | AppChapterFailure;

export interface AppClientOptions {
  config: Pick<
    Config,
    | "dataDir"
    | "appMinRequestIntervalMs"
    | "appRequestJitterMs"
    | "commentMinRequestIntervalMs"
    | "browseMinRequestIntervalMs"
    | "requestTimeoutMs"
  >;
  fetchImpl?: FetchLike;
  limiter?: SerializedLimiter;
  cachePath?: string | null;
  rng?: RandomSource;
  now?: () => number;
  log?: (message: string) => void;
  roundDelayMs?: number;
}

interface DeviceIdentity {
  deviceId: string;
  installId: string;
  deviceType: string;
}

interface AppSession extends DeviceIdentity {
  key: Uint8Array;
  keyver: number;
  premiumExpireAt: number | null;
  savedAt: number;
}

interface StoredSession {
  version: 1;
  deviceId: string;
  installId: string;
  deviceType: string;
  key: string;
  keyver: number;
  premiumExpireAt: number | null;
  savedAt: number;
}

interface RawEntry {
  code?: number;
  content?: string;
  compress_status?: number;
  key_version?: number;
  [key: string]: unknown;
}

interface HttpResult {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
  text: string;
}

function numericString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return "";
}

function buildDeviceQuery(device: DeviceIdentity, versionCode: string, extra: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({
    device_id: device.deviceId,
    iid: device.installId,
    device_type: device.deviceType,
    aid: "1967",
    app_name: "novelapp",
    channel: "0",
    device_platform: "android",
    os_version: "0",
    version_code: versionCode,
    ...extra,
  });
}

function buildAppQuery(device: DeviceIdentity, extra: Record<string, string>): URLSearchParams {
  return new URLSearchParams({
    iid: device.installId,
    device_id: device.deviceId,
    ac: "wifi",
    channel: "43536163a",
    aid: "1967",
    app_name: "novelapp",
    version_code: "70132",
    version_name: "7.0.1.32",
    device_platform: "android",
    os: "android",
    ssmix: "a",
    os_version: "10",
    device_type: device.deviceType || "P30",
    device_brand: "realme",
    update_version_code: "70132",
    manifest_version_code: "70132",
    pv_player: "70132",
    ...extra,
  });
}

export class FanqieAppClient {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly rng: RandomSource;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly cachePath: string | null;
  private readonly roundDelayMs: number;
  readonly limiter: SerializedLimiter;
  private readonly commentLimiter: SerializedLimiter;
  private readonly browseLimiter: SerializedLimiter;
  private beforeRequest?: () => void;
  private session: AppSession | null = null;
  private sessionPromise: Promise<AppSession> | null = null;
  private recoveryPromise: Promise<AppSession> | null = null;
  private premiumPromise: Promise<AppSession> | null = null;

  constructor(options: AppClientOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.config.requestTimeoutMs;
    this.rng = options.rng ?? ((size) => new Uint8Array(randomBytes(size)));
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((message) => console.error(message));
    this.cachePath =
      options.cachePath === undefined
        ? join(options.config.dataDir, "app-session.json")
        : options.cachePath;
    this.roundDelayMs = options.roundDelayMs ?? 8000;
    this.limiter =
      options.limiter ??
      new SerializedLimiter({
        intervalMs: options.config.appMinRequestIntervalMs,
        jitterMs: options.config.appRequestJitterMs,
      });
    this.commentLimiter = new SerializedLimiter({
      intervalMs: options.config.commentMinRequestIntervalMs,
    });
    this.browseLimiter = new SerializedLimiter({
      intervalMs: options.config.browseMinRequestIntervalMs,
    });
    if (this.cachePath) this.session = this.loadCache();
  }

  /** Called inside the request slot before each network request. */
  setBeforeRequest(hook: (() => void) | undefined): void {
    this.beforeRequest = hook;
  }

  // ---------------------------------------------------------------------------
  // Session cache

  private loadCache(): AppSession | null {
    if (!this.cachePath || !existsSync(this.cachePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, "utf8")) as Partial<StoredSession>;
      const deviceId = numericString(parsed.deviceId);
      const installId = numericString(parsed.installId);
      if (!deviceId || !installId || typeof parsed.key !== "string") return null;
      const key = new Uint8Array(Buffer.from(parsed.key, "base64"));
      if (key.length !== 16 && key.length !== 32) return null;
      return {
        deviceId,
        installId,
        deviceType: typeof parsed.deviceType === "string" ? parsed.deviceType : "P30",
        key,
        keyver: Number(parsed.keyver ?? 0),
        premiumExpireAt:
          typeof parsed.premiumExpireAt === "number" ? parsed.premiumExpireAt : null,
        savedAt: Number(parsed.savedAt ?? 0),
      };
    } catch {
      return null;
    }
  }

  private saveCache(session: AppSession): void {
    if (!this.cachePath) return;
    const stored: StoredSession = {
      version: 1,
      deviceId: session.deviceId,
      installId: session.installId,
      deviceType: session.deviceType,
      key: Buffer.from(session.key).toString("base64"),
      keyver: session.keyver,
      premiumExpireAt: session.premiumExpireAt,
      savedAt: session.savedAt,
    };
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.cachePath}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(stored), { mode: 0o600 });
      renameSync(tmp, this.cachePath);
      chmodSync(this.cachePath, 0o600);
    } catch (error) {
      this.log(`[app] could not persist device session: ${errorMessage(error)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // HTTP plumbing

  private async performRequest(
    limiter: SerializedLimiter,
    url: string,
    init: RequestInit,
  ): Promise<HttpResult> {
    return limiter.run(async () => {
      this.beforeRequest?.();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await this.fetchImpl(url, { ...init, signal: controller.signal });
        if (response.status === 429 || response.status === 403) {
          throw new RiskControlError(`Fanqie app gateway responded with HTTP ${response.status}`);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        const text = new TextDecoder().decode(bytes);
        return { status: response.status, headers: response.headers, bytes, text };
      } catch (error) {
        if (error instanceof UpstreamError) throw error;
        throw new UpstreamError(
          "upstream_unavailable",
          controller.signal.aborted
            ? `Fanqie app request timed out after ${this.timeoutMs}ms`
            : `Fanqie app request failed: ${errorMessage(error)}`,
          { retryable: true, httpStatus: 502, cause: error },
        );
      } finally {
        clearTimeout(timer);
      }
    });
  }

  private request(url: string, init: RequestInit): Promise<HttpResult> {
    return this.performRequest(this.limiter, url, init);
  }

  private commentRequest(url: string, init: RequestInit): Promise<HttpResult> {
    return this.performRequest(this.commentLimiter, url, init);
  }

  private requireOk(result: HttpResult, action: string): void {
    if (result.status >= 200 && result.status < 300) return;
    throw new UpstreamError(
      "upstream_unavailable",
      `Fanqie app ${action} failed with HTTP ${result.status}`,
      { retryable: result.status >= 500 || result.status === 0, httpStatus: 502 },
    );
  }

  private signedHeaders(
    url: string,
    body?: Uint8Array,
  ): Record<string, string> {
    return signAppRequest(url, body, { nowMs: this.now(), rng: this.rng });
  }

  // ---------------------------------------------------------------------------
  // Device provisioning and keys

  private async registerDevice(): Promise<DeviceIdentity> {
    const generated = generateAppDeviceBody();
    const jsonBytes = new TextEncoder().encode(JSON.stringify(generated.body));
    const encrypted = ttEncrypt(jsonBytes, this.rng);
    const result = await this.request(REGISTER_URL, {
      method: "POST",
      headers: {
        "User-Agent": REGISTER_UA,
        "Content-Type": "application/octet-stream; tt-data=a",
      },
      body: encrypted as unknown as BodyInit,
    });
    this.requireOk(result, "device registration");
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(result.text) as Record<string, unknown>;
    } catch (error) {
      throw new UpstreamError(
        "upstream_changed",
        "Fanqie device registration returned invalid JSON",
        { retryable: true, httpStatus: 502, cause: error },
      );
    }
    const deviceId = numericString(json.device_id_str) || numericString(json.device_id);
    const installId = numericString(json.install_id_str) || numericString(json.install_id);
    if (!deviceId || !installId || deviceId === "0" || installId === "0") {
      throw new UpstreamError(
        "upstream_changed",
        "Fanqie device registration did not return a usable device identity",
        { retryable: true, httpStatus: 502 },
      );
    }
    return { deviceId, installId, deviceType: generated.deviceModel };
  }

  private async activatePremium(device: DeviceIdentity): Promise<number | null> {
    const query = buildDeviceQuery(device, "63932", {
      manifest_version_code: "63932",
      update_version_code: "63932",
    });
    const url = `${READING_BASE}/reading/user/privilege/add/v?${query.toString()}`;
    const body = `{"add_count_daily":0,"amount":2592000,"privilege_id":7210376203117531962,"from":8,"unique_key":"${this.now()}"}`;
    const bodyBytes = new TextEncoder().encode(body);
    try {
      const headers = this.signedHeaders(url, bodyBytes);
      const result = await this.request(url, {
        method: "POST",
        headers: {
          ...headers,
          "User-Agent": APP_UA,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: bodyBytes as unknown as BodyInit,
      });
      this.requireOk(result, "privilege activation");
      const json = JSON.parse(result.text) as {
        code?: number;
        data?: { expire_time?: string | number };
      };
      if (Number(json.code) !== 0) return null;
      const expireSeconds = Number(json.data?.expire_time);
      return Number.isFinite(expireSeconds) && expireSeconds > 0
        ? expireSeconds * 1000
        : null;
    } catch (error) {
      // The free-reading privilege improves access but is not required for
      // ordinary public chapters; never fail provisioning because of it.
      this.log(`[app] free-reading privilege activation skipped: ${errorMessage(error)}`);
      return null;
    }
  }

  private async registerKey(device: DeviceIdentity): Promise<{ key: Uint8Array; keyver: number }> {
    const query = buildDeviceQuery(device, "6.3.9.32");
    const url = `${READING_BASE}/reading/crypt/registerkey?${query.toString()}`;
    const idBytes = new Uint8Array(16);
    let id = BigInt(device.deviceId);
    for (let i = 0; i < 16; i++) {
      idBytes[i] = Number(id & 0xffn);
      id >>= 8n;
    }
    const iv = this.rng(16);
    const encrypted = aesCbcEncrypt(APP_SHARED_KEY, iv, idBytes);
    const content = new Uint8Array(iv.length + encrypted.length);
    content.set(iv);
    content.set(encrypted, iv.length);
    const plainBody = JSON.stringify({ content: Buffer.from(content).toString("base64") });
    const gzipped = new Uint8Array(gzipSync(Buffer.from(plainBody, "utf8")));
    const headers = this.signedHeaders(url, gzipped);
    const result = await this.request(url, {
      method: "POST",
      headers: {
        ...headers,
        "User-Agent": APP_UA,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "gzip",
      },
      body: gzipped as unknown as BodyInit,
    });
    this.requireOk(result, "key registration");
    if (!result.text.trim()) {
      throw new RiskControlError("Fanqie key registration returned an empty response");
    }
    let json: { data?: { key?: string; keyver?: number | string } };
    try {
      json = JSON.parse(result.text) as typeof json;
    } catch (error) {
      throw new UpstreamError(
        "upstream_changed",
        "Fanqie key registration returned invalid JSON",
        { retryable: true, httpStatus: 502, cause: error },
      );
    }
    const encryptedKey = json.data?.key;
    if (!encryptedKey) {
      throw new UpstreamError("upstream_changed", "Fanqie key registration response did not include a key");
    }
    try {
      const buf = Buffer.from(encryptedKey, "base64");
      const key = new Uint8Array(aesCbcDecrypt(APP_SHARED_KEY, buf.subarray(0, 16), buf.subarray(16)));
      if (key.length !== 16 && key.length !== 32) {
        throw new Error(`unexpected key length ${key.length}`);
      }
      return { key, keyver: Number(json.data?.keyver ?? 0) };
    } catch (error) {
      throw new UpstreamError(
        "upstream_changed",
        `Could not decode the chapter key: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  private async provisionSession(): Promise<AppSession> {
    const device = await this.registerDevice();
    const premiumExpireAt = await this.activatePremium(device);
    const { key, keyver } = await this.registerKey(device);
    const session: AppSession = {
      ...device,
      key,
      keyver,
      premiumExpireAt,
      savedAt: this.now(),
    };
    this.session = session;
    this.saveCache(session);
    this.log(`[app] provisioned anonymous device ${session.deviceId} (keyver ${session.keyver})`);
    return session;
  }

  private async refreshSessionKey(session: AppSession): Promise<AppSession> {
    const { key, keyver } = await this.registerKey(session);
    const updated: AppSession = { ...session, key, keyver, savedAt: this.now() };
    this.session = updated;
    this.saveCache(updated);
    return updated;
  }

  private async recoverDevice(): Promise<AppSession> {
    if (this.recoveryPromise) return this.recoveryPromise;
    this.recoveryPromise = (async () => {
      this.log("[app] current anonymous device/session was rejected; provisioning a new one");
      this.session = null;
      return this.provisionSession();
    })().finally(() => {
      this.recoveryPromise = null;
    });
    return this.recoveryPromise;
  }

  private async ensurePremiumFresh(session: AppSession): Promise<AppSession> {
    if (
      session.premiumExpireAt === null ||
      session.premiumExpireAt - this.now() > 2 * 86_400_000
    ) {
      return session;
    }
    if (this.premiumPromise) return this.premiumPromise;
    this.premiumPromise = (async () => {
      const premiumExpireAt = await this.activatePremium(session);
      if (premiumExpireAt === null) return session;
      const updated: AppSession = { ...session, premiumExpireAt, savedAt: this.now() };
      this.session = updated;
      this.saveCache(updated);
      return updated;
    })().finally(() => {
      this.premiumPromise = null;
    });
    return this.premiumPromise;
  }

  private async ensureSession(forceNew = false): Promise<AppSession> {
    if (!forceNew && this.session) {
      return this.ensurePremiumFresh(this.session);
    }
    if (!forceNew && this.sessionPromise) return this.sessionPromise;
    this.sessionPromise = (async () => {
      if (!forceNew && this.session) return this.session;
      if (!forceNew) {
        const cached = this.session ?? this.loadCache();
        if (cached && cached.savedAt > 0) {
          // A cached key may have expired; the batch request path detects this
          // and refreshes it. No extra network request is needed here.
          this.session = cached;
          return this.ensurePremiumFresh(cached);
        }
      }
      return this.provisionSession();
    })().finally(() => {
      this.sessionPromise = null;
    });
    return this.sessionPromise;
  }

  // ---------------------------------------------------------------------------
  // Batch chapter requests

  private async fetchBatchRaw(
    session: AppSession,
    itemIds: string[],
    bookId: string,
  ): Promise<{ kind: "empty" } | { kind: "no_data" } | { kind: "ok"; entries: Record<string, RawEntry> }> {
    const query = buildAppQuery(session, {
      item_ids: itemIds.join(","),
      book_id: bookId || "0",
      novel_text_type: "1",
      req_type: "1",
    });
    const url = `${READING_BASE}/reading/reader/batch_full/v?${query.toString()}`;
    const headers = this.signedHeaders(url);
    const result = await this.request(url, {
      method: "GET",
      headers: { ...headers, "User-Agent": APP_UA },
    });
    if (result.status === 200 && result.bytes.length === 0) return { kind: "empty" };
    this.requireOk(result, "chapter batch request");
    if (!result.text.trim()) return { kind: "empty" };
    let json: { code?: number; data?: unknown; message?: string };
    try {
      json = JSON.parse(result.text) as typeof json;
    } catch (error) {
      throw new UpstreamError(
        "upstream_changed",
        "Fanqie chapter batch response was not valid JSON",
        { retryable: true, httpStatus: 502, cause: error },
      );
    }
    const rawData = json.data;
    let entries: Record<string, RawEntry> = {};
    if (Array.isArray(rawData)) {
      for (const item of rawData) {
        if (!item || typeof item !== "object") continue;
        const entry = item as RawEntry & { item_id?: string; novel_data?: { item_id?: string } };
        const id = numericString(entry.item_id) || numericString(entry.novel_data?.item_id);
        if (id) entries[id] = entry;
      }
    } else if (rawData && typeof rawData === "object") {
      entries = rawData as Record<string, RawEntry>;
    }
    if (Object.keys(entries).length === 0) return { kind: "no_data" };
    return { kind: "ok", entries };
  }

  private async fetchChunk(
    itemIds: string[],
    bookId: string,
  ): Promise<Record<string, RawEntry>> {
    let session = await this.ensureSession();
    let refreshedKey = false;
    let recoveredDevice = false;

    for (let attempt = 0; attempt < 5; attempt++) {
      let batch: Awaited<ReturnType<FanqieAppClient["fetchBatchRaw"]>>;
      try {
        batch = await this.fetchBatchRaw(session, itemIds, bookId);
      } catch (error) {
        if (error instanceof RiskControlError) {
          if (!recoveredDevice) {
            recoveredDevice = true;
            session = await this.recoverDevice();
            continue;
          }
        }
        throw error;
      }

      if (batch.kind === "empty" || batch.kind === "no_data") {
        if (!recoveredDevice) {
          recoveredDevice = true;
          session = await this.recoverDevice();
          continue;
        }
        throw new RiskControlError(
          "Fanqie app gateway rejected the device session (empty or missing data)",
        );
      }

      const entries = batch.entries;
      const expired = Object.values(entries).some(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          (entry.content === "Invalid" ||
            (entry.key_version !== undefined && Number(entry.key_version) !== session.keyver)),
      );
      if (expired && !refreshedKey) {
        refreshedKey = true;
        session = await this.refreshSessionKey(session);
        continue;
      }
      return entries;
    }
    throw new UpstreamError("upstream_unavailable", "Fanqie app gateway retries were exhausted");
  }

  private async processEntry(
    itemId: string,
    entry: RawEntry | undefined,
    session: AppSession,
  ): Promise<AppChapterResult | null> {
    if (!entry) return null;
    if (entry.code !== undefined && Number(entry.code) !== 0) {
      return {
        ok: false,
        code: `app_code_${entry.code}`,
        message: `Fanqie app gateway returned code ${entry.code} for this chapter`,
        retryable: false,
      };
    }
    const content = entry.content;
    if (typeof content !== "string" || !content) return null;
    if (content === "Invalid") {
      return {
        ok: false,
        code: "chapter_unavailable",
        message: "Fanqie app gateway marked this chapter as unavailable",
        retryable: false,
      };
    }
    try {
      const raw = Buffer.from(content, "base64");
      if (raw.length <= 16) throw new Error("encrypted content too short");
      let plain = aesCbcDecrypt(session.key, raw.subarray(0, 16), raw.subarray(16));
      if (Number(entry.compress_status) === 1) plain = gunzipSync(plain);
      const xhtml = plain.toString("utf8");
      if (!xhtml.trim()) throw new Error("empty chapter text");
      return {
        ok: true,
        xhtml,
        authorSpeak: typeof entry.author_speak === "string" ? entry.author_speak : null,
      };
    } catch (error) {
      return {
        ok: false,
        code: "decrypt_failed",
        message: `Could not decrypt chapter content: ${errorMessage(error)}`,
        retryable: true,
      };
    }
  }

  /**
   * Fetch and decrypt chapters in batches of up to 30. Every requested chapter
   * gets a result; chapters the gateway does not return after several rounds
   * are reported as retryable failures.
   */
  async fetchChapters(
    itemIds: string[],
    bookId: string,
  ): Promise<Map<string, AppChapterResult>> {
    const unique = [...new Set(itemIds)];
    for (const id of unique) {
      if (!/^\d{10,25}$/.test(id)) {
        throw new UpstreamError("invalid_input", "Chapter ID must be numeric", {
          retryable: false,
          httpStatus: 400,
        });
      }
    }
    const results = new Map<string, AppChapterResult>();
    if (unique.length === 0) return results;

    let pending = unique;
    for (let round = 0; round < MAX_BATCH_ROUNDS && pending.length > 0; round++) {
      if (round > 0 && this.roundDelayMs > 0) await sleep(this.roundDelayMs);
      const stillMissing: string[] = [];
      for (let start = 0; start < pending.length; start += BATCH_SIZE) {
        const chunk = pending.slice(start, start + BATCH_SIZE);
        const entries = await this.fetchChunk(chunk, bookId);
        // fetchChunk may have refreshed the key or provisioned a new device,
        // so read the current session only after the batch has been fetched.
        const session = await this.ensureSession();
        for (const id of chunk) {
          const result = await this.processEntry(id, entries[id], session);
          if (result) results.set(id, result);
          else stillMissing.push(id);
        }
      }
      pending = stillMissing;
    }
    for (const id of pending) {
      if (!results.has(id)) {
        results.set(id, {
          ok: false,
          code: "incomplete_batch",
          message: "Fanqie app gateway did not return this chapter after retries",
          retryable: true,
        });
      }
    }
    return results;
  }

  // ---------------------------------------------------------------------------
  // Read-only comments (paragraph comments, chapter comments, replies)

  private async parseCommentResponse(result: HttpResult, action: string): Promise<unknown> {
    this.requireOk(result, action);
    if (!result.text.trim()) {
      throw new UpstreamError(
        "upstream_unavailable",
        `Fanqie ${action} returned an empty response`,
        { retryable: true, httpStatus: 502 },
      );
    }
    try {
      return JSON.parse(result.text) as unknown;
    } catch (error) {
      throw new UpstreamError(
        "upstream_changed",
        `Fanqie ${action} returned invalid JSON`,
        { retryable: true, httpStatus: 502, cause: error },
      );
    }
  }

  private async commentGetJson(
    path: string,
    extraQuery: Record<string, string>,
    action: string,
  ): Promise<unknown> {
    const session = await this.ensureSession();
    const query = buildAppQuery(session, extraQuery);
    const url = `${READING_BASE}${path}?${query.toString()}`;
    const headers = { ...this.signedHeaders(url), "User-Agent": APP_UA };
    const result = await this.commentRequest(url, { method: "GET", headers });
    return this.parseCommentResponse(result, action);
  }

  private async commentPostJson(
    path: string,
    payload: unknown,
    commentSource: number,
    serverChannel: number,
    action: string,
  ): Promise<unknown> {
    const session = await this.ensureSession();
    const query = buildAppQuery(session, {});
    const url = `${READING_BASE}${path}?${query.toString()}`;
    const body = new TextEncoder().encode(JSON.stringify(payload));
    const headers: Record<string, string> = {
      ...this.signedHeaders(url, body),
      "User-Agent": APP_UA,
      "Content-Type": "application/json; charset=utf-8",
      "Comment-Source": String(commentSource),
      "Server-Channel": String(serverChannel),
    };
    const result = await this.commentRequest(url, {
      method: "POST",
      headers,
      body: body as unknown as BodyInit,
    });
    return this.parseCommentResponse(result, action);
  }

  private validateCommentTarget(bookId: string, chapterId: string): void {
    if (!COMMENT_ID_RE.test(bookId)) throw commentInputError("Book ID is invalid");
    if (!COMMENT_ID_RE.test(chapterId)) throw commentInputError("Chapter ID is invalid");
  }

  private validateCommentOptions(options: { cursor?: string; sort?: CommentSort }): {
    cursor: string;
    sort: CommentSort;
  } {
    const cursor = (options.cursor ?? "").trim();
    if (cursor && !COMMENT_CURSOR_RE.test(cursor)) {
      throw commentInputError("cursor must be a numeric page cursor returned by the API");
    }
    const sort = options.sort ?? "hot";
    if (sort !== "hot" && sort !== "latest") {
      throw commentInputError("sort must be hot or latest");
    }
    return { cursor, sort };
  }

  private async fetchCommentPage(
    bookId: string,
    chapterId: string,
    paraIndex: number,
    options: { cursor?: string; sort?: CommentSort },
  ): Promise<CommentPage> {
    this.validateCommentTarget(bookId, chapterId);
    if (!Number.isInteger(paraIndex) || paraIndex < 0 || paraIndex > CHAPTER_TITLE_PARA_INDEX) {
      throw commentInputError("paraIndex must be an integer between 0 and 10000");
    }
    const { cursor, sort } = this.validateCommentOptions(options);
    const payload: Record<string, unknown> = {
      comment_source: 2,
      server_channel: 0,
      group_id: chapterId,
      group_type: 15,
      comment_type: 1,
      sort: sort === "latest" ? 3 : 1,
      count: 20,
      business_param: {
        book_id: bookId,
        item_id: chapterId,
        para_index: paraIndex,
        version: "1",
        item_version: "1",
        need_count: true,
      },
    };
    if (cursor) payload.cursor = cursor;
    const json = await this.commentPostJson(
      `/novel/commentapi/comment/list/${encodeURIComponent(chapterId)}/v1/`,
      payload,
      2,
      0,
      "comments request",
    );
    return parseCommentPage(json);
  }

  async getChapterCommentSummary(
    bookId: string,
    chapterId: string,
  ): Promise<ChapterCommentSummary> {
    this.validateCommentTarget(bookId, chapterId);
    const json = await this.commentGetJson(
      `/novel/commentapi/idea/list/${encodeURIComponent(chapterId)}/v1/`,
      { book_id: bookId, item_id: chapterId },
      "comment summary request",
    );
    return parseChapterCommentSummary(json, bookId, chapterId);
  }

  async getParagraphComments(
    bookId: string,
    chapterId: string,
    paraIndex: number,
    options: { cursor?: string; sort?: CommentSort } = {},
  ): Promise<CommentPage> {
    if (!Number.isInteger(paraIndex) || paraIndex < 0 || paraIndex >= CHAPTER_TITLE_PARA_INDEX) {
      throw commentInputError("paraIndex must be an integer between 0 and 9999");
    }
    return this.fetchCommentPage(bookId, chapterId, paraIndex, options);
  }

  async getChapterComments(
    bookId: string,
    chapterId: string,
    options: { cursor?: string; sort?: CommentSort } = {},
  ): Promise<CommentPage> {
    return this.fetchCommentPage(bookId, chapterId, CHAPTER_TITLE_PARA_INDEX, options);
  }

  async getCommentReplies(
    bookId: string,
    chapterId: string,
    commentId: string,
    options: { cursor?: string } = {},
  ): Promise<ReplyPage> {
    this.validateCommentTarget(bookId, chapterId);
    if (!COMMENT_ID_RE.test(commentId)) throw commentInputError("Comment ID is invalid");
    const { cursor } = this.validateCommentOptions({ cursor: options.cursor, sort: "hot" });
    const payload: Record<string, unknown> = {
      comment_id: commentId,
      comment_source: 502,
      comment_type: 1,
      count: 10,
      group_id: chapterId,
      group_type: 15,
      server_channel: 0,
      business_param: {
        book_id: bookId,
        item_id: chapterId,
        version: "1",
        item_version: "1",
        need_count: cursor === "",
      },
    };
    if (cursor) payload.cursor = cursor;
    const json = await this.commentPostJson(
      `/novel/commentapi/reply/list/${encodeURIComponent(commentId)}/v1/`,
      payload,
      502,
      0,
      "comment replies request",
    );
    return parseReplyPage(json);
  }

  // ---------------------------------------------------------------------------
  // Read-only book discovery (search, suggestions, categories, details)

  private async browseGetJson(
    path: string,
    extraQuery: Record<string, string>,
    action: string,
  ): Promise<unknown> {
    const session = await this.ensureSession();
    const query = buildAppQuery(session, extraQuery);
    const url = `${READING_BASE}${path}?${query.toString()}`;
    const headers = { ...this.signedHeaders(url), "User-Agent": APP_UA };
    const result = await this.performRequest(this.browseLimiter, url, { method: "GET", headers });
    return this.parseCommentResponse(result, action);
  }

  async searchBooks(query: string, offset = 0): Promise<SearchPage> {
    const q = query.trim();
    if (!q || q.length > 100) throw commentInputError("Search query must be 1–100 characters");
    if (!Number.isInteger(offset) || offset < 0 || offset > 1000) {
      throw commentInputError("offset must be an integer between 0 and 1000");
    }
    const json = await this.browseGetJson(
      "/reading/bookapi/search/page/v/",
      { query: q, offset: String(offset), passback: String(offset) },
      "search request",
    );
    return parseSearchPage(json, q);
  }

  async searchSuggestions(query: string): Promise<SearchSuggestion[]> {
    const q = query.trim();
    if (!q || q.length > 100) throw commentInputError("Search query must be 1–100 characters");
    const json = await this.browseGetJson(
      "/reading/bookapi/search/suggest/v/",
      { query: q },
      "search suggestion request",
    );
    return parseSuggestions(json);
  }

  async getCategoryDirectory(gender: DiscoverGender): Promise<CategoryDirectory> {
    const json = await this.browseGetJson(
      "/reading/bookapi/new_category/front/v/",
      { gender: gender === "male" ? "1" : "0" },
      "category list request",
    );
    return parseCategoryDirectory(json, gender);
  }

  async getCategoryBooks(options: {
    categoryId: number;
    gender: DiscoverGender;
    offset?: number;
    sort?: string;
    status?: string;
    words?: string;
    sub?: string;
  }): Promise<CategoryPage> {
    const { categoryId, gender } = options;
    if (!Number.isInteger(categoryId) || categoryId <= 0 || categoryId > 1_000_000) {
      throw commentInputError("Category ID is invalid");
    }
    const offset = options.offset ?? 0;
    if (!Number.isInteger(offset) || offset < 0 || offset > 5000) {
      throw commentInputError("offset must be an integer between 0 and 5000");
    }
    const query: Record<string, string> = {
      category_id: String(categoryId),
      gender: gender === "male" ? "1" : "0",
      offset: String(offset),
      limit: "20",
    };
    const filters: Array<[string, string | undefined]> = [
      ["sort_by", options.sort],
      ["book_status", options.status],
      ["word_number", options.words],
      ["sub_category_id", options.sub],
    ];
    for (const [key, value] of filters) {
      if (value === undefined || value === "") continue;
      if (!/^\d{1,12}$/.test(value)) throw commentInputError(`${key} must be numeric`);
      query[key] = value;
    }
    const json = await this.browseGetJson(
      "/reading/bookapi/new_category/landing/v/",
      query,
      "category listing request",
    );
    return parseCategoryPage(json, categoryId);
  }

  /** Full app metadata (score, readers, tags, status…) for up to 20 books per request. */
  async getBookDetails(bookIds: string[]): Promise<Map<string, DiscoverBook>> {
    const unique = [...new Set(bookIds)];
    for (const id of unique) {
      if (!isDiscoverBookId(id)) throw commentInputError("Book ID is invalid");
    }
    const out = new Map<string, DiscoverBook>();
    for (let start = 0; start < unique.length; start += 20) {
      const chunk = unique.slice(start, start + 20);
      const json = await this.browseGetJson(
        "/reading/bookapi/multi-detail/v/",
        { book_id: chunk.join(",") },
        "book detail request",
      );
      for (const [id, book] of parseBookDetails(json)) out.set(id, book);
    }
    return out;
  }
}
