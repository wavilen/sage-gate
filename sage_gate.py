#!/usr/bin/env python3
"""SAGE acceptance gate (arXiv 2609.36043) for persistent self-evolving artifacts.

Before committing an edit to a durable artifact (memory skills, AGENTS.md,
extensions), count paired evidence from comparable recent task items:
  w   = items the proposed edit fixes that the incumbent artifact handled wrong
  l   = items the edit breaks that the incumbent handled
  nS  = items the incumbent artifact already handles

ACCEPT iff  delta = w - lam*l > 0
        and p = Pr[Bin(w+l, lam/(1+lam)) >= w] < alpha
        and rho = l/nS <= tau
otherwise ABSTAIN (keep the incumbent). Exit 0 = ACCEPT, 3 = ABSTAIN, 2 = usage.
On ACCEPT with --target, writes one single-use receipt under out/ that the
sage-gate omp extension consumes to unlock that exact path for 15 minutes.
"""
import argparse
import json
import math
import os
import sys
import time

HOME = os.path.expanduser("~")
OUT_DIR = os.environ.get("SAGE_GATE_OUT") or os.path.join(HOME, ".omp", "tools", "sage-gate", "out")
LEDGER_FILE = os.environ.get("SAGE_GATE_LEDGER") or os.path.join(HOME, ".omp", "tools", "sage-gate", "ledger.jsonl")


def binom_tail(m, w, q):
    """Exact Pr[Bin(m, q) >= w]; integer combs, floats only in the summands."""
    if w > m:
        return 0.0
    if w <= 0:
        return 1.0
    return sum(math.comb(m, k) * q**k * (1.0 - q) ** (m - k) for k in range(w, m + 1))


def decide(w, l, nS, lam=1.0, alpha=0.05, tau=0.1):
    """Return (accepted, reason_or_None, delta, p, rho). Reason order: no-evidence|gain|test|cap."""
    delta = w - lam * l
    rho = (l / nS) if nS > 0 else 0.0
    m = w + l
    p = 1.0 if m == 0 else binom_tail(m, w, lam / (1.0 + lam))
    if m == 0:
        return False, "no-evidence", delta, p, rho
    if delta <= 0:
        return False, "gain", delta, p, rho
    if p >= alpha:
        return False, "test", delta, p, rho
    if rho > tau:
        return False, "cap", delta, p, rho
    return True, None, delta, p, rho


def write_receipt(target, w, l, nS, lam, alpha, tau, p):
    os.makedirs(OUT_DIR, exist_ok=True)
    path = os.path.abspath(os.path.expanduser(target))
    ts = int(time.time())
    name = "receipt-%d-%s.json" % (ts, os.urandom(2).hex())
    with open(os.path.join(OUT_DIR, name), "w") as f:
        json.dump(
            {"path": path, "w": w, "l": l, "nS": nS, "lam": lam, "alpha": alpha,
             "tau": tau, "p": p, "ts": ts},
            f,
        )


def read_ledger():
    """Ledger entries (list of dicts); missing or unreadable file -> empty list."""
    try:
        with open(LEDGER_FILE) as f:
            return [json.loads(line) for line in f if line.strip()]
    except (FileNotFoundError, ValueError):
        return []


def count_ledger(entries, artifact=None, window=None):
    """Paired counts (w, l, nS) from ledger entries.

    artifact: keep entries tagged for it or untagged (artifact is None).
    window: keep only the last N entries (0 -> none).
    w = incumbent missed + candidate handled; l = incumbent handled +
    candidate missed; nS = incumbent handled. candidate=untested counts
    toward nS only when the incumbent handled it, never toward w or l.
    """
    if artifact is not None:
        entries = [e for e in entries if e.get("artifact") in (artifact, None)]
    if window is not None:
        entries = entries[-window:] if window > 0 else []
    nS = sum(1 for e in entries if e.get("incumbent") == "handled")
    w = sum(1 for e in entries if e.get("incumbent") == "missed" and e.get("candidate") == "handled")
    l = sum(1 for e in entries if e.get("incumbent") == "handled" and e.get("candidate") == "missed")
    return w, l, nS


EXPLAIN_GUIDE = """\
SAGE evidence guide (arXiv 2609.36043)

COUNTS (paired per task item):
  w   items the candidate edit handles that the incumbent got wrong (fixes)
  l   items the candidate edit breaks that the incumbent handled (regressions)
  nS  items the incumbent already handles (solved)
  candidate=untested counts toward nS only when the incumbent handled it;
  it never adds to w or l.

WHY MANUAL COUNTING IS HARD:
  at defaults (lam=1, alpha=0.05, tau=0.1) ACCEPT needs >=5 wins with
  0 losses: p = 0.5^w < 0.05 requires w >= 5; every loss l demands more
  wins; and rho = l/nS must stay <= 0.1. One task can never clear the
  bar — accumulate paired evidence across items first.

LEDGER WORKFLOW:
  1. as tasks complete, record the real outcome:
       python3 ~/.omp/tools/sage-gate/sage_gate.py --ledger-add \
         --item "<short description>" --incumbent handled|missed \
         --candidate handled|missed [--artifact <abs path>]
     batch multiple items in one call: --ledger-add --entries '[{...}, ...]'
  2. inspect accumulated evidence:
       python3 ~/.omp/tools/sage-gate/sage_gate.py --ledger [--window N]
     (--ledger --summary prints counts only)
  3. count + decide for the artifact you want to edit:
       python3 ~/.omp/tools/sage-gate/sage_gate.py --from-ledger \
         --target <abs path>
     ACCEPT writes a single-use receipt under out/ unlocking that exact
     path for 15 minutes.

SYSTEM-1 ASSIST (ADVISORY ONLY):
  the ask_kev tool (Kev-4B, /v1/systemone) can pre-classify items, but
  measured confidence on classification calls is low (~0.1-0.35). Use it
  as triage and audit, never as the record source:
  - batch: ask_kev takes up to 6 questions per call — submit up to 6
    items in one call, one yes/no question each ("should the incumbent
    be expected to handle this item?").
  - verify: record only classifications you independently verify; a
    Kev-only classification is never recorded.
  - escalate: if Kev's probability is near 0.5 or disagrees with your
    verification, ask the user instead of recording.
  - optional audit: before --from-ledger, one ask_kev question over the
    full ledger state ("are these paired classifications plausible?");
    a low probability means re-check items, not a veto.
  Not wired into the CLI (local only, no model dependency in tooling).

NOTES:
  - the receipt is single-use with a 15-minute TTL
  - interactively, the user can rule directly (ctx.ui.confirm) as an
    alternative authority
  - ABSTAIN means: don't commit the edit
"""


def main(argv):
    ap = argparse.ArgumentParser(description="SAGE acceptance gate (arXiv 2609.36043)")
    ap.add_argument("--wins", type=int, help="paired items the edit fixes")
    ap.add_argument("--losses", type=int, help="paired items the edit breaks")
    ap.add_argument("--solved", type=int, help="items the incumbent already handles (nS)")
    ap.add_argument("--lam", type=float, default=1.0, help="loss cost multiplier (default 1)")
    ap.add_argument("--alpha", type=float, default=0.05, help="significance level (default 0.05)")
    ap.add_argument("--tau", type=float, default=0.1, help="max regression rate l/nS (default 0.1)")
    ap.add_argument("--target", help="absolute path of the artifact being edited; ACCEPT writes a receipt")
    ap.add_argument("--check", action="store_true", help="self-test, ignores other flags")
    ap.add_argument("--ledger", action="store_true", help="print recent ledger entries + counts")
    ap.add_argument("--summary", action="store_true", help="with --ledger: print only the summary line")
    ap.add_argument("--window", type=int, default=50, help="ledger entries to consider (default 50)")
    ap.add_argument("--ledger-add", action="store_true", help="append one paired-evidence entry")
    ap.add_argument("--item", help="ledger-add: short description of the task item")
    ap.add_argument("--incumbent", choices=["handled", "missed"], help="ledger-add: incumbent result")
    ap.add_argument("--candidate", choices=["handled", "missed", "untested"], default=None,
                    help="ledger-add: candidate-edit result (default untested)")
    ap.add_argument("--artifact", help="artifact path this evidence belongs to (normalized to abs)")
    ap.add_argument("--entries", help='ledger-add: JSON array, e.g. [{"item":"...","incumbent":"missed","candidate":"handled","artifact":null}]')
    ap.add_argument("--from-ledger", action="store_true", help="count ledger evidence and decide for --target")
    ap.add_argument("--explain", action="store_true", help="print the evidence guide")
    a = ap.parse_args(argv)

    if a.check:
        return selfcheck()

    if a.entries is not None and not a.ledger_add:
        ap.error("--entries requires --ledger-add")
    if a.summary and not a.ledger:
        ap.error("--summary requires --ledger")

    if a.explain:
        print(EXPLAIN_GUIDE, end="")
        return 0

    if a.ledger:
        entries = read_ledger()
        shown = entries[-a.window:] if a.window > 0 else []
        if not a.summary:
            for e in shown:
                print(json.dumps(e))
        w, l, nS = count_ledger(entries, window=a.window)
        dupes = len(shown) - len({e.get("item") for e in shown})
        print("ledger: %d entries shown, nS=%d w=%d l=%d dupes=%d" % (len(shown), nS, w, l, dupes))
        return 0

    if a.ledger_add:
        if a.entries is not None:
            for fname, fval in (("--item", a.item), ("--incumbent", a.incumbent),
                                ("--candidate", a.candidate), ("--artifact", a.artifact)):
                if fval is not None:
                    ap.error("--entries cannot combine with %s" % fname)
            try:
                items = json.loads(a.entries)
            except ValueError:
                ap.error("--entries: invalid JSON")
            if not isinstance(items, list):
                ap.error("--entries: must be a JSON array")
            new_entries = []
            for i, el in enumerate(items):
                if not isinstance(el, dict):
                    ap.error("entries[%d]: must be an object" % i)
                item = el.get("item")
                if not isinstance(item, str) or not item:
                    ap.error("entries[%d]: item must be a non-empty string" % i)
                inc = el.get("incumbent")
                if inc not in ("handled", "missed"):
                    ap.error("entries[%d]: incumbent must be handled|missed" % i)
                cand = el.get("candidate", "untested")
                if cand not in ("handled", "missed", "untested"):
                    ap.error("entries[%d]: candidate must be handled|missed|untested" % i)
                art = el.get("artifact")
                if art is not None and not isinstance(art, str):
                    ap.error("entries[%d]: artifact must be a string or null" % i)
                new_entries.append({
                    "ts": int(time.time()),
                    "item": item,
                    "incumbent": inc,
                    "candidate": cand,
                    "artifact": os.path.abspath(os.path.expanduser(art)) if art else None,
                })
            seen = {e.get("item") for e in read_ledger()}
            for e in new_entries:
                if e["item"] in seen:
                    print('warn: duplicate item "%s" already recorded (counts may inflate)' % e["item"])
                seen.add(e["item"])
            os.makedirs(os.path.dirname(LEDGER_FILE), exist_ok=True)
            with open(LEDGER_FILE, "a") as f:
                for e in new_entries:
                    f.write(json.dumps(e) + "\n")
            print("added: %d entries" % len(new_entries))
            return 0
        if a.item is None:
            ap.error("--item is required with --ledger-add")
        if a.incumbent is None:
            ap.error("--incumbent is required with --ledger-add")
        entry = {
            "ts": int(time.time()),
            "item": a.item,
            "incumbent": a.incumbent,
            "candidate": a.candidate if a.candidate is not None else "untested",
            "artifact": os.path.abspath(os.path.expanduser(a.artifact)) if a.artifact else None,
        }
        seen = {e.get("item") for e in read_ledger()}
        if entry["item"] in seen:
            print('warn: duplicate item "%s" already recorded (counts may inflate)' % entry["item"])
        os.makedirs(os.path.dirname(LEDGER_FILE), exist_ok=True)
        with open(LEDGER_FILE, "a") as f:
            f.write(json.dumps(entry) + "\n")
        print("added: %s" % json.dumps(entry))
        return 0

    if a.from_ledger:
        if a.target is None:
            ap.error("--target is required with --from-ledger")
        artifact = os.path.abspath(os.path.expanduser(a.artifact)) if a.artifact else None
        w, l, nS = count_ledger(read_ledger(), artifact=artifact, window=a.window)
        ok, reason, delta, p, rho = decide(w, l, nS, a.lam, a.alpha, a.tau)
        line = "ACCEPT" if ok else "ABSTAIN"
        line += " w=%d l=%d nS=%d delta=%s p=%.5f rho=%.3f lam=%s alpha=%s tau=%s" % (
            w, l, nS, delta, p, rho, a.lam, a.alpha, a.tau)
        if reason:
            line += " reason=%s" % reason
        print(line)
        if ok:
            write_receipt(a.target, w, l, nS, a.lam, a.alpha, a.tau, p)
        else:
            if nS > 0 and l / nS > a.tau:
                print("hint: rho cap violated (l/nS > tau) — wins alone cannot accept; reduce recorded losses or add incumbent-handled items")
            else:
                found = None
                for W in range(w + 1, w + 201):
                    if decide(W, l, nS, a.lam, a.alpha, a.tau)[0]:
                        found = W
                        break
                if found is not None:
                    print("hint: need >= %d more wins (target w>=%d with l=%d nS=%d) — record via --ledger-add" % (found - w, found, l, nS))
                else:
                    print("hint: no win count satisfies the gate at current l/nS — see --explain")
        return 0 if ok else 3

    for flag in ("wins", "losses", "solved"):
        if getattr(a, flag) is None:
            ap.error("--%s is required" % flag)
    for flag in ("wins", "losses", "solved"):
        if getattr(a, flag) < 0:
            ap.error("--%s must be >= 0" % flag)

    ok, reason, delta, p, rho = decide(a.wins, a.losses, a.solved, a.lam, a.alpha, a.tau)
    line = "ACCEPT" if ok else "ABSTAIN"
    line += " w=%d l=%d nS=%d delta=%s p=%.5f rho=%.3f lam=%s alpha=%s tau=%s" % (
        a.wins, a.losses, a.solved, delta, p, rho, a.lam, a.alpha, a.tau)
    if reason:
        line += " reason=%s" % reason
    print(line)
    if ok and a.target:
        write_receipt(a.target, a.wins, a.losses, a.solved, a.lam, a.alpha, a.tau, p)
    return 0 if ok else 3


def selfcheck():
    # (w, l, nS, lam, alpha, tau, want_accept, want_reason)
    cases = [
        (2, 1, 0, 1.0, 1.0, 1.0, True, None),          # boundary: recovers naive w>l gate
        (5, 3, 10, 1.0, 0.05, 0.1, False, "test"),     # paper: 5:3 not significant (93/256)
        (8, 0, 20, 1.0, 0.05, 0.1, True, None),        # p = 1/256
        (0, 0, 0, 1.0, 0.05, 0.1, False, "no-evidence"),
        (9, 1, 5, 1.0, 0.05, 0.1, False, "cap"),       # rho=0.2 > 0.1 despite p=0.0107
    ]
    for w, l, nS, lam, alpha, tau, want_ok, want_reason in cases:
        ok, reason, delta, p, rho = decide(w, l, nS, lam, alpha, tau)
        assert ok == want_ok and reason == want_reason, (
            "FAIL w=%d l=%d nS=%d lam=%s alpha=%s tau=%s: got %s/%s p=%s, want %s/%s"
            % (w, l, nS, lam, alpha, tau, ok, reason, p, want_ok, want_reason))
    # exact-tail sanity, computed by hand
    assert abs(binom_tail(8, 5, 0.5) - 93 / 256) < 1e-12
    assert abs(binom_tail(8, 8, 0.5) - 1 / 256) < 1e-12
    assert abs(binom_tail(10, 9, 0.5) - 11 / 1024) < 1e-12
    assert binom_tail(3, 0, 0.5) == 1.0 and binom_tail(0, 0, 0.5) == 1.0
    print("check ok")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
