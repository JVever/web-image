// @input:    process.argv slice; loaded provider registry
// @output:   stdout text or JSON, plus process.exitCode
// @rule:     新增命令 / 全局参数请同步 printHelp() 和 SKILL.md / docs。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runBatch } from "./commands/batch.js";
import { runDoctor } from "./commands/doctor.js";
import { runGenerate } from "./commands/generate.js";
import { runLogin } from "./commands/login.js";
import { runRateLimit } from "./commands/rate-limit.js";
import { normalizeError } from "./lib/errors.js";
import { printHuman, printJson } from "./lib/output.js";
import { listProviders, DEFAULT_PROVIDER, resolveDefaultProviderName } from "./lib/sites/registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageJsonPath = path.resolve(__dirname, "..", "package.json");
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
const cliVersion = packageJson.version;

function defaultProviderForHelp() {
  return resolveDefaultProviderName(process.env.WEB_IMAGE_PROVIDER);
}

function printHelp() {
  const providers = listProviders();
  const providerLines = providers.map(
    (provider) => `  ${provider.name.padEnd(12)} ${provider.displayName} — ${provider.defaultUrl}${provider.name === DEFAULT_PROVIDER ? "  (default)" : ""}`,
  );
  printHuman([
    `web-image v${cliVersion}`,
    "",
    "Multi-provider web image generator (ChatGPT + Gemini + Google Flow).",
    "Generates images by reusing a logged-in browser profile, not by calling APIs.",
    "For AI/agent usage, prefer `--json` on `doctor`, `status`, and `gen`.",
    "",
    "Commands:",
    "  login --provider <name>            Open <provider> in a dedicated Chrome profile and persist login",
    "  gen [--provider <name>] --prompt \"...\"   Generate image(s) via the chosen provider",
    "  batch [--provider <name>] --input <jobs.json>   Run multiple prompts reusing one Chrome session",
    "  rate-limit <status|reset> [--provider <name>]   Inspect or reset local throttling & risk circuit breaker",
    "  doctor [--provider <name>] [--all-providers] [--json]   Check Chrome / profile / login state",
    "  status                              Alias of doctor",
    "",
    "Providers:",
    ...providerLines,
    "",
    "Options:",
    `  --provider, -P <name>              Provider name. Default: ${defaultProviderForHelp()} (or $WEB_IMAGE_PROVIDER)`,
    "  --all-providers                    With doctor: report status for every registered provider",
    "  --prompt, -p <text>                Prompt text. If omitted, stdin is used when piped.",
    "  --out, -o <dir>                    Output directory. Default: ./outputs",
    "  --project <name>                   [flow] Project name to reuse or create (default: CLI-AutoGen)",
    "  --project-url <url>                [flow] Direct URL of an existing Google Flow project",
    "  --model, -m <name>                 [flow] Model name (default: nano-banana-3; also nano-banana-2.1)",
    "  --aspect-ratio, -a <ratio>         [flow] Aspect ratio (e.g. 3:4, 1:1, 16:9, 9:16, 2:3, 3:2, 4:3, 4:5)",
    "  --count, -n <1-4>                  [flow] Number of outputs per generation (default: 4)",
    "  --resolution, -r <1k|2k|4k>        [flow] Output resolution (default: 1k; 2k = native 2K original on nano-banana-3, no upscale; 4k = Flow download upscale)",
    "  --thinking <low|mid|high>          [flow] Thinking level (思考等级); omitted = keep Flow's current setting",
    "  --ref <path>                       [flow] Local reference image path (repeatable)",
    "  --input, -i <path>                 [batch] JSON file listing batch generation jobs",
    "  --start-index <n>                  [batch] Resume batch from 0-based job index",
    "  --on-limit <auto|wait|fail-fast>   Rate-limit behavior (default: auto; inline <=3m, reserve slot >3m)",
    "  --max-wait-ms <ms>                 Max wait when --on-limit wait is used (default: 1800000)",
    "  --reservation-id <id>              Redeem a previously reserved rate-limit queue slot",
    "  --allow-headless                   Explicitly allow --headless on providers requiring headed mode",
    "  --no-rate-limit                    Disable local rate-limit throttling (exec lock still applies)",
    "  --clear-history                    [rate-limit reset] Clear recent run/reservation ledger history",
    "  --cdp-url <url>                    Attach to an existing Chrome CDP endpoint instead of dedicated profile",
    "  --json                             Print JSON to stdout",
    "  --headless                         Run browser in headless mode",
    "  --headed                           Force headed mode",
    "  --timeout-ms <ms>                  Generation timeout in milliseconds",
    "  --login-timeout-ms <ms>            How long `gen` / `login` will wait for the user to finish login (default 300000)",
    "  --url <url>                        Override the provider entry URL",
    "  --runtime-dir <dir>                Override runtime root (~/.web-image by default)",
    "  --profile-dir <dir>                Override dedicated Chrome profile directory for this provider",
    "  --chrome-path <path>               Override Chrome executable path",
    "  --site-profile <path>              Override site profile JSON path",
    "  --version, -v                      Print CLI version",
  ]);
}

async function readStdinIfAvailable() {
  if (process.stdin.isTTY) {
    return "";
  }
  return new Promise((resolve, reject) => {
    let body = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      body += chunk;
    });
    process.stdin.on("end", () => resolve(body.trim()));
    process.stdin.on("error", reject);
  });
}

function parseArgs(argv) {
  const options = { json: false };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const next = argv[index + 1];

    if (!options.command && token && !token.startsWith("-")) {
      options.command = token;
      continue;
    }

    switch (token) {
      case "--json":
        options.json = true;
        break;
      case "--headless":
        options.headless = true;
        break;
      case "--headed":
        options.headless = false;
        break;
      case "--prompt":
      case "-p":
        options.prompt = next;
        index += 1;
        break;
      case "--out":
      case "-o":
        options.out = next;
        index += 1;
        break;
      case "--project":
        options.project = next;
        index += 1;
        break;
      case "--project-url":
        options.projectUrl = next;
        index += 1;
        break;
      case "--model":
      case "-m":
        options.model = next;
        index += 1;
        break;
      case "--aspect-ratio":
      case "-a":
        options.aspectRatio = next;
        index += 1;
        break;
      case "--count":
      case "-n":
        options.count = next;
        index += 1;
        break;
      case "--resolution":
      case "-r":
        options.resolution = next;
        index += 1;
        break;
      case "--thinking":
        options.thinking = next;
        index += 1;
        break;
      case "--ref":
        options.refs = options.refs || [];
        options.refs.push(next);
        index += 1;
        break;
      case "--input":
      case "-i":
        options.input = next;
        index += 1;
        break;
      case "--start-index":
        options.startIndex = next;
        index += 1;
        break;
      case "--on-limit":
        options.onLimit = next;
        index += 1;
        break;
      case "--max-wait-ms":
        options.maxWaitMs = next;
        index += 1;
        break;
      case "--reservation-id":
        options.reservationId = next;
        index += 1;
        break;
      case "--allow-headless":
        options.allowHeadless = true;
        break;
      case "--no-rate-limit":
        options.noRateLimit = true;
        break;
      case "--clear-history":
        options.clearHistory = true;
        break;
      case "--cdp-url":
        options.cdpUrl = next;
        index += 1;
        break;
      case "--provider":
      case "-P":
        options.provider = next;
        index += 1;
        break;
      case "--all-providers":
        options.allProviders = true;
        break;
      case "--timeout-ms":
        options.timeoutMs = next;
        index += 1;
        break;
      case "--login-timeout-ms":
        options.loginTimeoutMs = next;
        index += 1;
        break;
      case "--url":
        options.url = next;
        index += 1;
        break;
      case "--runtime-dir":
        options.runtimeDir = next;
        index += 1;
        break;
      case "--profile-dir":
        options.profileDir = next;
        index += 1;
        break;
      case "--chrome-path":
        options.chromePath = next;
        index += 1;
        break;
      case "--site-profile":
        options.siteProfilePath = next;
        index += 1;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--version":
      case "-v":
        options.version = true;
        break;
      default:
        if (!token.startsWith("-") && !options.commandArg && token !== options.command) {
          options.commandArg = token;
        }
        break;
    }
  }

  return options;
}

function formatRateLimitLine(item) {
  const w = item.windowStats || {};
  const breaker = item.circuitBreaker?.state || "CLOSED";
  const availability = item.allowedNow
    ? "ready"
    : `wait ${item.retryAfterSeconds ?? "?"}s (${item.reason || "throttled"})`;
  return `  ${item.provider.padEnd(10)} breaker=${breaker}  10m=${w.last10m?.used ?? 0}/${w.last10m?.max ?? "?"}  30m=${w.last30m?.used ?? 0}/${w.last30m?.max ?? "?"}  60m=${w.last60m?.used ?? 0}/${w.last60m?.max ?? "?"}  ${availability}`;
}

function printSuccess(result, json) {
  if (json) {
    printJson(result);
    return;
  }

  if (result?.command === "batch" && Array.isArray(result.jobs)) {
    const lines = [`[${result.provider}] Batch generation completed (${result.completedCount}/${result.totalJobs} job(s)).`];
    for (const job of result.jobs) {
      lines.push(`- Job #${job.index} (${job.id}): ${job.images?.length || 0} image(s)`);
      for (const image of job.images || []) {
        lines.push(`    ${image.path}`);
      }
    }
    printHuman(lines);
    return;
  }

  if (result?.command === "rate-limit") {
    const header = result.subcommand === "reset" ? "Rate-limit state reset:" : "Rate-limit status:";
    const items = Array.isArray(result.providers) ? result.providers : [result];
    printHuman([header, ...items.map(formatRateLimitLine)]);
    return;
  }

  if (Array.isArray(result?.images) && result.images.length) {
    const provider = result.provider ? `[${result.provider}] ` : "";
    printHuman([
      `${provider}Image generation succeeded.`,
      ...result.images.map((image) => `- ${image.path}`),
    ]);
    return;
  }

  if (Array.isArray(result?.providers)) {
    const lines = ["Provider readiness:"];
    for (const item of result.providers) {
      lines.push(`  ${item.provider.padEnd(12)} loggedIn=${item.loggedIn} ready=${item.readyForGeneration ?? false}`);
    }
    printHuman(lines);
    return;
  }

  printHuman([result?.message || "OK"]);
}

function printFailure(error, json) {
  const payload = {
    success: false,
    error: {
      code: error.code,
      message: error.message,
      details: error.details || undefined,
    },
  };

  if (json) {
    printJson(payload);
    return;
  }

  const lines = [`[${error.code}] ${error.message}`];
  if (error.details?.retryAfterSeconds != null) {
    lines.push(`Retry after: ${error.details.retryAfterSeconds}s (reservationId=${error.details.reservationId || "none"})`);
  }
  if (error.details?.resumeFromIndex != null) {
    lines.push(`Resume batch from index: ${error.details.resumeFromIndex}`);
  }
  if (error.details?.hint) {
    lines.push(`Hint: ${error.details.hint}`);
  }
  if (Array.isArray(error.details?.searchedPaths) && error.details.searchedPaths.length) {
    lines.push("Checked browser paths:");
    lines.push(...error.details.searchedPaths.slice(0, 8).map((item) => `- ${item}`));
  }
  if (error.details?.screenshot) {
    lines.push(`Screenshot: ${error.details.screenshot}`);
  }
  printHuman(lines);
}

export async function main(argv = []) {
  const options = parseArgs(argv);

  if (options.version) {
    printHuman([cliVersion]);
    return;
  }

  if (!options.command || options.help || options.command === "help") {
    printHelp();
    return;
  }

  try {
    // Only `gen` takes a prompt from stdin. Reading it for other commands (batch, doctor, …) hangs forever
    // when an agent runs them with a non-TTY stdin that is never closed.
    if (!options.prompt && options.command === "gen") {
      const promptFromStdin = await readStdinIfAvailable();
      if (promptFromStdin) {
        options.prompt = promptFromStdin;
      }
    }

    let result;
    switch (options.command) {
      case "login":
        result = await runLogin(options);
        break;
      case "gen":
        result = await runGenerate(options);
        break;
      case "batch":
        result = await runBatch(options);
        break;
      case "rate-limit":
        result = await runRateLimit(options);
        break;
      case "doctor":
      case "status":
        result = await runDoctor(options);
        break;
      default:
        throw new Error(`Unknown command: ${options.command}`);
    }

    printSuccess(result, options.json);
    if (result && typeof result === "object" && result.success === false) {
      process.exitCode = process.exitCode || 1;
    }
  } catch (error) {
    const normalized = normalizeError(error);
    printFailure(normalized, options.json);
    process.exitCode = normalized.exitCode;
  }
}
