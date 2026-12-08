# Maintainer Guide

## Repository Decisions

- official distribution: GitHub repository only
- product boundary: skill repository
- implementation boundary: repo-local CLI
- official platform: macOS
- Linux and Windows: best-effort only
- supported providers: ChatGPT (default) and Gemini
- adding a third provider is purely additive — see "Adding a provider" below

## Default Commands

Use these commands in docs, examples, and AI instructions:

```bash
node ./bin/web-image.js doctor --json
node ./bin/web-image.js doctor --all-providers --json
node ./bin/web-image.js login --provider chatgpt
node ./bin/web-image.js login --provider gemini
node ./bin/web-image.js gen --provider chatgpt --prompt "..." --out ./outputs --json
```

Only mention `npm run install:local` as an optional convenience step.

## Adding a Provider

1. Create `src/lib/sites/<name>.js` exporting a provider object that satisfies the contract in `docs/TECHNICAL_PLAN.md` → "Site Provider Interface".
2. Create `config/sites/<name>.json` with selector candidates and any provider-specific knobs (e.g. `promptTemplate`).
3. Register the provider in `src/lib/sites/registry.js` (add to the `PROVIDERS` map).
4. Document it in `README.md` and `skills/browser-image-generator/SKILL.md`.
5. Add a smoke test mirroring `tests/sites-chatgpt.test.js`.

No core command code (`src/cli.js`, `src/commands/*.js`) should need changes.

## Full-Size Export Contract

### Gemini

- expected user-visible export path: click result image, then click the full-size download button
- expected saved dimensions: full-size Gemini export, not thumbnail
- default behavior on full-size failure: fail loudly instead of silently returning a small image

If Gemini's export size regresses, inspect:

1. `config/sites/gemini.json`
2. the viewer download button selector set
3. wait timing around the browser download event

### ChatGPT

- expected export path: in-page `fetch(image.src, { credentials: "include" })` from the assistant message
- the URL is signed and short-lived; do not cache it
- if download fails with HTTP 401/403, the user's session likely expired — `login --provider chatgpt` again

## DOM Drift Response

When a provider changes its UI:

1. reproduce on macOS first
2. inspect the affected control in the live page
3. patch `config/sites/<provider>.json` before rewriting command logic
4. rerun `doctor --provider <name>`
5. rerun a real `gen --provider <name>` flow with a fresh prompt
6. record the change in docs if the flow changed

ChatGPT selectors change more often than Gemini's. Keep multiple selector candidates in the JSON.

When inspecting a provider page by hand, launch the dedicated profile **through Playwright** (`chromium.launchPersistentContext(profileDir, …)`, the same way `src/lib/browser.js` does), never with a plain `Google Chrome --user-data-dir=…`. On macOS, Playwright stores cookies encrypted with a mock keychain; plain Chrome can't decrypt them, drops them, and the profile has to log in again.

### Google Flow specifics

- Results are identified by the media ids in the generate RPC response (`batchexecute?rpcids=ogiZ0b`, configurable as `generateRpcIds`), which equal `img[data-media-id]` on grid tiles and the `/edit/<mediaId>` route. If Flow renames the RPC, `isFlowGenerateResponse` still matches a response containing `flow-content.google/image/<uuid>` plus the prompt text. Update `generateRpcIds` once you have the new id from DevTools.
- Settings live in `flow-prompt-box-settings`; option groups are `flow-toggles[aria-label=…]` (`图片分辨率` / `思考等级` / `输出数量`). Model menu items are `role=menuitem`, aspect ratios `role=menuitemradio`.

## Release Checklist

Before pushing user-facing changes:

1. run `npm test`
2. run `npm run check`
3. run `npm pack --dry-run`
4. verify the README still matches the real bootstrap flow
5. verify examples still use repo-local commands
6. confirm `doctor --all-providers --json` exits cleanly even when one provider has no login

## Support Boundaries

- do not promise stable login-state transfer across machines
- do not promise Linux or Windows parity with macOS
- do not recommend using the user's everyday browser profile
- do not treat the global npm install as the primary path
- do not silently fall back to a different provider when the user named one — error out instead
