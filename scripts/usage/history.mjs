import { readFileSync, writeFileSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const HOUR = 3600000;
const RETENTION = 31 * 24 * HOUR;
const MAX_BUCKETS = 800;
const MAX_EVENTS = 200000;
const MAX_QUOTA_SAMPLES = 10000;
const MINUTE = 60000;
const QUOTA_GAP = 10 * MINUTE;
const quotaInterval = (at, now) => at >= now - 48 * HOUR ? 5 * MINUTE : 15 * MINUTE;
const SAVE_INTERVAL = 30000;
const SAVE_ERROR = "历史记录保存失败，重启后可能丢失本次记录";
const CAPACITY_ERROR = "历史记录已达容量上限，部分新增 Token 暂未计入";
const validCount = (v) => Number.isSafeInteger(v) && v >= 0;
const percent = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;

const validPrice = v => Number.isFinite(v) && v >= 0;
const quotaScope = (view, key = view?.quotaAccountKey ?? view?.resumeAccountKey) => /^[a-f0-9]{64}$/.test(key || "")
  ? createHash("sha256").update(key + "/" + (view.planType || "")).digest("hex").slice(0, 32) : null;
// The same server-side reset can be reported a second earlier or later from poll to poll.
const resetToleranceSec = 2;
const sameWeeklyReset = (a, b) => Number.isSafeInteger(a) && Number.isSafeInteger(b)
  && Math.abs(a - b) <= resetToleranceSec;

export function quotaWindowId(minutes) {
  if (minutes === 300) return "primaryRemaining";
  return minutes >= 6 * 1440 && minutes <= 8 * 1440 ? "secondaryRemaining" : null;
}

function stabilizeResets(sample, previous) {
  if (!previous || previous.scope !== sample.scope) return sample;
  for (const key of ["primaryResetsAt", "secondaryResetsAt"]) {
    // Resets are Unix seconds. Compare with the last accepted time for each window.
    if (sample[key] !== previous[key] && sample[key] !== null && previous[key] !== null
      && Math.abs(sample[key] - previous[key]) <= 1) {
      sample = {...sample, [key]: previous[key]};
    }
  }
  return sample;
}

function sameQuota(a, b) {
  return a.primaryRemaining === b.primaryRemaining && a.secondaryRemaining === b.secondaryRemaining
    && a.primaryResetsAt === b.primaryResetsAt && a.secondaryResetsAt === b.secondaryResetsAt;
}

function appendQuota(samples, sample, continuous) {
  const previous = samples.at(-1);
  if (previous?.at === sample.at) return;
  // The timestamp alone suffices for short intervals. A sparse line needs proof
  // that every original observation on the interval was within the gap limit.
  let marker;
  if (previous && !continuous) marker = false;
  else if (previous && sample.at - previous.at > QUOTA_GAP) marker = true;
  if (sample.continuousFromPrevious !== marker) {
    sample = {...sample};
    if (marker === undefined) delete sample.continuousFromPrevious;
    else sample.continuousFromPrevious = marker;
  }
  samples.push(sample);
  if (samples.length > MAX_QUOTA_SAMPLES) samples.shift();
}

function compactQuotaSamples(samples, now) {
  const kept = [];
  let previous;
  for (const raw of samples) {
    if (raw.at < now - RETENTION || raw.at > now) continue;
    const sample = stabilizeResets(raw, previous);
    const continuous = previous && previous.scope === sample.scope
      && (sample.continuousFromPrevious ?? (sample.at - previous.at <= QUOTA_GAP));
    if (previous && (!continuous || !sameQuota(previous, sample))) {
      appendQuota(kept, previous, true);
      appendQuota(kept, sample, continuous);
    } else if (!previous || sample.at - kept.at(-1).at >= quotaInterval(sample.at, now)) {
      appendQuota(kept, sample, true);
    }
    previous = sample;
  }
  if (previous) appendQuota(kept, previous, true);
  return kept;
}

// Stores aggregates and hashed event identities only, never conversation text.
export class UsageHistory {
  constructor({ filePath = null, now = () => Date.now() } = {}) {
    this.filePath = filePath;
    this.now = now;
    this.buckets = new Map();
    this.seen = new Map();
    this.quotaEvents = new Map();
    this.quotaRanges = [];
    this.quotaSamples = [];
    this.pendingQuota = null;
    this.updatedAt = null;
    this.error = null;
    this.dirty = false;
    this.lastSaveAttempt = null;
    this.cached = null;
    this.lastPrune = 0;
    if (filePath) {
      try {
        if (statSync(filePath).size > 24 * 1024 * 1024) throw new Error("oversize");
        const data = JSON.parse(readFileSync(filePath, "utf8"));
        if (data.schemaVersion !== 1) throw new Error("schema");
        if (!Array.isArray(data.tokenBuckets) || !Array.isArray(data.seen) || !Array.isArray(data.quotaSamples)
          || (data.tokenBuckets.length > 0 && data.seen.length === 0)) throw new Error("incomplete");
        if (data.tokenBuckets.length > MAX_BUCKETS || data.seen.length > MAX_EVENTS
          || data.quotaSamples.length > MAX_QUOTA_SAMPLES) throw new Error("capacity");
        // Load aggregates and their deduplication ledger together. A partial load
        // could replay an already counted event after a later entry fails validation.
        const buckets = new Map();
        const seen = new Map();
        for (const b of data.tokenBuckets) {
          if (!b || !Number.isFinite(b.start) || !validCount(b.totalTokens)) throw new Error("bucket");
          buckets.set(b.start, {
            start: b.start, totalTokens: b.totalTokens,
            inputTokens: validCount(b.inputTokens) ? b.inputTokens : null,
            cachedInputTokens: validCount(b.cachedInputTokens) ? b.cachedInputTokens : null,
            outputTokens: validCount(b.outputTokens) ? b.outputTokens : null,
          });
        }
        // Prices follow the original dedup ledger's order. Old installations can still read its pairs.
        const prices = Array.isArray(data.quotaEvents) && data.quotaEvents.length === data.seen.length ? data.quotaEvents : [];
        const quotaEvents = new Map();
        for (const [index, pair] of data.seen.entries()) {
          if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string"
            || !/^[a-f0-9]{32}$/.test(pair[0]) || !Number.isFinite(pair[1])) throw new Error("identity");
          seen.set(pair[0], pair[1]);
          const entry = prices[index];
          if (Array.isArray(entry) && validCount(entry[0]) && entry[0] > 0
              && (entry[1] === null || validPrice(entry[1]))) {
            quotaEvents.set(pair[0], [entry[0], entry[1], entry[2] === true]);
          }
        }
        const quotaSamples = data.quotaSamples.map(s => {
          if (!s || !Number.isFinite(s.at)) throw new Error("quota sample");
          return {
            at: s.at, primaryRemaining: percent(s.primaryRemaining), secondaryRemaining: percent(s.secondaryRemaining),
            primaryResetsAt: Number.isFinite(s.primaryResetsAt) ? s.primaryResetsAt : null,
            secondaryResetsAt: Number.isFinite(s.secondaryResetsAt) ? s.secondaryResetsAt : null,
            scope: /^[a-f0-9]{32}$/.test(s.scope || "") ? s.scope : undefined,
            ...(typeof s.continuousFromPrevious === "boolean" ? {continuousFromPrevious: s.continuousFromPrevious} : {}),
          };
        }).sort((a,b) => a.at-b.at);
        this.buckets = buckets;
        this.seen = seen;
        this.quotaEvents = quotaEvents;
        this.quotaSamples = quotaSamples;
        this.updatedAt = Number.isFinite(data.updatedAt) ? data.updatedAt : null;
      } catch (e) {
        if (e.code !== "ENOENT") this.error = "历史文件不可读，当前仅显示本次采集记录";
      }
    }
    this.prune(true);
  }
  changed(at = this.now()) { this.dirty = true; this.cached = null; this.updatedAt = at; }
  prune(force = false) {
    const now = this.now();
    if (!force && now - this.lastPrune < HOUR) return;
    this.lastPrune = now;
    const cutoff = now - RETENTION;
    for (const [key,b] of this.buckets) if (b.start < cutoff || b.start > now + HOUR) { this.buckets.delete(key); this.changed(); }
    for (const [key,at] of this.seen) if (at < cutoff || at > now + HOUR) {
      this.seen.delete(key); this.quotaEvents.delete(key); this.quotaRanges.length = 0; this.changed();
    }
    if (this.seen.size < MAX_EVENTS && this.error === CAPACITY_ERROR) { this.error = null; this.cached = null; }
    if (this.pendingQuota && (this.pendingQuota.at < cutoff || this.pendingQuota.at > now)) this.pendingQuota = null;
    const samples = compactQuotaSamples(this.quotaSamples, now);
    if (this.pendingQuota && !samples.length) {
      appendQuota(samples, this.pendingQuota, false);
      this.pendingQuota = null;
    }
    if (samples.length !== this.quotaSamples.length || samples.some((s,i) => s !== this.quotaSamples[i])) {
      this.quotaSamples = samples;
      this.dirty = true;
      this.cached = null;
    }
  }
  rememberQuotaEvent(key, tokens, cost) {
    const old = this.quotaEvents.get(key);
    const price = validPrice(cost?.microUsd) ? cost.microUsd : null;
    if (old && (price === null || (!old[2] && old[1] !== null && cost.usedDefault))) return;
    if (old && old[0] === tokens && old[1] === price && old[2] === (cost?.usedDefault === true)) return;
    this.quotaEvents.set(key, [tokens, price, cost?.usedDefault === true]);
    const at = this.seen.get(key);
    if (this.quotaRanges.length) this.quotaRanges = this.quotaRanges.filter(r => at <= r.start || at > r.end);
    this.dirty = true;
  }
  recordToken(event, identity, cost = null) {
    const now = this.now();
    this.prune();
    if (!Number.isFinite(event.timestamp) || event.timestamp < now - RETENTION || event.timestamp > now || !validCount(event.tokens) || !event.tokens) return false;
    const key = createHash("sha256").update(identity).digest("hex").slice(0,32);
    if (this.seen.has(key)) {
      this.rememberQuotaEvent(key, event.tokens, cost);
      return false;
    }
    if (this.seen.size >= MAX_EVENTS) { this.error = CAPACITY_ERROR; this.cached = null; return false; }
    const date = new Date(event.timestamp); date.setMinutes(0,0,0);
    const start = date.getTime();
    const bucket = this.buckets.get(start) || { start, totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    if (!Number.isSafeInteger(bucket.totalTokens + event.tokens)) return false;
    bucket.totalTokens += event.tokens;
    for (const field of ["inputTokens", "cachedInputTokens", "outputTokens"]) {
      bucket[field] = validCount(bucket[field]) && validCount(event[field]) && Number.isSafeInteger(bucket[field] + event[field]) ? bucket[field] + event[field] : null;
    }
    this.buckets.set(start,bucket);
    this.seen.set(key,event.timestamp);
    this.rememberQuotaEvent(key, event.tokens, cost);
    this.changed(now);
    return true;
  }
  recordQuota(view) {
    const at = view?.quotaObservedAt;
    const now = this.now();
    if (!Number.isFinite(at) || at > now || at < now-RETENTION) return;
    this.prune();
    const lastKept = this.quotaSamples.at(-1);
    const previous = this.pendingQuota ?? lastKept;
    if (previous && at <= previous.at) return;
    const windows = Array.isArray(view.windows) ? view.windows : [];
    const main = windows.filter(w => !w.limitId || w.limitId === "codex");
    const primary = main.find(w => quotaWindowId(w.windowDurationMins) === "primaryRemaining");
    const secondary = main.find(w => quotaWindowId(w.windowDurationMins) === "secondaryRemaining");
    const sample = stabilizeResets({ at,
      scope: quotaScope(view) ?? undefined,
      primaryRemaining: view.planType === "pro" ? null : percent(primary?.remainingPercent),
      secondaryRemaining: percent(secondary?.remainingPercent),
      primaryResetsAt: Number.isFinite(primary?.resetsAt) ? primary.resetsAt : null,
      secondaryResetsAt: Number.isFinite(secondary?.resetsAt) ? secondary.resetsAt : null,
    }, previous);
    if (sample.primaryRemaining === null && sample.secondaryRemaining === null) return;
    // Upgrade only the uninterrupted tail attributable to the currently verified login.
    // Older login generations cannot be identified from their timestamps or quota values.
    if (view.quotaAccountKey && previous?.scope && previous.scope !== sample.scope
        && previous.scope === quotaScope(view, view.resumeAccountKey ?? null)
        && Number.isFinite(view.resumeAccountSince) && previous.at >= view.resumeAccountSince
        && sample.secondaryRemaining !== null && sameWeeklyReset(previous.secondaryResetsAt, sample.secondaryResetsAt)) {
      const oldScope = previous.scope;
      if (this.pendingQuota) this.pendingQuota.scope = sample.scope;
      for (let i = this.quotaSamples.length - 1; i >= 0; i--) {
        const old = this.quotaSamples[i];
        if (old.scope !== oldScope || old.at < view.resumeAccountSince
            || !sameWeeklyReset(old.secondaryResetsAt, sample.secondaryResetsAt)) break;
        old.scope = sample.scope;
        this.dirty = true;
      }
    }
    const continuous = previous && previous.scope === sample.scope && at - previous.at <= QUOTA_GAP;
    const stable = continuous && sameQuota(previous, sample);
    if (stable && at - lastKept.at < quotaInterval(at, now)) {
      // Keep the last real observation available as the near edge of a change or gap.
      this.pendingQuota = sample;
      return;
    }
    if (!stable && this.pendingQuota) {
      appendQuota(this.quotaSamples, this.pendingQuota, true);
    }
    this.pendingQuota = null;
    appendQuota(this.quotaSamples, sample, continuous);
    this.changed(at);
  }
  measuredUsage(start, end) {
    const cached = this.quotaRanges.find(r => r.start === start && r.end === end);
    if (cached) return cached;
    let tokens = 0, microUsd = 0, usedDefault = false, missingAt = null;
    for (const [key, at] of this.seen) {
      if (at <= start || at > end) continue;
      const entry = this.quotaEvents.get(key);
      if (!entry) { missingAt = Math.max(missingAt ?? 0, at); continue; }
      tokens += entry[0];
      if (entry[1] === null) microUsd = null;
      else if (microUsd !== null) microUsd += entry[1];
      usedDefault ||= entry[2];
    }
    const range = { start, end, tokens, microUsd, usedDefault, missingAt };
    this.quotaRanges.unshift(range);
    this.quotaRanges.length = Math.min(this.quotaRanges.length, 2);
    return range;
  }
  estimateQuota(view) {
    // Legacy consumers expect a single tagged estimate for the last recorded
    // observation. The monitor reads estimateQuotaCycles directly.
    const { current, previous } = this.estimateQuotaCycles(view);
    if (current || !previous) return current;
    const latest = this.pendingQuota ?? this.quotaSamples.at(-1);
    return latest?.at === view.quotaObservedAt ? previous : null;
  }
  estimateQuotaCycles(view) {
    const empty = { current: null, previous: null };
    const scope = quotaScope(view);
    const week = view?.windows?.find(w => (!w.limitId || w.limitId === "codex") && quotaWindowId(w.windowDurationMins) === "secondaryRemaining");
    const now = this.now(), reset = week?.resetsAt, weekMs = week?.windowDurationMins * 60000;
    if (!scope || !Number.isSafeInteger(reset) || now >= reset * 1000 || now < (reset - resetToleranceSec) * 1000 - weekMs
        || percent(week.remainingPercent) === null || this.error === CAPACITY_ERROR) return empty;
    let segment = [], previous = [];
    for (const sample of this.quotaSamples) {
      const legacy = !view.quotaAccountKey && !sample.scope && sameWeeklyReset(sample.secondaryResetsAt, reset) && Number.isFinite(view.resumeAccountSince)
        && sample.at >= view.resumeAccountSince;
      if (sample.scope !== scope && !legacy) { segment = []; previous = []; continue; }
      const end = sample.secondaryResetsAt;
      if (!Number.isFinite(end) || end > reset + resetToleranceSec || end * 1000 < now - weekMs || sample.secondaryRemaining === null
          || sample.at < (end - resetToleranceSec) * 1000 - weekMs || sample.at >= end * 1000 || sample.at > now) continue;
      const last = segment.at(-1);
      if (last && (!sameWeeklyReset(end, segment[0].secondaryResetsAt) || sample.secondaryRemaining > last.secondaryRemaining)) {
        // A top-up can keep its old deadline. A full, sliding window can also
        // change deadline on every poll before any use. Neither is usage.
        if (segment[0].secondaryRemaining - last.secondaryRemaining >= 1) previous = segment;
        segment = [];
      }
      segment.push(sample);
    }
    // The live view may have rolled over before its first sample is persisted.
    const tail = segment.at(-1);
    if (tail && (!sameWeeklyReset(tail.secondaryResetsAt, reset) || week.remainingPercent > tail.secondaryRemaining)) {
      if (segment[0].secondaryRemaining - tail.secondaryRemaining >= 1) previous = segment;
      segment = [];
    }
    return {
      current: this.estimateSegment(segment, false),
      previous: previous.every(s => s.scope === scope) ? this.estimateSegment(previous, true) : null,
    };
  }
  estimateSegment(observations, previousWeek) {
    if (observations.length < 2) return null;
    const last = observations.at(-1);
    // Use the first observation of the latest drop, never any later plateau.
    const end = observations.find(s => s.secondaryRemaining === last.secondaryRemaining);
    let first = observations[0];
    if (first.secondaryRemaining - end.secondaryRemaining < 1) return null;
    let usage = this.measuredUsage(first.at, end.at);
    if (usage.missingAt !== null) {
      first = observations.find(s => s.at >= usage.missingAt && s.at < end.at);
      if (!first) return null;
      usage = this.measuredUsage(first.at, end.at);
    }
    const drop = first.secondaryRemaining - end.secondaryRemaining;
    if (drop < 1 || !validCount(usage.tokens) || !usage.tokens || usage.missingAt !== null) return null;
    const fullWeek = usage.tokens * 100 / drop;
    const weeklyTokens = Math.round(fullWeek), monthlyTokens = Math.round(fullWeek * 30 / 7);
    if (!Number.isSafeInteger(monthlyTokens)) return null;
    const weeklyUsd = usage.microUsd === null ? null : usage.microUsd / 1e6 * 100 / drop;
    const hasPrice = validPrice(weeklyUsd) && Number.isFinite(weeklyUsd * 30 / 7);
    return { weeklyTokens, monthlyTokens, weeklyUsd: hasPrice ? weeklyUsd : null, monthlyUsd: hasPrice ? weeklyUsd * 30 / 7 : null,
      drop, usedDefault: usage.usedDefault, previousWeek };
  }
  snapshot() {
    this.prune();
    return this.cached ||= { schemaVersion: 1, updatedAt: this.updatedAt, tokenScope: "local",
      tokenBuckets: [...this.buckets.values()].sort((a,b) => a.start-b.start).map(b => ({...b})),
      quotaSamples: this.quotaSamples.map(({scope, ...sample}) => sample), error: this.error };
  }
  flush(force = false) {
    const now = this.now();
    if (force && this.pendingQuota) {
      const tail = this.pendingQuota;
      this.pendingQuota = null;
      if (tail.at >= now - RETENTION && tail.at <= now) {
        appendQuota(this.quotaSamples, tail, true);
        this.changed(Math.max(tail.at, this.updatedAt ?? tail.at));
      }
    }
    if (!this.filePath || !this.dirty || (!force && this.lastSaveAttempt !== null
      && now >= this.lastSaveAttempt && now - this.lastSaveAttempt < SAVE_INTERVAL)) return;
    // Failed writes need the same throttle as successful ones, especially when
    // a quota callback and a local scan both try to save the full event ledger.
    this.lastSaveAttempt = now;
    const temp = `${this.filePath}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(this.filePath),{recursive:true});
      const seen = [...this.seen];
      writeFileSync(temp,JSON.stringify({...this.snapshot(), quotaSamples: this.quotaSamples, seen,
        quotaEvents: seen.map(([key]) => this.quotaEvents.get(key) ?? null)}));
      renameSync(temp,this.filePath);
      this.dirty = false;
      if (this.error === SAVE_ERROR) { this.error = null; this.cached = null; }
    } catch { this.error = SAVE_ERROR; this.cached = null; }
    finally { try { unlinkSync(temp); } catch {} }
  }
}
