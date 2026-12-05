// @input:    CLI options (provider, allProviders, json, ...)
// @output:   doctor result object: per-provider login readiness + machine info
// @rule:     新增 provider 由 sites/registry.js 自动展开；不需要在本文件硬编码 provider 名。

import { loadRuntimeConfig } from "../lib/config.js";
import { launchBrowser } from "../lib/browser.js";
import { getRateLimitStatus } from "../lib/rate-limit.js";
import { listProviders } from "../lib/sites/registry.js";

export function buildDoctorGuidance(loggedIn, providerName) {
  const localCommand = "node ./bin/web-image.js";
  const preferredCommand = localCommand;
  const globalCommand = "web-image";
  const examples = {
    doctor: `${preferredCommand} doctor --json`,
    login: `${preferredCommand} login --provider ${providerName}`,
    generate: `${preferredCommand} gen --provider ${providerName} --prompt "..." --out ./outputs --json`,
    globalDoctor: `${globalCommand} doctor --json`,
    globalLogin: `${globalCommand} login --provider ${providerName}`,
    globalGenerate: `${globalCommand} gen --provider ${providerName} --prompt "..." --out ./outputs --json`,
  };

  return {
    preferredCommand,
    localCommand,
    globalCommand,
    examples,
    nextSteps: loggedIn
      ? [
          `Run \`${examples.generate}\` to generate an image.`,
          `Optional: run \`npm run install:local\` if you want the global \`${globalCommand}\` alias on this machine.`,
        ]
      : [
          `Run \`${examples.login}\` to create or refresh the dedicated ${providerName} login.`,
          `After login completes, rerun \`${examples.doctor}\` and continue only when \`readyForGeneration\` is true.`,
          `Optional: run \`npm run install:local\` if you want the global \`${globalCommand}\` alias on this machine.`,
        ],
  };
}

async function probeOneProvider(options, providerName) {
  const config = await loadRuntimeConfig({ ...options, provider: providerName });
  const result = {
    success: true,
    provider: config.providerName,
    providerDisplayName: config.provider.displayName,
    platform: process.platform,
    runtimeRoot: config.runtimeRoot,
    chromePath: config.chromePath,
    chromePathSource: config.chromePathSource,
    profileDir: config.profileDir,
    downloadsDir: config.downloadsDir,
    userDownloadsDir: config.userDownloadsDir,
    siteProfilePath: config.siteProfilePath,
    url: config.siteProfile.url,
    headless: config.headless,
    canLaunchBrowser: false,
    loggedIn: false,
    legacyRuntimeRoot: config.legacyRuntimeRoot,
    legacyHint: config.legacyRuntimeRoot
      ? `Legacy v0.x runtime found at ${config.legacyRuntimeRoot}. To reuse the existing Gemini login, run: mv ${config.legacyRuntimeRoot}/chrome-profile ${config.runtimeRoot}/profiles/gemini`
      : undefined,
    ...buildDoctorGuidance(false, config.providerName),
  };

  const { context, page } = await launchBrowser(config, { headless: options.headless ?? config.headless });

  try {
    result.canLaunchBrowser = true;
    await config.provider.gotoImagePage(page, config.siteProfile);
    result.loggedIn = await config.provider.detectLoginState(page, config.siteProfile);
    result.rateLimit = await getRateLimitStatus({
      runtimeRoot: config.runtimeRoot,
      providerName: config.providerName,
      siteProfile: config.siteProfile,
    });
    const circuitOpen = result.rateLimit?.circuitBreaker?.state === "OPEN";
    result.readyForGeneration = result.loggedIn && !circuitOpen;
    result.currentUrl = page.url();
    Object.assign(result, buildDoctorGuidance(result.loggedIn, config.providerName));
    if (circuitOpen) {
      result.message = `Circuit breaker is OPEN for ${config.provider.displayName}: ${result.rateLimit.circuitBreaker.reason || "risk notice detected"}. Inspect manually, then run \`node ./bin/web-image.js rate-limit reset --provider ${config.providerName}\`.`;
      result.nextSteps = [
        `Inspect ${config.provider.displayName} in your browser, resolve any risk/verification notice, and run \`node ./bin/web-image.js rate-limit reset --provider ${config.providerName}\`.`,
        ...(result.nextSteps || []),
      ];
    } else if (!result.loggedIn) {
      result.message = `Login not detected for ${config.provider.displayName}. Run \`${result.examples.login}\` first.`;
    }
    return result;
  } finally {
    await context.close();
  }
}

export async function runDoctor(options = {}) {
  if (options.allProviders) {
    const providers = listProviders();
    const results = [];
    for (const provider of providers) {
      try {
        results.push(await probeOneProvider(options, provider.name));
      } catch (error) {
        results.push({
          success: false,
          provider: provider.name,
          error: { code: error.code || "DOCTOR_FAILED", message: error.message },
        });
      }
    }
    return {
      success: results.every((item) => item.success !== false),
      providers: results,
    };
  }

  return probeOneProvider(options, options.provider);
}
