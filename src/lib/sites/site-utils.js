// @input:    Playwright Page / Locator / image buffers
// @output:   provider-agnostic helpers shared by all site providers
// @rule:     只放真正在两个以上 provider 之间共享的工具。provider-specific 逻辑必须留在各自 provider 文件中。

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliError } from "../errors.js";

export async function isLocatorVisible(locator) {
  try {
    return await locator.isVisible();
  } catch {
    return false;
  }
}

export async function findOptionalVisible(page, selectors, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const locator = page.locator(selector).first();
      if (await isLocatorVisible(locator)) {
        return locator;
      }
    }
    await page.waitForTimeout(250);
  }
  return null;
}

export async function findRequiredVisible(page, selectors, label, errorCode, timeoutMs = 10000) {
  const locator = await findOptionalVisible(page, selectors, timeoutMs);
  if (!locator) {
    const error = new Error(`Unable to find ${label}`);
    error.code = errorCode;
    throw error;
  }
  return locator;
}

export function extractIndirectImageUrl(buffer) {
  const bodyText = buffer.toString("utf8").trim();
  return /^https?:\/\/\S+$/i.test(bodyText) ? bodyText : null;
}

export function parsePngDimensions(buffer) {
  if (buffer.length < 24 || buffer.toString("ascii", 1, 4) !== "PNG") {
    return null;
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

export function parseJpegDimensions(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return null;
  }

  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    offset += 2;

    if (marker === 0xd8 || marker === 0xd9) {
      continue;
    }

    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) {
      break;
    }

    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      return {
        height: buffer.readUInt16BE(offset + 3),
        width: buffer.readUInt16BE(offset + 5),
      };
    }
    offset += segmentLength;
  }
  return null;
}

export function parseImageDimensions(buffer, contentType, extension) {
  if ((contentType || "").includes("png") || extension === ".png") {
    return parsePngDimensions(buffer);
  }
  if ((contentType || "").includes("jpeg") || extension === ".jpg" || extension === ".jpeg") {
    return parseJpegDimensions(buffer);
  }
  return null;
}

export function inferContentTypeFromExtension(extension) {
  switch ((extension || "").toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}

export function extensionFromFilename(filename) {
  const ext = path.extname(filename || "").trim();
  return ext || ".png";
}

export async function snapshotDirectoryFiles(downloadsDirOrDirs) {
  const downloadDirs = Array.isArray(downloadsDirOrDirs)
    ? downloadsDirOrDirs
    : [downloadsDirOrDirs];
  const files = [];

  for (const downloadsDir of downloadDirs) {
    try {
      const names = await fs.readdir(downloadsDir);
      for (const name of names) {
        if (name.endsWith(".crdownload")) {
          continue;
        }
        const fullPath = path.join(downloadsDir, name);
        const stat = await fs.stat(fullPath).catch(() => null);
        if (!stat?.isFile()) {
          continue;
        }
        files.push({ name, fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // ignore
    }
  }
  return files;
}

export async function snapshotPlaywrightArtifactFiles() {
  const tempRoot = os.tmpdir();
  const files = [];

  try {
    const entries = await fs.readdir(tempRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("playwright-artifacts-")) {
        continue;
      }
      const artifactDir = path.join(tempRoot, entry.name);
      const names = await fs.readdir(artifactDir).catch(() => []);
      for (const name of names) {
        const fullPath = path.join(artifactDir, name);
        const stat = await fs.stat(fullPath).catch(() => null);
        if (!stat?.isFile()) {
          continue;
        }
        files.push({ name, fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  } catch {
    return [];
  }
  return files;
}

export async function countRiskPatternMatches(page, siteProfile) {
  const patterns = Array.isArray(siteProfile?.riskPatterns)
    ? siteProfile.riskPatterns.filter((item) => typeof item === "string" && item.trim().length > 0)
    : [];
  if (patterns.length === 0 || !page || typeof page.evaluate !== "function") {
    return { count: 0, matches: [] };
  }

  const result = await page
    .evaluate((riskPatterns) => {
      const text = String(document.body?.innerText || "").toLowerCase();
      if (!text) return { count: 0, matches: [] };
      let count = 0;
      const matches = [];
      for (const pattern of riskPatterns) {
        const needle = String(pattern || "").toLowerCase();
        if (!needle) continue;
        let occurrences = 0;
        let idx = 0;
        while (true) {
          const found = text.indexOf(needle, idx);
          if (found === -1) break;
          occurrences += 1;
          idx = found + needle.length;
        }
        if (occurrences > 0) {
          count += occurrences;
          matches.push({ pattern, occurrences });
        }
      }
      return { count, matches };
    }, patterns)
    .catch(() => null);

  if (!result || typeof result !== "object" || typeof result.count !== "number") {
    return { count: 0, matches: [] };
  }
  return {
    count: result.count,
    matches: Array.isArray(result.matches) ? result.matches : [],
  };
}

export function detectNewRiskBlock(beforeRisk = { count: 0, matches: [] }, currentRisk = { count: 0, matches: [] }, providerName = "provider") {
  const beforeCount = Number(beforeRisk?.count) || 0;
  const currentCount = Number(currentRisk?.count) || 0;
  if (currentCount <= beforeCount) {
    return null;
  }

  const beforeMap = new Map(
    (Array.isArray(beforeRisk?.matches) ? beforeRisk.matches : []).map((m) => [m.pattern, Number(m.occurrences) || 0]),
  );
  const currentMatches = Array.isArray(currentRisk?.matches) ? currentRisk.matches : [];
  const increased = currentMatches.find((m) => (Number(m.occurrences) || 0) > (beforeMap.get(m.pattern) || 0));
  const matchedPattern = increased?.pattern || currentMatches[0]?.pattern || "risk notice";

  throw new CliError(
    "PROVIDER_RISK_BLOCKED",
    `${providerName} displayed a risk/rate-limit notice: "${matchedPattern}"`,
    {
      exitCode: 43,
      details: {
        provider: providerName,
        matchedPattern,
        beforeCount,
        currentCount,
        hint: `Inspect ${providerName} manually in your browser, resolve any verification/cooldown, and then run \`node ./bin/web-image.js rate-limit reset --provider ${providerName}\`.`,
      },
    },
  );
}

export async function captureFailureScreenshot(page, screenshotsDir) {
  try {
    const filePath = path.join(
      screenshotsDir,
      `failure-${new Date().toISOString().replace(/[:.]/g, "-")}.png`,
    );
    await fs.mkdir(screenshotsDir, { recursive: true });
    await page.screenshot({ path: filePath, fullPage: true });
    return filePath;
  } catch {
    return null;
  }
}
