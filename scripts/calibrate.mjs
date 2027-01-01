// Calibrates CHOOSE_LLM_TEMPERATURE for the "llm" backend (single mode).
// Usage: CHOOSE_LLM_MODEL=... [CHOOSE_LLM_BASE_URL=...] node scripts/calibrate.mjs calib.jsonl [--baseline file.json] [--report out.md]
// Each line: {"context": ..., "question": "...", "options": {"name": "description"}, "answer": "name"}
import fs from "node:fs";
import assert from "node:assert";
import { massFor, scale } from "../dist/llm.js";
import { evaluateConformal, evaluateIsotonicCV } from "./calib-methods.mjs";

const argv = process.argv.slice(2);
const flag = (name) => {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : undefined;
};
const baselinePath = flag("--baseline");
const reportPath = flag("--report");
const skipIdx = new Set();
for (const name of ["--baseline", "--report"]) {
  const idx = argv.indexOf(name);
  if (idx >= 0) { skipIdx.add(idx); skipIdx.add(idx + 1); }
}
const file = argv.find((a, i) => !skipIdx.has(i) && !a.startsWith("--"));
if (!file) { console.error("Usage: node scripts/calibrate.mjs calib.jsonl [--baseline file.json] [--report out.md]"); process.exit(1); }
if (!process.env.CHOOSE_LLM_MODEL?.trim()) { console.error("CHOOSE_LLM_MODEL is not set"); process.exit(1); }

const rows = fs.readFileSync(file, "utf8").split("\n").map((l, i) => [l, i + 1]).filter(([l]) => l.trim()).map(([l, line]) => {
  const r = JSON.parse(l);
  assert.ok(r && typeof r === "object" && !Array.isArray(r), `line ${line}: example must be a JSON object`);
  assert.ok(r.context !== undefined && r.context !== null, `line ${line}: "context" is required`);
  assert.ok(typeof r.question === "string" && r.question.trim().length > 0, `line ${line}: "question" must be a non-empty string`);
  assert.ok(r.options && typeof r.options === "object" && !Array.isArray(r.options) && typeof r.answer === "string" && Object.hasOwn(r.options, r.answer), `line ${line}: "answer" must be one of the options`);
  const count = Object.keys(r.options).length;
  assert.ok(count >= 2 && count <= 26, `line ${line}: expected 2 to 26 options (got ${count})`);
  return r;
});
assert.ok(rows.length >= 2, "need at least 2 examples (50-200 recommended)");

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

const accuracy = data.filter((d) => top(scale(d.mass, 1)) === d.answer).length / data.length;
const eceRaw = ece(1);
const eceBest = ece(best);

console.log(`examples: ${data.length}`);
console.log(`accuracy: ${(100 * accuracy).toFixed(0)}% (argmax does not depend on T)`);
console.log(`ECE at T=1: ${eceRaw.toFixed(3)}  ->  at T=${best}: ${eceBest.toFixed(3)}`);
console.log(`\nSuggested: CHOOSE_LLM_TEMPERATURE=${best}`);
if (best <= 0.25 || best >= 4.95) console.log("Warning: T hit the edge of the search range (0.25-5). Too few examples, or the model is a poor fit for this task.");
console.log();
console.log("CHOOSE_THRESHOLD  automatic  accuracy among automatic");
const thresholdRows = [];
for (const thr of [0.5, 0.6, 0.7, 0.8, 0.9]) {
  const kept = data.filter((d) => { const p = scale(d.mass, best); return d.c * p[top(p)] >= thr; });
  const acc = kept.filter((d) => top(scale(d.mass, best)) === d.answer).length / (kept.length || 1);
  const autoPct = `${(100 * kept.length / data.length).toFixed(0)}%`;
  const accPct = kept.length ? `${(100 * acc).toFixed(0)}%` : "-";
  thresholdRows.push({ thr, autoPct, accPct });
  console.log(`${String(thr).padEnd(18)} ${autoPct.padStart(8)}  ${accPct}`);
}

// Compare raw (T=1), temperature scaling (T=best) and isotonic calibration (PAVA).
const rawPoints = data.map((d) => {
  const p = scale(d.mass, 1), t = top(p);
  return { score: d.c * p[t], correct: t === d.answer };
});
const iso = evaluateIsotonicCV(rawPoints);
const methods = [
  { name: "raw (T=1)", ece: eceRaw },
  { name: `temperature (T=${best})`, ece: eceBest },
  { name: `isotonic (PAVA${iso.crossValidated ? ", 5-fold CV" : ", in-sample"})`, ece: iso.ece },
];
const winner = methods.reduce((a, b) => (b.ece < a.ece ? b : a));
console.log("\nCalibration comparison (ECE, lower is better):");
for (const m of methods) console.log(`  ${m.name.padEnd(32)} ECE=${m.ece.toFixed(3)}`);
console.log(`Winner on ECE: ${winner.name}`);

// Conformal prediction sets: mark uncertain whenever the plausible set size != 1.
const conformalExamples = data.map((d) => ({ probs: scale(d.mass, best), c: d.c, answer: d.answer }));
console.log("\nConformal prediction sets (uncertain when |set| != 1):");
console.log("alpha  cutoff(1-q)  coverage  automatic  accuracy among automatic");
for (const alpha of [0.05, 0.1, 0.2]) {
  const r = evaluateConformal(conformalExamples, alpha);
  const accStr = r.automaticAccuracy === null ? "-" : `${(100 * r.automaticAccuracy).toFixed(0)}%`;
  console.log(
    `${alpha.toFixed(2).padEnd(7)}${r.cutoff.toFixed(3).padEnd(13)}${(100 * r.coverage).toFixed(0).padStart(7)}%  ${(100 * r.automaticRate).toFixed(0).padStart(8)}%  ${accStr}`,
  );
}
console.log("\nThis T is valid for this model + prompt. Recalibrate if either changes.");

if (reportPath) {
  const lines = [
    "# Calibration report",
    "",
    `- Model: \`${process.env.CHOOSE_LLM_MODEL}\``,
    `- Dataset: \`${file}\` (${data.length} examples)`,
    `- Accuracy: ${(100 * accuracy).toFixed(1)}%`,
    `- ECE (T=1 -> T=${best}): ${eceRaw.toFixed(3)} -> ${eceBest.toFixed(3)}`,
    `- Suggested: \`CHOOSE_LLM_TEMPERATURE=${best}\``,
    "",
    "| CHOOSE_THRESHOLD | automatic | accuracy among automatic |",
    "| --- | ---: | ---: |",
    ...thresholdRows.map((r) => `| ${r.thr} | ${r.autoPct} | ${r.accPct} |`),
    "",
  ];
  fs.writeFileSync(reportPath, lines.join("\n"), "utf8");
}

if (baselinePath) {
  const base = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  const minAcc = Number(base.minAccuracy ?? 0);
  const maxEce = Number(base.maxEce ?? 1);
  const accTol = Number(base.accuracyTolerance ?? 0);
  const eceTol = Number(base.eceTolerance ?? 0);
  const failures = [];
  if (accuracy + accTol < minAcc) {
    failures.push(`accuracy ${(100 * accuracy).toFixed(1)}% < min ${(100 * minAcc).toFixed(1)}% (tol ${(100 * accTol).toFixed(1)}%)`);
  }
  if (eceBest - eceTol > maxEce) {
    failures.push(`ECE ${eceBest.toFixed(3)} > max ${maxEce.toFixed(3)} (tol ${eceTol.toFixed(3)})`);
  }
  if (failures.length) {
    console.error(`\nBASELINE FAIL: ${failures.join("; ")}`);
    process.exit(1);
  }
  console.log(`\nBASELINE PASS (accuracy=${(100 * accuracy).toFixed(1)}% >= ${(100 * (minAcc - accTol)).toFixed(1)}%, ECE=${eceBest.toFixed(3)} <= ${(maxEce + eceTol).toFixed(3)})`);
}
