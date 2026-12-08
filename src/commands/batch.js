// @input:    CLI options (--input jobs.json, --start-index, provider, rate-limit flags)
// @output:   { success, provider, totalJobs, startIndex, completedCount, jobs: [...] } reusing one browser session
// @rule:     先全量校验所有待执行 job，再抢首槽启动单次浏览器；每个子任务仍严格走限流节拍，超限或风控时安全关停并输出可续跑断点信息。

import fs from "node:fs/promises";
import path from "node:path";
import { launchBrowser } from "../lib/browser.js";
import { loadRuntimeConfig } from "../lib/config.js";
import { CliError } from "../lib/errors.js";
import {
  classifyFailureOutcome,
  ensureBrowserLoggedIn,
  executeGenerationCycle,
  pickGenOptions,
} from "../lib/generation-runner.js";
import {
  acquireGenerationSlot,
  computeRequestWeight,
  enforceHeadlessGuard,
  resolveRateLimitPolicy,
} from "../lib/rate-limit.js";

async function loadBatchManifest(options) {
  if (Array.isArray(options.jobs)) {
    return { manifestDefaults: options.manifestDefaults || {}, rawJobs: options.jobs };
  }
  if (!options.input) {
    throw new CliError("INVALID_OPTION", "Batch input JSON file is required (--input <path>).", {
      exitCode: 1,
    });
  }
  const inputPath = path.resolve(options.input);
  let rawText;
  try {
    rawText = await fs.readFile(inputPath, "utf8");
  } catch (error) {
    throw new CliError("INVALID_OPTION", `Unable to read batch input file ${inputPath}: ${error.message}`, {
      exitCode: 1,
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new CliError("INVALID_OPTION", `Invalid JSON in batch input file ${inputPath}: ${error.message}`, {
      exitCode: 1,
    });
  }

  if (Array.isArray(parsed)) {
    return { manifestDefaults: {}, rawJobs: parsed };
  }
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.jobs)) {
    const { jobs, ...manifestDefaults } = parsed;
    return { manifestDefaults, rawJobs: jobs };
  }
  throw new CliError(
    "INVALID_OPTION",
    `Batch input file ${inputPath} must be a JSON array or an object containing a "jobs" array.`,
    { exitCode: 1 },
  );
}

function normalizeStartIndex(rawValue, totalJobs) {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return 0;
  }
  const index = Number(rawValue);
  if (!Number.isInteger(index) || index < 0 || index >= totalJobs) {
    throw new CliError(
      "INVALID_OPTION",
      `Invalid --start-index "${rawValue}". Expected integer in range 0..${Math.max(0, totalJobs - 1)}.`,
      { exitCode: 1 },
    );
  }
  return index;
}

export async function runBatch(options = {}, deps = {}) {
  const { manifestDefaults, rawJobs } = await loadBatchManifest(options);
  if (!Array.isArray(rawJobs) || rawJobs.length === 0) {
    throw new CliError("INVALID_OPTION", "Batch input must include at least one job.", { exitCode: 1 });
  }

  const startIndex = normalizeStartIndex(options.startIndex, rawJobs.length);
  const resolvedProviderArg = options.provider || manifestDefaults.provider;
  const config = await (deps.loadRuntimeConfig || loadRuntimeConfig)({
    ...options,
    provider: resolvedProviderArg,
  });
  const { provider } = config;
  const policy = resolveRateLimitPolicy(config.siteProfile);

  // Upfront validation of every remaining job before acquiring locks or launching Chrome
  const preparedJobs = [];
  for (let i = startIndex; i < rawJobs.length; i += 1) {
    const rawJob = rawJobs[i];
    if (!rawJob || typeof rawJob !== "object") {
      throw new CliError("INVALID_OPTION", `Batch job #${i} must be an object.`, { exitCode: 1 });
    }
    if (rawJob.provider && String(rawJob.provider).toLowerCase() !== config.providerName) {
      throw new CliError(
        "INVALID_OPTION",
        `Batch job #${i} specifies provider "${rawJob.provider}", which does not match batch provider "${config.providerName}".`,
        { exitCode: 1 },
      );
    }

    const prompt = rawJob.prompt?.trim();
    if (!prompt) {
      throw new CliError("PROMPT_REQUIRED", `Batch job #${i} is missing a non-empty "prompt".`, {
        exitCode: 1,
      });
    }

    const mergedRefs =
      Array.isArray(options.refs) && options.refs.length > 0
        ? options.refs
        : Array.isArray(rawJob.refs)
          ? rawJob.refs
          : rawJob.ref
            ? [rawJob.ref]
            : Array.isArray(manifestDefaults.refs)
              ? manifestDefaults.refs
              : undefined;

    const genOptions = pickGenOptions({
      project: options.project ?? rawJob.project ?? manifestDefaults.project,
      projectUrl: options.projectUrl ?? rawJob.projectUrl ?? manifestDefaults.projectUrl,
      model: options.model ?? rawJob.model ?? manifestDefaults.model,
      aspectRatio: options.aspectRatio ?? rawJob.aspectRatio ?? manifestDefaults.aspectRatio,
      count: options.count ?? rawJob.count ?? manifestDefaults.count,
      resolution: options.resolution ?? rawJob.resolution ?? manifestDefaults.resolution,
      thinking: options.thinking ?? rawJob.thinking ?? manifestDefaults.thinking,
      refs: mergedRefs,
    });

    if (typeof provider.validateOptions === "function") {
      provider.validateOptions(genOptions, config.siteProfile);
    }

    const outputDir = path.resolve(rawJob.out || options.out || manifestDefaults.out || "outputs");
    const weight = computeRequestWeight(genOptions, policy);
    preparedJobs.push({ index: i, id: rawJob.id || `job-${i}`, prompt, genOptions, outputDir, weight });
  }

  const headless = options.headless ?? config.headless;
  enforceHeadlessGuard({
    headless,
    allowHeadless: config.allowHeadless,
    policy,
    providerName: config.providerName,
  });

  const acquireSlot = deps.acquireGenerationSlot || acquireGenerationSlot;
  const completedJobs = [];

  // Check & acquire first job slot + exec.lock BEFORE launching Chrome
  let firstSlot;
  try {
    firstSlot = await acquireSlot({
      runtimeRoot: config.runtimeRoot,
      providerName: config.providerName,
      siteProfile: config.siteProfile,
      weight: preparedJobs[0].weight,
      onLimit: config.onLimit,
      maxWaitMs: config.maxWaitMs,
      reservationId: config.reservationId,
      disableRateLimit: config.disableRateLimit,
      holdExecLock: true,
      keepExecLockOnRelease: true,
      onWaitLog: deps.onWaitLog,
      sleep: deps.sleep,
      nowFn: deps.nowFn,
      rng: deps.rng,
    });
  } catch (error) {
    if (error instanceof CliError && error.code === "LOCAL_RATE_LIMITED") {
      error.details = {
        ...(error.details || {}),
        batchPartial: true,
        completedCount: 0,
        totalJobs: rawJobs.length,
        completedJobs: [],
        resumeFromIndex: startIndex,
      };
    }
    throw error;
  }

  let context = null;
  let page = null;
  let activeSlot = firstSlot;
  let activeJobIndex = startIndex;
  let submitted = false;

  try {
    const launched = await (deps.launchBrowser || launchBrowser)(config, { headless });
    context = launched.context;
    page = launched.page;

    await provider.gotoImagePage(page, config.siteProfile);
    await ensureBrowserLoggedIn({
      provider,
      page,
      siteProfile: config.siteProfile,
      headless,
      loginTimeoutMs: options.loginTimeoutMs,
      waitForUserLoginFn: deps.waitForUserLogin,
    });

    let prevMeta = null;

    for (let pos = 0; pos < preparedJobs.length; pos += 1) {
      const job = preparedJobs[pos];
      activeJobIndex = job.index;
      submitted = false;

      if (pos > 0) {
        activeSlot = await acquireSlot({
          runtimeRoot: config.runtimeRoot,
          providerName: config.providerName,
          siteProfile: config.siteProfile,
          weight: job.weight,
          onLimit: config.onLimit,
          maxWaitMs: config.maxWaitMs,
          reservationId: null,
          disableRateLimit: config.disableRateLimit,
          holdExecLock: false,
          keepExecLockOnRelease: false,
          onWaitLog: deps.onWaitLog,
          sleep: deps.sleep,
          nowFn: deps.nowFn,
          rng: deps.rng,
        });

        if (typeof provider.prepareForNextBatchItem === "function") {
          const nextHint = await provider.prepareForNextBatchItem(page, config.siteProfile, prevMeta, job.genOptions);
          if (nextHint?.projectUrl && !job.genOptions.projectUrl) {
            job.genOptions.projectUrl = nextHint.projectUrl;
          }
        } else {
          await provider.gotoImagePage(page, config.siteProfile);
        }
      }

      const { prepareMeta, images } = await executeGenerationCycle({
        provider,
        page,
        config,
        prompt: job.prompt,
        genOptions: job.genOptions,
        outputDir: job.outputDir,
        onSubmitted: () => {
          submitted = true;
        },
      });

      const usedSlot = activeSlot;
      activeSlot = null;
      await usedSlot.release({ outcome: "success" });

      prevMeta = prepareMeta;
      completedJobs.push({
        index: job.index,
        id: job.id,
        prompt: job.prompt,
        outputDir: job.outputDir,
        images,
        rateLimit: {
          waitedMs: usedSlot.waitedMs || 0,
          reservationId: usedSlot.reservationId || null,
          weight: job.weight,
        },
        ...(prepareMeta && Object.keys(prepareMeta).length > 0 ? { meta: prepareMeta } : {}),
      });
    }

    return {
      success: true,
      command: "batch",
      provider: provider.name,
      generatedAt: new Date().toISOString(),
      totalJobs: rawJobs.length,
      startIndex,
      completedCount: completedJobs.length,
      jobs: completedJobs,
    };
  } catch (error) {
    if (error instanceof CliError && error.code === "LOCAL_RATE_LIMITED") {
      if (activeSlot) {
        await activeSlot.release({ outcome: "failed_before_submit" }).catch(() => {});
        activeSlot = null;
      }
      error.details = {
        ...(error.details || {}),
        batchPartial: true,
        completedCount: completedJobs.length,
        totalJobs: rawJobs.length,
        completedJobs,
        resumeFromIndex: activeJobIndex,
      };
      throw error;
    }

    const screenshot = page
      ? await provider.captureFailureScreenshot(page, config.screenshotsDir).catch(() => null)
      : null;
    if (error instanceof CliError) {
      error.details = {
        ...(error.details || {}),
        ...(screenshot ? { screenshot } : {}),
        batchPartial: completedJobs.length > 0,
        completedCount: completedJobs.length,
        totalJobs: rawJobs.length,
        completedJobs,
        failedIndex: activeJobIndex,
      };
    }
    if (activeSlot) {
      const slotToRelease = activeSlot;
      activeSlot = null;
      await slotToRelease
        .release({
          outcome: classifyFailureOutcome(error, submitted),
          riskReason: error?.message || String(error),
          screenshot,
        })
        .catch(() => {});
    }
    throw error;
  } finally {
    if (activeSlot) {
      await activeSlot.release({ outcome: "failed_before_submit" }).catch(() => {});
    }
    if (context) {
      await context.close().catch(() => {});
    }
    await firstSlot?.releaseExecLock?.().catch(() => {});
  }
}
