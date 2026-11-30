# Dev runs + interactive browser sessions: delta on what exists (v2, 2026-11-30)

Supersedes v1 (new devruns tables). That code is parked on sentinal branch feat/devruns, not merging. Audit read from sentinal staging code (workflows, executors, surfers, browser_sessions) and the MCP.

## What exists
- Every MCP run (check_app_in_browser, probe_page, trigger_crawl, local remote-control) is already a `WorkflowExecution` (workflows/models.py:809) started by `POST /workflows/{uuid}/execute/` (views.py:615). `source=mcp` is set automatically (source_detection.py, MCP sends isMcpRequest). Steps = `NodeExecution` + `InterfaceCommand/InterfaceState`; screenshots (GenericImage), HAR, console log, recording on `BrowserSession`; evidence block (action_trace, screenshot, logins) in the execution serializer. project, environment, triggered_by, mode, context_data are on the row. Detail UI/API for a run exists.
- Remote control: `ExecutorSession/ExecutorCommand` (executors/), run linked by `context_data.executor_session_id`; cancel exists; **no pause/resume and no HTTP route to enqueue commands** (commands come only from the cloud brain). The compact page view (`Affordance` refs, `Controller.perceive`) is computed in the brain, not exposed.
- Gaps: no branch/commit/repo/machine/agent columns (only free context_data keys); executions list has no `source`/origin filter (filterset is status, mode); **no dashboard excludes source=mcp** (verdicts_read_model.py scope is company-wide), so MCP runs already pollute verdict numbers today; no promote-run-to-test path (E2eTestViewSet.create takes no execution); the Runs tab's /e2e-runs/ endpoint appears removed.

## Part 2 delta (smallest slice 1: tag + filter + Dev tab list, no migration)
1. MCP (this repo): add to every execute call `contextData.devRun = {origin:"mcp-dev", repo, branch, commit, dirty, machine, agent, targetKind}` from gitContext/hostname/client info. Pure addition; backend ignores unknown keys today.
2. sentinal workflows (additive, no migration): executions list accepts `origin=mcp-dev` (filter on `context_data__devRun__origin`) and `source=`, `branch=`; add devRun keys to LIST_CONTEXT_KEYS so the list returns them; exclude origin=mcp-dev from the verdict scope and default Validation/Runs lists (needs 3f7f4c14 review: this changes numbers). Optional later: index if the JSON filter is slow.
3. react-web-app: `Dev` tab in functional-tests-shell.tsx (validTabs, TabsTrigger, TabsContent) -> new `components/dev-runs/dev-runs-view.tsx` using workflow-executions-api with `origin=mcp-dev`; rows link to the EXISTING run detail. Filters: branch, agent, outcome, localhost vs deployed.
Files: MCP handlers/{testPageChanges,probePage,triggerCrawl}Handler.ts + one new utils/devRunContext.ts; sentinal workflows/api/views.py, execution_list_read_model.py, verdicts_read_model.py; react-web-app 3 files.

## Part 1 delta (slice 2): interactive session on the existing remote-control stack
Two options; need 3f7f4c14's view on the server side.
A (recommended v1, no backend dependency): `browser_session` tool (open/act/observe/close) drives the existing local OpRunner directly, with a client-side compact view (refs, text, console, failed requests, change delta). Sub-second, no credits. Recorded at close by ONE new additive endpoint `POST /workflows/executions/dev-record/` that writes a completed WorkflowExecution (source=mcp, devRun context) with one NodeExecution per step and screenshots as GenericImage: existing models, no new tables, shows in the Dev tab and run detail like any other run.
B (later, if wanted): server-side interactive: new routes to enqueue commands on an ExecutorSession and to return `Controller.perceive` output on demand (+ pause/resume flags on the session). Server-computed view and brain-grade understanding, but new API surface and per-step latency.

## Slice 3: promote to test
Needs a new service: create E2eTest from an execution (goal + ordered steps -> agent_task_description), optionally nullable `source_execution` FK on E2eTest (the only migration, additive, 3f7f4c14 reviews).

## Risks
- Excluding mcp-dev from verdicts changes dashboard numbers (intended, announce it).
- JSON-key filtering cost on a big table.
- devRun fields are self-reported; account = triggered_by.
- Secrets: steps already carry `{{cred:*}}` placeholders; dev-record must redact again server-side.
