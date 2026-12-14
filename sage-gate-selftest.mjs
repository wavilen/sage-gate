#!/usr/bin/env node
/**
 * sage-gate regression self-test — statistical acceptance gate for
 * persistent self-evolving artifacts (SAGE, arXiv 2609.36043).
 *
 * Run:  node --experimental-strip-types sage-gate-selftest.mjs
 * Requires python3 on PATH. Fully offline: no model servers, no network.
 *
 * Covers the CLI (--check, receipt write, ABSTAIN exit codes) and the
 * extension's exported helpers (isProtected, findReceipt, extractCandidatePaths).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PY = fileURLToPath(new URL("./sage_gate.py", import.meta.url));
const EXT = fileURLToPath(new URL("./sage-gate.ts", import.meta.url));

// ── Part A: CLI self-check ──────────────────────────────────────────────────
{
  const r = spawnSync("python3", [PY, "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, `Part A: --check exit 0, got ${r.status}\n${r.stderr}`);
  assert.match(r.stdout, /check ok/, "Part A: stdout has 'check ok'");
  console.log("PASS A: CLI --check ok");
}

// Import the extension (fresh query string so strip-types re-evaluates it).
const mod = await import(EXT + "?t=" + Date.now());
const { isProtected, findReceipt, extractCandidatePaths } = mod;

// ── Part B: receipt flow in a tmpdir (SAGE_GATE_OUT keeps real receipts clean) ──
{
  const tmp = mkdtempSync(join(tmpdir(), "sage-gate-test-"));
  const out = join(tmp, "out");
  const target = join(tmp, "target.md");
  try {
    const r = spawnSync(
      "python3",
      [PY, "--wins", "8", "--losses", "0", "--solved", "20", "--target", target],
      { encoding: "utf8", env: { ...process.env, SAGE_GATE_OUT: out } },
    );
    assert.equal(r.status, 0, `Part B: ACCEPT exit 0, got ${r.status}\n${r.stderr}`);
    assert.match(r.stdout, /ACCEPT/, "Part B: stdout ACCEPT");

    // exactly one receipt file written under the overridden out dir
    const receipts = readdirSync(out).filter((n) => n.startsWith("receipt-") && n.endsWith(".json"));
    assert.equal(receipts.length, 1, `Part B: exactly one receipt, got ${receipts.length}`);
    const receiptPath = join(out, receipts[0]);

    // findReceipt locates it for the exact target path
    assert.equal(findReceipt(target, out), receiptPath, "Part B: findReceipt matches receipt");

    // stale receipt (ts 901s in the past) is rejected
    rmSync(receiptPath);
    const staleTs = Math.floor(Date.now() / 1000) - 901;
    writeFileSync(
      receiptPath,
      JSON.stringify({ path: target, w: 8, l: 0, nS: 20, lam: 1, alpha: 0.05, tau: 0.1, p: 0.0039, ts: staleTs }),
    );
    assert.equal(findReceipt(target, out), undefined, "Part B: stale receipt rejected");

    // receipt keyed to a different path is rejected even with a fresh ts
    writeFileSync(
      receiptPath,
      JSON.stringify({ path: join(tmp, "other.md"), w: 8, l: 0, nS: 20, lam: 1, alpha: 0.05, tau: 0.1, p: 0.0039, ts: Math.floor(Date.now() / 1000) }),
    );
    assert.equal(findReceipt(target, out), undefined, "Part B: wrong-path receipt rejected");
    console.log("PASS B: receipt flow (accept / stale / wrong-path)");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── Part C: isProtected true/false matrix against a fake home ────────────────
{
  const H = "/fake/home";
  const yes = [
    "/fake/home/.omp/agent/memories/p/skills/s/SKILL.md",
    "/fake/home/.omp/agent/memories/p/MEMORY.md",
    "/any/where/AGENTS.md",
    "/fake/home/.omp/agent/extensions/x.ts",
    "/fake/home/.omp/tools/sage-gate/sage_gate.py",
  ];
  const no = [
    "/tmp/foo.md",
    "/fake/home/.omp/agent/memories/p/rollout_summaries/x.md",
    "/fake/home/.omp/agent/extensions/x.py",
    "/fake/home/.omp/agent/memories/p/notes.md",
  ];
  for (const p of yes) assert.equal(isProtected(p, H), true, `Part C: ${p} protected`);
  for (const p of no) assert.equal(isProtected(p, H), false, `Part C: ${p} not protected`);
  console.log("PASS C: isProtected true/false matrix");
}

// ── Part D: ABSTAIN on a non-significant result (exit 3, reason=test) ────────
{
  const r = spawnSync("python3", [PY, "--wins", "5", "--losses", "3", "--solved", "10"], { encoding: "utf8" });
  assert.equal(r.status, 3, `Part D: ABSTAIN exit 3, got ${r.status}\n${r.stderr}`);
  assert.match(r.stdout, /ABSTAIN/, "Part D: stdout ABSTAIN");
  assert.match(r.stdout, /reason=test/, "Part D: stdout reason=test");
  console.log("PASS D: ABSTAIN reason=test exit 3");
}

// ── Part E: extractCandidatePaths handles both tool-input shapes ─────────────
{
  assert.deepEqual(extractCandidatePaths({ path: "/x/y.md" }), ["/x/y.md"], "Part E: args.path");
  assert.deepEqual(
    extractCandidatePaths({ input: "[HEAD#AB12]\nfoo\n[OTHER#CD34]\nbar" }),
    ["HEAD", "OTHER"],
    "Part E: [PATH#TAG] headers",
  );
  console.log("PASS E: extractCandidatePaths both shapes");
}

// ── Part F: tool_call handler block/allow/consume ───────────────────────────
// Regression guard for the core gate logic: a protected edit must BLOCK without
// a receipt and ALLOW+consume with one. Re-imports with a controlled receipt
// dir (SAGE_GATE_OUT) so the real out/ is never touched. Catches bugs where a
// helper is passed to .filter/.map and receives the index as an extra argument.
{
  const HANDLER_TMP = mkdtempSync(join(tmpdir(), "sage-gate-handler-"));
  const prev = process.env.SAGE_GATE_OUT;
  process.env.SAGE_GATE_OUT = HANDLER_TMP; // RECEIPT_DIR is read at import time
  try {
    const { default: sageGate } = await import(EXT + "?handler=" + Date.now());
    let handler;
    const pi = { setLabel: () => {}, on: (n, fn) => { if (n === "tool_call") handler = fn; } };
    sageGate(pi);
    assert.equal(typeof handler, "function", "Part F: tool_call handler captured");

    // Ghost protected path under the real gate dir; need not exist on disk.
    const ghost = join(homedir(), ".omp", "tools", "sage-gate", "selftest-ghost.md");

    // F1: protected edit without a receipt -> BLOCK
    let res = await handler({ toolName: "edit", input: { path: ghost } }, { cwd: "/" });
    assert.ok(res && res.block === true, `Part F: expected block, got ${JSON.stringify(res)}`);
    assert.match(res.reason, /sage-gate \(arXiv 2609\.36043\)/, "Part F: block reason cites sage-gate");

    // F2: matching fresh receipt -> ALLOW + single-use consume
    const ts = Math.floor(Date.now() / 1000);
    const name = `receipt-${ts}-selftest.json`;
    writeFileSync(join(HANDLER_TMP, name), JSON.stringify({ path: ghost, ts }));
    res = await handler({ toolName: "edit", input: { path: ghost } }, { cwd: "/" });
    assert.equal(res, undefined, `Part F: expected allow, got ${JSON.stringify(res)}`);
    assert.ok(!readdirSync(HANDLER_TMP).includes(name), "Part F: receipt consumed (single-use)");

    // F3: non-gated tool passes through untouched
    res = await handler({ toolName: "bash", input: { command: "ls" } }, { cwd: "/" });
    assert.equal(res, undefined, "Part F: bash tool not gated");

    console.log("PASS F: handler block/allow/consume/passthrough");
  } finally {
    if (prev === undefined) delete process.env.SAGE_GATE_OUT;
    else process.env.SAGE_GATE_OUT = prev;
    rmSync(HANDLER_TMP, { recursive: true, force: true });
  }
}

// ── Part G: bash artifact gating ───────────────────────────────────────────
// G1: write-target parsing (unit). G2-G5: handler block/allow/consume/read +
// interactive user-ruling adjudication. bash targets are best-effort; these
// cover the common write forms and the read passthrough.
{
  // G1: parsing unit tests (no receipts involved)
  const parse = mod.extractBashArtifactTargets;
  const captures = (cmd, sub) => parse(cmd).some((p) => p.includes(sub));
  const A = "/home/u/AGENTS.md";
  assert.ok(captures(`echo x >> ${A}`, "AGENTS.md"), "G1: >> redirect");
  assert.ok(captures("echo x > /tmp/out.md", "out.md"), "G1: > redirect");
  assert.ok(!captures("echo x > /tmp/out.md", "AGENTS"), "G1: non-artifact redirect");
  assert.ok(captures(`cp src.md ${A}`, "AGENTS.md"), "G1: cp destination");
  assert.ok(!captures(`cp ${A} /tmp/backup.md`, "AGENTS"), "G1: cp source not gated");
  assert.ok(captures(`mv ${A} /tmp/x.md`, "AGENTS.md"), "G1: mv source gated");
  assert.ok(captures(`mv ${A} /tmp/x.md`, "x.md"), "G1: mv destination gated");
  assert.ok(captures(`rm ${A}`, "AGENTS.md"), "G1: rm");
  assert.ok(captures(`cat x | tee ${A}`, "AGENTS.md"), "G1: tee");
  assert.ok(captures(`touch ${A}`, "AGENTS.md"), "G1: touch");
  assert.ok(captures(`dd of=${A}`, "AGENTS.md"), "G1: dd of=");
  assert.ok(!captures(`cat ${A}`, "AGENTS"), "G1: cat read not gated");
  assert.ok(!captures(`grep x ${A}`, "AGENTS"), "G1: grep read not gated");
  assert.ok(!captures(`ls ${A}`, "AGENTS"), "G1: ls read not gated");
  assert.deepEqual(parse("cmd 2>&1"), [], "G1: >& dup not captured");
  assert.deepEqual(parse("ls -la"), [], "G1: no targets");
  console.log("PASS G1: extractBashArtifactTargets parsing");

  // G2-G5: handler tests with a controlled receipts dir
  const HANDLER_TMP = mkdtempSync(join(tmpdir(), "sage-gate-bash-"));
  const prev = process.env.SAGE_GATE_OUT;
  process.env.SAGE_GATE_OUT = HANDLER_TMP; // RECEIPT_DIR is read at import time
  try {
    const { default: sageGate } = await import(EXT + "?bash=" + Date.now());
    let handler;
    const pi = { setLabel: () => {}, on: (n, fn) => { if (n === "tool_call") handler = fn; } };
    sageGate(pi);
    const ghost = join(homedir(), ".omp", "tools", "sage-gate", "bash-ghost.md");

    // G2: bash write to a protected artifact, no receipt, headless -> BLOCK
    let res = await handler({ toolName: "bash", input: { command: `echo x >> ${ghost}` } }, { cwd: "/" });
    assert.ok(res && res.block === true, `G2: expected block, got ${JSON.stringify(res)}`);

    // G3: bash write with a fresh receipt -> ALLOW + consume
    const ts = Math.floor(Date.now() / 1000);
    const name = `receipt-${ts}-bash.json`;
    writeFileSync(join(HANDLER_TMP, name), JSON.stringify({ path: ghost, ts }));
    res = await handler({ toolName: "bash", input: { command: `echo x >> ${ghost}` } }, { cwd: "/" });
    assert.equal(res, undefined, `G3: expected allow, got ${JSON.stringify(res)}`);
    assert.ok(!readdirSync(HANDLER_TMP).includes(name), "G3: receipt consumed");

    // G4: bash read of a protected artifact -> ALLOW (not a write target)
    res = await handler({ toolName: "bash", input: { command: `cat ${ghost}` } }, { cwd: "/" });
    assert.equal(res, undefined, "G4: bash read passthrough");

    // G5: bash write, no receipt, WITH UI -> direct user ruling decides
    let ruling = true;
    const uiCtx = { cwd: "/", hasUI: true, ui: { confirm: async () => ruling } };
    res = await handler({ toolName: "bash", input: { command: `echo x >> ${ghost}` } }, uiCtx);
    assert.equal(res, undefined, `G5a: user ruling allow, got ${JSON.stringify(res)}`);
    ruling = false;
    res = await handler({ toolName: "bash", input: { command: `echo x >> ${ghost}` } }, uiCtx);
    assert.ok(res && res.block === true, "G5b: user ruling deny -> block");

    console.log("PASS G2-G5: bash handler block/allow/consume/read/adjudicate");
  } finally {
    if (prev === undefined) delete process.env.SAGE_GATE_OUT;
    else process.env.SAGE_GATE_OUT = prev;
    rmSync(HANDLER_TMP, { recursive: true, force: true });
  }
}

console.log("ALL SELFTESTS PASSED");