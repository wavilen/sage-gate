# sage-gate

Statistical acceptance gate for the persistent, self-evolving artifacts of the
omp coding agent: memory skills, `AGENTS.md`, and extensions. It implements
SAGE — *A Statistical Acceptance Gate for Self-Evolving Agents* (cited in
[Paper](#paper)) — so an edit that rewrites a durable artifact is accepted
only on paired evidence, never on "average feels better".
Local only: a stdlib Python CLI plus a Node-builtins extension. No cloud calls,
no model server.

## Behavior

- **Paired ledger.** From comparable recent task items count `w` (the edit
  fixes), `l` (the edit breaks), and `nS` (the incumbent already handles).
- **Accept rule.** `ACCEPT` iff `Δλ > 0 ∧ pλ < α ∧ ρ ≤ τ`; otherwise
  `ABSTAIN` (keep the incumbent). `no-evidence` (`m = 0`) always abstains with
  `p = 1`. Exit codes: `0` = ACCEPT, `3` = ABSTAIN, `2` = usage.
- **Single-use receipt.** On `ACCEPT` with `--target`, the CLI writes one
  path-keyed receipt under `out/` with a 15-minute TTL. The extension consumes
  it (unlink) and allows exactly that path once.
- **Protected defaults.** Memory docs `SKILL.md`, `MEMORY.md`,
  `memory_summary.md`, `raw_memories.md` under `~/.omp/agent/memories`; any
  `AGENTS.md`; `~/.omp/agent/extensions/*.ts`; everything under
  `~/.omp/tools/sage-gate/`.
- **Gated tools.** `edit`, `write`, and `bash`. Bash targets are parsed
  best-effort — redirects `>`/`>>` and `cp`/`mv`/`tee`/`rm`/`touch`/`truncate`/
  `dd of=` destinations; variables, subshells, `sed -i` and `sudo` prefixes can
  evade the parse. `edit`/`write` use exact path extraction.
- **User ruling (interactive).** A receiptless target with a UI present offers
  the user a direct ruling (`ctx.ui.confirm`); "yes" bypasses the receipt for
  that call. Applies to every protected artifact, not just `AGENTS.md`.
- **Headless.** No UI (e.g. nested `omp -p`) → a receiptless target is blocked;
  there is no user to rule, so the receipt is required.
- **Companion detection.** At `session_start` sage-gate checks whether
  `kev-gate.ts` is installed. omp routes every `tool_call` through all loaded
  gates, so with both present a bash call is judged by kev-gate (danger) and
  sage-gate (artifact) independently; sage-gate never delegates, so it works
  standalone (kev-gate alone or sage-gate alone).
- **Fail-open.** A bug inside the gate returns allow rather than blocking.

### Gate mechanics

```mermaid
flowchart TD
    subgraph EXT["sage-gate.ts — tool_call hook"]
        EC["edit / write / bash call"] --> PROT{"target protected?"}
        PROT -- "no" --> ALLOW0["ALLOW — passthrough"]
        PROT -- "yes" --> REC{"fresh receipt for path?"}
        REC -- "yes" --> UNLINK["unlink receipt + ALLOW (single use)"]
        REC -- "no" --> UI{"UI present?"}
        UI -- "yes" --> RULE["ctx.ui.confirm — user ruling"]
        RULE -- "yes" --> ALLOW1["ALLOW (bypass)"]
        RULE -- "no" --> BLOCK["BLOCK — sage-gate"]
        UI -- "no (headless)" --> BLOCK
    end
    subgraph CLI["sage_gate.py — acceptance test"]
        LED["ledger w / l / nS"] --> TEST{"Δλ>0 ∧ pλ<α ∧ ρ≤τ?"}
        TEST -- "yes" --> WR["ACCEPT — write single-use receipt, exit 0"]
        TEST -- "no" --> ABS["ABSTAIN — exit 3, keep incumbent"]
    end
    WR -. "receipt unlocks path" .-> REC
```

## Gate math

```text
Δλ  = w − λ·ℓ
ρ   = ℓ / nS        (0 if nS = 0)
m   = w + ℓ
qλ  = λ / (1 + λ)
pλ  = Σ_{k=w..m} C(m,k) · qλ^k · (1−qλ)^(m−k)   (exact, via math.comb)
```

Defaults: `λ = 1` (one-sided exact McNemar; pass `--lam 2` if regressions
dominate), `α = 0.05`, `τ = 0.1`. The paper tunes `λ`, `α`, `τ` on a holdout and
publishes no values — these are this project's fixed defaults.

## Install

Copy `sage-gate.ts` into your omp extension dir and the CLI into its tools dir:

```bash
cp sage-gate.ts ~/.omp/agent/extensions/
mkdir -p ~/.omp/tools/sage-gate
cp sage_gate.py ~/.omp/tools/sage-gate/
chmod +x ~/.omp/tools/sage-gate/sage_gate.py
```

Start a new session — extensions load at session start.

To disable, delete or rename the extension file, or add it to `disabledExtensions`
in `~/.omp/agent/config.yml`:

```yaml
disabledExtensions:
  - extension-module:sage-gate
```

## Workflow rule (optional)

Append this block to your `AGENTS.md` so the agent knows to produce evidence
before editing artifacts:

```
## Sage acceptance gate (self-evolving artifacts)

Edits to persistent self-evolving artifacts (memory skills/MEMORY.md under ~/.omp/agent/memories, AGENTS.md, ~/.omp/agent/extensions/*.ts) must pass an acceptance gate: record paired evidence on comparable recent task items as real task outcomes with `python3 ~/.omp/tools/sage-gate/sage_gate.py --ledger-add --item <desc> --incumbent handled|missed --candidate handled|missed`, then count and decide with `--from-ledger --target <abs-path>` (w = fixed by the edit, l = broken by the edit, nS = items the current artifact already handles; defaults need >=5 wins with 0 losses — see `--explain` for the full guide). Only commit on ACCEPT (enforced by the sage-gate extension; ABSTAIN = keep the current artifact, gather more evidence later). `ask_kev` (system-1) may pre-classify items but is advisory — record only classifications you verify. Method: SAGE, arXiv 2609.36043 — never accept an edit on "average feels better"; a regression costs as much as a fix buys and no-evidence always abstains.
```

### Evidence ledger

Manual counting from memory never reaches the bar. The ledger gives the
paired counts a concrete source: record real task outcomes as they
complete, then let the CLI count and decide.

```bash
# 1. record an outcome (as tasks complete)
python3 ~/.omp/tools/sage-gate/sage_gate.py --ledger-add \
  --item "fix flaky parser test" --incumbent missed --candidate handled

# 1b. or batch several items in one call
python3 ~/.omp/tools/sage-gate/sage_gate.py --ledger-add --entries '[{"item":"a","incumbent":"missed","candidate":"handled"},{"item":"b","incumbent":"handled"}]'

# 2. inspect accumulated evidence
python3 ~/.omp/tools/sage-gate/sage_gate.py --ledger [--window 50]

# 3. count + decide for the artifact you want to edit
python3 ~/.omp/tools/sage-gate/sage_gate.py --from-ledger --target <abs-path>

# 4. label an item when later re-verification changes its result
python3 ~/.omp/tools/sage-gate/sage_gate.py --ledger-outcome \
  --item "fix flaky parser test" --outcome held|regressed [--note "<text>"]

# 5. measure the gate itself (full ledger; --window does not apply)
python3 ~/.omp/tools/sage-gate/sage_gate.py --ledger-kpi [--artifact <abs-path>]
```

Counting rule: `w` = entries with `incumbent=missed` and `candidate=handled`
(the edit fixes what the incumbent got wrong); `l` = `incumbent=handled` and
`candidate=missed` (the edit breaks what the incumbent handled); `nS` =
`incumbent=handled`. `candidate=untested` counts toward neither `w` nor `l`.
Entries tagged `--artifact <abs>` are scoped to that artifact when passed to
`--from-ledger --artifact`; untagged entries always count. The ledger lives
at `~/.omp/tools/sage-gate/ledger.jsonl` (override: `SAGE_GATE_LEDGER`).

Re-adding an exact item string already in the ledger prints a
`warn: duplicate item` line (exact-match only). `--ledger --summary` prints
only the counts line (`nS/w/l/dupes`). An ABSTAIN verdict prints a `hint:`
line telling how many wins remain to reach the gate.

The ledger file holds three record types, decided by key presence: evidence
entries (`--ledger-add`), outcome records (`--ledger-outcome`), and decision
records — every `--from-ledger` run appends one automatically (accept/abstain
with the counts and artifact it saw), so the gate's own decision history needs
no extra flags. `--ledger` displays evidence entries only and reports
`labeled=` (distinct evidence items that carry an outcome) and `decisions=`
counts. `--ledger-kpi` joins all record types into gate self-KPI metrics over
the FULL ledger (`--window` is ignored — meta-evaluation is lifetime):
`false_win_rate` = counted wins (w-side labels) whose latest outcome is
`regressed` — realized false-accepts; `post_accept_regressions` = regressions
on an artifact attributed after an `ACCEPT` decision for that artifact;
`abstain_then_accept` = `ABSTAIN`-then-`ACCEPT` flips on the same artifact
(proxy false-rejects). Rates are unstable below 5 labeled items and warned as
such.

At defaults (λ=1, α=0.05, τ=0.1) ACCEPT needs **≥5 wins with 0 losses**
(p = 0.5^w < 0.05), so a single task can never clear the bar — expect
ABSTAIN until the ledger accumulates. `--explain` prints this guide from the
CLI. System-1 assist protocol: the `ask_kev` tool (Kev-4B, `/v1/systemone`)
has low measured confidence on classification calls (~0.1–0.35), so it is
triage and audit only, never the record source — batch up to 6 items per
call (one yes/no question each), record only classifications you
independently verify, escalate to the user when Kev's probability is near
0.5 or disagrees with your verification, and optionally ask one audit
question over the ledger before deciding. Not wired into the CLI.

## Environment variables

| Variable | Default | Used by | Meaning |
| --- | --- | --- | --- |
| `SAGE_GATE_OUT` | `~/.omp/tools/sage-gate/out` | CLI, extension | receipts directory |
| `SAGE_GATE_DEBUG` | unset | extension | logs the `tool_call` input when a gated call yields no path candidates |
| `SAGE_GATE_LEDGER` | `~/.omp/tools/sage-gate/ledger.jsonl` | CLI | paired-evidence ledger (JSONL: evidence, outcome, decision records) |

## Self-test

```bash
node --experimental-strip-types sage-gate-selftest.mjs
```

Needs `python3` on `PATH`. Fully offline — no model servers, no network.

## Paper

Wang et al., "SAGE: A Statistical Acceptance Gate for Self-Evolving Agents",
arXiv:2609.36043 (2026).
<https://arxiv.org/abs/2609.36043> · <https://arxiv.org/pdf/2609.36043>

## Landscape

Sibling work converging on paired-evidence acceptance for self-evolving
artifacts. Several of their ideas are queued as ledger-quality refinements —
future work, to revisit once the ledger holds labeled data:

| Source | ID | Relevance |
| --- | --- | --- |
| D2ACCI | [arXiv:2608.17756](https://arxiv.org/abs/2608.17756) | paired-evidence acceptance for self-evolving artifacts |
| EGE | [arXiv:2611.16378](https://arxiv.org/abs/2611.16378) | fresh confirmation probes (queued refinement) |
| TRUST | [arXiv:2611.10787](https://arxiv.org/abs/2611.10787) | online multiplicity control — false-evolution-rate bound across sequential gate decisions (queued refinement) |
| FGSE | [arXiv:2611.14326](https://arxiv.org/abs/2611.14326) | fresh confirmation probes (queued refinement) |
| GovMem | [arXiv:2607.02579](https://arxiv.org/abs/2607.02579) · [IEEE 11607557](https://ieeexplore.ieee.org/document/11607557) | dependency-aware support discounting — correlated/copied ledger items inflate McNemar counts (queued refinement) |

### Refinement ideas — detail

**EGE (arXiv:2611.16378)** separates candidate generation from confirmatory
adoption: frozen candidates are evaluated on fresh paired audits, requiring
improvement on a prespecified primary objective plus reference-relative
non-inferiority for declared capabilities, with evaluator-calibrated
simultaneous lower bounds (candidate-wise Hoeffding + calibration samples),
bridge tests for reference replacement, and bounded canary deployment. Ledger
mapping: outcome labels are this project's fresh-audit side —
`--ledger-outcome` records whether a counted win held.

**TRUST (arXiv:2611.10787)** uses online multiple-hypothesis testing to
control a false-evolution-rate bound across rounds; an LLM reads history to
set how much evidence an update needs. Its inferior-accept ratio drops from
45.59% (greedy) to 2.78% on HotpotQA/DROP/APPS. Ledger mapping: decision
records are the substrate such a bound needs; multiplicity control itself
remains queued.

**FGSE (arXiv:2611.14326)** treats each candidate lesson as a structured
hypothesis (precondition, behavior change, expected effect, verifier) applied
only in a temporary state and tested on target-transfer, falsification, and
archived-regression probes; commit/refine/reject follows measured gain + risk
(falsification failures 5.0%, regression damage 1.3%, harmful commits 3.6%).
Ledger mapping: probe-before-commit maps to labeling outcomes before an item
counts as a durable win.

**GovMem (arXiv:2607.02579 = IEEE 11607557)**: repeated observations are not
independent evidence (copied from a shared source, shared-prompt-induced,
stale, or narrower-scoped); a conservative diagnostic policy estimates
dependency-aware support, retrieves counterevidence, and assigns scope →
promote/reject/needs-review (false promotion 0.597→0.040 synthetic, recall
0.960, review burden 0.692; of 133 external high-impact candidates none were
safe for automatic promotion). Ledger mapping: the duplicate-item warning is
the crude version — dependency-aware discounting of correlated ledger items
remains queued.

### Orthogonal vector — memory-augmentation systems

The Landscape above gates *what gets accepted* into durable artifacts. A
second vector optimizes *what gets remembered*: agent-memory systems like
[Hindsight](https://hindsight.ai/) (retain / recall / reflect over memory
banks; OSS, Python/TypeScript/Go/MCP) push the opposite way — remember
more, retrieve better, refine indexes. The OSS field around them: Mem0
(memory layer), Zep (temporal knowledge graphs via Graphiti),
Letta/MemGPT (OS-style memory hierarchy), LangMem (LangChain memory SDK),
Honcho (Plastic Labs; per-user social memory modeling, self-hostable),
Cognee (extract-cognify-load graph + vector pipelines), MemOS (memory-OS
layer: representation + lifecycle scheduling), A-MEM (Zettelkasten-style
dynamic note linking), OpenViking (Volcengine; agent memory/context
store), Supermemory (self-hostable memory API). sage-gate minimizes
adoption *risk* instead: accept only on paired evidence. The vectors are
complementary, not competing — a memory system is a write-optimizer, a
gate is a write-filter.
No unified KPI spans both vectors yet; the ledger's outcome labels and
decision records (`--ledger-kpi`) are this project's first step toward
measuring the gate side of such a dashboard.