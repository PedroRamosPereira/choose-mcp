// Backend "llm": any OpenAI-compatible /chat/completions that returns logprobs
// (OpenAI non-reasoning models, vLLM, llama.cpp, Ollama >= 0.12.11). Same output shape as the TypeSafe API.
export type Question = { type: "choice" | "noul"; instructions: string; criteria?: Record<string, string> };
type Top = { token: string; logprob: number };

const BASE = process.env.CHOOSE_LLM_BASE_URL?.trim() || "http://localhost:11434/v1";
const MODEL = process.env.CHOOSE_LLM_MODEL?.trim() || undefined;
const KEY = process.env.CHOOSE_LLM_API_KEY?.trim() || undefined;
const TEMP = Number(process.env.CHOOSE_LLM_TEMPERATURE?.trim() || 1);
const SAMPLES = Number(process.env.CHOOSE_LLM_SAMPLES ?? 0);
const AUTO_SAMPLES = Number(process.env.CHOOSE_LLM_AUTO_SAMPLES?.trim() || 5);
const EARLY_STOP = /^(1|true|yes)$/i.test(process.env.CHOOSE_LLM_EARLY_STOP?.trim() ?? "");
const PERMUTATIONS = Number(process.env.CHOOSE_LLM_PERMUTATIONS?.trim() || 1);
const CONCURRENCY = Number(process.env.CHOOSE_LLM_CONCURRENCY?.trim() || 4);
const PREFIX_WARMUP = /^(1|true|yes)$/i.test(process.env.CHOOSE_LLM_PREFIX_WARMUP?.trim() ?? "");
const TIMEOUT = Number(process.env.CHOOSE_LLM_TIMEOUT_MS?.trim() || 60000);
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const SYSTEM = "You are a classifier. Reply with exactly one of the allowed labels and nothing else.";
// Remember models/endpoints that rejected logprobs with HTTP 400 so later calls skip the failing probe.
const noLogprobsModels = new Set<string>();

export class HttpError extends Error {
  constructor(name: string, readonly status: number, readonly body: string) {
    super(`${name} ${status}: ${body}`);
  }
}

export function isLogprobsRejection(err: unknown): boolean {
  return err instanceof HttpError && err.status === 400 && /logprob/i.test(err.body);
}

// " A", "**A", "a)" -> "a". First word only, so sampled text like "B) codex" also works.
const norm = (s: string) => (s.replace(/^[^\p{L}\p{N}]+/u, "").split(/\s+/)[0] ?? "").replace(/[^\p{L}\p{N}]+$/u, "").toLowerCase();

// Probability mass per label, summing token variants. Tokens outside the labels are left out (that gap is the "coverage" signal).
export function labelMass(top: Top[], labels: string[]): Record<string, number> {
  const mass: Record<string, number> = Object.fromEntries(labels.map((l) => [l, 0]));
  for (const t of top) {
    if (typeof t?.token !== "string" || typeof t.logprob !== "number" || Number.isNaN(t.logprob) || t.logprob === Infinity)
      throw new Error("Invalid top_logprobs entry: expected string token and finite or -Infinity logprob");
    const l = labels.find((x) => x.toLowerCase() === norm(t.token));
    if (l) mass[l] += Math.exp(t.logprob);
  }
  return mass;
}

// Early stop for repeated runs: stop once minRuns agree unanimously or the leader cannot be overtaken.
export function shouldStopEarly(counts: Record<string, number>, done: number, maxRuns: number, minRuns = 2): boolean {
  if (done < minRuns || done >= maxRuns) return false;
  const vals = Object.values(counts).sort((a, b) => b - a);
  const lead = vals[0] ?? 0;
  const second = vals[1] ?? 0;
  const valid = vals.reduce((s, v) => s + v, 0);
  if (valid === done && lead === done) return true;
  const remaining = maxRuns - done;
  return lead > maxRuns / 2 && lead - second > remaining;
}

// Temperature scaling restricted to the labels: softmax(log(m) / T).
export function scale(mass: Record<string, number>, temp: number): Record<string, number> {
  const entries = Object.entries(mass);
  const max = entries.reduce((m, [, v]) => Math.max(m, v), 0);
  if (!(max > 0)) return Object.fromEntries(entries.map(([k]) => [k, 0]));
  const inv = 1 / temp;
  const pow = entries.map(([k, m]) => [k, Number.isFinite(inv) ? (m / max) ** inv : m === max ? 1 : 0] as const);
  const z = pow.reduce((s, [, v]) => s + v, 0);
  return Object.fromEntries(pow.map(([k, v]) => [k, v / z]));
}

// Shared slot limiter so sampling fallback and multi mode together respect CHOOSE_LLM_CONCURRENCY.
let inFlight = 0;
const waiters: (() => void)[] = [];
async function withSlot<T>(f: () => Promise<T>): Promise<T> {
  const limit = Math.max(1, Number.isInteger(CONCURRENCY) && CONCURRENCY >= 1 ? CONCURRENCY : 1);
  if (inFlight >= limit) await new Promise<void>((ok) => waiters.push(ok));
  else inFlight++;
  try { return await f(); }
  finally {
    const next = waiters.shift();
    if (next) next();
    else inFlight--;
  }
}

// Shared by both backends: JSON POST with a per-call timeout and 2 retries on 429/5xx. "name" labels errors.
export async function post(name: string, url: string, key: string | undefined, body: object, limit?: <T>(f: () => Promise<T>) => Promise<T>): Promise<any> {
  // Above 2^31-1 Node timers overflow and fire after 1 ms.
  if (!(Number.isInteger(TIMEOUT) && TIMEOUT > 0 && TIMEOUT <= 2147483647))
    throw new Error("CHOOSE_LLM_TIMEOUT_MS must be a whole number of milliseconds from 1 to 2147483647");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  const run = limit ?? ((f) => f());
  for (let i = 0; ; i++) {
    const res = await run(async () => {
      const r = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT) });
      if (r.ok) return { ok: true as const, json: await r.json() };
      const retry = i < 2 && (r.status === 429 || r.status >= 500);
      if (retry) { await r.body?.cancel(); return { ok: false as const, retry: true as const }; }
      return { ok: false as const, retry: false as const, status: r.status, text: await r.text() };
    });
    if (res.ok) return res.json;
    // ponytail: 2 fixed retries on 429/5xx, no Retry-After parsing.
    if (!res.retry) throw new HttpError(name, res.status, res.text);
    await new Promise((ok) => setTimeout(ok, 1000 * 2 ** i));
  }
}

const chat = (body: object) => post("LLM", `${BASE.replace(/\/+$/, "")}/chat/completions`, KEY, { model: MODEL, ...body }, withSlot);

type AskResult = { mass: Record<string, number>; source: "logprobs" | "sampling"; samples?: number; orderDisagreement?: boolean };

async function sampleLabels(messages: { role: string; content: string }[], labels: string[], n: number): Promise<AskResult> {
  // Sampling fallback: each answer weighs 1/N, so labelMass turns counts into frequencies.
  let outs: any[];
  if (EARLY_STOP && n > 1) {
    outs = [];
    const counts: Record<string, number> = Object.fromEntries(labels.map((l) => [l, 0]));
    while (outs.length < n) {
      const batch = outs.length === 0 ? Math.min(2, n) : 1;
      const got = await Promise.all(Array.from({ length: batch }, () => chat({ messages, max_tokens: 4, temperature: 1 })));
      for (const o of got) {
        outs.push(o);
        const tok = String(o.choices?.[0]?.message?.content ?? "");
        const matched = labels.find((x) => x.toLowerCase() === norm(tok));
        if (matched) counts[matched]++;
      }
      if (shouldStopEarly(counts, outs.length, n)) break;
    }
  } else {
    outs = await Promise.all(Array.from({ length: n }, () => chat({ messages, max_tokens: 4, temperature: 1 })));
  }
  return {
    mass: labelMass(outs.map((o) => ({ token: String(o.choices?.[0]?.message?.content ?? ""), logprob: -Math.log(outs.length) })), labels),
    source: "sampling",
    samples: outs.length,
  };
}

async function ask(prompt: string, labels: string[]): Promise<AskResult> {
  const messages = [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }];
  const modelKey = `${BASE.replace(/\/+$/, "")}\0${MODEL ?? ""}`;
  const fallbackN = SAMPLES > 0 ? SAMPLES : AUTO_SAMPLES;
  if (noLogprobsModels.has(modelKey) && Number.isInteger(fallbackN) && fallbackN > 0) {
    return sampleLabels(messages, labels, fallbackN);
  }
  let r: any;
  try {
    r = await chat({ messages, max_tokens: 4, temperature: 0, logprobs: true, top_logprobs: 20 });
  } catch (err) {
    if (isLogprobsRejection(err) && Number.isInteger(fallbackN) && fallbackN > 0) {
      noLogprobsModels.add(modelKey);
      return sampleLabels(messages, labels, fallbackN);
    }
    throw err;
  }
  const steps: { token: string; top_logprobs: Top[] }[] | undefined = r.choices?.[0]?.logprobs?.content;
  if (steps?.length) {
    const step = steps.find((s) => norm(s.token) !== "") ?? steps[0]; // skip leading "**", "(", "\n"
    if (Array.isArray(step?.top_logprobs)) return { mass: labelMass(step.top_logprobs, labels), source: "logprobs" };
  }
  if (!(SAMPLES > 0))
    throw new Error("The LLM API returned no logprobs. Use a server that exposes them (OpenAI non-reasoning models, vLLM, llama.cpp, Ollama >= 0.12.11) or set CHOOSE_LLM_SAMPLES (e.g. 5) to estimate by sampling.");
  if (!Number.isInteger(SAMPLES)) throw new Error("CHOOSE_LLM_SAMPLES must be a whole number");
  return sampleLabels(messages, labels, SAMPLES);
}

// Extract cached prompt tokens across OpenAI-compatible providers (OpenAI, vLLM, llama.cpp, DeepSeek).
export function extractCachedTokens(usage: any): number {
  const n = Number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Deterministic distinct option orderings: cyclic rotations first, then reversed rotations if more are requested.
export function optionPermutations(names: string[], count: number): string[][] {
  if (count <= 1 || names.length <= 1) return [[...names]];
  const out: string[][] = [];
  const seen = new Set<string>();
  const add = (order: string[]) => {
    const key = order.join("\0");
    if (!seen.has(key) && out.length < count) {
      seen.add(key);
      out.push(order);
    }
  };
  for (let shift = 0; shift < names.length && out.length < count; shift++) {
    add([...names.slice(shift), ...names.slice(0, shift)]);
  }
  const rev = [...names].reverse();
  for (let shift = 0; shift < rev.length && out.length < count; shift++) {
    add([...rev.slice(shift), ...rev.slice(0, shift)]);
  }
  return out;
}

async function askChoiceOrder(ctx: string, instructions: string, criteria: Record<string, string>, order: string[]): Promise<AskResult> {
  const labels = order.map((_, i) => LETTERS[i]);
  const list = order.map((n, i) => `${labels[i]}) ${n}: ${criteria[n]}`).join("\n");
  const prompt = `Context:\n${ctx}\n\nQuestion: ${instructions}\n\nOptions:\n${list}\n\nAnswer with the letter (A-${labels[labels.length - 1]}) of the best option.`;
  const res = await ask(prompt, labels);
  return { ...res, mass: Object.fromEntries(order.map((n, i) => [n, res.mass[labels[i]]])) };
}

async function askQuestion(ctx: string, q: Question): Promise<AskResult> {
  if (q.type === "noul") return ask(`Context:\n${ctx}\n\n${q.instructions}\nAnswer Yes or No.`, ["Yes", "No"]);
  if (!Number.isInteger(PERMUTATIONS) || PERMUTATIONS < 1) throw new Error("CHOOSE_LLM_PERMUTATIONS must be an integer >= 1");
  const criteria = q.criteria ?? {};
  const names = Object.keys(criteria);
  if (names.length > LETTERS.length)
    throw new Error(`mode "single" supports up to ${LETTERS.length} options with the llm backend (got ${names.length}). Use mode "multi" or CHOOSE_BACKEND=typesafe.`);
  const orders = optionPermutations(names, PERMUTATIONS);
  if (orders.length === 1) return askChoiceOrder(ctx, q.instructions, criteria, orders[0]);
  const runs = await pool(orders, CONCURRENCY, (order) => askChoiceOrder(ctx, q.instructions, criteria, order));
  const winners = new Set(runs.map((r) => names.reduce((a, b) => (r.mass[b] > r.mass[a] ? b : a))));
  const avg = Object.fromEntries(names.map((n) => [n, runs.reduce((s, r) => s + r.mass[n], 0) / runs.length]));
  const sampled = runs.find((r) => r.source === "sampling");
  return {
    mass: avg,
    source: sampled ? "sampling" : "logprobs",
    ...(sampled?.samples !== undefined ? { samples: sampled.samples } : {}),
    orderDisagreement: winners.size > 1,
  };
}

// Raw (uncalibrated) mass per option name, or per "Yes"/"No" for noul.
export async function massFor(ctx: string, q: Question): Promise<Record<string, number>> {
  return (await askQuestion(ctx, q)).mass;
}

function toAnswer(q: Question, res: AskResult) {
  const { mass, source, samples, orderDisagreement } = res;
  const coverage = Math.min(1, Object.values(mass).reduce((s, v) => s + v, 0));
  if (coverage < 1e-6) throw new Error("The LLM answered outside the allowed labels. Use an instruct model or disable thinking.");
  const meta = source === "sampling" ? { source, samples } : {};
  // Mass outside the labels means the model wanted to say something else: count it as doubt.
  // CHOOSE_LLM_TEMPERATURE is fitted on "single" decisions only (scripts/calibrate.mjs), so Yes/No stays unscaled.
  if (q.type === "noul") return { noul: coverage * scale(mass, 1).Yes + (1 - coverage) * 0.5, ...meta };
  const p = scale(mass, TEMP);
  const choice = Object.keys(p).reduce((a, b) => (p[b] > p[a] ? b : a));
  return { choice, confidence: p[choice] * coverage, probabilities: p, ...meta, ...(orderDisagreement ? { orderDisagreement: true } : {}) };
}

// ponytail: tiny worker pool, no queue library.
async function pool<T, R>(items: T[], limit: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0, failed = false;
  const workers = Array.from({ length: Math.max(1, Math.min(limit || 1, items.length)) }, async () => {
    while (!failed && next < items.length) {
      const k = next++;
      try { out[k] = await f(items[k]); }
      catch (e) { failed = true; throw e; }
    }
  });
  await Promise.all(workers);
  return out;
}

export async function llm(state: unknown, questions: Record<string, Question>): Promise<{ answers: Record<string, any> }> {
  if (!MODEL) throw new Error("CHOOSE_LLM_MODEL is not set. Example: CHOOSE_LLM_MODEL=qwen2.5:7b-instruct (Ollama) or CHOOSE_LLM_MODEL=gpt-4.1-mini with CHOOSE_LLM_BASE_URL=https://api.openai.com/v1.");
  if (!Number.isFinite(TEMP) || !(TEMP > 0)) throw new Error("CHOOSE_LLM_TEMPERATURE must be a finite number > 0");
  if (!Number.isInteger(CONCURRENCY) || CONCURRENCY < 1) throw new Error("CHOOSE_LLM_CONCURRENCY must be a positive whole number");
  if (!Number.isInteger(SAMPLES) || SAMPLES < 0) throw new Error("CHOOSE_LLM_SAMPLES must be a whole number >= 0");
  if (!Number.isInteger(PERMUTATIONS) || PERMUTATIONS < 1) throw new Error("CHOOSE_LLM_PERMUTATIONS must be an integer >= 1");
  const ctx = typeof state === "string" ? state : JSON.stringify(state, null, 2);
  const items = Object.entries(questions);
  const runOne = async ([k, q]: [string, Question]) => [k, toAnswer(q, await askQuestion(ctx, q))] as const;
  // When prefix warmup is enabled on multi (noul) batches, finish the first call before fanning out
  // so providers with KV/prefix caching populate the shared context prefix before concurrent calls arrive.
  if (PREFIX_WARMUP && items.length > 1 && items.every(([, q]) => q.type === "noul")) {
    const first = await runOne(items[0]);
    const rest = await pool(items.slice(1), CONCURRENCY, runOne);
    return { answers: Object.fromEntries([first, ...rest]) };
  }
  const entries = await pool(items, CONCURRENCY, runOne);
  return { answers: Object.fromEntries(entries) };
}
