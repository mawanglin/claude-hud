import { sanitizeTranscriptModel } from './model-source.ts';
import type {
  AgentEntry,
  CodexTranscriptMeta,
  RateLimitWindow,
  SessionTokenUsage,
  TodoItem,
  ToolEntry,
  TranscriptData,
} from './types.ts';
import { displayLabel, sanitizeDisplayText } from './utils/sanitize.ts';
import { truncateString } from './utils/truncate.ts';

const TOOLS_KEPT = 20;
const TOOLS_TRACKED = 256;
const AGENTS_KEPT = 10;
const SKILLS_MAX = 32;
const NAME_MAX_LEN = 64;
const MCP_ERRORS_MAX = 64;
const MCP_TOOL = /^mcp__(.+?)__(.+)$/;
const SKILL_MD_RE = /(?:^|[\s"'`(/\\])(?:[^\s"'`]*[/\\])?([^/\\\s"'`]+)[/\\]SKILL\.md\b/gi;
const SUBAGENT_XML_NAME_RE = /<agent\b[^>]*\bname="([^"]+)"/gi;
const CODEX_AGENT_DONE_KINDS = new Set([
  'completed',
  'closed',
  'finished',
  'stopped',
  'exited',
  'failed',
  'errored',
  'cancelled',
  'terminated',
]);

const ZERO_USAGE: SessionTokenUsage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;

const cleanName = (value: unknown): string | undefined => displayLabel(value, NAME_MAX_LEN, '…') || undefined;
const cleanText = (value: unknown): string | undefined =>
  typeof value === 'string' ? sanitizeDisplayText(value) || undefined : undefined;

const mcpServer = (toolName: string): string | undefined => cleanName(MCP_TOOL.exec(toolName)?.[1]);

function cap<K>(collection: Map<K, unknown> | Set<K>, max: number): void {
  for (const key of collection.keys()) {
    if (collection.size <= max) break;
    collection.delete(key);
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function codexToolTarget(toolName: string, args: Record<string, unknown> | undefined, rawInput: unknown): string | undefined {
  if (args) {
    const cmd = cleanText(args.cmd ?? args.command)?.replace(/\s+/g, ' ').trim();
    if (cmd) return cmd.length > 30 ? `${truncateString(cmd, 30, '').trimEnd()}...` : cmd;
    const file = cleanText(args.path ?? args.file_path ?? args.file);
    if (file) return file;
    const query = cleanText(args.query ?? args.pattern);
    if (query) return query;
  }
  if (typeof rawInput === 'string') {
    if (toolName === 'apply_patch') {
      const fileMatch = /\*\*\* (?:Update|Add|Delete) File: ([^\r\n]+)/.exec(rawInput);
      if (fileMatch) return cleanText(fileMatch[1]);
    }
    const compact = cleanText(rawInput)?.replace(/\s+/g, ' ').trim();
    if (compact) return compact.length > 30 ? `${truncateString(compact, 30, '').trimEnd()}...` : compact;
  }
  return undefined;
}

function mapPlanStatus(status: unknown): TodoItem['status'] | null {
  switch (status) {
    case 'pending':
    case 'not_started':
      return 'pending';
    case 'in_progress':
    case 'running':
      return 'in_progress';
    case 'completed':
    case 'complete':
    case 'done':
      return 'completed';
    default:
      return null;
  }
}

interface RawCodexUsage {
  input_tokens?: unknown;
  cached_input_tokens?: unknown;
  cache_write_input_tokens?: unknown;
  output_tokens?: unknown;
}

function toSessionUsage(raw: RawCodexUsage | undefined): SessionTokenUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const totalInput = count(raw.input_tokens);
  const cached = count(raw.cached_input_tokens);
  const cacheCreate = count(raw.cache_write_input_tokens);
  // OpenAI/Codex input_tokens includes cached_input_tokens; separate them for non-double-counted totals.
  const uncachedInput = Math.max(0, totalInput - cached);
  return {
    inputTokens: uncachedInput,
    outputTokens: count(raw.output_tokens),
    cacheCreationTokens: cacheCreate,
    cacheReadTokens: cached,
  };
}

interface RawCodexLimitWindow {
  used_percent?: unknown;
  window_minutes?: unknown;
  resets_at?: unknown;
}

function parseLimitWindow(raw: RawCodexLimitWindow | undefined): { window: RateLimitWindow; minutes: number | null } | null {
  if (!raw || typeof raw !== 'object') return null;
  const used = typeof raw.used_percent === 'number' && Number.isFinite(raw.used_percent) ? raw.used_percent : null;
  const resetsAt = typeof raw.resets_at === 'number' && Number.isFinite(raw.resets_at) && raw.resets_at > 0 ? raw.resets_at : null;
  if (used === null && resetsAt === null) return null;
  const minutes = typeof raw.window_minutes === 'number' && Number.isFinite(raw.window_minutes) ? raw.window_minutes : null;
  return { window: { used_percentage: used, resets_at: resetsAt }, minutes };
}

function outputLooksErrored(output: unknown): boolean {
  if (typeof output !== 'string') return false;
  return /Process exited with code [1-9]\d*/.test(output) || /^\s*Error:/m.test(output);
}

interface CodexRolloutEntry {
  timestamp?: unknown;
  type?: unknown;
  payload?: Record<string, unknown>;
}

export interface CodexSavedState {
  tools: Array<[string, ToolEntry]>;
  agents?: Array<[string, AgentEntry]>;
  agentKeyByAlias?: Array<[string, string]>;
  agentPathByKey?: Array<[string, string]>;
  skills?: string[];
  mcpServers: string[];
  mcpErrors: string[];
  todos: TodoItem[];
  sessionTokens: SessionTokenUsage;
  lastTurnTokens: SessionTokenUsage;
  meta: CodexTranscriptMeta;
  data: TranscriptData;
}

function agentShortName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^\/+/, '');
  const parts = trimmed.split('/').filter(Boolean);
  return cleanName(parts.at(-1) ?? trimmed);
}

/**
 * Incremental parser for OpenAI Codex CLI rollout JSONL logs (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 * Extracts model, effort, context window usage, 5h/7d rate limits, tools, agents, skills, plans/todos, and token totals.
 */
export class CodexTranscriptParser {
  private tools = new Map<string, ToolEntry>();
  private agents = new Map<string, AgentEntry>();
  private agentKeyByAlias = new Map<string, string>();
  private agentPathByKey = new Map<string, string>();
  private skills = new Set<string>();
  private mcpServers = new Set<string>();
  private mcpErrors = new Set<string>();
  private todos: TodoItem[] = [];
  private sessionTokens: SessionTokenUsage = { ...ZERO_USAGE };
  private lastTurnTokens: SessionTokenUsage = { ...ZERO_USAGE };
  private meta: CodexTranscriptMeta = {};
  private data: TranscriptData = {
    tools: [],
    skills: [],
    mcpServers: [],
    mcpErrors: [],
    agents: [],
    todos: [],
    compactionCount: 0,
  };

  private registerAgentAliases(key: string, aliases: Array<string | undefined>): void {
    for (const alias of aliases) {
      if (!alias) continue;
      const cleaned = alias.trim();
      if (!cleaned) continue;
      this.agentKeyByAlias.set(cleaned, key);
      if (cleaned.startsWith('/')) {
        this.agentPathByKey.set(key, cleaned);
        const short = agentShortName(cleaned);
        if (short) this.agentKeyByAlias.set(short, key);
      }
    }
    cap(this.agentKeyByAlias, AGENTS_KEPT * 4);
    cap(this.agentPathByKey, AGENTS_KEPT * 2);
  }

  private findAgentKey(aliases: Array<string | undefined>): string | undefined {
    for (const alias of aliases) {
      if (!alias) continue;
      const cleaned = alias.trim();
      if (!cleaned) continue;
      if (this.agents.has(cleaned)) return cleaned;
      const mapped = this.agentKeyByAlias.get(cleaned);
      if (mapped && this.agents.has(mapped)) return mapped;
      const short = agentShortName(cleaned);
      if (short) {
        const shortMapped = this.agentKeyByAlias.get(short);
        if (shortMapped && this.agents.has(shortMapped)) return shortMapped;
      }
    }
    return undefined;
  }

  private markAgentCompleted(aliases: Array<string | undefined>, at: Date): void {
    const key = this.findAgentKey(aliases);
    if (!key) return;
    const agent = this.agents.get(key);
    if (agent && agent.status === 'running') {
      agent.status = 'completed';
      agent.endTime = at;
    }
  }

  private recordSkillsFromText(raw: unknown): void {
    if (typeof raw !== 'string' || !raw.includes('SKILL.md')) return;
    for (const match of raw.matchAll(SKILL_MD_RE)) {
      const skill = cleanName(match[1]);
      if (skill) {
        this.skills.add(skill);
        cap(this.skills, SKILLS_MAX);
      }
    }
  }

  line(raw: string): void {
    let entry: CodexRolloutEntry | null = null;
    try {
      entry = raw.trim() ? JSON.parse(raw) as CodexRolloutEntry : null;
    } catch {
      return;
    }
    if (!entry || typeof entry !== 'object') return;

    const at = typeof entry.timestamp === 'string' ? new Date(entry.timestamp) : null;
    const validAt = at && !Number.isNaN(at.getTime()) ? at : null;
    if (validAt && !this.data.sessionStart) this.data.sessionStart = validAt;

    const payload = entry.payload;
    if (!payload || typeof payload !== 'object') return;

    switch (entry.type) {
      case 'session_meta':
        this.onSessionMeta(payload);
        break;
      case 'turn_context':
        this.onTurnContext(payload);
        break;
      case 'token_usage_record':
        this.onTokenUsageRecord(payload, validAt);
        break;
      case 'event_msg':
        this.onEventMsg(payload, validAt);
        break;
      case 'response_item':
        this.onResponseItem(payload, validAt);
        break;
      case 'world_state':
        this.onWorldState(payload, validAt);
        break;
    }
  }

  private onWorldState(payload: Record<string, unknown>, at: Date | null): void {
    const state = payload.state as { environments?: { subagents?: unknown } } | undefined;
    const subagentsXml = state?.environments?.subagents;
    if (typeof subagentsXml !== 'string') return;
    const active = new Set<string>();
    for (const match of subagentsXml.matchAll(SUBAGENT_XML_NAME_RE)) {
      active.add(match[1]);
    }
    const doneAt = at ?? new Date();
    for (const [key, agentPath] of this.agentPathByKey.entries()) {
      if (!active.has(agentPath)) {
        const agent = this.agents.get(key);
        if (agent && agent.status === 'running') {
          agent.status = 'completed';
          agent.endTime = doneAt;
        }
      }
    }
  }

  private onSessionMeta(payload: Record<string, unknown>): void {
    const id = cleanText(payload.session_id ?? payload.id);
    if (id) this.meta.sessionId = id;
    const cwd = cleanText(payload.cwd);
    if (cwd) this.meta.cwd = cwd;
    const version = cleanText(payload.cli_version);
    if (version) this.meta.cliVersion = version;
    const windowSize = count(payload.context_window);
    if (windowSize > 0) this.meta.contextWindowSize = windowSize;
    if (typeof payload.timestamp === 'string') {
      const parsed = new Date(payload.timestamp);
      if (!Number.isNaN(parsed.getTime()) && !this.data.sessionStart) {
        this.data.sessionStart = parsed;
      }
    }
  }

  private onTurnContext(payload: Record<string, unknown>): void {
    const model = sanitizeTranscriptModel(payload.model);
    if (model) {
      this.meta.model = model;
      this.data.lastAssistantModel = model;
    }
    const effort = cleanName(payload.effort);
    if (effort) this.meta.effort = effort;
    const cwd = cleanText(payload.cwd);
    if (cwd) this.meta.cwd = cwd;
    const approval = cleanName(payload.approval_policy);
    if (approval) this.meta.approvalPolicy = approval;
    const sandbox = payload.sandbox_policy as { type?: unknown } | undefined;
    const sandboxType = cleanName(sandbox?.type);
    if (sandboxType) this.meta.sandboxType = sandboxType;
  }

  private onTokenUsageRecord(payload: Record<string, unknown>, at: Date | null): void {
    if (at) this.data.lastAssistantResponseAt = at;
    const model = sanitizeTranscriptModel(payload.model);
    if (model) {
      this.meta.model = model;
      this.data.lastAssistantModel = model;
    }
    const rawUsage = payload.usage as RawCodexUsage | undefined;
    const rawTurn = payload.turn_token_usage as RawCodexUsage | undefined;
    const rawThread = payload.thread_token_usage as RawCodexUsage | undefined;

    if (rawUsage) {
      const ctx = count(rawUsage.input_tokens);
      const split = toSessionUsage(rawUsage);
      if (ctx > 0) {
        this.meta.contextTokens = ctx;
        this.data.contextTokens = ctx;
        if (split) {
          this.meta.lastUncachedInputTokens = split.inputTokens;
          this.meta.lastCachedInputTokens = split.cacheReadTokens;
          this.meta.lastCacheWriteTokens = split.cacheCreationTokens;
        }
      }
      this.meta.lastOutputTokens = count(rawUsage.output_tokens);
    }
    const turn = toSessionUsage(rawTurn ?? rawUsage);
    if (turn) this.lastTurnTokens = turn;
    const thread = toSessionUsage(rawThread);
    if (thread) {
      this.sessionTokens = thread;
      this.meta.totalInputTokens = count(rawThread?.input_tokens);
      this.meta.totalOutputTokens = count(rawThread?.output_tokens);
    }
  }

  private onEventMsg(payload: Record<string, unknown>, at: Date | null): void {
    const eventType = typeof payload.type === 'string' ? payload.type : '';
    if (eventType === 'task_started') {
      const win = count(payload.model_context_window);
      if (win > 0) this.meta.contextWindowSize = win;
      return;
    }
    if (eventType === 'context_compacted' || eventType === 'compacted') {
      this.data.compactionCount = (this.data.compactionCount ?? 0) + 1;
      return;
    }
    if (eventType === 'task_complete' || eventType === 'turn_aborted') {
      if (at) this.data.lastAssistantResponseAt = at;
      for (const tool of this.tools.values()) {
        if (tool.status === 'running') {
          tool.status = eventType === 'turn_aborted' ? 'error' : 'completed';
          tool.endTime = at ?? new Date();
        }
      }
      return;
    }
    if (eventType === 'item_completed') {
      const item = payload.item as Record<string, unknown> | undefined;
      if (item && item.type === 'SubAgentActivity') {
        this.onSubAgentActivity(item, at);
      }
      return;
    }
    if (eventType !== 'token_count') return;

    if (at) this.data.lastAssistantResponseAt = at;
    const info = payload.info as {
      total_token_usage?: RawCodexUsage;
      last_token_usage?: RawCodexUsage;
      model_context_window?: unknown;
    } | undefined;
    if (info && typeof info === 'object') {
      const win = count(info.model_context_window);
      if (win > 0) this.meta.contextWindowSize = win;
      const total = toSessionUsage(info.total_token_usage);
      if (total) {
        this.sessionTokens = total;
        this.meta.totalInputTokens = count(info.total_token_usage?.input_tokens);
        this.meta.totalOutputTokens = count(info.total_token_usage?.output_tokens);
      }
      const last = toSessionUsage(info.last_token_usage);
      if (last) {
        this.lastTurnTokens = last;
        const ctx = count(info.last_token_usage?.input_tokens);
        if (ctx > 0) {
          this.meta.contextTokens = ctx;
          this.data.contextTokens = ctx;
          this.meta.lastUncachedInputTokens = last.inputTokens;
          this.meta.lastCachedInputTokens = last.cacheReadTokens;
          this.meta.lastCacheWriteTokens = last.cacheCreationTokens;
        }
        this.meta.lastOutputTokens = count(info.last_token_usage?.output_tokens);
      }
    }

    const limits = payload.rate_limits as {
      primary?: RawCodexLimitWindow;
      secondary?: RawCodexLimitWindow;
      plan_type?: unknown;
    } | undefined;
    if (limits && typeof limits === 'object') {
      const planType = cleanName(limits.plan_type);
      if (planType) this.meta.planType = planType;
      const primary = parseLimitWindow(limits.primary);
      const secondary = parseLimitWindow(limits.secondary);
      const next: { five_hour?: RateLimitWindow | null; seven_day?: RateLimitWindow | null } = {};
      for (const parsed of [primary, secondary]) {
        if (!parsed) continue;
        if (parsed.minutes !== null && parsed.minutes <= 600 && !next.five_hour) {
          next.five_hour = parsed.window;
        } else if (!next.seven_day) {
          next.seven_day = parsed.window;
        } else if (!next.five_hour) {
          next.five_hour = parsed.window;
        }
      }
      if (next.five_hour || next.seven_day) {
        this.meta.rateLimits = next;
      }
    }
  }

  private onSubAgentActivity(item: Record<string, unknown>, at: Date | null): void {
    const nowAt = at ?? new Date();
    const callId = cleanText(item.id);
    const agentPath = cleanText(item.agent_path);
    const threadId = cleanText(item.agent_thread_id);
    const kind = typeof item.kind === 'string' ? item.kind.toLowerCase() : '';
    const model = sanitizeTranscriptModel(item.model);
    const effort = cleanName(item.reasoning_effort);

    let key = this.findAgentKey([callId, agentPath, threadId]);
    if (!key) {
      key = callId ?? agentPath ?? threadId;
      if (!key) return;
      this.agents.set(key, {
        id: key,
        type: agentShortName(agentPath) ?? 'subagent',
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(threadId ? { agentId: threadId } : {}),
        status: 'running',
        startTime: nowAt,
        background: true,
      });
      cap(this.agents, AGENTS_KEPT);
    }

    const agent = this.agents.get(key);
    if (!agent) return;
    if (model && !agent.model) agent.model = model;
    if (effort && !agent.effort) agent.effort = effort;
    if (threadId && !agent.agentId) agent.agentId = threadId;
    this.registerAgentAliases(key, [callId, agentPath, threadId]);

    if (CODEX_AGENT_DONE_KINDS.has(kind)) {
      agent.status = 'completed';
      agent.endTime = nowAt;
    }
  }

  private onResponseItem(payload: Record<string, unknown>, at: Date | null): void {
    const itemType = typeof payload.type === 'string' ? payload.type : '';
    const nowAt = at ?? new Date();

    if (itemType === 'agent_message') {
      const author = cleanText(payload.author);
      const parts = Array.isArray(payload.content) ? payload.content as Array<{ text?: unknown }> : [];
      const text = parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n');
      if (author && /Message Type:\s*(?:FINAL|COMPLETED)\b/i.test(text)) {
        this.markAgentCompleted([author], nowAt);
      }
      return;
    }

    if (itemType === 'function_call' || itemType === 'custom_tool_call') {
      const callId = cleanText(payload.call_id ?? payload.id);
      const toolName = cleanName(payload.name);
      if (!callId || !toolName) return;

      const rawArg = payload.arguments ?? payload.input;
      this.recordSkillsFromText(rawArg);
      const args = parseJsonObject(rawArg);

      if (toolName === 'update_plan' && Array.isArray(args?.plan)) {
        const nextTodos: TodoItem[] = [];
        for (const item of args.plan as Array<{ step?: unknown; status?: unknown }>) {
          const content = cleanText(item?.step);
          const status = mapPlanStatus(item?.status);
          if (content && status) nextTodos.push({ content, status });
        }
        this.todos = nextTodos;
        return;
      }

      if (toolName === 'spawn_agent') {
        const rawTask = cleanText(args?.task_name ?? args?.agent_type ?? args?.role ?? args?.nickname);
        const type = agentShortName(rawTask) ?? 'subagent';
        const description = cleanText(args?.description ?? args?.summary)?.slice(0, 80);
        const model = sanitizeTranscriptModel(args?.model);
        const effort = cleanName(args?.reasoning_effort ?? args?.effort);
        this.agents.set(callId, {
          id: callId,
          type,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(description ? { description } : {}),
          status: 'running',
          startTime: nowAt,
          background: true,
        });
        cap(this.agents, AGENTS_KEPT);
        this.registerAgentAliases(callId, [callId, rawTask, rawTask && !rawTask.startsWith('/') ? `/root/${rawTask}` : undefined]);
        return;
      }

      if (toolName === 'close_agent' || toolName === 'kill_agent' || toolName === 'terminate_agent') {
        this.markAgentCompleted([
          cleanText(args?.id),
          cleanText(args?.agent_id),
          cleanText(args?.target),
          cleanText(args?.task_name),
        ], nowAt);
        return;
      }

      const server = mcpServer(toolName);
      if (server) this.mcpServers.add(server);

      this.tools.set(callId, {
        id: callId,
        name: toolName,
        target: codexToolTarget(toolName, args, payload.input ?? payload.arguments),
        status: 'running',
        startTime: nowAt,
      });
      cap(this.tools, TOOLS_TRACKED);
      return;
    }

    if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
      const callId = cleanText(payload.call_id);
      if (!callId) return;

      const agent = this.agents.get(callId);
      if (agent) {
        const parsedOut = parseJsonObject(payload.output);
        const outPath = cleanText(parsedOut?.task_name ?? parsedOut?.agent_path);
        const outId = cleanText(parsedOut?.agent_id ?? parsedOut?.id);
        if (outId && !agent.agentId) agent.agentId = outId;
        this.registerAgentAliases(callId, [outPath, outId]);
        if (outputLooksErrored(payload.output)) {
          agent.status = 'completed';
          agent.endTime = nowAt;
        }
        return;
      }

      const tool = this.tools.get(callId);
      if (!tool) return;
      const failed = outputLooksErrored(payload.output);
      tool.status = failed ? 'error' : 'completed';
      tool.endTime = nowAt;
      const server = mcpServer(tool.name);
      if (server && failed) {
        this.mcpErrors.add(server);
        cap(this.mcpErrors, MCP_ERRORS_MAX);
      } else if (server && !failed) {
        this.mcpErrors.delete(server);
      }
    }
  }

  save(): CodexSavedState {
    return {
      tools: [...this.tools],
      agents: [...this.agents],
      agentKeyByAlias: [...this.agentKeyByAlias],
      agentPathByKey: [...this.agentPathByKey],
      skills: [...this.skills],
      mcpServers: [...this.mcpServers],
      mcpErrors: [...this.mcpErrors],
      todos: this.todos,
      sessionTokens: this.sessionTokens,
      lastTurnTokens: this.lastTurnTokens,
      meta: this.meta,
      data: this.data,
    };
  }

  static load(s: CodexSavedState): CodexTranscriptParser {
    const parser = new CodexTranscriptParser();
    parser.tools = new Map(s.tools);
    parser.agents = new Map(s.agents ?? []);
    parser.agentKeyByAlias = new Map(s.agentKeyByAlias ?? []);
    parser.agentPathByKey = new Map(s.agentPathByKey ?? []);
    parser.skills = new Set(s.skills ?? []);
    parser.mcpServers = new Set(s.mcpServers);
    parser.mcpErrors = new Set(s.mcpErrors);
    parser.todos = s.todos;
    parser.sessionTokens = s.sessionTokens;
    parser.lastTurnTokens = s.lastTurnTokens;
    parser.meta = s.meta;
    parser.data = s.data;
    return parser;
  }

  finish(): TranscriptData {
    return {
      ...this.data,
      tools: [...this.tools.values()].slice(-TOOLS_KEPT),
      agents: [...this.agents.values()],
      skills: [...this.skills],
      mcpServers: [...this.mcpServers],
      mcpErrors: [...this.mcpErrors],
      todos: this.todos,
      sessionTokens: this.sessionTokens,
      lastTurnTokens: this.lastTurnTokens,
      codexMeta: this.meta,
    };
  }
}
