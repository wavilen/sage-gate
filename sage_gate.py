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

The ledger file (JSONL, append-only) holds three record types, discriminated
by key presence: evidence entries (--ledger-add), outcome records
(--ledger-outcome), and decision records (appended automatically by
--from-ledger). --ledger-kpi joins them into gate self-KPI metrics.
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


def kpi_metrics(entries):
    """(dict) gate self-KPI over the FULL ledger. Keys: evidence, labeled,
    labeled_w, false_wins, decisions, accepts, abstains,
    post_accept_regressions, abstain_then_accept."""
    evidence = [(i, e) for i, e in enumerate(entries)
                if "outcome" not in e and "decision" not in e]
    outcomes = [(i, e) for i, e in enumerate(entries) if "outcome" in e]
    decisions = [(i, e) for i, e in enumerate(entries) if "decision" in e]
    latest_evidence = {}
    for i, e in evidence:
        latest_evidence[e.get("item")] = (i, e)
    latest_outcome = {}
    for i, e in outcomes:
        latest_outcome[e.get("item")] = (i, e)
    labeled = [item for item in latest_evidence if item in latest_outcome]
    w_items = {item for item, (_i, e) in latest_evidence.items()
               if e.get("incumbent") == "missed" and e.get("candidate") == "handled"}
    labeled_w = [item for item in w_items if item in latest_outcome]
    false_wins = [item for item in labeled_w
                  if latest_outcome[item][1].get("outcome") == "regressed"]
    accepts = [(i, e) for i, e in decisions if e.get("decision") == "accept"]
    abstains = [(i, e) for i, e in decisions if e.get("decision") == "abstain"]
    post_accept_regressions = 0
    for oi, o in latest_outcome.values():
        if o.get("outcome") != "regressed" or o.get("artifact") is None:
            continue
        art = o.get("artifact")
        if any(ai < oi and d.get("artifact") == art for ai, d in accepts):
            post_accept_regressions += 1
    abstain_then_accept = 0
    for ai, d in accepts:
        art = d.get("artifact")
        if any(bi < ai and b.get("artifact") == art for bi, b in abstains):
            abstain_then_accept += 1
    return {
        "evidence": len(latest_evidence),
        "labeled": len(labeled),
        "labeled_w": len(labeled_w),
        "false_wins": len(false_wins),
        "decisions": len(decisions),
        "accepts": len(accepts),
        "abstains": len(abstains),
        "post_accept_regressions": post_accept_regressions,
        "abstain_then_accept": abstain_then_accept,
    }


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

OUTCOME LABELS + GATE KPI (META-EVALUATION):
  label an item when later re-verification changes its result:
    python3 ~/.omp/tools/sage-gate/sage_gate.py --ledger-outcome \
      --item "<desc>" --outcome held|regressed [--note "<text>"]
    batch: --ledger-outcome --entries '[{"item":"...","outcome":"regressed"}]'
  every --from-ledger run appends a decision record (accept/abstain) —
  the gate's own history, no extra flags needed.
  measure the gate itself (FULL ledger; --window does not apply):
    python3 ~/.omp/tools/sage-gate/sage_gate.py --ledger-kpi [--artifact <path>]
  false_win_rate = counted wins that later regressed (realized false-accepts);
  post_accept_regressions = regressions attributed to an artifact after it
  was ACCEPTed; abstain_then_accept = ABSTAIN-then-ACCEPT flips (proxy
  false-rejects). Rates are unstable below 5 labeled items.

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
    ap.add_argument("--ledger-outcome", action="store_true", help="append an outcome label for an existing ledger item")
    ap.add_argument("--outcome", choices=["held", "regressed"], help="ledger-outcome: held|regressed")
    ap.add_argument("--note", help="ledger-outcome: optional free-text note")
    ap.add_argument("--ledger-kpi", action="store_true", help="print gate self-KPI over the full ledger (--window ignored)")
    ap.add_argument("--from-ledger", action="store_true", help="count ledger evidence and decide for --target")
    ap.add_argument("--explain", action="store_true", help="print the evidence guide")
    a = ap.parse_args(argv)

    if a.check:
        return selfcheck()

    if a.entries is not None and not (a.ledger_add or a.ledger_outcome):
        ap.error("--entries requires --ledger-add or --ledger-outcome")
    if a.summary and not a.ledger:
        ap.error("--summary requires --ledger")
    if a.ledger_kpi and (a.ledger or a.ledger_add or a.ledger_outcome):
        ap.error("--ledger-kpi cannot combine with --ledger/--ledger-add/--ledger-outcome")
    if a.outcome is not None and not a.ledger_outcome:
        ap.error("--outcome requires --ledger-outcome")
    if a.note is not None and not a.ledger_outcome:
        ap.error("--note requires --ledger-outcome")

    if a.explain:
        print(EXPLAIN_GUIDE, end="")
        return 0

    if a.ledger:
        entries = read_ledger()
        shown_raw = entries[-a.window:] if a.window > 0 else []
        shown = [e for e in shown_raw if "outcome" not in e and "decision" not in e]
        outcome_items = {e.get("item") for e in shown_raw if "outcome" in e}
        decision_count = sum(1 for e in shown_raw if "decision" in e)
        if not a.summary:
            for e in shown:
                print(json.dumps(e))
        w, l, nS = count_ledger(shown)
        dupes = len(shown) - len({e.get("item") for e in shown})
        labeled = len(outcome_items & {e.get("item") for e in shown})
        print("ledger: %d entries shown, nS=%d w=%d l=%d dupes=%d labeled=%d decisions=%d"
              % (len(shown), nS, w, l, dupes, labeled, decision_count))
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
            seen = {e.get("item") for e in read_ledger() if "outcome" not in e and "decision" not in e}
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
        seen = {e.get("item") for e in read_ledger() if "outcome" not in e and "decision" not in e}
        if entry["item"] in seen:
            print('warn: duplicate item "%s" already recorded (counts may inflate)' % entry["item"])
        os.makedirs(os.path.dirname(LEDGER_FILE), exist_ok=True)
        with open(LEDGER_FILE, "a") as f:
            f.write(json.dumps(entry) + "\n")
        print("added: %s" % json.dumps(entry))
        return 0

    if a.ledger_outcome:
        evidence_items = {e.get("item") for e in read_ledger()
                          if "outcome" not in e and "decision" not in e}
        if a.entries is not None:
            for fname, fval in (("--item", a.item), ("--outcome", a.outcome),
                                ("--note", a.note), ("--artifact", a.artifact)):
                if fval is not None:
                    ap.error("--entries cannot combine with %s" % fname)
            try:
                items = json.loads(a.entries)
            except ValueError:
                ap.error("--entries: invalid JSON")
            if not isinstance(items, list):
                ap.error("--entries: must be a JSON array")
            records = []
            for i, el in enumerate(items):
                if not isinstance(el, dict):
                    ap.error("entries[%d]: must be an object" % i)
                item = el.get("item")
                if not isinstance(item, str) or not item:
                    ap.error("entries[%d]: item must be a non-empty string" % i)
                out = el.get("outcome")
                if out not in ("held", "regressed"):
                    ap.error("entries[%d]: outcome must be held|regressed" % i)
                note = el.get("note")
                if note is not None and not isinstance(note, str):
                    ap.error("entries[%d]: note must be a string or null" % i)
                art = el.get("artifact")
                if art is not None and not isinstance(art, str):
                    ap.error("entries[%d]: artifact must be a string or null" % i)
                records.append({
                    "ts": int(time.time()),
                    "item": item,
                    "outcome": out,
                    "note": note,
                    "artifact": os.path.abspath(os.path.expanduser(art)) if art else None,
                })
            for i, r in enumerate(records):
                if r["item"] not in evidence_items:
                    ap.error("entries[%d]: --ledger-outcome: item not found in ledger evidence (record it via --ledger-add first)" % i)
            os.makedirs(os.path.dirname(LEDGER_FILE), exist_ok=True)
            with open(LEDGER_FILE, "a") as f:
                for r in records:
                    f.write(json.dumps(r) + "\n")
            print("labeled: %d records" % len(records))
            return 0
        if a.item is None or a.outcome is None:
            ap.error("--item and --outcome are required with --ledger-outcome (or use --entries)")
        if a.item not in evidence_items:
            ap.error("--ledger-outcome: item not found in ledger evidence (record it via --ledger-add first)")
        record = {
            "ts": int(time.time()),
            "item": a.item,
            "outcome": a.outcome,
            "note": a.note,
            "artifact": os.path.abspath(os.path.expanduser(a.artifact)) if a.artifact else None,
        }
        os.makedirs(os.path.dirname(LEDGER_FILE), exist_ok=True)
        with open(LEDGER_FILE, "a") as f:
            f.write(json.dumps(record) + "\n")
        print("labeled: %s" % json.dumps(record))
        return 0

    if a.from_ledger:
        if a.target is None:
            ap.error("--target is required with --from-ledger")
        artifact = os.path.abspath(os.path.expanduser(a.artifact)) if a.artifact else None
        w, l, nS = count_ledger(read_ledger(), artifact=artifact, window=a.window)
        ok, reason, delta, p, rho = decide(w, l, nS, a.lam, a.alpha, a.tau)
        os.makedirs(os.path.dirname(LEDGER_FILE), exist_ok=True)
        with open(LEDGER_FILE, "a") as f:
            f.write(json.dumps({
                "ts": int(time.time()),
                "decision": "accept" if ok else "abstain",
                "target": os.path.abspath(os.path.expanduser(a.target)),
                "artifact": artifact,
                "w": w, "l": l, "nS": nS,
                "reason": reason,
            }) + "\n")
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

    if a.ledger_kpi:
        entries = read_ledger()
        if a.artifact is not None:
            artifact = os.path.abspath(os.path.expanduser(a.artifact))
            entries = [e for e in entries if e.get("artifact") in (artifact, None)]
        m = kpi_metrics(entries)
        E, L = m["evidence"], m["labeled"]
        cov = ("%.1f%% of %d" % (100.0 * L / E, E)) if E else "n/a of %d" % E
        print("kpi: evidence=%d labeled=%d (%s) decisions=%d accept=%d abstain=%d"
              % (E, L, cov, m["decisions"], m["accepts"], m["abstains"]))
        FW, LW = m["false_wins"], m["labeled_w"]
        rate = ("%.1f%%" % (100.0 * FW / LW)) if LW else "n/a"
        print("kpi: false_win_rate=%d/%d (%s) [w-side labels with outcome=regressed]" % (FW, LW, rate))
        print("kpi: post_accept_regressions=%d [regressed-labeled items on an accepted artifact after the ACCEPT decision]"
              % m["post_accept_regressions"])
        print("kpi: abstain_then_accept=%d [proxy false-reject: ACCEPT decided after an earlier ABSTAIN on the same artifact]"
              % m["abstain_then_accept"])
        if L < 5:
            print("warn: labeled=%d — rates unstable below 5 labeled items" % L)
        return 0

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
