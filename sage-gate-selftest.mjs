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
import { tmpdir } from "node:os";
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

console.log("ALL SELFTESTS PASSED");