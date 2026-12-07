"""
The arm endpoints' scorer: an experiment's metrics are the times experiment.py measured and left
in its record (`$ONYX_RECORD/metrics.json`). Run as a job of its own after the run, from the
commit the measurement is taken from. What the arm's driver reports is information about the run
(`_onyx/run.json`), never a metric.

    ONYX_RECORD=<the run's files> python3 onyx/endpoints/score.py
"""

import json
import os
import sys


def main() -> int:
    record = os.environ["ONYX_RECORD"]
    with open(os.path.join(record, "metrics.json")) as f:
        metrics = json.load(f)
    print("METRICS " + json.dumps(metrics))
    return 0


if __name__ == "__main__":
    sys.exit(main())
