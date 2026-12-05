// @input:    CLI options (commandArg: status|reset, provider, allProviders, clearHistory, runtimeDir)
// @output:   rate-limit status snapshot or circuit-breaker reset confirmation without launching Chrome
// @rule:     只做本地账本状态读取与重置，不启动浏览器，不修改登录态目录。

import { loadRuntimeConfig } from "../lib/config.js";
import { CliError } from "../lib/errors.js";
import { getRateLimitStatus, resetRateLimit } from "../lib/rate-limit.js";
import { listProviders } from "../lib/sites/registry.js";

async function inspectOne(options, providerName) {
  const config = await loadRuntimeConfig({ ...options, provider: providerName }, { skipBrowserCheck: true });
  return getRateLimitStatus({
    runtimeRoot: config.runtimeRoot,
    providerName: config.providerName,
    siteProfile: config.siteProfile,
  });
}

async function resetOne(options, providerName) {
  const config = await loadRuntimeConfig({ ...options, provider: providerName }, { skipBrowserCheck: true });
  return resetRateLimit({
    runtimeRoot: config.runtimeRoot,
    providerName: config.providerName,
    siteProfile: config.siteProfile,
    clearHistory: Boolean(options.clearHistory),
  });
}

export async function runRateLimit(options = {}) {
  const subcommand = String(options.commandArg || "status").trim().toLowerCase();

  if (subcommand === "status") {
    if (options.allProviders) {
      const providers = [];
      for (const provider of listProviders()) {
        providers.push(await inspectOne(options, provider.name));
      }
      return {
        success: true,
        command: "rate-limit",
        subcommand: "status",
        providers,
      };
    }

    const status = await inspectOne(options, options.provider);
    return {
      success: true,
      command: "rate-limit",
      subcommand: "status",
      ...status,
    };
  }

  if (subcommand === "reset") {
    if (options.allProviders) {
      const providers = [];
      for (const provider of listProviders()) {
        providers.push(await resetOne(options, provider.name));
      }
      return {
        success: true,
        command: "rate-limit",
        subcommand: "reset",
        reset: true,
        clearHistory: Boolean(options.clearHistory),
        providers,
      };
    }

    const status = await resetOne(options, options.provider);
    return {
      success: true,
      command: "rate-limit",
      subcommand: "reset",
      reset: true,
      clearHistory: Boolean(options.clearHistory),
      ...status,
    };
  }

  throw new CliError(
    "INVALID_OPTION",
    `Unknown rate-limit subcommand "${options.commandArg}". Expected "status" or "reset".`,
    { exitCode: 1 },
  );
}
