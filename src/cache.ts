import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function stableJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

export function cacheKey(parts: Record<string, unknown>): string {
  return createHash("sha256").update(stableJson(parts)).digest("hex");
}

export function readCache<T>(dir: string, key: string, now = Date.now()): T | undefined {
  const file = path.join(dir, `${key}.json`);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { expiresAt?: number; value?: T };
    if (typeof raw.expiresAt === "number" && raw.expiresAt > now && raw.value !== undefined) return raw.value;
    try { fs.unlinkSync(file); } catch {}
  } catch {}
  return undefined;
}

export function writeCache<T>(dir: string, key: string, value: T, ttlMs: number, now = Date.now()): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${key}.json`);
  const tmp = path.join(dir, `${key}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify({ expiresAt: now + ttlMs, value }), "utf8");
  fs.renameSync(tmp, file);
}
