// @input:    runtimeRoot, providerName, siteProfile, genOptions, rate-limit options
// @output:   per-provider throttling ledger, staggered slot reservation queue, cross-process exec/state locks, and risk circuit breaker
// @rule:     所有渠道限流与风控关键词从 config/sites/<provider>.json 的 rateLimit 读取，不在本文件硬编码平台特化分支。

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";

const DEFAULT_POLICY = {
  minGapMs: 60000,
  jitterMs: 15000,
  window10mMax: 4,
  window30mMax: 8,
  window60mMax: 12,
  burstCount: 4,
  burstBreakMinMs: 180000,
  burstBreakMaxMs: 300000,
  maxInlineWaitMs: 180000,
  upscaleWeightMultiplier: 1,
  requireHeaded: false,
};

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const STATE_LOCK_STALE_MS = 15 * 1000;
const EXEC_LOCK_STALE_MS = 20 * 60 * 1000;
const RESERVATION_TTL_MS = 5 * 60 * 1000;
const BUSY_LOCK_RETRY_MS = 15 * 1000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isFiniteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function resolveRateLimitPolicy(siteProfile = {}) {
  const cfg = siteProfile?.rateLimit && typeof siteProfile.rateLimit === "object" ? siteProfile.rateLimit : {};
  const minGapMs = isFiniteNonNegative(cfg.minGapMs) ? cfg.minGapMs : DEFAULT_POLICY.minGapMs;
  const jitterMs = isFiniteNonNegative(cfg.jitterMs) ? cfg.jitterMs : DEFAULT_POLICY.jitterMs;
  const window10mMax = isFiniteNonNegative(cfg.window10mMax) && cfg.window10mMax > 0 ? cfg.window10mMax : DEFAULT_POLICY.window10mMax;
  const window30mMax = isFiniteNonNegative(cfg.window30mMax) && cfg.window30mMax > 0 ? cfg.window30mMax : DEFAULT_POLICY.window30mMax;
  const window60mMax = isFiniteNonNegative(cfg.window60mMax) && cfg.window60mMax > 0 ? cfg.window60mMax : DEFAULT_POLICY.window60mMax;
  const burstCount = isFiniteNonNegative(cfg.burstCount) && cfg.burstCount > 0 ? cfg.burstCount : DEFAULT_POLICY.burstCount;
  const burstBreakMinMs = isFiniteNonNegative(cfg.burstBreakMinMs) ? cfg.burstBreakMinMs : DEFAULT_POLICY.burstBreakMinMs;
  const burstBreakMaxMs = isFiniteNonNegative(cfg.burstBreakMaxMs)
    ? Math.max(burstBreakMinMs, cfg.burstBreakMaxMs)
    : Math.max(burstBreakMinMs, DEFAULT_POLICY.burstBreakMaxMs);
  const maxInlineWaitMs = isFiniteNonNegative(cfg.maxInlineWaitMs)
    ? cfg.maxInlineWaitMs
    : DEFAULT_POLICY.maxInlineWaitMs;
  const upscaleWeightMultiplier =
    isFiniteNonNegative(cfg.upscaleWeightMultiplier) && cfg.upscaleWeightMultiplier > 0
      ? cfg.upscaleWeightMultiplier
      : DEFAULT_POLICY.upscaleWeightMultiplier;
  const requireHeaded = typeof cfg.requireHeaded === "boolean" ? cfg.requireHeaded : DEFAULT_POLICY.requireHeaded;

  return {
    minGapMs,
    jitterMs,
    window10mMax,
    window30mMax,
    window60mMax,
    burstCount,
    burstBreakMinMs,
    burstBreakMaxMs,
    maxInlineWaitMs,
    upscaleWeightMultiplier,
    requireHeaded,
  };
}

export function computeRequestWeight(genOptions = {}, policy = DEFAULT_POLICY) {
  const resolution = String(genOptions?.resolution || "").trim().toLowerCase();
  if (resolution === "2k" || resolution === "4k") {
    return Number(policy?.upscaleWeightMultiplier) || 1;
  }
  return 1;
}

export function getRateLimitDir(runtimeRoot, providerName) {
  return path.join(runtimeRoot, "rate-limit", providerName);
}

export function createEmptyLedger(providerName) {
  return {
    version: 1,
    provider: providerName,
    runs: [],
    reservations: [],
    consecutiveCount: 0,
    burstCooldownUntil: 0,
    circuitBreaker: {
      state: "CLOSED",
      openedAt: null,
      reason: null,
      screenshot: null,
    },
  };
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

export function pruneLedger(rawLedger, policy = DEFAULT_POLICY, now = Date.now()) {
  const base = createEmptyLedger(rawLedger?.provider || "unknown");
  const ledger = {
    version: 1,
    provider: rawLedger?.provider || base.provider,
    runs: Array.isArray(rawLedger?.runs)
      ? rawLedger.runs.filter((run) => run && Number.isFinite(run.startedAt) && run.startedAt >= now - TWO_HOURS_MS)
      : [],
    reservations: Array.isArray(rawLedger?.reservations)
      ? rawLedger.reservations.filter(
          (res) =>
            res &&
            res.id &&
            Number.isFinite(res.scheduledAt) &&
            Number.isFinite(res.expiresAt) &&
            res.expiresAt > now,
        )
      : [],
    consecutiveCount: Number.isFinite(rawLedger?.consecutiveCount) ? Math.max(0, rawLedger.consecutiveCount) : 0,
    burstCooldownUntil: Number.isFinite(rawLedger?.burstCooldownUntil) ? rawLedger.burstCooldownUntil : 0,
    circuitBreaker:
      rawLedger?.circuitBreaker && rawLedger.circuitBreaker.state === "OPEN"
        ? {
            state: "OPEN",
            openedAt: rawLedger.circuitBreaker.openedAt || null,
            reason: rawLedger.circuitBreaker.reason || null,
            screenshot: rawLedger.circuitBreaker.screenshot || null,
          }
        : { ...base.circuitBreaker },
  };

  // Mark dead running entries as orphaned while retaining their timestamps for accurate window accounting
  for (const run of ledger.runs) {
    if (run.outcome === "running" && run.pid && !isProcessAlive(run.pid)) {
      run.outcome = "orphaned";
      run.finishedAt = run.finishedAt || now;
    }
  }

  const idleThresholdMs = Math.max(policy.burstBreakMaxMs || DEFAULT_POLICY.burstBreakMaxMs, 600000);
  const countableTimestamps = [
    ...ledger.runs.filter((r) => r.outcome !== "failed_before_submit").map((r) => r.startedAt),
    ...ledger.reservations.map((r) => r.scheduledAt),
  ];
  const latestActivity = countableTimestamps.length > 0 ? Math.max(...countableTimestamps) : 0;

  if (
    (latestActivity === 0 || now - latestActivity > idleThresholdMs) &&
    ledger.burstCooldownUntil <= now
  ) {
    ledger.consecutiveCount = 0;
    ledger.burstCooldownUntil = 0;
  }

  return ledger;
}

function summarizeWindows(events, policy, now) {
  const sumWithin = (windowMs) =>
    events
      .filter((ev) => ev.ts > now - windowMs && ev.ts <= now)
      .reduce((acc, ev) => acc + (Number(ev.weight) || 1), 0);

  return {
    last10m: { used: Number(sumWithin(600000).toFixed(2)), max: policy.window10mMax },
    last30m: { used: Number(sumWithin(1800000).toFixed(2)), max: policy.window30mMax },
    last60m: { used: Number(sumWithin(3600000).toFixed(2)), max: policy.window60mMax },
  };
}

function countContiguousTail(sortedEvents, burstBreakMinMs) {
  if (sortedEvents.length === 0) return 0;
  let streak = 1;
  for (let i = sortedEvents.length - 1; i > 0; i -= 1) {
    if (sortedEvents[i].ts - sortedEvents[i - 1].ts < burstBreakMinMs) {
      streak += 1;
    } else {
      break;
    }
  }
  return streak;
}

export function evaluateRateLimit(
  rawLedger,
  rawPolicy = DEFAULT_POLICY,
  { now = Date.now(), weight = 1, reservationId = null, rng = Math.random } = {},
) {
  const policy = resolveRateLimitPolicy({ rateLimit: rawPolicy });
  const ledger = pruneLedger(rawLedger, policy, now);

  const countableRuns = ledger.runs
    .filter((run) => run.outcome !== "failed_before_submit")
    .map((run) => ({ ts: run.startedAt, weight: Number(run.weight) || 1, kind: "run" }));

  const matchedReservation = reservationId
    ? ledger.reservations.find((res) => res.id === reservationId) || null
    : null;

  const otherReservations = ledger.reservations
    .filter((res) => res.id !== reservationId)
    .map((res) => ({ ts: res.scheduledAt, weight: Number(res.weight) || 1, kind: "reservation" }));

  const effectiveEvents = [...countableRuns, ...otherReservations].sort((a, b) => a.ts - b.ts);
  const baseStats = {
    ...summarizeWindows(countableRuns, policy, now),
    activeReservations: ledger.reservations.length,
  };

  if (ledger.circuitBreaker.state === "OPEN") {
    return {
      allowedNow: false,
      blockedByCircuitBreaker: true,
      reason: "circuit_breaker_open",
      circuitBreaker: ledger.circuitBreaker,
      waitMs: null,
      nextAllowedAt: null,
      windowStats: baseStats,
    };
  }

  let candidate = now;
  let reason = null;

  const setCandidate = (targetTs, nextReason) => {
    if (targetTs > candidate) {
      candidate = targetTs;
      reason = nextReason;
    }
  };

  if (matchedReservation && matchedReservation.scheduledAt > candidate) {
    setCandidate(matchedReservation.scheduledAt, "reservation_scheduled");
  }

  // Roll randomness once per evaluation so constraint convergence is strictly monotonic
  const jitter = matchedReservation ? 0 : Math.floor(rng() * policy.jitterMs);
  const burstExtraMs = matchedReservation
    ? 0
    : Math.floor(rng() * Math.max(0, policy.burstBreakMaxMs - policy.burstBreakMinMs));

  if (ledger.burstCooldownUntil > candidate) {
    setCandidate(ledger.burstCooldownUntil, "burst_break");
  }

  const windows = [
    { ms: 600000, max: policy.window10mMax, label: "window_10m" },
    { ms: 1800000, max: policy.window30mMax, label: "window_30m" },
    { ms: 3600000, max: policy.window60mMax, label: "window_60m" },
  ];

  for (let iter = 0; iter < 32; iter += 1) {
    const prevCandidate = candidate;

    // When appending to the queue without an active reservation, respect all queued future reservations too
    const precedingEvents = matchedReservation
      ? effectiveEvents.filter((ev) => ev.ts <= candidate)
      : effectiveEvents;

    if (precedingEvents.length > 0) {
      const latestEvent = precedingEvents[precedingEvents.length - 1];
      const minGapTarget = latestEvent.ts + policy.minGapMs + jitter;
      setCandidate(minGapTarget, "min_gap");

      const streak = countContiguousTail(precedingEvents, policy.burstBreakMinMs);
      if (policy.burstCount > 0 && streak > 0 && streak % policy.burstCount === 0) {
        const burstTarget = latestEvent.ts + policy.burstBreakMinMs + burstExtraMs;
        setCandidate(burstTarget, "burst_break");
      }
    }

    for (const win of windows) {
      if (weight > win.max + 1e-9) {
        continue;
      }
      const inWindow = effectiveEvents.filter(
        (ev) => ev.ts > candidate - win.ms && ev.ts <= candidate,
      );
      let used = inWindow.reduce((sum, ev) => sum + ev.weight, 0);
      let dropIndex = 0;
      while (used + weight > win.max + 1e-9 && dropIndex < inWindow.length) {
        const oldest = inWindow[dropIndex];
        used -= oldest.weight;
        dropIndex += 1;
        setCandidate(oldest.ts + win.ms + 1000, win.label);
      }
    }

    if (candidate === prevCandidate) {
      break;
    }
  }

  const waitMs = Math.max(0, candidate - now);
  return {
    allowedNow: waitMs === 0,
    blockedByCircuitBreaker: false,
    reason: waitMs === 0 ? null : reason,
    circuitBreaker: ledger.circuitBreaker,
    waitMs,
    nextAllowedAt: candidate,
    windowStats: baseStats,
  };
}

async function acquireLockFile(lockPath, { timeoutMs = 10000, staleMs = STATE_LOCK_STALE_MS, pollMs = 100, holderInfo = {}, sleep = defaultSleep } = {}) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + Math.max(0, timeoutMs);

  while (true) {
    try {
      const handle = await fs.open(lockPath, "wx");
      try {
        const payload = {
          pid: process.pid,
          createdAt: Date.now(),
          ...holderInfo,
        };
        await handle.writeFile(JSON.stringify(payload), "utf8");
      } finally {
        await handle.close();
      }
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }

      // Check whether the lock holder died or went stale
      let stale = false;
      try {
        const raw = await fs.readFile(lockPath, "utf8");
        const parsed = JSON.parse(raw);
        const ageMs = Date.now() - Number(parsed?.createdAt || 0);
        if ((parsed?.pid && !isProcessAlive(parsed.pid)) || ageMs > staleMs) {
          stale = true;
        }
      } catch {
        const stat = await fs.stat(lockPath).catch(() => null);
        if (!stat || Date.now() - stat.mtimeMs > staleMs) {
          stale = true;
        }
      }

      if (stale) {
        await fs.unlink(lockPath).catch(() => {});
        continue;
      }

      if (Date.now() >= deadline) {
        return false;
      }

      await sleep(Math.min(pollMs, Math.max(20, deadline - Date.now())));
    }
  }
}

async function releaseLockFile(lockPath, expectedHolderId = null) {
  if (expectedHolderId) {
    try {
      const raw = await fs.readFile(lockPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed?.holderId && parsed.holderId !== expectedHolderId) {
        return;
      }
    } catch {
      return;
    }
  }
  await fs.unlink(lockPath).catch(() => {});
}

async function isLockActive(lockPath, staleMs) {
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    const ageMs = Date.now() - Number(parsed?.createdAt || 0);
    if (ageMs > staleMs) return false;
    if (parsed?.pid && !isProcessAlive(parsed.pid)) return false;
    return true;
  } catch {
    return false;
  }
}

async function readLedger(ledgerPath, providerName) {
  try {
    const raw = await fs.readFile(ledgerPath, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return createEmptyLedger(providerName);
    }
    return createEmptyLedger(providerName);
  }
}

async function writeLedger(ledgerPath, ledger) {
  await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
  const tmpPath = `${ledgerPath}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
  await fs.rename(tmpPath, ledgerPath);
}

async function withStateLock(runtimeRoot, providerName, fn, hooks = {}) {
  const dir = getRateLimitDir(runtimeRoot, providerName);
  const lockPath = path.join(dir, "state.lock");
  const acquired = await acquireLockFile(lockPath, {
    timeoutMs: 10000,
    staleMs: STATE_LOCK_STALE_MS,
    pollMs: 50,
    sleep: hooks.sleep,
  });
  if (!acquired) {
    throw new CliError("RATE_LIMIT_LOCK_TIMEOUT", `Timed out acquiring state lock for provider "${providerName}".`, {
      exitCode: 1,
    });
  }
  try {
    return await fn(dir);
  } finally {
    await releaseLockFile(lockPath);
  }
}

export async function acquireExecLock({
  runtimeRoot,
  providerName,
  timeoutMs = 180000,
  pollMs = 500,
  sleep = defaultSleep,
}) {
  const dir = getRateLimitDir(runtimeRoot, providerName);
  const lockPath = path.join(dir, "exec.lock");
  const holderId = `exec_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
  const acquired = await acquireLockFile(lockPath, {
    timeoutMs,
    staleMs: EXEC_LOCK_STALE_MS,
    pollMs,
    holderInfo: { holderId },
    sleep,
  });
  if (!acquired) {
    return null;
  }
  return {
    holderId,
    lockPath,
    release: async () => releaseLockFile(lockPath, holderId),
  };
}

export async function getRateLimitStatus({ runtimeRoot, providerName, siteProfile = {}, now = Date.now() }) {
  const policy = resolveRateLimitPolicy(siteProfile);
  const dir = getRateLimitDir(runtimeRoot, providerName);
  const ledgerPath = path.join(dir, "ledger.json");
  const execLockPath = path.join(dir, "exec.lock");

  const rawLedger = await readLedger(ledgerPath, providerName);
  const ledger = pruneLedger(rawLedger, policy, now);
  const evalResult = evaluateRateLimit(ledger, policy, { now, weight: 1, rng: () => 0 });
  const execLockHeld = await isLockActive(execLockPath, EXEC_LOCK_STALE_MS);

  return {
    provider: providerName,
    policy,
    circuitBreaker: evalResult.circuitBreaker,
    windowStats: evalResult.windowStats,
    allowedNow: evalResult.allowedNow && !execLockHeld,
    execLockHeld,
    reason: evalResult.blockedByCircuitBreaker
      ? evalResult.reason
      : execLockHeld && evalResult.allowedNow
        ? "exec_lock_busy"
        : evalResult.reason,
    waitMs: evalResult.waitMs,
    retryAfterSeconds: evalResult.waitMs == null ? null : Math.ceil(evalResult.waitMs / 1000),
    nextAllowedAt: evalResult.nextAllowedAt == null ? null : new Date(evalResult.nextAllowedAt).toISOString(),
  };
}

export async function resetRateLimit({ runtimeRoot, providerName, siteProfile = {}, clearHistory = false, now = Date.now() }) {
  const policy = resolveRateLimitPolicy(siteProfile);
  await withStateLock(runtimeRoot, providerName, async (dir) => {
    const ledgerPath = path.join(dir, "ledger.json");
    const raw = await readLedger(ledgerPath, providerName);
    const ledger = clearHistory ? createEmptyLedger(providerName) : pruneLedger(raw, policy, now);
    ledger.circuitBreaker = { state: "CLOSED", openedAt: null, reason: null, screenshot: null };
    if (clearHistory) {
      ledger.runs = [];
      ledger.reservations = [];
      ledger.consecutiveCount = 0;
      ledger.burstCooldownUntil = 0;
    }
    await writeLedger(ledgerPath, ledger);
  });
  return getRateLimitStatus({ runtimeRoot, providerName, siteProfile, now });
}

export async function openCircuitBreaker({ runtimeRoot, providerName, reason, screenshot = null, now = Date.now() }) {
  return withStateLock(runtimeRoot, providerName, async (dir) => {
    const ledgerPath = path.join(dir, "ledger.json");
    const raw = await readLedger(ledgerPath, providerName);
    const ledger = pruneLedger(raw, DEFAULT_POLICY, now);
    ledger.circuitBreaker = {
      state: "OPEN",
      openedAt: new Date(now).toISOString(),
      reason: reason || "Provider risk/anti-bot block detected",
      screenshot: screenshot || null,
    };
    await writeLedger(ledgerPath, ledger);
    return ledger.circuitBreaker;
  });
}

export function enforceHeadlessGuard({ headless, allowHeadless = false, policy = DEFAULT_POLICY, providerName = "flow" }) {
  if (policy?.requireHeaded && headless && !allowHeadless) {
    throw new CliError(
      "HEADLESS_BLOCKED",
      `Provider "${providerName}" requires headed mode by default to avoid triggering anti-bot checks.`,
      {
        exitCode: 1,
        details: {
          provider: providerName,
          hint: "Remove --headless to run in headed mode (recommended), or pass --allow-headless to override explicitly.",
        },
      },
    );
  }
}

function buildCircuitBreakerError(providerName, circuitBreaker) {
  return new CliError(
    "PROVIDER_RISK_BLOCKED",
    `Provider "${providerName}" circuit breaker is OPEN due to a previous risk/anti-bot notice: ${circuitBreaker?.reason || "unknown reason"}`,
    {
      exitCode: 43,
      details: {
        provider: providerName,
        circuitBreaker,
        hint: `Inspect the provider manually in your browser and verify it is healthy, then run \`node ./bin/web-image.js rate-limit reset --provider ${providerName}\`.`,
      },
    },
  );
}

function buildRateLimitedError({
  providerName,
  reason,
  waitMs,
  nextAllowedAt,
  reservationId,
  windowStats,
}) {
  const retryAfterSeconds = Math.max(1, Math.ceil(waitMs / 1000));
  return new CliError(
    "LOCAL_RATE_LIMITED",
    `Local safety limit reached for "${providerName}" (${reason}). Reserved slot ${reservationId} in ${retryAfterSeconds}s.`,
    {
      exitCode: 42,
      details: {
        provider: providerName,
        reason,
        waitMs,
        retryAfterSeconds,
        nextAllowedAt: new Date(nextAllowedAt).toISOString(),
        reservationId,
        windowStats,
        hint: `Wait ${retryAfterSeconds}s (or schedule a wakeup in ${retryAfterSeconds + 5}s) and rerun with \`--reservation-id ${reservationId}\`, or pass \`--on-limit wait\` to wait inline.`,
      },
    },
  );
}

export async function acquireGenerationSlot({
  runtimeRoot,
  providerName,
  siteProfile = {},
  weight = 1,
  onLimit = "auto",
  maxInlineWaitMs,
  maxWaitMs = 1800000,
  reservationId = null,
  disableRateLimit = false,
  holdExecLock = true,
  keepExecLockOnRelease = false,
  nowFn = Date.now,
  rng = Math.random,
  sleep = defaultSleep,
  onWaitLog = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  if (disableRateLimit) {
    const execLock = holdExecLock
      ? await acquireExecLock({ runtimeRoot, providerName, timeoutMs: maxWaitMs, sleep })
      : null;
    if (holdExecLock && !execLock) {
      throw new CliError("EXEC_LOCK_BUSY", `Another "${providerName}" session is currently busy.`, {
        exitCode: 42,
      });
    }
    const releaseExecLock = async () => {
      if (execLock) await execLock.release();
    };
    return {
      runId: null,
      reservationId: null,
      waitedMs: 0,
      policy: resolveRateLimitPolicy(siteProfile),
      releaseExecLock,
      release: async () => {
        if (!keepExecLockOnRelease) {
          await releaseExecLock();
        }
      },
    };
  }

  const policy = resolveRateLimitPolicy(siteProfile);
  const inlineCap =
    onLimit === "wait"
      ? maxWaitMs
      : onLimit === "fail-fast"
        ? 0
        : (maxInlineWaitMs ?? policy.maxInlineWaitMs);

  const startedWaitingAt = nowFn();
  let activeReservationId = reservationId;
  let loggedWait = false;
  let execLock = null;

  try {
    while (true) {
      const now = nowFn();
      const decision = await withStateLock(
        runtimeRoot,
        providerName,
        async (dir) => {
          const ledgerPath = path.join(dir, "ledger.json");
          const raw = await readLedger(ledgerPath, providerName);
          const ledger = pruneLedger(raw, policy, now);
          const evalResult = evaluateRateLimit(ledger, policy, {
            now,
            weight,
            reservationId: activeReservationId,
            rng,
          });

          if (evalResult.blockedByCircuitBreaker) {
            return { action: "circuit_open", circuitBreaker: evalResult.circuitBreaker };
          }

          if (evalResult.waitMs > 0) {
            const elapsedWait = now - startedWaitingAt;
            const totalProjectedWait = elapsedWait + evalResult.waitMs;
            const existingRes = activeReservationId
              ? ledger.reservations.find((r) => r.id === activeReservationId)
              : null;

            const resId = existingRes?.id || activeReservationId || `res_${crypto.randomBytes(4).toString("hex")}`;
            if (existingRes) {
              existingRes.scheduledAt = evalResult.nextAllowedAt;
              existingRes.expiresAt = evalResult.nextAllowedAt + RESERVATION_TTL_MS;
              existingRes.weight = weight;
            } else {
              ledger.reservations.push({
                id: resId,
                scheduledAt: evalResult.nextAllowedAt,
                expiresAt: evalResult.nextAllowedAt + RESERVATION_TTL_MS,
                weight,
                pid: process.pid,
                createdAt: now,
              });
            }
            await writeLedger(ledgerPath, ledger);
            activeReservationId = resId;

            if (totalProjectedWait > inlineCap) {
              return {
                action: "rate_limited",
                evalResult,
                reservationId: resId,
              };
            }
            return {
              action: "sleep",
              waitMs: evalResult.waitMs,
              reason: evalResult.reason,
              nextAllowedAt: evalResult.nextAllowedAt,
              reservationId: resId,
            };
          }

          // Timing constraints satisfied; caller must acquire exec.lock before claiming the run slot
          return { action: "ready_for_exec_lock" };
        },
        { sleep },
      );

      if (decision.action === "circuit_open") {
        throw buildCircuitBreakerError(providerName, decision.circuitBreaker);
      }

      if (decision.action === "rate_limited") {
        throw buildRateLimitedError({
          providerName,
          reason: decision.evalResult.reason,
          waitMs: decision.evalResult.waitMs,
          nextAllowedAt: decision.evalResult.nextAllowedAt,
          reservationId: decision.reservationId,
          windowStats: decision.evalResult.windowStats,
        });
      }

      if (decision.action === "sleep") {
        if (!loggedWait) {
          onWaitLog(
            `[rate-limit:${providerName}] waiting ${Math.ceil(decision.waitMs / 1000)}s (${decision.reason}, reservation=${decision.reservationId})`,
          );
          loggedWait = true;
        }
        const chunkMs = Math.min(5000, Math.max(50, decision.nextAllowedAt - nowFn()));
        await sleep(chunkMs);
        continue;
      }

      // Ready to run: acquire exec.lock if required
      if (holdExecLock && !execLock) {
        const remainingBudget = Math.max(0, inlineCap - (nowFn() - startedWaitingAt));
        execLock = await acquireExecLock({
          runtimeRoot,
          providerName,
          timeoutMs: remainingBudget,
          pollMs: Math.min(500, Math.max(50, remainingBudget)),
          sleep,
        });

        if (!execLock) {
          // Exec lock held beyond inline wait cap: reserve a short staggered retry slot and return LOCAL_RATE_LIMITED
          const retryNow = nowFn();
          const retryAt = retryNow + BUSY_LOCK_RETRY_MS;
          const retryRes = await withStateLock(
            runtimeRoot,
            providerName,
            async (dir) => {
              const ledgerPath = path.join(dir, "ledger.json");
              const raw = await readLedger(ledgerPath, providerName);
              const ledger = pruneLedger(raw, policy, retryNow);
              const resId = activeReservationId || `res_${crypto.randomBytes(4).toString("hex")}`;
              const existing = ledger.reservations.find((r) => r.id === resId);
              if (existing) {
                existing.scheduledAt = retryAt;
                existing.expiresAt = retryAt + RESERVATION_TTL_MS;
              } else {
                ledger.reservations.push({
                  id: resId,
                  scheduledAt: retryAt,
                  expiresAt: retryAt + RESERVATION_TTL_MS,
                  weight,
                  pid: process.pid,
                  createdAt: retryNow,
                });
              }
              await writeLedger(ledgerPath, ledger);
              const stats = summarizeWindows(
                ledger.runs
                  .filter((r) => r.outcome !== "failed_before_submit")
                  .map((r) => ({ ts: r.startedAt, weight: r.weight })),
                policy,
                retryNow,
              );
              return { resId, stats: { ...stats, activeReservations: ledger.reservations.length } };
            },
            { sleep },
          );
          throw buildRateLimitedError({
            providerName,
            reason: "exec_lock_busy",
            waitMs: BUSY_LOCK_RETRY_MS,
            nextAllowedAt: retryAt,
            reservationId: retryRes.resId,
            windowStats: retryRes.stats,
          });
        }
      }

      // Re-check ledger atomically with exec.lock held and record this run
      const claim = await withStateLock(
        runtimeRoot,
        providerName,
        async (dir) => {
          const claimNow = nowFn();
          const ledgerPath = path.join(dir, "ledger.json");
          const raw = await readLedger(ledgerPath, providerName);
          const ledger = pruneLedger(raw, policy, claimNow);

          if (ledger.circuitBreaker.state === "OPEN") {
            return { ok: false, circuitBreaker: ledger.circuitBreaker };
          }

          const evalAgain = evaluateRateLimit(ledger, policy, {
            now: claimNow,
            weight,
            reservationId: activeReservationId,
            rng: () => 0,
          });

          if (evalAgain.waitMs > 0) {
            return { ok: false, retrySleepMs: evalAgain.waitMs };
          }

          const runId = `run_${crypto.randomBytes(4).toString("hex")}`;
          if (activeReservationId) {
            ledger.reservations = ledger.reservations.filter((r) => r.id !== activeReservationId);
          }
          ledger.runs.push({
            id: runId,
            startedAt: claimNow,
            finishedAt: null,
            weight,
            outcome: "running",
            pid: process.pid,
          });
          ledger.consecutiveCount += 1;
          await writeLedger(ledgerPath, ledger);
          return { ok: true, runId, startedAt: claimNow };
        },
        { sleep },
      );

      if (!claim.ok) {
        if (claim.circuitBreaker) {
          throw buildCircuitBreakerError(providerName, claim.circuitBreaker);
        }
        // Another process slipped in right before we grabbed execLock; release execLock cleanly and re-evaluate
        if (execLock) {
          await execLock.release();
          execLock = null;
        }
        continue;
      }

      const runId = claim.runId;
      let released = false;
      let execReleased = false;
      const releaseExecLock = async () => {
        if (execLock && !execReleased) {
          execReleased = true;
          await execLock.release();
        }
      };
      return {
        runId,
        reservationId: activeReservationId,
        waitedMs: Math.max(0, nowFn() - startedWaitingAt),
        policy,
        releaseExecLock,
        release: async ({ outcome = "success", riskReason = null, screenshot = null } = {}) => {
          if (released) return;
          released = true;
          try {
            await withStateLock(
              runtimeRoot,
              providerName,
              async (dir) => {
                const finishNow = nowFn();
                const ledgerPath = path.join(dir, "ledger.json");
                const raw = await readLedger(ledgerPath, providerName);
                const ledger = pruneLedger(raw, policy, finishNow);

                if (outcome === "failed_before_submit") {
                  ledger.runs = ledger.runs.filter((r) => r.id !== runId);
                  ledger.consecutiveCount = Math.max(0, ledger.consecutiveCount - 1);
                } else {
                  const target = ledger.runs.find((r) => r.id === runId);
                  if (target) {
                    target.finishedAt = finishNow;
                    target.outcome = outcome;
                  }
                  if (outcome === "risk_blocked") {
                    ledger.circuitBreaker = {
                      state: "OPEN",
                      openedAt: new Date(finishNow).toISOString(),
                      reason: riskReason || "Provider risk/anti-bot block detected",
                      screenshot: screenshot || null,
                    };
                  }
                }
                await writeLedger(ledgerPath, ledger);
              },
              { sleep },
            );
          } finally {
            if (!keepExecLockOnRelease) {
              await releaseExecLock();
            }
          }
        },
      };
    }
  } catch (error) {
    if (execLock) {
      await execLock.release();
    }
    throw error;
  }
}
