// @input:    Playwright Page bound to chatgpt.com; siteProfile from config/sites/chatgpt.json
// @output:   chatgptProvider with the unified site-provider interface (see ./registry.js)
// @rule:     selector 漂移先改 config/sites/chatgpt.json；首阶段 selectors 是最佳猜测，待 V1.1 现网实测固化。

import fs from "node:fs/promises";
import { CliError } from "../errors.js";
import {
  buildImageFilename,
  extensionForContentType,
  writeBufferFile,
} from "../files.js";
import {
  captureFailureScreenshot,
  countRiskPatternMatches,
  detectNewRiskBlock,
  findOptionalVisible,
  findRequiredVisible,
  isLocatorVisible,
} from "./site-utils.js";

const NAME = "chatgpt";
const DISPLAY_NAME = "ChatGPT";
const DEFAULT_URL = "https://chatgpt.com/";

async function loadSiteProfile(siteProfilePath) {
  return JSON.parse(await fs.readFile(siteProfilePath, "utf8"));
}

async function gotoImagePage(page, siteProfile) {
  await page.goto(siteProfile.url || DEFAULT_URL, { waitUntil: "domcontentloaded" });
}

async function detectLoginState(page, siteProfile) {
  const url = page.url();
  if (url.includes("auth.openai.com") || url.includes("login") || url.includes("/auth")) {
    return false;
  }

  const signIn = await findOptionalVisible(page, siteProfile.signInSelectors || [], 1500);
  if (signIn) {
    return false;
  }

  const promptInput = await findOptionalVisible(page, siteProfile.promptInputSelectors, 4000);
  if (promptInput) {
    const disabled = await promptInput.isDisabled().catch(() => false);
    if (!disabled) {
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

async function prepareForGeneration(page, siteProfile) {
  await dismissOptionalUi(page, siteProfile);
}

function applyPromptTemplate(template, prompt) {
  if (!template || typeof template !== "string") {
    return prompt;
  }
  if (template.includes("{prompt}")) {
    return template.replace("{prompt}", prompt);
  }
  return `${template}${prompt}`;
}

function pickPromptTemplate(siteProfile, rng = Math.random) {
  const list = Array.isArray(siteProfile?.promptTemplates)
    ? siteProfile.promptTemplates.filter((item) => typeof item === "string" && item.length > 0)
    : [];
  if (list.length > 0) {
    const index = Math.floor(rng() * list.length);
    return list[Math.min(index, list.length - 1)];
  }
  if (typeof siteProfile?.promptTemplate === "string" && siteProfile.promptTemplate.length > 0) {
    return siteProfile.promptTemplate;
  }
  return null;
}

async function findPromptInput(page, siteProfile) {
  return findRequiredVisible(
    page,
    siteProfile.promptInputSelectors,
    "ChatGPT prompt input",
    "ELEMENT_NOT_FOUND",
    15000,
  );
}

async function setPrompt(page, siteProfile, fullPrompt) {
  const input = await findPromptInput(page, siteProfile);
  const tagName = await input.evaluate((node) => node.tagName.toLowerCase()).catch(() => "div");
  await input.click();

  if (tagName === "textarea" || tagName === "input") {
    await input.fill(fullPrompt);
    return;
  }

  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+A`).catch(() => {});
  await page.keyboard.press("Backspace").catch(() => {});
  await page.keyboard.insertText(fullPrompt);
}

async function triggerGeneration(page, siteProfile) {
  const button = await findOptionalVisible(page, siteProfile.sendButtonSelectors || [], 4000);
  if (button) {
    await button.click().catch(async () => {
      await button.evaluate((element) => element.click());
    });
    return;
  }
  await page.keyboard.press("Enter").catch(() => {});
}

async function snapshotAssistantImages(page, siteProfile) {
  return page.evaluate(({ messageSelectors, imageSelectors, minimumImageSize }) => {
    const items = new Map();
    let counter = 0;

    const messageNodes = [];
    for (const selector of messageSelectors) {
      try {
        for (const node of document.querySelectorAll(selector)) {
          if (node) messageNodes.push(node);
        }
      } catch {
        // Skip selectors not supported by the current Chrome (e.g., :has-text is Playwright-only).
      }
    }
    if (messageNodes.length === 0 && document.body) {
      messageNodes.push(document.body);
    }

    for (const messageNode of messageNodes) {
      if (!messageNode) continue;
      for (const selector of imageSelectors) {
        let found;
        try {
          found = messageNode.querySelectorAll(selector);
        } catch {
          continue;
        }
        for (const img of found) {
          const src = img.currentSrc || img.getAttribute("src") || "";
          const rect = img.getBoundingClientRect();
          if (!src) continue;
          if (src.startsWith("data:image/svg")) continue;
          if (rect.width < minimumImageSize || rect.height < minimumImageSize) continue;

          let captureId = img.getAttribute("data-web-image-capture-id") || "";
          if (!captureId) {
            captureId = `wi-${Date.now()}-${counter}`;
            img.setAttribute("data-web-image-capture-id", captureId);
            counter += 1;
          }

          items.set(src, {
            src,
            alt: img.getAttribute("alt") || "",
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            naturalWidth: img.naturalWidth || 0,
            naturalHeight: img.naturalHeight || 0,
            captureId,
          });
        }
      }
    }
    return [...items.values()];
  }, {
    messageSelectors: siteProfile.assistantMessageSelectors || ['[data-message-author-role="assistant"]'],
    imageSelectors: siteProfile.resultImageSelectors,
    minimumImageSize: siteProfile.minimumImageSize || 256,
  });
}

async function detectStreamingState(page, siteProfile) {
  const stopButton = await findOptionalVisible(page, siteProfile.stopButtonSelectors || [], 500);
  return Boolean(stopButton);
}

async function submitPrompt(page, siteProfile, prompt) {
  const beforeImages = await snapshotAssistantImages(page, siteProfile);
  const beforeRisk = await countRiskPatternMatches(page, siteProfile);
  const template = pickPromptTemplate(siteProfile);
  const fullPrompt = applyPromptTemplate(template, prompt);
  await setPrompt(page, siteProfile, fullPrompt);
  await triggerGeneration(page, siteProfile);
  return { beforeImages, beforeRisk };
}

async function waitForResults(page, siteProfile, ctx) {
  const { beforeImages, beforeRisk = { count: 0, matches: [] }, timeoutMs, pollIntervalMs } = ctx;
  const before = new Set(beforeImages.map((item) => item.src));
  const deadline = Date.now() + timeoutMs;
  let lastSignature = "";
  let stablePolls = 0;
  const requiredStablePolls = siteProfile.requiredStablePolls || 3;

  while (Date.now() < deadline) {
    await dismissOptionalUi(page, siteProfile);
    const currentRisk = await countRiskPatternMatches(page, siteProfile);
    detectNewRiskBlock(beforeRisk, currentRisk, NAME);

    const current = await snapshotAssistantImages(page, siteProfile);
    const newImages = current.filter((item) => !before.has(item.src));

    if (newImages.length > 0) {
      const stillStreaming = await detectStreamingState(page, siteProfile);
      const signature = newImages
        .map((item) => `${item.src}|${item.naturalWidth}x${item.naturalHeight}`)
        .sort()
        .join("##");
      stablePolls = signature === lastSignature ? stablePolls + 1 : 1;
      lastSignature = signature;

      if (!stillStreaming && stablePolls >= requiredStablePolls) {
        return newImages;
      }
    }
    await page.waitForTimeout(pollIntervalMs);
  }

  throw new CliError("GENERATION_TIMEOUT", "Timed out waiting for ChatGPT image generation", {
    exitCode: 4,
    details: {
      hint: "ChatGPT may have replied with text only, or the image is gated behind a paid plan / model picker. Inspect the failure screenshot and adjust config/sites/chatgpt.json if selectors drifted.",
    },
  });
}

async function fetchImageInPage(page, src) {
  return page.evaluate(async (imageSrc) => {
    const response = await fetch(imageSrc, { credentials: "include" });
    if (!response.ok) {
      throw new Error(`Failed to fetch ChatGPT image: HTTP ${response.status}`);
    }
    const blob = await response.blob();
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    return {
      contentType: blob.type || response.headers.get("content-type") || "image/png",
      base64: btoa(binary),
    };
  }, src);
}

async function persistImages(page, siteProfile, _ctx, prompt, imageRefs, outputDir) {
  const persisted = [];

  for (const [index, imageRef] of imageRefs.entries()) {
    try {
      let payload;
      if (imageRef.src.startsWith("data:image/")) {
        const [meta, base64] = imageRef.src.split(",", 2);
        const match = /data:(.+?);base64/.exec(meta);
        payload = { contentType: match?.[1] || "image/png", base64 };
      } else {
        payload = await fetchImageInPage(page, imageRef.src);
      }

      const buffer = Buffer.from(payload.base64, "base64");
      const extension = extensionForContentType(payload.contentType);
      const filename = buildImageFilename(prompt, index + 1, extension, new Date(), NAME);
      const filePath = await writeBufferFile(outputDir, filename, buffer);

      persisted.push({
        path: filePath,
        contentType: payload.contentType,
        source: imageRef.src,
        width: imageRef.naturalWidth || imageRef.width,
        height: imageRef.naturalHeight || imageRef.height,
        captureMethod: "page-fetch",
      });
    } catch (error) {
      throw new CliError(
        "DOWNLOAD_FAILED",
        error instanceof Error ? error.message : `Failed to persist ChatGPT image ${imageRef.src}`,
        { exitCode: 5 },
      );
    }
  }

  return persisted;
}

export const chatgptProvider = {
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
  __internal: {
    snapshotAssistantImages,
    setPrompt,
    triggerGeneration,
    applyPromptTemplate,
    pickPromptTemplate,
  },
};
