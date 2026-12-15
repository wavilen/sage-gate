/**
 * sage-gate — an OMP extension enforcing the SAGE acceptance gate
 * (arXiv 2609.36043) on writes to persistent self-evolving artifacts.
 *
 * Gated tools: edit, write, and bash. A call whose target(s) resolve to a
 * protected artifact is allowed only when a fresh single-use receipt exists
 * from the CLI gate:
 *   python3 ~/.omp/tools/sage-gate/sage_gate.py --wins W --losses L --solved N --target <abs-path>
 * ACCEPT writes out/receipt-*.json (path-keyed, 15 min TTL); this extension
 * consumes it (unlink) and allows exactly that path once.
 *
 * When a target lacks a receipt:
 *   - interactive (UI present): the user is offered a direct ruling
 *     (ctx.ui.confirm); a "yes" bypasses the receipt for that call.
 *   - headless (no UI): blocked — a receipt is required (no user to rule).
 *
 * bash targets are parsed best-effort: redirect destinations (>, >>) plus
 * cp/mv/tee/rm/touch/truncate/dd of= destinations. This is not a shell
 * parser — variables, subshells, sed -i and sudo prefixes can evade it (the
 * same class of gap kev-gate has on arbitrary shell). edit/write use exact
 * path extraction.
 *
 * Companion-gate detection: at session_start sage-gate checks whether
 * kev-gate.ts is installed. omp routes every tool_call through all loaded
 * gates, so with both present a bash call is judged by kev-gate (danger) and
 * sage-gate (artifact) independently; the detection lets sage-gate report the
 * routing and know danger-gating is active. sage-gate never delegates — it
 * self-gates, so it works with or without kev-gate (single-plugin installs).
 *
 * Protected: under ~/.omp/agent/memories, the files SKILL.md, MEMORY.md,
 * memory_summary.md, raw_memories.md; any AGENTS.md; under
 * ~/.omp/agent/extensions the .ts files; everything under
 * ~/.omp/tools/sage-gate.
 *
 * Disable: delete or rename this file — no in-code switch. Takes effect at
 * omp session start.
 */

import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

/** Memory artifact filenames gated under the memories tree. */
const MEMORY_BASENAMES: Record<string, true> = {
  "SKILL.md": true,
  "MEMORY.md": true,
  "memory_summary.md": true,
  "raw_memories.md": true,
};
const RECEIPT_DIR = process.env.SAGE_GATE_OUT ?? join(homedir(), ".omp", "tools", "sage-gate", "out");
const RECEIPT_TTL_S = 900;

/** URI schemes that are not local filesystem paths. */
const SKIP_SCHEME =
  /^(skill|memory|artifact|local|mcp|issue|pr|omp|history|http|https|ssh|sftp|ws|wss|ftp|s3|gs|gcs|azure|abfs):\/\//i;

/** bash subcommands whose destination token(s) are treated as writes (best-effort). */
const BASH_WRITE_CMDS: Record<string, true> = {
  cp: true,
  mv: true,
  tee: true,
  rm: true,
  touch: true,
  truncate: true,
  dd: true,
};

/** Minimal slice of the handler context the gate reads. */
interface GateCtx {
  cwd?: string;
  hasUI?: boolean;
  ui?: {
    confirm?: (message: string) => Promise<unknown>;
    notify?: (message: string, level?: string) => void;
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** Expand a leading `~` to the home directory. */
function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return homedir() + p.slice(1);
  return p;
}

/** True when absolute path `p` is `dir` itself or nested beneath it. */
function isUnder(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir + sep);
}

/** True when `abs` is a persistent self-evolving artifact requiring a receipt. */
export function isProtected(abs: string, home: string = homedir()): boolean {
  const memoriesDir = join(home, ".omp", "agent", "memories");
  const extensionsDir = join(home, ".omp", "agent", "extensions");
  const gateDir = join(home, ".omp", "tools", "sage-gate");
  if (basename(abs) === "AGENTS.md") return true;
  if (isUnder(abs, memoriesDir) && basename(abs) in MEMORY_BASENAMES) return true;
  if (isUnder(abs, extensionsDir) && extname(abs) === ".ts") return true;
  return isUnder(abs, gateDir); // the gate protects its own rule set
}

/**
 * Candidate path strings from an edit/write tool input: `args.path` (19.2.1
 * schema) plus the older `[PATH#TAG]` patch-text headers, for both shapes.
 */
export function extractCandidatePaths(input: unknown): string[] {
  const out: string[] = [];
  const args = isRecord(input) ? input : {};
  if (typeof args.path === "string" && args.path.trim()) out.push(args.path.trim());
  const text = typeof args.input === "string" ? args.input : "";
  const re = /^\[([^\]#]+)#[0-9A-Fa-f]{4,}\]/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1]);
  return out;
}

/**
 * Best-effort write targets from a bash command: redirect destinations
 * (>, >>) and cp/mv/tee/rm/touch/truncate/dd of= destinations. For mv both
 * source and destination are emitted (mv removes the source); for cp only the
 * destination (the source is read, not modified). Not a shell parser:
 * variables, subshells, sed -i and sudo prefixes can evade it.
 */
export function extractBashArtifactTargets(command: string): string[] {
  const out: string[] = [];
  const push = (p: unknown): void => {
    if (typeof p === "string") {
      const t = p.trim();
      if (t) out.push(t);
    }
  };
  // Redirect destinations. `>&n`/`2>&1` are skipped (the path class rejects
  // `&`); `2>file` still captures — that is a real write.
  const redir = />>?\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&<>()]+))/g;
  let m: RegExpExecArray | null;
  while ((m = redir.exec(command)) !== null) push(m[1] ?? m[2] ?? m[3]);
  // Write-command destinations, per segment split on ; | && ||.
  for (const seg of command.split(/[;|]+|&&|\|\|/)) {
    const toks = seg.trim().split(/\s+/).filter(Boolean);
    if (!toks.length) continue;
    const cmd = basename(toks[0]);
    if (!(cmd in BASH_WRITE_CMDS)) continue;
    const args = toks.slice(1);
    if (cmd === "dd") {
      for (const t of args) {
        const mm = /^of="?([^"\s]+)"?$/.exec(t);
        if (mm) push(mm[1]);
      }
      continue;
    }
    const nonFlags = args.filter((t) => !t.startsWith("-"));
    if (cmd === "mv") {
      for (const t of nonFlags) push(t); // mv removes the source and writes the dest
    } else if (cmd === "cp") {
      if (nonFlags.length) push(nonFlags[nonFlags.length - 1]); // destination only
    } else {
      for (const t of nonFlags) push(t); // tee/rm/touch/truncate: every target
    }
  }
  return out;
}

/** Absolute path of a valid unconsumed receipt for `abs`, else undefined. */
export function findReceipt(abs: string, outDir: string = RECEIPT_DIR): string | undefined {
  let names: string[];
  try {
    names = readdirSync(outDir);
  } catch {
    return undefined; // no out/ dir → no receipts
  }
  const now = Date.now() / 1000;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = join(outDir, name);
    let rec: unknown;
    try {
      rec = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue; // tolerate partial/foreign files
    }
    if (!isRecord(rec) || rec.path !== abs) continue; // path equality only
    if (typeof rec.ts !== "number" || Math.abs(now - rec.ts) > RECEIPT_TTL_S) continue;
    return file;
  }
  return undefined;
}

/** Coerce a ctx.ui.confirm() result to boolean across plausible shapes. */
function confirmedBy(res: unknown): boolean {
  if (res === true) return true;
  if (isRecord(res)) {
    if ("confirmed" in res && res.confirmed === true) return true;
    if ("value" in res && res.value === true) return true;
  }
  return false;
}

const blockReason = (abs: string, toolName: string): string =>
  `sage-gate (arXiv 2609.36043): this ${toolName} touches a persistent ` +
  `self-evolving artifact (${abs}). Record paired evidence with the ` +
  `evidence ledger: as tasks complete run python3 ` +
  `~/.omp/tools/sage-gate/sage_gate.py --ledger-add --item <desc> ` +
  `--incumbent handled|missed --candidate handled|missed, then ` +
  `--from-ledger --target ${abs} to count and decide. Defaults need ` +
  `>=5 wins with 0 losses; below that expect ABSTAIN. Full guide: ` +
  `python3 ~/.omp/tools/sage-gate/sage_gate.py --explain. An ACCEPT ` +
  `writes a single-use 15-min receipt that unlocks this exact path. ` +
  `ABSTAIN means: don't commit the edit.`;

/** Whether the companion kev-gate plugin is installed (set at session_start). */
let kevGateActive = false;

export default function sageGate(pi: ExtensionAPI) {
  pi.setLabel("Sage acceptance gate");

  pi.on("session_start", async () => {
    try {
      kevGateActive = existsSync(join(homedir(), ".omp", "agent", "extensions", "kev-gate.ts"));
    } catch {
      kevGateActive = false;
    }
    if (process.env.SAGE_GATE_DEBUG) {
      console.log(
        `sage-gate: session_start — kev-gate ${
          kevGateActive
            ? "present; bash routed through both gates (kev: danger, sage: artifact)"
            : "absent; sage-gate self-gates bash alone"
        }`,
      );
    }
  });

  pi.on("tool_call", async (event: unknown, ctx?: GateCtx) => {
    try {
      if (!isRecord(event)) return;
      const toolName =
        typeof event.toolName === "string"
          ? event.toolName
          : typeof event.name === "string"
            ? event.name
            : undefined;
      if (!toolName) return;

      // Collect candidate path strings per gated tool.
      let candidates: string[];
      if (toolName === "edit" || toolName === "write") {
        candidates = extractCandidatePaths(event.input);
      } else if (toolName === "bash") {
        const command = isRecord(event.input) ? event.input.command : undefined;
        if (typeof command !== "string" || !command.trim()) return;
        candidates = extractBashArtifactTargets(command);
      } else {
        return; // not a gated tool
      }

      if (candidates.length === 0 && process.env.SAGE_GATE_DEBUG) {
        console.log(`sage-gate: no candidates for ${toolName}: ${JSON.stringify(event.input)}`);
      }
      const base = resolve(ctx?.cwd ?? process.cwd());

      // Resolve candidates to protected artifacts with their receipt (if any).
      const wanted = candidates
        .filter((raw) => !SKIP_SCHEME.test(raw))
        .map((raw) => resolve(base, expandHome(raw)))
        .filter((p) => isProtected(p))
        .map((abs) => ({ abs, receipt: findReceipt(abs) }));
      if (wanted.length === 0) return; // nothing protected → allow

      const missing = wanted.filter((w) => !w.receipt);
      if (missing.length > 0) {
        if (!ctx?.hasUI || typeof ctx?.ui?.confirm !== "function") {
          // Headless: no user to rule → block, require a receipt.
          return { block: true as const, reason: blockReason(missing[0].abs, toolName) };
        }
        // Interactive: offer a direct user ruling (bypass) for these artifacts.
        const paths = missing.map((w) => `  ${w.abs}`).join("\n");
        const message =
          `sage-gate: this ${toolName} would modify a protected self-evolving ` +
          `artifact without a valid evidence receipt:\n${paths}\n\n` +
          `You are the authority — rule to allow this write now. The rigorous ` +
          `path: record task outcomes via python3 ` +
          `~/.omp/tools/sage-gate/sage_gate.py --ledger-add, then ` +
          `--from-ledger --target <path> (see --explain for the full guide). ` +
          `Note: ask_kev can pre-classify items but is advisory (low ` +
          `confidence). ` +
          `Allow?`;
        let allow = false;
        if (ctx?.ui?.confirm) {
          try {
            allow = confirmedBy(await ctx.ui.confirm(message));
          } catch {
            allow = false;
          }
        }
        if (!allow) return { block: true as const, reason: blockReason(missing[0].abs, toolName) };
        // User ruled allow → proceed; consume any receipts that exist below.
      }

      // Consume single-use receipts for targets that had them.
      for (const { abs, receipt } of wanted) {
        if (!receipt) continue; // allowed by user ruling; nothing to consume
        try {
          unlinkSync(receipt);
        } catch {
          return { block: true as const, reason: blockReason(abs, toolName) };
        }
      }
      return; // allow
    } catch {
      return; // fail open on gate bugs, like kev-gate
    }
  });
}