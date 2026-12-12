import { readFileSync } from "node:fs";

export function loadModelRates(file = new URL("../../config/model-rates.json", import.meta.url)) {
  const validRate = rate => ["input", "cachedInput", "output"].every(key =>
    Number.isFinite(rate?.[key]) && rate[key] >= 0);
  try {
    const table = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (!validRate(table.default) || !table.models || typeof table.models !== "object" || Array.isArray(table.models)) {
      throw new Error("Expected a default rate and a model table.");
    }
    const models = new Map();
    for (const [name, rate] of Object.entries(table.models)) {
      const id = name.trim().toLowerCase();
      if (!id || !validRate(rate) || models.has(id)) throw new Error("Invalid or duplicate model rate.");
      if (rate.fastMultiplier !== undefined && !(Number.isFinite(rate.fastMultiplier) && rate.fastMultiplier > 0)) {
        throw new Error("Invalid Fast multiplier.");
      }
      const long = rate.longContext;
      if (long !== undefined && (!validRate(long) || !Number.isSafeInteger(long.aboveInputTokens) || long.aboveInputTokens < 0)) {
        throw new Error("Invalid long-context rate.");
      }
      models.set(id, rate);
    }
    return { default: table.default, models };
  } catch {
    console.warn("[usage-monitor] Invalid or missing config/model-rates.json. Session cost is unavailable.");
    return null;
  }
}

export function estimateRequestCost(event, previous, rates) {
  if (!rates) return null;
  if (event.tokens === 0) return { microUsd: 0, usedDefault: false };

  // A cumulative snapshot can fill gaps only when its difference covers exactly this request.
  const baseline = previous?.totalTokens != null && event.totalTokens >= previous.totalTokens ? previous : null;
  const sameRequest = event.totalTokens != null && event.totalTokens - (baseline?.totalTokens ?? 0) === event.tokens;
  function count(last, cumulativeKey) {
    if (Number.isSafeInteger(last) && last >= 0) return last;
    const before = baseline ? baseline[cumulativeKey] : 0;
    if (!sameRequest || !Number.isSafeInteger(before) || !Number.isSafeInteger(event[cumulativeKey])) return null;
    const delta = event[cumulativeKey] - before;
    return delta >= 0 ? delta : null;
  }
  const input = count(event.inputTokens, "totalInputTokens");
  const cached = count(event.cachedInputTokens, "totalCachedInputTokens") ?? (input === 0 ? 0 : null);
  // Codex total_tokens includes input and output. Reasoning is already included in output.
  const output = count(event.outputTokens, "totalOutputTokens") ?? (input === null ? null : event.tokens - input);
  if (input === null || cached === null || output === null || output < 0 || cached > input) return null;

  const model = event.model || "";
  const rate = rates.models.get(model) ?? rates.models.get(model.replace(/-\d{4}-\d{2}-\d{2}$/, ""));
  const long = rate?.longContext;
  const band = long && input > long.aboveInputTokens ? long : rate ?? rates.default;
  const fast = event.serviceTier === "priority" || event.serviceTier === "fast";
  const multiplier = fast ? (rate?.fastMultiplier ?? 1) : 1;
  const microUsd = ((input - cached) * band.input + cached * band.cachedInput + output * band.output) * multiplier;
  return Number.isFinite(microUsd) ? { microUsd, usedDefault: !rate } : null;
}
