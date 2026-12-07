"""
The AlgoTune bench's scorer: an experiment's metrics are what bench.py's harness measured and left
in its record (`$ONYX_RECORD/measured.json`). Run as a job of its own after the run, from the
commit the measurement is taken from.

    ONYX_RECORD=<the run's files> python3 onyx/endpoints/score.py
"""

import json
import os
import sys


def main() -> int:
    record = os.environ["ONYX_RECORD"]
    with open(os.path.join(record, "measured.json")) as f:
        metrics = json.load(f)
    print("METRICS " + json.dumps(metrics))
    return 0


if __name__ == "__main__":
    sys.exit(main())
