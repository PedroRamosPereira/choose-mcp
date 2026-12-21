import fs from "node:fs";
import path from "node:path";

export type DecisionRecord = {
  type: "decision";
  id: string;
  timestamp: string;
  mode: "single" | "multi";
  context: unknown;
  question: string;
  options: Record<string, string>;
  choice?: string;
  confidence?: number;
  approved?: string[];
  doubtful?: string[];
  probabilities: Record<string, number>;
  uncertain: boolean;
};

export type FeedbackRecord = {
  type: "feedback";
  id: string;
  timestamp: string;
  correct: boolean;
  answer?: string;
  note?: string;
};

const MAX_CONTEXT_CHARS = 8000;

function summarizeContext(context: unknown): unknown {
  if (typeof context === "string" && context.length > MAX_CONTEXT_CHARS) {
    return `${context.slice(0, MAX_CONTEXT_CHARS)}...`;
  }
  const s = JSON.stringify(context);
  if (s.length > MAX_CONTEXT_CHARS) return `${s.slice(0, MAX_CONTEXT_CHARS)}...`;
  return context;
}

function appendJsonl(filePath: string, obj: object): void {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(obj)}\n`, "utf8");
}

export function recordDecision(filePath: string, rec: Omit<DecisionRecord, "type" | "timestamp">): void {
  appendJsonl(filePath, {
    type: "decision",
    ...rec,
    context: summarizeContext(rec.context),
    timestamp: new Date().toISOString(),
  });
}

export function recordFeedback(filePath: string, rec: Omit<FeedbackRecord, "type" | "timestamp">): void {
  appendJsonl(filePath, {
    type: "feedback",
    ...rec,
    timestamp: new Date().toISOString(),
  });
}

export function findLastDecisionId(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const lines = fs.readFileSync(filePath, "utf8").split("\n").filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const r = JSON.parse(lines[i]);
      if (r?.type === "decision" && typeof r.id === "string") return r.id;
    } catch {}
  }
  return undefined;
}
