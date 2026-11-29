#!/usr/bin/env python3
"""Plan, record and summarize repeated browser-control pairs (Python stdlib only)."""
import argparse
import hashlib
import json
import math
import re
import statistics
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
METRICS = ("wrong_actions", "tool_seconds", "model_tool_roundtrips", "tool_calls", "tool_errors", "wall_seconds")
COUNTS = {"wrong_actions", "model_tool_roundtrips", "tool_calls", "tool_errors"}
OUTCOMES = {"success", "failure", "blocked", "skipped"}
MODES = {"agent", "scripted", "manual"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write("\n")


def timestamp(value):
    require(nonempty(value), "timestamps must be ISO 8601 strings with a timezone")
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(parsed.tzinfo is not None, "timestamps require a timezone")
    return parsed


def load_tasks(path, include_public=False):
    tasks = read_json(path)
    require(isinstance(tasks, list) and tasks, "tasks must be a nonempty JSON array")
    if include_public:
        tasks += read_json(ROOT / "benchmarks/browser-control-2026-11-28/protocol.json")["publicTasks"]
    result = []
    for task in tasks:
        require(isinstance(task, dict), "task must be an object")
        task_id = task.get("id")
        require(isinstance(task_id, str) and re.fullmatch(r"[a-zA-Z0-9_-]+", task_id), "invalid task id")
        require(nonempty(task.get("prompt")), f"{task_id}: task prompt is required")
        url = task.get("url_template", task.get("urlTemplate", task.get("startUrl")))
        require(nonempty(url), f"{task_id}: task URL is required")
        result.append({"id": task_id, "prompt": task["prompt"], "url_template": url})
    require(len({task["id"] for task in result}) == len(result), "duplicate task ids")
    return result


def schedule(plan):
    runs = []
    for repeat in range(1, plan["repetitions"] + 1):
        for index, task in enumerate(plan["tasks"]):
            arms = plan["arms"] if (repeat + index) % 2 else list(reversed(plan["arms"]))
            pair_id = f"r{repeat:02d}-{task['id']}"
            for position, arm in enumerate(arms, 1):
                run_id = f"{plan['experiment_id']}-{pair_id}-{arm}"
                runs.append({"sequence": len(runs) + 1, "run_id": run_id,
                             "pair_id": pair_id, "repetition": repeat, "task_id": task["id"],
                             "arm": arm, "position": position,
                             "url": task["url_template"].replace("{runId}", run_id)})
    return runs


def make_plan(tasks, experiment_id, chrome_version, chrome_evidence, context,
              repetitions=3, arms=None, mode="agent", model=None, data_kind="measured"):
    plan = {"schema_version": 1, "data_kind": data_kind, "experiment_id": experiment_id,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "chrome_version": chrome_version, "chrome_version_evidence": chrome_evidence,
            "context": context, "repetitions": repetitions, "arms": arms or ["browserpilot", "official"],
            "measurement_mode": mode, "model": model, "tasks": tasks,
            "limits": {"wall_seconds": 120, "model_tool_roundtrips": 20},
            "reset_policy": "Fresh tab and task state for every run; same seed/profile/cache policy for both arms; never control concurrently.",
            "order_policy": "Alternate first arm by task and repetition; execute schedule sequentially.",
            "metrics_policy": "Sum complete browser-control invocation wall durations including wrappers; count failed calls. Wrong actions are wrong business submissions, not tool errors. Model roundtrips count model tool-call batches, never CLI calls."}
    # Validate fields before using them to construct ids or iterate the schedule.
    validate_plan(plan, check_schedule=False)
    plan["runs"] = schedule(plan)
    return plan


def validate_plan(plan, check_schedule=True):
    require(isinstance(plan, dict) and plan.get("schema_version") == 1, "unsupported plan schema")
    require(plan.get("data_kind") in {"measured", "synthetic-demo"}, "invalid data_kind")
    require(nonempty(plan.get("experiment_id")) and re.fullmatch(r"[a-zA-Z0-9_-]+", plan["experiment_id"]), "invalid experiment id")
    require(isinstance(plan.get("repetitions"), int) and not isinstance(plan["repetitions"], bool) and 2 <= plan["repetitions"] <= 20, "use 2–20 repetitions (default 3)")
    arms = plan.get("arms")
    require(isinstance(arms, list) and len(arms) == 2 and len(set(arms)) == 2, "exactly two distinct arms required")
    require(all(isinstance(arm, str) and re.fullmatch(r"[a-zA-Z0-9_-]+", arm) for arm in arms), "invalid arm id")
    require(nonempty(plan.get("chrome_version")) and re.fullmatch(r"\d+\.\d+\.\d+\.\d+", plan["chrome_version"]), "Chrome must be a full four-part version, not stable/latest")
    for field in ("chrome_version_evidence", "context"):
        require(nonempty(plan.get(field)), f"{field} is required")
    require(plan.get("measurement_mode") in MODES, "invalid measurement mode")
    require(plan["measurement_mode"] != "agent" or nonempty(plan.get("model")), "agent plans require an exact model/config description")
    tasks = plan.get("tasks")
    require(isinstance(tasks, list) and tasks, "tasks are required")
    for task in tasks:
        require(isinstance(task, dict) and nonempty(task.get("id")) and re.fullmatch(r"[a-zA-Z0-9_-]+", task["id"]), "invalid task id")
        require(nonempty(task.get("prompt")) and nonempty(task.get("url_template")), "task prompt and URL are required")
    require(len({task["id"] for task in tasks}) == len(tasks), "duplicate task ids")
    require(all(len(run["run_id"]) <= 80 for run in schedule(plan)), "run ids must fit the fixture's 80-character limit; shorten experiment/task/arm ids")
    if check_schedule:
        require(plan.get("runs") == schedule(plan), "schedule has changed or violates alternating paired order")


def plan_digest(plan):
    return hashlib.sha256(json.dumps(plan, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def template(plan, run_id):
    require(any(run["run_id"] == run_id for run in plan["runs"]), "unknown run_id")
    return {"run_id": run_id, "plan_sha256": plan_digest(plan), "data_kind": plan["data_kind"],
            "measurement_mode": plan["measurement_mode"], "model": plan["model"],
            "chrome_version": None, "chrome_version_evidence": None,
            "started_at": None, "finished_at": None, "outcome": None, "evidence": None,
            "metrics": dict.fromkeys(METRICS), "metric_sources": {},
            "unavailable": {metric: "Not collected; replace with a specific reason." for metric in METRICS}}


def read_records(path):
    path = Path(path)
    if not path.exists():
        return []
    records = []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if line.strip():
            try:
                records.append(json.loads(line))
            except ValueError as error:
                raise ValueError(f"{path}:{number}: {error}") from error
    return records


def validate_records(plan, records, complete=False):
    validate_plan(plan)
    require(len(records) <= len(plan["runs"]), "too many records")
    previous_end = None
    for index, record in enumerate(records):
        require(isinstance(record, dict), "each record must be an object")
        run = plan["runs"][index]
        label = run["run_id"]
        require(record.get("run_id") == label, f"expected next scheduled run {label}; duplicates/out-of-order records rejected")
        require(record.get("plan_sha256") == plan_digest(plan), f"{label}: record belongs to a different or modified plan")
        for field in ("data_kind", "measurement_mode", "model", "chrome_version"):
            require(record.get(field) == plan[field], f"{label}: {field} differs from plan")
        for field in ("chrome_version_evidence", "evidence"):
            require(nonempty(record.get(field)), f"{label}: {field} is required")
        start, end = timestamp(record.get("started_at")), timestamp(record.get("finished_at"))
        require(end >= start and (previous_end is None or start >= previous_end), f"{label}: overlapping/reversed execution timestamps")
        previous_end = end
        require(record.get("outcome") in OUTCOMES, f"{label}: invalid outcome")
        metrics, sources, missing = record.get("metrics"), record.get("metric_sources"), record.get("unavailable")
        require(isinstance(metrics, dict) and set(metrics) == set(METRICS), f"{label}: all six metrics must be present, including nulls")
        require(isinstance(sources, dict) and isinstance(missing, dict), f"{label}: source and unavailable maps are required")
        for name, value in metrics.items():
            if value is None:
                require(nonempty(missing.get(name)), f"{label}: explain unavailable {name}")
                require(name not in sources, f"{label}: null {name} cannot have a metric source")
            else:
                require(isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0, f"{label}: invalid {name}")
                require(name not in COUNTS or isinstance(value, int), f"{label}: {name} must be an integer")
                require(nonempty(sources.get(name)) and name not in missing, f"{label}: known {name} needs a source and no unavailable reason")
        require(plan["measurement_mode"] == "agent" or metrics["model_tool_roundtrips"] is None, f"{label}: scripted/manual execution cannot report model roundtrips")
        require(record["outcome"] != "skipped" or all(v is None for v in metrics.values()), f"{label}: skipped runs have no measured metrics")
        if metrics["tool_errors"] is not None and metrics["tool_calls"] is not None:
            require(metrics["tool_errors"] <= metrics["tool_calls"], f"{label}: tool errors exceed calls")
    if complete:
        require(len(records) == len(plan["runs"]), f"incomplete: {len(records)}/{len(plan['runs'])} records")


def stats(values, eligible):
    return {"known": len(values), "unavailable": eligible - len(values),
            "sum": sum(values) if values else None,
            "mean": statistics.mean(values) if values else None,
            "median": statistics.median(values) if values else None}


def summarize(plan, records):
    validate_records(plan, records)
    by_id = {record["run_id"]: record for record in records}
    output = {"data_kind": plan["data_kind"], "experiment_id": plan["experiment_id"],
              "chrome_version": plan["chrome_version"], "measurement_mode": plan["measurement_mode"],
              "planned": len(plan["runs"]), "recorded": len(records), "pending": len(plan["runs"]) - len(records),
              "denominator": "success / (success + failure + blocked); skipped and pending shown separately. Metric statistics include all attempted runs; nulls are never zero.",
              "paired_delta": f"{plan['arms'][1]} minus {plan['arms'][0]}; only pairs with both attempted and both metric values known; failures included; descriptive, not a significance test.",
              "tasks": []}
    for task in plan["tasks"]:
        row = {"task_id": task["id"], "arms": {}, "paired": {}}
        for arm in plan["arms"]:
            runs = [run for run in plan["runs"] if run["task_id"] == task["id"] and run["arm"] == arm]
            found = [by_id[run["run_id"]] for run in runs if run["run_id"] in by_id]
            counts = {outcome: sum(r["outcome"] == outcome for r in found) for outcome in sorted(OUTCOMES)}
            attempts = [record for record in found if record["outcome"] != "skipped"]
            row["arms"][arm] = {**counts, "attempted": len(attempts), "pending": len(runs) - len(found),
                                "success_rate": counts["success"] / len(attempts) if attempts else None,
                                "metrics": {name: stats([r["metrics"][name] for r in attempts if r["metrics"][name] is not None], len(attempts)) for name in METRICS}}
        pairs = []
        for repeat in range(1, plan["repetitions"] + 1):
            pair = [by_id.get(f"{plan['experiment_id']}-r{repeat:02d}-{task['id']}-{arm}") for arm in plan["arms"]]
            if all(record and record["outcome"] != "skipped" for record in pair):
                pairs.append(pair)
        row["paired"]["attempted_pairs"] = len(pairs)
        row["paired"]["success_disagreements"] = sum((a["outcome"] == "success") != (b["outcome"] == "success") for a, b in pairs)
        row["paired"]["metrics"] = {name: stats([b["metrics"][name] - a["metrics"][name] for a, b in pairs if a["metrics"][name] is not None and b["metrics"][name] is not None], len(pairs)) for name in METRICS}
        output["tasks"].append(row)
    return output


def demo(directory):
    directory = Path(directory)
    plan = make_plan([{"id": "example", "prompt": "Synthetic demo only; no browser was controlled.", "url_template": "about:blank"}],
                     "synthetic-demo", "100.0.0.0", "synthetic version, not a real browser", "Synthetic demonstration; not benchmark evidence.", mode="scripted", data_kind="synthetic-demo")
    records = []
    for index, run in enumerate(plan["runs"]):
        record = template(plan, run["run_id"])
        start = datetime(2000, 1, 1, tzinfo=timezone.utc) + timedelta(seconds=index * 10)
        record.update(chrome_version=plan["chrome_version"], chrome_version_evidence="Synthetic, no browser",
                      started_at=start.isoformat(), finished_at=(start + timedelta(seconds=5)).isoformat(),
                      outcome="failure" if index == 3 else "success", evidence="Synthetic outcome; not an observed result")
        for name, value in {"wrong_actions": int(index == 3), "tool_seconds": 1 + index / 10,
                            "tool_calls": 3, "tool_errors": int(index == 3), "wall_seconds": 5}.items():
            record["metrics"][name] = value
            record["metric_sources"][name] = "Synthetic demo generator"
            del record["unavailable"][name]
        record["unavailable"]["model_tool_roundtrips"] = "No model was used; deterministic script calls are not model roundtrips."
        records.append(record)
    validate_records(plan, records, complete=True)
    write_json(directory / "plan.json", plan)
    with (directory / "results.jsonl").open("x", encoding="utf-8") as stream:
        for record in records:
            stream.write(json.dumps(record) + "\n")
    write_json(directory / "summary.json", summarize(plan, records))
    print(f"SYNTHETIC DEMO ONLY: wrote {len(records)} records to {directory}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    create = commands.add_parser("plan", help="create an immutable repeated-pair schedule")
    create.add_argument("--out", required=True)
    create.add_argument("--id", required=True)
    create.add_argument("--tasks", required=True, help="JSON task array from the running fixture, or custom tasks")
    create.add_argument("--include-public", action="store_true", help="append the original MDN and GitHub tasks")
    create.add_argument("--chrome-version", required=True)
    create.add_argument("--chrome-evidence", required=True)
    create.add_argument("--context", required=True, help="host OS, tool builds, fixture revision/seed and profile/cache policy")
    create.add_argument("--repetitions", type=int, default=3)
    create.add_argument("--arms", nargs=2, default=["browserpilot", "official"])
    create.add_argument("--mode", choices=sorted(MODES), default="agent")
    create.add_argument("--model", help="exact model id and settings; required for agent mode")
    for command in ("template", "record", "validate", "summary"):
        sub = commands.add_parser(command)
        sub.add_argument("plan")
        if command == "template":
            sub.add_argument("run_id")
            sub.add_argument("--out", required=True)
        else:
            sub.add_argument("results", help="append-only JSONL file")
        if command == "record":
            sub.add_argument("input", help="completed template JSON")
        if command == "validate":
            sub.add_argument("--complete", action="store_true")
        if command == "summary":
            sub.add_argument("--out", help="new JSON file; otherwise stdout")
    commands.add_parser("demo", help="write explicitly synthetic demo artifacts").add_argument("directory")
    args = parser.parse_args(argv)
    try:
        if args.command == "plan":
            plan = make_plan(load_tasks(args.tasks, args.include_public), args.id, args.chrome_version, args.chrome_evidence,
                             args.context, args.repetitions, args.arms, args.mode, args.model)
            write_json(args.out, plan)
            print(f"Planned {len(plan['runs'])} runs; first: {plan['runs'][0]['run_id']}")
        elif args.command == "demo":
            demo(args.directory)
        else:
            plan = read_json(args.plan)
            validate_plan(plan)
            if args.command == "template":
                write_json(args.out, template(plan, args.run_id))
            else:
                records = read_records(args.results)
                if args.command == "record":
                    record = read_json(args.input)
                    validate_records(plan, records + [record])
                    Path(args.results).parent.mkdir(parents=True, exist_ok=True)
                    needs_newline = Path(args.results).exists() and Path(args.results).stat().st_size > 0 and not Path(args.results).read_bytes().endswith(b"\n")
                    with Path(args.results).open("a", encoding="utf-8") as stream:
                        if needs_newline:
                            stream.write("\n")
                        stream.write(json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n")
                    print(f"Recorded {record['run_id']} ({len(records) + 1}/{len(plan['runs'])})")
                elif args.command == "validate":
                    validate_records(plan, records, args.complete)
                    print(f"Valid: {len(records)}/{len(plan['runs'])} records; Chrome {plan['chrome_version']}; {plan['data_kind']}")
                else:
                    result = summarize(plan, records)
                    if args.out:
                        write_json(args.out, result)
                    else:
                        print(json.dumps(result, indent=2, ensure_ascii=False, allow_nan=False))
    except (ValueError, OSError, KeyError, TypeError) as error:
        parser.exit(2, f"error: {error}\n")


if __name__ == "__main__":
    main()
