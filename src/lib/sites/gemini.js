// @input:    Playwright Page bound to gemini.google.com/image-gen; siteProfile from config/sites/gemini.json
// @output:   geminiProvider with the unified site-provider interface (see ./registry.js)
// @rule:     仅放 Gemini 站点专属逻辑；通用 helpers 抽到 site-utils.js；DOM 选择器漂移先改 config/sites/gemini.json。

import fs from "node:fs/promises";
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
  extractIndirectImageUrl,
  findOptionalVisible,
  findRequiredVisible,
  inferContentTypeFromExtension,
  isLocatorVisible,
  parseImageDimensions,
  snapshotDirectoryFiles,
  snapshotPlaywrightArtifactFiles,
} from "./site-utils.js";

const NAME = "gemini";
const DISPLAY_NAME = "Gemini";
const DEFAULT_URL = "https://gemini.google.com/image-gen";

async function loadSiteProfile(siteProfilePath) {
  return JSON.parse(await fs.readFile(siteProfilePath, "utf8"));
}

async function gotoImagePage(page, siteProfile) {
  await page.goto(siteProfile.url || DEFAULT_URL, { waitUntil: "domcontentloaded" });
}

async function detectLoginState(page, siteProfile) {
  if (page.url().includes("accounts.google.com")) {
    return false;
  }

  const bodyText = await page.locator("body").innerText().catch(() => "");
  if (/^\s*登录\s*$/.test(bodyText.trim())) {
    return false;
  }

  const signIn = await findOptionalVisible(page, siteProfile.signInSelectors, 1500);
  if (signIn) {
    return false;
  }

  // 5000ms because the Gemini image-gen page lazy-loads style thumbnails before the
  // prompt input becomes interactable; 2000ms used to false-negative on logged-in users.
  const promptInput = await findOptionalVisible(page, siteProfile.promptInputSelectors, 5000);
  if (promptInput) {
    const disabled = await promptInput.isDisabled().catch(() => false);
    const placeholder = await promptInput.getAttribute("placeholder").catch(() => "");
    if (!disabled || placeholder) {
      return true;
    }
  }
  return false;
}

async function dismissOptionalUi(page, siteProfile) {
  for (const selector of siteProfile.dismissSelectors || []) {
    const locator = page.locator(selector).first();
    if (await isLocatorVisible(locator)) {
      await locator.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(300);
    }
  }
}

async function findPromptInput(page, siteProfile) {
  const locator = await findRequiredVisible(
    page,
    siteProfile.promptInputSelectors,
    "Gemini prompt input",
    "ELEMENT_NOT_FOUND",
    15000,
  );
  return locator;
}

async function setPrompt(page, siteProfile, prompt) {
  const input = await findPromptInput(page, siteProfile);
  const tagName = await input.evaluate((node) => node.tagName.toLowerCase()).catch(() => "div");
  await input.click();

  if (tagName === "textarea" || tagName === "input") {
    await input.fill(prompt);
    return;
  }

  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+A`).catch(() => {});
  await page.keyboard.press("Backspace").catch(() => {});
  await page.keyboard.insertText(prompt);
}

async function snapshotResultImages(page, siteProfile) {
  return page.evaluate(({ selectors, minimumImageSize }) => {
    const items = new Map();
    let counter = 0;

    for (const selector of selectors) {
      for (const img of document.querySelectorAll(selector)) {
        const src = img.currentSrc || img.getAttribute("src") || "";
        const rect = img.getBoundingClientRect();
        const alt = img.getAttribute("alt") || "";
        let captureId = img.getAttribute("data-web-image-capture-id") || "";
        if (!src) continue;
        if (rect.width < minimumImageSize || rect.height < minimumImageSize) continue;
        if (!captureId) {
          captureId = `wi-${Date.now()}-${counter}`;
          img.setAttribute("data-web-image-capture-id", captureId);
          counter += 1;
        }
        items.set(src, {
          src,
          alt,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          naturalWidth: img.naturalWidth || 0,
          naturalHeight: img.naturalHeight || 0,
          captureId,
        });
      }
    }
    return [...items.values()];
  }, {
    selectors: siteProfile.resultImageSelectors,
    minimumImageSize: siteProfile.minimumImageSize || 200,
  });
}

async function triggerGeneration(page, siteProfile) {
  const button = await findOptionalVisible(page, siteProfile.generateButtonSelectors, 5000);
  if (button) {
    await button.click();
    return;
  }
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+Enter`).catch(() => {});
}

async function maybeSelectImageStyle(page) {
  const styleTargetId = await page.evaluate(() => {
    const bodyText = document.body.innerText || "";
    if (!/为图片选择风格|选择风格|Choose a style/i.test(bodyText)) {
      return null;
    }
    const candidates = Array.from(document.querySelectorAll("button, [role='button'], a"))
      .filter((node) => {
        if (!(node instanceof HTMLElement)) return false;
        const rect = node.getBoundingClientRect();
        return (
          Boolean(node.offsetWidth || node.offsetHeight || node.getClientRects().length) &&
          rect.width >= 100 &&
          rect.height >= 100 &&
          node.querySelector("img")
        );
      });
    const target = candidates[0];
    if (!(target instanceof HTMLElement)) return null;

    document
      .querySelectorAll("[data-web-image-style-target]")
      .forEach((node) => node.removeAttribute("data-web-image-style-target"));

    const captureId = `wi-style-${Date.now()}`;
    target.setAttribute("data-web-image-style-target", captureId);
    return captureId;
  });

  if (!styleTargetId) return false;
  const target = page.locator(`[data-web-image-style-target="${styleTargetId}"]`).first();
  await target.click().catch(async () => {
    await target.evaluate((element) => element.click());
  });
  await page.waitForTimeout(500);
  return true;
}

async function prepareForGeneration(page, siteProfile) {
  await dismissOptionalUi(page, siteProfile);
}

async function submitPrompt(page, siteProfile, prompt) {
  const beforeImages = await snapshotResultImages(page, siteProfile);
  const beforeRisk = await countRiskPatternMatches(page, siteProfile);
  await setPrompt(page, siteProfile, prompt);
  await triggerGeneration(page, siteProfile);
  return { beforeImages, beforeRisk };
}

async function waitForResults(page, siteProfile, ctx) {
  const { beforeImages, beforeRisk = { count: 0, matches: [] }, timeoutMs, pollIntervalMs } = ctx;
  const before = new Set(beforeImages.map((item) => item.src));
  const deadline = Date.now() + timeoutMs;
  let lastSignature = "";
  let stablePolls = 0;

  while (Date.now() < deadline) {
    await dismissOptionalUi(page, siteProfile);
    const currentRisk = await countRiskPatternMatches(page, siteProfile);
    detectNewRiskBlock(beforeRisk, currentRisk, NAME);

    const selectedStyle = await maybeSelectImageStyle(page);
    if (selectedStyle) {
      await page.waitForTimeout(Math.max(pollIntervalMs, 1000));
    }
    const current = await snapshotResultImages(page, siteProfile);
    const newImages = current.filter((item) => !before.has(item.src));

    if (newImages.length > 0) {
      const signature = newImages.map((item) => item.src).sort().join("|");
      stablePolls = signature === lastSignature ? stablePolls + 1 : 1;
      lastSignature = signature;
      if (stablePolls >= 2) {
        return newImages;
      }
    }
    await page.waitForTimeout(pollIntervalMs);
  }
  throw new CliError("GENERATION_TIMEOUT", "Timed out waiting for Gemini image generation", {
    exitCode: 4,
  });
}

function shouldAttemptFullSizeDownload(imageRef, siteProfile) {
  return Boolean(
    imageRef?.captureId &&
    Array.isArray(siteProfile?.fullSizeDownloadButtonSelectors) &&
    siteProfile.fullSizeDownloadButtonSelectors.length > 0,
  );
}

function getViewerDownloadSelectors(siteProfile) {
  const selectors = siteProfile?.fullSizeDownloadButtonSelectors || [];
  const overlaySelectors = selectors.filter((selector) => selector.includes(".cdk-overlay-container"));
  return overlaySelectors.length > 0 ? overlaySelectors : selectors;
}

function requiresFullSizeDownload(siteProfile) {
  return siteProfile?.requireFullSizeDownload !== false;
}

async function waitForDownloadedFile(downloadsDirOrDirs, beforeFiles, timeoutMs, pollIntervalMs = 500) {
  const before = new Set(beforeFiles.map((item) => `${item.fullPath}:${item.mtimeMs}:${item.size}`));
  const deadline = Date.now() + timeoutMs;
  let lastCandidateKey = "";
  let stablePolls = 0;

  while (Date.now() < deadline) {
    const currentFiles = await snapshotDirectoryFiles(downloadsDirOrDirs);
    const candidates = currentFiles
      .filter((item) => !before.has(`${item.fullPath}:${item.mtimeMs}:${item.size}`))
      .sort((left, right) => {
        const leftPriority = left.name.startsWith("Gemini_Generated_Image_") ? 1 : 0;
        const rightPriority = right.name.startsWith("Gemini_Generated_Image_") ? 1 : 0;
        if (leftPriority !== rightPriority) return rightPriority - leftPriority;
        return right.mtimeMs - left.mtimeMs;
      });

    const candidate = candidates[0];
    if (candidate?.size > 0) {
      const key = `${candidate.fullPath}:${candidate.size}`;
      stablePolls = key === lastCandidateKey ? stablePolls + 1 : 1;
      lastCandidateKey = key;
      if (stablePolls >= 2) return candidate;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  return null;
}

async function waitForArtifactFile(beforeFiles, timeoutMs, pollIntervalMs = 200) {
  const before = new Set(beforeFiles.map((item) => `${item.fullPath}:${item.mtimeMs}:${item.size}`));
  const deadline = Date.now() + timeoutMs;
  let lastCandidateKey = "";
  let stablePolls = 0;

  while (Date.now() < deadline) {
    const currentFiles = await snapshotPlaywrightArtifactFiles();
    const candidates = currentFiles
      .filter((item) => !before.has(`${item.fullPath}:${item.mtimeMs}:${item.size}`))
      .sort((left, right) => right.mtimeMs - left.mtimeMs);

    const candidate = candidates[0];
    if (candidate?.size > 0) {
      const key = `${candidate.fullPath}:${candidate.size}`;
      stablePolls = key === lastCandidateKey ? stablePolls + 1 : 1;
      lastCandidateKey = key;
      if (stablePolls >= 2) return candidate;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  return null;
}

async function resolveImageDownloadBuffer(page, response) {
  const initialBuffer = await response.body();
  const indirectUrl = extractIndirectImageUrl(initialBuffer);

  if (!indirectUrl) {
    return {
      buffer: initialBuffer,
      contentType: response.headers()["content-type"] || "image/png",
    };
  }

  const payload = await page.evaluate(async (url) => {
    const isIndirectUrl = (value) => /^https?:\/\/\S+$/i.test(value);
    let currentUrl = url;
    for (let hop = 0; hop < 5; hop += 1) {
      const redirectedResponse = await fetch(currentUrl);
      if (!redirectedResponse.ok) {
        throw new Error(`Failed to follow Gemini image download URL ${currentUrl}`);
      }
      const contentType = redirectedResponse.headers.get("content-type") || "";
      const textCandidate = (await redirectedResponse.clone().text()).trim();
      if (isIndirectUrl(textCandidate)) {
        currentUrl = textCandidate;
        continue;
      }
      if (contentType.startsWith("text/") || contentType.includes("json")) {
        throw new Error(`Gemini image download returned ${contentType || "text"} instead of image data`);
      }
      const blob = await redirectedResponse.blob();
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error || new Error("Failed to read image blob"));
        reader.readAsDataURL(blob);
      });
      const [, base64 = ""] = String(dataUrl || "").split(",", 2);
      return { base64, contentType: blob.type || contentType || "image/png" };
    }
    throw new Error(`Too many Gemini image download indirections for ${url}`);
  }, indirectUrl).catch((error) => {
    throw new CliError(
      "DOWNLOAD_FAILED",
      error instanceof Error ? error.message : `Failed to follow Gemini image download URL ${indirectUrl}`,
      { exitCode: 5 },
    );
  });

  return {
    buffer: Buffer.from(payload.base64, "base64"),
    contentType: payload.contentType || "image/png",
  };
}

async function fetchImagePayload(page, imageRef) {
  if (imageRef.src.startsWith("data:image/")) {
    const [meta, base64] = imageRef.src.split(",", 2);
    const match = /data:(.+?);base64/.exec(meta);
    return { contentType: match?.[1] || "image/png", base64 };
  }

  if (imageRef.src.startsWith("blob:")) {
    if (imageRef.captureId) {
      return page.evaluate(async ({ captureId }) => {
        const img = document.querySelector(`[data-web-image-capture-id="${captureId}"]`);
        if (!(img instanceof HTMLImageElement)) {
          throw new Error("Generated image element not found for blob extraction");
        }
        if (!img.complete) {
          await img.decode().catch(() => {});
        }
        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;
        if (!width || !height) {
          throw new Error("Generated image has no measurable natural size");
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) {
          throw new Error("Unable to create canvas context for blob extraction");
        }
        context.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL("image/png");
        const [, base64 = ""] = dataUrl.split(",", 2);
        return { contentType: "image/png", base64, width, height };
      }, { captureId: imageRef.captureId });
    }

    return page.evaluate(async (src) => {
      const response = await fetch(src);
      const blob = await response.blob();
      const buffer = await blob.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let binary = "";
      for (const byte of bytes) {
        binary += String.fromCharCode(byte);
      }
      return { contentType: blob.type || "image/png", base64: btoa(binary) };
    }, imageRef.src);
  }

  const response = await fetch(imageRef.src);
  if (!response.ok) {
    throw new CliError("DOWNLOAD_FAILED", `Failed to download image from ${imageRef.src}`, {
      exitCode: 5,
    });
  }
  const arrayBuffer = await response.arrayBuffer();
  return {
    contentType: response.headers.get("content-type") || "image/png",
    base64: Buffer.from(arrayBuffer).toString("base64"),
  };
}

async function screenshotImageFromPage(page, prompt, imageRef, outputDir, index) {
  if (!imageRef.captureId) {
    throw new CliError("DOWNLOAD_FAILED", "Missing capture id for locator screenshot fallback", {
      exitCode: 5,
    });
  }
  const locator = page.locator(`[data-web-image-capture-id="${imageRef.captureId}"]`).first();
  if (!(await isLocatorVisible(locator))) {
    throw new CliError("DOWNLOAD_FAILED", "Unable to locate generated image for screenshot fallback", {
      exitCode: 5,
    });
  }
  const filename = buildImageFilename(prompt, index, ".png", new Date(), NAME);
  const buffer = await locator.screenshot();
  const filePath = await writeBufferFile(outputDir, filename, buffer);
  return {
    path: filePath,
    contentType: "image/png",
    source: imageRef.src,
    width: imageRef.width,
    height: imageRef.height,
    captureMethod: "locator-screenshot",
  };
}

async function closeFullSizeViewer(page, siteProfile) {
  for (const selector of siteProfile.fullSizeCloseSelectors || []) {
    const locator = page.locator(selector).first();
    if (await isLocatorVisible(locator)) {
      await locator.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(300);
      return;
    }
  }
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(300);
}

async function downloadFullSizeImage(page, siteProfile, downloadsDir, prompt, imageRef, outputDir, index) {
  if (!imageRef.captureId) {
    throw new CliError("DOWNLOAD_FAILED", "Missing capture id for full-size Gemini download", {
      exitCode: 5,
    });
  }
  const imageLocator = page.locator(`[data-web-image-capture-id="${imageRef.captureId}"]`).first();
  if (!(await isLocatorVisible(imageLocator))) {
    throw new CliError("DOWNLOAD_FAILED", "Unable to locate generated image for full-size download", {
      exitCode: 5,
    });
  }

  let viewerOpened = false;

  try {
    await imageLocator.click();
    viewerOpened = true;

    const fullSizeWaitTimeoutMs = Math.max(siteProfile?.fullSizeDownloadTimeoutMs || 60000, 15000);
    const beforeDownloadedFiles = await snapshotDirectoryFiles(downloadsDir);
    const beforeArtifactFiles = await snapshotPlaywrightArtifactFiles();
    const viewerDownloadSelectors = getViewerDownloadSelectors(siteProfile);
    const downloadButton = await findRequiredVisible(
      page,
      viewerDownloadSelectors,
      "full-size viewer download button",
      "ELEMENT_NOT_FOUND",
      10000,
    );

    const responsePromise = page.waitForResponse((response) => {
      const url = response.url();
      return (
        response.status() === 200 &&
        /(gg-dl|rd-gg-dl|usercontent\.google\.com)/i.test(url)
      );
    }, { timeout: fullSizeWaitTimeoutMs }).catch(() => null);

    const pageDownloadPromise = page.waitForEvent("download", { timeout: fullSizeWaitTimeoutMs }).catch(() => null);
    const contextDownloadPromise = page.context()
      .waitForEvent("download", { timeout: fullSizeWaitTimeoutMs })
      .catch(() => null);
    const downloadedFilePromise = waitForDownloadedFile(downloadsDir, beforeDownloadedFiles, fullSizeWaitTimeoutMs);
    const artifactFilePromise = waitForArtifactFile(beforeArtifactFiles, fullSizeWaitTimeoutMs);

    await downloadButton.click().catch(async () => {
      await downloadButton.evaluate((element) => element.click());
    });

    const [downloadedFile, artifactFile, response, contextDownload, pageDownload] = await Promise.all([
      downloadedFilePromise,
      artifactFilePromise,
      responsePromise,
      contextDownloadPromise,
      pageDownloadPromise,
    ]);
    const download = contextDownload || pageDownload;

    let filePath;
    let contentType = "image/png";
    let dimensions = {
      width: imageRef.naturalWidth || imageRef.width,
      height: imageRef.naturalHeight || imageRef.height,
    };

    if (downloadedFile) {
      const extension = extensionFromFilename(downloadedFile.name);
      const filename = buildImageFilename(prompt, index, extension, new Date(), NAME);
      const buffer = await fs.readFile(downloadedFile.fullPath);
      filePath = await writeBufferFile(outputDir, filename, buffer);
      contentType = inferContentTypeFromExtension(extension);
      dimensions = parseImageDimensions(buffer, contentType, extension) || dimensions;
    } else if (artifactFile) {
      const extension = extensionFromFilename(artifactFile.name);
      const filename = buildImageFilename(prompt, index, extension, new Date(), NAME);
      const buffer = await fs.readFile(artifactFile.fullPath);
      filePath = await writeBufferFile(outputDir, filename, buffer);
      contentType = inferContentTypeFromExtension(extension);
      dimensions = parseImageDimensions(buffer, contentType, extension) || dimensions;
    } else if (download) {
      const extension = extensionFromFilename(download.suggestedFilename());
      const filename = buildImageFilename(prompt, index, extension, new Date(), NAME);
      filePath = path.resolve(outputDir, filename);
      await fs.mkdir(outputDir, { recursive: true });
      await download.saveAs(filePath);
      contentType = extension === ".jpg" || extension === ".jpeg" ? "image/jpeg" : "image/png";
      const buffer = await fs.readFile(filePath).catch(() => null);
      if (buffer) {
        dimensions = parseImageDimensions(buffer, contentType, extension) || dimensions;
      }
    } else if (response) {
      const payload = await resolveImageDownloadBuffer(page, response);
      contentType = payload.contentType || contentType;
      const extension = extensionForContentType(contentType);
      const filename = buildImageFilename(prompt, index, extension, new Date(), NAME);
      filePath = await writeBufferFile(outputDir, filename, payload.buffer);
      dimensions = parseImageDimensions(payload.buffer, contentType, extension) || dimensions;
    } else {
      throw new CliError("DOWNLOAD_FAILED", "Gemini full-size image download did not produce a response", {
        exitCode: 5,
      });
    }

    try {
      const viewerImage = await page.evaluate(() => {
        const items = Array.from(document.querySelectorAll("img")).map((img) => {
          const rect = img.getBoundingClientRect();
          return {
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            naturalWidth: img.naturalWidth || 0,
            naturalHeight: img.naturalHeight || 0,
            src: img.currentSrc || img.getAttribute("src") || "",
          };
        }).filter((item) => item.width >= 200 && item.height >= 200);
        items.sort((a, b) => (b.naturalWidth * b.naturalHeight) - (a.naturalWidth * a.naturalHeight));
        return items[0] || null;
      });

      if (
        viewerImage?.naturalWidth &&
        viewerImage?.naturalHeight &&
        (viewerImage.naturalWidth > dimensions.width || viewerImage.naturalHeight > dimensions.height)
      ) {
        dimensions = { width: viewerImage.naturalWidth, height: viewerImage.naturalHeight };
      }
    } catch {
      // keep the best-known dimensions
    }

    return {
      path: filePath,
      contentType,
      source: imageRef.src,
      width: dimensions.width,
      height: dimensions.height,
      captureMethod: "page-download",
    };
  } finally {
    if (viewerOpened) {
      await closeFullSizeViewer(page, siteProfile).catch(() => {});
    }
  }
}

async function persistImages(page, siteProfile, ctx, prompt, imageRefs, outputDir) {
  const persisted = [];
  const requireFullSize = requiresFullSizeDownload(siteProfile);
  const downloadsDir = ctx.downloadDirs;

  for (const [index, imageRef] of imageRefs.entries()) {
    let fullSizeError = null;

    try {
      if (shouldAttemptFullSizeDownload(imageRef, siteProfile)) {
        try {
          persisted.push(
            await downloadFullSizeImage(page, siteProfile, downloadsDir, prompt, imageRef, outputDir, index + 1),
          );
          continue;
        } catch (error) {
          fullSizeError = error;
        }
      }

      if (fullSizeError && requireFullSize) {
        throw fullSizeError;
      }

      const payload = await fetchImagePayload(page, imageRef);
      const extension = extensionForContentType(payload.contentType);
      const filename = buildImageFilename(prompt, index + 1, extension, new Date(), NAME);
      const filePath = await writeBase64File(outputDir, filename, payload.base64);
      persisted.push({
        path: filePath,
        contentType: payload.contentType,
        source: imageRef.src,
        width: payload.width || imageRef.naturalWidth || imageRef.width,
        height: payload.height || imageRef.naturalHeight || imageRef.height,
        captureMethod: "download",
      });
    } catch (error) {
      if (!imageRef.src.startsWith("blob:")) {
        throw fullSizeError || error;
      }
      try {
        persisted.push(
          await screenshotImageFromPage(page, prompt, imageRef, outputDir, index + 1),
        );
      } catch {
        throw fullSizeError || error;
      }
    }
  }

  return persisted;
}

export const geminiProvider = {
  name: NAME,
  displayName: DISPLAY_NAME,
  defaultUrl: DEFAULT_URL,
  loadSiteProfile,
  gotoImagePage,
  detectLoginState,
  prepareForGeneration,
  submitPrompt,
  waitForResults,
  persistImages,
  captureFailureScreenshot,
  // exported for tests
  __internal: {
    snapshotResultImages,
    setPrompt,
    triggerGeneration,
  },
};
