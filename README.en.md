<div align="center">

<img src="docs/assets/hero.svg" alt="choose-mcp: structured decisions for AI agents" width="100%">

<br><br>

[![npm](https://img.shields.io/npm/v/choose-mcp?style=flat-square&labelColor=0b0d0e&color=23282d)](https://www.npmjs.com/package/choose-mcp)
[![Node](https://img.shields.io/badge/node-%3E%3D22-23282d?style=flat-square&labelColor=0b0d0e)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-23282d?style=flat-square&labelColor=0b0d0e)](tsconfig.json)
[![MCP](https://img.shields.io/badge/MCP-stdio-23282d?style=flat-square&labelColor=0b0d0e)](https://modelcontextprotocol.io)
[![License](https://img.shields.io/badge/license-ISC-23282d?style=flat-square&labelColor=0b0d0e)](LICENSE)

[Português (BR)](README.md) · English

</div>

`choose-mcp` is an [MCP](https://modelcontextprotocol.io) server that exposes one tool, `choose`. Your agent sends a context, a question, and a map of named options; the server returns the selected option, a probability for each option, and an `uncertain` flag when confidence falls below a threshold.

Two interchangeable backends produce the probabilities:

- `llm` works with any OpenAI-compatible server that returns token logprobs (Ollama, llama.cpp, vLLM, OpenAI), with a sampling fallback when logprobs are unavailable. No extra account required.
- `typesafe` calls TypeSafe's Jev model, a decision model that returns typed probabilities directly. Optional.

The tool schema, inputs, and outputs stay identical on both backends.

## Quick start

You do not need to clone or build the repository; your MCP client runs the server through `npx`. Pick a backend:

```bash
# Any OpenAI-compatible LLM (example: local Ollama)
claude mcp add choose -e CHOOSE_LLM_MODEL=qwen2.5:7b-instruct -- npx -y choose-mcp

# Or TypeSafe's Jev
claude mcp add choose -e TYPESAFE_API_KEY=your-key -- npx -y choose-mcp
```

### Verify your setup (`doctor`)

Before wiring the server into your agent, run `doctor` with the same environment variables to check that everything is ready:

```bash
# llm backend (example: local Ollama)
CHOOSE_LLM_MODEL=qwen2.5:7b-instruct npx -y choose-mcp doctor

# typesafe backend (Jev)
TYPESAFE_API_KEY=your-key npx -y choose-mcp doctor
```

The command prints the active backend, runs a small real sample decision (which may incur a tiny cost on paid APIs), and reports in plain language whether everything works or what to fix (missing configuration, unreachable server, rejected API key, or a model without probabilities). If the model rejects `logprobs` and triggers automatic sampling fallback, `doctor` reports it along with the sample count. API keys are never printed.

When running from source, you can also use `npm run doctor`.

### Claude Code plugin (server + skill)

```text
/plugin marketplace add PedroRamosPereira/choose-mcp
/plugin install choose@choose-mcp
```

The plugin registers the MCP server and installs the `choose` skill (`skills/choose/SKILL.md`), which tells Claude when and how to call the tool. Setup prompts for either the LLM settings or a TypeSafe API key; update them later with `claude plugin configure choose`.

### Running from source

```bash
git clone https://github.com/PedroRamosPereira/choose-mcp.git
cd choose-mcp
npm install
npm run build
claude mcp add choose -e CHOOSE_LLM_MODEL=qwen2.5:7b-instruct -- node "$PWD/dist/index.js"
```

### Publishing to the official MCP Registry

Official Registry metadata lives in `server.json` and the `mcpName` field in `package.json`. After publishing a new version to npm (with `server.json` updated to the same version), publish to the Registry with `mcp-publisher`:

```bash
mcp-publisher login github
mcp-publisher publish
```

## Why use it

Agents constantly pick between fixed options: which subagent gets a task, how much reasoning effort a ticket needs, which draft is better, or which files matter for a bug. When an LLM decides inline inside its own reply, you get an answer with no probability distribution and no explicit signal that the call was close.

`choose` moves that decision into a typed tool call:

- The choice is constrained to the option keys you pass in.
- Every option gets a numeric probability.
- When confidence drops below your threshold, the response sets `uncertain: true` so the agent pauses and asks you before acting.

## Examples

### Picking reasoning effort

Running every task at maximum reasoning effort burns tokens and wall-clock time, while minimum effort misses harder bugs. Have your orchestrator ask for the effort tier before delegating:

```json
{
  "context": { "task": "Fix a typo in the README" },
  "question": "What effort level does this task need?",
  "options": {
    "low": "Trivial, mechanical task with no multi-step reasoning",
    "medium": "Regular coding task with some context to read",
    "high": "Ambiguous task, architecture work or hard debugging"
  }
}
```

```json
{
  "choice": "low",
  "confidence": 0.93,
  "probabilities": { "low": 0.93, "medium": 0.06, "high": 0.01 },
  "uncertain": false
}
```

Swap the option keys for model names to get model routing. When scores split between `medium` and `high`, `uncertain: true` keeps the agent from silently picking the cheaper tier on a guess.

### Routing a task

```json
{
  "context": { "task": "Refactor the payments module", "repository": "api-store" },
  "question": "Which agent should run this task?",
  "options": {
    "codex": "Agent focused on refactoring and backend code",
    "claude": "Agent focused on review, docs and writing",
    "none": "None of the agents fits this task"
  },
  "mode": "single"
}
```

```json
{
  "choice": "codex",
  "confidence": 0.87,
  "probabilities": { "codex": 0.87, "claude": 0.11, "none": 0.02 },
  "uncertain": false
}
```

### Filtering a list

Use `mode: "multi"` when more than one option can fit. Each option is judged independently, and borderline scores land in `doubtful`:

```json
{
  "context": { "goal": "Find files involved in the login bug", "bug": "Session expires right after login" },
  "question": "Is this file likely involved in the bug?",
  "options": {
    "src/auth/session.ts": "Session creation and expiry",
    "src/auth/middleware.ts": "Checks session cookie on incoming requests",
    "src/ui/Button.tsx": "Generic button component"
  },
  "mode": "multi"
}
```

```json
{
  "approved": ["src/auth/session.ts", "src/auth/middleware.ts"],
  "probabilities": {
    "src/auth/session.ts": 0.91,
    "src/auth/middleware.ts": 0.54,
    "src/ui/Button.tsx": 0.04
  },
  "doubtful": ["src/auth/middleware.ts"],
  "uncertain": true
}
```

## How it works

```text
mode: "single"  (default threshold = 0.6)
0.0 ───────────────────────── 0.6 ──────────────── 1.0
│        uncertain: true       │  uncertain: false   │

mode: "multi"   (default threshold = 0.6)
0.0 ──────────── 0.4 ──── 0.5 ──── 0.6 ─────────── 1.0
│    rejected     │    doubtful     │    approved    │
                  └─── uncertain ───┘
                           └───── approved (>= 0.5) ─┘
```

| Mode | What is asked | Typical use | Output |
| --- | --- | --- | --- |
| `single` | One choice question with all options | Task routing, effort/model selection, picking the best draft | `{ choice, confidence, probabilities, uncertain }` |
| `multi` | One Yes/No question per option | Filtering files, issues, or search results | `{ approved, probabilities, doubtful, uncertain }` |

In `multi` mode, options with probability `>= 0.5` appear in `approved`, sorted from highest to lowest. Scores close to `0.5` signal doubt: with the default `0.6` threshold, anything strictly between `0.4` and `0.6` goes into `doubtful` and flips `uncertain` to `true`. A threshold of `0.5` or lower disables `doubtful`, just as it never flags a two-option `single` decision whose winning probability is at least `0.5`.

Backend mechanics:

| | `typesafe` | `llm` |
| --- | --- | --- |
| `single` | One `choice` question | One `/v1/chat/completions` call, options labeled `A`-`Z` (up to 26), probabilities read from first-token `top_logprobs` |
| `multi` | One `noul` question per option in a single request | One Yes/No call per option, run concurrently (`CHOOSE_LLM_CONCURRENCY`) |
| Option limit | 2 to 255 | `single`: 2 to 26. `multi`: 2 to 255 |
| Calibration | Handled by Jev | Tuned with `CHOOSE_LLM_TEMPERATURE` (see [Calibration](#calibration)) |

## Configuration

### Backend selection

| `CHOOSE_BACKEND` | `TYPESAFE_API_KEY` | `CHOOSE_LLM_MODEL` | Active backend |
| --- | --- | --- | --- |
| `typesafe` or `llm` | any | any | Explicit value |
| (unset) | set | any | `typesafe` (keeps older setups working) |
| (unset) | unset | set | `llm` |
| (unset) | unset | unset | Startup warning on stderr; tool calls fail with a config error |

### Environment variables

| Variable | Backend | Default | Description |
| --- | --- | --- | --- |
| `CHOOSE_BACKEND` | both | auto | `typesafe` or `llm` |
| `CHOOSE_THRESHOLD` | both | `0.6` | Minimum confidence before setting `uncertain: true`, between `0` and `1` |
| `CHOOSE_CACHE_DIR` | both | | Directory for on-disk cache of identical decisions (disabled when empty) |
| `CHOOSE_CACHE_TTL_MS` | both | `3600000` | Lifetime in milliseconds of each disk cache entry |
| `CHOOSE_ASK_USER` | both | `0` | When `1`, asks the user via MCP elicitation when `uncertain: true` in `single` mode (if the client declares support) |
| `CHOOSE_ASK_USER_TIMEOUT_MS` | both | `30000` | Timeout in milliseconds for an elicitation round on `2025-11-25` clients (prevents hanging) |
| `CHOOSE_LOG_PATH` | both | | Local JSONL file path to log decisions and enable the `choose_feedback` tool (disabled when empty; accepted directly by `npm run calibrate`) |
| `TYPESAFE_API_KEY` | typesafe | | TypeSafe API key (required for `typesafe`) |
| `JEV_MODEL` | typesafe | `jev-latest` | Jev model version |
| `TYPESAFE_BASE_URL` | typesafe | `https://api.typesafe.ai` | Base URL for the TypeSafe API |
| `CHOOSE_LLM_MODEL` | llm | | Model name, e.g. `qwen2.5:7b-instruct` or `gpt-4.1-mini` (required for `llm`) |
| `CHOOSE_LLM_BASE_URL` | llm | `http://localhost:11434/v1` | Any OpenAI-compatible `/v1` base URL |
| `CHOOSE_LLM_API_KEY` | llm | | Sent as a Bearer token when set |
| `CHOOSE_LLM_TEMPERATURE` | llm | `1` | Post-hoc temperature scaling for `single` calibration (not the sampling temperature) |
| `CHOOSE_LLM_SAMPLES` | llm | `0` | When `> 0`, estimates probabilities by sampling `N` replies if the API returns no logprobs |
| `CHOOSE_LLM_AUTO_SAMPLES` | llm | `5` | Samples used by automatic fallback when the API returns HTTP 400 rejecting `logprobs` (`0` disables) |
| `CHOOSE_LLM_EARLY_STOP` | llm | `0` | When `1`, stops sampling early once the initial replies agree or the leader cannot be overtaken |
| `CHOOSE_LLM_PERMUTATIONS` | llm | `1` | Number of option order permutations in `single` mode (averages probabilities; sets `uncertain: true` if the winner changes across orders; costs N× calls) |
| `CHOOSE_LLM_CONCURRENCY` | llm | `4` | Concurrent requests in `multi` mode |
| `CHOOSE_LLM_PREFIX_WARMUP` | llm | `0` | When `1`, finishes the first `multi` option before fanning out concurrently to warm the provider's prefix cache (measure with `npm run bench:cache`) |
| `CHOOSE_LLM_TIMEOUT_MS` | both | `60000` | Per-request timeout in milliseconds (also applies to Jev, despite the name) |

### Notes on the `llm` backend

The `llm` backend expects `/v1/chat/completions` to return `logprobs` (`top_logprobs: 20`): OpenAI non-reasoning models, vLLM, llama.cpp, and Ollama `>= 0.12.11` (support on Ollama's OpenAI-compatible route has varied by version, so check yours).

- Reasoning models (o-series, gpt-5) that reject `logprobs` with HTTP 400 automatically trigger the sampling fallback (`CHOOSE_LLM_AUTO_SAMPLES`, default `5`), return `source: "sampling"` with a `1/N` step note, and are cached in process memory to avoid repeating the failing probe. Set `CHOOSE_LLM_AUTO_SAMPLES=0` to disable.
- Probability mass the model puts outside the allowed labels is treated as coverage loss: it lowers `confidence` in `single` mode and pulls the score toward `0.5` in `multi` mode, raising `uncertain` automatically.
- If the model puts effectively zero probability mass on the allowed labels (for example, a chatty model or one with thinking enabled), the call fails with an error instead of guessing.
- In `multi` mode, each option is a separate request carrying the full `context`, so `N` options pay the context cost `N` times. Keep `context` lean on long lists. Servers with prefix caching (vLLM, llama.cpp) absorb much of that cost because `context` comes first in the prompt.
- APIs without logprobs (such as Anthropic's OpenAI compatibility layer) require `CHOOSE_LLM_SAMPLES=N`. Confidence then moves in steps of `1/N`: with `N=5` and a `0.6` threshold, 3 matching replies out of 5 pass.

## Calibration

Token probability is not calibrated accuracy. Instruction-tuned models are often overconfident, so a `0.90` score can correspond to a much lower real hit rate. TypeSafe's Jev handles calibration internally. On the `llm` backend, you adjust `CHOOSE_LLM_TEMPERATURE`: values above `1` flatten an overconfident model, and values below `1` sharpen it. Scaling never changes the winning `choice`, only `probabilities` and `confidence`.

Prepare 50 to 200 real decisions with ground-truth labels, one JSON object per line (see [`scripts/calib.example.jsonl`](scripts/calib.example.jsonl)):

```json
{"context": {"task": "Fix a typo"}, "question": "What effort level?", "options": {"low": "...", "medium": "...", "high": "..."}, "answer": "low"}
```

Run the calibration script:

```bash
CHOOSE_LLM_MODEL=qwen2.5:7b-instruct npm run calibrate -- calib.jsonl
```

To guard against calibration regressions (also wired into the manual `.github/workflows/calibration-guard.yml` workflow with `scripts/calib.golden.jsonl` and `scripts/calib.baseline.json`):

```bash
CHOOSE_LLM_MODEL=qwen2.5:7b-instruct npm run calibrate -- scripts/calib.golden.jsonl --baseline scripts/calib.baseline.json --report calibration-report.md
```

The script queries each example once, searches `T` between `0.25` and `5.0` by negative log-likelihood, and prints accuracy, 5-bin ECE before and after scaling, the suggested `CHOOSE_LLM_TEMPERATURE`, an ECE comparison with isotonic calibration (cross-validated PAVA), a conformal prediction sets table (`uncertain` when the plausible set size is not 1), and a table mapping `CHOOSE_THRESHOLD` (`0.5` to `0.9`) to the share of automatic decisions and their accuracy. Pick the lowest threshold that meets the accuracy you want (or the conformal cutoff `1 - q` for your chosen `alpha`).

- The fitted `T` applies only to that model and prompt shape. Recalibrate if either changes.
- Tuning `CHOOSE_LLM_TEMPERATURE` applies to `single` mode only. To measure `CHOOSE_THRESHOLD` in `multi` mode, pass a JSONL with `"approved": [...]` (see [`scripts/calib.multi.example.jsonl`](scripts/calib.multi.example.jsonl)): the script auto-detects the format (or use `--mode multi`) and prints precision, recall, F1, binary ECE, and the accuracy-by-threshold table.
- If `T` lands at the edge of the search range (`0.25` or `4.95+`), the script warns you: you likely need more examples, or the model is a poor fit for the task.

## Client setup

<details>
<summary>Claude Code</summary>

```bash
claude mcp add choose --scope user -e CHOOSE_LLM_MODEL=qwen2.5:7b-instruct -- npx -y choose-mcp
# or, with Jev:
claude mcp add choose --scope user -e TYPESAFE_API_KEY=your-key -- npx -y choose-mcp
```

</details>

<details>
<summary>Codex</summary>

```toml
# ~/.codex/config.toml
[mcp_servers.choose]
command = "npx"
args = ["-y", "choose-mcp"]
env = { CHOOSE_LLM_MODEL = "qwen2.5:7b-instruct" }   # or { TYPESAFE_API_KEY = "your-key" }
```

</details>

<details>
<summary>Hermes Agent</summary>

Hermes does not forward shell environment variables to MCP servers. Declare them in the `env` block of `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  choose:
    command: "npx"
    args: ["-y", "choose-mcp"]
    env:
      CHOOSE_LLM_MODEL: "qwen2.5:7b-instruct"   # or TYPESAFE_API_KEY: "your-key"
```

Then run `/reload-mcp` in chat.

</details>

<details>
<summary>OpenBot</summary>

OpenBot runs agents through their underlying CLIs (Claude Code, Codex, and others). Register the server in whichever CLI your agent uses, as shown above.

</details>

> [!TIP]
> When `uncertain: true` comes back with no rule configured, the agent stops and shows you the options and probabilities. To let it proceed on its own, add this rule to its instructions:
> ```text
> When choose returns uncertain=true, go with the highest-probability option and note that in your answer.
> ```

## Autonomous use

Ideally, the agent calls `choose` whenever a real decision comes up without you naming the tool. Three mechanisms handle that:

1. Server instructions sent during the MCP handshake (works in any MCP client). Clients like Claude Code inject these instructions into the system prompt even when tool schemas are deferred.
2. The `choose` skill in the Claude Code plugin (`skills/choose/SKILL.md`), which loads on demand with patterns for routing, effort selection, and list filtering.
3. An explicit rule in your own agent instructions (such as `CLAUDE.md` or `AGENTS.md`):

```text
Before delegating a task, picking an effort level or model, choosing among results or filtering a list, call the choose tool instead of deciding in your head. Skip it when only one option is reasonable.
```

Both the handshake instructions and the skill also tell the agent when not to call `choose`: every call invokes another model, so trivial or already-settled choices stay with the main agent.

## Project structure

```text
choose-mcp/
├── .claude-plugin/          # Claude Code plugin and marketplace manifests
├── .github/workflows/
│   └── testes.yml           # Typecheck and tests on every PR and push to main (Node 22)
├── .mcp.json                # MCP server registration used by the plugin
├── docs/assets/
│   └── hero.svg             # ASCII Pure Terminal header and architecture diagram
├── skills/choose/
│   └── SKILL.md             # Skill: when and how to call choose
├── src/
│   ├── doctor.ts            # CLI `doctor` command: validates config, runs a sample decision, explains failures
│   ├── index.ts             # MCP server, instructions, Zod schemas, backend selection, Jev client
│   └── llm.ts               # OpenAI-compatible backend: logprobs, temperature scaling, sampling fallback
├── scripts/
│   ├── calibrate.mjs        # Fits CHOOSE_LLM_TEMPERATURE and threshold table from JSONL
│   └── calib.example.jsonl  # Sample calibration input
├── test/
│   └── e2e.mjs              # Local mock APIs + real MCP client over stdio
├── package.json
└── tsconfig.json
```

## Technical decisions

- Runtime dependencies stay at two packages (`@modelcontextprotocol/server` v2 and `zod`), with native support for MCP revision `2026-07-28` (`server/discover`, `ttlMs`, and `cacheScope`) while keeping compatibility with `2025-11-25` clients, using Node's native `fetch` and `AbortSignal.timeout`.
- Backends share one function signature selected by a single `if`, with no wrapper interface. `src/llm.ts` lives in its own module because `src/index.ts` connects the stdio server on import, which would prevent unit testing `labelMass` and `scale`.
- Zod validates inputs before any API call (2 to 255 options, threshold in `0..1`). An invalid `CHOOSE_THRESHOLD` fails fast at startup instead of silently turning off `uncertain`.
- Logprob mass outside the allowed labels counts toward uncertainty instead of being normalized away, so the output format needs no extra field.
- The `choose` tool declares an `outputSchema` and returns `structuredContent` alongside JSON text so clients can validate typed responses.
- Upstream failures return to the agent as `isError: true` so it can recover or report back. Both backends share one `post()` function: a per-request timeout and up to two retries on HTTP `429` and `5xx` (`1s`, `2s` backoff). Other errors and timeouts fail right away.
- `npm test` runs offline at zero cost: `test/e2e.mjs` starts a local HTTP server mimicking both TypeSafe and OpenAI-compatible endpoints, connects a real MCP client over stdio, and verifies both modes, both backends, temperature scaling, sampling fallback, timeouts, retries, and error paths.

## Publishing to npm

The [`publicar.yml`](.github/workflows/publicar.yml) workflow publishes to npm when a `v*` tag is created. It stops before publishing if the tag does not match the `package.json` version, if the commit is not on `main`, or if the tests fail.

1. The first time, register the repository on npmjs.com, under the package's **Settings > Trusted publishing**: GitHub Actions, user `PedroRamosPereira`, repository `choose-mcp`, workflow `publicar.yml`, with `npm publish` allowed. The registration expires if the first publish does not happen within 2 days.
2. Bump the version in `package.json`, `package-lock.json` and `.claude-plugin/plugin.json` and merge it into `main`.
3. Create a GitHub release with the version tag, such as `v1.0.2`.

## License

[ISC](LICENSE) © Pedro Ramos Pereira
