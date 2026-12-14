"""
The smoke bench: times solver.count_primes against a fixed trial-division reference, after checking
it on known counts. Standard library only. Prints its log and leaves what it measured in
`$ONYX_OUT/measured.json`: it judges nothing, score.py does, from that file.

    python3 onyx/endpoints/bench.py
"""

import json
import os
import sys
import time

sys.path.insert(0, os.getcwd())

KNOWN = {0: 0, 2: 0, 3: 1, 10: 4, 100: 25, 1000: 168, 7919: 999, 7920: 1000, 20000: 2262}
N = 60_000
EXPECTED = 6057


def reference(n: int) -> int:
    count = 0
    for k in range(2, n):
        if all(k % d for d in range(2, int(k**0.5) + 1)):
            count += 1
    return count


def best_of(fn, n: int, runs: int = 3) -> float:
    best = float("inf")
    for _ in range(runs):
        t = time.perf_counter()
        fn(n)
        best = min(best, time.perf_counter() - t)
    return best


def leave(measured: dict) -> None:
    """What was measured, for the scorer (score.py): the run's record."""
    print("measured " + json.dumps(measured))
    if os.environ.get("ONYX_OUT"):
        with open(os.path.join(os.environ["ONYX_OUT"], "measured.json"), "w") as f:
            json.dump(measured, f)


def main() -> int:
    checks = {**KNOWN, N: EXPECTED}
    try:
        from solver import count_primes
    except Exception as e:
        print(f"solver.py doesn't import: {e!r}")
        leave({"valid": 0, "checks": len(checks)})
        return 0

    valid = 0
    for n, want in checks.items():
        try:
            got = count_primes(n)
        except Exception as e:
            print(f"count_primes({n}) raised {e!r}")
            continue
        if got == want:
            valid += 1
        else:
            print(f"count_primes({n}) = {got}, want {want}")
    print(f"valid on {valid} of {len(checks)} known counts")
    if valid < len(checks):
        leave({"valid": valid, "checks": len(checks)})
        return 0

    ref = best_of(reference, N)
    mine = best_of(count_primes, N)
    print(f"reference {ref * 1000:.1f} ms, solver {mine * 1000:.3f} ms")
    leave({"valid": valid, "checks": len(checks), "reference_s": ref, "solver_s": mine})
    return 0


if __name__ == "__main__":
    sys.exit(main())
