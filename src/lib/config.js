// @input:    CLI options + WEB_IMAGE_* env vars + provider name
// @output:   RuntimeConfig with provider-specific paths and the resolved siteProfile
// @rule:     新增 provider 时只需在 sites/registry.js 注册 + 提供 config/sites/<name>.json；本文件应保持 provider-agnostic。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBrowserExecutablePath } from "./browser-discovery.js";
import { CliError } from "./errors.js";
import { getProvider, resolveDefaultProviderName } from "./sites/registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..", "..");

function envForProvider(providerName, suffix) {
  const upper = providerName.toUpperCase();
  return process.env[`WEB_IMAGE_${upper}_${suffix}`];
}

export function resolveProviderName(argvOptions = {}) {
  if (argvOptions.provider) {
    return argvOptions.provider.toLowerCase();
  }
  return resolveDefaultProviderName(process.env.WEB_IMAGE_PROVIDER);
}

const VALID_ON_LIMIT_MODES = new Set(["auto", "wait", "fail-fast"]);

export function resolveOnLimitMode(rawMode) {
  const mode = String(rawMode || "auto").trim().toLowerCase();
  if (!VALID_ON_LIMIT_MODES.has(mode)) {
    throw new CliError(
      "INVALID_OPTION",
      `Invalid --on-limit mode "${rawMode}". Expected one of: auto, wait, fail-fast.`,
      { exitCode: 1 },
    );
  }
  return mode;
}

export function resolveMaxWaitMs(rawValue, fallbackMs = 1800000) {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return fallbackMs;
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num < 0) {
    throw new CliError(
      "INVALID_OPTION",
      `Invalid --max-wait-ms "${rawValue}". Expected a non-negative number of milliseconds.`,
      { exitCode: 1 },
    );
  }
  return num;
}

export async function loadRuntimeConfig(argvOptions = {}, internalOptions = {}) {
  const providerName = resolveProviderName(argvOptions);
  const provider = getProvider(providerName);

  const runtimeRoot =
    argvOptions.runtimeDir ||
    process.env.WEB_IMAGE_RUNTIME_DIR ||
    path.join(os.homedir(), ".web-image");

  let chromePath = "";
  let chromePathSource = "skipped";
  if (!internalOptions.skipBrowserCheck) {
    const explicitChromePath =
      argvOptions.chromePath ||
      process.env.WEB_IMAGE_CHROME_PATH ||
      "";

    const chromeResolution = resolveBrowserExecutablePath({ explicitPath: explicitChromePath });
    chromePath = chromeResolution.path;
    chromePathSource = chromeResolution.source;

    if (!chromePath || !fs.existsSync(chromePath)) {
      throw new CliError(
        "CHROME_NOT_FOUND",
        explicitChromePath
          ? `Browser executable not found for --chrome-path ${explicitChromePath}`
          : "Could not find a supported Chromium-based browser automatically.",
        {
          exitCode: 2,
          details: {
            searchedPaths: chromeResolution.searchedPaths,
            hint: explicitChromePath
              ? "Pass a valid absolute browser path or a browser command available on PATH."
              : "Install Google Chrome / Chromium / Microsoft Edge / Brave, or pass --chrome-path.",
          },
        },
      );
    }
  }

  const profileDir =
    argvOptions.profileDir ||
    envForProvider(providerName, "PROFILE_DIR") ||
    path.join(runtimeRoot, "profiles", providerName);

  const siteProfilePath =
    argvOptions.siteProfilePath ||
    envForProvider(providerName, "SITE_PROFILE") ||
    path.join(projectRoot, "config", "sites", `${providerName}.json`);

  const downloadsDir = path.join(runtimeRoot, "downloads", providerName);
  const screenshotsDir = path.join(runtimeRoot, "screenshots", providerName);
  const artifactsDir = path.join(runtimeRoot, "artifacts", providerName);

  const siteProfile = await provider.loadSiteProfile(siteProfilePath);
  const url =
    argvOptions.url ||
    envForProvider(providerName, "URL") ||
    siteProfile.url ||
    provider.defaultUrl;

  const headless =
    argvOptions.headless ??
    (process.env.WEB_IMAGE_HEADLESS === "1" ? true : undefined) ??
    false;

  const legacyRuntimeRoot = path.join(os.homedir(), ".gemini-web-image");
  const legacyRuntimeExists = fs.existsSync(legacyRuntimeRoot);

  const onLimit = resolveOnLimitMode(argvOptions.onLimit || process.env.WEB_IMAGE_ON_LIMIT || "auto");
  const maxWaitMs = resolveMaxWaitMs(argvOptions.maxWaitMs ?? process.env.WEB_IMAGE_MAX_WAIT_MS, 1800000);
  const allowHeadless = Boolean(argvOptions.allowHeadless || process.env.WEB_IMAGE_ALLOW_HEADLESS === "1");
  const disableRateLimit = Boolean(argvOptions.noRateLimit || process.env.WEB_IMAGE_DISABLE_RATE_LIMIT === "1");
  const reservationId = argvOptions.reservationId ? String(argvOptions.reservationId).trim() || null : null;

  return {
    projectRoot,
    providerName,
    provider,
    chromePath,
    chromePathSource,
    runtimeRoot,
    profileDir,
    artifactsDir,
    downloadsDir,
    userDownloadsDir: path.join(os.homedir(), "Downloads"),
    screenshotsDir,
    siteProfilePath,
    siteProfile: { ...siteProfile, url },
    timeoutMs: Number(argvOptions.timeoutMs || process.env.WEB_IMAGE_TIMEOUT_MS || 180000),
    pollIntervalMs: 1500,
    headless,
    cdpUrl: argvOptions.cdpUrl || process.env.WEB_IMAGE_CDP_URL || null,
    legacyRuntimeRoot: legacyRuntimeExists ? legacyRuntimeRoot : null,
    onLimit,
    maxWaitMs,
    allowHeadless,
    disableRateLimit,
    reservationId,
  };
}
