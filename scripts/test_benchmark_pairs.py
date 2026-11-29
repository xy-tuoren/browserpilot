import json
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

import benchmark_pairs as bench


class PairedBenchmarkTests(unittest.TestCase):
    def setUp(self):
        self.plan = bench.make_plan(
            [{"id": task, "prompt": "Complete the task and verify receipt.", "url_template": "http://localhost/?run={runId}"} for task in ("form", "frames")],
            "test", "156.0.8078.4", "browser-version.json", "Test host, fixed fixture seed, fresh tabs", mode="agent", model="test-model/settings")

    def record(self, index, outcome="success"):
        record = bench.template(self.plan, self.plan["runs"][index]["run_id"])
        start = datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(seconds=index * 10)
        record.update(chrome_version=self.plan["chrome_version"], chrome_version_evidence="version.json",
                      started_at=start.isoformat(), finished_at=(start + timedelta(seconds=2)).isoformat(),
                      outcome=outcome, evidence="accepted receipt and visible UI")
        return record

    def set_metric(self, record, name, value):
        record["metrics"][name] = value
        record["metric_sources"][name] = "trace.jsonl"
        record["unavailable"].pop(name, None)

    def test_alternates_each_task_across_repetitions_and_pairs_are_adjacent(self):
        self.assertEqual(len(self.plan["runs"]), 12)
        self.assertEqual([r["arm"] for r in self.plan["runs"] if r["task_id"] == "form"],
                         ["browserpilot", "official", "official", "browserpilot", "browserpilot", "official"])
        for a, b in zip(self.plan["runs"][::2], self.plan["runs"][1::2]):
            self.assertEqual(a["pair_id"], b["pair_id"])
            self.assertNotEqual(a["arm"], b["arm"])
            self.assertNotEqual(a["url"], b["url"])

    def test_original_task_manifest_with_public_tasks_has_all_eight(self):
        self.assertEqual([t["id"] for t in bench.load_tasks(bench.ROOT / "benchmarks/browser-control-2026-11-28/manifest.json", True)], ["form", "shadow", "frames", "virtual", "canvas", "remount", "mdn", "github"])

    def test_rejects_changed_chrome_build_or_unpinned_version(self):
        record = self.record(0)
        record["chrome_version"] = "156.0.8078.5"
        with self.assertRaisesRegex(ValueError, "chrome_version differs"):
            bench.validate_records(self.plan, [record])
        self.plan["chrome_version"] = "stable"
        with self.assertRaisesRegex(ValueError, "four-part"):
            bench.validate_plan(self.plan)

    def test_rejects_duplicates_out_of_order_and_overlapping_runs(self):
        for records in ([self.record(1)], [self.record(0), self.record(0)]):
            with self.assertRaisesRegex(ValueError, "next scheduled"):
                bench.validate_records(self.plan, records)
        records = [self.record(0), self.record(1)]
        records[1]["started_at"] = records[0]["started_at"]
        with self.assertRaisesRegex(ValueError, "overlapping"):
            bench.validate_records(self.plan, records)

    def test_plan_changes_invalidate_existing_results(self):
        record = self.record(0)
        self.plan["context"] = "different host"
        with self.assertRaisesRegex(ValueError, "modified plan"):
            bench.validate_records(self.plan, [record])

    def test_requires_sources_for_known_metrics_and_reasons_for_unknown(self):
        record = self.record(0)
        del record["unavailable"]["wrong_actions"]
        with self.assertRaisesRegex(ValueError, "explain unavailable wrong_actions"):
            bench.validate_records(self.plan, [record])
        record = self.record(0)
        record["metrics"]["wrong_actions"] = 0
        with self.assertRaisesRegex(ValueError, "needs a source"):
            bench.validate_records(self.plan, [record])

    def test_scripted_calls_never_count_as_model_roundtrips(self):
        for mode in ("scripted", "manual"):
            self.plan["measurement_mode"] = mode
            self.plan["model"] = None
            record = self.record(0)
            self.set_metric(record, "tool_calls", 9)
            bench.validate_records(self.plan, [record])
            self.set_metric(record, "model_tool_roundtrips", 9)
            with self.assertRaisesRegex(ValueError, "cannot report model roundtrips"):
                bench.validate_records(self.plan, [record])

    def test_invalid_metrics_rejected(self):
        for name, value in (("tool_seconds", float("nan")), ("tool_seconds", -1),
                            ("wrong_actions", 1.5), ("wrong_actions", True)):
            record = self.record(0)
            self.set_metric(record, name, value)
            with self.assertRaises(ValueError):
                bench.validate_records(self.plan, [record])
        record = self.record(0)
        self.set_metric(record, "tool_calls", 1)
        self.set_metric(record, "tool_errors", 2)
        with self.assertRaisesRegex(ValueError, "errors exceed calls"):
            bench.validate_records(self.plan, [record])

    def test_attempt_denominators_and_missing_coverage(self):
        records = [self.record(0), self.record(1, "blocked"), self.record(2, "skipped"), self.record(3, "failure")]
        self.set_metric(records[0], "wrong_actions", 0)
        self.set_metric(records[0], "tool_seconds", 2)
        summary = bench.summarize(self.plan, records)
        self.assertEqual(summary["pending"], 8)
        form, frames = summary["tasks"]
        self.assertEqual(form["arms"]["browserpilot"]["success_rate"], 1)
        self.assertEqual(form["arms"]["official"]["success_rate"], 0)
        self.assertIsNone(form["arms"]["official"]["metrics"]["wrong_actions"]["sum"])
        self.assertEqual(form["arms"]["official"]["metrics"]["wrong_actions"]["unavailable"], 1)
        self.assertEqual(form["paired"]["metrics"]["tool_seconds"]["known"], 0)
        self.assertEqual(form["paired"]["success_disagreements"], 1)
        self.assertEqual(frames["arms"]["official"]["skipped"], 1)
        self.assertIsNone(frames["arms"]["official"]["success_rate"])

    def test_paired_deltas_use_arm_identity_not_execution_order(self):
        records = [self.record(index) for index in range(len(self.plan["runs"]))]
        for record, run in zip(records, self.plan["runs"]):
            self.set_metric(record, "tool_seconds", 2 if run["arm"] == "browserpilot" else 5)
        summary = bench.summarize(self.plan, records)
        for task in summary["tasks"]:
            self.assertEqual(task["paired"]["metrics"]["tool_seconds"]["known"], 3)
            self.assertEqual(task["paired"]["metrics"]["tool_seconds"]["mean"], 3)

    def test_complete_does_not_silently_accept_pending_runs(self):
        with self.assertRaisesRegex(ValueError, "incomplete"):
            bench.validate_records(self.plan, [self.record(0)], complete=True)

    def test_cli_demo_and_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            script = str(Path(bench.__file__))
            result = subprocess.run([sys.executable, script, "demo", directory], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("SYNTHETIC DEMO ONLY", result.stdout)
            result = subprocess.run([sys.executable, script, "validate", f"{directory}/plan.json", f"{directory}/results.jsonl", "--complete"], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            summary = json.loads(Path(directory, "summary.json").read_text())
            self.assertEqual(summary["data_kind"], "synthetic-demo")
            self.assertEqual(summary["pending"], 0)
            self.assertIsNone(summary["tasks"][0]["arms"]["browserpilot"]["metrics"]["model_tool_roundtrips"]["mean"])

    def test_cli_record_preserves_jsonl_without_a_trailing_newline(self):
        with tempfile.TemporaryDirectory() as directory:
            plan_path = Path(directory, "plan.json")
            records_path = Path(directory, "results.jsonl")
            input_path = Path(directory, "input.json")
            bench.write_json(plan_path, self.plan)
            records_path.write_text(json.dumps(self.record(0)))
            bench.write_json(input_path, self.record(1))
            result = subprocess.run([sys.executable, str(Path(bench.__file__)), "record", str(plan_path), str(records_path), str(input_path)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            records = bench.read_records(records_path)
            self.assertEqual(len(records), 2)
            bench.validate_records(self.plan, records)

    def test_cli_plan_defaults_to_three_repetitions_with_explicit_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            plan_path = Path(directory, "plan.json")
            result = subprocess.run([
                sys.executable, str(Path(bench.__file__)), "plan", "--out", str(plan_path), "--id", "cli-smoke",
                "--tasks", str(bench.ROOT / "benchmarks/browser-control-2026-11-28/manifest.json"), "--include-public",
                "--chrome-version", "156.0.8078.4", "--chrome-evidence", "test-version.json", "--mode", "manual",
                "--context", "Unit test of plan creation only; no browser runs performed",
            ], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            plan = bench.read_json(plan_path)
            self.assertEqual(plan["repetitions"], 3)
            self.assertEqual(len(plan["runs"]), 48)
            bench.validate_plan(plan)


if __name__ == "__main__":
    unittest.main()
