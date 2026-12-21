// Measures prefix-cache hit rate in "multi" mode on the configured CHOOSE_LLM_* provider.
// Usage: CHOOSE_LLM_MODEL=... [CHOOSE_LLM_BASE_URL=...] [CHOOSE_LLM_PREFIX_WARMUP=1] node scripts/bench-multi-cache.mjs
import { extractCachedTokens } from "../dist/llm.js";

const BASE = (process.env.CHOOSE_LLM_BASE_URL?.trim() || "http://localhost:11434/v1").replace(/\/+$/, "");
const MODEL = process.env.CHOOSE_LLM_MODEL?.trim();
const KEY = process.env.CHOOSE_LLM_API_KEY?.trim();
const CONCURRENCY = Number(process.env.CHOOSE_LLM_CONCURRENCY?.trim() || 4);
const WARMUP = /^(1|true|yes)$/i.test(process.env.CHOOSE_LLM_PREFIX_WARMUP?.trim() ?? "");
const TIMEOUT = Number(process.env.CHOOSE_LLM_TIMEOUT_MS?.trim() || 60000);

if (!MODEL) {
  console.error("CHOOSE_LLM_MODEL is not set");
  process.exit(1);
}

const SYSTEM = "You are a classifier. Reply with exactly one of the allowed labels and nothing else.";
// Long shared prefix (>1024 tokens) so providers with a minimum prefix threshold (e.g. OpenAI) can cache it.
const filler = Array.from({ length: 120 }, (_, i) => `Module ${i + 1}: handles structured routing, telemetry, retries and validation rules.`).join("\n");
const ctx = JSON.stringify({ goal: "Find files likely involved in session expiration right after login", architectureNotes: filler }, null, 2);
const question = "Is this file likely involved in the bug?";
const options = {
  "src/auth/session.ts": "Session creation, cookie signing and expiration checks",
  "src/auth/middleware.ts": "Validates session cookies on incoming requests",
  "src/auth/refresh.ts": "Rotates refresh tokens and updates session TTL",
  "src/ui/Button.tsx": "Generic styled button component",
};

async function callOne(name, desc) {
  const prompt = `Context:\n${ctx}\n\n${question}\nOption under review: "${name}": ${desc}. Does this option fit?\nAnswer Yes or No.`;
  const headers = { "Content-Type": "application/json" };
  if (KEY) headers.Authorization = `Bearer ${KEY}`;
  const r = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }],
      max_tokens: 4,
      temperature: 0,
      logprobs: true,
      top_logprobs: 20,
    }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) throw new Error(`LLM ${r.status}: ${await r.text()}`);
  const data = await r.json();
  const promptTokens = Number(data.usage?.prompt_tokens ?? 0);
  const cachedTokens = extractCachedTokens(data.usage);
  return { name, promptTokens, cachedTokens };
}

const entries = Object.entries(options);
const results = [];
if (WARMUP) {
  results.push(await callOne(entries[0][0], entries[0][1]));
}
const rest = WARMUP ? entries.slice(1) : entries;
let next = 0;
const workers = Array.from({ length: Math.max(1, Math.min(CONCURRENCY || 1, rest.length)) }, async () => {
  while (next < rest.length) {
    const idx = next++;
    const [name, desc] = rest[idx];
    results[WARMUP ? idx + 1 : idx] = await callOne(name, desc);
  }
});
await Promise.all(workers);

let totalPrompt = 0;
let totalCached = 0;
for (const r of results) {
  totalPrompt += r.promptTokens;
  totalCached += r.cachedTokens;
  const pct = r.promptTokens > 0 ? ((100 * r.cachedTokens) / r.promptTokens).toFixed(1) : "0.0";
  console.log(`${r.name.padEnd(26)} prompt=${r.promptTokens} cached=${r.cachedTokens} (${pct}%)`);
}
const overall = totalPrompt > 0 ? ((100 * totalCached) / totalPrompt).toFixed(1) : "0.0";
console.log(`\nwarmup=${WARMUP ? "on" : "off"}  total_prompt=${totalPrompt}  total_cached=${totalCached}  cache_hit=${overall}%`);
