// Calibrates CHOOSE_LLM_TEMPERATURE ("single" mode) or CHOOSE_THRESHOLD ("multi" mode) for the "llm" backend.
// Usage: CHOOSE_LLM_MODEL=... [CHOOSE_LLM_BASE_URL=...] node scripts/calibrate.mjs calib.jsonl [--mode single|multi]
// Single line: {"context": ..., "question": "...", "options": {"name": "description"}, "answer": "name"}
// Multi line:  {"context": ..., "question": "...", "options": {"name": "description"}, "approved": ["name"]}
import fs from "node:fs";
import assert from "node:assert";
import { massFor, scale } from "../dist/llm.js";

const argv = process.argv.slice(2);
const modeIdx = argv.indexOf("--mode");
const explicitMode = modeIdx >= 0 ? argv[modeIdx + 1] : undefined;
const file = argv.find((a, i) => !a.startsWith("--") && (modeIdx < 0 || i !== modeIdx + 1));
if (!file) { console.error("Usage: node scripts/calibrate.mjs calib.jsonl [--mode single|multi]"); process.exit(1); }
if (!process.env.CHOOSE_LLM_MODEL) { console.error("CHOOSE_LLM_MODEL is not set"); process.exit(1); }

const rawRows = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
assert.ok(rawRows.length >= 2, "need at least 2 examples (50-200 recommended)");

const mode = explicitMode ?? (rawRows.every((r) => Array.isArray(r.approved)) ? "multi" : "single");
assert.ok(mode === "single" || mode === "multi", `--mode must be "single" or "multi", got "${mode}"`);

if (mode === "multi") {
  const rows = rawRows.map((r, i) => {
    assert.ok(r.options && Array.isArray(r.approved), `line ${i + 1}: "options" and array "approved" are required in multi mode`);
    for (const a of r.approved) assert.ok(a in r.options, `line ${i + 1}: approved item "${a}" must be one of the options`);
    return r;
  });
  const items = [];
  const perExample = [];
  for (const [i, r] of rows.entries()) {
    const ctx = typeof r.context === "string" ? r.context : JSON.stringify(r.context, null, 2);
    const approvedSet = new Set(r.approved);
    const exItems = [];
    for (const [name, desc] of Object.entries(r.options)) {
      const mass = await massFor(ctx, {
        type: "noul",
        instructions: `${r.question}\nOption under review: "${name}": ${desc}. Does this option fit?`,
      });
      const c = Math.min(1, Object.values(mass).reduce((s, v) => s + v, 0));
      if (c < 1e-6) throw new Error(`example ${i + 1} (${name}): the LLM answered outside the allowed labels. Use an instruct model or disable thinking.`);
      const prob = c * scale(mass, 1).Yes + (1 - c) * 0.5;
      const expected = approvedSet.has(name);
      const pred = prob >= 0.5;
      const conf = Math.max(prob, 1 - prob);
      const item = { prob, expected, pred, conf, correct: pred === expected };
      items.push(item);
      exItems.push(item);
    }
    perExample.push(exItems);
  }
  const tp = items.filter((x) => x.pred && x.expected).length;
  const fp = items.filter((x) => x.pred && !x.expected).length;
  const fn = items.filter((x) => !x.pred && x.expected).length;
  const precision = tp / (tp + fp || 1);
  const recall = tp / (tp + fn || 1);
  const f1 = (2 * precision * recall) / (precision + recall || 1);
  const acc = items.filter((x) => x.correct).length / items.length;
  const B = 5;
  const bins = Array.from({ length: B }, () => ({ conf: 0, acc: 0 }));
  for (const x of items) {
    const b = bins[Math.min(B - 1, Math.floor(x.conf * B))];
    b.conf += x.conf; b.acc += x.correct ? 1 : 0;
  }
  const ece = bins.reduce((s, b) => s + Math.abs(b.acc - b.conf), 0) / items.length;

  console.log(`mode: multi`);
  console.log(`examples: ${rows.length} (${items.length} option decisions)`);
  console.log(`accuracy: ${(100 * acc).toFixed(0)}%  precision=${(100 * precision).toFixed(0)}%  recall=${(100 * recall).toFixed(0)}%  F1=${(100 * f1).toFixed(0)}%`);
  console.log(`ECE (Yes/No): ${ece.toFixed(3)}`);
  console.log();
  console.log("CHOOSE_THRESHOLD  auto items  accuracy among auto  certain examples");
  for (const thr of [0.5, 0.6, 0.7, 0.8, 0.9]) {
    const isDoubtful = (x) => x.prob > 1 - thr && x.prob < thr;
    const kept = items.filter((x) => !isDoubtful(x));
    const keptAcc = kept.filter((x) => x.correct).length / (kept.length || 1);
    const certainEx = perExample.filter((ex) => ex.every((x) => !isDoubtful(x))).length;
    console.log(
      `${String(thr).padEnd(18)}${(100 * kept.length / items.length).toFixed(0).padStart(9)}%  ${(kept.length ? (100 * keptAcc).toFixed(0) + "%" : "-").padStart(19)}  ${(100 * certainEx / perExample.length).toFixed(0).padStart(15)}%`,
    );
  }
  console.log("\nPick the lowest CHOOSE_THRESHOLD that gives the accuracy you need for mode \"multi\".");
  process.exit(0);
}

const rows = rawRows.map((r, i) => {
  assert.ok(r.options && r.answer in r.options, `line ${i + 1}: "answer" must be one of the options`);
  return r;
});

// One model call per example. Everything after this is arithmetic on the raw mass.
const data = [];
for (const [i, r] of rows.entries()) {
  const ctx = typeof r.context === "string" ? r.context : JSON.stringify(r.context, null, 2);
  const mass = await massFor(ctx, { type: "choice", instructions: r.question, criteria: r.options });
  const c = Math.min(1, Object.values(mass).reduce((s, v) => s + v, 0)); // coverage, same as the tool
  if (c < 1e-6) throw new Error(`example ${i + 1}: the LLM answered outside the allowed labels. Use an instruct model or disable thinking.`);
  data.push({ mass, answer: r.answer, c });
}

const top = (p) => Object.keys(p).reduce((a, b) => (p[b] > p[a] ? b : a));
const nll = (T) => -data.reduce((s, d) => s + Math.log(Math.max(1e-12, scale(d.mass, T)[d.answer])), 0) / data.length;
// 5 bins: with ~100 examples, 10 bins is mostly noise.
const ece = (T, B = 5) => {
  const bins = Array.from({ length: B }, () => ({ conf: 0, acc: 0 }));
  for (const d of data) {
    const p = scale(d.mass, T), t = top(p), conf = d.c * p[t];
    const b = bins[Math.min(B - 1, Math.floor(conf * B))];
    b.conf += conf; b.acc += t === d.answer ? 1 : 0;
  }
  return bins.reduce((s, b) => s + Math.abs(b.acc - b.conf), 0) / data.length;
};

let best = 1;
for (let T = 0.25; T <= 5; T += 0.05) if (nll(T) < nll(best)) best = T;
best = Math.round(best * 100) / 100;

console.log(`examples: ${data.length}`);
console.log(`accuracy: ${(100 * data.filter((d) => top(scale(d.mass, 1)) === d.answer).length / data.length).toFixed(0)}% (argmax does not depend on T)`);
console.log(`ECE at T=1: ${ece(1).toFixed(3)}  ->  at T=${best}: ${ece(best).toFixed(3)}`);
console.log(`\nSuggested: CHOOSE_LLM_TEMPERATURE=${best}`);
if (best <= 0.25 || best >= 4.95) console.log("Warning: T hit the edge of the search range (0.25-5). Too few examples, or the model is a poor fit for this task.");
console.log();
console.log("CHOOSE_THRESHOLD  automatic  accuracy among automatic");
for (const thr of [0.5, 0.6, 0.7, 0.8, 0.9]) {
  const kept = data.filter((d) => { const p = scale(d.mass, best); return d.c * p[top(p)] >= thr; });
  const acc = kept.filter((d) => top(scale(d.mass, best)) === d.answer).length / (kept.length || 1);
  console.log(`${String(thr).padEnd(18)} ${(100 * kept.length / data.length).toFixed(0).padStart(7)}%  ${kept.length ? (100 * acc).toFixed(0) + "%" : "-"}`);
}
console.log("\nThis T is valid for this model + prompt. Recalibrate if either changes.");
