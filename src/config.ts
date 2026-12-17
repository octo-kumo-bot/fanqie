import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const APP_VERSION = "1.0.0";

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  webDir: string;
  minRequestIntervalMs: number;
  requestJitterMs: number;
  appMinRequestIntervalMs: number;
  appRequestJitterMs: number;
  commentMinRequestIntervalMs: number;
  browseMinRequestIntervalMs: number;
  updateIntervalMinutes: number;
  requestTimeoutMs: number;
  maxChapterAttempts: number;
  version: string;
}

export interface ConfigOverrides {
  host?: string;
  port?: number;
  dataDir?: string;
  webDir?: string;
  dbPath?: string;
  minRequestIntervalMs?: number;
  requestJitterMs?: number;
  appMinRequestIntervalMs?: number;
  appRequestJitterMs?: number;
  commentMinRequestIntervalMs?: number;
  browseMinRequestIntervalMs?: number;
  updateIntervalMinutes?: number;
  requestTimeoutMs?: number;
  maxChapterAttempts?: number;
  version?: string;
}

function parseInteger(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be an integer`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  overrides: ConfigOverrides = {},
): Config {
  const home = env.HOME || homedir();
  const dataHome = env.XDG_DATA_HOME || join(home, ".local", "share");
  const dataDir = resolve(overrides.dataDir ?? env.FANQIE_DATA_DIR ?? join(dataHome, "fanqie"));
  const webDir = resolve(
    overrides.webDir ??
      env.FANQIE_WEB_DIR ??
      join(import.meta.dir, "..", "web", "dist"),
  );
  const port = overrides.port ?? parseInteger("FANQIE_PORT", env.FANQIE_PORT, 38520, 1, 65535);
  const minRequestIntervalMs =
    overrides.minRequestIntervalMs ??
    parseInteger(
      "FANQIE_MIN_REQUEST_INTERVAL_MS",
      env.FANQIE_MIN_REQUEST_INTERVAL_MS,
      3000,
      1500,
      600_000,
    );
  const requestJitterMs =
    overrides.requestJitterMs ??
    parseInteger("FANQIE_REQUEST_JITTER_MS", env.FANQIE_REQUEST_JITTER_MS, 500, 0, 10_000);
  const appMinRequestIntervalMs =
    overrides.appMinRequestIntervalMs ??
    parseInteger(
      "FANQIE_APP_MIN_INTERVAL_MS",
      env.FANQIE_APP_MIN_INTERVAL_MS,
      6000,
      2000,
      120_000,
    );
  const appRequestJitterMs =
    overrides.appRequestJitterMs ??
    parseInteger(
      "FANQIE_APP_JITTER_MS",
      env.FANQIE_APP_JITTER_MS,
      500,
      0,
      10_000,
    );
  const commentMinRequestIntervalMs =
    overrides.commentMinRequestIntervalMs ??
    parseInteger(
      "FANQIE_COMMENT_MIN_INTERVAL_MS",
      env.FANQIE_COMMENT_MIN_INTERVAL_MS,
      400,
      100,
      60_000,
    );
  const browseMinRequestIntervalMs =
    overrides.browseMinRequestIntervalMs ??
    parseInteger(
      "FANQIE_BROWSE_MIN_INTERVAL_MS",
      env.FANQIE_BROWSE_MIN_INTERVAL_MS,
      500,
      200,
      60_000,
    );
  const updateIntervalMinutes =
    overrides.updateIntervalMinutes ??
    parseInteger(
      "FANQIE_UPDATE_INTERVAL_MINUTES",
      env.FANQIE_UPDATE_INTERVAL_MINUTES,
      360,
      15,
      43_200,
    );
  const requestTimeoutMs =
    overrides.requestTimeoutMs ??
    parseInteger("FANQIE_REQUEST_TIMEOUT_MS", env.FANQIE_REQUEST_TIMEOUT_MS, 20_000, 1000, 120_000);
  const maxChapterAttempts =
    overrides.maxChapterAttempts ??
    parseInteger("FANQIE_MAX_CHAPTER_ATTEMPTS", env.FANQIE_MAX_CHAPTER_ATTEMPTS, 5, 1, 20);

  const host = overrides.host ?? env.FANQIE_HOST ?? "127.0.0.1";

  return {
    host: host.trim() || "127.0.0.1",
    port,
    dataDir,
    dbPath: resolve(overrides.dbPath ?? join(dataDir, "library.db")),
    webDir,
    minRequestIntervalMs,
    requestJitterMs,
    appMinRequestIntervalMs,
    appRequestJitterMs,
    commentMinRequestIntervalMs,
    browseMinRequestIntervalMs,
    updateIntervalMinutes,
    requestTimeoutMs,
    maxChapterAttempts,
    version: overrides.version ?? APP_VERSION,
  };
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

export function upstreamCooldownScheduleMs(streak: number): number {
  const minutes = streak <= 1 ? 5 : streak === 2 ? 15 : 60;
  return minutes * 60_000;
}

export const CHAPTER_RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
];

export const CHECK_FAILURE_DELAY_MS = 15 * 60_000;
export const CHECK_FAILURE_DELAY_MAX_MS = 60 * 60_000;
