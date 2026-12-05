# AGENTS

If you are an AI agent opening this repository for the first time, treat this project as a skill-first GitHub repository.

## What This Repo Is

- User-facing artifact: the `jvever-browser-image-generator` skill
- Implementation layer: the repo-local `web-image` CLI
- Official distribution: GitHub repository checkout
- Officially supported platform: macOS
- Supported providers: `chatgpt` (default), `gemini`, `flow`

## First-Run Bootstrap

From the repository root, run:

```bash
npm install
npm run bootstrap:skill
```

The default command is:

```bash
node ./bin/web-image.js
```

`npm run install:local` is optional. Use it only when you explicitly want the global `web-image` alias on that machine.

## Expected Flow

1. Run bootstrap
2. Inspect the `doctor` result
3. **Tell the user** that a dedicated Chrome window will pop up if login is required (stderr is not visible to them mid-command)
4. Run `gen` directly — it auto-handles first-run login:

```bash
node ./bin/web-image.js gen --provider chatgpt --prompt "..." --out ./outputs --json
node ./bin/web-image.js batch --provider flow --input ./jobs.json --json
node ./bin/web-image.js rate-limit status --all-providers --json
```

If the user is logged out, the command will:
- pop a dedicated Chrome window (auto brought to foreground)
- print "Login required" to stderr and wait up to 5 minutes
- detect successful login automatically and continue

If the user wants to log in without generating yet, the standalone `login` command is also available:

```bash
node ./bin/web-image.js login --provider chatgpt   # or gemini
```

## Important Rules

- Default provider is `chatgpt`. If the user does not name a provider, do not pick another one silently.
- Do not reimplement browser automation outside the CLI unless you are fixing the CLI itself.
- Prefer the repo-local command over a global command.
- Use `doctor --json` (or `doctor --all-providers --json`) before assuming the environment is ready.
- On a new machine, assume login must be done again, separately for each provider.
- Each provider keeps its login state in its own profile under `~/.web-image/profiles/<provider>/` and rate-limit ledger under `~/.web-image/rate-limit/<provider>/`.
- Prefer `batch` over N separate `gen` calls on the same provider so Chrome launches once per batch.
- Exit code `42` (`LOCAL_RATE_LIMITED`) means proactive local throttling reserved a future slot (`retryAfterSeconds`, `reservationId`, optional `resumeFromIndex`) — schedule resume automatically. Exit code `43` (`PROVIDER_RISK_BLOCKED`) means real anti-bot/rate-limit text appeared and the circuit breaker is `OPEN` — stop and escalate to the user, never auto-bypass.
- `flow` enforces headed mode by default (`--headless` fails with `HEADLESS_BLOCKED` unless `--allow-headless` is passed explicitly).
- Do not describe Linux or Windows as fully supported; they are best-effort only.

## Migration Awareness

If you see `~/.gemini-web-image/` on the host, this is a v0.x runtime. To keep the existing Gemini login:

```bash
mkdir -p ~/.web-image/profiles
mv ~/.gemini-web-image/chrome-profile ~/.web-image/profiles/gemini
```

`doctor --json` will surface this as `legacyRuntimeRoot` with a `legacyHint` field.

## Where To Read Next

- `skills/browser-image-generator/SKILL.md`
- `skills/browser-image-generator/references/cli-runbook.md`
- `docs/PORTABILITY.md`
- `docs/MAINTAINING.md`
- `VISION.md` / `ROADMAP.md`
