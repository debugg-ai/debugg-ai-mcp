# `browser_session` usage guide

Drive a real Chrome on your own machine step by step, like Playwright, while the DebuggAI servers
describe the page for you. The session stays open between calls, so multi-step flows (log in, create a
record, check the result) happen in one browser with state kept. Stdio MCP only: the browser runs
locally. `localhost` needs no tunnel.

## The loop

1. `open` returns a `sessionId`.
2. `observe` returns the server-computed view: visible text plus interactive elements with stable `ref`s.
3. `act` runs up to 20 steps using those refs (or CSS `selector`s). It stops at the first failing step and
   returns a small delta: URL change, new console errors, failed requests.
4. Repeat 2-3. `close` when done. Sessions idle out after 10 minutes (`idleTimeoutMs`: 10s to 1h).

```jsonc
{"action":"open","url":"http://localhost:3000/login","allowedDomains":["localhost"]}
// -> {"sessionId":"s_1"}
{"action":"observe","sessionId":"s_1"}
// -> text + elements, e.g. ref "e3" = email input, "e4" = password input, "e5" = Sign in button
{"action":"act","sessionId":"s_1","steps":[
  {"action":"fill","ref":"e3","text":"dev@local.test"},
  {"action":"fill","ref":"e4","text":"{{cred:password}}"},
  {"action":"click","ref":"e5"},
  {"action":"wait_for","forUrl":"/dashboard"}
]}
{"action":"close","sessionId":"s_1"}
```

Step actions: `navigate click dblclick type fill press select check uncheck hover scroll wait_for screenshot
evaluate back reload`. `scroll` takes `direction` and `amount`. `wait_for` takes `forText`, `forUrl` or `ms`.

Use `observe` with `fast:true` for cheap local facts only (no server call), and `screenshot:true` /
`fullPage:true` when you need an image.

## Logging in without leaking the password

Pass `credentialRef` on `open` (`env:NAME` or `simpli:<vault-env>/<KEY>`). It is resolved locally. Type it
with the text `{{cred:password}}`; the secret never enters the transcript or logs.

## Signed-in sessions

| Option | What it uses | When |
|---|---|---|
| (default) | fresh, empty profile | public pages, or you log in inside the session |
| `useProfile: true` | MCP-owned persistent profile at `~/.debugg-ai/chrome-profile` | sign in once with `headless:false`, reuse later |
| `userChrome: "Default"` | throwaway COPY of your real Chrome profile | pages you are already signed into |

`userChrome` is opt-in and only for when you explicitly want it. Token refresh is refused inside the copy: sites that rotate refresh tokens (e.g. DebuggAI) would otherwise invalidate the login in your real browser when the copy refreshed. The copy works until its access token expires, then it is simply signed out; your real browser is not affected by that refresh. That guard does not cover every site: **a session used from a second browser can be ended by the site, signing out your real browser too** (Google does this). Do not use `userChrome` on Google accounts or any account you cannot afford to be signed out of. Saved passwords and Chrome's own account tokens are never copied, and leftover copies from a killed run are removed at the next start.  It copies login state (cookies, local
storage, preferences; no caches or extensions) into a private temp directory, launches Chrome on the
copy, and deletes it afterwards. The real profile is only read, never opened (Chrome locks a running
profile). It needs `allowedDomains`, and the run record carries only the profile name, not its contents.
The value is the directory name (`Default`, `Profile 1`) or the profile's display name. Also accepted by
`probe_page` and `check_app_in_browser` with `browser:"local"`.

## Safety rails

- Navigation is limited to `allowedDomains` (the opened URL's host plus localhost); off-list top-level
  navigations, including redirect hops, are blocked.
- Profile sessions require `allowedDomains`.

## What gets recorded

On `close`, the session is saved as a **Dev run** in your DebuggAI project (one step per action, with
screenshots), visible in the project's Dev tab and excluded from verdict numbers. If recording fails, the
`close` result says so instead of hiding it. A Dev run can be promoted to a saved test from the dashboard.

## Troubleshooting

- *A fill "succeeds" but the field is empty*: the app re-rendered or redirected after load and wiped it
  (seen on sign-in pages that bounce through a return URL). `wait_for` `ms` or `forText` until the page
  settles, then fill, and confirm with an `evaluate` of the input's value.

- *No `playwright-core`/Chrome found*: install Chrome or set `DEBUGGAI_CHROME_PATH`; `playwright-core` is an
  optional dependency.
- *A step failed*: the call stops there. `observe` again; refs can change after navigation.
- *Session gone*: it idled out; `list` shows live sessions, then `open` a new one.
