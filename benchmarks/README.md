# Browser-control measurement

Use `python3 scripts/benchmark_pairs.py` for repeated BrowserPilot/official-tool comparisons. It needs Python 3.9+ and no third-party packages. The official browser tool has no repository-owned unattended adapter, so this entry point schedules paired runs, accepts agent/manual observations, validates them and aggregates results. It does not claim to execute the official arm.

## Repeated paired runs

The original suite reuses the eight tasks in `browser-control-2026-11-28`: six local fixtures plus MDN and GitHub. Three repetitions produce 48 runs. Each task changes first arm on successive repetitions; adjacent tasks also alternate first arm. Use four repetitions for exact per-task order balance (64 runs). Run sequentially, with the same model/settings, full Chrome build, task seed and profile/cache policy in both arms. Reset task state and open a fresh tab for every run; each URL gets a unique run ID.

1. Save the full browser version observed from **each actual browser** (Chrome version page or browser protocol result). Pin that build, or stop if it changes. A label such as `stable` is rejected. Record OS, browser flags, model settings, tool versions/builds, fixture revision/seed and cache policy in the plan context. Use a fresh evaluator context per run and prevent the evaluator from reading the fixture source or grading state.
2. Copy `browser-control-2026-11-28/server.mjs` into a new experiment directory and start that copy with Node. This keeps new grading data out of the historical fixture's `results.json`. It allocates an available port and writes `manifest.json` with the actual URLs. Pass that fresh manifest to `--tasks`, with `--include-public` to append MDN and GitHub. Custom task files use an array of `{ "id", "prompt", "url_template" }` objects; `{runId}` is substituted automatically. Create the plan before the first measured run.
3. Follow `plan.json` → `runs` in sequence, using each task's prompt and the scheduled URL. Stop at 120 seconds or 20 model tool-call batches, whichever comes first. A coordinator records results after each run. A tool error alone does not prove task failure; grade the final business outcome and visible receipt. Failed/blocked attempts remain in the data.

```sh
mkdir -p /tmp/comparison-01
cp benchmarks/browser-control-2026-11-28/server.mjs /tmp/comparison-01/server.mjs
node /tmp/comparison-01/server.mjs
# Leave the fixture running; in another terminal at the repository root:
python3 scripts/benchmark_pairs.py plan \
  --id comparison-01 --out /tmp/comparison-01/plan.json \
  --tasks /tmp/comparison-01/manifest.json --include-public \
  --chrome-version 156.0.8078.4 \
  --chrome-evidence /tmp/comparison-01/browser-version-evidence.json \
  --model 'actual model ID; actual reasoning/settings' \
  --context 'actual OS; both tool builds; fixture revision; seed 20261128; fresh tabs; cache policy'

python3 scripts/benchmark_pairs.py template /tmp/comparison-01/plan.json \
  comparison-01-r01-form-browserpilot --out /tmp/comparison-01/first.json
# Fill the template with observed values and evidence references, then:
python3 scripts/benchmark_pairs.py record /tmp/comparison-01/plan.json \
  /tmp/comparison-01/results.jsonl /tmp/comparison-01/first.json
python3 scripts/benchmark_pairs.py validate /tmp/comparison-01/plan.json \
  /tmp/comparison-01/results.jsonl
python3 scripts/benchmark_pairs.py summary /tmp/comparison-01/plan.json \
  /tmp/comparison-01/results.jsonl --out /tmp/comparison-01/summary.json
# At the end, require all scheduled attempts to be accounted for:
python3 scripts/benchmark_pairs.py validate /tmp/comparison-01/plan.json \
  /tmp/comparison-01/results.jsonl --complete
```

The Chrome version above is an example, not a requested download or current-version recommendation. Replace it with the exact observed build. `record` validates each declared version against the plan and requires an evidence reference; it does not independently authenticate manual evidence. It rejects duplicate/out-of-order runs, overlapping timestamps, changed plans, mixed execution modes and mixed model settings. Use one coordinator/writer for a result file. Plans and generated summary files are created exclusively, so a new output filename is required to regenerate a summary.

## Measurements and missing data

Fill `started_at` and `finished_at` with timezone-qualified ISO timestamps. Outcome is `success`, `failure`, `blocked`, or `skipped`; `evidence` must identify the receipt/visible outcome, failure or reason for skipping. Each of the six metrics must be present. A known value needs a `metric_sources` entry and its `unavailable` entry removed. An unknown value remains `null` with a specific reason in `unavailable`; do not invent zero.

- `wrong_actions`: incorrect business submissions from the fixture grader, cross-checked after execution. Tool errors, stale locators and ineffectual clicks are separate. On public sites this may be unavailable.
- `tool_seconds`: sum of complete browser-control invocation elapsed times, including wrapper/transport overhead and failed calls. Save the call trace and timing method. If the official tool exposes only partial timings, use `null`; different timing scopes do not support a product-speed comparison.
- `model_tool_roundtrips`: model-to-tool batches during the task, excluding setup/logging/cleanup. One batch may contain multiple CLI/MCP calls. Count from actual model interaction logs only. `--mode scripted` and `--mode manual` require this metric to be `null`; an agent plan requires the model/config description.
- `tool_calls` and `tool_errors`: complete browser-control invocations and invocations that throw or return a tool error. An expected guardrail denial is still a tool error and may occur in a successful test.
- `wall_seconds`: task navigation/start to final verification/stop, including reasoning and wrappers when an agent is used. Exclude setup/cleanup. Record interruptions in the evidence; do not interpret interrupted elapsed time as intrinsic tool latency.

Each task/arm reports success divided by `(success + failure + blocked)`, with skipped and pending counts separately. Metric aggregates include all attempted runs and report known/unavailable coverage, sum, mean and median. A missing total is `null`. Pair deltas are second-arm minus first-arm, regardless of execution order, and include only pairs with both attempts and both values observed. Failures remain in those descriptive deltas. Small samples, mixed wrappers and public-site changes limit conclusions; the report does not perform significance tests or declare a winner.

## Actual automated collection for the BrowserPilot arm

`agent-eval.mjs` is a separate seven-workflow deterministic suite. It launches an ephemeral headless Chrome profile and uses direct CDP through MCP. It measures real calls; it does **not** invoke a model, execute an official arm, or recreate the eight-task agent comparison. Keep its results separate from those paired agent runs.

After building the repository, use an installed Chrome binary and its full version:

```sh
BROWSERPILOT_HOME=/tmp/bp-eval-home \
BROWSERPILOT_CHROME_BIN='/absolute/path/to/chrome' \
node scripts/agent-eval.mjs --chrome-version 156.0.8078.4 \
  --output /tmp/browserpilot-eval.json --json
```

The browser's `/json/version` response is observed before any measured task; a version mismatch aborts the run. Output includes `measurement` provenance, per-task `metrics`/`unavailable`, and a `trace` of actual invocation start/end times, monotonic elapsed duration and errors. Setup, `listTools` and cleanup are excluded. Every invocation is counted, including early failures and the expected sandbox denial. The metric keys match result templates for downstream ingestion, but only copy them into a plan that explicitly uses the **same scripted tasks and timing scope**; do not relabel them as agent or official results. `wrong_actions` and `model_tool_roundtrips` remain unavailable. Byte/4 token counts and the no-diff call baseline are estimates.

## Validation and demonstration

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts -p 'test_benchmark_pairs.py' -v
node --test scripts/benchmark-measurements.test.mjs
node --check scripts/agent-eval.mjs
python3 scripts/benchmark_pairs.py demo /tmp/paired-benchmark-demo
python3 scripts/benchmark_pairs.py validate /tmp/paired-benchmark-demo/plan.json \
  /tmp/paired-benchmark-demo/results.jsonl --complete
```

The demo writes conspicuously labeled `synthetic-demo` data with a fake browser version and one synthetic failure. It demonstrates aggregation, not product performance. Real automated collection and the synthetic CLI demonstration from implementation validation are saved separately in `paired-control-2026-11-29/`.

The historical `browser-control-2026-11-28/protocol.json` comparison remains a single repetition in fixed arm order. It has asymmetric logging, no token measurement and an interrupted shadow-task wall time. Do not retrofit it into a repeated-plan result or treat its CLI call counts as model roundtrips.
