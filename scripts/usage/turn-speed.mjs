const toolItems = new Set(["CommandExecution", "McpToolCall", "DynamicToolCall", "CollabAgentToolCall", "WebSearch", "FileChange", "ImageView", "Extension"]);
const callTypes = new Set(["function_call", "custom_tool_call", "local_shell_call"]);
const resultTypes = new Set(["function_call_output", "custom_tool_call_output"]);
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const idOf = value => typeof value === "string" && value.length > 0 && value.length <= 256 ? value : null;

export function requestOutputTokens(event, previous) {
  if (count(event.outputTokens) !== null) return event.outputTokens;
  if (count(event.inputTokens) !== null && event.inputTokens <= event.tokens) return event.tokens - event.inputTokens;
  if (count(event.totalTokens) === null || count(event.totalOutputTokens) === null) return null;
  const old = previous?.totalTokens != null && previous.totalTokens <= event.totalTokens ? previous : null;
  const oldOutput = old ? count(old.totalOutputTokens) : 0;
  if (oldOutput === null || event.totalTokens - (old?.totalTokens ?? 0) !== event.tokens) return null;
  return count(event.totalOutputTokens - oldOutput);
}

// Retain only timing, token counts and correlation IDs from the local rollout.
export function turnSpeedSample(row) {
  const p = row?.payload;
  const at = Date.parse(row?.timestamp);
  if (!p || !Number.isFinite(at)) return null;
  const turnId = idOf(p.turn_id ?? p.turnId)?.toLowerCase();
  const threadId = idOf(p.thread_id ?? p.threadId)?.toLowerCase();
  if (row.type === "token_usage_record" && turnId) {
    const usage = p.usage;
    const cumulative = count(p.turn_token_usage?.output_tokens);
    const output = count(usage?.output_tokens);
    if (cumulative === null && output === null) return null;
    return { kind: "response", at, turnId, threadId, id: idOf(p.response_id), cumulative, output, reasoning: count(usage?.reasoning_output_tokens) };
  }
  if (row.type === "response_item" && idOf(p.call_id)) {
    if (callTypes.has(p.type)) return { kind: "call", at, id: p.call_id, turnId, threadId };
    if (resultTypes.has(p.type)) return { kind: "result", at, id: p.call_id, turnId, threadId };
  }
  if (row.type !== "event_msg" || p.type !== "item_completed" || !turnId) return null;
  const start = count(p.started_at_ms), end = count(p.completed_at_ms);
  if (start === null || end === null || start >= end) return null;
  const type = p.item?.type;
  const model = type === "Reasoning" || type === "AgentMessage";
  if (!model && !toolItems.has(type)) return null;
  return { kind: model ? "model" : "tool", at, turnId, threadId, start, end, type,
    final: type === "AgentMessage" && p.item.phase === "final_answer", id: idOf(p.item.id) };
}

export class TurnSpeedSamples {
  responses = new Map();
  spans = new Map();
  calls = new Map();

  add(sample) {
    if (sample.kind === "response") {
      const key = sample.id ?? `${sample.at}/${sample.cumulative}`;
      // A replayed response cannot move the generation endpoint later.
      if (!this.responses.has(key) || sample.at < this.responses.get(key).at) this.responses.set(key, sample);
    } else if (sample.kind === "call" || sample.kind === "result") {
      const pair = this.calls.get(sample.id) ?? {};
      pair[sample.kind] = Math.min(pair[sample.kind] ?? Infinity, sample.at);
      this.calls.set(sample.id, pair);
    } else {
      this.spans.set(`${sample.type}/${sample.id ?? sample.start}/${sample.end}`, sample);
    }
  }
}

function merge(ranges) {
  const merged = [];
  for (const [a, b] of ranges.filter(([a, b]) => a < b).sort((x, y) => x[0] - y[0])) {
    const last = merged.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

function intersect(left, right) {
  const common = [];
  for (let i = 0, j = 0; i < left.length && j < right.length;) {
    const a = Math.max(left[i][0], right[j][0]), b = Math.min(left[i][1], right[j][1]);
    if (a < b) common.push([a, b]);
    if (left[i][1] < right[j][1]) i++; else j++;
  }
  return common;
}
const lengthMs = ranges => ranges.reduce((total, [a, b]) => total + (b - a), 0);

export function completedTurnSpeed(execution, end, legacyOutput, samples) {
  const recordedStart = execution?.startAt ?? execution?.reportedStartAt ?? execution?.contextAt;
  const wallMs = execution?.durationMs ?? (recordedStart == null ? null : end - recordedStart);
  if (!Number.isSafeInteger(wallMs) || wallMs <= 0 || !Number.isSafeInteger(end)) return null;
  const start = end - wallMs;
  const responses = [...(samples?.responses.values() ?? [])].filter(r => start <= r.at && r.at <= end).sort((a, b) => a.at - b.at);
  const lastSnapshot = responses.findLastIndex(r => r.cumulative !== null);
  const completeCounts = responses.length > 0 && responses.every(r => r.id && r.output !== null);
  const responseOutput = completeCounts ? responses.reduce((sum, r) => sum + r.output, 0) : null;
  const tail = responses.slice(lastSnapshot + 1);
  const turnOutput = lastSnapshot >= 0 && tail.every(r => r.id && r.output !== null)
    ? responses[lastSnapshot].cumulative + tail.reduce((sum, r) => sum + r.output, 0) : null;
  // A mixed-version rollout may stop emitting response records partway through the turn.
  // Compare the independent totals without adding their mirrored events together.
  const outputTokens = Math.max(turnOutput ?? responseOutput ?? 0, legacyOutput ?? 0);
  if (!Number.isSafeInteger(outputTokens) || outputTokens <= 0) return null;
  const rate = (durationMs, basis) => ({ outputTokens, durationMs, basis, tps: outputTokens * 1000 / durationMs });
  const ttft = execution?.ttftMs;
  const first = Number.isSafeInteger(ttft) && ttft >= 0 && ttft < wallMs ? start + ttft : null;
  const items = [...(samples?.spans.values() ?? [])];
  const model = items.filter(i => i.kind === "model" && i.start >= start && i.end <= end).sort((a, b) => a.start - b.start);
  const beforeVisible = cutoff => model.filter(i => i.type === "Reasoning" && i.start < cutoff)
    .map(i => [i.start, Math.min(i.end, cutoff)]);
  const positive = responses.filter(r => r.output > 0);
  const matched = responseOutput === outputTokens;
  let basis = "requests", windows = [];
  if (matched) {
    let previousEnd = start, cursor = 0;
    for (const [index, response] of positive.entries()) {
      const fragments = [];
      while (cursor < model.length && model[cursor].end <= response.at) {
        const item = model[cursor++];
        if (item.start >= previousEnd) fragments.push(item);
      }
      const to = fragments.findLast(i => i.final)?.end ?? response.at;
      const from = index === 0 && first !== null && first < to ? first : fragments[0]?.start;
      if (from == null || from < previousEnd || from >= to) { windows = []; break; }
      // TTFT may mean first visible text. Billed output also includes earlier streamed reasoning.
      if (index === 0 && from === first && response.reasoning !== 0) windows.push(...beforeVisible(from));
      windows.push([from, to]);
      previousEnd = response.at;
    }
  }
  if (!windows.length && first !== null && !positive.some(r => r.at <= first)) {
    basis = "ttft";
    const finalItem = model.findLast(i => i.final);
    const lastResponse = positive.at(-1);
    const finalIsLast = finalItem && finalItem.start >= (positive.at(-2)?.at ?? start)
      && (turnOutput == null || turnOutput >= outputTokens || finalItem.end >= (lastResponse?.at ?? start));
    const modelEnd = finalIsLast ? finalItem.end : matched ? lastResponse.at : end;
    if (first < modelEnd) {
      const reasoning = positive[0]?.reasoning === 0 ? [] : beforeVisible(first);
      windows = [...reasoning, [first, modelEnd]];
    }
  }
  if (windows.length) {
    const generating = merge(windows);
    const waits = items.filter(i => i.kind === "tool").map(i => [i.start, i.end]);
    for (const { call, result } of samples?.calls.values() ?? []) {
      if (Number.isFinite(call) && result > call) waits.push([call, result]);
    }
    const waiting = intersect(generating, merge(waits));
    const alsoGenerating = intersect(waiting, merge(model.map(i => [i.start, i.end])));
    const ms = lengthMs(generating) - lengthMs(waiting) + lengthMs(alsoGenerating);
    if (Number.isSafeInteger(ms) && ms > 0 && ms <= wallMs) return rate(ms, basis);
  }
  return rate(wallMs, "turn");
}
