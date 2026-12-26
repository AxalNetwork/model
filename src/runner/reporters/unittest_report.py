"""Runs unittest discovery and writes the same JSON report as node-reporter.mjs."""
import json
import os
import sys
import unittest

out, root, pattern = sys.argv[1:4]
sys.path.insert(0, root)
rows = []


class Result(unittest.TestResult):
    def _row(self, test, outcome, kind=None):
        module, _, name = test.id().partition(".")
        path = os.path.join(root, *module.split(".")) + ".py"
        rows.append({"file": path, "name": name.split("."), "suite": False, "outcome": outcome, "kind": kind})

    def addSuccess(self, test):
        self._row(test, "passed")

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self._row(test, "failed", "assertion")

    def addError(self, test, err):
        super().addError(test, err)
        self._row(test, "failed", "error")

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        self._row(test, "skipped")

    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self._row(test, "todo")

    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test)
        self._row(test, "failed", "error")


result = Result()
unittest.defaultTestLoader.discover(root, pattern=pattern, top_level_dir=root).run(result)
bad = sum(r["outcome"] == "failed" for r in rows)
with open(out, "w", encoding="utf-8") as f:
    counts = {"tests": len(rows), "passed": sum(r["outcome"] == "passed" for r in rows), "suites": 0}
    json.dump({"format": "axal.tests/2", "rows": rows, "files": [{"file": pattern, **counts}], "summary": counts}, f)
sys.exit(1 if bad else 0)
