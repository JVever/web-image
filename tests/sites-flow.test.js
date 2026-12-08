import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FLOW_ASPECT_RATIOS,
  extractFlowAssetId,
  extractGeneratedMediaIds,
  filterNewFlowImages,
  findNewlyAttachedAsset,
  findTargetAssetOptionIndex,
  flowProvider,
  inspectAssetPickerState,
  interactWithAssetOption,
  isFlowGenerateResponse,
  keepTopOfGridImages,
  matchCapturedMediaToTiles,
  nativeResolutionFor,
  planFlowPersistence,
  resolveFlowAspectRatio,
  resolveFlowCount,
  resolveFlowModel,
  resolveFlowResolution,
  resolveFlowThinking,
  snapshotFlowImages,
  toOriginalFlowImageUrl,
  uploadReferenceImages,
  validateOptions,
  waitForResults,
} from "../src/lib/sites/flow.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const flowSiteProfilePath = path.resolve(__dirname, "..", "config", "sites", "flow.json");

test("flowProvider exposes the unified site provider interface", () => {
  assert.equal(flowProvider.name, "flow");
  assert.equal(flowProvider.displayName, "Google Flow");
  assert.equal(flowProvider.defaultUrl, "https://flow.google.com/");
  for (const method of [
    "loadSiteProfile",
    "gotoImagePage",
    "detectLoginState",
    "prepareForGeneration",
    "submitPrompt",
    "waitForResults",
    "persistImages",
    "captureFailureScreenshot",
    "validateOptions",
  ]) {
    assert.equal(typeof flowProvider[method], "function", `missing ${method}`);
  }
});

test("default flow site profile ships expected defaults and selectors", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  assert.equal(profile.url, "https://flow.google.com/");
  assert.equal(profile.defaultModel, "nano-banana-3");
  assert.ok(profile.modelButtonSelectors.some((s) => s.includes("选择模型系列")));
  assert.ok(profile.settingsPanelSelectors.includes("flow-prompt-box-settings"));
  assert.ok(profile.resolutionToggleGroupSelectors.some((s) => s.includes("图片分辨率")));
  assert.ok(profile.countToggleGroupSelectors.some((s) => s.includes("输出数量")));
  assert.ok(profile.generateRpcIds.includes("ogiZ0b"));
  assert.equal(profile.defaultCount, 4);
  assert.equal(profile.defaultResolution, "1k");
  assert.ok(Array.isArray(profile.settingsTriggerSelectors) && profile.settingsTriggerSelectors.length > 0);
  assert.ok(Array.isArray(profile.downloadMenuButtonSelectors) && profile.downloadMenuButtonSelectors.length > 0);
  assert.ok(Array.isArray(profile.assetConfirmButtonSelectors) && profile.assetConfirmButtonSelectors.length > 0);
  assert.ok(profile.assetConfirmButtonSelectors.some((s) => s.includes("添加到提示")));
  assert.ok(profile.assetConfirmButtonSelectors.some((s) => s.includes("Add to prompt")));
  assert.ok(Array.isArray(profile.promptAttachmentImageSelectors) && profile.promptAttachmentImageSelectors.length > 0);
  assert.ok(profile.refUploadTimeoutMs >= 10000);
});

test("resolveFlowModel maps aliases, rejects retired and unknown models", () => {
  assert.equal(resolveFlowModel("").canonical, "nano-banana-3");
  assert.equal(resolveFlowModel("nb3").canonical, "nano-banana-3");
  assert.equal(resolveFlowModel("Nano Banana 2.1").canonical, "nano-banana-2.1");
  for (const retired of ["nano-banana-pro", "pro", "lite", "nano-banana-2-lite"]) {
    assert.throws(
      () => resolveFlowModel(retired),
      (err) => err.code === "INVALID_OPTION" && /no longer offers/.test(err.message) && /nano-banana-3/.test(err.message),
    );
  }
  assert.ok(resolveFlowModel("nano-banana-3").menuPattern.test("🍌 Nano Banana 3 arrow_drop_down"));
  assert.ok(!resolveFlowModel("nano-banana-3").menuPattern.test("🍌 Nano Banana 2.1"));
  assert.throws(
    () => resolveFlowModel("veo-3"),
    (err) => err.code === "INVALID_OPTION",
  );
});

test("resolveFlowAspectRatio normalizes separators and validates against all 14 Flow ratios", () => {
  assert.equal(resolveFlowAspectRatio(undefined), null);
  assert.equal(resolveFlowAspectRatio("3:4"), "3:4");
  assert.equal(resolveFlowAspectRatio("16x9"), "16:9");
  assert.equal(resolveFlowAspectRatio("9/16"), "9:16");
  assert.equal(FLOW_ASPECT_RATIOS.length, 14);
  assert.throws(
    () => resolveFlowAspectRatio("7:13"),
    (err) => err.code === "INVALID_OPTION",
  );
});

test("resolveFlowCount defaults to 4 and enforces 1..4 integer range", () => {
  assert.equal(resolveFlowCount(undefined), 4);
  assert.equal(resolveFlowCount("1"), 1);
  assert.equal(resolveFlowCount(4), 4);
  assert.throws(() => resolveFlowCount(0), (err) => err.code === "INVALID_OPTION");
  assert.throws(() => resolveFlowCount(5), (err) => err.code === "INVALID_OPTION");
  assert.throws(() => resolveFlowCount("2.5"), (err) => err.code === "INVALID_OPTION");
});

test("resolveFlowResolution accepts 1k/2k/4k case-insensitively", () => {
  assert.equal(resolveFlowResolution(undefined), "1k");
  assert.equal(resolveFlowResolution("4K"), "4k");
  assert.equal(resolveFlowResolution("2k"), "2k");
  assert.throws(() => resolveFlowResolution("8k"), (err) => err.code === "INVALID_OPTION");
});

test("extractFlowAssetId and toOriginalFlowImageUrl handle Flow /asb/ URLs", () => {
  const thumb = "https://flow.google.com/asb/ANqvLOabc123_XYZ=s512-rw?authuser=0";
  assert.equal(extractFlowAssetId(thumb), "ANqvLOabc123_XYZ");
  assert.equal(
    toOriginalFlowImageUrl(thumb),
    "https://flow.google.com/asb/ANqvLOabc123_XYZ=s0?authuser=0",
  );
  assert.equal(
    toOriginalFlowImageUrl("https://flow.google.com/asb/ANqvLOabc123_XYZ=s0?authuser=0"),
    "https://flow.google.com/asb/ANqvLOabc123_XYZ=s0?authuser=0",
  );
  assert.equal(
    toOriginalFlowImageUrl("https://flow.google.com/asb/ANqvLOabc123_XYZ?authuser=0"),
    "https://flow.google.com/asb/ANqvLOabc123_XYZ=s0?authuser=0",
  );
});

test("validateOptions returns normalized defaults and verifies reference file existence", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  const resolved = validateOptions({ project: "Onboarding Hero Assets", aspectRatio: "3:4", resolution: "4k" }, profile);
  assert.equal(resolved.projectName, "Onboarding Hero Assets");
  assert.equal(resolved.model, "nano-banana-3");
  assert.equal(resolved.count, 4);
  assert.equal(resolved.aspectRatio, "3:4");
  assert.equal(resolved.resolution, "4k");
  assert.deepEqual(resolved.refs, []);

  assert.throws(
    () => validateOptions({ refs: ["/does/not/exist.png"] }, profile),
    (err) => err.code === "REF_NOT_FOUND",
  );
});

test("filterNewFlowImages excludes both beforeImages and uploaded reference assetIds", () => {
  const before = [{ assetId: "OLD_1", naturalWidth: 512 }];
  const current = [
    { assetId: "REF_UPLOADED", src: "https://flow.google.com/asb/REF_UPLOADED=s512", naturalWidth: 512 },
    { assetId: "GEN_1", src: "https://flow.google.com/asb/GEN_1=s512", naturalWidth: 512 },
    { assetId: "TINY_LOADING", src: "https://flow.google.com/asb/TINY_LOADING=s512", naturalWidth: 40 },
    { assetId: "OLD_1", src: "https://flow.google.com/asb/OLD_1=s512", naturalWidth: 512 },
  ];

  const result = filterNewFlowImages(current, before, ["REF_UPLOADED"], 100);
  assert.deepEqual(
    result.map((item) => item.assetId),
    ["GEN_1"],
  );
});

test("findTargetAssetOptionIndex requires a ready thumbnail for known uploadedAssetId and falls back to filename", () => {
  const staleModalOptions = [
    { index: 0, text: "image\nref-photo.jpg", assetId: null, hasImg: false, hasSpinner: false, isActive: false },
    { index: 1, text: "Old photo", assetId: "OLD_1", hasImg: true, hasSpinner: false, isActive: true },
  ];
  assert.equal(
    findTargetAssetOptionIndex(staleModalOptions, { uploadedAssetId: "NEW_REF", expectedFilename: "ref-photo.jpg" }),
    -1,
  );

  const refreshedModalOptions = [
    { index: 0, text: "ref-photo.jpg\n图片", assetId: "NEW_REF", hasImg: true, hasSpinner: false, isActive: true },
    { index: 1, text: "Old photo", assetId: "OLD_1", hasImg: true, hasSpinner: false, isActive: false },
  ];
  assert.equal(
    findTargetAssetOptionIndex(refreshedModalOptions, { uploadedAssetId: "NEW_REF", expectedFilename: "ref-photo.jpg" }),
    0,
  );
  assert.equal(
    findTargetAssetOptionIndex(refreshedModalOptions, { uploadedAssetId: null, expectedFilename: "ref-photo.jpg" }),
    0,
  );
});

test("findNewlyAttachedAsset detects added prompt attachment via multiset diff", () => {
  assert.equal(findNewlyAttachedAsset([{ assetId: "A" }], [{ assetId: "A" }], "B"), null);
  assert.equal(
    findNewlyAttachedAsset([{ assetId: "A" }], [{ assetId: "A" }, { assetId: "B" }], "B")?.assetId,
    "B",
  );
  // Supports attaching the same asset a second time
  assert.equal(
    findNewlyAttachedAsset([{ assetId: "A" }], [{ assetId: "A" }, { assetId: "A" }], "A")?.assetId,
    "A",
  );
});

function createMockPage({ onSetFiles, onEscape, evaluateImpl }) {
  const filesSet = [];
  const keyPresses = [];
  return {
    filesSet,
    keyPresses,
    keyboard: {
      press: async (key) => {
        keyPresses.push(key);
        if (key === "Escape" && onEscape) {
          onEscape();
        }
      },
    },
    waitForTimeout: async () => {},
    waitForEvent: async (eventName) => {
      if (eventName === "filechooser") {
        return {
          setFiles: async (filePath) => {
            filesSet.push(filePath);
            if (onSetFiles) onSetFiles(filePath);
          },
        };
      }
      return null;
    },
    evaluate: evaluateImpl || (async () => 0),
    locator: () => ({
      count: async () => 0,
      last: () => ({ setInputFiles: async () => {} }),
    }),
  };
}

test("uploadReferenceImages waits for upload, reopens stale modal, clicks confirm, verifies prompt chip, and excludes ref from waitForResults", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);

  let modalOpen = false;
  let reopenCount = 0;
  let pollStep = 0;
  let gridImages = [{ assetId: "OLD_1", src: "https://flow.google.com/asb/OLD_1=s512", naturalWidth: 512 }];
  let promptAttachments = [];
  let confirmClicks = 0;

  const page = createMockPage({
    onSetFiles: () => {
      pollStep = 0;
    },
    onEscape: () => {
      modalOpen = false;
    },
    evaluateImpl: async (fn, arg) => {
      // waitForResults uses evaluate for snapshotFlowImages (arg === minimumImageSize) and progressCount (arg === undefined)
      if (typeof arg === "number") {
        // Simulate Flow generating 1 image while REF_NEW is also in grid (even if omitted from beforeImages)
        return [
          { assetId: "REF_NEW", src: "https://flow.google.com/asb/REF_NEW=s512", naturalWidth: 512 },
          { assetId: "GEN_1", src: "https://flow.google.com/asb/GEN_1=s512", naturalWidth: 512 },
          { assetId: "OLD_1", src: "https://flow.google.com/asb/OLD_1=s512", naturalWidth: 512 },
        ];
      }
      return 0;
    },
  });

  const hooks = {
    sleep: async () => {},
    pollIntervalMs: 5,
    uploadTimeoutMs: 500,
    reopenTimeoutMs: 300,
    attachTimeoutMs: 300,
    findRequiredVisible: async (_page, selectors) => ({
      click: async () => {
        if (selectors === profile.addAssetButtonSelectors) {
          modalOpen = true;
          reopenCount += 1;
        }
      },
    }),
    snapshotFlowImages: async () => {
      if (pollStep >= 3 && !gridImages.some((i) => i.assetId === "REF_NEW")) {
        gridImages = [
          { assetId: "REF_NEW", src: "https://flow.google.com/asb/REF_NEW=s512", naturalWidth: 512 },
          ...gridImages,
        ];
      }
      return gridImages;
    },
    snapshotPromptAttachments: async () => promptAttachments,
    inspectAssetPickerState: async () => {
      if (!modalOpen) {
        return {
          isOpen: false,
          hasUploadingSpinner: false,
          bodyProgressCount: 0,
          options: [],
          previewAssetId: null,
          confirmVisible: false,
          confirmEnabled: false,
        };
      }
      pollStep += 1;
      // First modal session: spinner for steps 1-2, then stale placeholder row at step 3+ with preview stuck on OLD_1
      if (reopenCount <= 1) {
        const uploading = pollStep <= 2;
        return {
          isOpen: true,
          hasUploadingSpinner: uploading,
          bodyProgressCount: uploading ? 1 : 0,
          options: [
            {
              index: 0,
              text: uploading ? "正在上传\ncafe-ref.jpg" : "image\ncafe-ref.jpg",
              assetId: null,
              hasImg: false,
              hasSpinner: uploading,
              isActive: false,
            },
            {
              index: 1,
              text: "Old photo",
              assetId: "OLD_1",
              hasImg: true,
              hasSpinner: false,
              isActive: true,
            },
          ],
          previewAssetId: "OLD_1",
          confirmVisible: true,
          confirmEnabled: true,
        };
      }
      // Reopened modal session: freshly uploaded REF_NEW is item 0 with thumbnail and active preview
      return {
        isOpen: true,
        hasUploadingSpinner: false,
        bodyProgressCount: 0,
        options: [
          {
            index: 0,
            text: "cafe-ref.jpg\n图片",
            assetId: "REF_NEW",
            hasImg: true,
            hasSpinner: false,
            isActive: true,
          },
          {
            index: 1,
            text: "Old photo",
            assetId: "OLD_1",
            hasImg: true,
            hasSpinner: false,
            isActive: false,
          },
        ],
        previewAssetId: "REF_NEW",
        confirmVisible: true,
        confirmEnabled: true,
      };
    },
    clickConfirmButton: async () => {
      confirmClicks += 1;
      modalOpen = false;
      promptAttachments = [{ assetId: "REF_NEW", src: "https://flow.google.com/asb/REF_NEW=s512" }];
      return true;
    },
  };

  const uploadedIds = await uploadReferenceImages(page, profile, ["/tmp/cafe-ref.jpg"], hooks);
  assert.deepEqual(uploadedIds, ["REF_NEW"]);
  assert.equal(reopenCount, 2, "should reopen modal when freshly uploaded item stays on placeholder");
  assert.equal(confirmClicks, 1, "should click confirm button once preview matches uploaded asset");
  assert.equal(modalOpen, false, "modal should be closed after attachment");

  // Even if beforeImages only had OLD_1, waitForResults must exclude REF_NEW via page-level ref tracking
  const generated = await waitForResults(page, profile, {
    beforeImages: [{ assetId: "OLD_1", naturalWidth: 512 }],
    expectedCount: 1,
    timeoutMs: 1000,
    pollIntervalMs: 5,
  });
  assert.deepEqual(
    generated.map((img) => img.assetId),
    ["GEN_1"],
  );
});

test("uploadReferenceImages supports direct in-modal refresh with hover + English Add to prompt confirm", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  let uploaded = false;
  let modalOpen = false;
  let openCalls = 0;
  let hoveredIndex = -1;
  let confirmClicks = 0;
  let promptAttachments = [];

  const page = createMockPage({
    onSetFiles: () => {
      uploaded = true;
    },
    onEscape: () => {
      modalOpen = false;
    },
  });

  const hooks = {
    sleep: async () => {},
    pollIntervalMs: 5,
    uploadTimeoutMs: 500,
    attachTimeoutMs: 300,
    findRequiredVisible: async (_page, selectors) => ({
      click: async () => {
        if (selectors === profile.addAssetButtonSelectors) {
          modalOpen = true;
          openCalls += 1;
        }
      },
    }),
    snapshotFlowImages: async () =>
      uploaded
        ? [
            { assetId: "REF_EN", src: "https://flow.google.com/asb/REF_EN=s512", naturalWidth: 512 },
            { assetId: "OLD_1", src: "https://flow.google.com/asb/OLD_1=s512", naturalWidth: 512 },
          ]
        : [{ assetId: "OLD_1", src: "https://flow.google.com/asb/OLD_1=s512", naturalWidth: 512 }],
    snapshotPromptAttachments: async () => promptAttachments,
    inspectAssetPickerState: async () => ({
      isOpen: modalOpen,
      hasUploadingSpinner: false,
      bodyProgressCount: 0,
      options: modalOpen
        ? uploaded
          ? [
              { index: 0, text: "Old photo", assetId: "OLD_1", hasImg: true, hasSpinner: false, isActive: hoveredIndex !== 1 },
              { index: 1, text: "english-ref.jpg", assetId: "REF_EN", hasImg: true, hasSpinner: false, isActive: hoveredIndex === 1 },
            ]
          : [{ index: 0, text: "Old photo", assetId: "OLD_1", hasImg: true, hasSpinner: false, isActive: true }]
        : [],
      previewAssetId: hoveredIndex === 1 ? "REF_EN" : "OLD_1",
      confirmVisible: modalOpen,
      confirmEnabled: modalOpen,
    }),
    hoverOption: async (_page, _profile, idx) => {
      hoveredIndex = idx;
      return true;
    },
    clickConfirmButton: async () => {
      confirmClicks += 1;
      modalOpen = false;
      promptAttachments = [{ assetId: "REF_EN", src: "https://flow.google.com/asb/REF_EN=s512" }];
      return true;
    },
  };

  const uploadedIds = await uploadReferenceImages(page, profile, ["/tmp/english-ref.jpg"], hooks);
  assert.deepEqual(uploadedIds, ["REF_EN"]);
  assert.equal(openCalls, 1, "should not reopen modal when uploaded option already has thumbnail");
  assert.equal(hoveredIndex, 1, "should hover target option to sync preview before clicking confirm");
  assert.equal(confirmClicks, 1);
});

test("uploadReferenceImages supports Flow auto-attach without confirm modal", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  let uploaded = false;
  const page = createMockPage({
    onSetFiles: () => {
      uploaded = true;
    },
  });

  const hooks = {
    sleep: async () => {},
    pollIntervalMs: 5,
    uploadTimeoutMs: 500,
    findRequiredVisible: async () => ({ click: async () => {} }),
    snapshotFlowImages: async () => [],
    snapshotPromptAttachments: async () =>
      uploaded ? [{ assetId: "AUTO_REF", src: "https://flow.google.com/asb/AUTO_REF=s512" }] : [],
    inspectAssetPickerState: async () => ({
      isOpen: false,
      hasUploadingSpinner: false,
      bodyProgressCount: 0,
      options: [],
      previewAssetId: null,
      confirmVisible: false,
      confirmEnabled: false,
    }),
  };

  const uploadedIds = await uploadReferenceImages(page, profile, ["/tmp/auto.jpg"], hooks);
  assert.deepEqual(uploadedIds, ["AUTO_REF"]);
});

test("uploadReferenceImages rejects silently attaching the wrong old asset", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  let uploaded = false;
  let modalOpen = false;
  let promptAttachments = [];

  const page = createMockPage({
    onSetFiles: () => {
      uploaded = true;
    },
    onEscape: () => {
      modalOpen = false;
    },
  });

  const hooks = {
    sleep: async () => {},
    pollIntervalMs: 5,
    uploadTimeoutMs: 300,
    attachTimeoutMs: 200,
    findRequiredVisible: async (_page, selectors) => ({
      click: async () => {
        if (selectors === profile.addAssetButtonSelectors) modalOpen = true;
      },
    }),
    snapshotFlowImages: async () =>
      uploaded
        ? [
            { assetId: "REF_NEW", src: "https://flow.google.com/asb/REF_NEW=s512", naturalWidth: 512 },
            { assetId: "OLD_WRONG", src: "https://flow.google.com/asb/OLD_WRONG=s512", naturalWidth: 512 },
          ]
        : [{ assetId: "OLD_WRONG", src: "https://flow.google.com/asb/OLD_WRONG=s512", naturalWidth: 512 }],
    snapshotPromptAttachments: async () => promptAttachments,
    inspectAssetPickerState: async () => ({
      isOpen: modalOpen,
      hasUploadingSpinner: false,
      bodyProgressCount: 0,
      options: modalOpen
        ? uploaded
          ? [
              { index: 0, text: "ref.jpg", assetId: "REF_NEW", hasImg: true, hasSpinner: false, isActive: true },
              { index: 1, text: "old.jpg", assetId: "OLD_WRONG", hasImg: true, hasSpinner: false, isActive: false },
            ]
          : [{ index: 0, text: "old.jpg", assetId: "OLD_WRONG", hasImg: true, hasSpinner: false, isActive: true }]
        : [],
      previewAssetId: uploaded ? "REF_NEW" : "OLD_WRONG",
      confirmVisible: modalOpen,
      confirmEnabled: modalOpen,
    }),
    clickConfirmButton: async () => {
      modalOpen = false;
      promptAttachments = [{ assetId: "OLD_WRONG", src: "https://flow.google.com/asb/OLD_WRONG=s512" }];
      return true;
    },
  };

  await assert.rejects(
    () => uploadReferenceImages(page, profile, ["/tmp/ref.jpg"], hooks),
    (err) => err.code === "REF_ATTACH_FAILED" && /wrong asset/i.test(err.message),
  );
});

test("uploadReferenceImages throws REF_UPLOAD_FAILED when upload spinner never completes", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  const page = createMockPage({});

  const hooks = {
    sleep: async () => new Promise((r) => setTimeout(r, 10)),
    pollIntervalMs: 10,
    uploadTimeoutMs: 60,
    findRequiredVisible: async () => ({ click: async () => {} }),
    snapshotFlowImages: async () => [],
    snapshotPromptAttachments: async () => [],
    inspectAssetPickerState: async () => ({
      isOpen: true,
      hasUploadingSpinner: true,
      bodyProgressCount: 1,
      options: [{ index: 0, text: "Uploading\nstuck.jpg", assetId: null, hasImg: false, hasSpinner: true, isActive: false }],
      previewAssetId: null,
      confirmVisible: false,
      confirmEnabled: false,
    }),
  };

  await assert.rejects(
    () => uploadReferenceImages(page, profile, ["/tmp/stuck.jpg"], hooks),
    (err) => err.code === "REF_UPLOAD_FAILED",
  );
});

test("uploadReferenceImages supports attaching multiple sequential --ref images", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  let modalOpen = false;
  let uploadSeq = 0;
  let gridImages = [];
  let promptAttachments = [];

  const page = createMockPage({
    onSetFiles: () => {
      uploadSeq += 1;
      const id = `REF_${uploadSeq}`;
      gridImages = [{ assetId: id, src: `https://flow.google.com/asb/${id}=s512`, naturalWidth: 512 }, ...gridImages];
    },
    onEscape: () => {
      modalOpen = false;
    },
  });

  const hooks = {
    sleep: async () => {},
    pollIntervalMs: 5,
    uploadTimeoutMs: 300,
    attachTimeoutMs: 200,
    findRequiredVisible: async (_page, selectors) => ({
      click: async () => {
        if (selectors === profile.addAssetButtonSelectors) modalOpen = true;
      },
    }),
    snapshotFlowImages: async () => gridImages,
    snapshotPromptAttachments: async () => promptAttachments,
    inspectAssetPickerState: async () => {
      const currentId = uploadSeq ? `REF_${uploadSeq}` : null;
      return {
        isOpen: modalOpen,
        hasUploadingSpinner: false,
        bodyProgressCount: 0,
        options: modalOpen && currentId
          ? [{ index: 0, text: `ref-${uploadSeq}.jpg`, assetId: currentId, hasImg: true, hasSpinner: false, isActive: true }]
          : [],
        previewAssetId: currentId,
        confirmVisible: modalOpen,
        confirmEnabled: modalOpen,
      };
    },
    clickConfirmButton: async () => {
      const id = `REF_${uploadSeq}`;
      modalOpen = false;
      promptAttachments = [...promptAttachments, { assetId: id, src: `https://flow.google.com/asb/${id}=s512` }];
      return true;
    },
  };

  const uploadedIds = await uploadReferenceImages(page, profile, ["/tmp/ref-1.jpg", "/tmp/ref-2.jpg"], hooks);
  assert.deepEqual(uploadedIds, ["REF_1", "REF_2"]);
  assert.equal(promptAttachments.length, 2);
});

test("uploadReferenceImages ignores off-grid and lazy-loaded lower picker rows while uploading", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  let modalOpen = false;
  let openCalls = 0;
  let uploadTick = 0;
  let uploadedStarted = false;
  let promptAttachments = [];

  const page = createMockPage({
    onSetFiles: () => {
      uploadedStarted = true;
      uploadTick = 0;
    },
    onEscape: () => {
      modalOpen = false;
    },
  });

  const hooks = {
    sleep: async () => {},
    pollIntervalMs: 5,
    uploadTimeoutMs: 500,
    reopenTimeoutMs: 300,
    attachTimeoutMs: 300,
    findRequiredVisible: async (_page, selectors) => ({
      click: async () => {
        if (selectors === profile.addAssetButtonSelectors) {
          modalOpen = true;
          openCalls += 1;
        }
      },
    }),
    snapshotFlowImages: async () => {
      const base = [{ assetId: "OLD_GRID", src: "https://flow.google.com/asb/OLD_GRID=s512", naturalWidth: 512 }];
      if (uploadedStarted && uploadTick >= 3) {
        return [
          { assetId: "REAL_NEW_REF", src: "https://flow.google.com/asb/REAL_NEW_REF=s512", naturalWidth: 512 },
          ...base,
        ];
      }
      return base;
    },
    snapshotPromptAttachments: async () => promptAttachments,
    inspectAssetPickerState: async () => {
      if (!modalOpen) {
        return {
          isOpen: false,
          hasUploadingSpinner: false,
          bodyProgressCount: 0,
          options: [],
          previewAssetId: null,
          confirmVisible: false,
          confirmEnabled: false,
        };
      }
      if (!uploadedStarted) {
        // Initial picker snapshot contains OFFGRID_OLD which is not in the virtualized grid
        return {
          isOpen: true,
          hasUploadingSpinner: false,
          bodyProgressCount: 0,
          options: [
            { index: 0, text: "Old grid photo", assetId: "OLD_GRID", hasImg: true, hasSpinner: false, isActive: true },
            { index: 1, text: "Off-grid photo", assetId: "OFFGRID_OLD", hasImg: true, hasSpinner: false, isActive: false },
          ],
          previewAssetId: "OLD_GRID",
          confirmVisible: true,
          confirmEnabled: true,
        };
      }
      if (openCalls === 1) {
        uploadTick += 1;
        // Spinner sits outside [role="option"] (hasUploadingSpinner=false, bodyProgressCount=1)
        // and row 2 lazy-loads a previously unseen old thumbnail LAZY_LOWER_OLD mid-upload
        return {
          isOpen: true,
          hasUploadingSpinner: false,
          bodyProgressCount: uploadTick < 3 ? 1 : 0,
          options: [
            { index: 0, text: "Old grid photo", assetId: "OLD_GRID", hasImg: true, hasSpinner: false, isActive: true },
            { index: 1, text: "Off-grid photo", assetId: "OFFGRID_OLD", hasImg: true, hasSpinner: false, isActive: false },
            { index: 2, text: "Lazy lower row", assetId: "LAZY_LOWER_OLD", hasImg: true, hasSpinner: false, isActive: false },
          ],
          previewAssetId: "OLD_GRID",
          confirmVisible: true,
          confirmEnabled: true,
        };
      }
      // Reopened modal now exposes REAL_NEW_REF at top
      return {
        isOpen: true,
        hasUploadingSpinner: false,
        bodyProgressCount: 0,
        options: [
          { index: 0, text: "real-ref.jpg", assetId: "REAL_NEW_REF", hasImg: true, hasSpinner: false, isActive: true },
          { index: 1, text: "Old grid photo", assetId: "OLD_GRID", hasImg: true, hasSpinner: false, isActive: false },
        ],
        previewAssetId: "REAL_NEW_REF",
        confirmVisible: true,
        confirmEnabled: true,
      };
    },
    clickConfirmButton: async () => {
      modalOpen = false;
      promptAttachments = [{ assetId: "REAL_NEW_REF", src: "https://flow.google.com/asb/REAL_NEW_REF=s512" }];
      return true;
    },
  };

  const uploadedIds = await uploadReferenceImages(page, profile, ["/tmp/real-ref.jpg"], hooks);
  assert.deepEqual(uploadedIds, ["REAL_NEW_REF"]);
  assert.equal(openCalls, 2);
});

test("uploadReferenceImages carries knownUploadedAssetIds across multi-ref uploads even when virtualized off-grid", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  let modalOpen = false;
  let currentRefIdx = 0;
  let ref2Tick = 0;
  let promptAttachments = [];

  const page = createMockPage({
    onSetFiles: () => {
      currentRefIdx += 1;
      ref2Tick = 0;
    },
    onEscape: () => {
      modalOpen = false;
    },
  });

  const hooks = {
    sleep: async () => {},
    pollIntervalMs: 5,
    uploadTimeoutMs: 500,
    attachTimeoutMs: 300,
    findRequiredVisible: async (_page, selectors) => ({
      click: async () => {
        if (selectors === profile.addAssetButtonSelectors) modalOpen = true;
      },
    }),
    snapshotFlowImages: async () => {
      // Simulate REF_1 scrolled out of virtualized grid when starting ref #2
      if (currentRefIdx === 1) {
        return [{ assetId: "REF_1", src: "https://flow.google.com/asb/REF_1=s512", naturalWidth: 512 }];
      }
      if (currentRefIdx === 2 && ref2Tick >= 2) {
        return [{ assetId: "REF_2", src: "https://flow.google.com/asb/REF_2=s512", naturalWidth: 512 }];
      }
      return [];
    },
    snapshotPromptAttachments: async () => promptAttachments,
    inspectAssetPickerState: async () => {
      if (!modalOpen) {
        return {
          isOpen: false,
          hasUploadingSpinner: false,
          bodyProgressCount: 0,
          options: [],
          previewAssetId: null,
          confirmVisible: false,
          confirmEnabled: false,
        };
      }
      if (currentRefIdx === 1) {
        return {
          isOpen: true,
          hasUploadingSpinner: false,
          bodyProgressCount: 0,
          options: [{ index: 0, text: "ref-1.jpg", assetId: "REF_1", hasImg: true, hasSpinner: false, isActive: true }],
          previewAssetId: "REF_1",
          confirmVisible: true,
          confirmEnabled: true,
        };
      }
      if (currentRefIdx === 2) {
        ref2Tick += 1;
        // On tick 1, top option is still REF_1 (from earlier ref); must NOT hijack REF_2
        if (ref2Tick === 1) {
          return {
            isOpen: true,
            hasUploadingSpinner: false,
            bodyProgressCount: 1,
            options: [{ index: 0, text: "ref-1.jpg", assetId: "REF_1", hasImg: true, hasSpinner: false, isActive: true }],
            previewAssetId: "REF_1",
            confirmVisible: true,
            confirmEnabled: true,
          };
        }
        return {
          isOpen: true,
          hasUploadingSpinner: false,
          bodyProgressCount: 0,
          options: [
            { index: 0, text: "ref-2.jpg", assetId: "REF_2", hasImg: true, hasSpinner: false, isActive: true },
            { index: 1, text: "ref-1.jpg", assetId: "REF_1", hasImg: true, hasSpinner: false, isActive: false },
          ],
          previewAssetId: "REF_2",
          confirmVisible: true,
          confirmEnabled: true,
        };
      }
      return {
        isOpen: true,
        hasUploadingSpinner: false,
        bodyProgressCount: 0,
        options: [],
        previewAssetId: null,
        confirmVisible: false,
        confirmEnabled: false,
      };
    },
    clickConfirmButton: async () => {
      const id = currentRefIdx === 1 ? "REF_1" : "REF_2";
      modalOpen = false;
      promptAttachments = [...promptAttachments, { assetId: id, src: `https://flow.google.com/asb/${id}=s512` }];
      return true;
    },
  };

  const uploadedIds = await uploadReferenceImages(page, profile, ["/tmp/ref-1.jpg", "/tmp/ref-2.jpg"], hooks);
  assert.deepEqual(uploadedIds, ["REF_1", "REF_2"]);
});

test("uploadReferenceImages waits for blob: auto-attach upload to settle so uploadedRefAssetIds is populated", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  let uploaded = false;
  let tick = 0;

  const page = createMockPage({
    onSetFiles: () => {
      uploaded = true;
      tick = 0;
    },
  });

  const hooks = {
    sleep: async () => {},
    pollIntervalMs: 5,
    uploadTimeoutMs: 500,
    findRequiredVisible: async () => ({ click: async () => {} }),
    snapshotFlowImages: async () => {
      if (uploaded && tick >= 3) {
        return [{ assetId: "AUTO_SETTLED_ID", src: "https://flow.google.com/asb/AUTO_SETTLED_ID=s512", naturalWidth: 512 }];
      }
      return [];
    },
    snapshotPromptAttachments: async () => {
      if (!uploaded) return [];
      if (tick < 3) {
        return [{ assetId: null, src: "blob:https://flow.google.com/tmp-preview-1" }];
      }
      return [{ assetId: "AUTO_SETTLED_ID", src: "https://flow.google.com/asb/AUTO_SETTLED_ID=s512" }];
    },
    inspectAssetPickerState: async () => {
      if (uploaded) tick += 1;
      return {
        isOpen: false,
        hasUploadingSpinner: false,
        bodyProgressCount: uploaded && tick < 3 ? 1 : 0,
        options: [],
        previewAssetId: null,
        confirmVisible: false,
        confirmEnabled: false,
      };
    },
  };

  const uploadedIds = await uploadReferenceImages(page, profile, ["/tmp/blob-auto.jpg"], hooks);
  assert.deepEqual(uploadedIds, ["AUTO_SETTLED_ID"]);
  assert.ok(tick >= 3, "should not break early while blob: preview is still uploading");
});

test("inspectAssetPickerState ignores svg badge icons on options that already have an <img> and snapshotFlowImages skips CDK overlays", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);

  const prevDocument = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;

  try {
    const visibleRect = () => ({ width: 200, height: 200 });
    const makeOption = ({ text, hasImg, imgSrc = "", hasSvg = false, hasProgressbar = false }) => {
      const imgObj = hasImg
        ? { currentSrc: imgSrc, getAttribute: () => imgSrc, getBoundingClientRect: visibleRect }
        : null;
      return {
        innerText: text,
        disabled: false,
        classList: { contains: () => false },
        getAttribute: () => null,
        getBoundingClientRect: visibleRect,
        querySelector: (sel) => {
          if (sel === "img") return imgObj;
          if (sel === "svg") return hasSvg ? {} : null;
          if (sel.includes("progressbar")) return hasProgressbar ? {} : null;
          return null;
        },
      };
    };

    const optWithImgAndSvgBadge = makeOption({
      text: "Saved portrait\n图片",
      hasImg: true,
      imgSrc: "https://flow.google.com/asb/EXISTING_SVG_BADGE=s128",
      hasSvg: true,
      hasProgressbar: false,
    });
    const optUploadingSvg = makeOption({
      text: "new-ref.jpg",
      hasImg: false,
      hasSvg: true,
      hasProgressbar: false,
    });
    const optProgressbar = makeOption({
      text: "another.jpg",
      hasImg: true,
      imgSrc: "https://flow.google.com/asb/LOADING_ITEM=s128",
      hasSvg: false,
      hasProgressbar: true,
    });

    const makeImg = ({ src, closestMatches = [] }) => ({
      currentSrc: src,
      naturalWidth: 512,
      naturalHeight: 512,
      getAttribute: (name) => (name === "src" ? src : ""),
      getBoundingClientRect: visibleRect,
      closest: (selector) => closestMatches.some((token) => selector.includes(token)),
    });

    const domImgs = [
      makeImg({ src: "https://flow.google.com/asb/GRID_REAL=s512", closestMatches: [] }),
      makeImg({ src: "https://flow.google.com/asb/CDK_PREVIEW=s512", closestMatches: [".cdk-overlay-pane"] }),
      makeImg({ src: "https://flow.google.com/asb/CDK_CONTAINER=s512", closestMatches: [".cdk-overlay-container"] }),
      makeImg({ src: "https://flow.google.com/asb/PROMPT_CHIP=s512", closestMatches: ["flow-base-prompt-box"] }),
    ];

    let activeOptions = [optWithImgAndSvgBadge];
    const listboxEl = {
      parentElement: null,
      getBoundingClientRect: visibleRect,
      querySelectorAll: () => activeOptions,
      contains: () => false,
    };

    globalThis.getComputedStyle = () => ({ visibility: "visible", display: "block", opacity: "1" });
    globalThis.document = {
      querySelectorAll: (sel) => {
        if (sel === "img") return domImgs;
        if (sel === '[role="listbox"]') return [listboxEl];
        return [];
      },
      querySelector: () => null,
    };

    const evalPage = {
      evaluate: async (fn, arg) => fn(arg),
    };

    // 1. Existing option with <img> + decorative <svg> must NOT be flagged as uploading spinner
    const state1 = await inspectAssetPickerState(evalPage, profile);
    assert.equal(state1.hasUploadingSpinner, false);
    assert.equal(state1.options[0].hasSpinner, false);

    // 2. Option without <img> + bare <svg> IS flagged as spinner
    activeOptions = [optUploadingSvg, optWithImgAndSvgBadge];
    const state2 = await inspectAssetPickerState(evalPage, profile);
    assert.equal(state2.hasUploadingSpinner, true);
    assert.equal(state2.options[0].hasSpinner, true);
    assert.equal(state2.options[1].hasSpinner, false);

    // 3. Explicit [role="progressbar"] IS flagged even if <img> exists
    activeOptions = [optProgressbar];
    const state3 = await inspectAssetPickerState(evalPage, profile);
    assert.equal(state3.hasUploadingSpinner, true);

    // 4. snapshotFlowImages excludes CDK overlay & prompt-box images
    const gridSnapshot = await snapshotFlowImages(evalPage, profile);
    assert.deepEqual(
      gridSnapshot.map((item) => item.assetId),
      ["GRID_REAL"],
    );
  } finally {
    globalThis.document = prevDocument;
    globalThis.getComputedStyle = prevGetComputedStyle;
  }
});

test("interactWithAssetOption targets matching visible assetId despite hidden options or index drift", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  const clicked = [];

  const candidates = [
    { visible: false, assetId: "HIDDEN_0" },
    { visible: true, assetId: "OLD_VISIBLE_0" },
    { visible: true, assetId: "TARGET_ASSET" },
  ];

  const page = {
    locator: () => ({
      count: async () => candidates.length,
      nth: (i) => ({
        isVisible: async () => candidates[i].visible,
        evaluate: async () => candidates[i].assetId,
        click: async () => {
          clicked.push(candidates[i].assetId);
        },
        hover: async () => {},
      }),
    }),
  };

  const ok = await interactWithAssetOption(page, profile, 0, "click", {}, "TARGET_ASSET");
  assert.equal(ok, true);
  assert.deepEqual(clicked, ["TARGET_ASSET"]);
});

test("extractGeneratedMediaIds reads flow-content media ids from the generate RPC body", () => {
  const body =
    ')]}\'\n1349\n[["wrb.fr","ogiZ0b","[[[\\"938a9a16-bbcf-4513-be2f-ca3c056524f3\\",null,\\"0821e9de-2a5f-4f3c-8bcb-cca8c901628b\\",[\\"https://flow-content.google/image/938a9a16-bbcf-4513-be2f-ca3c056524f3?Expires\\\\u003d1\\"],[\\"https://flow-content.google/image/938a9a16-bbcf-4513-be2f-ca3c056524f3?x\\"],[\\"https:\\\\/\\\\/flow-content.google\\\\/image\\\\/11111111-2222-4333-8444-555555555555?x\\"]]]"]]';
  assert.deepEqual(extractGeneratedMediaIds(body), [
    "938a9a16-bbcf-4513-be2f-ca3c056524f3",
    "11111111-2222-4333-8444-555555555555",
  ]);
  assert.deepEqual(extractGeneratedMediaIds("no media here 0821e9de-2a5f-4f3c-8bcb-cca8c901628b"), []);
});

test("isFlowGenerateResponse matches the generate rpc id, or media plus prompt text as fallback", () => {
  const prompt = "A single red apple on a plain white table, soft daylight, minimal studio photo";
  const genUrl = "https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=ogiZ0b&source-path=%2Fproject%2Fx";
  assert.equal(isFlowGenerateResponse(genUrl, "", prompt), true);
  const otherUrl = "https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=as29s";
  const mediaBody = `[\\"${prompt}\\",\\"https://flow-content.google/image/938a9a16-bbcf-4513-be2f-ca3c056524f3?x\\"]`;
  assert.equal(isFlowGenerateResponse(otherUrl, mediaBody, prompt), true, "renamed rpc still matched by prompt + media");
  assert.equal(isFlowGenerateResponse(otherUrl, mediaBody, "A completely different prompt about mountains"), false);
  assert.equal(isFlowGenerateResponse("https://www.google-analytics.com/g/collect", mediaBody, prompt), false);
});

test("matchCapturedMediaToTiles waits for every generated tile, ignores echoed refs, never picks other tiles", () => {
  const tiles = [
    { assetId: "GEN_A", mediaId: "aaaaaaaa-0000-4000-8000-000000000001", naturalWidth: 512, domIndex: 0 },
    { assetId: "REF_1", mediaId: "aaaaaaaa-0000-4000-8000-0000000000ff", naturalWidth: 512, domIndex: 1 },
    { assetId: "OLD_LATE", mediaId: "aaaaaaaa-0000-4000-8000-000000000009", naturalWidth: 512, domIndex: 2 },
  ];
  const ids = ["aaaaaaaa-0000-4000-8000-000000000001", "aaaaaaaa-0000-4000-8000-000000000002"];
  assert.equal(matchCapturedMediaToTiles(ids, tiles), null, "second generated tile not rendered yet");
  const loading = [...tiles, { assetId: "GEN_B", mediaId: ids[1], naturalWidth: 0, domIndex: 3 }];
  assert.equal(matchCapturedMediaToTiles(ids, loading), null, "second tile still loading");
  const ready = [...tiles, { assetId: "GEN_B", mediaId: ids[1].toUpperCase(), naturalWidth: 512, domIndex: 3 }];
  assert.deepEqual(matchCapturedMediaToTiles(ids, ready).map((t) => t.assetId), ["GEN_A", "GEN_B"]);
  assert.deepEqual(
    matchCapturedMediaToTiles([...ids, "aaaaaaaa-0000-4000-8000-0000000000ff"], ready, ["REF_1"]).map((t) => t.assetId),
    ["GEN_A", "GEN_B"],
  );
});

test("keepTopOfGridImages rejects old tiles that lazy-loaded below the baseline (2026-12-08 mismatch)", () => {
  const before = [{ assetId: "B1" }, { assetId: "B2" }];
  const current = [
    { assetId: "NEW_1", domIndex: 0 },
    { assetId: "B1", domIndex: 1 },
    { assetId: "B2", domIndex: 2 },
    { assetId: "LATE_OLD", domIndex: 3 },
  ];
  const diff = filterNewFlowImages(
    current.map((c) => ({ ...c, naturalWidth: 512 })),
    before,
    [],
    100,
  );
  assert.deepEqual(diff.map((d) => d.assetId), ["NEW_1", "LATE_OLD"]);
  assert.deepEqual(keepTopOfGridImages(diff, current, before).map((d) => d.assetId), ["NEW_1"]);
  assert.deepEqual(keepTopOfGridImages(diff, current, []).map((d) => d.assetId), ["NEW_1", "LATE_OLD"]);
});

test("waitForResults returns exactly the media ids from the generate response, even when other tiles look new", async () => {
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  const genId = "be3227ac-1e79-46b8-95d7-95383ddb09a0";
  const page = {
    on: () => {},
    off: () => {},
    waitForTimeout: async () => {},
    evaluate: async (_fn, arg) =>
      typeof arg === "number"
        ? [
            { assetId: "OLD_LATE", mediaId: "11111111-1111-4111-8111-111111111111", src: "https://flow.google.com/asb/OLD_LATE=s512", naturalWidth: 512, domIndex: 0 },
            { assetId: "GEN", mediaId: genId, src: "https://flow.google.com/asb/GEN=s512", naturalWidth: 512, domIndex: 1 },
          ]
        : 0,
  };
  const capture = { responded: true, mediaIds: [genId], stop: () => {} };
  const result = await waitForResults(page, profile, {
    beforeImages: [],
    expectedCount: 1,
    timeoutMs: 1000,
    pollIntervalMs: 5,
    generationCapture: capture,
  });
  assert.deepEqual(result.map((r) => [r.assetId, r.mediaId, r.matchMethod]), [["GEN", genId, "generate-rpc"]]);
  assert.equal(result[0].s0Url, "https://flow.google.com/asb/GEN=s0");

  await assert.rejects(
    waitForResults(page, profile, {
      expectedCount: 1,
      timeoutMs: 1000,
      pollIntervalMs: 5,
      generationCapture: { responded: true, mediaIds: [], rawSnippet: "policy", stop: () => {} },
    }),
    (err) => err.code === "GENERATION_FAILED",
  );
});

test("native resolution and persistence plan: 1k fetch, native 2k fetch, 4k upscale download", () => {
  assert.equal(nativeResolutionFor("1k"), "1K");
  assert.equal(nativeResolutionFor("2k"), "2K");
  assert.equal(nativeResolutionFor("4k"), "2K");
  assert.deepEqual(planFlowPersistence("1k", "1k"), { method: "s0-fetch", label: "1k" });
  assert.deepEqual(planFlowPersistence("2k", "2k"), { method: "s0-fetch", label: "2k" });
  assert.deepEqual(planFlowPersistence("2k", "1k"), { method: "upscale-download", label: "2k" });
  assert.deepEqual(planFlowPersistence("4k", "2k"), { method: "upscale-download", label: "4k" });
});

test("resolveFlowThinking accepts low/mid/high (and Chinese labels), null when omitted", async () => {
  assert.equal(resolveFlowThinking(undefined), null);
  assert.equal(resolveFlowThinking("high").label, "高");
  assert.equal(resolveFlowThinking("Medium").canonical, "mid");
  assert.equal(resolveFlowThinking("低").canonical, "low");
  assert.throws(() => resolveFlowThinking("max"), (err) => err.code === "INVALID_OPTION");
  const profile = await flowProvider.loadSiteProfile(flowSiteProfilePath);
  assert.equal(validateOptions({ thinking: "high" }, profile).thinking, "high");
  assert.equal(validateOptions({}, profile).thinking, null);
});
