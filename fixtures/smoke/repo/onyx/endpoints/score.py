"""
The smoke bench's scorer: turns what bench.py measured (`$ONYX_RECORD/measured.json`) into the
metrics. Run as a job of its own after the run, from the commit the measurement is taken from.

    ONYX_RECORD=<the run's files> python3 onyx/endpoints/score.py
"""

import json
import os
import sys


def main() -> int:
    with open(os.path.join(os.environ["ONYX_RECORD"], "measured.json")) as f:
        m = json.load(f)
    fraction = m["valid"] / m["checks"]
    # a speedup counts only when every count is right
    timed = fraction == 1 and "solver_s" in m
    speedup = m["reference_s"] / max(m["solver_s"], 1e-9) if timed else 0.0
    print(f"valid on {m['valid']} of {m['checks']} known counts, speedup {speedup:.2f}x")
    print("METRICS " + json.dumps({"smoke.valid_fraction": fraction, "smoke.speedup": speedup}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
