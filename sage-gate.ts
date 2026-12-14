/**
 * sage-gate — an OMP extension enforcing the SAGE acceptance gate
 * (arXiv 2609.36043) on edits to persistent self-evolving artifacts.
 *
 * edit/write calls whose target is a protected artifact are blocked unless a
 * fresh single-use receipt exists from the CLI gate:
 *   python3 ~/.omp/tools/sage-gate/sage_gate.py --wins W --losses L --solved N --target <abs-path>
 * ACCEPT writes out/receipt-*.json (path-keyed, 15 min TTL); this extension
 * consumes it (unlink) and allows exactly that path once.
 *
 * Protected: under ~/.omp/agent/memories, the files SKILL.md, MEMORY.md,
 * memory_summary.md, raw_memories.md; any AGENTS.md; under
 * ~/.omp/agent/extensions the .ts files; everything under
 * ~/.omp/tools/sage-gate.
 *
 * Disable: delete or rename this file — no in-code switch. Takes effect at
 * omp session start.
 */

import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

/** Tools this gate intercepts (artifact writers only). */
const GATED_TOOLS: Record<string, true> = { edit: true, write: true };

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

/** Minimal slice of the handler context the gate reads. */
interface GateCtx {
  cwd?: string;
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

const blockReason = (abs: string): string =>
  `sage-gate (arXiv 2609.36043): this edit touches a persistent self-evolving ` +
  `artifact (${abs}). Collect paired evidence (w fixes / l regressions / nS ` +
  `solved) from comparable recent items, then run: python3 ` +
  `~/.omp/tools/sage-gate/sage_gate.py --wins W --losses L --solved N ` +
  `--target ${abs} — an ACCEPT writes a single-use 15-min receipt that unlocks ` +
  `this exact path. ABSTAIN means: don't commit the edit.`;

export default function sageGate(pi: ExtensionAPI) {
  pi.setLabel("Sage acceptance gate");

  pi.on("tool_call", async (event: unknown, ctx?: GateCtx) => {
    try {
      if (!isRecord(event)) return;
      const toolName =
        typeof event.toolName === "string"
          ? event.toolName
          : typeof event.name === "string"
            ? event.name
            : undefined;
      if (!toolName || !(toolName in GATED_TOOLS)) return; // not our concern

      const candidates = extractCandidatePaths(event.input);
      if (candidates.length === 0 && process.env.SAGE_GATE_DEBUG) {
        console.log(`sage-gate: no candidates for ${toolName}: ${JSON.stringify(event.input)}`);
      }
      const base = resolve(ctx?.cwd ?? process.cwd());

      // Two passes: locate receipts for every protected candidate first, so a
      // blocked call never consumes a receipt it will not use.
      const wanted = candidates
        .filter((raw) => !SKIP_SCHEME.test(raw))
        .map((raw) => resolve(base, expandHome(raw)))
        .filter((p) => isProtected(p))
        .map((abs) => ({ abs, receipt: findReceipt(abs) }));

      for (const { abs, receipt } of wanted) {
        if (!receipt) return { block: true as const, reason: blockReason(abs) };
        try {
          unlinkSync(receipt); // single use
        } catch {
          return { block: true as const, reason: blockReason(abs) };
        }
      }
      return; // allow
    } catch {
      return; // fail open on gate bugs, like kev-gate
    }
  });
}
