// @input:    runtime config, provider, Playwright page, prompt/genOptions, loginTimeoutMs
// @output:   shared generation execution helpers reused by `gen` and `batch` commands
// @rule:     保持单次执行与批量复用完全一致的登录检查、提交、轮询、落盘与失败归类语义，避免在命令文件重复实现。

import { CliError } from "./errors.js";
import { waitForUserLogin } from "./login-flow.js";

export function pickGenOptions(source = {}) {
  return {
    project: source.project,
    projectUrl: source.projectUrl,
    model: source.model,
    aspectRatio: source.aspectRatio,
    count: source.count,
    resolution: source.resolution,
    thinking: source.thinking,
    refs: source.refs,
  };
}

export async function ensureBrowserLoggedIn({
  provider,
  page,
  siteProfile,
  headless,
  loginTimeoutMs,
  waitForUserLoginFn = waitForUserLogin,
}) {
  const loggedIn = await provider.detectLoginState(page, siteProfile);
  if (loggedIn) {
    return true;
  }
  if (headless) {
    throw new CliError(
      "LOGIN_REQUIRED",
      `${provider.displayName} login is required and headless mode cannot prompt for it. Run \`node ./bin/web-image.js login --provider ${provider.name}\` once, then retry.`,
      { exitCode: 2 },
    );
  }
  await waitForUserLoginFn(provider, page, siteProfile, {
    timeoutMs: Number(loginTimeoutMs) || 300000,
  });
  return true;
}

export function classifyFailureOutcome(error, submitted) {
  if (error?.code === "PROVIDER_RISK_BLOCKED") {
    return "risk_blocked";
  }
  if (!submitted) {
    return "failed_before_submit";
  }
  return "error";
}

export async function executeGenerationCycle({
  provider,
  page,
  config,
  prompt,
  genOptions,
  outputDir,
  onSubmitted = () => {},
}) {
  const prepareMeta = (await provider.prepareForGeneration(page, config.siteProfile, genOptions)) || {};
  onSubmitted();
  const submitResult = await provider.submitPrompt(page, config.siteProfile, prompt, genOptions);

  const newImages = await provider.waitForResults(page, config.siteProfile, {
    ...submitResult,
    timeoutMs: config.timeoutMs,
    pollIntervalMs: config.pollIntervalMs,
    ...genOptions,
  });

  const images = await provider.persistImages(
    page,
    config.siteProfile,
    {
      downloadDirs: [config.downloadsDir, config.userDownloadsDir],
      downloadsDir: config.downloadsDir,
      ...prepareMeta,
      ...genOptions,
    },
    prompt,
    newImages,
    outputDir,
  );

  return { prepareMeta, images };
}
