// @input:    Playwright Page bound to flow.google.com; siteProfile from config/sites/flow.json; optional genOptions
// @output:   flowProvider with the unified site-provider interface + validateOptions (see ./registry.js)
// @rule:     仅放 Google Flow 站点专属逻辑；通用 helpers 抽到 site-utils.js；DOM 选择器漂移先改 config/sites/flow.json。

import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { CliError } from "../errors.js";
import {
  buildImageFilename,
  extensionForContentType,
  writeBase64File,
  writeBufferFile,
} from "../files.js";
import {
  captureFailureScreenshot,
  countRiskPatternMatches,
  detectNewRiskBlock,
  extensionFromFilename,
  findOptionalVisible,
  findRequiredVisible,
  inferContentTypeFromExtension,
  isLocatorVisible,
  parseImageDimensions,
  snapshotDirectoryFiles,
} from "./site-utils.js";

const NAME = "flow";
const DISPLAY_NAME = "Google Flow";
const DEFAULT_URL = "https://flow.google.com/";
const DEFAULT_REF_UPLOAD_TIMEOUT_MS = 45000;
const uploadedRefAssetIdsByPage = new WeakMap();

function setPageUploadedRefAssetIds(page, assetIds = []) {
  if (page && typeof page === "object") {
    uploadedRefAssetIdsByPage.set(page, new Set(assetIds.filter(Boolean)));
  }
}

function getPageUploadedRefAssetIds(page) {
  if (page && typeof page === "object") {
    const stored = uploadedRefAssetIdsByPage.get(page);
    if (stored) {
      return Array.from(stored);
    }
  }
  return [];
}

export function filterNewFlowImages(
  currentImages = [],
  beforeImages = [],
  excludedAssetIds = [],
  minimumNaturalWidth = 100,
) {
  const excludedIds = new Set([
    ...beforeImages.map((img) => img?.assetId).filter(Boolean),
    ...excludedAssetIds.filter(Boolean),
  ]);
  return currentImages.filter(
    (img) => img?.assetId && !excludedIds.has(img.assetId) && (img.naturalWidth || 0) > minimumNaturalWidth,
  );
}

export function findTargetAssetOptionIndex(options = [], { uploadedAssetId = null, expectedFilename = "" } = {}) {
  if (uploadedAssetId) {
    const byId = options.findIndex((opt) => opt?.assetId === uploadedAssetId && opt.hasImg && !opt.hasSpinner);
    if (byId !== -1) {
      return byId;
    }
    return -1;
  }

  const normalizedName = String(expectedFilename || "").trim().toLowerCase();
  if (normalizedName) {
    const stem = normalizedName.replace(/\.[^.]+$/, "");
    const byName = options.findIndex((opt) => {
      if (!opt?.hasImg || opt.hasSpinner) return false;
      const text = String(opt.text || "").toLowerCase();
      return text.includes(normalizedName) || (stem.length >= 4 && text.includes(stem));
    });
    if (byName !== -1) {
      return byName;
    }
  }

  return -1;
}

export function findNewlyAttachedAsset(beforeAttachments = [], currentAttachments = [], expectedAssetId = null) {
  if (!Array.isArray(currentAttachments) || currentAttachments.length <= beforeAttachments.length) {
    return null;
  }

  const beforeCounts = new Map();
  for (const item of beforeAttachments) {
    const key = item?.assetId || item?.src || "";
    beforeCounts.set(key, (beforeCounts.get(key) || 0) + 1);
  }

  const added = [];
  for (const item of currentAttachments) {
    const key = item?.assetId || item?.src || "";
    const remaining = beforeCounts.get(key) || 0;
    if (remaining > 0) {
      beforeCounts.set(key, remaining - 1);
    } else {
      added.push(item);
    }
  }

  if (added.length === 0) {
    return null;
  }
  if (expectedAssetId) {
    const exact = added.find((item) => item?.assetId === expectedAssetId);
    if (exact) {
      return exact;
    }
  }
  return added[added.length - 1];
}

export const FLOW_ASPECT_RATIOS = [
  "8:1",
  "4:1",
  "21:9",
  "16:9",
  "3:2",
  "4:3",
  "5:4",
  "1:8",
  "1:4",
  "9:16",
  "2:3",
  "3:4",
  "4:5",
  "1:1",
];

// Models offered by Flow's "选择模型系列" menu (verified 2026-12-09). Nano Banana 3 also exposes a
// native 1K/2K "图片分辨率" toggle; 2.1 only generates 1K natively.
export const FLOW_MODELS = {
  "nano-banana-3": {
    canonical: "nano-banana-3",
    displayName: "Nano Banana 3",
    aliases: ["nano-banana-3", "nano banana 3", "3", "nb-3", "nb3"],
    menuPattern: /Nano Banana 3(?![\d.])/i,
  },
  "nano-banana-2.1": {
    canonical: "nano-banana-2.1",
    displayName: "Nano Banana 2.1",
    aliases: ["nano-banana-2.1", "nano banana 2.1", "2.1", "nb-2.1"],
    menuPattern: /Nano Banana 2\.1/i,
  },
};

// Models Flow removed from its menu. Named explicitly so callers get an actionable error instead of
// the CLI silently generating with a different model.
export const FLOW_RETIRED_MODELS = {
  "nano-banana-pro": {
    aliases: ["nano-banana-pro", "nano banana pro", "pro", "nb-pro"],
    displayName: "Nano Banana Pro",
  },
  "nano-banana-2-lite": {
    aliases: ["nano-banana-2-lite", "nano banana 2 lite", "2-lite", "lite", "nb-2-lite"],
    displayName: "Nano Banana 2 Lite",
  },
};

export const FLOW_RESOLUTIONS = ["1k", "2k", "4k"];

export function resolveFlowModel(rawModel, fallback = "nano-banana-3") {
  const input = (rawModel || fallback || "nano-banana-3").trim().toLowerCase();
  for (const spec of Object.values(FLOW_MODELS)) {
    if (spec.aliases.includes(input)) {
      return spec;
    }
  }
  for (const retired of Object.values(FLOW_RETIRED_MODELS)) {
    if (retired.aliases.includes(input)) {
      throw new CliError(
        "INVALID_OPTION",
        `Google Flow no longer offers ${retired.displayName}. Supported: ${Object.keys(FLOW_MODELS).join(", ")} (nano-banana-3 is the current top model).`,
        { exitCode: 1 },
      );
    }
  }
  throw new CliError(
    "INVALID_OPTION",
    `Unsupported Google Flow model: "${rawModel}". Supported: ${Object.keys(FLOW_MODELS).join(", ")}.`,
    { exitCode: 1 },
  );
}

export function resolveFlowAspectRatio(rawRatio) {
  if (rawRatio == null || String(rawRatio).trim() === "") {
    return null;
  }
  const normalized = String(rawRatio).trim().replace(/[xX×/]/g, ":");
  if (!FLOW_ASPECT_RATIOS.includes(normalized)) {
    throw new CliError(
      "INVALID_OPTION",
      `Unsupported Google Flow aspect ratio: "${rawRatio}". Supported: ${FLOW_ASPECT_RATIOS.join(", ")}.`,
      { exitCode: 1 },
    );
  }
  return normalized;
}

export function resolveFlowCount(rawCount, fallback = 4) {
  if (rawCount == null || String(rawCount).trim() === "") {
    return Number(fallback) || 4;
  }
  const value = Number(rawCount);
  if (!Number.isInteger(value) || value < 1 || value > 4) {
    throw new CliError(
      "INVALID_OPTION",
      `Unsupported Google Flow count: "${rawCount}". Supported integer values: 1, 2, 3, 4.`,
      { exitCode: 1 },
    );
  }
  return value;
}

export function resolveFlowResolution(rawResolution, fallback = "1k") {
  const normalized = String(rawResolution || fallback || "1k").trim().toLowerCase();
  if (!FLOW_RESOLUTIONS.includes(normalized)) {
    throw new CliError(
      "INVALID_OPTION",
      `Unsupported Google Flow resolution: "${rawResolution}". Supported: ${FLOW_RESOLUTIONS.join(", ")}.`,
      { exitCode: 1 },
    );
  }
  return normalized;
}

export function extractFlowAssetId(url) {
  if (!url) {
    return null;
  }
  const match = /\/asb\/([^=?#/]+)/.exec(String(url));
  return match ? match[1] : null;
}

export function toOriginalFlowImageUrl(url) {
  if (!url) {
    return "";
  }
  const str = String(url);
  if (/=s\d+[^?]*/.test(str)) {
    return str.replace(/=s\d+[^?]*/, "=s0");
  }
  if (/=s0(\?|$)/.test(str)) {
    return str;
  }
  const qIndex = str.indexOf("?");
  if (qIndex === -1) {
    return `${str}=s0`;
  }
  return `${str.slice(0, qIndex)}=s0${str.slice(qIndex)}`;
}

export const FLOW_THINKING_LEVELS = {
  low: { canonical: "low", label: "低", aliases: ["low", "l", "低", "fast"] },
  mid: { canonical: "mid", label: "中", aliases: ["mid", "medium", "med", "m", "中"] },
  high: { canonical: "high", label: "高", aliases: ["high", "h", "高", "deep"] },
};

export function resolveFlowThinking(rawThinking, fallback = null) {
  const value = rawThinking ?? fallback;
  if (value == null || String(value).trim() === "") {
    return null;
  }
  const input = String(value).trim().toLowerCase();
  for (const spec of Object.values(FLOW_THINKING_LEVELS)) {
    if (spec.aliases.includes(input)) {
      return spec;
    }
  }
  throw new CliError(
    "INVALID_OPTION",
    `Unsupported Google Flow thinking level: "${rawThinking}". Supported: low, mid, high.`,
    { exitCode: 1 },
  );
}

export function validateOptions(genOptions = {}, siteProfile = {}) {
  const modelSpec = resolveFlowModel(genOptions.model, siteProfile.defaultModel || "nano-banana-3");
  const aspectRatio = resolveFlowAspectRatio(genOptions.aspectRatio);
  const count = resolveFlowCount(genOptions.count, siteProfile.defaultCount ?? 4);
  const resolution = resolveFlowResolution(genOptions.resolution, siteProfile.defaultResolution || "1k");
  const thinkingSpec = resolveFlowThinking(genOptions.thinking, siteProfile.defaultThinking ?? null);

  const refs = Array.isArray(genOptions.refs) ? genOptions.refs.filter(Boolean) : [];
  const resolvedRefs = refs.map((refPath) => {
    const abs = path.resolve(refPath);
    if (!fsSync.existsSync(abs)) {
      throw new CliError("REF_NOT_FOUND", `Reference image not found: ${abs}`, { exitCode: 1 });
    }
    return abs;
  });

  const projectName = genOptions.project?.trim() || siteProfile.defaultProjectName || "CLI-AutoGen";
  const projectUrl = genOptions.projectUrl?.trim() || null;

  return {
    model: modelSpec.canonical,
    modelSpec,
    aspectRatio,
    count,
    resolution,
    thinking: thinkingSpec ? thinkingSpec.canonical : null,
    thinkingSpec,
    refs: resolvedRefs,
    projectName,
    projectUrl,
  };
}

async function loadSiteProfile(siteProfilePath) {
  return JSON.parse(await fs.readFile(siteProfilePath, "utf8"));
}

async function gotoImagePage(page, siteProfile) {
  await page.goto(siteProfile.url || DEFAULT_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1000);
}

async function detectLoginState(page, siteProfile) {
  const url = page.url();
  if (url.includes("accounts.google.com") || /\/signin/i.test(url)) {
    return false;
  }

  const signIn = await findOptionalVisible(page, siteProfile.signInSelectors || [], 1500);
  if (signIn) {
    return false;
  }

  const loggedInEl = await findOptionalVisible(page, siteProfile.loggedInSelectors || [], 5000);
  if (loggedInEl) {
    return true;
  }

  return false;
}

async function findProjectUrlOnHome(page, projectName) {
  return page.evaluate((targetName) => {
    const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const want = normalize(targetName);
    const links = Array.from(document.querySelectorAll('a[href*="/project/"]'));

    for (const link of links) {
      const href = link.href || link.getAttribute("href") || "";
      if (!href.includes("/project/")) continue;

      // Walk up a few ancestors (stopping before main/body) to find the project card container
      let node = link;
      for (let depth = 0; depth < 5 && node && node.tagName !== "MAIN" && node.tagName !== "BODY"; depth += 1) {
        const textLines = (node.innerText || "")
          .split(/\n+/)
          .map(normalize)
          .filter(Boolean);
        if (textLines.includes(want)) {
          return href;
        }
        // If this container already spans multiple project links, stop walking up
        if (node.querySelectorAll('a[href*="/project/"]').length > 1) {
          break;
        }
        node = node.parentElement;
      }
    }
    return null;
  }, projectName);
}

async function renameCurrentProject(page, siteProfile, projectName) {
  // Try clicking the H1 project title first so inline editable input becomes active,
  // or interact directly with the editable textbox in the header nav.
  const heading = await findOptionalVisible(page, siteProfile.projectTitleHeadingSelectors || ["nav h1"], 3000);
  if (heading) {
    const currentTitle = (await heading.innerText().catch(() => "")).trim();
    if (currentTitle === projectName) {
      return;
    }
    await heading.click().catch(() => {});
    await page.waitForTimeout(300);
  }

  const input = await findOptionalVisible(page, siteProfile.projectTitleInputSelectors || [], 4000);
  if (!input) {
    return;
  }

  const tagName = await input.evaluate((node) => node.tagName.toLowerCase()).catch(() => "input");
  await input.click().catch(() => {});
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  if (tagName === "input" || tagName === "textarea") {
    await input.fill(projectName);
  } else {
    await page.keyboard.press(`${modifier}+A`).catch(() => {});
    await page.keyboard.press("Backspace").catch(() => {});
    await page.keyboard.insertText(projectName);
  }
  await page.keyboard.press("Enter").catch(() => {});
  await page.waitForTimeout(600);
}

async function ensureTargetProject(page, siteProfile, resolved) {
  if (resolved.projectUrl) {
    if (!page.url().startsWith(resolved.projectUrl)) {
      await page.goto(resolved.projectUrl, { waitUntil: "domcontentloaded" });
    }
    await waitForProjectWorkspaceReady(page, siteProfile);
    return { projectName: resolved.projectName, projectUrl: page.url(), created: false };
  }

  // Navigate to Flow home to find existing project by name or create a new one
  const homeUrl = siteProfile.url || DEFAULT_URL;
  if (/\/project\//.test(page.url())) {
    await page.goto(homeUrl, { waitUntil: "domcontentloaded" });
  }

  await findRequiredVisible(
    page,
    siteProfile.newProjectButtonSelectors || [],
    "Google Flow New Project button",
    "ELEMENT_NOT_FOUND",
    15000,
  );
  // Allow project grid cards to render
  await page.waitForTimeout(800);

  const existingUrl = await findProjectUrlOnHome(page, resolved.projectName);
  if (existingUrl) {
    await page.goto(existingUrl, { waitUntil: "domcontentloaded" });
    await waitForProjectWorkspaceReady(page, siteProfile);
    return { projectName: resolved.projectName, projectUrl: page.url(), created: false };
  }

  const newProjectBtn = await findRequiredVisible(
    page,
    siteProfile.newProjectButtonSelectors || [],
    "Google Flow New Project button",
    "ELEMENT_NOT_FOUND",
    10000,
  );
  await newProjectBtn.click();

  await page.waitForURL(/\/project\/[^/]+/, { timeout: 20000 });
  await waitForProjectWorkspaceReady(page, siteProfile);
  await renameCurrentProject(page, siteProfile, resolved.projectName);

  return { projectName: resolved.projectName, projectUrl: page.url(), created: true };
}

async function waitForProjectWorkspaceReady(page, siteProfile) {
  const readySelectors = [
    ...(siteProfile.settingsTriggerSelectors || []),
    ...(siteProfile.agentToggleSelectors || []),
    ...(siteProfile.agentPanelCloseSelectors || []),
    ...(siteProfile.promptInputSelectors || []),
  ];
  await findRequiredVisible(page, readySelectors, "Google Flow project workspace", "ELEMENT_NOT_FOUND", 20000);
  await page.waitForTimeout(500);
}

async function ensureDirectGenerationMode(page, siteProfile) {
  // 1. Close right-hand agent sidebar if it is open
  const closeBtn = await findOptionalVisible(page, siteProfile.agentPanelCloseSelectors || [], 2000);
  if (closeBtn) {
    await closeBtn.click().catch(() => {});
    await page.waitForTimeout(500);
  }

  // 2. If Flow Agent toggle is pressed, turn it off to expose direct generation controls
  const settingsBtnAlready = await findOptionalVisible(page, siteProfile.settingsTriggerSelectors || [], 1200);
  if (!settingsBtnAlready) {
    const agentToggle = await findOptionalVisible(page, siteProfile.agentToggleSelectors || [], 4000);
    if (agentToggle) {
      const pressed = await agentToggle.getAttribute("aria-pressed").catch(() => null);
      const desc = await agentToggle.getAttribute("aria-description").catch(() => "");
      if (pressed === "true" || /关闭|Turn off|Disable/i.test(desc || "")) {
        await agentToggle.click();
        await page.waitForTimeout(500);
      }
    }
  }

  // Verify direct settings trigger is now visible
  await findRequiredVisible(
    page,
    siteProfile.settingsTriggerSelectors || [],
    "Google Flow direct mode settings trigger",
    "ELEMENT_NOT_FOUND",
    10000,
  );
}

async function clickMenuItemByRegex(page, role, regex, label) {
  const candidates = page.locator(`[role="${role}"]`);
  const count = await candidates.count();
  for (let i = 0; i < count; i += 1) {
    const item = candidates.nth(i);
    if (!(await isLocatorVisible(item))) continue;
    const text = (await item.innerText().catch(() => "")).trim();
    const aria = (await item.getAttribute("aria-label").catch(() => "")) || "";
    if (regex.test(text) || regex.test(aria)) {
      await item.click();
      return text || aria;
    }
  }
  throw new CliError("ELEMENT_NOT_FOUND", `Unable to find Google Flow menu item for ${label}`, { exitCode: 3 });
}

async function dismissCookieBanner(page, siteProfile) {
  const btn = await findOptionalVisible(page, siteProfile.cookieBannerDismissSelectors || [], 800);
  if (btn) {
    await btn.click().catch(() => {});
    await page.waitForTimeout(300);
  }
}

async function isSettingsPanelOpen(page, siteProfile) {
  return Boolean(await findOptionalVisible(page, siteProfile.settingsPanelSelectors || [], 300));
}

async function openSettingsPanel(page, siteProfile) {
  if (await isSettingsPanelOpen(page, siteProfile)) {
    return;
  }
  const trigger = await findRequiredVisible(
    page,
    siteProfile.settingsTriggerSelectors || [],
    "Google Flow settings trigger",
    "ELEMENT_NOT_FOUND",
    10000,
  );
  await trigger.click();
  await page.waitForTimeout(500);
}

async function closeSettingsPanel(page, siteProfile) {
  for (let attempt = 0; attempt < 3 && (await isSettingsPanelOpen(page, siteProfile)); attempt += 1) {
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(300);
  }
}

async function readSettingsTriggerText(page, siteProfile) {
  const trigger = await findOptionalVisible(page, siteProfile.settingsTriggerSelectors || [], 2000);
  if (!trigger) return "";
  return normalizeWhitespace(await trigger.innerText().catch(() => ""));
}

// Flow sometimes renders the settings popover without the "选择模型系列" button (observed on some
// loads, root cause on Flow's side unknown). Closing and reopening the popover brings it back, so
// retry until a deadline instead of failing on the first open.
async function findModelButtonWithRetry(page, siteProfile, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  while (true) {
    await openSettingsPanel(page, siteProfile);
    const btn = await findOptionalVisible(page, siteProfile.modelButtonSelectors || [], 2500);
    if (btn) {
      return btn;
    }
    attempt += 1;
    if (Date.now() >= deadline) {
      return null;
    }
    process.stderr.write(`[flow] model selector missing from settings panel, reopening (attempt ${attempt})\n`);
    await closeSettingsPanel(page, siteProfile);
    await page.waitForTimeout(1500);
  }
}

async function findToggleGroup(page, groupSelectors) {
  return findOptionalVisible(page, groupSelectors || [], 1500);
}

// Select the radio whose text matches `regex` inside a Flow <flow-toggles> group. Returns the
// selected text, or null when the group is not present (e.g. model without that option).
async function selectToggleInGroup(page, groupSelectors, regex, label) {
  const group = await findToggleGroup(page, groupSelectors);
  if (!group) {
    return null;
  }
  const radios = group.locator('[role="radio"]');
  const count = await radios.count();
  for (let i = 0; i < count; i += 1) {
    const radio = radios.nth(i);
    const text = normalizeWhitespace(await radio.innerText().catch(() => ""));
    if (!regex.test(text)) continue;
    if ((await radio.getAttribute("aria-checked").catch(() => null)) !== "true") {
      await radio.click();
      await page.waitForTimeout(300);
    }
    if ((await radio.getAttribute("aria-checked").catch(() => null)) !== "true") {
      throw new CliError("SETTINGS_NOT_APPLIED", `Google Flow did not apply ${label} (${text}).`, { exitCode: 3 });
    }
    return text;
  }
  throw new CliError("ELEMENT_NOT_FOUND", `Unable to find Google Flow option for ${label}`, { exitCode: 3 });
}

async function readCheckedToggle(page, groupSelectors) {
  const group = await findToggleGroup(page, groupSelectors);
  if (!group) return null;
  const checked = group.locator('[role="radio"][aria-checked="true"]').first();
  if (!(await checked.count())) return null;
  return normalizeWhitespace(await checked.innerText().catch(() => "")) || null;
}

export function normalizeWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

// Native generation resolution for models with Flow's "图片分辨率" toggle: 2K/4K requests use the
// native 2K output (4K is then Flow's download-time upscale of that); 1K stays 1K.
export function nativeResolutionFor(requestedResolution) {
  return requestedResolution === "1k" ? "1K" : "2K";
}

async function configureGenerationSettings(page, siteProfile, resolved) {
  await dismissCookieBanner(page, siteProfile);
  await openSettingsPanel(page, siteProfile);

  // 1. Ensure Image mode radio is selected
  const imageRadio = await findOptionalVisible(page, siteProfile.imageModeRadioSelectors || [], 3000);
  if (imageRadio) {
    const checked = await imageRadio.getAttribute("aria-checked").catch(() => null);
    if (checked !== "true") {
      await imageRadio.click();
      await page.waitForTimeout(300);
    }
  }

  // 2. Select model, then confirm the model button shows it
  const { modelSpec } = resolved;
  const modelBtn = await findModelButtonWithRetry(page, siteProfile, siteProfile.modelButtonRetryMs ?? 20000);
  if (modelBtn) {
    const currentModel = normalizeWhitespace(await modelBtn.innerText().catch(() => ""));
    if (!modelSpec.menuPattern.test(currentModel)) {
      await modelBtn.click();
      await page.waitForTimeout(400);
      await clickMenuItemByRegex(page, "menuitem", modelSpec.menuPattern, `model ${modelSpec.displayName}`);
      await page.waitForTimeout(500);
      await openSettingsPanel(page, siteProfile);
      const confirmBtn = await findOptionalVisible(page, siteProfile.modelButtonSelectors || [], 3000);
      const confirmed = normalizeWhitespace(confirmBtn ? await confirmBtn.innerText().catch(() => "") : "");
      if (!modelSpec.menuPattern.test(confirmed)) {
        throw new CliError(
          "SETTINGS_NOT_APPLIED",
          `Google Flow model is "${confirmed || "unknown"}" after selecting ${modelSpec.displayName}.`,
          { exitCode: 3 },
        );
      }
    }
  } else {
    // Panel never offered the model menu; proceed only if the trigger already shows the requested model.
    await closeSettingsPanel(page, siteProfile);
    const triggerText = await readSettingsTriggerText(page, siteProfile);
    if (!modelSpec.menuPattern.test(triggerText)) {
      throw new CliError(
        "ELEMENT_NOT_FOUND",
        `Unable to find Google Flow model selector button (current model: "${triggerText || "unknown"}", wanted ${modelSpec.displayName}).`,
        { exitCode: 3 },
      );
    }
    await openSettingsPanel(page, siteProfile);
  }

  // 3. Native generation resolution (only present for models that support it, e.g. Nano Banana 3)
  const wantedNative = nativeResolutionFor(resolved.resolution);
  const nativeResolution = await selectToggleInGroup(
    page,
    siteProfile.resolutionToggleGroupSelectors,
    new RegExp(`^${wantedNative}$`, "i"),
    `native resolution ${wantedNative}`,
  );

  // 4. Select aspect ratio if specified, then confirm via the button's aria-label
  if (resolved.aspectRatio) {
    const ratioBtn = await findRequiredVisible(
      page,
      siteProfile.aspectRatioButtonSelectors || [],
      "Google Flow aspect ratio button",
      "ELEMENT_NOT_FOUND",
      5000,
    );
    const ratioExact = new RegExp(`(^|[^\\d])${resolved.aspectRatio}([^\\d]|$)`);
    const readRatioLabel = async (btn) =>
      `${(await btn.getAttribute("aria-label").catch(() => "")) || ""} ${(await btn.innerText().catch(() => "")) || ""}`;
    if (!ratioExact.test(await readRatioLabel(ratioBtn))) {
      await ratioBtn.click();
      await page.waitForTimeout(300);
      const itemRegex = new RegExp(`^\\s*${resolved.aspectRatio}(\\s|$)`);
      await clickMenuItemByRegex(page, "menuitemradio", itemRegex, `aspect ratio ${resolved.aspectRatio}`);
      await page.waitForTimeout(400);
      await openSettingsPanel(page, siteProfile);
      const confirmBtn = await findOptionalVisible(page, siteProfile.aspectRatioButtonSelectors || [], 3000);
      const confirmed = confirmBtn ? await readRatioLabel(confirmBtn) : "";
      if (!ratioExact.test(confirmed)) {
        throw new CliError(
          "SETTINGS_NOT_APPLIED",
          `Google Flow aspect ratio is "${normalizeWhitespace(confirmed) || "unknown"}" after selecting ${resolved.aspectRatio}.`,
          { exitCode: 3 },
        );
      }
    }
  }

  // 5. Select output count (x1..x4)
  const countRegex = new RegExp(`^x${resolved.count}$`, "i");
  const countText = await selectToggleInGroup(
    page,
    siteProfile.countToggleGroupSelectors,
    countRegex,
    `output count x${resolved.count}`,
  );
  if (!countText) {
    throw new CliError("ELEMENT_NOT_FOUND", `Unable to select Google Flow output count x${resolved.count}`, {
      exitCode: 3,
    });
  }

  // 6. Thinking level (思考等级): set when requested, otherwise report Flow's current setting
  if (resolved.thinkingSpec) {
    const applied = await selectToggleInGroup(
      page,
      siteProfile.thinkingToggleGroupSelectors,
      new RegExp(`^${resolved.thinkingSpec.label}$`),
      `thinking level ${resolved.thinkingSpec.canonical}`,
    );
    if (!applied) {
      throw new CliError(
        "ELEMENT_NOT_FOUND",
        `Google Flow ${modelSpec.displayName} does not offer a thinking level toggle; drop --thinking.`,
        { exitCode: 3 },
      );
    }
  }
  const thinkingLabel = await readCheckedToggle(page, siteProfile.thinkingToggleGroupSelectors);
  const thinkingLevel =
    Object.values(FLOW_THINKING_LEVELS).find((spec) => spec.label === thinkingLabel)?.canonical || thinkingLabel;

  // Close settings popover so it never blocks prompt input or submit button
  await closeSettingsPanel(page, siteProfile);

  // Final cross-check against the collapsed trigger chip, e.g. "🍌 Nano Banana 3 crop_3_2 x2"
  const triggerText = await readSettingsTriggerText(page, siteProfile);
  if (triggerText && (!modelSpec.menuPattern.test(triggerText) || !new RegExp(`\\bx${resolved.count}\\b`).test(triggerText))) {
    throw new CliError(
      "SETTINGS_NOT_APPLIED",
      `Google Flow settings chip shows "${triggerText}", expected ${modelSpec.displayName} x${resolved.count}.`,
      { exitCode: 3 },
    );
  }

  return {
    modelLabel: modelSpec.displayName,
    nativeResolution: nativeResolution ? nativeResolution.toLowerCase() : "1k",
    thinkingLevel,
    settingsChip: triggerText,
  };
}

export async function snapshotFlowImages(page, siteProfile = {}) {
  const minSize = siteProfile.minimumImageSize || 100;
  return page.evaluate((minimumImageSize) => {
    const seen = new Set();
    const items = [];
    for (const img of document.querySelectorAll("img")) {
      if (
        img.closest(
          'flow-base-prompt-box, .base-prompt-box, [role="listbox"], [role="dialog"], .cdk-overlay-container, .cdk-overlay-pane',
        )
      ) {
        continue;
      }
      const src = img.currentSrc || img.getAttribute("src") || "";
      if (!src.includes("/asb/")) continue;
      const match = /\/asb\/([^=?#/]+)/.exec(src);
      if (!match) continue;
      const assetId = match[1];
      if (seen.has(assetId)) continue;
      const rect = img.getBoundingClientRect();
      if ((img.naturalWidth || 0) < minimumImageSize && rect.width < minimumImageSize) continue;
      seen.add(assetId);
      const mediaHost = img.closest("[data-media-id]");
      items.push({
        assetId,
        mediaId: (mediaHost && mediaHost.getAttribute("data-media-id")) || null,
        domIndex: items.length,
        src,
        alt: img.getAttribute("alt") || "",
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        naturalWidth: img.naturalWidth || 0,
        naturalHeight: img.naturalHeight || 0,
      });
    }
    return items;
  }, minSize);
}

export async function snapshotPromptAttachments(page, siteProfile = {}) {
  const attachmentSelectors = siteProfile.promptAttachmentImageSelectors || [
    'flow-base-prompt-box img[src*="/asb/"]',
    '.base-prompt-box img[src*="/asb/"]',
    'img[alt="素材图片"][src*="/asb/"]',
    'img[alt*="Ingredient" i][src*="/asb/"]',
    'img[alt*="Asset" i][src*="/asb/"]',
  ];
  const promptBoxSelectors = siteProfile.promptBoxSelectors || ["flow-base-prompt-box", ".base-prompt-box"];

  return page.evaluate(
    ({ selectors, boxSelectors }) => {
      const seenNodes = new Set();
      const items = [];
      const collect = (img) => {
        if (!img || seenNodes.has(img)) return;
        const rect = img.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const src = img.currentSrc || img.getAttribute("src") || "";
        if (!src) return;
        seenNodes.add(img);
        const match = /\/asb\/([^=?#/]+)/.exec(src);
        items.push({
          assetId: match ? match[1] : null,
          src,
          alt: img.getAttribute("alt") || "",
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      };

      for (const selector of selectors) {
        try {
          for (const img of document.querySelectorAll(selector)) {
            collect(img);
          }
        } catch {
          // ignore unsupported selector
        }
      }

      if (items.length === 0) {
        for (const boxSel of boxSelectors) {
          const box = document.querySelector(boxSel);
          if (!box) continue;
          for (const img of box.querySelectorAll("img")) {
            const rect = img.getBoundingClientRect();
            if (rect.width >= 20 && rect.height >= 20) {
              collect(img);
            }
          }
        }
      }

      return items;
    },
    { selectors: attachmentSelectors, boxSelectors: promptBoxSelectors },
  );
}

export async function inspectAssetPickerState(page, siteProfile = {}) {
  const listboxSelectors = siteProfile.assetPickerListboxSelectors || ['[role="listbox"]'];
  return page.evaluate((lbSelectors) => {
    const isVisibleEl = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = getComputedStyle(el);
      return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
    };

    let listbox = null;
    for (const sel of lbSelectors) {
      for (const candidate of document.querySelectorAll(sel)) {
        if (isVisibleEl(candidate)) {
          listbox = candidate;
          break;
        }
      }
      if (listbox) break;
    }

    const options = [];
    if (listbox) {
      const seenOpts = new Set();
      const rawOpts = listbox.querySelectorAll('[role="option"], button.asset-item');
      for (const opt of rawOpts) {
        if (seenOpts.has(opt)) continue;
        seenOpts.add(opt);
        if (!isVisibleEl(opt)) continue;
        const text = (opt.innerText || "").trim();
        const img = opt.querySelector("img");
        const src = img ? img.currentSrc || img.getAttribute("src") || "" : "";
        const match = /\/asb\/([^=?#/]+)/.exec(src);
        const hasSpinner =
          Boolean(opt.querySelector('[role="progressbar"], mat-spinner, mat-progress-spinner, [aria-busy="true"]')) ||
          (!img && Boolean(opt.querySelector("svg"))) ||
          /正在上传|Uploading/i.test(text);
        const isActive =
          opt.classList.contains("asset-item-active") || opt.getAttribute("aria-selected") === "true";
        const disabled = Boolean(opt.disabled || opt.getAttribute("aria-disabled") === "true");
        options.push({
          index: options.length,
          text,
          assetId: match ? match[1] : null,
          hasImg: Boolean(img),
          hasSpinner,
          isActive,
          disabled,
        });
        if (options.length >= 30) break;
      }
    }

    let modalRoot = null;
    if (listbox) {
      let node = listbox.parentElement;
      for (let depth = 0; depth < 8 && node && node.tagName !== "MAIN" && node.tagName !== "BODY"; depth += 1) {
        const hasModalButtons = Boolean(
          node.querySelector("button.detail-add-to-prompt-btn") ||
            Array.from(node.querySelectorAll("button")).some((btn) =>
              /添加到提示|Add to prompt|上传媒体|Upload media/i.test(
                `${btn.innerText || ""} ${btn.getAttribute("aria-label") || ""}`,
              ),
            ),
        );
        if (hasModalButtons) {
          modalRoot = node;
          break;
        }
        node = node.parentElement;
      }
    }

    let previewAssetId = null;
    if (modalRoot) {
      for (const img of modalRoot.querySelectorAll('img[src*="/asb/"]')) {
        if (listbox && listbox.contains(img)) continue;
        const rect = img.getBoundingClientRect();
        if (rect.width < 60 || rect.height < 60) continue;
        const src = img.currentSrc || img.getAttribute("src") || "";
        const match = /\/asb\/([^=?#/]+)/.exec(src);
        if (match) {
          previewAssetId = match[1];
          break;
        }
      }
    }
    if (!previewAssetId) {
      const fallbackPreview = document.querySelector('img[alt*="预览"][src*="/asb/"], img[alt*="Preview" i][src*="/asb/"]');
      if (fallbackPreview && isVisibleEl(fallbackPreview)) {
        const src = fallbackPreview.currentSrc || fallbackPreview.getAttribute("src") || "";
        const match = /\/asb\/([^=?#/]+)/.exec(src);
        if (match) {
          previewAssetId = match[1];
        }
      }
    }

    let confirmBtn = null;
    const scope = modalRoot || document;
    const directConfirm = scope.querySelector("button.detail-add-to-prompt-btn");
    if (directConfirm && isVisibleEl(directConfirm)) {
      confirmBtn = directConfirm;
    } else {
      for (const btn of scope.querySelectorAll("button")) {
        if (!isVisibleEl(btn)) continue;
        const label = `${(btn.innerText || "").trim()} ${btn.getAttribute("aria-label") || ""}`.trim();
        if (/添加到提示|Add to prompt/i.test(label)) {
          confirmBtn = btn;
          break;
        }
      }
    }

    const confirmVisible = Boolean(confirmBtn);
    const confirmEnabled = Boolean(
      confirmBtn && !confirmBtn.disabled && confirmBtn.getAttribute("aria-disabled") !== "true",
    );
    const bodyProgressCount = document.querySelectorAll('[role="progressbar"], [aria-busy="true"]').length;
    const hasUploadingSpinner = options.some((opt) => opt.hasSpinner);

    return {
      isOpen: Boolean(listbox || confirmVisible),
      hasUploadingSpinner,
      bodyProgressCount,
      options,
      previewAssetId,
      confirmVisible,
      confirmEnabled,
    };
  }, listboxSelectors);
}

async function dismissAssetPickerIfOpen(page, siteProfile, hooks) {
  const inspect = hooks.inspectAssetPickerState || inspectAssetPickerState;
  const sleep = hooks.sleep || ((ms) => page.waitForTimeout(ms));
  let state = await inspect(page, siteProfile);
  if (!state.isOpen) {
    return;
  }

  await page.keyboard.press("Escape").catch(() => {});
  await sleep(350);
  state = await inspect(page, siteProfile);
  if (!state.isOpen) {
    return;
  }

  const findOpt = hooks.findOptionalVisible || findOptionalVisible;
  const toggleBtn = await findOpt(page, siteProfile.addAssetButtonSelectors || [], 1500);
  if (toggleBtn) {
    await toggleBtn.click().catch(() => {});
    await sleep(350);
  }
}

async function clickEnabledConfirmButton(page, siteProfile, hooks, timeoutMs = 5000) {
  if (hooks.clickConfirmButton) {
    return hooks.clickConfirmButton(page, siteProfile, timeoutMs);
  }
  const confirmSelectors = siteProfile.assetConfirmButtonSelectors || [
    "button.detail-add-to-prompt-btn",
    'button:has-text("添加到提示")',
    'button:has-text("Add to prompt")',
    'button[aria-label*="添加到提示"]',
    'button[aria-label*="Add to prompt" i]',
  ];
  const findOpt = hooks.findOptionalVisible || findOptionalVisible;
  const sleep = hooks.sleep || ((ms) => page.waitForTimeout(ms));
  const confirmBtn = await findOpt(page, confirmSelectors, timeoutMs);
  if (!confirmBtn) {
    return false;
  }

  const enableDeadline = Date.now() + timeoutMs;
  while (Date.now() < enableDeadline) {
    const disabled = await confirmBtn.isDisabled().catch(() => false);
    if (!disabled) break;
    await sleep(200);
  }
  if (await confirmBtn.isDisabled().catch(() => false)) {
    return false;
  }
  await confirmBtn.click();
  return true;
}

export async function interactWithAssetOption(
  page,
  siteProfile,
  optionIndex,
  action,
  hooks = {},
  targetAssetId = null,
) {
  if (action === "hover" && hooks.hoverOption) {
    return hooks.hoverOption(page, siteProfile, optionIndex, targetAssetId);
  }
  if (action === "click" && hooks.clickOption) {
    return hooks.clickOption(page, siteProfile, optionIndex, targetAssetId);
  }
  const optionSelectors = siteProfile.assetPickerOptionSelectors || [
    '[role="listbox"] [role="option"]',
    '[role="listbox"] button.asset-item',
  ];
  for (const selector of optionSelectors) {
    const locator = page.locator(selector);
    const count = await locator.count().catch(() => 0);
    if (count === 0) continue;

    const visibleOptions = [];
    for (let i = 0; i < count; i += 1) {
      const candidate = locator.nth(i);
      if (!(await isLocatorVisible(candidate))) continue;
      visibleOptions.push(candidate);
      if (targetAssetId) {
        const optAssetId = await candidate
          .evaluate((el) => {
            const img = el.querySelector("img");
            const src = img ? img.currentSrc || img.getAttribute("src") || "" : "";
            const match = /\/asb\/([^=?#/]+)/.exec(src);
            return match ? match[1] : null;
          })
          .catch(() => null);
        if (optAssetId === targetAssetId) {
          if (action === "hover") {
            await candidate.hover().catch(() => {});
          } else {
            await candidate.click();
          }
          return true;
        }
      }
    }

    if (visibleOptions.length > optionIndex) {
      const target = visibleOptions[optionIndex];
      if (action === "hover") {
        await target.hover().catch(() => {});
      } else {
        await target.click();
      }
      return true;
    }
  }
  return false;
}

async function uploadSingleReferenceImage(page, siteProfile, refPath, hooks = {}, knownUploadedAssetIds = []) {
  const snapshotGrid = hooks.snapshotFlowImages || snapshotFlowImages;
  const snapshotPrompt = hooks.snapshotPromptAttachments || snapshotPromptAttachments;
  const inspectPicker = hooks.inspectAssetPickerState || inspectAssetPickerState;
  const findReq = hooks.findRequiredVisible || findRequiredVisible;
  const sleep = hooks.sleep || ((ms) => page.waitForTimeout(ms));
  const pollMs = hooks.pollIntervalMs ?? 400;
  const uploadTimeoutMs = hooks.uploadTimeoutMs ?? siteProfile.refUploadTimeoutMs ?? DEFAULT_REF_UPLOAD_TIMEOUT_MS;
  const reopenTimeoutMs = hooks.reopenTimeoutMs ?? 8000;
  const attachTimeoutMs = hooks.attachTimeoutMs ?? 8000;
  const idleFallbackMs = hooks.idleFallbackMs ?? 2500;

  const expectedFilename = path.basename(refPath);
  const beforeGridImages = await snapshotGrid(page, siteProfile);
  const beforeAttachments = await snapshotPrompt(page, siteProfile);
  const beforeAttachmentCount = beforeAttachments.length;

  // 1. Open asset picker modal (if not already open), snapshot existing picker IDs, and trigger local file upload
  let beforePickerState = await inspectPicker(page, siteProfile);
  if (!beforePickerState.isOpen) {
    const addBtn = await findReq(
      page,
      siteProfile.addAssetButtonSelectors || [],
      "Google Flow add asset button",
      "ELEMENT_NOT_FOUND",
      8000,
    );
    await addBtn.click();
    await sleep(400);
    beforePickerState = await inspectPicker(page, siteProfile);
  }

  const beforeKnownIds = new Set([
    ...beforeGridImages.map((img) => img.assetId).filter(Boolean),
    ...(beforePickerState?.options || []).map((opt) => opt.assetId).filter(Boolean),
    ...knownUploadedAssetIds.filter(Boolean),
  ]);
  if (beforePickerState?.previewAssetId) {
    beforeKnownIds.add(beforePickerState.previewAssetId);
  }

  const uploadBtn = await findReq(
    page,
    siteProfile.uploadMediaButtonSelectors || [],
    "Google Flow upload media button",
    "ELEMENT_NOT_FOUND",
    8000,
  );

  const fileChooserPromise = page.waitForEvent("filechooser", { timeout: 10000 }).catch(() => null);
  await uploadBtn.click();
  const fileChooser = await fileChooserPromise;

  if (fileChooser) {
    await fileChooser.setFiles(refPath);
  } else {
    const fileInput = page.locator('input[type="file"]').last();
    await fileInput.setInputFiles(refPath);
  }

  // 2. Wait until upload completes (spinner gone + new asset appears in grid/picker, or auto-attached to prompt bar)
  const uploadDeadline = Date.now() + uploadTimeoutMs;
  let uploadedAssetId = null;
  let sawUploadInProgress = false;
  let idleSince = 0;
  let autoAttachedAsset = null;
  let uploadCompleted = false;
  let pickerState = null;

  while (Date.now() < uploadDeadline) {
    await sleep(pollMs);
    pickerState = await inspectPicker(page, siteProfile);
    const currentAttachments = await snapshotPrompt(page, siteProfile);
    const currentGrid = await snapshotGrid(page, siteProfile);

    const newGridImage = currentGrid.find((img) => !beforeKnownIds.has(img.assetId) && (img.naturalWidth || 0) > 0);
    if (newGridImage && !uploadedAssetId) {
      uploadedAssetId = newGridImage.assetId;
    }

    if (!uploadedAssetId) {
      // Only trust top-of-list (newest-first Recent sort) so lazy-loaded lower rows never hijack uploadedAssetId
      const topOpt = pickerState.options[0];
      if (
        topOpt &&
        topOpt.index === 0 &&
        topOpt.assetId &&
        !beforeKnownIds.has(topOpt.assetId) &&
        topOpt.hasImg &&
        !topOpt.hasSpinner
      ) {
        uploadedAssetId = topOpt.assetId;
      }
    }

    if (pickerState.hasUploadingSpinner || pickerState.bodyProgressCount > 0) {
      sawUploadInProgress = true;
      idleSince = 0;
    }

    // Fallback path: Flow auto-attached the uploaded image directly to the prompt bar
    const newlyAttached = findNewlyAttachedAsset(beforeAttachments, currentAttachments, uploadedAssetId);
    const autoAttachSettled =
      Boolean(newlyAttached?.assetId || uploadedAssetId) || pickerState.bodyProgressCount === 0;
    if (newlyAttached && !pickerState.hasUploadingSpinner && autoAttachSettled) {
      autoAttachedAsset = newlyAttached;
      uploadCompleted = true;
      break;
    }

    // Standard path: new asset appeared and upload spinner is gone
    if (uploadedAssetId && !pickerState.hasUploadingSpinner) {
      uploadCompleted = true;
      break;
    }

    // Dedupe fallback: upload spinner ran and settled cleanly even if Flow reused an existing assetId
    if (sawUploadInProgress && !pickerState.hasUploadingSpinner && pickerState.bodyProgressCount === 0) {
      if (!idleSince) {
        idleSince = Date.now();
      } else if (Date.now() - idleSince >= idleFallbackMs) {
        uploadCompleted = true;
        break;
      }
    }
  }

  if (!uploadCompleted) {
    throw new CliError(
      "REF_UPLOAD_FAILED",
      `Timed out waiting for Google Flow reference image upload to complete: ${expectedFilename}`,
      { exitCode: 4 },
    );
  }

  // 3. If not auto-attached, select the newly uploaded asset and click confirm ("添加到提示" / "Add to prompt")
  if (!autoAttachedAsset) {
    let targetIndex = findTargetAssetOptionIndex(pickerState?.options || [], {
      uploadedAssetId,
      expectedFilename,
    });

    // Flow's open asset-picker modal often leaves the freshly uploaded top row on a placeholder icon
    // while preview + "添加到提示" stay bound to the previous asset. Reopening refreshes the list cleanly.
    if (targetIndex === -1 || !pickerState?.isOpen) {
      await dismissAssetPickerIfOpen(page, siteProfile, hooks);
      const reopenBtn = await findReq(
        page,
        siteProfile.addAssetButtonSelectors || [],
        "Google Flow add asset button",
        "ELEMENT_NOT_FOUND",
        8000,
      );
      await reopenBtn.click();

      const reopenDeadline = Date.now() + reopenTimeoutMs;
      while (Date.now() < reopenDeadline) {
        await sleep(Math.min(pollMs, 300));
        pickerState = await inspectPicker(page, siteProfile);
        targetIndex = findTargetAssetOptionIndex(pickerState.options, {
          uploadedAssetId,
          expectedFilename,
        });
        if (targetIndex !== -1) {
          break;
        }
        if (!uploadedAssetId && pickerState.options[0]?.hasImg && !pickerState.options[0]?.hasSpinner) {
          targetIndex = 0;
          break;
        }
      }
    }

    if (targetIndex === -1) {
      throw new CliError(
        "REF_ATTACH_FAILED",
        `Uploaded reference image (${expectedFilename}) did not appear as a selectable item in Google Flow asset picker.`,
        { exitCode: 3 },
      );
    }

    const targetOpt = pickerState.options[targetIndex];
    const targetAssetId = uploadedAssetId || targetOpt?.assetId || null;

    // Ensure preview is focused on our uploaded asset before clicking confirm ("添加到提示" / "Add to prompt")
    if (targetAssetId && pickerState.previewAssetId !== targetAssetId) {
      await interactWithAssetOption(page, siteProfile, targetIndex, "hover", hooks, targetAssetId);
      await sleep(Math.min(pollMs, 300));
      pickerState = await inspectPicker(page, siteProfile);
    }

    const previewMatchesTarget =
      !targetAssetId || pickerState.previewAssetId === targetAssetId || (targetIndex === 0 && !pickerState.previewAssetId && targetOpt?.isActive);

    let confirmed = false;
    if (previewMatchesTarget && pickerState.confirmVisible) {
      confirmed = await clickEnabledConfirmButton(page, siteProfile, hooks, 5000);
    }

    if (!confirmed) {
      // Fallback: clicking a ready asset option in Flow attaches it directly or focuses preview for confirm
      const clickedOption = await interactWithAssetOption(page, siteProfile, targetIndex, "click", hooks, targetAssetId);
      if (clickedOption) {
        await sleep(Math.min(pollMs, 350));
        const postClickState = await inspectPicker(page, siteProfile);
        const postClickAttachments = await snapshotPrompt(page, siteProfile);
        const postClickPreviewMatches =
          !targetAssetId || !postClickState.previewAssetId || postClickState.previewAssetId === targetAssetId;
        if (
          postClickAttachments.length <= beforeAttachmentCount &&
          postClickState.isOpen &&
          postClickState.confirmVisible &&
          postClickPreviewMatches
        ) {
          await clickEnabledConfirmButton(page, siteProfile, hooks, 3000);
        }
      }
    }
  }

  // 4. Verify the reference image thumbnail is actually attached to the prompt bar
  const attachDeadline = Date.now() + attachTimeoutMs;
  let verifiedAttachment = autoAttachedAsset;
  let retriedAttach = false;

  while (!verifiedAttachment && Date.now() < attachDeadline) {
    const currentAttachments = await snapshotPrompt(page, siteProfile);
    const candidate = findNewlyAttachedAsset(beforeAttachments, currentAttachments, uploadedAssetId);
    if (candidate) {
      verifiedAttachment = candidate;
      break;
    }

    if (!retriedAttach && Date.now() > attachDeadline - attachTimeoutMs / 2) {
      const stateNow = await inspectPicker(page, siteProfile);
      if (stateNow.isOpen && stateNow.confirmVisible) {
        const idx = findTargetAssetOptionIndex(stateNow.options, { uploadedAssetId, expectedFilename });
        if (!uploadedAssetId || stateNow.previewAssetId === uploadedAssetId) {
          await clickEnabledConfirmButton(page, siteProfile, hooks, 2000);
          retriedAttach = true;
        } else if (idx !== -1) {
          await interactWithAssetOption(page, siteProfile, idx, "click", hooks, uploadedAssetId);
          retriedAttach = true;
        }
      }
    }
    await sleep(Math.min(pollMs, 300));
  }

  if (!verifiedAttachment) {
    throw new CliError(
      "REF_ATTACH_FAILED",
      `Reference image (${expectedFilename}) did not attach to the Google Flow prompt bar.`,
      { exitCode: 3 },
    );
  }

  if (uploadedAssetId && verifiedAttachment.assetId && verifiedAttachment.assetId !== uploadedAssetId) {
    throw new CliError(
      "REF_ATTACH_FAILED",
      `Attached wrong asset to Google Flow prompt bar for ${expectedFilename} (expected ${uploadedAssetId}, got ${verifiedAttachment.assetId}).`,
      { exitCode: 3 },
    );
  }

  // 5. Ensure the asset picker modal is cleanly closed before proceeding
  await dismissAssetPickerIfOpen(page, siteProfile, hooks);

  return Array.from(new Set([uploadedAssetId, verifiedAttachment.assetId].filter(Boolean)));
}

export async function uploadReferenceImages(page, siteProfile, refs, hooks = {}) {
  if (!refs || refs.length === 0) {
    setPageUploadedRefAssetIds(page, []);
    return [];
  }

  const uploadedAssetIds = [];
  for (const refPath of refs) {
    const ids = await uploadSingleReferenceImage(page, siteProfile, refPath, hooks, uploadedAssetIds);
    for (const id of ids) {
      if (!uploadedAssetIds.includes(id)) {
        uploadedAssetIds.push(id);
      }
    }
  }

  setPageUploadedRefAssetIds(page, uploadedAssetIds);
  return uploadedAssetIds;
}

async function prepareForGeneration(page, siteProfile, genOptions = {}) {
  setPageUploadedRefAssetIds(page, []);
  const resolved = validateOptions(genOptions, siteProfile);
  const projectInfo = await ensureTargetProject(page, siteProfile, resolved);
  await ensureDirectGenerationMode(page, siteProfile);
  const settings = await configureGenerationSettings(page, siteProfile, resolved);
  const uploadedRefAssetIds = await uploadReferenceImages(page, siteProfile, resolved.refs);

  // Store resolved run state on page-scoped WeakMap + return metadata that generate.js can carry
  return {
    projectName: projectInfo.projectName,
    projectUrl: projectInfo.projectUrl,
    projectCreated: projectInfo.created,
    model: resolved.model,
    modelLabel: settings.modelLabel,
    nativeResolution: settings.nativeResolution,
    thinkingLevel: settings.thinkingLevel,
    aspectRatio: resolved.aspectRatio,
    count: resolved.count,
    resolution: resolved.resolution,
    refs: resolved.refs,
    uploadedRefAssetIds,
  };
}

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

// Generated media come back from Flow's generate RPC as signed
// `https://flow-content.google/image/<mediaId>?...` URLs; <mediaId> equals the grid tile's
// `img[data-media-id]` and the `/edit/<mediaId>` editor route.
export function extractGeneratedMediaIds(body) {
  const regex = new RegExp(`flow-content\\.google(?:\\\\*/)+image(?:\\\\*/)+(${UUID_PATTERN})`, "gi");
  const ids = [];
  for (const match of String(body || "").matchAll(regex)) {
    const id = match[1].toLowerCase();
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function promptFingerprint(prompt, length = 60) {
  return normalizeWhitespace(prompt).slice(0, length);
}

function decodeBatchexecuteText(body) {
  // Responses are JSON-in-JSON; unescape enough to compare plain prompt text.
  return String(body || "")
    .replace(/\\\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\+"/g, '"')
    .replace(/\\+n/g, " ");
}

export function isFlowGenerateResponse(url, body, prompt, rpcIds = ["ogiZ0b"]) {
  const u = String(url || "");
  if (!u.includes("batchexecute")) return false;
  const rpcMatch = /[?&]rpcids=([^&]+)/.exec(u);
  const rpcs = rpcMatch ? decodeURIComponent(rpcMatch[1]).split(",") : [];
  if (rpcs.some((id) => rpcIds.includes(id))) return true;
  // Fallback when Flow renames the RPC: a response carrying generated media plus our prompt text.
  const fingerprint = promptFingerprint(prompt, 40);
  return (
    extractGeneratedMediaIds(body).length > 0 &&
    fingerprint.length > 0 &&
    normalizeWhitespace(decodeBatchexecuteText(body)).includes(fingerprint)
  );
}

// Listens to network responses for the generate RPC of one submission. Media ids captured here are
// the authoritative "what this prompt produced", independent of grid lazy-loading or sort order.
export function startGenerationCapture(page, siteProfile, prompt) {
  const state = { responded: false, mediaIds: [], error: null, rawSnippet: "", stop: () => {} };
  if (!page || typeof page.on !== "function" || typeof page.off !== "function") {
    return state;
  }
  const rpcIds = siteProfile.generateRpcIds || ["ogiZ0b"];
  const handler = async (response) => {
    try {
      const url = response.url();
      if (!url.includes("batchexecute")) return;
      const body = await response.text().catch(() => "");
      if (!isFlowGenerateResponse(url, body, prompt, rpcIds)) return;
      state.responded = true;
      for (const id of extractGeneratedMediaIds(body)) {
        if (!state.mediaIds.includes(id)) state.mediaIds.push(id);
      }
      if (state.mediaIds.length === 0) {
        state.rawSnippet = body.slice(0, 600);
      }
    } catch (error) {
      state.error = error;
    }
  };
  page.on("response", handler);
  state.stop = () => page.off("response", handler);
  return state;
}

export async function submitPrompt(page, siteProfile, prompt, genOptions = {}) {
  const resolved = validateOptions(genOptions, siteProfile);

  // Dismiss any leftover popover (e.g. asset picker or settings menu) only if one is visible
  const hasOverlay = await findOptionalVisible(
    page,
    ['[role="listbox"]', '[role="menu"]', '[role="dialog"]'],
    300,
  );
  if (hasOverlay) {
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(250);
  }

  // Snapshot grid & baseline risk-text count strictly AFTER reference upload/attachment settles.
  // Wait for lazy-loaded tiles to settle so late-loading old tiles are not mistaken for new output.
  const beforeImages = await waitForGridToSettle(page, siteProfile);
  const beforeRisk = await countRiskPatternMatches(page, siteProfile);
  const excludedAssetIds = getPageUploadedRefAssetIds(page);

  const input = await findRequiredVisible(
    page,
    siteProfile.promptInputSelectors || [],
    "Google Flow prompt input",
    "ELEMENT_NOT_FOUND",
    15000,
  );
  await input.click();

  const tagName = await input.evaluate((node) => node.tagName.toLowerCase()).catch(() => "div");
  if (tagName === "textarea" || tagName === "input") {
    await input.fill(prompt);
  } else {
    const existingText = (await input.innerText().catch(() => "")).trim();
    if (existingText.length > 0) {
      const modifier = process.platform === "darwin" ? "Meta" : "Control";
      await page.keyboard.press(`${modifier}+A`).catch(() => {});
      await page.keyboard.press("Backspace").catch(() => {});
    }
    await page.keyboard.insertText(prompt);
  }

  await page.waitForTimeout(400);

  const generateBtn = await findRequiredVisible(
    page,
    siteProfile.generateButtonSelectors || [],
    "Google Flow generate button",
    "ELEMENT_NOT_FOUND",
    10000,
  );

  // Wait briefly until button is enabled
  const enableDeadline = Date.now() + 8000;
  while (Date.now() < enableDeadline) {
    const disabled = await generateBtn.isDisabled().catch(() => false);
    if (!disabled) break;
    await page.waitForTimeout(200);
  }

  const generationCapture = startGenerationCapture(page, siteProfile, prompt);
  try {
    await generateBtn.click();
  } catch (error) {
    generationCapture.stop();
    throw error;
  }

  return {
    beforeImages,
    beforeRisk,
    excludedAssetIds,
    expectedCount: resolved.count,
    generationCapture,
    prompt,
  };
}

async function waitForGridToSettle(page, siteProfile, { timeoutMs = 5000, stableMs = 1200, pollMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastKey = null;
  let stableSince = 0;
  let snapshot = await snapshotFlowImages(page, siteProfile);
  while (Date.now() < deadline) {
    const key = snapshot.map((img) => `${img.assetId}:${img.naturalWidth > 0 ? 1 : 0}`).join("|");
    if (key === lastKey) {
      if (Date.now() - stableSince >= stableMs) break;
    } else {
      lastKey = key;
      stableSince = Date.now();
    }
    await page.waitForTimeout(pollMs);
    snapshot = await snapshotFlowImages(page, siteProfile);
  }
  return snapshot;
}

// DOM-diff fallback guard: Flow inserts new generations at the top of the newest-first grid, so a
// genuinely new tile sits before every baseline tile still in the DOM. Old tiles that merely finished
// lazy-loading after the baseline snapshot appear below them and are rejected.
export function keepTopOfGridImages(newImages = [], currentImages = [], beforeImages = []) {
  const beforeIds = new Set(beforeImages.map((img) => img?.assetId).filter(Boolean));
  const baselineIndexes = currentImages
    .filter((img) => beforeIds.has(img?.assetId) && Number.isInteger(img?.domIndex))
    .map((img) => img.domIndex);
  if (baselineIndexes.length === 0) {
    return newImages;
  }
  const firstBaseline = Math.min(...baselineIndexes);
  return newImages.filter((img) => !Number.isInteger(img?.domIndex) || img.domIndex < firstBaseline);
}

// Map generate-RPC media ids onto loaded grid tiles. Returns null until every id has a loaded tile.
export function matchCapturedMediaToTiles(mediaIds = [], currentImages = [], excludedAssetIds = [], minimumNaturalWidth = 100) {
  const excluded = new Set(excludedAssetIds.filter(Boolean));
  const byMedia = new Map();
  for (const img of currentImages) {
    if (img?.mediaId) byMedia.set(String(img.mediaId).toLowerCase(), img);
  }
  const matched = [];
  for (const id of mediaIds) {
    const img = byMedia.get(String(id).toLowerCase());
    if (img && excluded.has(img.assetId)) {
      // A reference image echoed back in the response, not generated output.
      continue;
    }
    if (!img || (img.naturalWidth || 0) <= minimumNaturalWidth) {
      return null;
    }
    matched.push(img);
  }
  return matched;
}

export async function waitForResults(
  page,
  siteProfile,
  {
    beforeImages = [],
    beforeRisk = { count: 0, matches: [] },
    excludedAssetIds = [],
    expectedCount = 4,
    timeoutMs = 180000,
    pollIntervalMs = 1500,
    generationCapture = null,
  } = {},
) {
  const allExcludedAssetIds = Array.from(new Set([...excludedAssetIds, ...getPageUploadedRefAssetIds(page)]));
  const startedAt = Date.now();
  const deadline = startedAt + (timeoutMs || siteProfile.generationTimeoutMs || 180000);
  // Only fall back to DOM diffing if the generate RPC was never observed (e.g. Flow renamed it).
  const domFallbackAfterMs = siteProfile.generateRpcGraceMs ?? 90000;
  const captureAvailable = Boolean(generationCapture && typeof generationCapture.stop === "function" && page?.on);
  let respondedAt = 0;
  let lastPartialSeenAt = 0;
  let scrolledToTop = false;

  try {
    while (Date.now() < deadline) {
      const currentRisk = await countRiskPatternMatches(page, siteProfile);
      detectNewRiskBlock(beforeRisk, currentRisk, NAME);

      const current = await snapshotFlowImages(page, siteProfile);

      if (generationCapture?.responded) {
        respondedAt ||= Date.now();
        if (generationCapture.mediaIds.length === 0) {
          throw new CliError(
            "GENERATION_FAILED",
            `Google Flow's generate request returned no images (often a content-policy refusal). Response start: ${generationCapture.rawSnippet || "(empty)"}`,
            { exitCode: 4 },
          );
        }
        const matched = matchCapturedMediaToTiles(generationCapture.mediaIds, current, allExcludedAssetIds, 100);
        if (matched) {
          if (matched.length < expectedCount) {
            process.stderr.write(
              `[flow] generate request returned ${matched.length}/${expectedCount} image(s); keeping what Flow produced\n`,
            );
          }
          return matched.map((img) => ({
            ...img,
            s0Url: toOriginalFlowImageUrl(img.src),
            matchMethod: "generate-rpc",
          }));
        }
        // New tiles are inserted at the top; if they have not rendered, bring the grid back to the top once.
        if (!scrolledToTop && Date.now() - respondedAt > 10000) {
          scrolledToTop = true;
          await page
            .evaluate(() => {
              window.scrollTo(0, 0);
              for (const el of document.querySelectorAll("*")) {
                if (el.scrollTop > 0) el.scrollTop = 0;
              }
            })
            .catch(() => {});
        }
      } else if (!captureAvailable || Date.now() - startedAt >= domFallbackAfterMs) {
        const newImages = keepTopOfGridImages(
          filterNewFlowImages(current, beforeImages, allExcludedAssetIds, 100),
          current,
          beforeImages,
        );
        if (newImages.length >= expectedCount) {
          if (captureAvailable) {
            process.stderr.write("[flow] generate response not observed; matched results by grid diff\n");
          }
          return newImages.slice(0, expectedCount).map((img) => ({
            ...img,
            s0Url: toOriginalFlowImageUrl(img.src),
            matchMethod: "grid-diff",
          }));
        }
        // Flow shows no textual progress; once some images exist and nothing new arrives for 20s, return them.
        if (newImages.length > 0) {
          if (!lastPartialSeenAt) {
            lastPartialSeenAt = Date.now();
          } else if (Date.now() - lastPartialSeenAt >= 20000) {
            return newImages.map((img) => ({
              ...img,
              s0Url: toOriginalFlowImageUrl(img.src),
              matchMethod: "grid-diff",
            }));
          }
        } else {
          lastPartialSeenAt = 0;
        }
      }

      await page.waitForTimeout(pollIntervalMs);
    }
  } finally {
    generationCapture?.stop?.();
  }

  throw new CliError(
    "GENERATION_TIMEOUT",
    `Timed out waiting for Google Flow to generate ${expectedCount} image(s).`,
    { exitCode: 4 },
  );
}

async function fetchOriginalImage(page, imageRef, prompt, outputDir, index, nativeResolution = "1k") {
  const s0Url = imageRef.s0Url || toOriginalFlowImageUrl(imageRef.src);
  const payload = await page
    .evaluate(async (url) => {
      const response = await fetch(url, { credentials: "include" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} fetching ${url}`);
      }
      const blob = await response.blob();
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error || new Error("FileReader failed"));
        reader.readAsDataURL(blob);
      });
      const [, base64 = ""] = String(dataUrl || "").split(",", 2);
      return {
        contentType: blob.type || response.headers.get("content-type") || "image/jpeg",
        base64,
        bytes: blob.size,
      };
    }, s0Url)
    .catch((error) => {
      throw new CliError(
        "DOWNLOAD_FAILED",
        `Failed to fetch Google Flow ${nativeResolution.toUpperCase()} original image #${index}: ${error.message}`,
        { exitCode: 5 },
      );
    });

  const ext = extensionForContentType(payload.contentType);
  const filename = buildImageFilename(prompt, index, ext, new Date(), nativeResolution === "1k" ? NAME : `${NAME}-${nativeResolution}`);
  const filePath = await writeBase64File(outputDir, filename, payload.base64);
  const buffer = Buffer.from(payload.base64, "base64");
  const dimensions = parseImageDimensions(buffer, payload.contentType, ext);

  return {
    path: filePath,
    contentType: payload.contentType,
    resolution: nativeResolution,
    width: dimensions?.width || imageRef.naturalWidth || 0,
    height: dimensions?.height || imageRef.naturalHeight || 0,
    bytes: buffer.length,
    source: s0Url,
    assetId: imageRef.assetId,
    mediaId: imageRef.mediaId || null,
    matchMethod: imageRef.matchMethod || null,
    captureMethod: "flow-s0-fetch",
  };
}

async function waitForDirectoryDownload(downloadDirs, beforeFiles, timeoutMs) {
  const beforeKeys = new Set(beforeFiles.map((item) => `${item.fullPath}:${item.mtimeMs}:${item.size}`));
  const deadline = Date.now() + timeoutMs;
  let lastKey = "";
  let stablePolls = 0;

  while (Date.now() < deadline) {
    const current = await snapshotDirectoryFiles(downloadDirs);
    const candidates = current
      .filter((item) => !beforeKeys.has(`${item.fullPath}:${item.mtimeMs}:${item.size}`))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const candidate = candidates[0];
    if (candidate?.size > 0) {
      const key = `${candidate.fullPath}:${candidate.size}`;
      stablePolls = key === lastKey ? stablePolls + 1 : 1;
      lastKey = key;
      if (stablePolls >= 2) {
        return candidate;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return null;
}

async function downloadUpscaledImage(page, siteProfile, ctx, imageRef, prompt, outputDir, index, resolution) {
  const projectUrl = ctx.projectUrl || page.url().replace(/\/edit\/[^/?#]+.*$/, "");
  const upscaleTimeoutMs = siteProfile.upscaleTimeoutMs || 120000;

  // 1. Ensure we are on the project grid page (only needed when we must click a grid tile)
  if (!imageRef.mediaId && /\/edit\//.test(page.url())) {
    const backBtn = await findOptionalVisible(page, siteProfile.editorBackButtonSelectors || [], 3000);
    if (backBtn) {
      await backBtn.click();
      await page.waitForTimeout(600);
    } else {
      await page.goto(projectUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1000);
    }
  }

  // 2. Open the editor for this exact media: direct route when the media id is known (no dependence on
  //    the virtualized grid), otherwise click the tile matching imageRef.assetId.
  const editorUrl = imageRef.mediaId ? `${projectUrl.replace(/\/+$/, "")}/edit/${imageRef.mediaId}` : null;
  if (editorUrl) {
    await page.goto(editorUrl, { waitUntil: "domcontentloaded" });
  } else {
    const tile = page.locator(`img[src*="/asb/${imageRef.assetId}"]`).first();
    await tile.waitFor({ state: "visible", timeout: 15000 }).catch(() => {
      throw new CliError("ELEMENT_NOT_FOUND", `Unable to find Google Flow tile for asset ${imageRef.assetId}`, {
        exitCode: 3,
      });
    });
    await tile.click();
  }

  await page.waitForURL(/\/edit\/[^/]+/, { timeout: 15000 }).catch(() => {
    throw new CliError("ELEMENT_NOT_FOUND", `Failed to open Google Flow editor for image #${index}`, {
      exitCode: 3,
    });
  });
  await page.waitForTimeout(500);

  // 2b. The editor shows the prompt that produced this media; refuse to download anything else.
  await verifyEditorPrompt(page, prompt, index);

  // 3. Open the download menu in the editor header
  const downloadMenuBtn = await findRequiredVisible(
    page,
    siteProfile.downloadMenuButtonSelectors || [],
    "Google Flow download menu button",
    "ELEMENT_NOT_FOUND",
    10000,
  );
  await downloadMenuBtn.click();
  await page.waitForTimeout(350);

  // 4. Arm Playwright download listener + directory snapshot fallback, then click 2K/4K menu item
  const beforeFiles = await snapshotDirectoryFiles(ctx.downloadDirs || [ctx.downloadsDir]);
  const downloadEventPromise = page
    .waitForEvent("download", { timeout: upscaleTimeoutMs })
    .catch(() => null);

  const menuPattern = resolution === "4k" ? /^4K\b|4K/i : /^2K\b|2K/i;
  await clickMenuItemByRegex(page, "menuitem", menuPattern, `${resolution.toUpperCase()} upscale download`);

  // Wait for either Playwright download event or new file in downloadsDir
  const download = await downloadEventPromise;
  let buffer = null;
  let suggestedFilename = "";

  if (download) {
    suggestedFilename = download.suggestedFilename() || "";
    const tempPath = await download.path().catch(() => null);
    if (tempPath) {
      buffer = await fs.readFile(tempPath);
    } else {
      const fallbackTemp = path.join(ctx.downloadsDir || outputDir, `flow-tmp-${Date.now()}-${index}.bin`);
      await download.saveAs(fallbackTemp);
      buffer = await fs.readFile(fallbackTemp);
      await fs.unlink(fallbackTemp).catch(() => {});
    }
  } else {
    const fileFromDir = await waitForDirectoryDownload(ctx.downloadDirs || [ctx.downloadsDir], beforeFiles, 15000);
    if (fileFromDir) {
      suggestedFilename = fileFromDir.name;
      buffer = await fs.readFile(fileFromDir.fullPath);
      await fs.unlink(fileFromDir.fullPath).catch(() => {});
    }
  }

  if (!buffer || buffer.length === 0) {
    throw new CliError(
      "DOWNLOAD_FAILED",
      `Google Flow ${resolution.toUpperCase()} upscale download did not produce a file for image #${index}.`,
      { exitCode: 5 },
    );
  }

  let ext = suggestedFilename ? extensionFromFilename(suggestedFilename) : "";
  if (!ext || ext === ".bin") {
    if (buffer[0] === 0x89 && buffer[1] === 0x50) ext = ".png";
    else if (buffer[0] === 0xff && buffer[1] === 0xd8) ext = ".jpg";
    else ext = ".png";
  }
  const contentType = inferContentTypeFromExtension(ext);
  const dimensions = parseImageDimensions(buffer, contentType, ext);

  const filename = buildImageFilename(prompt, index, ext, new Date(), `${NAME}-${resolution}`);
  const filePath = await writeBufferFile(outputDir, filename, buffer);

  // Return to project page cleanly for the next image / next batch item
  const backBtn = imageRef.mediaId ? null : await findOptionalVisible(page, siteProfile.editorBackButtonSelectors || [], 3000);
  if (backBtn) {
    await backBtn.click().catch(() => {});
    await page.waitForURL((u) => !/\/edit\//.test(u.toString()), { timeout: 10000 }).catch(async () => {
      await page.goto(projectUrl, { waitUntil: "domcontentloaded" });
    });
  } else {
    await page.goto(projectUrl, { waitUntil: "domcontentloaded" });
  }
  await page.waitForTimeout(500);

  return {
    path: filePath,
    contentType,
    resolution,
    width: dimensions?.width || 0,
    height: dimensions?.height || 0,
    bytes: buffer.length,
    source: imageRef.s0Url || imageRef.src,
    assetId: imageRef.assetId,
    mediaId: imageRef.mediaId || null,
    matchMethod: imageRef.matchMethod || null,
    promptVerified: true,
    upscaled: true,
    captureMethod: `flow-${resolution}-upscale-download`,
  };
}

async function verifyEditorPrompt(page, prompt, index, timeoutMs = 10000) {
  const fingerprint = promptFingerprint(prompt, 60);
  if (!fingerprint) return;
  const deadline = Date.now() + timeoutMs;
  let lastText = "";
  while (Date.now() < deadline) {
    lastText = normalizeWhitespace(await page.evaluate(() => document.body.innerText || "").catch(() => ""));
    if (lastText.includes(fingerprint)) {
      return;
    }
    await page.waitForTimeout(400);
  }
  throw new CliError(
    "PROMPT_MISMATCH",
    `Google Flow editor for image #${index} does not show the submitted prompt; refusing to download a different image.`,
    { exitCode: 5, details: { expectedPromptStart: fingerprint, url: page.url() } },
  );
}

export function planFlowPersistence(resolution, nativeResolution = "1k") {
  if (resolution === "1k") return { method: "s0-fetch", label: "1k" };
  if (resolution === "2k" && nativeResolution === "2k") return { method: "s0-fetch", label: "2k" };
  return { method: "upscale-download", label: resolution };
}

async function persistImages(page, siteProfile, ctx, prompt, imageRefs, outputDir) {
  const resolution = resolveFlowResolution(ctx.resolution, siteProfile.defaultResolution || "1k");
  const plan = planFlowPersistence(resolution, ctx.nativeResolution || "1k");
  const persisted = [];

  for (let i = 0; i < imageRefs.length; i += 1) {
    const index = i + 1;
    if (plan.method === "s0-fetch") {
      const saved = await fetchOriginalImage(page, imageRefs[i], prompt, outputDir, index, plan.label);
      const longEdge = Math.max(saved.width || 0, saved.height || 0);
      if (plan.label === "2k" && longEdge < (siteProfile.minNative2kLongEdge || 1800)) {
        throw new CliError(
          "RESOLUTION_MISMATCH",
          `Google Flow returned ${saved.width}x${saved.height} for a native 2K request (image #${index}); file kept at ${saved.path}.`,
          { exitCode: 5 },
        );
      }
      persisted.push({ ...saved, upscaled: false });
    } else {
      persisted.push(await downloadUpscaledImage(page, siteProfile, ctx, imageRefs[i], prompt, outputDir, index, resolution));
    }
  }

  return persisted;
}

async function prepareForNextBatchItem(page, siteProfile, prevMeta = {}, nextOptions = {}) {
  const targetProjectUrl = nextOptions?.projectUrl || null;
  const sameProjectName =
    nextOptions?.project && prevMeta?.projectName && nextOptions.project.trim() === prevMeta.projectName.trim();
  const sameUrl = targetProjectUrl && prevMeta?.projectUrl && prevMeta.projectUrl.startsWith(targetProjectUrl);
  const reuseUrl = (sameUrl || (!targetProjectUrl && sameProjectName)) ? prevMeta?.projectUrl : null;

  if (reuseUrl) {
    // Reload project URL only when previous run attached reference chips that could remain in prompt box
    if (Array.isArray(prevMeta?.uploadedRefAssetIds) && prevMeta.uploadedRefAssetIds.length > 0) {
      await page.goto(reuseUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(800);
    }
    return { projectUrl: reuseUrl };
  }

  await gotoImagePage(page, siteProfile);
  return {};
}

export const flowProvider = {
  name: NAME,
  displayName: DISPLAY_NAME,
  defaultUrl: DEFAULT_URL,
  validateOptions,
  loadSiteProfile,
  gotoImagePage,
  detectLoginState,
  prepareForGeneration,
  prepareForNextBatchItem,
  submitPrompt,
  waitForResults,
  persistImages,
  captureFailureScreenshot,
};
