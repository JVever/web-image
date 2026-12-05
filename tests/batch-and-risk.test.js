import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runBatch } from "../src/commands/batch.js";
import { runGenerate } from "../src/commands/generate.js";
import { getRateLimitStatus } from "../src/lib/rate-limit.js";
import { chatgptProvider } from "../src/lib/sites/chatgpt.js";
import { flowProvider } from "../src/lib/sites/flow.js";
import { geminiProvider } from "../src/lib/sites/gemini.js";
import { countRiskPatternMatches, detectNewRiskBlock } from "../src/lib/sites/site-utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const configDir = path.resolve(__dirname, "..", "config", "sites");

async function readSiteConfig(name) {
  return JSON.parse(await fs.readFile(path.join(configDir, `${name}.json`), "utf8"));
}

async function withTempRuntime(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "web-image-batch-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("countRiskPatternMatches & detectNewRiskBlock ignore historical DOM risk text and fast-fail only on new increase", async () => {
  const flowProfile = await readSiteConfig("flow");

  let currentBodyText = "Previous project card: 失败 我们发现了一些异常活动。请注意";
  const prevDocument = globalThis.document;
  try {
    globalThis.document = { body: { get innerText() { return currentBodyText; } } };
    const evalPage = { evaluate: async (fn, arg) => fn(arg) };

    const before = await countRiskPatternMatches(evalPage, flowProfile);
    assert.equal(before.count, 1);

    // Pre-existing failure card still visible during polling -> must NOT false-positive
    const same = await countRiskPatternMatches(evalPage, flowProfile);
    assert.equal(detectNewRiskBlock(before, same, "flow"), null);

    // New failure tile appears -> must immediately throw PROVIDER_RISK_BLOCKED (exit 43)
    currentBodyText = `${currentBodyText}\nNew tile: 失败 我们发现了一些异常活动。`;
    const increased = await countRiskPatternMatches(evalPage, flowProfile);
    assert.throws(
      () => detectNewRiskBlock(before, increased, "flow"),
      (err) => err.code === "PROVIDER_RISK_BLOCKED" && err.exitCode === 43 && err.details.matchedPattern === "我们发现了一些异常活动",
    );
  } finally {
    globalThis.document = prevDocument;
  }

  // Defensive check: non-object evaluate mock (e.g., returning 0) does not crash
  const safeFallback = await countRiskPatternMatches({ evaluate: async () => 0 }, flowProfile);
  assert.deepEqual(safeFallback, { count: 0, matches: [] });
});

test("providers fast-fail in waitForResults when a new risk notice appears on ChatGPT, Gemini, and Flow", async () => {
  const [flowProfile, chatgptProfile, geminiProfile] = await Promise.all([
    readSiteConfig("flow"),
    readSiteConfig("chatgpt"),
    readSiteConfig("gemini"),
  ]);

  const makeRiskPage = (text) => ({
    waitForTimeout: async () => {
      throw new Error("should have aborted before sleeping");
    },
    locator: () => ({
      first: () => ({ isVisible: async () => false }),
    }),
    evaluate: async (_fn, arg) => {
      if (Array.isArray(arg)) {
        const lower = text.toLowerCase();
        for (const p of arg) {
          if (lower.includes(p.toLowerCase())) {
            return { count: 1, matches: [{ pattern: p, occurrences: 1 }] };
          }
        }
        return { count: 0, matches: [] };
      }
      return [];
    },
  });

  await assert.rejects(
    () =>
      flowProvider.waitForResults(makeRiskPage("失败：我们发现了一些异常活动"), flowProfile, {
        beforeImages: [],
        beforeRisk: { count: 0, matches: [] },
        expectedCount: 4,
        timeoutMs: 60000,
        pollIntervalMs: 5000,
      }),
    (err) => err.code === "PROVIDER_RISK_BLOCKED" && err.exitCode === 43,
  );

  await assert.rejects(
    () =>
      chatgptProvider.waitForResults(makeRiskPage("You've reached your limit. Please try again later."), chatgptProfile, {
        beforeImages: [],
        beforeRisk: { count: 0, matches: [] },
        timeoutMs: 60000,
        pollIntervalMs: 5000,
      }),
    (err) => err.code === "PROVIDER_RISK_BLOCKED" && err.exitCode === 43,
  );

  await assert.rejects(
    () =>
      geminiProvider.waitForResults(makeRiskPage("Too many requests, please verify you are human"), geminiProfile, {
        beforeImages: [],
        beforeRisk: { count: 0, matches: [] },
        timeoutMs: 60000,
        pollIntervalMs: 5000,
      }),
    (err) => err.code === "PROVIDER_RISK_BLOCKED" && err.exitCode === 43,
  );
});

test("runGenerate refunds quota on pre-submit failure and opens circuit breaker on PROVIDER_RISK_BLOCKED", async () => {
  await withTempRuntime(async (runtimeRoot) => {
    const baseProfile = {
      url: "https://mock.local",
      rateLimit: {
        minGapMs: 60000,
        jitterMs: 0,
        window10mMax: 4,
        window30mMax: 8,
        window60mMax: 12,
        burstCount: 4,
        maxInlineWaitMs: 180000,
        requireHeaded: false,
      },
    };

    const makeMockConfig = (providerImpl) => ({
      runtimeRoot,
      providerName: "chatgpt",
      chromePath: "/mock/chrome",
      downloadsDir: path.join(runtimeRoot, "dl"),
      userDownloadsDir: path.join(runtimeRoot, "udl"),
      screenshotsDir: path.join(runtimeRoot, "shots"),
      siteProfile: baseProfile,
      timeoutMs: 5000,
      pollIntervalMs: 10,
      headless: false,
      onLimit: "fail-fast",
      maxWaitMs: 1800000,
      allowHeadless: false,
      disableRateLimit: false,
      reservationId: null,
      provider: providerImpl,
    });

    const mockBrowser = async () => ({
      context: { close: async () => {} },
      page: {},
    });

    // 1. Fail during prepareForGeneration (pre-submit) -> quota refunded
    await assert.rejects(
      () =>
        runGenerate(
          { prompt: "pre-submit fail", out: path.join(runtimeRoot, "out") },
          {
            loadRuntimeConfig: async () =>
              makeMockConfig({
                name: "chatgpt",
                displayName: "ChatGPT",
                gotoImagePage: async () => {},
                detectLoginState: async () => true,
                prepareForGeneration: async () => {
                  throw new Error("DOM selector missing");
                },
                captureFailureScreenshot: async () => null,
              }),
            launchBrowser: mockBrowser,
          },
        ),
      /DOM selector missing/,
    );
    const stAfterPreFail = await getRateLimitStatus({ runtimeRoot, providerName: "chatgpt", siteProfile: baseProfile });
    assert.equal(stAfterPreFail.windowStats.last10m.used, 0);

    // 2. Fail with PROVIDER_RISK_BLOCKED -> circuit breaker opens immediately
    await assert.rejects(
      () =>
        runGenerate(
          { prompt: "hit risk block", out: path.join(runtimeRoot, "out") },
          {
            loadRuntimeConfig: async () =>
              makeMockConfig({
                name: "chatgpt",
                displayName: "ChatGPT",
                gotoImagePage: async () => {},
                detectLoginState: async () => true,
                prepareForGeneration: async () => ({}),
                submitPrompt: async () => ({}),
                waitForResults: async () => {
                  const e = new Error("Too many requests");
                  e.code = "PROVIDER_RISK_BLOCKED";
                  e.exitCode = 43;
                  throw e;
                },
                captureFailureScreenshot: async () => "/mock/shot.png",
              }),
            launchBrowser: mockBrowser,
          },
        ),
      (err) => err.code === "PROVIDER_RISK_BLOCKED",
    );

    const stOpen = await getRateLimitStatus({ runtimeRoot, providerName: "chatgpt", siteProfile: baseProfile });
    assert.equal(stOpen.circuitBreaker.state, "OPEN");
    assert.equal(stOpen.circuitBreaker.screenshot, "/mock/shot.png");
  });
});

test("runBatch reuses one Chrome session, yields checkpoint on LOCAL_RATE_LIMITED, and resumes cleanly", async () => {
  await withTempRuntime(async (runtimeRoot) => {
    const profile = {
      url: "https://flow.local/",
      rateLimit: {
        minGapMs: 300000, // 5m > 180s inline cap so Job 1 pauses for resume
        jitterMs: 0,
        window10mMax: 4,
        window30mMax: 8,
        window60mMax: 12,
        burstCount: 4,
        maxInlineWaitMs: 180000,
        requireHeaded: false,
      },
    };

    let launchCount = 0;
    let closeCount = 0;
    let fakeNow = 100_000_000;
    const generatedPrompts = [];

    const mockProvider = {
      name: "flow",
      displayName: "Google Flow",
      gotoImagePage: async () => {},
      detectLoginState: async () => true,
      prepareForGeneration: async (_page, _sp, opts) => ({
        projectName: opts.project || "Test",
        projectUrl: "https://flow.local/project/abc",
        uploadedRefAssetIds: [],
      }),
      prepareForNextBatchItem: async (_page, _sp, prevMeta) => ({ projectUrl: prevMeta.projectUrl }),
      submitPrompt: async (_page, _sp, prompt) => {
        generatedPrompts.push(prompt);
        return { beforeImages: [] };
      },
      waitForResults: async () => [{ assetId: "A1" }],
      persistImages: async (_p, _sp, _ctx, prompt, _imgs, outDir) => [
        { path: path.join(outDir, `${prompt}.jpg`) },
      ],
      captureFailureScreenshot: async () => null,
    };

    const deps = {
      nowFn: () => fakeNow,
      rng: () => 0,
      sleep: async (ms) => {
        fakeNow += ms;
      },
      loadRuntimeConfig: async (opts) => ({
        runtimeRoot,
        providerName: "flow",
        chromePath: "/mock/chrome",
        downloadsDir: path.join(runtimeRoot, "dl"),
        userDownloadsDir: path.join(runtimeRoot, "udl"),
        screenshotsDir: path.join(runtimeRoot, "shots"),
        siteProfile: profile,
        timeoutMs: 5000,
        pollIntervalMs: 10,
        headless: false,
        onLimit: opts.onLimit || "auto",
        maxWaitMs: 1800000,
        allowHeadless: false,
        disableRateLimit: false,
        reservationId: opts.reservationId || null,
        provider: mockProvider,
      }),
      launchBrowser: async () => {
        launchCount += 1;
        return {
          context: {
            close: async () => {
              closeCount += 1;
            },
          },
          page: {},
        };
      },
    };

    const manifestPath = path.join(runtimeRoot, "jobs.json");
    await fs.writeFile(
      manifestPath,
      JSON.stringify({
        provider: "flow",
        project: "Test",
        out: path.join(runtimeRoot, "out"),
        jobs: [
          { id: "j0", prompt: "prompt-zero" },
          { id: "j1", prompt: "prompt-one" },
          { id: "j2", prompt: "prompt-two" },
        ],
      }),
      "utf8",
    );

    // Run 1: Job 0 succeeds in Chrome session 1; Job 1 hits 300s > 180s cap and exits cleanly with checkpoint
    let pauseErr = null;
    try {
      await runBatch({ input: manifestPath }, deps);
    } catch (err) {
      pauseErr = err;
    }

    assert.equal(pauseErr?.code, "LOCAL_RATE_LIMITED");
    assert.equal(pauseErr?.exitCode, 42);
    assert.equal(launchCount, 1);
    assert.equal(closeCount, 1);
    assert.equal(pauseErr.details.batchPartial, true);
    assert.equal(pauseErr.details.completedCount, 1);
    assert.equal(pauseErr.details.resumeFromIndex, 1);
    assert.ok(pauseErr.details.reservationId);
    assert.deepEqual(generatedPrompts, ["prompt-zero"]);

    // Confirm exec.lock was cleanly released when batch paused
    const statusPaused = await getRateLimitStatus({ runtimeRoot, providerName: "flow", siteProfile: profile, now: fakeNow });
    assert.equal(statusPaused.execLockHeld, false);

    // Advance clock to reserved slot and resume from index 1 with onLimit="wait" so j1 and j2 finish in ONE reused browser session
    fakeNow = Date.parse(pauseErr.details.nextAllowedAt);
    const resumed = await runBatch(
      {
        input: manifestPath,
        startIndex: pauseErr.details.resumeFromIndex,
        reservationId: pauseErr.details.reservationId,
        onLimit: "wait",
      },
      deps,
    );

    assert.equal(resumed.success, true);
    assert.equal(resumed.completedCount, 2);
    assert.equal(resumed.startIndex, 1);
    assert.equal(launchCount, 2, "resumed batch launches only 1 browser session for remaining 2 jobs");
    assert.equal(closeCount, 2);
    assert.deepEqual(generatedPrompts, ["prompt-zero", "prompt-one", "prompt-two"]);
  });
});
