import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireExecLock,
  acquireGenerationSlot,
  computeRequestWeight,
  enforceHeadlessGuard,
  evaluateRateLimit,
  getRateLimitDir,
  getRateLimitStatus,
  openCircuitBreaker,
  pruneLedger,
  resetRateLimit,
  resolveRateLimitPolicy,
} from "../src/lib/rate-limit.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const configDir = path.resolve(__dirname, "..", "config", "sites");

async function readSiteConfig(name) {
  return JSON.parse(await fs.readFile(path.join(configDir, `${name}.json`), "utf8"));
}

async function withTempRuntime(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "web-image-rl-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("site profiles expose conservative rateLimit policies and riskPatterns", async () => {
  const flow = await readSiteConfig("flow");
  const gemini = await readSiteConfig("gemini");
  const chatgpt = await readSiteConfig("chatgpt");

  const flowPolicy = resolveRateLimitPolicy(flow);
  assert.equal(flowPolicy.minGapMs, 75000);
  assert.equal(flowPolicy.window10mMax, 4);
  assert.equal(flowPolicy.window30mMax, 8);
  assert.equal(flowPolicy.window60mMax, 12);
  assert.equal(flowPolicy.burstCount, 4);
  assert.equal(flowPolicy.upscaleWeightMultiplier, 1.5);
  assert.equal(flowPolicy.requireHeaded, true);
  assert.ok(flow.riskPatterns.includes("我们发现了一些异常活动"));

  const geminiPolicy = resolveRateLimitPolicy(gemini);
  assert.equal(geminiPolicy.minGapMs, 60000);
  assert.equal(geminiPolicy.requireHeaded, false);
  assert.equal(computeRequestWeight({ resolution: "4k" }, geminiPolicy), 1);
  assert.equal(computeRequestWeight({ resolution: "4k" }, flowPolicy), 1.5);
  assert.equal(computeRequestWeight({ resolution: "2k" }, flowPolicy), 1.5);
  assert.equal(computeRequestWeight({ resolution: "1k" }, flowPolicy), 1);

  const chatgptPolicy = resolveRateLimitPolicy(chatgpt);
  assert.equal(chatgptPolicy.minGapMs, 90000);
  assert.equal(chatgptPolicy.window10mMax, 3);
  assert.equal(chatgptPolicy.burstCount, 3);
});

test("evaluateRateLimit enforces minGap + jitter, sliding windows, 4K weight, and burst break", () => {
  const now = 10_000_000;
  const policy = {
    minGapMs: 75000,
    jitterMs: 20000,
    window10mMax: 4,
    window30mMax: 8,
    window60mMax: 12,
    burstCount: 4,
    burstBreakMinMs: 180000,
    burstBreakMaxMs: 300000,
    maxInlineWaitMs: 180000,
  };

  // Empty ledger runs immediately
  const emptyEval = evaluateRateLimit({ provider: "flow", runs: [], reservations: [] }, policy, { now });
  assert.equal(emptyEval.allowedNow, true);
  assert.equal(emptyEval.waitMs, 0);

  // Min gap + jitter (0.5 -> +10s)
  const minGapEval = evaluateRateLimit(
    { provider: "flow", runs: [{ startedAt: now - 30000, weight: 1, outcome: "success" }], reservations: [] },
    policy,
    { now, rng: () => 0.5 },
  );
  assert.equal(minGapEval.allowedNow, false);
  assert.equal(minGapEval.reason, "min_gap");
  assert.equal(minGapEval.waitMs, 55000);

  // Failed-before-submit runs are ignored by quota
  const refundedEval = evaluateRateLimit(
    {
      provider: "flow",
      runs: [{ startedAt: now - 5000, weight: 1, outcome: "failed_before_submit" }],
      reservations: [],
    },
    policy,
    { now },
  );
  assert.equal(refundedEval.allowedNow, true);

  // 4K 1.5x weighting in 10m window: two 4K (3.0) + one 1K (4.0) => next 1K hits window_10m
  const weightedEval = evaluateRateLimit(
    {
      provider: "flow",
      runs: [
        { startedAt: now - 400000, weight: 1.5, outcome: "success" },
        { startedAt: now - 280000, weight: 1.5, outcome: "success" },
        { startedAt: now - 160000, weight: 1, outcome: "success" },
      ],
      reservations: [],
    },
    { ...policy, burstCount: 10 },
    { now, weight: 1, rng: () => 0 },
  );
  assert.equal(weightedEval.allowedNow, false);
  assert.equal(weightedEval.reason, "window_10m");
  assert.equal(weightedEval.nextAllowedAt, now - 400000 + 600000 + 1000);

  // 30m window kicks in even if 10m window is clear
  const runs30m = [];
  for (let i = 0; i < 8; i += 1) {
    runs30m.push({ startedAt: now - 1700000 + i * 110000, weight: 1, outcome: "success" });
  }
  const win30Eval = evaluateRateLimit(
    { provider: "flow", runs: runs30m, reservations: [] },
    { ...policy, window10mMax: 10, burstCount: 20 },
    { now, weight: 1, rng: () => 0 },
  );
  assert.equal(win30Eval.allowedNow, false);
  assert.equal(win30Eval.reason, "window_30m");

  // Contiguous burst streak triggers burst_break
  const burstEval = evaluateRateLimit(
    {
      provider: "flow",
      runs: [
        { startedAt: now - 360000, weight: 1, outcome: "success" },
        { startedAt: now - 270000, weight: 1, outcome: "success" },
        { startedAt: now - 180000, weight: 1, outcome: "success" },
        { startedAt: now - 90000, weight: 1, outcome: "success" },
      ],
      reservations: [],
    },
    { ...policy, window10mMax: 10 },
    { now, weight: 1, rng: () => 0 },
  );
  assert.equal(burstEval.allowedNow, false);
  assert.equal(burstEval.reason, "burst_break");
  assert.equal(burstEval.waitMs, 90000);
});

test("pruneLedger clears expired reservations and resets consecutiveCount after idle break", () => {
  const now = 20_000_000;
  const policy = resolveRateLimitPolicy({ rateLimit: { burstBreakMaxMs: 300000 } });
  const pruned = pruneLedger(
    {
      provider: "flow",
      runs: [
        { startedAt: now - 9000000, weight: 1, outcome: "success" }, // >2h dropped
        { startedAt: now - 700000, weight: 1, outcome: "success" }, // >600s idle
      ],
      reservations: [
        { id: "res_expired", scheduledAt: now - 5000, expiresAt: now - 1000, weight: 1 },
        { id: "res_live", scheduledAt: now + 60000, expiresAt: now + 360000, weight: 1 },
      ],
      consecutiveCount: 4,
      burstCooldownUntil: now - 10000,
    },
    policy,
    now,
  );

  assert.equal(pruned.runs.length, 1);
  assert.deepEqual(pruned.reservations.map((r) => r.id), ["res_live"]);

  // Without live future reservations and idle > 600s, consecutiveCount resets
  const idlePruned = pruneLedger(
    {
      provider: "flow",
      runs: [{ startedAt: now - 700000, weight: 1, outcome: "success" }],
      reservations: [],
      consecutiveCount: 4,
      burstCooldownUntil: now - 10000,
    },
    policy,
    now,
  );
  assert.equal(idlePruned.consecutiveCount, 0);
  assert.equal(idlePruned.burstCooldownUntil, 0);
});

test("acquireGenerationSlot waits inline within cap and staggers multi-caller reservations past cap", async () => {
  await withTempRuntime(async (runtimeRoot) => {
    const profile = {
      rateLimit: {
        minGapMs: 75000,
        jitterMs: 0,
        window10mMax: 2,
        window30mMax: 8,
        window60mMax: 12,
        burstCount: 10,
        maxInlineWaitMs: 120000,
      },
    };
    let fakeNow = 50_000_000;
    const sleeps = [];
    const logs = [];
    const clock = () => fakeNow;
    const fakeSleep = async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    };

    // Run 1 starts cleanly
    const slot1 = await acquireGenerationSlot({
      runtimeRoot,
      providerName: "flow",
      siteProfile: profile,
      nowFn: clock,
      sleep: fakeSleep,
      rng: () => 0,
    });
    await slot1.release({ outcome: "success" });

    // Advance 20s: Run 2 waits 55s inline (<= 120s)
    fakeNow += 20000;
    const slot2 = await acquireGenerationSlot({
      runtimeRoot,
      providerName: "flow",
      siteProfile: profile,
      nowFn: clock,
      sleep: fakeSleep,
      rng: () => 0,
      onWaitLog: (msg) => logs.push(msg),
    });
    assert.equal(slot2.waitedMs, 55000);
    assert.ok(sleeps.reduce((a, b) => a + b, 0) === 55000);
    assert.ok(logs[0].includes("min_gap"));
    await slot2.release({ outcome: "success" });

    // Now window10mMax (2) is full -> Run 3 exceeds inlineCap and gets LOCAL_RATE_LIMITED with reservation
    fakeNow += 10000;
    let errA = null;
    try {
      await acquireGenerationSlot({
        runtimeRoot,
        providerName: "flow",
        siteProfile: profile,
        nowFn: clock,
        sleep: fakeSleep,
        rng: () => 0,
      });
    } catch (err) {
      errA = err;
    }
    assert.equal(errA?.code, "LOCAL_RATE_LIMITED");
    assert.equal(errA?.exitCode, 42);
    assert.ok(errA.details.reservationId);
    const resA = errA.details.reservationId;

    // Concurrent Caller B 1s later MUST get staggered behind Caller A's reservation
    fakeNow += 1000;
    let errB = null;
    try {
      await acquireGenerationSlot({
        runtimeRoot,
        providerName: "flow",
        siteProfile: profile,
        nowFn: clock,
        sleep: fakeSleep,
        rng: () => 0,
      });
    } catch (err) {
      errB = err;
    }
    assert.equal(errB?.code, "LOCAL_RATE_LIMITED");
    assert.notEqual(errB.details.reservationId, resA);
    assert.ok(Date.parse(errB.details.nextAllowedAt) > Date.parse(errA.details.nextAllowedAt));

    // When time reaches A's slot, A redeems resA immediately without queueing behind B
    fakeNow = Date.parse(errA.details.nextAllowedAt);
    const redeemedA = await acquireGenerationSlot({
      runtimeRoot,
      providerName: "flow",
      siteProfile: profile,
      reservationId: resA,
      nowFn: clock,
      sleep: fakeSleep,
      rng: () => 0,
    });
    assert.equal(redeemedA.waitedMs, 0);
    await redeemedA.release({ outcome: "success" });
  });
});

test("exec.lock serializes concurrent holders and recovers dead PID locks", async () => {
  await withTempRuntime(async (runtimeRoot) => {
    const lock1 = await acquireExecLock({ runtimeRoot, providerName: "flow", timeoutMs: 200 });
    assert.ok(lock1);

    // Concurrent lock fails to acquire within 0ms budget
    const lock2 = await acquireExecLock({ runtimeRoot, providerName: "flow", timeoutMs: 0 });
    assert.equal(lock2, null);
    await lock1.release();

    // Write stale dead PID exec.lock manually -> next acquire recovers it automatically
    const lockPath = path.join(getRateLimitDir(runtimeRoot, "flow"), "exec.lock");
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: 999999999, createdAt: Date.now(), holderId: "dead_holder" }),
      "utf8",
    );

    const recovered = await acquireExecLock({ runtimeRoot, providerName: "flow", timeoutMs: 200 });
    assert.ok(recovered, "dead PID lock should be reclaimed cleanly");
    await recovered.release();
  });
});

test("circuit breaker blocks all subsequent acquisitions until resetRateLimit is called", async () => {
  await withTempRuntime(async (runtimeRoot) => {
    const profile = await readSiteConfig("flow");
    await openCircuitBreaker({
      runtimeRoot,
      providerName: "flow",
      reason: "我们发现了一些异常活动",
      screenshot: "/tmp/risk.png",
    });

    const statusOpen = await getRateLimitStatus({ runtimeRoot, providerName: "flow", siteProfile: profile });
    assert.equal(statusOpen.circuitBreaker.state, "OPEN");
    assert.equal(statusOpen.allowedNow, false);
    assert.equal(statusOpen.reason, "circuit_breaker_open");

    await assert.rejects(
      () => acquireGenerationSlot({ runtimeRoot, providerName: "flow", siteProfile: profile }),
      (err) => err.code === "PROVIDER_RISK_BLOCKED" && err.exitCode === 43,
    );

    const statusClosed = await resetRateLimit({ runtimeRoot, providerName: "flow", siteProfile: profile });
    assert.equal(statusClosed.circuitBreaker.state, "CLOSED");
    assert.equal(statusClosed.allowedNow, true);

    const slot = await acquireGenerationSlot({ runtimeRoot, providerName: "flow", siteProfile: profile });
    await slot.release({ outcome: "failed_before_submit" });

    // Refunded failed_before_submit leaves 10m usage at 0
    const statusAfterRefund = await getRateLimitStatus({ runtimeRoot, providerName: "flow", siteProfile: profile });
    assert.equal(statusAfterRefund.windowStats.last10m.used, 0);
  });
});

test("enforceHeadlessGuard blocks --headless on requireHeaded providers unless --allow-headless is passed", () => {
  assert.throws(
    () => enforceHeadlessGuard({ headless: true, allowHeadless: false, policy: { requireHeaded: true }, providerName: "flow" }),
    (err) => err.code === "HEADLESS_BLOCKED" && err.exitCode === 1,
  );
  assert.doesNotThrow(() =>
    enforceHeadlessGuard({ headless: true, allowHeadless: true, policy: { requireHeaded: true }, providerName: "flow" }),
  );
  assert.doesNotThrow(() =>
    enforceHeadlessGuard({ headless: false, allowHeadless: false, policy: { requireHeaded: true }, providerName: "flow" }),
  );
});
