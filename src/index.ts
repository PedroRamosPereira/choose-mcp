#!/usr/bin/env node
import {
  CLIENT_CAPABILITIES_META_KEY,
  McpServer,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { z } from "zod";
import { cacheKey, readCache, writeCache } from "./cache.js";
import { DOCTOR_SAMPLE, runDoctor, type DoctorBackend, type SampleDecisionResult } from "./doctor.js";
import { llm, post, type Question } from "./llm.js";
import { findLastDecisionId, recordDecision, recordFeedback } from "./log.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };
const IS_DOCTOR = process.argv[2] === "doctor";
const API = process.env.TYPESAFE_BASE_URL?.trim() || "https://api.typesafe.ai";
const MODEL = process.env.JEV_MODEL?.trim() || "jev-latest";
const DEFAULT_THRESHOLD = Number(process.env.CHOOSE_THRESHOLD?.trim() || 0.6);
const CACHE_DIR = process.env.CHOOSE_CACHE_DIR?.trim() || "";
const CACHE_TTL_MS = Number(process.env.CHOOSE_CACHE_TTL_MS?.trim() || 3600000);
const ASK_USER = /^(1|true|yes)$/i.test(process.env.CHOOSE_ASK_USER?.trim() ?? "");
const ASK_USER_TIMEOUT_MS = Number(process.env.CHOOSE_ASK_USER_TIMEOUT_MS?.trim() || 30000);
const LOG_PATH = process.env.CHOOSE_LOG_PATH?.trim() || "";
let lastDecisionId: string | undefined;
// Auto-detect: an existing TypeSafe key keeps Jev (backward compatible); otherwise an LLM model selects "llm".
const hasTypesafeKey = Boolean(process.env.TYPESAFE_API_KEY?.trim());
const hasLlmModel = Boolean(process.env.CHOOSE_LLM_MODEL?.trim());
const BACKEND = process.env.CHOOSE_BACKEND?.trim() || (hasTypesafeKey || !hasLlmModel ? "typesafe" : "llm");
if (!IS_DOCTOR) {
  if (!(DEFAULT_THRESHOLD >= 0 && DEFAULT_THRESHOLD <= 1)) throw new Error("CHOOSE_THRESHOLD must be a number between 0 and 1");
  if (CACHE_DIR && (!Number.isFinite(CACHE_TTL_MS) || !(CACHE_TTL_MS > 0)))
    throw new Error("CHOOSE_CACHE_TTL_MS must be a finite number > 0");
  if (ASK_USER && (!Number.isFinite(ASK_USER_TIMEOUT_MS) || !(ASK_USER_TIMEOUT_MS > 0)))
    throw new Error("CHOOSE_ASK_USER_TIMEOUT_MS must be a finite number > 0");
  // Tool calls still fail with a clear error; this makes a broken install visible in the client's MCP logs right away.
  if (!hasTypesafeKey && !hasLlmModel)
    console.error("choose-mcp: no backend configured. Set CHOOSE_LLM_MODEL (OpenAI-compatible LLM) or TYPESAFE_API_KEY (Jev); every call will fail until then.");
}

async function jev(state: unknown, questions: Record<string, Question>): Promise<{ answers: Record<string, any> }> {
  const key = process.env.TYPESAFE_API_KEY?.trim();
  if (!key) throw new Error("TYPESAFE_API_KEY is not set. Set it to use Jev, or set CHOOSE_LLM_MODEL to use an OpenAI-compatible LLM (see README).");
  return post("TypeSafe", `${API.replace(/\/+$/, "")}/v1/systemone`, key, { model: MODEL, state, questions });
}

function engine() {
  if (BACKEND === "typesafe") return jev;
  if (BACKEND === "llm") return llm;
  throw new Error(`CHOOSE_BACKEND must be "typesafe" or "llm", got "${BACKEND}"`);
}

// "single" mode: one Choice question. "multi" mode: one Noul per option (each option is judged on its own).
export async function choose(a: {
  context: unknown;
  question: string;
  options: Record<string, string>;
  mode: "single" | "multi";
  threshold: number;
}) {
  const key = CACHE_DIR
    ? cacheKey({
        backend: BACKEND,
        model: BACKEND === "typesafe" ? MODEL : (process.env.CHOOSE_LLM_MODEL?.trim() ?? ""),
        temperature: BACKEND === "llm" ? (process.env.CHOOSE_LLM_TEMPERATURE?.trim() || "1") : "",
        permutations: BACKEND === "llm" ? (process.env.CHOOSE_LLM_PERMUTATIONS?.trim() || "1") : "",
        mode: a.mode,
        threshold: a.threshold,
        context: a.context,
        question: a.question,
        options: a.options,
      })
    : "";
  if (key) {
    const hit = readCache<Record<string, unknown>>(CACHE_DIR, key);
    if (hit) return hit;
  }
  let result: Record<string, unknown>;
  if (a.mode === "single") {
    const { answers } = await engine()(a.context, {
      q: { type: "choice", instructions: a.question, criteria: a.options },
    });
    const { choice, confidence, probabilities, source, samples, orderDisagreement } = answers.q as {
      choice: string;
      confidence: number;
      probabilities: Record<string, number>;
      source?: "logprobs" | "sampling";
      samples?: number;
      orderDisagreement?: boolean;
    };
    const runnerUp = Object.keys(probabilities)
      .filter((k) => k !== choice)
      .sort((x, y) => (probabilities[y] ?? 0) - (probabilities[x] ?? 0))[0];
    const margin = runnerUp !== undefined ? Math.max(0, (probabilities[choice] ?? 0) - (probabilities[runnerUp] ?? 0)) : undefined;
    const samplingMeta = source === "sampling"
      ? { source: "sampling" as const, note: `Estimated by sampling (N=${samples}); confidence moves in steps of 1/${samples}.` }
      : {};
    result = {
      choice,
      confidence,
      ...(runnerUp !== undefined ? { runnerUp, margin } : {}),
      probabilities,
      uncertain: confidence < a.threshold || Boolean(orderDisagreement),
      ...samplingMeta,
    };
  } else {
    const names = Object.keys(a.options);
    const qs = Object.fromEntries(
      names.map((n, i) => [`o${i}`, { type: "noul" as const, instructions: `${a.question}\nOption under review: "${n}": ${a.options[n]}. Does this option fit?` }]),
    );
    const { answers } = await engine()(a.context, qs);
    const probabilities = Object.fromEntries(names.map((n, i) => [n, answers[`o${i}`].noul as number]));
    const approved = names.filter((n) => probabilities[n] >= 0.5).sort((x, y) => probabilities[y] - probabilities[x]);
    // Noul near 0.5 = real doubt between yes and no. With threshold 0.6, doubtful = between 0.4 and 0.6.
    const doubtful = names.filter((n) => probabilities[n] > 1 - a.threshold && probabilities[n] < a.threshold);
    const sampled = Object.values(answers).find((x: any) => x.source === "sampling");
    const samplingMeta = sampled
      ? { source: "sampling" as const, note: `Estimated by sampling (N=${sampled.samples}); confidence moves in steps of 1/${sampled.samples}.` }
      : {};
    result = { approved, probabilities, doubtful, uncertain: doubtful.length > 0, ...samplingMeta };
  }
  if (key) writeCache(CACHE_DIR, key, result, CACHE_TTL_MS);
  return result;
}

const DESCRIPTION = `Route, delegate, classify, rank or filter: pick between known options and get a probability for each plus an uncertainty flag (backend: TypeSafe's Jev model or any OpenAI-compatible LLM). Use it whenever you need to decide between known options based on context: route a task to an agent, pick the right effort level or model for a task, pick the best result among several, filter the relevant items from a list, or any other "which of these options" decision. Use it at any step where you spot that need, not only at the orchestrator step.

INPUT
- context: everything the decision needs (text or JSON). Prefer JSON with named fields, e.g. {"task": "...", "agents": [...]}. The model only sees what is here.
- question: the decision in natural language, complete and specific.
- options: object {name: description}. Clear, distinct descriptions. Include a "none" option if nothing might fit.
- mode: "single" picks exactly one option; "multi" judges each option separately and returns every option that fits (use it to filter lists).
- threshold (optional): minimum confidence, 0 to 1.

OUTPUT (JSON)
- mode "single": {choice, confidence, runnerUp, margin, probabilities, uncertain}
- mode "multi": {approved (sorted), probabilities, doubtful, uncertain}

WHEN uncertain = true: follow the uncertainty rule configured for you (decide alone, escalate, etc.). If no rule is configured, DO NOT proceed: show the options and probabilities to the user and wait for their answer. When margin is small (e.g. < 0.15), consider runnerUp carefully before acting.`;

// Sent in the MCP handshake; clients put it in the model's system prompt even when tool schemas are deferred.
const INSTRUCTIONS = `choose-mcp turns "which of these options?" decisions into one call that returns probabilities and an uncertainty flag.

Call the choose tool on your own, without the user asking, when:
- you are about to delegate a task to an agent, subagent or model and more than one could take it;
- you must pick an effort level, model tier or strategy before acting;
- you must pick the best of several results, drafts or candidates;
- you must filter or classify a list of items by relevance (mode "multi").

Do NOT call it when there is only one reasonable option, the user already decided, the decision is trivial and easy to undo, or the question has no fixed set of options.

Put every fact the decision needs in "context" (JSON with named fields), write distinct option descriptions and add a "none" option when nothing may fit. If the result has uncertain=true, follow your configured rule; with no rule, show the options and probabilities to the user and wait.`;

type PendingElicitation = { base: Record<string, unknown>; expiresAt: number };
const pendingElicitations = new Map<string, PendingElicitation>();
const PENDING_ELICITATION_TTL_MS = Math.max(ASK_USER_TIMEOUT_MS * 2, 60_000);

function prunePendingElicitations(now = Date.now()) {
  for (const [id, entry] of pendingElicitations) {
    if (entry.expiresAt <= now) pendingElicitations.delete(id);
  }
  while (pendingElicitations.size >= 100) {
    const oldest = pendingElicitations.keys().next().value;
    if (oldest === undefined) break;
    pendingElicitations.delete(oldest);
  }
}

function supportsFormElicitation(server: McpServer, ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = (envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined)
    ?? server.server.getClientCapabilities();
  const elicitation = caps?.elicitation;
  return Boolean(elicitation && (elicitation.form !== undefined || elicitation.url === undefined));
}

function buildElicitationPrompt(
  args: { question: string; options: Record<string, string>; mode: "single" | "multi" },
  result: Record<string, unknown>,
) {
  if (!ASK_USER || args.mode !== "single" || result.uncertain !== true) return undefined;
  const probabilities = result.probabilities as Record<string, number> | undefined;
  if (!probabilities) return undefined;
  const top = Object.keys(probabilities)
    .sort((x, y) => probabilities[y] - probabilities[x])
    .slice(0, 3);
  if (top.length < 2) return undefined;
  const summary = top.map((n) => `- ${n} (${Math.round(probabilities[n] * 100)}%): ${args.options[n] ?? ""}`).join("\n");
  return inputRequired.elicit({
    mode: "form",
    message: `${args.question}\n\nUncertain decision. Choose one of the top options:\n${summary}`,
    requestedSchema: {
      type: "object",
      properties: {
        choice: {
          type: "string",
          title: "Choice",
          enum: top,
          enumNames: top.map((n) => `${n} (${Math.round(probabilities[n] * 100)}%)`),
          default: top[0],
        },
      },
      required: ["choice"],
    },
  });
}

function finalizeChoose(
  args: { context: unknown; question: string; options: Record<string, string>; mode: "single" | "multi" },
  asked: Record<string, unknown>,
) {
  let r: Record<string, unknown> = asked;
  if (LOG_PATH) {
    const decisionId = randomUUID();
    lastDecisionId = decisionId;
    recordDecision(LOG_PATH, {
      id: decisionId,
      mode: args.mode,
      context: args.context,
      question: args.question,
      options: args.options,
      ...(asked as {
        choice?: string;
        confidence?: number;
        approved?: string[];
        doubtful?: string[];
        probabilities: Record<string, number>;
        uncertain: boolean;
      }),
    });
    r = { ...asked, decisionId };
  }
  return { structuredContent: r, content: [{ type: "text" as const, text: JSON.stringify(r) }] };
}

function createServer() {
  const server = new McpServer(
    { name: "choose", version },
    {
      instructions: INSTRUCTIONS,
      cacheHints: {
        "server/discover": { ttlMs: 300_000, cacheScope: "public" },
        "tools/list": { ttlMs: 300_000, cacheScope: "public" },
      },
      ...(ASK_USER ? { inputRequired: { roundTimeoutMs: ASK_USER_TIMEOUT_MS } } : {}),
    },
  );

  server.registerTool(
    "choose",
    {
      title: "Choose between options",
      description: DESCRIPTION,
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        context: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]),
        question: z.string().min(1),
        options: z.record(z.string(), z.string()).refine((o) => Object.keys(o).length >= 2 && Object.keys(o).length <= 255, "2 to 255 options"),
        mode: z.enum(["single", "multi"]).default("single"),
        threshold: z.number().min(0).max(1).optional(),
      },
      outputSchema: {
        choice: z.string().optional(),
        confidence: z.number().optional(),
        runnerUp: z.string().optional(),
        margin: z.number().optional(),
        approved: z.array(z.string()).optional(),
        doubtful: z.array(z.string()).optional(),
        probabilities: z.record(z.string(), z.number()),
        uncertain: z.boolean(),
        elicited: z.boolean().optional(),
        source: z.enum(["logprobs", "sampling"]).optional(),
        note: z.string().optional(),
        decisionId: z.string().optional(),
      },
    },
    async (args, ctx) => {
      try {
        if (ctx.mcpReq.inputResponses !== undefined) {
          const stateId = ctx.mcpReq.requestState();
          const pending = typeof stateId === "string" ? pendingElicitations.get(stateId) : undefined;
          if (typeof stateId === "string") pendingElicitations.delete(stateId);
          const base = pending?.base ?? (await choose({ ...args, threshold: args.threshold ?? DEFAULT_THRESHOLD }));
          const resp = inputResponse(ctx.mcpReq.inputResponses, "choice");
          const picked = resp.kind === "elicit" && resp.action === "accept" && typeof resp.content?.choice === "string"
            ? resp.content.choice
            : undefined;
          const asked = picked && Object.hasOwn(args.options, picked)
            ? { ...base, choice: picked, uncertain: false, elicited: true }
            : base;
          return finalizeChoose(args, asked);
        }

        const base = await choose({ ...args, threshold: args.threshold ?? DEFAULT_THRESHOLD });
        if (supportsFormElicitation(server, ctx)) {
          const elicitReq = buildElicitationPrompt(args, base);
          if (elicitReq) {
            prunePendingElicitations();
            const stateId = randomUUID();
            pendingElicitations.set(stateId, { base, expiresAt: Date.now() + PENDING_ELICITATION_TTL_MS });
            return inputRequired({
              inputRequests: { choice: elicitReq },
              requestState: stateId,
            });
          }
        }
        return finalizeChoose(args, base);
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: String(e) }] };
      }
    },
  );

  if (LOG_PATH) {
    server.registerTool(
      "choose_feedback",
      {
        title: "Record feedback on a decision",
        description: "Record whether a previous local choose decision was right (stored only in CHOOSE_LOG_PATH for local calibration).",
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        inputSchema: {
          decisionId: z.string().min(1).optional(),
          correct: z.boolean(),
          answer: z.string().min(1).optional(),
          note: z.string().optional(),
        },
        outputSchema: {
          recorded: z.boolean(),
          decisionId: z.string(),
        },
      },
      async (args) => {
        try {
          const id = args.decisionId ?? lastDecisionId ?? findLastDecisionId(LOG_PATH);
          if (!id) throw new Error("No decisionId provided and no prior decision found in CHOOSE_LOG_PATH.");
          recordFeedback(LOG_PATH, {
            id,
            correct: args.correct,
            ...(args.answer ? { answer: args.answer } : {}),
            ...(args.note ? { note: args.note } : {}),
          });
          const r = { recorded: true, decisionId: id };
          return { structuredContent: r, content: [{ type: "text", text: JSON.stringify(r) }] };
        } catch (e) {
          return { isError: true, content: [{ type: "text", text: String(e) }] };
        }
      },
    );
  }

  return server;
}

async function runDoctorSample(backend: DoctorBackend, threshold: number): Promise<SampleDecisionResult> {
  const run = backend === "typesafe" ? jev : llm;
  const { answers } = await run(DOCTOR_SAMPLE.context, {
    q: { type: "choice", instructions: DOCTOR_SAMPLE.question, criteria: { ...DOCTOR_SAMPLE.options } },
  });
  const { choice, confidence, probabilities, source, samples, orderDisagreement } = answers.q as {
    choice: string;
    confidence: number;
    probabilities: Record<string, number>;
    source?: "logprobs" | "sampling";
    samples?: number;
    orderDisagreement?: boolean;
  };
  return {
    choice,
    confidence,
    probabilities,
    uncertain: confidence < threshold || Boolean(orderDisagreement),
    ...(source ? { source } : {}),
    ...(samples !== undefined ? { samples } : {}),
  };
}

if (IS_DOCTOR) {
  process.exitCode = await runDoctor({ version, env: process.env, runSample: runDoctorSample });
} else {
  serveStdio(createServer);
}
