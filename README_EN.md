<div align="center">

<img src="build/icons/icon.svg" width="64" alt="One-Click Research Agent logo">

# One-Click Research Agent

**A local agent that takes a question through research, code, experiments, and verification.**

Windows · Linux · macOS · Local models · Open source

[Download](https://github.com/researchim-ai/one-click-research-agent/releases) · [Русский](README.md) · [Capabilities](#what-you-can-delegate) · [Build from source](#for-developers)

Version **0.1.15** · [Apache 2.0](LICENSE)

</div>

![Agent view: task, conversation, and research results](docs/images/workspace-agent.png)

One-Click Research Agent is a desktop application for local LLMs served through `llama.cpp`. It researches topics, reads documents, works with projects, writes code, runs commands, and checks results. Inference requires no cloud AI API or paid subscription.

Research can lead to implementation: investigate approaches, formulate a hypothesis, test it, implement a solution, and check whether it meets the original objective.

## What you can delegate

- **Investigate a topic.** Find papers and web sources, read available full texts, compare findings, and produce a report with citations and limitations.
- **Work on a project.** Explore code, fix a bug, make changes, inspect diffs, and run verification commands.
- **Test an idea.** Record a hypothesis and success criterion, run a managed job, collect logs and metrics, compare alternatives, and decide what to implement.
- **Explore your data.** Read PDFs, text documents, CSV, and JSONL; search project materials and retain findings for later tasks.

Example tasks:

> Investigate local document-search approaches. Choose one for my project, implement it, and evaluate it on a separate set of queries. Save the comparison and explain the limitations.

> Find new reinforcement learning papers from a specified month. Read their full texts, select the 12 most relevant sources, and write a review with evidence for the key findings.

## Two workspace views

The **Agent / Editor** switch changes how you view the current task while preserving the conversation and execution state.

**Agent** puts conversation, tasks, and results first. Files, tool details, and execution history open when needed.

**Editor** places the file tree, code, changes, and terminal alongside the agent. Use it to inspect what the agent read or changed.

![Editor view: project files, code, and conversation](docs/images/workspace-editor.png)

Tool actions appear as compact entries. Expand one to inspect its arguments, output, or errors, or open the execution panel. While the agent runs, **Enter** sends a message for the next step. **Shift + Enter** inserts a new line. To queue a separate task, use **Ctrl + Enter** or the menu beside the send button.

![Compact tool actions and execution details](docs/images/tool-activity.png)

## Research with evidence

Deep research is a managed process:

1. **Plan.** Define the main question, subquestions, and review checkpoints. Approve or revise the plan before proceeding.
2. **Discover and screen.** Search permitted indexes and assess relevance, source type, and the requested date range.
3. **Read.** Retrieve HTML/PDF and available open-access versions. Abstract-only access is recorded separately and never counted as a full-text read.
4. **Collect evidence.** Link claims to sources and plan items; check quotations against saved source text.
5. **Check and repair.** Address specific gaps. Under strict quality policy, checks are not automatically weakened: unresolved blockers must be disclosed.
6. **Report.** Produce a summary, key findings, source reviews, synthesis by section, and limitations. The completed report opens in the workspace.

Structural and quotation-provenance checks help catch errors; they do not prove the scientific truth of every conclusion. Findings must distinguish observations from interpretation and disclose insufficient evidence.

![Report from an actual local reinforcement learning research run](docs/images/research-report.png)

Available discovery tools include **arXiv, OpenAlex, Semantic Scholar, Crossref, PubMed, bioRxiv, Hugging Face Papers**, and web search through **SearXNG**. Research settings can restrict the allowed sources. The runtime enforces search-tool restrictions and strict date windows; the agent must not widen your dates just to meet a source count.

Each run stores its materials under `.research/<date>_<topic>/`: `plan.md`, `corpus.jsonl`, `fulltext/`, `evidence.jsonl`, `quality-gates.json`, `report.md`, and run state. Editorial review notes are stored separately. Past research is available in the library.

## Projects, rules, and execution control

- **Multiple projects.** Each workspace has its own chats, instructions, and artifacts. Runs can execute concurrently in different projects; throughput depends on shared local-model resources.
- **Project instructions.** Add `AGENTS.md` to the project root; the compatible `AGENT.md` spelling is also supported. View and edit rules from the interface.
- **Mandatory checks.** `.agent/project.json` defines denied tools, required approvals, and completion gates. Command checks use actual execution results and track changes to specified input files.
- **Managed jobs.** Run long commands with logs, metrics, monitoring, and cancellation. A successful tool call and a completed task are tracked separately.
- **Project memory.** Findings and corrections remain available for later tasks. These are working records with provenance, not automatically verified facts.

Details: [commands and mandatory checks](docs/COMMAND_EXECUTION_AND_GATES.md) · [tools, jobs, memory, and browser](docs/AGENT_CAPABILITIES.md). These technical guides are currently in Russian.

## Installation

Download the appropriate file from [Releases](https://github.com/researchim-ai/one-click-research-agent/releases). Available assets depend on successful builds for that release.

- **Windows x64 (Intel and AMD)** — Setup EXE or Portable EXE. Portable extracts the app on the first launch of each build and reuses those files on later launches.
- **Linux x64 (Intel and AMD)** — AppImage or a DEB package for Debian and Ubuntu.
- **macOS 13 or later (Apple Silicon)** — DMG.

If needed, make the Linux AppImage executable:

```bash
chmod +x one-click-research-agent-0.1.15-x86_64.AppImage
./one-click-research-agent-0.1.15-x86_64.AppImage
```

### First launch

1. Check the selected model. **Web search** is enabled on fresh installs. Turn it off before launch if you don't need it.
2. Click **Launch agent**. The app installs `llama-server` if missing, prepares enabled local search with its own Python, downloads missing weights and starts the server. Updates to an existing engine use a separate button.
3. Click **Open project** in chat or in the title bar. An empty folder works too. The arrow beside the button opens recent projects.
4. Send an ordinary task in chat or create a managed research run with **Research…**.

![Current model and local runtime setup screen](docs/images/setup-current.png)

### Models and memory

First setup defaults to **Qwen4-35B-A3B UD-Q3_K_XL**. The catalog includes **Qwen4-35B-A3B** and **Qwen3.8-27B** in several GGUF quantizations. Automatic selection targets a **128K context** and picks a smaller window when available memory is limited. You can also choose the model and context manually. After startup, the app checks that the model responds.

The planner accounts for free VRAM and RAM, including partial weight placement in RAM. It counts shared memory on Apple Silicon only once and treats unknown Vulkan memory types as a single pool. Actual speed and usable context depend on hardware and workload.

On laptops with 14–16 GiB of RAM and one dedicated 8–12 GiB NVIDIA GPU using CUDA, the app offers Qwen4-35B-A3B UD-Q3_K_XL with automatic SSD paging. It checks free memory at launch. For example, with 6 GiB free on an 8 GiB card and 5 GiB of available RAM, automatic fitting targets about 768 MiB of headroom for the desktop and runtime overhead for windows up to 128K. This assumes automatic microbatch sizing and speculative decoding off. If document processing is slow, close unused apps and try a 16K window for short tasks.

For **Qwen4-35B-A3B on CUDA**, enable **Save GPU memory · SSD / NVMe** during setup or in model settings, even if the weights fit on the GPU. The server targets approximately 6.25 GiB of VRAM across the selected GPUs. Actual usage can exceed this target depending on context and tensor placement. Store the GGUF on an SSD for faster access. The files stay on their original drive, and the OS may cache pages in RAM. Responses may be slower. With this option off, automatic placement can still use disk-backed loading when memory is limited.

**Context reuse.** In chat, coding and experiments, newly discovered tools go at the end of the list. With context above 32K, the agent also keeps recent task snapshots in memory for the current run. It drops these copies first under context pressure. In automatic deep research above 32K, local tool descriptions stay stable across reading, evidence collection and some verification steps. The engine checks each action against current permissions.

For automatic Qwen3.8-27B and Qwen4-35B-A3B launches without speculative decoding, the app sets minimum checkpoint spacing to 1,024 tokens and a limit of eight checkpoints per slot when llama-server supports both options. This applies to single and multiple GPUs, including SSD mode. Savings depend on shared prefix length and available memory.

**Automatic performance tuning** measures ordinary requests after warmup. If a session provides at least five suitable samples and processing is slow, the next normal launch may try a smaller GPU microbatch or fewer CPU threads. The trial session may be slower. The app keeps the new setting only if estimated time for a typical request drops by at least 8% and neither prompt processing nor generation loses more than 10% of its speed.

Local profiles store only numerical rates and token counts. Calibration does not restart the server or send extra requests. Setting a manual microbatch or enabling speculative decoding disables calibration.

### Web search without Docker

SearXNG supports three deployment options:

- **Managed Python without Docker.** The app downloads a private Python through a pinned `uv` and creates a search environment in its data directory. No manual Python installation is needed; system Python and project environments are left unchanged.
- **Docker.** A managed local SearXNG instance if Docker is already installed.
- **Custom URL.** An existing SearXNG instance with its JSON API enabled.

Initial installation needs internet access. The bundled search server listens only on `127.0.0.1`. Results depend on upstream search engines and their restrictions. Scholarly indexes have their own tools and do not require SearXNG.

## What stays local

Inference runs locally. Chats, working files, evidence, and reports are stored on your computer; generation does not require sending them to a cloud LLM provider.

**Web search and source retrieval use the internet:** queries reach the selected search services, and pages are fetched from external sites. Downloading models, the runtime, and the search environment also requires network access. Commands and browser actions may contact external services as part of the task.

Standard mode is for trusted projects. The agent can automatically edit files and run project scripts, tests and training with your user permissions. For unfamiliar code, select Strict mode in agent settings to approve each shell command and changes through file tools.

## For developers

Requires **Node.js 22.12+**; CI uses **24.23.0**. Building native dependencies may require Python and your platform's compiler tools.

```bash
npm ci
npm run dev
```

Checks and packaging:

```bash
npm test
npm run build
npm run release:check

# Package the target platform on an appropriate host
npm run package:linux -- --publish never
npm run package:win -- --publish never
npm run package:mac -- --publish never
```

### Run the engine without the UI

Use the same production engine from the CLI with an already running `llama-server`:

```bash
npm run engine -- --workspace /path/to/project \
  --prompt-file /path/to/task.txt \
  --api-url http://127.0.0.1:18763 \
  --output /path/to/results
```

The run saves its result, events, and session. File-tool writes require `--allow-file-writes`; shell commands are disabled by default. `--allow-project-commands` permits only project verification commands; `--allow-commands` permits arbitrary shell commands. Authorized shell commands can themselves modify files with the process's permissions.

For web research, add `--allow-web-search` to authorize the configured search backend, defaulting to private SearXNG without API keys. Without this flag the CLI disables general SearXNG web search even when configured. The first request may install private Python/SearXNG; the production engine releases its owned search service when the run finishes.

Additional checks: `npm run check:electron`, `npm run check:browser`, and `npm run check:native-search`. The latter two test an actual browser and local-search installation. Search validation needs network access; browser validation on Linux needs a graphical session or Xvfb.

To check search inside real Electron, run `npm run check:native-search -- --electron --root .research/search-desktop-check`. It installs private Python/SearXNG and verifies the JSON API, shutdown, and restart without a model or GPU. Use a new empty directory for a cold installation. On headless Linux, prefix the command with `xvfb-run -a`. This check gates Windows release builds; platform checks can also run via Actions → Engine compatibility → Run workflow without creating a release. Wine can provide an additional compatibility check, but cannot replace testing Windows system proxies, certificates, and antivirus behavior on Windows itself.

Add `--live-query "SearXNG official documentation"` for a real external query, or `--tool-query "SearXNG official documentation"` to exercise the agent's production tool and its separate process. Results and engine failures are recorded in `native-search-check.json` under the selected root. These checks require no API key; external results depend on providers and network access. Windows CI also exercises Cyrillic characters and spaces in the installation path, operation without Git, and CA loading with TLS verification enabled.

## Documentation and contributions

- [Architecture and project map](docs/PROJECT_MAP.md)
- [Agent capabilities and tool limitations](docs/AGENT_CAPABILITIES.md)
- [Command execution and mandatory checks](docs/COMMAND_EXECUTION_AND_GATES.md)
- [Release process](docs/RELEASING.md)
- [Report a bug or suggest an improvement](https://github.com/researchim-ai/one-click-research-agent/issues)

The project is evolving. Bug reports should include the OS, application and runtime versions, model, quantization, and reproduction steps. Remove personal data and secrets before sharing logs.

Screenshots show version 0.1.13 components in Russian; the app also supports English. Research views use saved results from a real local run. Code and command views use a demonstration project. [Screenshot details](docs/images/README.md).

### Live research validation

Start llama-server locally. Run `npm run eval:research -- http://127.0.0.1:7863 131072` with its address and actual context size. Append any subset of `cache weather posttraining hyper jepa` to select cases. Each run uses a separate workspace and real arXiv and OpenAlex requests. The harness approves only the initial test plan, checks the report, citations and file-open event, then confirms that a discussion turn leaves the research files unchanged. A preliminary report fails the completion check. Review the conclusions separately.

Set `OCA_TEST_RESOURCES` to the unpacked application's resources directory to exercise the packaged Electron worker and reload the saved session between turns. This does not open a window. Use `npm run eval:research -- --check RUN_DIRECTORY posttraining` to audit saved results without inference.
