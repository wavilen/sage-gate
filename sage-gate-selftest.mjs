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
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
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

// ── Part H: evidence ledger ────────────────────────────────────────────────
// H1 round-trip: 5 wins / 0 losses / 3 solved -> ACCEPT + receipt.
// H2 below threshold: 2 wins -> ABSTAIN (exit 3), no receipt.
// H3 --explain prints the guide. H4 --ledger prints entries + summary.
// H5 invalid --incumbent -> usage error (non-zero exit), ledger untouched.
{
  const tmp = mkdtempSync(join(tmpdir(), "sage-gate-ledger-"));
  const ledger = join(tmp, "ledger.jsonl");
  const out = join(tmp, "out");
  const target = join(tmp, "target.md");
  const env = { ...process.env, SAGE_GATE_LEDGER: ledger, SAGE_GATE_OUT: out };
  const run = (...args) => spawnSync("python3", [PY, ...args], { encoding: "utf8", env });
  try {
    // H5 first: usage errors must not touch the ledger
    let r = run("--ledger-add", "--item", "x", "--incumbent", "bogus");
    assert.notEqual(r.status, 0, `H5: invalid --incumbent must fail, got ${r.status}`);

    // H1: accumulate 5 wins + 3 incumbent-handled entries
    for (let i = 0; i < 5; i++) {
      r = run("--ledger-add", "--item", "win" + i, "--incumbent", "missed", "--candidate", "handled");
      assert.equal(r.status, 0, `H1: ledger-add exit 0, got ${r.status}\n${r.stderr}`);
      assert.match(r.stdout, /^added: /, "H1: stdout 'added: <json>'");
    }
    for (let i = 0; i < 3; i++) {
      r = run("--ledger-add", "--item", "solved" + i, "--incumbent", "handled");
      assert.equal(r.status, 0, `H1: ledger-add (solved) exit 0\n${r.stderr}`);
    }
    r = run("--from-ledger", "--target", target);
    assert.equal(r.status, 0, `H1: from-ledger ACCEPT exit 0, got ${r.status}\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /ACCEPT w=5 l=0 nS=3/, "H1: counts w=5 l=0 nS=3");
    const receipts = readdirSync(out).filter((n) => n.startsWith("receipt-"));
    assert.equal(receipts.length, 1, `H1: one receipt, got ${receipts.length}`);
    const rec = JSON.parse(readFileSync(join(out, receipts[0]), "utf8"));
    assert.equal(rec.path, target, "H1: receipt keyed to target");

    // H4: --ledger prints entries + summary
    r = run("--ledger");
    assert.equal(r.status, 0, `H4: --ledger exit 0\n${r.stderr}`);
    assert.match(r.stdout, /ledger: 8 entries shown, nS=3 w=5 l=0/, "H4: summary line");

    // H3: --explain prints the guide
    r = run("--explain");
    assert.equal(r.status, 0, `H3: --explain exit 0\n${r.stderr}`);
    assert.ok(r.stdout.includes("w   items") && r.stdout.includes("SYSTEM-1 ASSIST"), "H3: guide content");

    // H2: fresh ledger below threshold -> ABSTAIN, no receipt
    const tmp2 = mkdtempSync(join(tmpdir(), "sage-gate-ledger2-"));
    const env2 = { ...process.env, SAGE_GATE_LEDGER: join(tmp2, "ledger.jsonl"), SAGE_GATE_OUT: join(tmp2, "out") };
    const run2 = (...args) => spawnSync("python3", [PY, ...args], { encoding: "utf8", env: env2 });
    for (let i = 0; i < 2; i++) {
      const rr = run2("--ledger-add", "--item", "w" + i, "--incumbent", "missed", "--candidate", "handled");
      assert.equal(rr.status, 0, `H2: ledger-add exit 0\n${rr.stderr}`);
    }
    r = run2("--from-ledger", "--target", join(tmp2, "t.md"));
    assert.equal(r.status, 3, `H2: ABSTAIN exit 3, got ${r.status}\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /ABSTAIN w=2 l=0 nS=0/, "H2: counts w=2");
    let receipts2 = [];
    try { receipts2 = readdirSync(join(tmp2, "out")); } catch { /* never created */ }
    assert.equal(receipts2.length, 0, "H2: no receipt written");
    rmSync(tmp2, { recursive: true, force: true });

    console.log("PASS H: ledger round-trip / threshold / explain / usage error");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── Part H2: batch --entries, duplicate guard, ABSTAIN hint, --summary ──────
// H6 batch add + counts + atomicity + flag-combo errors.
// H7 duplicate warning + dupes= count.
// H8 ABSTAIN hint (wins-remaining + rho cap violated).
// H9 --summary counts-only line; --summary without --ledger errors.
{
  const tmp = mkdtempSync(join(tmpdir(), "sage-gate-ledger-h2-"));
  const ledger = join(tmp, "ledger.jsonl");
  const out = join(tmp, "out");
  const env = { ...process.env, SAGE_GATE_LEDGER: ledger, SAGE_GATE_OUT: out };
  const run = (...args) => spawnSync("python3", [PY, ...args], { encoding: "utf8", env });
  const nlines = () => readFileSync(ledger, "utf8").split("\n").filter(Boolean).length;
  try {
    // H6: batch add of two win entries in one call
    let r = run("--ledger-add", "--entries",
      '[{"item":"b1","incumbent":"missed","candidate":"handled"},{"item":"b2","incumbent":"missed","candidate":"handled"}]');
    assert.equal(r.status, 0, `H6: batch add exit 0, got ${r.status}\n${r.stderr}`);
    assert.match(r.stdout, /^added: 2 entries/, "H6: stdout 'added: 2 entries'");
    r = run("--from-ledger", "--target", join(tmp, "t.md"));
    assert.equal(r.status, 3, `H6: 2 wins below threshold -> ABSTAIN, got ${r.status}`);
    assert.match(r.stdout, /ABSTAIN w=2 l=0 nS=0/, "H6: counts w=2 l=0 nS=0");

    // H6 atomicity: an invalid element leaves the ledger unchanged
    const before = nlines();
    r = run("--ledger-add", "--entries", '[{"item":"ok","incumbent":"missed"},{"item":"bad"}]');
    assert.notEqual(r.status, 0, `H6: invalid element must fail, got ${r.status}`);
    assert.equal(nlines(), before, `H6: atomic batch, ledger lines ${before} -> ${nlines()}`);

    // H6 flag-combo errors
    r = run("--entries", "[]");
    assert.notEqual(r.status, 0, `H6: --entries without --ledger-add must fail, got ${r.status}`);
    r = run("--ledger-add", "--entries", "[]", "--item", "x");
    assert.notEqual(r.status, 0, `H6: --entries + --item must fail, got ${r.status}`);

    // H7: duplicate item warning + dupes count
    r = run("--ledger-add", "--item", "dup", "--incumbent", "missed", "--candidate", "handled");
    assert.equal(r.status, 0, `H7: first dup add exit 0\n${r.stderr}`);
    assert.doesNotMatch(r.stdout, /warn: duplicate/, "H7: first add no warning");
    r = run("--ledger-add", "--item", "dup", "--incumbent", "missed", "--candidate", "handled");
    assert.equal(r.status, 0, `H7: second dup add exit 0\n${r.stderr}`);
    assert.match(r.stdout, /warn: duplicate item "dup"/, "H7: second add warns");
    r = run("--ledger");
    assert.match(r.stdout, /dupes=1/, "H7: summary counts dupes=1");

    // H8: ABSTAIN hint (wins remaining) on a fresh 2-win ledger
    const tmp2 = mkdtempSync(join(tmpdir(), "sage-gate-ledger-h8-"));
    const env2 = { ...process.env, SAGE_GATE_LEDGER: join(tmp2, "ledger.jsonl"), SAGE_GATE_OUT: join(tmp2, "out") };
    const run2 = (...args) => spawnSync("python3", [PY, ...args], { encoding: "utf8", env: env2 });
    for (let i = 0; i < 2; i++) {
      const rr = run2("--ledger-add", "--item", "w" + i, "--incumbent", "missed", "--candidate", "handled");
      assert.equal(rr.status, 0, `H8: ledger-add exit 0\n${rr.stderr}`);
    }
    r = run2("--from-ledger", "--target", join(tmp2, "t.md"));
    assert.equal(r.status, 3, `H8: ABSTAIN exit 3, got ${r.status}`);
    assert.match(r.stdout, /need >= 3 more wins \(target w>=5/, "H8: wins-remaining hint");

    // H8: rho cap violated hint (w=2, l=2, nS=2, rho=1.0)
    const tmp3 = mkdtempSync(join(tmpdir(), "sage-gate-ledger-rho-"));
    const env3 = { ...process.env, SAGE_GATE_LEDGER: join(tmp3, "ledger.jsonl"), SAGE_GATE_OUT: join(tmp3, "out") };
    const run3 = (...args) => spawnSync("python3", [PY, ...args], { encoding: "utf8", env: env3 });
    const rhoBatch = JSON.stringify([
      { item: "w1", incumbent: "missed", candidate: "handled" },
      { item: "w2", incumbent: "missed", candidate: "handled" },
      { item: "r1", incumbent: "handled", candidate: "missed" },
      { item: "r2", incumbent: "handled", candidate: "missed" },
    ]);
    const rr3 = run3("--ledger-add", "--entries", rhoBatch);
    assert.equal(rr3.status, 0, `H8: rho batch add exit 0\n${rr3.stderr}`);
    r = run3("--from-ledger", "--target", join(tmp3, "t.md"));
    assert.equal(r.status, 3, `H8: rho ABSTAIN exit 3, got ${r.status}`);
    assert.match(r.stdout, /rho cap violated/, "H8: rho cap hint");
    rmSync(tmp2, { recursive: true, force: true });
    rmSync(tmp3, { recursive: true, force: true });

    // H9: --summary prints exactly one counts line; --summary w/o --ledger errors
    r = run("--ledger", "--summary");
    assert.equal(r.status, 0, `H9: --ledger --summary exit 0\n${r.stderr}`);
    const lines = r.stdout.split("\n").filter((l) => l.length > 0);
    assert.equal(lines.length, 1, `H9: --summary exactly one line, got ${lines.length}: ${JSON.stringify(r.stdout)}`);
    assert.match(lines[0], /^ledger: \d+ entries shown/, "H9: summary line format");
    r = run("--summary");
    assert.notEqual(r.status, 0, `H9: --summary without --ledger must fail, got ${r.status}`);

    console.log("PASS H6-H9: batch / dupes / hint / summary");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── Part I: outcome labels / decision records / gate self-KPI ──────────────
// I1 usage errors leave the ledger untouched.
// I2 --ledger-outcome round-trip (single) + --ledger shows evidence only.
// I3 --from-ledger appends a decision record (accept/abstain).
// I4 --ledger-kpi math on a labeled ledger.
// I5 abstain_then_accept + post_accept_regressions.
// I6 batch labels are atomic; valid batch prints 'labeled: N records'.
// I7 --ledger-kpi on an empty/missing ledger: zeros + (n/a), exit 0.
{
  const tmp = mkdtempSync(join(tmpdir(), "sage-gate-ledger-i-"));
  const ledger = join(tmp, "ledger.jsonl");
  const out = join(tmp, "out");
  const target = join(tmp, "t.md");
  const artifactA = join(tmp, "artifact-a.md");
  const env = { ...process.env, SAGE_GATE_LEDGER: ledger, SAGE_GATE_OUT: out };
  const run = (...args) => spawnSync("python3", [PY, ...args], { encoding: "utf8", env });
  const nlines = () => {
    try { return readFileSync(ledger, "utf8").split("\n").filter(Boolean).length; } catch { return 0; }
  };
  try {
    // I1: usage errors, ledger untouched (nothing recorded yet)
    let r = run("--ledger-outcome", "--item", "ghost", "--outcome", "held");
    assert.notEqual(r.status, 0, `I1: unknown item must fail, got ${r.status}`);
    assert.match(r.stderr, /item not found in ledger evidence/, "I1: error message");
    r = run("--outcome", "held");
    assert.notEqual(r.status, 0, `I1: --outcome without --ledger-outcome must fail, got ${r.status}`);
    r = run("--note", "x");
    assert.notEqual(r.status, 0, `I1: --note without --ledger-outcome must fail, got ${r.status}`);
    r = run("--ledger-kpi", "--ledger");
    assert.notEqual(r.status, 0, `I1: --ledger-kpi + --ledger must fail, got ${r.status}`);
    assert.equal(nlines(), 0, `I1: ledger untouched, got ${nlines()} lines`);

    // I2: single outcome label round-trip
    for (const item of ["k0", "k1"]) {
      r = run("--ledger-add", "--item", item, "--incumbent", "missed", "--candidate", "handled");
      assert.equal(r.status, 0, `I2: ledger-add ${item} exit 0\n${r.stderr}`);
    }
    r = run("--ledger-outcome", "--item", "k0", "--outcome", "regressed", "--note", "recurred");
    assert.equal(r.status, 0, `I2: ledger-outcome exit 0, got ${r.status}\n${r.stderr}`);
    assert.match(r.stdout, /^labeled: \{"ts"/, "I2: stdout 'labeled: <json>'");
    assert.ok(readFileSync(ledger, "utf8").includes('"outcome": "regressed"'),
      "I2: ledger gained an outcome record");
    r = run("--ledger", "--summary");
    assert.match(r.stdout, /labeled=1 decisions=0/, "I2: summary labeled=1 decisions=0");
    r = run("--ledger");
    assert.doesNotMatch(r.stdout, /"outcome"/, "I2: --ledger prints evidence lines only");

    // I3: --from-ledger appends a decision record (ABSTAIN path)
    r = run("--from-ledger", "--target", target);
    assert.equal(r.status, 3, `I3: ABSTAIN exit 3, got ${r.status}\n${r.stdout}${r.stderr}`);
    assert.ok(readFileSync(ledger, "utf8").includes('"decision": "abstain"'),
      "I3: decision record appended");
    r = run("--ledger", "--summary");
    assert.match(r.stdout, /decisions=1/, "I3: summary decisions=1");

    // I4: KPI math
    r = run("--ledger-kpi");
    assert.equal(r.status, 0, `I4: ledger-kpi exit 0, got ${r.status}\n${r.stderr}`);
    assert.match(r.stdout, /kpi: evidence=2 labeled=1 \(50\.0% of 2\) decisions=1 accept=0 abstain=1/,
      "I4: coverage line");
    assert.match(r.stdout, /kpi: false_win_rate=1\/1 \(100\.0%\)/, "I4: false_win_rate line");
    assert.match(r.stdout, /kpi: abstain_then_accept=0/, "I4: abstain_then_accept line");
    assert.match(r.stdout, /warn: labeled=1/, "I4: unstable-rates warning");

    // I5: abstain-then-accept + post-accept regression
    r = run("--from-ledger", "--artifact", artifactA, "--target", target);
    assert.equal(r.status, 3, `I5: pre-accept ABSTAIN exit 3, got ${r.status}\n${r.stdout}${r.stderr}`);
    for (const item of ["k2", "k3", "k4"]) {
      r = run("--ledger-add", "--item", item, "--incumbent", "missed", "--candidate", "handled");
      assert.equal(r.status, 0, `I5: ledger-add ${item}\n${r.stderr}`);
    }
    r = run("--from-ledger", "--artifact", artifactA, "--target", target);
    assert.equal(r.status, 0, `I5: ACCEPT exit 0, got ${r.status}\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /ACCEPT w=5 l=0 nS=0/, "I5: counts w=5 l=0 nS=0");
    r = run("--ledger-kpi");
    assert.match(r.stdout, /kpi: abstain_then_accept=1/, "I5: abstain_then_accept=1");
    r = run("--ledger-add", "--item", "k5", "--incumbent", "missed", "--candidate", "handled",
      "--artifact", artifactA);
    assert.equal(r.status, 0, `I5: tagged ledger-add exit 0\n${r.stderr}`);
    r = run("--ledger-outcome", "--item", "k5", "--outcome", "regressed", "--artifact", artifactA);
    assert.equal(r.status, 0, `I5: tagged ledger-outcome exit 0\n${r.stderr}`);
    r = run("--ledger-kpi");
    assert.match(r.stdout, /kpi: post_accept_regressions=1/, "I5: post_accept_regressions=1");
    assert.match(r.stdout, /kpi: abstain_then_accept=1/, "I5: abstain_then_accept still 1");

    // I6: batch labels — atomic on invalid, success prints record count
    const before = nlines();
    r = run("--ledger-outcome", "--entries",
      '[{"item":"k1","outcome":"held"},{"item":"k2","outcome":"bad"}]');
    assert.notEqual(r.status, 0, `I6: invalid batch must fail, got ${r.status}`);
    assert.equal(nlines(), before, `I6: atomic batch, ledger lines ${before} -> ${nlines()}`);
    r = run("--ledger-outcome", "--entries", '[{"item":"k1","outcome":"held"}]', "--item", "x");
    assert.notEqual(r.status, 0, `I6: --entries + --item must fail, got ${r.status}`);
    r = run("--ledger-outcome", "--entries",
      '[{"item":"k1","outcome":"held"},{"item":"k3","outcome":"held"}]');
    assert.equal(r.status, 0, `I6: valid batch exit 0, got ${r.status}\n${r.stderr}`);
    assert.match(r.stdout, /^labeled: 2 records/, "I6: stdout 'labeled: 2 records'");

    // I7: empty/missing ledger KPI
    const tmp2 = mkdtempSync(join(tmpdir(), "sage-gate-ledger-i7-"));
    const env2 = { ...process.env, SAGE_GATE_LEDGER: join(tmp2, "ledger.jsonl"), SAGE_GATE_OUT: join(tmp2, "out") };
    const run2 = (...args) => spawnSync("python3", [PY, ...args], { encoding: "utf8", env: env2 });
    r = run2("--ledger-kpi");
    assert.equal(r.status, 0, `I7: empty ledger kpi exit 0, got ${r.status}\n${r.stderr}`);
    assert.match(r.stdout, /evidence=0 labeled=0/, "I7: zero counts");
    assert.match(r.stdout, /\(n\/a/, "I7: (n/a) rates");
    assert.match(r.stdout, /warn: labeled=0/, "I7: warning line");
    rmSync(tmp2, { recursive: true, force: true });

    console.log("PASS I: outcome labels / decision records / kpi");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

console.log("ALL SELFTESTS PASSED");