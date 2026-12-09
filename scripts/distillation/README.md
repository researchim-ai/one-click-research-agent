# Local agent distillation pilot

This is an isolated developer training tool, not an application feature. It does not
replace the user's model, install an experimental inference backend, publish data,
or stop another training process.

The first pilot deliberately covers **tool protocol and simple file changes**.
Six training episodes edit flat JSON settings; four held-out episodes edit nested
inventory records. This is a pipeline smoke test, not evidence that research or
coding generalization improved. Expand to diverse project families and independent
end-to-end evaluations before releasing a model.

## Stages

1. `collect.mjs` starts the existing stock llama-server with a 35B-A3B teacher and
   runs the production headless agent. A loopback proxy records exact model inputs,
   active tool schemas, assistant outputs, reasoning and real tool interactions.
   An episode is accepted only when the agent reports completion and an independent
   comparison finds the exact requested JSON, including preserved unrelated fields.
2. `prepare.py` applies the **student's** chat template. Loss covers only the final
   teacher response in each example. User input, previous assistant messages and
   tool output are context only. Episode/family overlap across splits is rejected.
   Oversize examples are counted and skipped, never silently truncated.
3. `train.py` loads the pinned original BF16 Qwen3.5-9B text weights, checks for
   missing weights, and trains a rank-8 LoRA with a frozen base. It requires two
   otherwise free GPUs, gradient checkpointing and real planning/verification
   examples in the prepared data. It evaluates held-out teacher-response NLL before
   and after training and saves an adapter plus a receipt. NLL is **not** task success.
4. Independent agent evaluation and comparison after GGUF quantization are required
   before export or application integration. These are not automatically declared
   successful by this pilot.

## Reproduction

Use an isolated Python environment with compatible PyTorch/CUDA, Transformers 5,
PEFT, Accelerate and Safetensors. The executed environment versions and pinned base
revision are recorded under `.research/distillation/2026-12-08/`.

```bash
python scripts/distillation/download.py --root .research/distillation/2026-12-08

python3 scripts/distillation/pilot.py \
  --root .research/distillation/2026-12-08 \
  --binary /absolute/path/to/stock/llama-server \
  --teacher /absolute/path/to/35B-A3B.gguf
```

The downloader saves the pinned checkpoint to `ROOT/base-model` and records its
revision, expected shard sizes and SHA256 values in `ROOT/base-lock.json`. The
pilot verifies the hashes before training. Use `--resume` to reuse an already
verified teacher collection after a resource/download interruption.
The pilot waits for free GPU memory; it never terminates another process. Dataset
collection outputs must be fresh directories. Receipts and checkpoints are not
silently overwritten. Follow `ROOT/pilot-status.json` and stage logs.

```bash
python3 -m unittest discover -s scripts/distillation -p 'test_*.py' -v
```

## Stronger run

`strong_run.py --root ROOT/strong-v2` collects diverse verified coding and local
evidence episodes, trains rank-16 BF16 LoRA for **two complete epochs** with
four-example, token-weighted gradient accumulation, linear decay and
periodic adapter checkpoints. The time budget is 90 minutes of training; a partial
run is explicitly marked partial and is not promoted as a completed training run.
It requires the installed, numerically checked `fla-core` training kernel and two
free GPUs. `causal-conv1d` can accelerate the convolution as well. These packages
change only the private Python environment, not llama.cpp or the driver.

The richer suite has ledger arithmetic, interval unions, grouped reductions, deep
patches and a **synthetic local-evidence exercise**. This last exercise measures
source reading/quotation and acknowledging conflicting observations; it is not a
live web-research evaluation. Public tests and project gates are immutable; the
independent verifier runs additional tests and hidden examples. Training episodes
can receive counterexamples and repair failures. Rejected actions are retained as
context but are excluded from supervised targets.

The original run froze four projects in rolling windows and semantic version
selection before training. Those results have now been inspected, so these
families are **development evaluation**, not an untouched final test for subsequent
experiments. They remain excluded from training and receive no hidden
counterexample feedback. Compare task completion and independent checks, not only
validation loss. The earlier CSV development fixture is not a blind test once
ledger behavior is included in training.

```bash
python3 scripts/distillation/strong_run.py --root ROOT/strong-v2 \
  --binary /absolute/path/to/stock/llama-server \
  --teacher /absolute/path/to/35B-A3B.gguf \
  --student /absolute/path/to/Qwen3.5-9B-UD-Q3_K_XL.gguf
```

`ROOT` must contain the private `venv`, pinned `base-model`, and official matching
llama.cpp converter under `llama-converter-b13026`. First-run setup in this workspace
used Transformers 5.24.1, PEFT 0.22.0, PyTorch 2.7.0, fla-core 0.6.1 and
causal-conv1d 1.7.0. No automatic application-model replacement is performed.

### Audited recipe and local LR calibration

The stronger trainer now explicitly adapts all decoder linear modules **and
`lm_head`**. PEFT's `all-linear` shortcut alone omits the output head. Alpha is
fixed at 32 across candidate ranks, dropout is zero, and vanilla A/B initialization
is used. AdamW settings are explicit: betas=(0.9,0.95), eps=1e-12, no weight decay,
no gradient clipping. These are reference settings to calibrate, not a claim that
they are universally optimal.

Before a full run, identical initial adapter weights, examples, input/target-token
budgets, optimizer settings and seeds are used to compare 3e-5, 1e-4, 3e-4 and
1e-3. Selection uses held-out validation only. The selected short-run rate is
scaled by `(full_input_tokens / sweep_input_tokens)^(-1/4)` as a starting estimate
for the longer run. A boundary winner is reported; the grid does not establish a
global optimum. Blind tasks are not used to select LR.

Recipe references: [LoRA Without Regret](https://thinkingmachines.ai/blog/lora/),
[LR guidance](https://tinker-docs.thinkingmachines.ai/tinker/learning-rate-guidance/),
[AdamW settings](https://tinker-docs.thinkingmachines.ai/tinker/optimizers/).

`test_lora_recipe.py` checks selected-token loss and every adapter gradient against
standard PEFT forward on a small CPU Qwen3.5 configuration. This checks training
math; it is not an agent-quality benchmark. Separate GPU checks compare optimized
attention/convolution forward and backward results with their reference functions.

## Trajectory collection v3

The completed stronger pilot reduced validation NLL but did not improve blind
agent task success. Its 214 fitted turns came from only 19 independent episodes;
this is not a sufficiently diverse agent-training corpus. Do not treat the old
`strong_run.py` small-suite recipe as an established training recommendation.

The collector now records full initial and correction histories, generation
settings, fixture/engine/backend hashes and capture phases. Hidden checker feedback
is **off by default**. `--repair-feedback train` permits it only for training;
validation and blind tests never receive it. A repair using hidden counterexamples
is labeled explicitly and is not an example of autonomous discovery.

`assessTrajectory` separates mechanically checked clean completions from recovery
and rejected episodes. It checks final verification, workflow coverage and ordering,
ambiguous reused tool IDs, premature finishes and failed observations. A failed
test execution followed by a real repair is useful recovery; it is not equivalent
to a malformed tool call. Earlier completion claims rejected by the runtime are
never supervised just because the episode eventually succeeded. These checks do
not establish semantic quality or test adequacy.

`curate.mjs` defaults to `clean_verified`; recovery must be requested separately.
It rejects blind data, oracle-assisted validation and undocumented legacy captures
(unless `--allow-legacy` is explicitly used for retrospective analysis). Raw data
is retained. Legacy repair fragments are restored from recorded initial history,
not rewritten into invented expert actions.

```bash
node scripts/distillation/curate.mjs --source ROOT/teacher \
  --output ROOT/clean --category clean_verified
node scripts/distillation/curate.mjs --source ROOT/teacher \
  --output ROOT/recovery --category recovery
```

For **student-state corrections**, freeze a training-only manifest, run the student
and let the teacher continue genuinely failed student states in the same workspace:

```bash
python3 scripts/distillation/collect_corrections.py \
  --root ROOT/new-corrections --cases /absolute/path/to/training-only-suite.json \
  --binary /absolute/path/to/stock/llama-server \
  --student /absolute/path/to/Qwen3.5-9B-UD-Q3_K_XL.gguf \
  --teacher /absolute/path/to/35B-A3B.gguf
```

The pre-teacher files and session are archived. Only teacher correction actions get
loss; student mistakes stay in context. Infrastructure failures are not training
errors; already successful student cases are skipped. The current implementation
supports coding fixtures with immutable public tests. This is a local collection
mechanism, not a complete on-policy optimization algorithm or a performance claim.

The next substantive corpus should contain varied real multi-file work, complete
test/documentation/final-answer behavior, and evidence-to-implementation tasks.
Balance clean and recovery data by **independent episodes and task families**, not
by raw turn count. Freeze a separate development task set for checkpoint selection
using completion and independent correctness, plus an untouched final test set.
Once test failures inform a new recipe, that test set becomes development data;
do not repeatedly call it an untouched blind evaluation. More epochs or lower NLL
alone cannot certify better agent behavior.

## Research-backed next experiment (2026-12-08)

The closest reference is [Harness-Zero](https://arxiv.org/html/2609.24974v1):
Qwen3.5-9B LoRA learns from steps accepted or replaced **before execution** in
the deployed action space. Its reported reference settings are rank/alpha 32/32,
batch 8, two epochs, peak LR 2e-4, 5% warmup and a 65,536-token limit. Domain
adapters were trained separately; this is not evidence for one universal adapter
or the optimal settings for our GPUs. The paper also reports harmful interventions
by a weaker reviewer. Qualify the local reviewer before scaling collection.

`collect.mjs --review-url http://127.0.0.1:PORT` implements a training-only review
boundary: the student proposes, a local reviewer passes or replaces, and only the
accepted response reaches the real engine/tools. Private drafts and review context
stay outside student-visible examples. Replacement reasoning is masked in SFT.
This is **reviewed-trajectory SFT**, not token-level on-policy KL distillation.
`qualify_review.py` compares ordinary and reviewed student runs on training fixtures
and waits for both GPUs to be free; it does not train a model.

Other applicable evidence:

- [AgentTuning](https://arxiv.org/html/2310.12823v2) supports reward-filtered diverse
  trajectories plus general instruction retention. Its selected data ratio was
  calibrated on Llama 2, not a universal ratio for Qwen3.5.
- [Agent-FLAN](https://aclanthology.org/2024.findings-acl.557/) distinguishes format
  learning and agent reasoning, and addresses spurious agent/tool behavior with
  constructed negative cases. Include direct answers and genuinely missing tools.
- [FireAct](https://arxiv.org/abs/2310.05915) supports diverse task/method trajectories;
  copying one repeated coding template does not reproduce that recipe.
- [Thinking Machines OPD](https://thinkingmachines.ai/blog/on-policy-distillation/)
  scores student-generated tokens with a teacher. This requires a different loss
  and scoring path, not simply resuming failed sessions and applying ordinary SFT.
- [TRL DistillationTrainer](https://huggingface.co/docs/trl/en/distillation_trainer)
  supports multi-turn environments and PEFT, with tool observations masked. Its
  current head-adapter restrictions and tokenizer requirements must be checked
  before replacing our tested local trainer.
- [QwenPaw-Flash-9B](https://huggingface.co/agentscope-ai/QwenPaw-Flash-9B) is a
  concrete Qwen3.5-derived model whose authors describe training on their own agent
  environment. Their claims are not our independent evaluation in this harness.

For our next run, freeze the deployed tools, prompts, reasoning mode, observation
limits and completion protocol. Qualify a small diverse set first; scale only
after obtaining verified complete demonstrations. Mix ordinary abilities using a
development-calibrated ratio, and compare checkpoints by actual task completion,
code/evidence correctness, excess tool calls and retention. Treat rank 32 / LR
1e-4–2e-4 as candidates, not a proven optimum. Long-context training on two 24 GB
GPUs needs a measured memory check. Preparation now rejects a whole episode if
one of its supervised turns exceeds the context limit, avoiding missing middle
actions or a missing completion. `--oversize-policy turn` preserves the old behavior
only for explicit reproduction.

## Audited collection and fixed candidate

Each proxy request owns its episode capture and abort signal. A timeout closes
that scope, aborts upstream work and discards late callbacks rather than assigning
them to the next task. Receipts record `captureIsolation=request_scoped_v1`.
The reviewer uses a private JSON PASS/REPLACE envelope (`private_json_v2`): its
comments and reasoning do not reach the student as task observations. Old unsafe
captures are rejected by the curator. Malformed tool responses retain their raw
request and SSE for diagnosis and never enter supervised data.

`collect_teacher.py` collects on GPU 1 after a quiet/free-memory interval. It
supports an explicit `--split train|validation`, curates accepted episodes and
reruns `audit_dataset.py` against their current artifacts. It does not train.
`make_project_cases.py` supplies synthetic local-source, multi-file coding and
ordinary no-tool tasks. These do not establish live web-research performance.
The production CLI's `--context-limit 16384` keeps the effective student budget
through repeated server calibration, even if a teacher physically allocates 32K.

`run_candidate.py` coordinates one fixed candidate: wait for a specified
collection, collect separate validation, curate raw receipts, audit, tokenize,
verify the pinned base's SHA256, wait for both GPUs, train, export and compare
stock Q3 with/without the adapter. Example:

```bash
python3 scripts/distillation/run_candidate.py \
  --root /absolute/path/to/fresh-candidate \
  --assets /absolute/path/to/pinned-base-and-venv \
  --binary /absolute/path/to/stock/llama-server \
  --teacher /absolute/path/to/35B-A3B.gguf \
  --student /absolute/path/to/Qwen3.5-9B-UD-Q3_K_XL.gguf \
  --source /absolute/path/to/completed/raw-collection \
  --validation-suite /absolute/path/to/validation-only-suite.json \
  --evaluation-suite /absolute/path/to/test-only-suite.json
```

Repeat `--source` to combine audited collections; `--wait-collection DIR` waits for
an active collector's status receipt. Evaluation inputs are copied before training.
The current candidate is rank/alpha 32/32, fixed LR 1e-4, accumulation 8, warmup
5%, two epochs and 16K context. This is a **small development experiment**, not an
established optimum. It refuses fewer than 40 fitted turns, fewer than three
training families, insufficient validation, split leakage or disk exhaustion;
these minimums do not imply sufficient data for a useful general agent.

The fixed candidate bypasses the earlier NLL-based LR sweep. Training saves LoRA
tensors, including head adapters, without duplicating the frozen output head in
every checkpoint. A small actual PEFT save/reload test verifies this behavior.
Matched agent evaluation requires identical engine, backend, collector, context,
seed and fixture hashes. A full comparison is written to `evaluation.json`; no
automatic model replacement follows even when its task count improves.

Collection also exposed two harness failures that should not be learned around:
early context compression clipped a freshly read source before the model could
use it, and display-only command descriptions prevented verification from
recognizing identical reruns. The runtime now preserves the latest tool exchange
in first-tier compression and refreshes all registered assertions against the
latest matching execution at `verify_task`. Commands, directories and timeouts
still distinguish executions; a failed rerun invalidates success. Assertions and
mandatory project gates are never silently removed. Regression tests exercise a
16K source read and two actual command executions with separate output criteria.
