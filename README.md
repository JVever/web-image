# web-image

A GitHub-distributed multi-provider browser image generation skill. Generate images by reusing **your already logged-in browser session** for **Google Flow**, **ChatGPT**, and **Gemini** — no API keys, no API bills.

> Formerly `gemini-web-image` — the GitHub repository was renamed to `web-image` on 2026-09-25 (old URLs auto-redirect; issues, stars, and clone history preserved). Internal package, CLI command, environment variables, and skill name are provider-agnostic (`web-image`, `WEB_IMAGE_*`, `jvever-web-image`). v0.x → v1.0 is a breaking change; see [Migrating from v0.x](#migrating-from-v0x).

## What this is

- **Skill name:** `jvever-browser-image-generator`
- **CLI:** `web-image` (repo-local; optional global alias)
- **Providers:** `chatgpt` (default), `gemini`, `flow` (Google Flow: Nano Banana 3 / 2.1, 14 aspect ratios, 1–4 outputs defaulting to 4, reference images, project-based organization, 1K/2K/4K downloads)
- **Official platform:** macOS (other platforms best-effort)
- **Distribution:** GitHub repository checkout

This repository is a skill-first project. The CLI is its implementation layer — it drives a dedicated Chrome profile per provider, reuses the persistent login state, and returns structured JSON suitable for AI agents and shell scripts.

## Quick start

```bash
git clone https://github.com/JVever/web-image.git
cd web-image
npm install
npm run bootstrap:skill
```

After bootstrap, you can call `gen` directly — it auto-handles first-run login:

```bash
node ./bin/web-image.js doctor --json
node ./bin/web-image.js gen --prompt "a cinematic travel poster" --out ./outputs --json
```

On first run, if you are not logged in to the chosen provider, `gen` opens a dedicated Chrome window (brought to foreground), waits up to 5 minutes for you to log in (configurable via `--login-timeout-ms`), and continues automatically once login is detected. No separate `login` command is needed for normal use, though it is still available:

```bash
node ./bin/web-image.js login --provider chatgpt
```

## Provider selection

The default provider is **ChatGPT**. Switch any time:

```bash
node ./bin/web-image.js gen --provider gemini --prompt "..." --out ./outputs --json
node ./bin/web-image.js doctor --all-providers --json
```

| Provider | URL | Notes |
|---|---|---|
| `chatgpt` (default) | https://chatgpt.com/ | Image generation availability may depend on your account tier (Plus, Team, etc.). The site profile picks one of 10 semantically equivalent prompt wrappers at random (e.g. `Please generate a single image: …`, `Create one image based on the following description: …`) to reliably trigger image output without repeating identical phrasing across calls. |
| `gemini` | https://gemini.google.com/image-gen | Full-size download path is preferred (up to 2816 × 1536). |
| `flow` | https://flow.google.com/ | Google Flow direct generation mode: defaults to `nano-banana-3` and 4 outputs (`--count 1..4`), supports `--project` (reuse by name or auto-create/rename), `--aspect-ratio` (all 14 ratios), `--ref` (repeatable), and `--resolution 1k\|2k\|4k` (Nano Banana 3 generates 2K natively and `2k` saves that original; 4K is Flow's download-time upscale), and `--thinking low\|mid\|high`. Results are matched to the prompt via Flow's generate response, and 2K/4K downloads re-check the prompt in Flow's editor before saving. |

Each provider keeps its own login profile under `~/.web-image/profiles/<provider>/`. Logging into ChatGPT does not log into Gemini, and vice versa.

## Why default to repo-local

This project's goal is "after `git clone`, the AI can use it directly inside the repository," not "modify the user's global npm environment by default."

Therefore:

- the default workflow is repo-local: `node ./bin/web-image.js …`
- `npm run install:local` is optional — only run it if you specifically want a global `web-image` command on this machine

```bash
npm run install:local
web-image doctor --json
```

## Common commands

Repo-local (recommended):

```bash
node ./bin/web-image.js doctor --json
node ./bin/web-image.js doctor --all-providers --json
node ./bin/web-image.js login --provider chatgpt
node ./bin/web-image.js login --provider gemini
node ./bin/web-image.js gen --prompt "..." --out ./outputs --json
```

npm scripts:

```bash
npm run doctor
npm run login -- --provider chatgpt
npm run gen -- --provider chatgpt --prompt "..." --out ./outputs --json
```

## Default behavior

- Default provider: `chatgpt` (override with `--provider`, or `WEB_IMAGE_PROVIDER` env)
- Default runtime root: `~/.web-image`
- Default profile dir per provider: `~/.web-image/profiles/<provider>`
- Default downloads dir per provider: `~/.web-image/downloads/<provider>`
- Default output dir for `gen`: `./outputs`
- Default browser: auto-detect Chrome / Chromium / Edge / Brave
- Default ChatGPT entry: `https://chatgpt.com/`
- Default Gemini entry: `https://gemini.google.com/image-gen`
- Gemini export rule: prefer the full-size download button; if explicitly required and it fails, the command errors loudly rather than silently returning a thumbnail
- ChatGPT export rule: fetch the assistant message's image inside the page context (so the request carries your login cookies)

## Environment variables

```
WEB_IMAGE_RUNTIME_DIR              Override runtime root (default ~/.web-image)
WEB_IMAGE_CHROME_PATH              Override browser executable
WEB_IMAGE_PROVIDER                 Override default provider (chatgpt | gemini)
WEB_IMAGE_HEADLESS=1               Run browser headless
WEB_IMAGE_TIMEOUT_MS               Generation timeout
WEB_IMAGE_<PROVIDER>_URL           Override entry URL for one provider, e.g. WEB_IMAGE_CHATGPT_URL
WEB_IMAGE_<PROVIDER>_PROFILE_DIR   Override profile dir for one provider
WEB_IMAGE_<PROVIDER>_SITE_PROFILE  Override site profile JSON path
```

> v0.x note: `GEMINI_WEB_IMAGE_*` environment variables are **no longer read**. See migration below.

## Migrating from v0.x

v1.0 is a breaking rename. There is no compatibility alias for the old names.

| v0.x | v1.0 |
|---|---|
| `gemini-web-image` package | `web-image` |
| `node ./bin/gemini-web-image.js` | `node ./bin/web-image.js` |
| `~/.gemini-web-image/` | `~/.web-image/` |
| `~/.gemini-web-image/chrome-profile/` | `~/.web-image/profiles/gemini/` |
| `GEMINI_WEB_IMAGE_*` env | `WEB_IMAGE_*` env |
| `config/gemini.site.json` | `config/sites/gemini.json` (+ new `config/sites/chatgpt.json`) |
| `gemini-web-image` skill | `jvever-web-image` skill |

To keep your existing Gemini login without re-logging in:

```bash
mkdir -p ~/.web-image/profiles
mv ~/.gemini-web-image/chrome-profile ~/.web-image/profiles/gemini
node ./bin/web-image.js doctor --provider gemini --json   # should report loggedIn: true
```

`doctor` will report `legacyRuntimeRoot` whenever `~/.gemini-web-image/` still exists, with a hint command. After migrating, you can `rm -rf ~/.gemini-web-image/`.

If you previously ran `npm run install:local`, run `npm run install:local` again — it will replace the old `gemini-web-image` global alias with `web-image`.

## Cross-machine usage

This repo can be copied to another computer, but two layers must be distinguished:

1. Repository code — copyable
2. Login state and runtime data — should not be assumed to migrate seamlessly

Minimum per-machine setup:

1. Install Node.js 20+
2. Install a Chromium-based browser
3. Clone the repo
4. `npm install`
5. `npm run bootstrap:skill`
6. `node ./bin/web-image.js login --provider <name>` for each provider you plan to use

## Security boundary

- never uses your everyday browser profile
- defaults to dedicated profiles per provider
- on shared machines, prefer `--runtime-dir <abs-path>` and delete it on exit
- do not treat any vendor's web login state as a portable asset

## Document index

- AI / Agent integration: [docs/AI_INTEGRATION.md](./docs/AI_INTEGRATION.md)
- Cross-machine portability: [docs/PORTABILITY.md](./docs/PORTABILITY.md)
- Technical plan & boundaries: [docs/TECHNICAL_PLAN.md](./docs/TECHNICAL_PLAN.md)
- Maintainer's manual: [docs/MAINTAINING.md](./docs/MAINTAINING.md)
- AI entrypoint: [AGENTS.md](./AGENTS.md)
- Skill entrypoint: [skills/browser-image-generator/SKILL.md](./skills/browser-image-generator/SKILL.md)
- Project vision & roadmap: [VISION.md](./VISION.md), [ROADMAP.md](./ROADMAP.md)
- Active feature work: [docs/features/](./docs/features/)
