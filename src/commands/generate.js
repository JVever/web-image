// @input:    CLI options (prompt, out, provider, rate-limit overrides, ...)
// @output:   { success, provider, prompt, generatedAt, outputDir, images: [...], rateLimit }
// @rule:     本文件应保持 provider-agnostic；限流排队先于浏览器启动，具体抓图/下载逻辑在 lib/sites/<provider>.js。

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

export async function runGenerate(options = {}, deps = {}) {
  const prompt = options.prompt?.trim();
  if (!prompt) {
    throw new CliError("PROMPT_REQUIRED", "A prompt is required for `gen`.", { exitCode: 1 });
  }

  const config = await (deps.loadRuntimeConfig || loadRuntimeConfig)(options);
  const { provider } = config;
  const outputDir = path.resolve(options.out || "outputs");
  const genOptions = pickGenOptions(options);

  if (typeof provider.validateOptions === "function") {
    provider.validateOptions(genOptions, config.siteProfile);
  }

  const policy = resolveRateLimitPolicy(config.siteProfile);
  const headless = options.headless ?? config.headless;
  enforceHeadlessGuard({
    headless,
    allowHeadless: config.allowHeadless,
    policy,
    providerName: config.providerName,
  });

  const weight = computeRequestWeight(genOptions, policy);
  const slot = await (deps.acquireGenerationSlot || acquireGenerationSlot)({
    runtimeRoot: config.runtimeRoot,
    providerName: config.providerName,
    siteProfile: config.siteProfile,
    weight,
    onLimit: config.onLimit,
    maxWaitMs: config.maxWaitMs,
    reservationId: config.reservationId,
    disableRateLimit: config.disableRateLimit,
    holdExecLock: true,
    onWaitLog: deps.onWaitLog,
    sleep: deps.sleep,
    nowFn: deps.nowFn,
    rng: deps.rng,
  });

  let context = null;
  let page = null;
  let submitted = false;
  let slotReleased = false;

  const releaseSlot = async (payload) => {
    if (slot && !slotReleased) {
      slotReleased = true;
      await slot.release(payload);
    }
  };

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

    const { prepareMeta, images } = await executeGenerationCycle({
      provider,
      page,
      config,
      prompt,
      genOptions,
      outputDir,
      onSubmitted: () => {
        submitted = true;
      },
    });

    await releaseSlot({ outcome: "success" });

    const result = {
      success: true,
      provider: provider.name,
      prompt,
      generatedAt: new Date().toISOString(),
      outputDir,
      images,
      rateLimit: {
        waitedMs: slot.waitedMs || 0,
        reservationId: slot.reservationId || null,
        weight,
      },
    };

    if (Object.keys(prepareMeta).length > 0) {
      result.meta = prepareMeta;
    }

    return result;
  } catch (error) {
    const screenshot = page
      ? await provider.captureFailureScreenshot(page, config.screenshotsDir).catch(() => null)
      : null;
    if (error instanceof CliError && screenshot) {
      error.details = { ...(error.details || {}), screenshot };
    }
    await releaseSlot({
      outcome: classifyFailureOutcome(error, submitted),
      riskReason: error?.message || String(error),
      screenshot,
    });
    throw error;
  } finally {
    await releaseSlot({ outcome: "failed_before_submit" }).catch(() => {});
    if (context) {
      await context.close().catch(() => {});
    }
  }
}
