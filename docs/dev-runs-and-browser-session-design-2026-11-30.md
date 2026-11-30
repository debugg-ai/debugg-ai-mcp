# Interactive browser session tool + saved Dev runs (design, 2026-11-30)

Owner: MCP coordinator. Peers: DebuggAI general lead 3f7f4c14 (backend verdict work, base stack 4350/4352, owns migration review). My verify stack: 4351-4359 only.

## 1. What exists (reusable)
- `services/localExecutor/opRunner.ts` (410 lines): real local Chrome via playwright-core. Ops: goto/back/reload/evaluate/click/fill/type/press/hover/select_option/check/scroll/wait_for_*/query/screenshot/content/new_page/switch_page. Already does: allowlist navigation guard on every hop, `{{cred:label}}` substitution + redaction of live secrets from every result, console/failed-request/dialog/popup/download events since last command, per-command deadline, error codes. This IS the Playwright-like driver; the session tool wraps it, no new browser code.
- `services/localBrowser.ts`: launch(), profile (`useProfile`), `DEBUGGAI_LOCAL_BROWSER` gate, allowlist resolution. `services/navigationGuard.ts`.
- `utils/credentialRef.ts` (6.2.12): resolve passwords locally from env/vault, never in transcript.
- `utils/gitContext.ts`, `services/projectContext.ts`, `utils/resolveProject.ts`: repo/branch/commit detection and project resolution.
- `handlers/localExecutorBridge.ts` + `session.ts`: cloud brain drives OpRunner step by step (one-shot). Reused for slice 2 optional "ask the brain" step.
- Backend (sentinal `backend/executors`): ExecutorSession / ExecutorCommand already persist every command of a cloud-driven local run, with project FK. Not usable as the Dev-run record: no branch/agent/commit, tied to the brain loop, counted with executions.
- Gap: nothing keeps a browser alive between MCP calls, and nothing summarizes a page compactly with stable refs.

## 2. Part 1: `browser_session` tool (one tool, `action` enum, like project/environment)
- `open {url?, browser:'local'|'remote'(later), allowedDomains, headless, viewport, useProfile, credentialRef?, ttlMs}` -> `{sessionId, view}`. Registry in-process (Map by id), idle TTL 10 min default, max 3 sessions, closed on MCP exit. Localhost needs no tunnel (local Chrome). Slice 2 is local only; cloud sessions are a later bead (needs backend long-lived ExecutorSession; not in this plan).
- `act {sessionId, steps:[{action, ref|selector, ...}]}` steps batch in one call (one round trip). Actions: navigate, click, type, fill, press, select, check, hover, scroll, wait_for {text|ref|url|ms}, screenshot, evaluate, back, reload. Stops at first failing step. Returns `view` after the last step.
- `observe {sessionId, screenshot?, fullText?}`; `close {sessionId}`; `list`.
- **view** (computed in the page by one injected script, 100-300 ms, zero server calls, zero credits): url, title, `elements[]` of interactive nodes `{ref:"e12", role, name, value, disabled, checked}` capped 150, viewport-first; `text` (visible text, capped 2 KB); `forms`; `console` + `failedRequests` since the last step; `changes` (elements added/removed/changed vs the last view, by ref); optional JPEG screenshot (inline + saved under ~/.debugg-ai/captures). Refs are stable within a session by (role, name, DOM path hash); a stale ref returns STALE_REF plus a fresh view.
- Secrets: `credentialRef` resolved locally into OpRunner `secrets`; agent types `{{cred:password}}`; values redacted in every view, log and saved step.
- Speed budget: step <1 s typical (Playwright direct), view build <300 ms. Server-side "describe this page" (LLM) stays an opt-in `observe {describe:true}` later, not on the hot path.

## 3. Part 2: Dev runs
**Recorder (MCP side)**: every `browser_session` close/TTL, every `check_app_in_browser` and `probe_page` call emits one DevRun to the backend (fire-and-forget, never blocks or fails the tool; queued on disk if the API is down). Fields: client_run_id (idempotency), project (resolved from repo), source (session|check_app|probe), agent (client name/version + `DEBUGGAI_AGENT_LABEL` if set), machine hostname, repo, branch, commit, dirty flag, account (API key owner, server-side), started/finished, target_url, target_kind (localhost|deployed), outcome (passed|failed|error|inconclusive|abandoned), summary, ordered steps.
**Step**: seq, action, target (ref + role/name + selector), args (secrets redacted, `{{cred:*}}` kept as placeholder, typed values into password-type inputs masked), ok, error code/message, url_after, duration_ms, console/network deltas, screenshot (uploaded media id).
**Backend** (new Django app `devruns` in sentinal, additive migration only, two tables `dev_run`, `dev_run_step`; no FK from existing tables; NOT Execution rows so verdict dashboards cannot count them):
- `POST /api/v1/dev-runs/` create (idempotent on client_run_id, accepts steps inline), `PATCH /dev-runs/{id}/` finish, `POST /dev-runs/{id}/steps/` append, `GET /dev-runs/?project=&branch=&agent=&outcome=&target_kind=`, `GET /dev-runs/{id}/`, `POST /dev-runs/{id}/promote/` -> creates E2eTest on the project from steps (slice 3), stores `promoted_test`.
- Redaction enforced server-side again (reject/mask password-like values, token regex).
- Screenshots: reuse the existing executor screenshot upload (signed URL) path.
**UI** (react-web-app, `functional-tests-shell.tsx` tabs Tests | Runs | Locked branches | **Dev**): list (time, outcome, branch, agent, account, localhost/deployed badge, step count, duration) with filters; row -> detail with ordered steps, per-step screenshot + console/network, run metadata, **Promote to test** button (disabled once promoted, shows link). Header note: "Local development runs. Not counted in production results."

## 4. Slices (each merged to staging, local stack + DebuggAI MCP verify first)
1. Backend devruns app + recorder for check_app_in_browser/probe_page + Dev tab list/detail. Dogfood: run a check in the QuinnAI repo, see it on localhost.
2. `browser_session` tool (open/act/observe/close, view builder, registry) + recording of its steps; unit tests with a fixture page, then live.
3. Promote to test (step sequence -> E2eTest), credential handling on promote (placeholders only).
MCP publishes batched (relay told before each publish; version left to CI).

## 5. Ownership proposal with 3f7f4c14
- Me: MCP repo; new `devruns` backend app + its tests; Dev tab components in a new `components/dev-runs/` dir plus the one-line tab registration in `functional-tests-shell.tsx`.
- 3f7f4c14: reviews the migration before it merges to staging; keeps all existing verdict/execution code, base stack 4350/4352 (I never rebuild it; I run my own on 4351-4359 or read its stack read-only); tells me if it touches `functional-tests-shell.tsx`/executors in a way that collides.
- Question for it: do check_app_in_browser runs that go through the backend as Executions (remote/local brain) need an `origin=dev` flag so verdict numbers exclude them? If yes, who adds it (I propose it, with its sign-off).

## 6. Risks
- Secrets in saved steps (mitigated: placeholders, double redaction, masked password inputs).
- Volume/storage of screenshots (cap 30 steps/run, JPEG q70, retention 30 days, configurable).
- Recording must never slow or break a tool call (async, bounded queue).
- Hosted HTTP MCP has no local machine: session tool is stdio-only; recording works on both.
- Migration collision with sentinal staging: additive, new app, announced to 3f7f4c14 before it is written.
- Agent identity is self-reported (client info), account is authoritative.
