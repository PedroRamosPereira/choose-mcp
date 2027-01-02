import { HttpError, isLogprobsRejection } from "./llm.js";

export type DoctorBackend = "typesafe" | "llm";

export type SampleDecisionResult = {
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
  uncertain: boolean;
  source?: "logprobs" | "sampling";
  samples?: number;
};

export type DoctorConfig =
  | {
      ok: true;
      backend: DoctorBackend;
      selectionNote: string;
      endpoint: string;
      model: string;
      apiKeySet: boolean;
      threshold: number;
      timeoutMs: number;
      explicitSamples: number;
      autoSamples: number;
    }
  | {
      ok: false;
      backendLabel: string;
      endpoint?: string;
      model?: string;
      apiKeySet?: boolean;
      problem: string;
      nextSteps: string[];
    };

export const DOCTOR_SAMPLE = {
  context: { task: "Fix a typo in the README" },
  question: "Which effort level fits this task?",
  options: {
    low: "Trivial mechanical edit with no complex reasoning",
    high: "Ambiguous architecture or deep debugging task",
  },
} as const;

export function sanitizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
    }
    return u.toString().replace(/\/+$/, "");
  } catch {
    return raw.replace(/\/\/[^/@\s]+@/g, "//[REDACTED]@");
  }
}

export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const raw of secrets) {
    const secret = raw?.trim();
    if (secret && secret.length >= 2) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replace(/(Bearer\s+)[^\s"',;]+/gi, "$1[REDACTED]");
  out = out.replace(/(api[_-]?key\s*[:=]\s*["']?)[^\s"',;}]+/gi, "$1[REDACTED]");
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|ts_[A-Za-z0-9_-]{8,})\b/g, "[REDACTED]");
  return out;
}

function summarizeBody(raw: string, secrets: readonly (string | undefined)[]): string {
  let text = raw.trim();
  try {
    const parsed = JSON.parse(text) as { error?: string | { message?: string }; message?: string };
    if (typeof parsed?.error === "string") text = parsed.error;
    else if (typeof parsed?.error?.message === "string") text = parsed.error.message;
    else if (typeof parsed?.message === "string") text = parsed.message;
  } catch {}
  text = redactSecrets(text.replace(/\s+/g, " ").trim(), secrets);
  return text.length > 220 ? `${text.slice(0, 217)}...` : text;
}

function isLocalEndpoint(endpoint: string): boolean {
  try {
    const { hostname } = new URL(endpoint);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function inspectConfig(env: NodeJS.ProcessEnv): DoctorConfig {
  const explicit = env.CHOOSE_BACKEND?.trim() || "";
  const hasTypesafeKey = Boolean(env.TYPESAFE_API_KEY?.trim());
  const hasLlmModel = Boolean(env.CHOOSE_LLM_MODEL?.trim());

  if (explicit && explicit !== "typesafe" && explicit !== "llm") {
    return {
      ok: false,
      backendLabel: `invalid ("${explicit}")`,
      problem: `CHOOSE_BACKEND must be "typesafe" or "llm", got "${explicit}".`,
      nextSteps: [
        `Set CHOOSE_BACKEND=llm or CHOOSE_BACKEND=typesafe, or unset CHOOSE_BACKEND for auto-detection.`,
      ],
    };
  }

  if (!explicit && !hasTypesafeKey && !hasLlmModel) {
    return {
      ok: false,
      backendLabel: "none (not configured)",
      problem: "No backend is configured: neither CHOOSE_LLM_MODEL nor TYPESAFE_API_KEY is set.",
      nextSteps: [
        "OpenAI-compatible LLM (e.g. local Ollama): CHOOSE_LLM_MODEL=qwen2.5:7b-instruct npx choose-mcp doctor",
        "TypeSafe Jev: TYPESAFE_API_KEY=<your-key> npx choose-mcp doctor",
      ],
    };
  }

  const backend: DoctorBackend = explicit
    ? (explicit as DoctorBackend)
    : hasTypesafeKey
      ? "typesafe"
      : "llm";
  const selectionNote = explicit
    ? `explicit CHOOSE_BACKEND=${explicit}`
    : backend === "typesafe"
      ? "auto-detected via TYPESAFE_API_KEY"
      : "auto-detected via CHOOSE_LLM_MODEL";

  const rawEndpoint = backend === "typesafe"
    ? (env.TYPESAFE_BASE_URL?.trim() || "https://api.typesafe.ai")
    : (env.CHOOSE_LLM_BASE_URL?.trim() || "http://localhost:11434/v1");
  const endpoint = sanitizeUrl(rawEndpoint);
  const model = backend === "typesafe"
    ? (env.JEV_MODEL?.trim() || "jev-latest")
    : (env.CHOOSE_LLM_MODEL?.trim() || "(not set)");
  const apiKeySet = backend === "typesafe"
    ? hasTypesafeKey
    : Boolean(env.CHOOSE_LLM_API_KEY?.trim());
  const backendLabel = backend === "typesafe"
    ? `typesafe (Jev, ${selectionNote})`
    : `llm (OpenAI-compatible, ${selectionNote})`;

  if (backend === "typesafe" && !hasTypesafeKey) {
    return {
      ok: false,
      backendLabel,
      endpoint,
      model,
      apiKeySet,
      problem: "TYPESAFE_API_KEY is not set for the typesafe backend.",
      nextSteps: [
        "Set TYPESAFE_API_KEY=<your-key>, or unset CHOOSE_BACKEND and set CHOOSE_LLM_MODEL to use an OpenAI-compatible LLM.",
      ],
    };
  }

  if (backend === "llm" && !hasLlmModel) {
    return {
      ok: false,
      backendLabel,
      endpoint,
      model,
      apiKeySet,
      problem: "CHOOSE_LLM_MODEL is not set for the llm backend.",
      nextSteps: [
        "Set CHOOSE_LLM_MODEL (for example: CHOOSE_LLM_MODEL=qwen2.5:7b-instruct or gpt-4.1-mini).",
      ],
    };
  }

  const urlVar = backend === "typesafe" ? "TYPESAFE_BASE_URL" : "CHOOSE_LLM_BASE_URL";
  if (!isValidHttpUrl(rawEndpoint)) {
    return {
      ok: false,
      backendLabel,
      endpoint,
      model,
      apiKeySet,
      problem: `${urlVar} is not a valid http(s) URL ("${endpoint}").`,
      nextSteps: [
        `Set ${urlVar} to a full URL starting with http:// or https://.`,
      ],
    };
  }

  const threshold = Number(env.CHOOSE_THRESHOLD?.trim() || 0.6);
  if (!(threshold >= 0 && threshold <= 1)) {
    return {
      ok: false,
      backendLabel,
      endpoint,
      model,
      apiKeySet,
      problem: "CHOOSE_THRESHOLD must be a number between 0 and 1.",
      nextSteps: ["Set CHOOSE_THRESHOLD to a value like 0.6, or unset it to use the default."],
    };
  }

  const timeoutMs = Number(env.CHOOSE_LLM_TIMEOUT_MS?.trim() || 60000);
  if (!(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647)) {
    return {
      ok: false,
      backendLabel,
      endpoint,
      model,
      apiKeySet,
      problem: "CHOOSE_LLM_TIMEOUT_MS must be a whole number of milliseconds from 1 to 2147483647.",
      nextSteps: ["Set CHOOSE_LLM_TIMEOUT_MS to a positive integer like 60000, or unset it."],
    };
  }

  const cacheDir = env.CHOOSE_CACHE_DIR?.trim() || "";
  const cacheTtlMs = Number(env.CHOOSE_CACHE_TTL_MS?.trim() || 3600000);
  if (cacheDir && (!Number.isFinite(cacheTtlMs) || !(cacheTtlMs > 0))) {
    return {
      ok: false,
      backendLabel,
      endpoint,
      model,
      apiKeySet,
      problem: "CHOOSE_CACHE_TTL_MS must be a finite number > 0.",
      nextSteps: ["Set CHOOSE_CACHE_TTL_MS to a positive number of milliseconds, or unset it."],
    };
  }

  const askUser = /^(1|true|yes)$/i.test(env.CHOOSE_ASK_USER?.trim() ?? "");
  const askUserTimeoutMs = Number(env.CHOOSE_ASK_USER_TIMEOUT_MS?.trim() || 30000);
  if (askUser && (!Number.isFinite(askUserTimeoutMs) || !(askUserTimeoutMs > 0))) {
    return {
      ok: false,
      backendLabel,
      endpoint,
      model,
      apiKeySet,
      problem: "CHOOSE_ASK_USER_TIMEOUT_MS must be a finite number > 0.",
      nextSteps: ["Set CHOOSE_ASK_USER_TIMEOUT_MS to a positive number of milliseconds, or unset it."],
    };
  }

  const explicitSamples = Number(env.CHOOSE_LLM_SAMPLES ?? 0);
  const autoSamples = Number(env.CHOOSE_LLM_AUTO_SAMPLES?.trim() || 5);
  if (backend === "llm") {
    const temp = Number(env.CHOOSE_LLM_TEMPERATURE?.trim() || 1);
    if (!Number.isFinite(temp) || !(temp > 0)) {
      return {
        ok: false,
        backendLabel,
        endpoint,
        model,
        apiKeySet,
        problem: "CHOOSE_LLM_TEMPERATURE must be a finite number > 0.",
        nextSteps: ["Set CHOOSE_LLM_TEMPERATURE to a positive number like 1, or unset it."],
      };
    }
    const concurrency = Number(env.CHOOSE_LLM_CONCURRENCY?.trim() || 4);
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      return {
        ok: false,
        backendLabel,
        endpoint,
        model,
        apiKeySet,
        problem: "CHOOSE_LLM_CONCURRENCY must be a positive whole number.",
        nextSteps: ["Set CHOOSE_LLM_CONCURRENCY to an integer >= 1 (default 4), or unset it."],
      };
    }
    if (!Number.isInteger(explicitSamples) || explicitSamples < 0) {
      return {
        ok: false,
        backendLabel,
        endpoint,
        model,
        apiKeySet,
        problem: "CHOOSE_LLM_SAMPLES must be a whole number >= 0.",
        nextSteps: ["Set CHOOSE_LLM_SAMPLES to 0 (off) or a positive integer like 5."],
      };
    }
    if (!Number.isInteger(autoSamples) || autoSamples < 0) {
      return {
        ok: false,
        backendLabel,
        endpoint,
        model,
        apiKeySet,
        problem: "CHOOSE_LLM_AUTO_SAMPLES must be a whole number >= 0.",
        nextSteps: ["Set CHOOSE_LLM_AUTO_SAMPLES to 0 (off) or a positive integer like 5."],
      };
    }
    const permutations = Number(env.CHOOSE_LLM_PERMUTATIONS?.trim() || 1);
    if (!Number.isInteger(permutations) || permutations < 1) {
      return {
        ok: false,
        backendLabel,
        endpoint,
        model,
        apiKeySet,
        problem: "CHOOSE_LLM_PERMUTATIONS must be an integer >= 1.",
        nextSteps: ["Set CHOOSE_LLM_PERMUTATIONS to 1 or higher, or unset it."],
      };
    }
  }

  return {
    ok: true,
    backend,
    selectionNote,
    endpoint,
    model,
    apiKeySet,
    threshold,
    timeoutMs,
    explicitSamples,
    autoSamples,
  };
}

function extractNetworkCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof e.cause?.code === "string") return e.cause.code;
  if (typeof e.code === "string") return e.code;
  return undefined;
}

export function classifyRuntimeError(
  err: unknown,
  cfg: Extract<DoctorConfig, { ok: true }>,
  secrets: readonly (string | undefined)[],
): { problem: string; detail?: string; nextStep: string } {
  const rawMsg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  const code = extractNetworkCode(err);
  const urlVar = cfg.backend === "typesafe" ? "TYPESAFE_BASE_URL" : "CHOOSE_LLM_BASE_URL";

  if (name === "TimeoutError" || name === "AbortError" || /\btimed?\s*out\b/i.test(rawMsg)) {
    return {
      problem: `Server timed out after ${cfg.timeoutMs} ms.`,
      nextStep: "Check that the server is running and responsive, or increase CHOOSE_LLM_TIMEOUT_MS.",
    };
  }

  if (err instanceof HttpError) {
    const detail = summarizeBody(err.body, secrets);
    if (err.status === 401 || err.status === 403) {
      return {
        problem: `API key rejected (HTTP ${err.status}).`,
        ...(detail ? { detail } : {}),
        nextStep: cfg.backend === "typesafe"
          ? "Check TYPESAFE_API_KEY (make sure it is valid, active, and has no extra spaces)."
          : "Check CHOOSE_LLM_API_KEY (set a valid key for this endpoint, or unset it if your local server needs no key).",
      };
    }
    if (isLogprobsRejection(err)) {
      return {
        problem: "Model rejected logprobs (HTTP 400) and automatic sampling fallback is disabled (CHOOSE_LLM_AUTO_SAMPLES=0).",
        ...(detail ? { detail } : {}),
        nextStep: "Unset CHOOSE_LLM_AUTO_SAMPLES (default 5) or set CHOOSE_LLM_SAMPLES=5 to estimate probabilities by sampling, or switch to a model that supports logprobs.",
      };
    }
    if (err.status === 404) {
      return {
        problem: "Model or endpoint not found (HTTP 404).",
        ...(detail ? { detail } : {}),
        nextStep: cfg.backend === "typesafe"
          ? "Check TYPESAFE_BASE_URL and JEV_MODEL."
          : "Check CHOOSE_LLM_MODEL (make sure the model exists or is pulled) and CHOOSE_LLM_BASE_URL (it should end with /v1).",
      };
    }
    if (err.status === 429) {
      return {
        problem: "Rate limited or quota exceeded (HTTP 429, after retries).",
        ...(detail ? { detail } : {}),
        nextStep: "Check your account quota/billing, or wait a moment and run doctor again.",
      };
    }
    if (err.status >= 500) {
      return {
        problem: `Server error (HTTP ${err.status}, after retries).`,
        ...(detail ? { detail } : {}),
        nextStep: "The upstream server failed to answer. Try again later or check server logs.",
      };
    }
    return {
      problem: `Server rejected the request (HTTP ${err.status}).`,
      ...(detail ? { detail } : {}),
      nextStep: cfg.backend === "typesafe"
        ? "Check JEV_MODEL and TYPESAFE_BASE_URL, then review the detail above."
        : "Check CHOOSE_LLM_MODEL and CHOOSE_LLM_BASE_URL, then review the detail above.",
    };
  }

  if (/returned no logprobs/i.test(rawMsg)) {
    return {
      problem: "Model responded, but did not return token probabilities (logprobs).",
      nextStep: "Use a model/server that exposes logprobs (OpenAI non-reasoning models, vLLM, llama.cpp, Ollama >= 0.12.11), or set CHOOSE_LLM_SAMPLES=5 to estimate probabilities by sampling.",
    };
  }

  if (/outside the allowed labels/i.test(rawMsg)) {
    return {
      problem: "Model responded, but answered outside the allowed option labels (A/B).",
      nextStep: "Use an instruction-tuned model or disable thinking/reasoning output so the model replies with a single label.",
    };
  }

  if (
    /fetch failed|Failed to parse URL/i.test(rawMsg)
    || (code !== undefined && /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|UND_ERR_)/.test(code))
  ) {
    return {
      problem: `Could not reach the server at ${cfg.endpoint}${code ? ` (${code})` : ""}.`,
      nextStep: isLocalEndpoint(cfg.endpoint)
        ? `Start your local server (for example: ollama serve) or point ${urlVar} to a reachable endpoint.`
        : `Check ${urlVar} and your network connection.`,
    };
  }

  return {
    problem: "Sample decision failed.",
    detail: redactSecrets(rawMsg, secrets),
    nextStep: "Review the error detail above and verify your environment variables.",
  };
}

function extractUrlSecret(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  try {
    return new URL(raw.trim()).password || undefined;
  } catch {
    return undefined;
  }
}

export async function runDoctor(opts: {
  version: string;
  env?: NodeJS.ProcessEnv;
  runSample: (backend: DoctorBackend, threshold: number) => Promise<SampleDecisionResult>;
  write?: (line: string) => void;
}): Promise<number> {
  const env = opts.env ?? process.env;
  const write = opts.write ?? ((line: string) => console.log(line));
  const secrets = [
    env.TYPESAFE_API_KEY,
    env.CHOOSE_LLM_API_KEY,
    extractUrlSecret(env.TYPESAFE_BASE_URL),
    extractUrlSecret(env.CHOOSE_LLM_BASE_URL),
  ];

  write(`choose-mcp doctor (v${opts.version})`);

  const cfg = inspectConfig(env);
  if (!cfg.ok) {
    write(`Backend:  ${cfg.backendLabel}`);
    if (cfg.endpoint) write(`Endpoint: ${cfg.endpoint}`);
    if (cfg.model) write(`Model:    ${cfg.model}`);
    if (cfg.apiKeySet !== undefined) write(`API key:  ${cfg.apiKeySet ? "set (hidden)" : "not set"}`);
    write("");
    write(`Status:   FAIL — ${cfg.problem}`);
    write(`Next:     ${cfg.nextSteps[0]}`);
    for (const step of cfg.nextSteps.slice(1)) write(`          ${step}`);
    return 1;
  }

  const backendLabel = cfg.backend === "typesafe"
    ? `typesafe (Jev, ${cfg.selectionNote})`
    : `llm (OpenAI-compatible, ${cfg.selectionNote})`;
  write(`Backend:  ${backendLabel}`);
  write(`Endpoint: ${cfg.endpoint}`);
  write(`Model:    ${cfg.model}`);
  write(`API key:  ${cfg.apiKeySet ? "set (hidden)" : "not set"}`);
  write("");
  write("Running a live sample decision (small real API call)...");

  const startedAt = Date.now();
  let res: SampleDecisionResult;
  try {
    res = await opts.runSample(cfg.backend, cfg.threshold);
  } catch (err) {
    const diag = classifyRuntimeError(err, cfg, secrets);
    write(`Status:   FAIL — ${diag.problem}`);
    if (diag.detail) write(`Detail:   ${diag.detail}`);
    write(`Next:     ${diag.nextStep}`);
    return 1;
  }
  const elapsedMs = Date.now() - startedAt;

  const probsText = Object.entries(res.probabilities)
    .map(([k, v]) => `${k}: ${v.toFixed(2)}`)
    .join(", ");
  write(`Result:   choice=${res.choice} (${Math.round(res.confidence * 100)}%), probabilities={${probsText}}, uncertain=${res.uncertain}`);

  if (res.source === "sampling") {
    const n = res.samples ?? (cfg.explicitSamples > 0 ? cfg.explicitSamples : cfg.autoSamples);
    const autoFallback = cfg.explicitSamples === 0;
    write(`Probs:    sampling (${autoFallback ? "automatic fallback" : `CHOOSE_LLM_SAMPLES=${cfg.explicitSamples}`}, N=${n}; steps of 1/${n})`);
    write(`Latency:  ${elapsedMs} ms`);
    write("");
    if (autoFallback) {
      write("Status:   OK (with automatic sampling fallback) — ready to use.");
      write(`Note:     This model rejected logprobs, so choose-mcp automatically fell back to sampling (N=${n}).`);
      write(`          Each decision uses multiple calls and confidence moves in steps of 1/${n}.`);
      write("Next:     Works as-is. Optionally tune CHOOSE_LLM_AUTO_SAMPLES, set CHOOSE_LLM_EARLY_STOP=1, or switch to a model that supports logprobs.");
    } else {
      write("Status:   OK (using sampling) — ready to use.");
      write(`Note:     Model did not return logprobs; probabilities were estimated via sampling (N=${n}, steps of 1/${n}).`);
      write("Next:     Works as-is. Switch to a model with logprobs if you want single-call probabilities.");
    }
    return 0;
  }

  write(`Probs:    ${cfg.backend === "typesafe" ? "native (Jev)" : "logprobs (native token probabilities)"}`);
  write(`Latency:  ${elapsedMs} ms`);
  write("");
  write("Status:   OK — ready to use.");
  return 0;
}
