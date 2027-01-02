// End-to-end test: one fake server mimics the TypeSafe API and an OpenAI-compatible LLM; calls go through a real MCP client.
import http from "node:http";
import fs from "node:fs";
import assert from "node:assert";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { labelMass, scale, shouldStopEarly } from "../dist/llm.js";

// Unit: label mass, temperature scaling and early stopping.
assert.equal(shouldStopEarly({ A: 2, B: 0 }, 2, 5), true); // unanimous after 2
assert.equal(shouldStopEarly({ A: 1, B: 1 }, 2, 5), false); // split
assert.equal(shouldStopEarly({ A: 3, B: 1 }, 4, 5), true); // unbeatable majority
assert.equal(shouldStopEarly({ A: 1, B: 0 }, 1, 5), false); // below minRuns
const near = (x, y) => assert.ok(Math.abs(x - y) < 1e-6, `${x} != ${y}`);
const t = (token, p) => ({ token, logprob: Math.log(p) });
const m = labelMass([t(" A", 0.4), t("a", 0.1), t("**B", 0.3), t("The", 0.2)], ["A", "B"]);
near(m.A, 0.5); near(m.B, 0.3); // variants merged, "The" left out
near(labelMass([t("* A", 0.5), t("- B", 0.3), t("> C", 0.2)], ["A", "B"]).A, 0.5);
near(labelMass([t("* A", 0.5), t("- B", 0.3), t("The answer is A", 0.2)], ["A", "B"]).B, 0.3);
near(scale(m, 1).A, 0.625); // renormalized among valid labels
assert.ok(scale(m, 2).A < 0.625 && scale(m, 2).A > 0.5); // T > 1 flattens
assert.ok(scale(m, 0.5).A > 0.625); // T < 1 sharpens
near(scale({ A: 0.7, B: 0.3 }, 1e-320).A, 1);
near(scale({ A: 0.7, B: 0.3 }, 1e-320).B, 0);
near(scale({ A: 0.5, B: 0.5 }, 1e-320).A, 0.5);
near(labelMass([{ token: "A", logprob: -Infinity }, { token: "B", logprob: Math.log(0.5) }], ["A", "B"]).A, 0);
for (const bad of [{ token: "A", logprob: null }, { token: "A", logprob: NaN }, { token: "A", logprob: Infinity }, { token: null, logprob: -0.1 }])
  assert.throws(() => labelMass([bad], ["A", "B"]), /Invalid top_logprobs/);

const lp = (pairs) => pairs.map(([token, p]) => ({ token, logprob: Math.log(p), bytes: [] }));

let sampleCalls = 0;

function fakeChat(body) {
  if (body.model === "fail") return [401, { error: { message: "bad key" } }];
  if (body.model === "nologprobs") {
    if (!body.logprobs) sampleCalls++;
    return [200, { choices: [{ message: { role: "assistant", content: "B" }, logprobs: null }] }];
  }
  if (body.model === "split-samples") {
    if (body.logprobs) return [200, { choices: [{ message: { role: "assistant", content: "A" }, logprobs: null }] }];
    const token = sampleCalls++ % 2 === 0 ? "A" : "B";
    return [200, { choices: [{ message: { role: "assistant", content: token }, logprobs: null }] }];
  }
  if (body.model === "notoplogprobs") return [200, { choices: [{ message: { role: "assistant", content: "B" }, logprobs: { content: [{ token: "B", logprob: -0.1 }] } }] }];
  const prompt = body.messages.at(-1).content;
  const top = body.model === "chatty" ? lp([["Sure", 0.9], ["Here", 0.1]])
    : prompt.includes("Options:") ? lp([["A", 0.5], [" B", 0.3], ["The", 0.2]]) // 20% outside the labels
    : prompt.includes('"a"') ? lp([["Yes", 0.9], ["No", 0.1]])
    : prompt.includes('"b"') ? lp([["Yes", 0.45], [" no", 0.35], ["Maybe", 0.2]])
    : lp([["Yes", 0.1], ["No", 0.9]]);
  const { token, logprob } = top[0];
  return [200, { choices: [{ message: { role: "assistant", content: token }, logprobs: { content: [{ token, logprob, top_logprobs: top }] } }] }];
}

// Failure models shared by both APIs: "flaky" answers 503 and 429, then works; "busy" is always 429; "slow" never answers.
const hits = {};
function trouble({ model }) {
  hits[model] = (hits[model] ?? 0) + 1;
  if (model.endsWith("flaky") && hits[model] <= 2) return [hits[model] === 1 ? 503 : 429, { error: "try later" }];
  if (model.endsWith("busy")) return [429, { error: "rate limited" }];
}

function fakeJev({ model, questions }) {
  if (model === "jev-denied") return [401, { error: "bad key" }];
  const answers = {};
  for (const [k, q] of Object.entries(questions)) {
    if (q.type === "choice") answers[k] = { type: "choice", choice: "codex", confidence: 0.45, probabilities: { codex: 0.55, claude: 0.45 } };
    else answers[k] = { type: "noul", noul: q.instructions.includes('"a"') ? 0.9 : q.instructions.includes('"b"') ? 0.55 : 0.1 };
  }
  return [200, { model: "jev-latest", answers, usage: {} }];
}

const api = http.createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    const body = JSON.parse(b);
    if (body.model.endsWith("slow")) return;
    const [status, json] = trouble(body) ?? (req.url.endsWith("/chat/completions") ? fakeChat(body) : fakeJev(body));
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(json));
  });
}).listen(0);
await new Promise((r) => api.once("listening", r));
const BASE = `http://127.0.0.1:${api.address().port}`;

// The developer's shell may carry JEV_*/TYPESAFE_* vars; drop them so each case controls its own config.
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CHOOSE_|JEV_|TYPESAFE_)/.test(k)));
const clients = [];
async function connect(env) {
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: { ...clean, ...env } }));
  clients.push(c);
  const raw = (a) => c.callTool({ name: "choose", arguments: a });
  return { raw, call: async (a) => JSON.parse((await raw(a)).content[0].text) };
}

const SINGLE = { context: { task: "refactor" }, question: "Which agent?", options: { codex: "good at refactoring", claude: "good at writing" } };
const MULTI = { context: "x", question: "Relevant?", options: { a: "1", b: "2", c: "3" }, mode: "multi" };
const LLM = { CHOOSE_LLM_BASE_URL: BASE };

// TypeSafe backend (auto-detected from the key: backward compatible).
{
  const { raw, call } = await connect({ TYPESAFE_API_KEY: "x", TYPESAFE_BASE_URL: BASE });
  assert.equal(clients.at(-1).getServerVersion()?.version, JSON.parse(fs.readFileSync("package.json")).version);
  assert.match(clients.at(-1).getInstructions() ?? "", /without the user asking/);
  const [tool] = (await clients.at(-1).listTools()).tools;
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.match(tool.description, /^Route, delegate/);
  const single = await call(SINGLE);
  assert.deepEqual([single.choice, single.runnerUp, single.uncertain], ["codex", "claude", true]);
  near(single.margin, 0.1);
  assert.deepEqual((await raw(SINGLE)).structuredContent, single);
  const multi = await call(MULTI);
  assert.deepEqual(multi.approved, ["a", "b"]);
  assert.deepEqual(multi.doubtful, ["b"]);
  assert.ok((await raw({ context: "x", question: "?", options: { only: "one" } })).isError);
}

// MCP Registry metadata stays consistent with package.json.
{
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const srv = JSON.parse(fs.readFileSync("server.json", "utf8"));
  assert.equal(pkg.mcpName, "io.github.PedroRamosPereira/choose-mcp");
  assert.equal(srv.name, pkg.mcpName);
  assert.equal(srv.version, pkg.version);
  assert.ok(srv.description.length > 0 && srv.description.length <= 100);
  assert.equal(srv.packages?.[0]?.registryType, "npm");
  assert.equal(srv.packages?.[0]?.identifier, pkg.name);
  assert.equal(srv.packages?.[0]?.version, pkg.version);
  assert.equal(srv.packages?.[0]?.transport?.type, "stdio");
}

// LLM backend, explicit.
{
  const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", ...LLM });
  const s = await call(SINGLE);
  assert.equal(s.choice, "codex");
  assert.equal(s.runnerUp, "claude");
  near(s.probabilities.codex, 0.625);
  near(s.margin, 0.25); // 0.625 - 0.375
  near(s.confidence, 0.5); // 0.625 * coverage 0.8
  assert.equal(s.uncertain, true);
  const mu = await call(MULTI);
  assert.deepEqual(mu.approved, ["a", "b"]);
  assert.deepEqual(mu.doubtful, ["b"]);
  near(mu.probabilities.b, 0.55); // 0.8 * 0.5625 + 0.2 * 0.5
  near(mu.probabilities.c, 0.1);
}

// Prefix warmup in multi mode finishes the first option before launching the remaining options concurrently.
{
  const [{ execFile }, { promisify }, { extractCachedTokens }] = await Promise.all([
    import("node:child_process"),
    import("node:util"),
    import("../dist/llm.js"),
  ]);
  const runFile = promisify(execFile);
  assert.equal(extractCachedTokens({ prompt_tokens_details: { cached_tokens: 1200 } }), 1200);
  assert.equal(extractCachedTokens({ prompt_cache_hit_tokens: 900 }), 900);

  let warmupSawParallelDuringFirst = false;
  let warmupFirstDone = false;
  let warmupCount = 0;
  const warmupServer = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const body = JSON.parse(b);
      const idx = ++warmupCount;
      if (idx > 1 && !warmupFirstDone) warmupSawParallelDuringFirst = true;
      const delay = idx === 1 ? 40 : 0;
      setTimeout(() => {
        if (idx === 1) warmupFirstDone = true;
        const [status, json] = fakeChat({ ...body, model: "fake" });
        json.usage = { prompt_tokens: 1500, prompt_tokens_details: { cached_tokens: idx === 1 ? 0 : 1200 } };
        res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(json));
      }, delay);
    });
  }).listen(0);
  await new Promise((r) => warmupServer.once("listening", r));
  const warmupBase = `http://127.0.0.1:${warmupServer.address().port}`;
  try {
    const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "warmup-check", CHOOSE_LLM_PREFIX_WARMUP: "1", CHOOSE_LLM_BASE_URL: warmupBase });
    const mu = await call(MULTI);
    assert.deepEqual(mu.approved, ["a", "b"]);
    assert.equal(warmupCount, 3);
    assert.equal(warmupSawParallelDuringFirst, false);

    warmupCount = 0;
    warmupFirstDone = false;
    const { stdout: out } = await runFile("node", ["scripts/bench-multi-cache.mjs"], {
      env: { ...clean, CHOOSE_LLM_MODEL: "warmup-check", CHOOSE_LLM_BASE_URL: warmupBase, CHOOSE_LLM_PREFIX_WARMUP: "1" },
      encoding: "utf8",
    });
    assert.match(out, /warmup=on/);
    assert.match(out, /cache_hit=60\.0%/);
  } finally {
    warmupServer.close();
  }
}

// Calibration temperature changes "single" confidence only, never the Yes/No scores of "multi".
{
  const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_LLM_TEMPERATURE: "3", ...LLM });
  assert.ok((await call(SINGLE)).probabilities.codex < 0.625);
  near((await call(MULTI)).probabilities.b, 0.55);
}

// Option permutations: unit check, pure position bias forces uncertain=true, consistent winner stays certain.
{
  const { optionPermutations } = await import("../dist/llm.js");
  assert.deepEqual(optionPermutations(["a", "b", "c"], 3), [["a", "b", "c"], ["b", "c", "a"], ["c", "a", "b"]]);
  assert.deepEqual(optionPermutations(["a", "b"], 5), [["a", "b"], ["b", "a"]]);

  const permServer = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const body = JSON.parse(b);
      if (body.model === "pos-bias") {
        const top = lp([["A", 0.75], ["B", 0.25]]);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "A" }, logprobs: { content: [{ token: "A", logprob: top[0].logprob, top_logprobs: top }] } }] }));
        return;
      }
      if (body.model === "stable-claude") {
        const claudeIsA = body.messages.at(-1).content.includes("A) claude:");
        const top = claudeIsA ? lp([["A", 0.85], ["B", 0.15]]) : lp([["B", 0.7], ["A", 0.3]]);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: top[0].token }, logprobs: { content: [{ token: top[0].token, logprob: top[0].logprob, top_logprobs: top }] } }] }));
        return;
      }
      const [status, json] = fakeChat(body);
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(json));
    });
  }).listen(0);
  await new Promise((r) => permServer.once("listening", r));
  const permBase = `http://127.0.0.1:${permServer.address().port}`;
  try {
    {
      const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "pos-bias", CHOOSE_LLM_PERMUTATIONS: "2", CHOOSE_LLM_BASE_URL: permBase });
      const s = await call({ ...SINGLE, threshold: 0.4 });
      near(s.probabilities.codex, 0.5);
      near(s.probabilities.claude, 0.5);
      assert.equal(s.uncertain, true);
    }
    {
      const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "stable-claude", CHOOSE_LLM_PERMUTATIONS: "2", CHOOSE_LLM_BASE_URL: permBase });
      const s = await call(SINGLE);
      assert.equal(s.choice, "claude");
      near(s.confidence, 0.775);
      assert.equal(s.uncertain, false);
    }
    {
      const r = await (await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_LLM_PERMUTATIONS: "0", CHOOSE_LLM_BASE_URL: permBase })).raw(SINGLE);
      assert.ok(r.isError);
      assert.match(r.content[0].text, /CHOOSE_LLM_PERMUTATIONS/);
    }
  } finally {
    permServer.close();
  }
}

// Conformal prediction sets & isotonic calibration (PAVA) unit + script check.
{
  const [
    { default: os },
    { default: path },
    { execFile },
    { promisify },
    { evaluateConformal, fitIsotonic, predictIsotonic },
  ] = await Promise.all([
    import("node:os"),
    import("node:path"),
    import("node:child_process"),
    import("node:util"),
    import("../scripts/calib-methods.mjs"),
  ]);
  const runFile = promisify(execFile);

  const blocks = fitIsotonic([
    { score: 0.2, correct: true },
    { score: 0.4, correct: false },
    { score: 0.8, correct: true },
  ]);
  assert.ok(predictIsotonic(blocks, 0.2) <= predictIsotonic(blocks, 0.4));
  assert.ok(predictIsotonic(blocks, 0.4) <= predictIsotonic(blocks, 0.8));
  near(predictIsotonic(blocks, 0.3), 0.5); // pooled violators (1,0) -> 0.5

  const conf = evaluateConformal([
    { probs: { a: 0.9, b: 0.1 }, c: 1, answer: "a" },
    { probs: { a: 0.85, b: 0.15 }, c: 1, answer: "a" },
    { probs: { a: 0.55, b: 0.45 }, c: 1, answer: "b" },
    { probs: { a: 0.95, b: 0.05 }, c: 1, answer: "a" },
  ], 0.2);
  assert.ok(conf.cutoff >= 0 && conf.cutoff <= 1);
  assert.ok(conf.coverage >= 0 && conf.coverage <= 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "choose-calib-"));
  const file = path.join(dir, "calib.jsonl");
  try {
    const lines = [
      { context: "1", question: "Q?", options: { codex: "a", claude: "b" }, answer: "codex" },
      { context: "2", question: "Q?", options: { codex: "a", claude: "b" }, answer: "codex" },
      { context: "3", question: "Q?", options: { codex: "a", claude: "b" }, answer: "claude" },
      { context: "4", question: "Q?", options: { codex: "a", claude: "b" }, answer: "codex" },
    ];
    fs.writeFileSync(file, lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    const { stdout } = await runFile("node", ["scripts/calibrate.mjs", file], {
      env: { ...clean, CHOOSE_LLM_MODEL: "fake", CHOOSE_LLM_BASE_URL: BASE },
      encoding: "utf8",
    });
    assert.match(stdout, /Calibration comparison \(ECE/);
    assert.match(stdout, /isotonic \(PAVA/);
    assert.match(stdout, /Winner on ECE:/);
    assert.match(stdout, /Conformal prediction sets/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Golden calibration dataset validation + --baseline pass/fail + --report Markdown output.
{
  const [{ default: os }, { default: path }, { execFile }, { promisify }] = await Promise.all([
    import("node:os"),
    import("node:path"),
    import("node:child_process"),
    import("node:util"),
  ]);
  const runFile = promisify(execFile);

  const golden = fs.readFileSync("scripts/calib.golden.jsonl", "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  assert.equal(golden.length, 50);
  for (const row of golden) {
    assert.ok(row.options && Object.keys(row.options).length >= 2);
    assert.ok(row.answer in row.options);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "choose-guard-"));
  const dataFile = path.join(dir, "d.jsonl");
  const okBase = path.join(dir, "ok.json");
  const strictBase = path.join(dir, "strict.json");
  const reportFile = path.join(dir, "report.md");
  try {
    const lines = [
      { context: "1", question: "Q?", options: { codex: "a", claude: "b" }, answer: "codex" },
      { context: "2", question: "Q?", options: { codex: "a", claude: "b" }, answer: "codex" },
    ];
    fs.writeFileSync(dataFile, lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    fs.writeFileSync(okBase, JSON.stringify({ minAccuracy: 0.9, maxEce: 0.5, accuracyTolerance: 0.05, eceTolerance: 0.05 }), "utf8");
    fs.writeFileSync(strictBase, JSON.stringify({ minAccuracy: 1, maxEce: 0.01, accuracyTolerance: 0, eceTolerance: 0 }), "utf8");

    const { stdout } = await runFile("node", ["scripts/calibrate.mjs", dataFile, "--baseline", okBase, "--report", reportFile], {
      env: { ...clean, CHOOSE_LLM_MODEL: "fake", CHOOSE_LLM_BASE_URL: BASE },
      encoding: "utf8",
    });
    assert.match(stdout, /BASELINE PASS/);
    const report = fs.readFileSync(reportFile, "utf8");
    assert.match(report, /# Calibration report/);
    assert.match(report, /\| CHOOSE_THRESHOLD \|/);

    let failed = false;
    try {
      await runFile("node", ["scripts/calibrate.mjs", dataFile, "--baseline", strictBase], {
        env: { ...clean, CHOOSE_LLM_MODEL: "fake", CHOOSE_LLM_BASE_URL: BASE },
        encoding: "utf8",
      });
    } catch (e) {
      failed = true;
      assert.match(String(e.stderr ?? ""), /BASELINE FAIL/);
    }
    assert.equal(failed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Calibrating "multi" mode with approved lists.
{
  const [{ default: os }, { default: path }, { execFile }, { promisify }] = await Promise.all([
    import("node:os"),
    import("node:path"),
    import("node:child_process"),
    import("node:util"),
  ]);
  const runFile = promisify(execFile);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "choose-multi-calib-"));
  const file = path.join(dir, "multi.jsonl");
  try {
    const lines = [
      { context: "x", question: "Relevant?", options: { a: "1", b: "2", c: "3" }, approved: ["a", "b"] },
      { context: "y", question: "Relevant?", options: { a: "1", b: "2", c: "3" }, approved: ["a"] },
    ];
    fs.writeFileSync(file, lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    const { stdout } = await runFile("node", ["scripts/calibrate.mjs", file], {
      env: { ...clean, CHOOSE_LLM_MODEL: "fake", CHOOSE_LLM_BASE_URL: BASE },
      encoding: "utf8",
    });
    assert.match(stdout, /mode: multi/);
    assert.match(stdout, /examples: 2 \(6 option decisions\)/);
    assert.match(stdout, /precision=.*recall=.*F1=/);
    assert.match(stdout, /ECE \(Yes\/No\):/);
    assert.match(stdout, /CHOOSE_THRESHOLD/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Local decision log + choose_feedback + calibration directly from the log JSONL.
{
  const [{ default: os }, { default: path }, { execFile }, { promisify }] = await Promise.all([
    import("node:os"),
    import("node:path"),
    import("node:child_process"),
    import("node:util"),
  ]);
  const runFile = promisify(execFile);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "choose-log-"));
  const logFile = path.join(dir, "decisions.jsonl");
  try {
    const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_LOG_PATH: logFile, ...LLM });
    const c = clients.at(-1);
    const toolNames = (await c.listTools()).tools.map((t) => t.name);
    assert.deepEqual(toolNames, ["choose", "choose_feedback"]);

    const d1 = await call(SINGLE);
    assert.ok(d1.decisionId);
    const fb1 = JSON.parse((await c.callTool({ name: "choose_feedback", arguments: { decisionId: d1.decisionId, correct: true } })).content[0].text);
    assert.deepEqual(fb1, { recorded: true, decisionId: d1.decisionId });

    const d2 = await call({ ...SINGLE, context: { task: "write docs" } });
    const fb2 = JSON.parse((await c.callTool({ name: "choose_feedback", arguments: { correct: false, answer: "claude" } })).content[0].text);
    assert.deepEqual(fb2, { recorded: true, decisionId: d2.decisionId });

    const { stdout } = await runFile("node", ["scripts/calibrate.mjs", logFile], {
      env: { ...clean, CHOOSE_LLM_MODEL: "fake", CHOOSE_LLM_BASE_URL: BASE },
      encoding: "utf8",
    });
    assert.match(stdout, /examples: 2/);
    assert.match(stdout, /Suggested: CHOOSE_LLM_TEMPERATURE=/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// LLM backend, auto-detected (no TypeSafe key).
assert.equal((await (await connect({ CHOOSE_LLM_MODEL: "fake", ...LLM })).call(SINGLE)).choice, "codex");

// Disk decision cache: identical calls reuse the cached decision until TTL expires.
{
  const [{ default: os }, { default: path }] = await Promise.all([import("node:os"), import("node:path")]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "choose-cache-"));
  try {
    const start = hits.fake ?? 0;
    const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_CACHE_DIR: dir, CHOOSE_CACHE_TTL_MS: "60000", ...LLM });
    const first = await call({ ...SINGLE, context: { a: 1, b: 2 } });
    assert.equal(hits.fake - start, 1);
    const second = await call({ ...SINGLE, context: { b: 2, a: 1 } });
    assert.equal(hits.fake - start, 1);
    assert.deepEqual(second, first);
    await call({ ...SINGLE, context: { a: 1, b: 3 } });
    assert.equal(hits.fake - start, 2);

    const ttlStart = hits.fake ?? 0;
    const short = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_CACHE_DIR: dir, CHOOSE_CACHE_TTL_MS: "50", ...LLM });
    await short.call({ ...SINGLE, context: { ttl: "test" } });
    assert.equal(hits.fake - ttlStart, 1);
    await new Promise((r) => setTimeout(r, 80));
    await short.call({ ...SINGLE, context: { ttl: "test" } });
    assert.equal(hits.fake - ttlStart, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Opt-in elicitation on uncertain=true across both MCP 2025-11-25 (legacy shim) and 2026-07-28 (input_required).
{
  const [{ default: os }, { default: path }] = await Promise.all([import("node:os"), import("node:path")]);
  {
    const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_ASK_USER: "1", ...LLM });
    const s = await call(SINGLE);
    assert.equal(s.choice, "codex");
    assert.equal(s.uncertain, true);
    assert.equal(s.elicited, undefined);
  }

  async function connectElicit(env, handler, { mode, capabilities = { elicitation: {} } } = {}) {
    const opts = {
      capabilities,
      ...(mode ? { versionNegotiation: { mode } } : {}),
    };
    const c = new Client({ name: "test-elicit", version: "0" }, opts);
    c.setRequestHandler("elicitation/create", handler);
    await c.connect(new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: { ...clean, ...env } }));
    clients.push(c);
    const raw = (a) => c.callTool({ name: "choose", arguments: a });
    return { client: c, raw, call: async (a) => JSON.parse((await raw(a)).content[0].text) };
  }

  // Test accepted + declined on both 2025-11-25 (legacy shim, bare elicitation: {}) and 2026-07-28 (input_required, elicitation: { form: {} }).
  for (const [label, mode, capabilities] of [
    ["2025-11-25", "legacy", { elicitation: {} }],
    ["2026-07-28", { pin: "2026-07-28" }, { elicitation: { form: {} } }],
  ]) {
    let seenEnum = null;
    const beforeHits = hits.fake ?? 0;
    const { raw, call } = await connectElicit(
      { CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_ASK_USER: "1", ...LLM },
      async (req) => {
        seenEnum = req.params.requestedSchema.properties.choice.enum;
        return { action: "accept", content: { choice: "claude" } };
      },
      { mode, capabilities },
    );
    const s = await call(SINGLE);
    assert.deepEqual(seenEnum, ["codex", "claude"]);
    assert.equal(s.choice, "claude");
    assert.equal(s.uncertain, false);
    assert.equal(s.elicited, true);
    assert.equal((hits.fake ?? 0) - beforeHits, 1, `expected single LLM call across input_required rounds on ${label}`);
    assert.deepEqual((await raw(SINGLE)).structuredContent.elicited, true);

    const declined = await connectElicit(
      { CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_ASK_USER: "1", ...LLM },
      async () => ({ action: "decline" }),
      { mode, capabilities },
    );
    const d = await declined.call(SINGLE);
    assert.equal(d.choice, "codex");
    assert.equal(d.uncertain, true);
    assert.equal(d.elicited, undefined);
  }

  // On 2025-11-25, CHOOSE_ASK_USER_TIMEOUT_MS prevents hanging when the client never answers elicitation.
  {
    const { raw } = await connectElicit(
      { CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_ASK_USER: "1", CHOOSE_ASK_USER_TIMEOUT_MS: "100", ...LLM },
      async () => new Promise(() => {}),
      { mode: "legacy", capabilities: { elicitation: {} } },
    );
    const r = await raw(SINGLE);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /timed out|timeout/i);
  }

  // Elicitation + CHOOSE_LOG_PATH logs the final elicited decision once with a decisionId.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "choose-elicit-log-"));
    const logFile = path.join(dir, "decisions.jsonl");
    try {
      const { call } = await connectElicit(
        { CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_ASK_USER: "1", CHOOSE_LOG_PATH: logFile, ...LLM },
        async () => ({ action: "accept", content: { choice: "claude" } }),
        { mode: { pin: "2026-07-28" }, capabilities: { elicitation: { form: {} } } },
      );
      const s = await call(SINGLE);
      assert.equal(s.choice, "claude");
      assert.equal(s.elicited, true);
      assert.ok(s.decisionId);
      const logged = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(logged.length, 1);
      assert.equal(logged[0].id, s.decisionId);
      assert.equal(logged[0].choice, "claude");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

// Failure cases come back as isError.
async function fails(env, args, re) {
  const r = await (await connect(env)).raw(args);
  assert.ok(r.isError, JSON.stringify(env));
  assert.match(r.content[0].text, re);
}
await fails({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "nologprobs", ...LLM }, SINGLE, /logprobs/);
await fails({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "notoplogprobs", ...LLM }, SINGLE, /logprobs/);
await fails({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "chatty", ...LLM }, SINGLE, /outside the allowed labels/);
await fails({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fail", ...LLM }, SINGLE, /401/);
// A timeout that is not a positive whole number is named in the error.
for (const v of ["60s", "0", "3000000000"])
  await fails({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_LLM_TIMEOUT_MS: v, ...LLM }, SINGLE, /CHOOSE_LLM_TIMEOUT_MS/);
await fails({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", ...LLM },
  { ...SINGLE, options: Object.fromEntries(Array.from({ length: 27 }, (_, i) => [`o${i}`, "x"])) }, /up to 26/);
await fails({}, SINGLE, /CHOOSE_LLM_MODEL/);
await fails({ CHOOSE_BACKEND: "foo" }, SINGLE, /CHOOSE_BACKEND/);
await fails({ CHOOSE_LLM_MODEL: "   ", CHOOSE_LLM_BASE_URL: BASE }, SINGLE, /TYPESAFE_API_KEY/);
await fails({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "   ", CHOOSE_LLM_BASE_URL: BASE }, SINGLE, /CHOOSE_LLM_MODEL/);
await fails({ CHOOSE_BACKEND: "typesafe", TYPESAFE_API_KEY: "   ", TYPESAFE_BASE_URL: BASE }, SINGLE, /TYPESAFE_API_KEY/);
assert.equal((await (await connect({ TYPESAFE_API_KEY: "   ", CHOOSE_LLM_MODEL: "fake", ...LLM })).call(SINGLE)).choice, "codex");
for (const v of ["0", "-2", "1.5", "abc", "Infinity"])
  await fails({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", CHOOSE_LLM_CONCURRENCY: v, ...LLM }, SINGLE, /CHOOSE_LLM_CONCURRENCY/);
for (const v of ["-3", "abc", "2.5", "Infinity"])
  await fails({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "nologprobs", CHOOSE_LLM_SAMPLES: v, ...LLM }, SINGLE, /CHOOSE_LLM_SAMPLES/);

// Both backends share the same policy: per-call timeout, and 2 retries on 429/5xx only.
{
  const jev = (model, env = {}) => ({ TYPESAFE_API_KEY: "x", TYPESAFE_BASE_URL: BASE, JEV_MODEL: model, ...env });
  const chat = (model) => ({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: model, ...LLM });
  await Promise.all([
    connect(jev("jev-flaky")).then(async ({ call }) => assert.equal((await call(SINGLE)).choice, "codex")),
    connect(chat("llm-flaky")).then(async ({ call }) => assert.equal((await call(SINGLE)).choice, "codex")),
    fails(jev("jev-busy"), SINGLE, /TypeSafe 429/),
    fails(chat("llm-busy"), SINGLE, /LLM 429/),
    fails(jev("jev-denied"), SINGLE, /TypeSafe 401/),
    fails(jev("jev-slow", { CHOOSE_LLM_TIMEOUT_MS: "200" }), SINGLE, /timeout/i),
    fails(jev("jev-latest", { CHOOSE_LLM_TIMEOUT_MS: "60s" }), SINGLE, /CHOOSE_LLM_TIMEOUT_MS/),
  ]);
  for (const [model, n] of Object.entries({ "jev-flaky": 3, "llm-flaky": 3, "jev-busy": 3, "llm-busy": 3, "jev-denied": 1 }))
    assert.equal(hits[model], n, model);
}

// No logprobs but sampling enabled: 3 samples all answer "B" -> claude.
{
  sampleCalls = 0;
  const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "nologprobs", CHOOSE_LLM_SAMPLES: "3", ...LLM });
  const s = await call(SINGLE);
  assert.equal(s.choice, "claude");
  assert.equal(s.source, "sampling");
  assert.match(s.note, /1\/3/);
  assert.equal(sampleCalls, 3);
  near(s.confidence, 1);
}

// Missing top_logprobs array also falls back to sampling.
{
  const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "notoplogprobs", CHOOSE_LLM_SAMPLES: "3", ...LLM });
  const s = await call(SINGLE);
  assert.equal(s.choice, "claude");
  near(s.confidence, 1);
}

// A fractional sample count would cap confidence below 1, so it is refused.
await fails({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "nologprobs", CHOOSE_LLM_SAMPLES: "2.5", ...LLM }, SINGLE, /CHOOSE_LLM_SAMPLES must be a whole number/);

// Sampling fallback (both single and multi) respects CHOOSE_LLM_CONCURRENCY.
{
  let active = 0, peak = 0;
  const slow = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const body = JSON.parse(b);
      if (body.logprobs) return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: "B" }, logprobs: null }] }));
      active++; peak = Math.max(peak, active);
      setTimeout(() => {
        active--;
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: body.messages.at(-1).content.includes("Options:") ? "B" : "Yes" } }] }));
      }, 40);
    });
  }).listen(0);
  await new Promise((r) => slow.once("listening", r));
  const slowBase = `http://127.0.0.1:${slow.address().port}`;
  const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "nologprobs", CHOOSE_LLM_SAMPLES: "4", CHOOSE_LLM_CONCURRENCY: "1", CHOOSE_LLM_BASE_URL: slowBase });
  assert.equal((await call(SINGLE)).choice, "claude");
  assert.equal(peak, 1);
  peak = 0;
  const c2 = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "nologprobs", CHOOSE_LLM_SAMPLES: "4", CHOOSE_LLM_CONCURRENCY: "2", CHOOSE_LLM_BASE_URL: slowBase });
  assert.deepEqual((await c2.call(MULTI)).approved, ["a", "b", "c"]);
  assert.ok(peak <= 2, `expected peak <= 2, got ${peak}`);
  slow.close();
}

// Early stop enabled: unanimous model stops after 2 samples instead of 7; split model runs all 7.
{
  sampleCalls = 0;
  const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "nologprobs", CHOOSE_LLM_SAMPLES: "7", CHOOSE_LLM_EARLY_STOP: "1", ...LLM });
  const s = await call(SINGLE);
  assert.equal(s.choice, "claude");
  assert.equal(sampleCalls, 2);
  near(s.confidence, 1);
}
{
  sampleCalls = 0;
  const { call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "split-samples", CHOOSE_LLM_SAMPLES: "7", CHOOSE_LLM_EARLY_STOP: "1", ...LLM });
  const s = await call(SINGLE);
  assert.equal(s.choice, "codex");
  assert.equal(sampleCalls, 7);
  near(s.confidence, 4 / 7);
}

// HTTP 400 rejecting logprobs triggers automatic sampling fallback and caches the model in memory.
{
  let logprobRejectProbes = 0;
  let logprobRejectSamples = 0;
  const rejectServer = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const body = JSON.parse(b);
      if (body.logprobs) {
        logprobRejectProbes++;
        res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "Parameter 'logprobs' is not supported for this model." } }));
        return;
      }
      logprobRejectSamples++;
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "B" } }] }));
    });
  }).listen(0);
  await new Promise((r) => rejectServer.once("listening", r));
  const rejectBase = `http://127.0.0.1:${rejectServer.address().port}`;
  try {
    const { raw, call } = await connect({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "rejects-logprobs", CHOOSE_LLM_BASE_URL: rejectBase });
    const first = await call(SINGLE);
    assert.equal(first.choice, "claude");
    assert.equal(first.source, "sampling");
    assert.match(first.note, /1\/5/);
    near(first.confidence, 1);
    assert.equal(logprobRejectProbes, 1);
    assert.equal(logprobRejectSamples, 5);
    assert.deepEqual((await raw(SINGLE)).structuredContent.source, "sampling");
    // Second call on the same process must skip the failing logprobs probe.
    assert.equal(logprobRejectProbes, 1);
    assert.equal(logprobRejectSamples, 10);
    await fails({ CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "rejects-logprobs", CHOOSE_LLM_AUTO_SAMPLES: "0", CHOOSE_LLM_BASE_URL: rejectBase }, SINGLE, /400/);
  } finally {
    rejectServer.close();
  }
}

// MCP 2026-07-28 client: server/discover, fixed tools/list order with cacheHints and outputSchema.
{
  const modern = new Client({ name: "test-2026", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await modern.connect(new StdioClientTransport({
    command: "node",
    args: ["dist/index.js"],
    env: { ...clean, CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", ...LLM },
  }));
  clients.push(modern);

  const disc = modern.getDiscoverResult();
  assert.ok(disc?.supportedVersions.includes("2026-07-28"));
  assert.equal(disc.resultType, "complete");
  assert.equal(modern.getServerVersion()?.name, "choose");
  assert.equal(modern.getServerVersion()?.version, JSON.parse(fs.readFileSync("package.json")).version);
  assert.match(disc.instructions ?? "", /without the user asking/);
  assert.equal(disc.ttlMs, 300_000);
  assert.equal(disc.cacheScope, "public");

  const list1 = await modern.listTools();
  const list2 = await modern.listTools();
  assert.deepEqual(list1.tools.map((t) => t.name), ["choose"]);
  assert.deepEqual(list2.tools.map((t) => t.name), list1.tools.map((t) => t.name));
  assert.equal(list1.ttlMs, 300_000);
  assert.equal(list1.cacheScope, "public");
  assert.ok(list1.tools[0].outputSchema);

  const res = await modern.callTool({ name: "choose", arguments: SINGLE });
  assert.equal(res.isError, undefined);
  assert.equal(res.structuredContent?.choice, "codex");

  // Auto negotiation also selects 2026-07-28.
  const autoClient = new Client({ name: "test-auto", version: "0" }, { versionNegotiation: { mode: "auto" } });
  await autoClient.connect(new StdioClientTransport({
    command: "node",
    args: ["dist/index.js"],
    env: { ...clean, CHOOSE_BACKEND: "llm", CHOOSE_LLM_MODEL: "fake", ...LLM },
  }));
  clients.push(autoClient);
  assert.ok(autoClient.getDiscoverResult()?.supportedVersions.includes("2026-07-28"));
}

// CLI `doctor` command: backend detection, live sample, failure explanations, auto-sampling notice, and secret redaction.
{
  const [
    { default: os },
    { default: path },
    { execFile },
    { inspectConfig, redactSecrets, sanitizeUrl },
  ] = await Promise.all([
    import("node:os"),
    import("node:path"),
    import("node:child_process"),
    import("../dist/doctor.js"),
  ]);

  assert.equal(sanitizeUrl("https://user:topsecret@example.com/v1/"), "https://example.com/v1");
  assert.equal(redactSecrets("Bearer abc123 and api_key=my-secret-val", ["my-secret-val"]), "Bearer [REDACTED] and api_key=[REDACTED]");
  assert.equal(redactSecrets("Invalid api_key provided", []), "Invalid api_key provided");
  assert.equal(inspectConfig({ CHOOSE_BACKEND: "nope" }).ok, false);
  assert.equal(inspectConfig({ CHOOSE_LLM_MODEL: "fake", CHOOSE_LLM_BASE_URL: "localhost:11434/v1" }).ok, false);

  function runDoctorCli(env) {
    return new Promise((resolve) => {
      execFile("node", ["dist/index.js", "doctor"], { env: { ...clean, ...env }, encoding: "utf8" }, (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr });
      });
    });
  }

  // 1. No backend configured: fails cleanly with next steps and no MCP stdio stderr noise.
  {
    const r = await runDoctorCli({});
    assert.equal(r.code, 1);
    assert.match(r.stdout, /Backend:\s+none \(not configured\)/);
    assert.match(r.stdout, /Status:\s+FAIL/);
    assert.match(r.stdout, /CHOOSE_LLM_MODEL/);
    assert.match(r.stdout, /TYPESAFE_API_KEY/);
    assert.equal(r.stderr.trim(), "");
  }

  // 2. Invalid config (CHOOSE_THRESHOLD) fails cleanly without uncaught stack trace.
  {
    const r = await runDoctorCli({ CHOOSE_LLM_MODEL: "fake", CHOOSE_THRESHOLD: "2", ...LLM });
    assert.equal(r.code, 1);
    assert.match(r.stdout, /Status:\s+FAIL.*CHOOSE_THRESHOLD/);
    assert.equal(r.stderr.trim(), "");
  }

  // 3. LLM backend healthy with native logprobs; API key is never printed; bypasses disk log.
  {
    const secret = "sk-live-secret-llm-987654321";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "choose-doctor-"));
    const logFile = path.join(dir, "decisions.jsonl");
    try {
      const r = await runDoctorCli({
        CHOOSE_LLM_MODEL: "fake",
        CHOOSE_LLM_API_KEY: secret,
        CHOOSE_LOG_PATH: logFile,
        ...LLM,
      });
      assert.equal(r.code, 0);
      assert.match(r.stdout, /Backend:\s+llm \(OpenAI-compatible, auto-detected via CHOOSE_LLM_MODEL\)/);
      assert.match(r.stdout, /API key:\s+set \(hidden\)/);
      assert.match(r.stdout, /Probs:\s+logprobs/);
      assert.match(r.stdout, /Status:\s+OK — ready to use\./);
      assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret));
      assert.equal(fs.existsSync(logFile), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4. TypeSafe (Jev) backend healthy; API key is never printed.
  {
    const secret = "ts_live_secret_jev_123456789";
    const r = await runDoctorCli({ TYPESAFE_API_KEY: secret, TYPESAFE_BASE_URL: BASE });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Backend:\s+typesafe \(Jev, auto-detected via TYPESAFE_API_KEY\)/);
    assert.match(r.stdout, /API key:\s+set \(hidden\)/);
    assert.match(r.stdout, /Probs:\s+native \(Jev\)/);
    assert.match(r.stdout, /Status:\s+OK — ready to use\./);
    assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret));
  }

  // 5. Server unreachable (closed local port).
  {
    const closed = http.createServer();
    await new Promise((ok) => closed.listen(0, "127.0.0.1", ok));
    const deadPort = closed.address().port;
    await new Promise((ok) => closed.close(ok));
    const r = await runDoctorCli({ CHOOSE_LLM_MODEL: "fake", CHOOSE_LLM_BASE_URL: `http://127.0.0.1:${deadPort}/v1` });
    assert.equal(r.code, 1);
    assert.match(r.stdout, /Status:\s+FAIL — Could not reach the server/);
    assert.match(r.stdout, /Next:.*CHOOSE_LLM_BASE_URL/);
  }

  // 6. Timeout.
  {
    const r = await runDoctorCli({ CHOOSE_LLM_MODEL: "llm-slow", CHOOSE_LLM_TIMEOUT_MS: "150", ...LLM });
    assert.equal(r.code, 1);
    assert.match(r.stdout, /Status:\s+FAIL — Server timed out/);
    assert.match(r.stdout, /CHOOSE_LLM_TIMEOUT_MS/);
  }

  // 7. Rejected API key (401) for both LLM (even if server echoes key) and TypeSafe.
  {
    const secret = "my-ultra-secret-bearer-token-999";
    const echo401 = http.createServer((req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({
        error: { message: `Invalid Authorization header: ${req.headers.authorization}` },
      }));
    }).listen(0);
    await new Promise((ok) => echo401.once("listening", ok));
    const echoBase = `http://127.0.0.1:${echo401.address().port}`;
    try {
      const r = await runDoctorCli({ CHOOSE_LLM_MODEL: "any", CHOOSE_LLM_API_KEY: secret, CHOOSE_LLM_BASE_URL: echoBase });
      assert.equal(r.code, 1);
      assert.match(r.stdout, /Status:\s+FAIL — API key rejected \(HTTP 401\)/);
      assert.match(r.stdout, /CHOOSE_LLM_API_KEY/);
      assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret), "secret leaked in 401 doctor output");
    } finally {
      echo401.close();
    }

    const tsSecret = "ts-denied-secret-777";
    const tsDenied = await runDoctorCli({ TYPESAFE_API_KEY: tsSecret, TYPESAFE_BASE_URL: BASE, JEV_MODEL: "jev-denied" });
    assert.equal(tsDenied.code, 1);
    assert.match(tsDenied.stdout, /Status:\s+FAIL — API key rejected \(HTTP 401\)/);
    assert.match(tsDenied.stdout, /TYPESAFE_API_KEY/);
    assert.ok(!tsDenied.stdout.includes(tsSecret) && !tsDenied.stderr.includes(tsSecret));
  }

  // 8. Model without logprobs (HTTP 200 logprobs: null) fails cleanly; succeeds with explicit CHOOSE_LLM_SAMPLES.
  {
    const noLp = await runDoctorCli({ CHOOSE_LLM_MODEL: "nologprobs", ...LLM });
    assert.equal(noLp.code, 1);
    assert.match(noLp.stdout, /did not return token probabilities \(logprobs\)/);
    assert.match(noLp.stdout, /CHOOSE_LLM_SAMPLES=5/);

    const explicitSample = await runDoctorCli({ CHOOSE_LLM_MODEL: "nologprobs", CHOOSE_LLM_SAMPLES: "3", ...LLM });
    assert.equal(explicitSample.code, 0);
    assert.match(explicitSample.stdout, /Probs:\s+sampling \(CHOOSE_LLM_SAMPLES=3, N=3; steps of 1\/3\)/);
    assert.match(explicitSample.stdout, /Status:\s+OK \(using sampling\)/);
  }

  // 9. Model rejecting logprobs (HTTP 400): reports automatic sampling fallback (PR #19), or fails when CHOOSE_LLM_AUTO_SAMPLES=0.
  {
    const reject400 = http.createServer((req, res) => {
      let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
        const body = JSON.parse(b);
        if (body.logprobs) {
          res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "Parameter 'logprobs' is not supported for this model." } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "A" } }] }));
      });
    }).listen(0);
    await new Promise((ok) => reject400.once("listening", ok));
    const rejectBase = `http://127.0.0.1:${reject400.address().port}`;
    try {
      const auto = await runDoctorCli({ CHOOSE_LLM_MODEL: "o3-fake", CHOOSE_LLM_BASE_URL: rejectBase });
      assert.equal(auto.code, 0);
      assert.match(auto.stdout, /Probs:\s+sampling \(automatic fallback, N=5; steps of 1\/5\)/);
      assert.match(auto.stdout, /Status:\s+OK \(with automatic sampling fallback\)/);
      assert.match(auto.stdout, /automatically fell back to sampling \(N=5\)/);

      const disabled = await runDoctorCli({ CHOOSE_LLM_MODEL: "o3-fake", CHOOSE_LLM_AUTO_SAMPLES: "0", CHOOSE_LLM_BASE_URL: rejectBase });
      assert.equal(disabled.code, 1);
      assert.match(disabled.stdout, /rejected logprobs \(HTTP 400\) and automatic sampling fallback is disabled/);
      assert.match(disabled.stdout, /CHOOSE_LLM_AUTO_SAMPLES/);
    } finally {
      reject400.close();
    }
  }

  // 10. Chatty model answering outside allowed labels.
  {
    const chatty = await runDoctorCli({ CHOOSE_LLM_MODEL: "chatty", ...LLM });
    assert.equal(chatty.code, 1);
    assert.match(chatty.stdout, /answered outside the allowed option labels/);
  }
}

console.log("ok");
for (const c of clients) await c.close();
api.close();
