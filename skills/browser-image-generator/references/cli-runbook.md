# CLI Runbook

## Tool Location

- **CLI binary**: `$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js`
- **Calling convention**: invoke with the absolute path — `node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" <args>`. Do not use `./bin/web-image.js`; cwd is rarely the skill repo root.
- **Global alias `web-image`**: not installed on this machine.

## Providers

| Provider | Status | URL |
|---|---|---|
| `chatgpt` | default | https://chatgpt.com/ |
| `gemini` | supported | https://gemini.google.com/image-gen |
| `flow` | supported | https://flow.google.com/ |

Switch with `--provider <name>` on `login`, `doctor`, and `gen`. `doctor --all-providers` reports every registered provider in one call.

## First-Run Login (auto-triggered by `gen`)

For agents driving this skill, the simplest path is just to call `gen`:

```bash
npm install
npm run bootstrap:skill
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" gen --provider chatgpt --prompt "..." --out ./outputs --json
```

If the user is not yet logged in for that provider, `gen` will:

1. open a dedicated Chrome window (brought to foreground)
2. print `[<Provider>] Login required.` to stderr
3. poll `detectLoginState` every 3 seconds for up to 5 minutes (configurable via `--login-timeout-ms`)
4. continue automatically once login is detected, no terminal interaction needed

> **Heads-up for agents**: stderr only flushes when the command exits, so the user sees nothing in the chat during the wait. Always say something like *"A Chrome window will pop up for ChatGPT — please complete login there; I'll detect it automatically"* before invoking `gen`.

Login state lives under `~/.web-image/profiles/<provider>/` and is reused by future `doctor` / `gen` calls automatically.

### Standalone `login` (optional)

If a user wants to log in without generating yet:

```bash
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" login --provider chatgpt   # or gemini / flow
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" doctor --provider flow --json
```

`login` opens the browser, polls until login is detected, and exits. No terminal Enter required.

## Generation & Batch Reuse

```bash
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" gen --prompt "..." --out /absolute/output/dir --json
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" gen --provider gemini --prompt "..." --out /abs/dir --json
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" gen --provider flow --project "Onboarding Hero Assets" --model nano-banana-3 --aspect-ratio 3:4 --count 4 --resolution 4k --prompt "..." --out /abs/dir --json
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" batch --provider flow --input /abs/jobs.json --json
```

### Batch Input Manifest (`--input <jobs.json>`)

Use `batch` whenever running 2+ prompts on the same provider so Chrome is launched once and reused across jobs:

```json
{
  "provider": "flow",
  "project": "Nextake Onboarding Candidates",
  "aspectRatio": "1:1",
  "count": 4,
  "resolution": "1k",
  "out": "/abs/base-out",
  "jobs": [
    { "id": "r5-1", "prompt": "...", "out": "/abs/out/r5-1" },
    { "id": "r5-2", "prompt": "...", "ref": "/abs/ref.jpg", "out": "/abs/out/r5-2" }
  ]
}
```

### Rate-Limit Control & Inspection

```bash
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" rate-limit status --all-providers --json
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" rate-limit reset --provider flow --json
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" gen --provider flow --prompt "..." --on-limit wait --max-wait-ms 1800000 --json
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" gen --provider flow --prompt "..." --reservation-id res_abc123 --json
```

Additional flags supported by `--provider flow`:

- `--project "<name>"` — reuse a Flow project by exact name or create & rename it (default: `CLI-AutoGen`)
- `--project-url "<url>"` — open a specific Flow project URL directly
- `--model, -m <name>` — `nano-banana-3` (default), `nano-banana-2.1` (Pro / 2 Lite were retired by Flow and now error out)
- `--aspect-ratio, -a <ratio>` — `3:4`, `9:16`, `16:9`, `1:1`, `2:3`, `3:2`, `4:3`, `4:5`, `5:4`, `21:9`, `4:1`, `8:1`, `1:4`, `1:8`
- `--count, -n <1-4>` — outputs per generation (default: `4`)
- `--resolution, -r <1k|2k|4k>` — `1k` (default, `=s0` fetch), `2k` (native 2K on nano-banana-3, `=s0` fetch of the original, no upscale), `4k` (per-image Flow upscale download, prompt re-checked in the editor first)
- `--thinking <low|mid|high>` — Flow 思考等级 (batch field `thinking`); omitted keeps Flow's current setting
- `--ref <path>` — attach a local reference image (repeatable)
- `--cdp-url <url>` — optional fallback to attach to an existing Chrome CDP endpoint instead of the dedicated profile

If the prompt already exists in a file, prefer reading the file and passing the real prompt instead of rewriting it.

Useful portability overrides:

```bash
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" doctor --runtime-dir /abs/runtime --json
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" doctor --chrome-path /abs/path/to/browser --json
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" doctor --provider chatgpt --site-profile /abs/path/to/chatgpt.json --json
```

## Success JSON

Typical `doctor --json` result (single provider):

```json
{
  "success": true,
  "provider": "chatgpt",
  "providerDisplayName": "ChatGPT",
  "runtimeRoot": "/Users/you/.web-image",
  "loggedIn": true,
  "readyForGeneration": true,
  "profileDir": "/Users/you/.web-image/profiles/chatgpt"
}
```

`doctor --all-providers --json`:

```json
{
  "success": true,
  "providers": [
    { "provider": "chatgpt", "loggedIn": true,  "readyForGeneration": true,  "profileDir": "..." },
    { "provider": "gemini",  "loggedIn": false, "readyForGeneration": false, "profileDir": "..." }
  ]
}
```

Typical `gen --json` result:

```json
{
  "success": true,
  "provider": "chatgpt",
  "outputDir": "/abs/path",
  "images": [
    {
      "path": "/abs/path/file.png",
      "captureMethod": "page-fetch"
    }
  ]
}
```

`captureMethod` is `page-download` for Gemini's full-size export path, `page-fetch` for ChatGPT's in-page fetch path, `flow-s0-fetch` for Google Flow 1K original fetch, and `flow-2k-upscale-download` / `flow-4k-upscale-download` for Google Flow 2K/4K upscaled exports.

## Rate-Limit & Circuit-Breaker Error Contracts

### `LOCAL_RATE_LIMITED` (exit code `42`)

Returned when waiting for the next safe window exceeds the inline cap (`180s` by default):

```json
{
  "success": false,
  "error": {
    "code": "LOCAL_RATE_LIMITED",
    "details": {
      "provider": "flow",
      "reason": "window_30m",
      "waitMs": 360000,
      "retryAfterSeconds": 360,
      "nextAllowedAt": "2026-12-05T15:20:00.000Z",
      "reservationId": "res_8f3a2c10",
      "resumeFromIndex": 2,
      "completedCount": 2,
      "totalJobs": 4
    }
  }
}
```

Resume cleanly once `retryAfterSeconds` elapses:
- With native scheduler: schedule wakeup in `retryAfterSeconds + 5` seconds and run `gen ... --reservation-id res_8f3a2c10` (or `batch --input /abs/jobs.json --start-index 2 --reservation-id res_8f3a2c10`).
- Without scheduler: pass `--on-limit wait --max-wait-ms 1800000`.

### `PROVIDER_RISK_BLOCKED` (exit code `43`)

Returned immediately when incremental page polling detects a new risk/anti-bot banner (without deleting or falsely triggering on historical tiles), or when `circuitBreaker.state === "OPEN"`. Stop immediately and notify the user with `error.details.screenshot`. Only after user verification:

```bash
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" rate-limit reset --provider flow --json
```

## Common Failure Patterns

### Profile lock

Symptom:

- Chrome reports the dedicated profile is already in use

Fix:

- close the old dedicated Chrome window for that provider, then rerun the same command

### Login required (LOGIN_TIMEOUT)

Symptom:

- `gen` returns `LOGIN_TIMEOUT` after waiting 5 min
- the dedicated Chrome window opened but the user did not complete login in time

Fix:

- rerun the same `gen` command — the popped Chrome window will appear again
- if the user needs more than 5 min, pass `--login-timeout-ms 600000` (10 min)
- if the user prefers to log in first without generating, run `node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" login --provider <name>` once

### Migrated from gemini-web-image (v0.x)

Symptom:

- `doctor --json` shows `legacyRuntimeRoot: "/Users/you/.gemini-web-image"`
- you do not want to log into Gemini again

Fix:

```bash
mv ~/.gemini-web-image/chrome-profile ~/.web-image/profiles/gemini
node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" doctor --provider gemini --json
```

### New machine setup

Symptom:

- repo cloned on another machine
- command exists but `doctor` fails or `loggedIn` is false

Fix:

- ensure Node 20+ is installed
- ensure a Chromium-based browser is installed
- rerun `npm install`
- rerun `npm run bootstrap:skill`
- run `node "$HOME/Code/18-My_Skills/05-gemini-web-image/bin/web-image.js" login --provider <name>` once per provider you plan to use

### Timeout

Symptom:

- generation finishes too slowly
- ChatGPT reply may have been text-only or rate-limited

Fix:

- retry once with a larger `--timeout-ms`
- inspect the failure screenshot path in the error JSON
- for ChatGPT: confirm the account has access to image generation (some periods are gated to Plus)

### DOM drift

Symptom:

- required page elements are not found

Fix:

- inspect `config/sites/<provider>.json` in the current repository
- update selectors there before touching core command logic
- ChatGPT selectors are first-pass best-guess; expect to refresh more often than Gemini's
