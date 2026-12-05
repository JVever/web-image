import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

test("doctor --json returns a machine-readable CHROME_NOT_FOUND error", () => {
  const result = spawnSync(
    "node",
    ["./bin/web-image.js", "doctor", "--json", "--chrome-path", "/definitely/not/a/browser"],
    {
      cwd: projectRoot,
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 2);
  assert.equal(result.stderr, "");

  const payload = JSON.parse(result.stdout);
  assert.equal(payload.success, false);
  assert.equal(payload.error.code, "CHROME_NOT_FOUND");
  assert.match(payload.error.message, /Browser executable not found/);
});

test("doctor accepts --provider gemini and reports the gemini provider on failure", () => {
  const result = spawnSync(
    "node",
    [
      "./bin/web-image.js",
      "doctor",
      "--provider",
      "gemini",
      "--json",
      "--chrome-path",
      "/definitely/not/a/browser",
    ],
    {
      cwd: projectRoot,
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 2);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.success, false);
  assert.equal(payload.error.code, "CHROME_NOT_FOUND");
});

test("doctor --all-providers exits non-zero when every provider fails", () => {
  const result = spawnSync(
    "node",
    [
      "./bin/web-image.js",
      "doctor",
      "--all-providers",
      "--json",
      "--chrome-path",
      "/definitely/not/a/browser",
    ],
    {
      cwd: projectRoot,
      encoding: "utf8",
    },
  );

  assert.notEqual(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.success, false);
  assert.ok(Array.isArray(payload.providers));
  assert.ok(payload.providers.every((item) => item.success === false));
});

test("doctor errors on an unknown provider", () => {
  const result = spawnSync(
    "node",
    ["./bin/web-image.js", "doctor", "--provider", "not-a-real-provider", "--json"],
    {
      cwd: projectRoot,
      encoding: "utf8",
    },
  );

  assert.notEqual(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.success, false);
  assert.equal(payload.error.code, "UNKNOWN_PROVIDER");
});

test("--help mentions all providers and flow options", () => {
  const result = spawnSync(
    "node",
    ["./bin/web-image.js", "--help"],
    {
      cwd: projectRoot,
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 0);
  assert.match(result.stdout, /chatgpt/);
  assert.match(result.stdout, /gemini/);
  assert.match(result.stdout, /flow/);
  assert.match(result.stdout, /--provider/);
  assert.match(result.stdout, /--project/);
  assert.match(result.stdout, /--resolution/);
  assert.match(result.stdout, /--count/);
  assert.match(result.stdout, /--aspect-ratio/);
  assert.match(result.stdout, /--model/);
  assert.match(result.stdout, /--ref/);
  assert.match(result.stdout, /--login-timeout-ms/);
  assert.match(result.stdout, /batch/);
  assert.match(result.stdout, /rate-limit/);
  assert.match(result.stdout, /--input/);
  assert.match(result.stdout, /--start-index/);
  assert.match(result.stdout, /--on-limit/);
  assert.match(result.stdout, /--reservation-id/);
  assert.match(result.stdout, /--allow-headless/);
});

test("gen --provider flow rejects invalid resolution before launching browser", () => {
  const result = spawnSync(
    "node",
    [
      "./bin/web-image.js",
      "gen",
      "--provider",
      "flow",
      "--prompt",
      "hello",
      "--resolution",
      "8k",
      "--json",
    ],
    {
      cwd: projectRoot,
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.success, false);
  assert.equal(payload.error.code, "INVALID_OPTION");
});

test("gen --provider flow rejects missing --ref file before launching browser", () => {
  const result = spawnSync(
    "node",
    [
      "./bin/web-image.js",
      "gen",
      "--provider",
      "flow",
      "--prompt",
      "hello",
      "--ref",
      "/definitely/not/a/real-ref-image.png",
      "--json",
    ],
    {
      cwd: projectRoot,
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.success, false);
  assert.equal(payload.error.code, "REF_NOT_FOUND");
});

test("gen rejects --login-timeout-ms before launching browser when prompt is missing", () => {
  // Confirms the flag is parsed (does not error as unknown option) and PROMPT_REQUIRED still wins
  // when the user forgets the prompt. Validates parser without spinning up Chrome.
  const result = spawnSync(
    "node",
    ["./bin/web-image.js", "gen", "--login-timeout-ms", "1000", "--json"],
    {
      cwd: projectRoot,
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.success, false);
  assert.equal(payload.error.code, "PROMPT_REQUIRED");
});

test("--version prints the package.json version", () => {
  const result = spawnSync(
    "node",
    ["./bin/web-image.js", "--version"],
    {
      cwd: projectRoot,
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 0);
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test("bootstrap-skill emits JSON without requiring a global install", () => {
  const result = spawnSync(
    "node",
    ["./scripts/bootstrap-skill.js", "--json"],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        WEB_IMAGE_SKIP_NPM_INSTALL: "1",
        WEB_IMAGE_CHROME_PATH: "/definitely/not/a/browser",
      },
    },
  );

  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");

  const payload = JSON.parse(result.stdout);
  assert.equal(payload.success, false);
  assert.match(
    payload.hint,
    /node \.\/bin\/web-image\.js doctor --json/,
  );
});

test("rate-limit status and reset CLI commands work offline without launching Chrome", () => {
  const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), "web-image-cli-rl-"));
  try {
    const ledgerDir = path.join(tmpRuntime, "rate-limit", "flow");
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.writeFileSync(
      path.join(ledgerDir, "ledger.json"),
      JSON.stringify({
        version: 1,
        provider: "flow",
        runs: [],
        reservations: [],
        consecutiveCount: 0,
        burstCooldownUntil: 0,
        circuitBreaker: {
          state: "OPEN",
          openedAt: new Date().toISOString(),
          reason: "我们发现了一些异常活动",
          screenshot: "/tmp/shot.png",
        },
      }),
      "utf8",
    );

    const statusAll = spawnSync(
      "node",
      [
        "./bin/web-image.js",
        "rate-limit",
        "status",
        "--all-providers",
        "--runtime-dir",
        tmpRuntime,
        "--chrome-path",
        "/definitely/not/a/browser",
        "--json",
      ],
      { cwd: projectRoot, encoding: "utf8" },
    );
    assert.equal(statusAll.status, 0);
    const statusJson = JSON.parse(statusAll.stdout);
    assert.equal(statusJson.success, true);
    assert.equal(statusJson.providers.find((p) => p.provider === "flow").circuitBreaker.state, "OPEN");

    // Passing existing binary (/bin/sh) as chromePath ensures CLI passes config check and enforces guards before Chrome
    const fakeBrowserPath = "/bin/sh";

    const headlessBlocked = spawnSync(
      "node",
      [
        "./bin/web-image.js",
        "gen",
        "--provider",
        "flow",
        "--headless",
        "--prompt",
        "test",
        "--runtime-dir",
        tmpRuntime,
        "--chrome-path",
        fakeBrowserPath,
        "--json",
      ],
      { cwd: projectRoot, encoding: "utf8" },
    );
    assert.equal(headlessBlocked.status, 1);
    assert.equal(JSON.parse(headlessBlocked.stdout).error.code, "HEADLESS_BLOCKED");

    const riskBlocked = spawnSync(
      "node",
      [
        "./bin/web-image.js",
        "gen",
        "--provider",
        "flow",
        "--prompt",
        "test",
        "--runtime-dir",
        tmpRuntime,
        "--chrome-path",
        fakeBrowserPath,
        "--json",
      ],
      { cwd: projectRoot, encoding: "utf8" },
    );
    assert.equal(riskBlocked.status, 43);
    assert.equal(JSON.parse(riskBlocked.stdout).error.code, "PROVIDER_RISK_BLOCKED");

    const resetRes = spawnSync(
      "node",
      [
        "./bin/web-image.js",
        "rate-limit",
        "reset",
        "--provider",
        "flow",
        "--runtime-dir",
        tmpRuntime,
        "--json",
      ],
      { cwd: projectRoot, encoding: "utf8" },
    );
    assert.equal(resetRes.status, 0);
    assert.equal(JSON.parse(resetRes.stdout).circuitBreaker.state, "CLOSED");

    // Seed 4 recent runs -> fail-fast exits 42 with LOCAL_RATE_LIMITED + reservationId for both gen and batch
    const now = Date.now();
    fs.writeFileSync(
      path.join(ledgerDir, "ledger.json"),
      JSON.stringify({
        version: 1,
        provider: "flow",
        runs: [
          { id: "r1", startedAt: now - 300000, weight: 1, outcome: "success" },
          { id: "r2", startedAt: now - 210000, weight: 1, outcome: "success" },
          { id: "r3", startedAt: now - 120000, weight: 1, outcome: "success" },
          { id: "r4", startedAt: now - 30000, weight: 1, outcome: "success" },
        ],
        reservations: [],
        consecutiveCount: 4,
        burstCooldownUntil: 0,
        circuitBreaker: { state: "CLOSED", openedAt: null, reason: null, screenshot: null },
      }),
      "utf8",
    );

    const rateLimitedGen = spawnSync(
      "node",
      [
        "./bin/web-image.js",
        "gen",
        "--provider",
        "flow",
        "--prompt",
        "test",
        "--on-limit",
        "fail-fast",
        "--runtime-dir",
        tmpRuntime,
        "--chrome-path",
        fakeBrowserPath,
        "--json",
      ],
      { cwd: projectRoot, encoding: "utf8" },
    );
    assert.equal(rateLimitedGen.status, 42);
    const genPayload = JSON.parse(rateLimitedGen.stdout);
    assert.equal(genPayload.error.code, "LOCAL_RATE_LIMITED");
    assert.ok(genPayload.error.details.reservationId);
    assert.ok(genPayload.error.details.retryAfterSeconds > 0);

    const jobsPath = path.join(tmpRuntime, "jobs.json");
    fs.writeFileSync(jobsPath, JSON.stringify({ provider: "flow", jobs: [{ prompt: "a" }, { prompt: "b" }] }), "utf8");
    const rateLimitedBatch = spawnSync(
      "node",
      [
        "./bin/web-image.js",
        "batch",
        "--provider",
        "flow",
        "--input",
        jobsPath,
        "--on-limit",
        "fail-fast",
        "--runtime-dir",
        tmpRuntime,
        "--chrome-path",
        fakeBrowserPath,
        "--json",
      ],
      { cwd: projectRoot, encoding: "utf8" },
    );
    assert.equal(rateLimitedBatch.status, 42);
    const batchPayload = JSON.parse(rateLimitedBatch.stdout);
    assert.equal(batchPayload.error.code, "LOCAL_RATE_LIMITED");
    assert.equal(batchPayload.error.details.resumeFromIndex, 0);
    assert.ok(batchPayload.error.details.reservationId);
  } finally {
    fs.rmSync(tmpRuntime, { recursive: true, force: true });
  }
});
