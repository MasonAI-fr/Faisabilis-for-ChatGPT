import { resolve } from "node:path";

export const maxDailyStudyLimit = 10;

function integer(value: string | undefined, fallback: number, name: string, min: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  }
  return parsed;
}

function httpUrl(value: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an HTTP or HTTPS URL.`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTP or HTTPS URL without credentials, a query or a fragment.`);
  }
  return url;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env) {
  const publicUrl = httpUrl(env.PUBLIC_URL ?? "https://chatgpt.faisabilis.fr/mcp", "PUBLIC_URL");
  if (!["/", "/mcp", "/mcp/"].includes(publicUrl.pathname)) {
    throw new Error("PUBLIC_URL must end at the site root or /mcp.");
  }
  const engineUrl = httpUrl(env.ENGINE_URL ?? "http://127.0.0.1:8170", "ENGINE_URL");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(engineUrl.hostname) || engineUrl.pathname !== "/") {
    throw new Error("ENGINE_URL must be a loopback HTTP origin.");
  }
  return {
    publicUrl: new URL("/mcp", publicUrl),
    port: integer(env.PORT, 8790, "PORT", 1, 65535),
    engineUrl,
    dailyStudyLimit: integer(env.DAILY_STUDY_LIMIT, 3, "DAILY_STUDY_LIMIT", 0, maxDailyStudyLimit),
    devSecret: env.DEV_SECRET,
    dataDir: resolve(env.DATA_DIR ?? "data"),
  };
}

export type Config = ReturnType<typeof readConfig>;
