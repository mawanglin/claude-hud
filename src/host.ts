import type { AuthInfo } from './auth.ts';
import type {
  AgentEntry,
  AgyQuotaBucket,
  CodexTranscriptMeta,
  HostKind,
  ScopedUsageWindow,
  StdinData,
  TranscriptData,
  UsageData,
} from './types.ts';
import { displayLabel } from './utils/sanitize.ts';

const SIX_HOURS_SECONDS = 6 * 3600;

export function detectHost(stdin: StdinData | null | undefined, explicit?: HostKind): HostKind {
  if (explicit === 'claude' || explicit === 'agy' || explicit === 'codex') {
    return explicit;
  }
  const product = typeof stdin?.product === 'string' ? stdin.product.trim().toLowerCase() : '';
  if (product === 'antigravity' || product === 'agy') return 'agy';
  if (product === 'codex') return 'codex';
  if (typeof stdin?.conversation_id === 'string' && stdin.conversation_id.length > 0 && !stdin.rate_limits) {
    return 'agy';
  }
  return 'claude';
}

export function hostVersionPrefix(host: HostKind): string {
  if (host === 'agy') return 'AGY';
  if (host === 'codex') return 'Codex';
  return 'CC';
}

export function hostInstructionLabel(host: HostKind): string {
  if (host === 'agy') return 'GEMINI.md';
  if (host === 'codex') return 'AGENTS.md';
  return 'CLAUDE.md';
}

const clampPercent = (value: number): number => Math.min(100, Math.max(0, Math.round(value)));

function parseIsoOrSecondsReset(bucket: AgyQuotaBucket, now: number): Date | null {
  if (typeof bucket.reset_time === 'string' && bucket.reset_time.trim()) {
    const parsed = Date.parse(bucket.reset_time);
    if (Number.isFinite(parsed) && parsed > 0) return new Date(parsed);
  }
  if (typeof bucket.reset_in_seconds === 'number' && Number.isFinite(bucket.reset_in_seconds) && bucket.reset_in_seconds > 0) {
    return new Date(now + bucket.reset_in_seconds * 1000);
  }
  return null;
}

function formatBucketLabel(bucketId: string): string {
  const cleaned = bucketId
    .replace(/[-_](weekly|7d|5h|hourly|daily|quota|limit)$/i, '')
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
  return displayLabel(cleaned || bucketId, 32) || 'Quota';
}

/**
 * Converts Antigravity CLI's `quota` map into Claude HUD's unified UsageData.
 * Buckets with remaining_fraction map to usedPercent = (1 - remaining_fraction) * 100.
 */
export function getAgyUsageFromStdin(stdin: StdinData, now = Date.now()): UsageData | null {
  const quota = stdin.quota;
  if (!quota || typeof quota !== 'object') return null;

  let fiveHour: number | null = null;
  let fiveHourResetAt: Date | null = null;
  let sevenDay: number | null = null;
  let sevenDayResetAt: Date | null = null;
  const scopedWindows: ScopedUsageWindow[] = [];

  const entries = Object.entries(quota)
    .filter((entry): entry is [string, AgyQuotaBucket] => Boolean(entry[1] && typeof entry[1] === 'object' && entry[1].disabled !== true));

  for (const [id, bucket] of entries) {
    const frac = bucket.remaining_fraction;
    if (typeof frac !== 'number' || !Number.isFinite(frac)) continue;
    const used = clampPercent((1 - frac) * 100);
    const resetAt = parseIsoOrSecondsReset(bucket, now);
    const lower = id.toLowerCase();
    const resetInSec = typeof bucket.reset_in_seconds === 'number' && Number.isFinite(bucket.reset_in_seconds)
      ? bucket.reset_in_seconds
      : resetAt ? Math.max(0, Math.round((resetAt.getTime() - now) / 1000)) : null;

    const isShortWindow = /(?:^|[-_])(5h|hourly|short|primary)(?:$|[-_])/i.test(lower)
      || (resetInSec !== null && resetInSec > 0 && resetInSec <= SIX_HOURS_SECONDS && !/(weekly|7d|week)/i.test(lower));

    if (isShortWindow && fiveHour === null) {
      fiveHour = used;
      fiveHourResetAt = resetAt;
    } else if (!isShortWindow && sevenDay === null) {
      sevenDay = used;
      sevenDayResetAt = resetAt;
    } else {
      scopedWindows.push({
        label: formatBucketLabel(id),
        percent: used,
        resetAt,
      });
    }
  }

  if (fiveHour === null && sevenDay === null && scopedWindows.length === 0) {
    return null;
  }

  return {
    fiveHour,
    sevenDay,
    fiveHourResetAt,
    sevenDayResetAt,
    ...(scopedWindows.length > 0 ? { scopedWindows } : {}),
  };
}

/**
 * Normalizes an Antigravity CLI or Codex stdin payload into the canonical StdinData shape
 * consumed by the rendering pipeline. Claude Code payloads pass through untouched.
 */
export function normalizeStdin(raw: StdinData, explicitHost?: HostKind): StdinData {
  const host = detectHost(raw, explicitHost);
  if (host === 'claude') return raw;

  const cwd = raw.cwd ?? raw.workspace?.current_dir ?? raw.workspace?.project_dir;
  const sessionId = raw.session_id || raw.conversation_id || undefined;
  const sessionName = raw.session_name || raw.conversation_title || undefined;

  let cost = raw.cost;
  if (cost && typeof cost.total_cost_usd !== 'number' && typeof cost.total_usd === 'number') {
    cost = { ...cost, total_cost_usd: cost.total_usd };
  }

  const effort = raw.effort ?? (raw.model?.effort ? { level: raw.model.effort } : undefined);
  const outputStyle = raw.output_style ?? (raw.cycle_mode ? { name: raw.cycle_mode } : undefined);

  return {
    ...raw,
    product: host === 'agy' ? 'antigravity' : 'codex',
    ...(cwd ? { cwd } : {}),
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(sessionName ? { session_name: sessionName } : {}),
    ...(cost !== undefined ? { cost } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(outputStyle !== undefined ? { output_style: outputStyle } : {}),
  };
}

/**
 * Merges live metadata parsed from a Codex rollout JSONL into the canonical StdinData.
 */
export function mergeCodexMeta(stdin: StdinData, meta: CodexTranscriptMeta | undefined): StdinData {
  if (!meta) return stdin;

  const cwd = stdin.cwd || meta.cwd;
  const modelName = meta.model || stdin.model?.display_name || stdin.model?.id;
  const size = meta.contextWindowSize ?? stdin.context_window?.context_window_size ?? 0;
  const contextTokens = meta.contextTokens ?? 0;
  const usedPercent = size > 0 && contextTokens > 0 ? clampPercent((contextTokens / size) * 100) : null;

  const cachedInput = meta.lastCachedInputTokens ?? 0;
  const cacheWrite = meta.lastCacheWriteTokens ?? 0;
  const uncachedInput = meta.lastUncachedInputTokens !== undefined
    ? meta.lastUncachedInputTokens
    : Math.max(0, contextTokens - cachedInput - cacheWrite);

  return {
    ...stdin,
    product: 'codex',
    ...(cwd ? { cwd } : {}),
    ...(meta.sessionId && !stdin.session_id ? { session_id: meta.sessionId } : {}),
    ...(meta.cliVersion && !stdin.version ? { version: meta.cliVersion } : {}),
    ...(modelName ? { model: { id: modelName, display_name: modelName, ...(meta.effort ? { effort: meta.effort } : {}) } } : {}),
    ...(meta.effort ? { effort: { level: meta.effort } } : {}),
    ...(!stdin.output_style && meta.approvalPolicy ? { output_style: { name: meta.approvalPolicy } } : {}),
    context_window: {
      ...(stdin.context_window ?? {}),
      context_window_size: size,
      total_input_tokens: meta.totalInputTokens ?? stdin.context_window?.total_input_tokens ?? null,
      total_output_tokens: meta.totalOutputTokens ?? stdin.context_window?.total_output_tokens ?? null,
      used_percentage: usedPercent,
      remaining_percentage: usedPercent !== null ? Math.max(0, 100 - usedPercent) : null,
      current_usage: contextTokens > 0
        ? {
            input_tokens: uncachedInput,
            output_tokens: meta.lastOutputTokens ?? 0,
            cache_creation_input_tokens: cacheWrite,
            cache_read_input_tokens: cachedInput,
          }
        : (stdin.context_window?.current_usage ?? null),
    },
    ...(meta.rateLimits ? { rate_limits: { ...(stdin.rate_limits ?? {}), ...meta.rateLimits } } : {}),
  };
}

/**
 * Fills derived session duration and prompt-cache hit ratio for AGY / Codex hosts from transcript
 * telemetry when the host payload does not report them natively.
 */
export function enrichHostStdin(stdin: StdinData, transcript: TranscriptData, host: HostKind, now: number): StdinData {
  if (host === 'claude') return stdin;

  let next = stdin;

  if (typeof next.cost?.total_duration_ms !== 'number' && transcript.sessionStart) {
    const durationMs = Math.max(0, now - transcript.sessionStart.getTime());
    next = {
      ...next,
      cost: {
        ...(next.cost ?? {}),
        total_duration_ms: durationMs,
      },
    };
  }

  if (typeof next.prompt_cache?.hit_ratio !== 'number' && transcript.sessionTokens) {
    const { inputTokens, cacheCreationTokens, cacheReadTokens } = transcript.sessionTokens;
    const totalInput = inputTokens + cacheCreationTokens + cacheReadTokens;
    if (totalInput > 0 && cacheReadTokens > 0) {
      next = {
        ...next,
        prompt_cache: {
          ...(next.prompt_cache ?? {}),
          hit_ratio: Math.min(1, Math.max(0, cacheReadTokens / totalInput)),
        },
      };
    }
  }

  return next;
}

function formatPlanLabel(prefix: string, plan: string): string {
  const clean = displayLabel(plan, 48);
  if (!clean) return prefix;
  if (clean.toLowerCase().startsWith(prefix.toLowerCase())) return clean;
  const titled = clean
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
  return `${prefix} ${titled}`;
}

/**
 * Derives AuthInfo directly from AGY stdin fields or Codex transcript plan metadata.
 * Returns null for Claude Code so the standard ~/.claude.json path runs unchanged.
 */
export function deriveHostAuthInfo(stdin: StdinData, transcript: TranscriptData, host: HostKind): AuthInfo | null {
  if (host === 'agy') {
    const method = stdin.plan_tier ? formatPlanLabel('Antigravity', stdin.plan_tier) : null;
    const email = displayLabel(stdin.email, 128) || null;
    const user = email ? email.split('@')[0] || email : null;
    return method || user || email ? { method, user, email } : null;
  }
  if (host === 'codex') {
    const planType = transcript.codexMeta?.planType;
    const method = planType ? formatPlanLabel('Codex', planType) : null;
    return method ? { method, user: null, email: null } : null;
  }
  return null;
}

/**
 * Merges live AGY `stdin.subagents` entries into the transcript's agent list so active subagents
 * show up immediately even before transcript log flushing.
 */
export function mergeHostAgents(stdin: StdinData, transcript: TranscriptData, now: number): TranscriptData {
  if (!Array.isArray(stdin.subagents) || stdin.subagents.length === 0) {
    return transcript;
  }
  const existingKeys = new Set(transcript.agents.map((a) => `${a.type}:${a.description ?? ''}`));
  const merged: AgentEntry[] = [...transcript.agents];
  let idx = 0;
  for (const sub of stdin.subagents) {
    const role = displayLabel(sub?.role || sub?.name, 48);
    const name = displayLabel(sub?.name, 48);
    if (!role && !name) continue;
    const type = role || name;
    const description = name && role && name !== role ? name : undefined;
    const key = `${type}:${description ?? ''}`;
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    const completed = sub?.status === 'completed' || sub?.status === 'done';
    merged.push({
      id: `agy-subagent-${idx++}`,
      type,
      description,
      status: completed ? 'completed' : 'running',
      startTime: new Date(now),
      ...(completed ? { endTime: new Date(now) } : {}),
    });
  }
  return { ...transcript, agents: merged };
}
