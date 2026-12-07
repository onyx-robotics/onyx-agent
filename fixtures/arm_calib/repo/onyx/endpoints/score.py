"""
The calibration endpoints' scorer. An experiment's metrics are the calibration's own numbers,
which experiment.py left in its record (`$ONYX_RECORD/metrics.json`), and, on the sim, its errors
against the sim arm's hidden truth. Only the site can compute those (the truth never leaves it),
so the sim arm's driver reports them with the run (`_onyx/run.json`, `numbers`) and they're taken
from there. Run as a job of its own after the run, from the commit the measurement is taken from.

    ONYX_RECORD=<the run's files> python3 onyx/endpoints/score.py
"""

import json
import os
import sys


def main() -> int:
    record = os.environ["ONYX_RECORD"]
    with open(os.path.join(record, "metrics.json")) as f:
        metrics = json.load(f)
    try:
        with open(os.path.join(record, "_onyx", "run.json")) as f:
            numbers = json.load(f).get("numbers") or {}
    except FileNotFoundError:
        numbers = {}
    metrics |= {k: v for k, v in numbers.items() if k.startswith("calib.")}
    print("METRICS " + json.dumps(metrics))
    return 0


if __name__ == "__main__":
    sys.exit(main())
