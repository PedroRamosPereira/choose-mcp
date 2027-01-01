// Calibration helpers for scripts/calibrate.mjs: ECE, isotonic regression (PAVA) and conformal prediction sets.

export function eceFromPairs(pairs, binsCount = 5) {
  const bins = Array.from({ length: binsCount }, () => ({ conf: 0, acc: 0 }));
  for (const { conf, correct } of pairs) {
    const clamped = Math.max(0, Math.min(1, conf));
    const idx = Math.min(binsCount - 1, Math.floor(clamped * binsCount));
    bins[idx].conf += clamped;
    bins[idx].acc += correct ? 1 : 0;
  }
  return bins.reduce((s, b) => s + Math.abs(b.acc - b.conf), 0) / (pairs.length || 1);
}

// Pool Adjacent Violators Algorithm (non-decreasing isotonic regression on [score -> probability]).
export function fitIsotonic(points) {
  const sorted = [...points].sort((a, b) => a.score - b.score);
  const blocks = [];
  for (const pt of sorted) {
    blocks.push({ sum: pt.correct ? 1 : 0, count: 1, minScore: pt.score, maxScore: pt.score });
    while (blocks.length >= 2) {
      const a = blocks[blocks.length - 2];
      const b = blocks[blocks.length - 1];
      if (a.sum / a.count > b.sum / b.count) {
        a.sum += b.sum;
        a.count += b.count;
        a.maxScore = b.maxScore;
        blocks.pop();
      } else {
        break;
      }
    }
  }
  return blocks.map((b) => ({ minScore: b.minScore, maxScore: b.maxScore, value: b.sum / b.count }));
}

export function predictIsotonic(blocks, score) {
  if (!blocks.length) return score;
  if (score <= blocks[0].maxScore) return blocks[0].value;
  for (let i = 1; i < blocks.length; i++) {
    if (score <= blocks[i].maxScore) return blocks[i].value;
  }
  return blocks[blocks.length - 1].value;
}

// Out-of-fold isotonic calibration so ECE reflects generalization rather than in-sample overfitting.
export function evaluateIsotonicCV(points, folds = 5) {
  if (points.length < 4) {
    const model = fitIsotonic(points);
    const calibrated = points.map((p) => ({ conf: predictIsotonic(model, p.score), correct: p.correct }));
    return { ece: eceFromPairs(calibrated), model, crossValidated: false };
  }
  const k = Math.min(folds, points.length);
  const calibrated = [];
  for (let f = 0; f < k; f++) {
    const train = points.filter((_, i) => i % k !== f);
    const test = points.filter((_, i) => i % k === f);
    const model = fitIsotonic(train);
    for (const p of test) calibrated.push({ conf: predictIsotonic(model, p.score), correct: p.correct });
  }
  return { ece: eceFromPairs(calibrated), model: fitIsotonic(points), crossValidated: true };
}

// Finite-sample conformal quantile of non-conformity scores s_i = 1 - score(true label).
export function conformalQuantile(scores, alpha) {
  const sorted = [...scores].sort((a, b) => a - b);
  const n = sorted.length;
  const rank = Math.min(n, Math.max(1, Math.ceil((n + 1) * (1 - alpha))));
  return sorted[rank - 1];
}

// Evaluate prediction sets C(x) = { o : 1 - c*p(o) <= qhat }.
// Decision is automatic (certain) iff |C(x)| === 1; otherwise uncertain.
export function evaluateConformal(examples, alpha) {
  const n = examples.length;
  const scoreOf = (ex, opt) => ex.c * (ex.probs[opt] ?? 0);
  const allScores = examples.map((ex) => 1 - scoreOf(ex, ex.answer));
  const fullQhat = conformalQuantile(allScores, alpha);
  let covered = 0;
  let autoCount = 0;
  let autoCorrect = 0;
  for (let i = 0; i < n; i++) {
    const ex = examples[i];
    const qhat = n >= 4
      ? conformalQuantile(allScores.filter((_, j) => j !== i), alpha)
      : fullQhat;
    const predSet = Object.keys(ex.probs).filter((o) => 1 - scoreOf(ex, o) <= qhat + 1e-12);
    if (predSet.includes(ex.answer)) covered++;
    if (predSet.length === 1) {
      autoCount++;
      if (predSet[0] === ex.answer) autoCorrect++;
    }
  }
  return {
    alpha,
    qhat: fullQhat,
    cutoff: Math.max(0, 1 - fullQhat),
    coverage: covered / (n || 1),
    automaticRate: autoCount / (n || 1),
    automaticAccuracy: autoCount ? autoCorrect / autoCount : null,
  };
}
