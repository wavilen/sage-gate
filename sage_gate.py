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
    a = ap.parse_args(argv)

    if a.check:
        return selfcheck()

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
