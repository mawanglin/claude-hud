import { sanitizeTranscriptModel } from './model-source.ts';
import type { AgentEntry, SessionTokenUsage, TodoItem, ToolEntry, TranscriptData } from './types.ts';
import { displayLabel, sanitizeDisplayText } from './utils/sanitize.ts';
import { truncateString } from './utils/truncate.ts';

const TOOLS_KEPT = 20;
const TOOLS_TRACKED = 256;
const AGENTS_KEPT = 10;
const SKILLS_MAX = 32;
const NAME_MAX_LEN = 64;
const MCP_ERRORS_MAX = 64;
const SKILL_MD_PATH = /(?:^|[/\\])([^/\\]+)[/\\]SKILL\.md$/i;
const CONVERSATION_ID_RE = /"conversationId"\s*:\s*"([0-9a-f-]{8,})"/i;
const SUBAGENT_SENDER_RE = /\bsender=([0-9a-f]{8}-[0-9a-f-]{8,})(?!\/task-)\b/gi;

const ZERO_USAGE: SessionTokenUsage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
const USAGE_FIELDS = Object.keys(ZERO_USAGE) as (keyof SessionTokenUsage)[];

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;

function addUsage(total: SessionTokenUsage, usage: SessionTokenUsage): void {
  for (const field of USAGE_FIELDS) total[field] += usage[field];
}

const cleanName = (value: unknown): string | undefined => displayLabel(unwrapAgyArg(value), NAME_MAX_LEN, '…') || undefined;
const cleanText = (value: unknown): string | undefined => {
  const unwrapped = unwrapAgyArg(value);
  return typeof unwrapped === 'string' ? sanitizeDisplayText(unwrapped) || undefined : undefined;
};

// AGY's compact transcript.jsonl JSON-encodes individual tool_call argument values as strings
// (e.g. Path: "\"/foo/bar\"" or steps: "[{\"title\":...}]"). Decode once when possible.
function unwrapAgyArg(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  const first = trimmed[0];
  if (first === '"' || first === '[' || first === '{') {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Truncated JSON string (e.g. "\"ls -la ..."): strip leading quote cleanly.
      if (first === '"') return trimmed.slice(1).replace(/"$/, '');
    }
  }
  return value;
}

function cap<K>(collection: Map<K, unknown> | Set<K>, max: number): void {
  for (const key of collection.keys()) {
    if (collection.size <= max) break;
    collection.delete(key);
  }
}

interface AgyToolCall {
  name?: unknown;
  args?: Record<string, unknown>;
}

interface AgyStepEntry {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  exit_code?: unknown;
  created_at?: unknown;
  content?: unknown;
  model?: unknown;
  input_tokens?: unknown;
  cache_read_tokens?: unknown;
  cache_creation_tokens?: unknown;
  output_tokens?: unknown;
  tool_calls?: AgyToolCall[];
}

function extractSkillFromPath(rawPath: string | undefined): string | undefined {
  if (!rawPath) return undefined;
  const match = SKILL_MD_PATH.exec(rawPath.trim());
  return match ? cleanName(match[1]) : undefined;
}

function agyToolTarget(toolName: string, args: Record<string, unknown> | undefined): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  switch (toolName) {
    case 'read_file':
    case 'write_file':
    case 'edit_file':
      return cleanText(args.Path ?? args.path ?? args.file_path);
    case 'run_command': {
      const summary = cleanText(args.toolSummary);
      if (summary) return summary.length > 30 ? `${truncateString(summary, 30, '').trimEnd()}...` : summary;
      const command = cleanText(args.CommandLine)?.replace(/\s+/g, ' ').trim();
      if (!command) return undefined;
      return command.length > 30 ? `${truncateString(command, 30, '').trimEnd()}...` : command;
    }
    case 'search_web':
      return cleanText(args.query);
    case 'call_mcp_tool': {
      const server = cleanName(args.ServerName);
      const tool = cleanName(args.ToolName);
      return server && tool ? `${server}/${tool}` : (tool ?? server);
    }
    default:
      return cleanText(args.Path ?? args.path ?? args.pattern ?? args.query);
  }
}

function mapStepStatus(status: unknown): TodoItem['status'] | null {
  switch (status) {
    case 'pending':
    case 'not_started':
      return 'pending';
    case 'in_progress':
    case 'running':
      return 'in_progress';
    case 'done':
    case 'completed':
    case 'complete':
    case 'skipped':
      return 'completed';
    default:
      return null;
  }
}

export interface AgyPendingStep {
  kind: 'tool' | 'subagent' | 'ignore';
  id?: string;
}

export interface AgySavedState {
  tools: Array<[string, ToolEntry]>;
  pendingSteps?: AgyPendingStep[];
  pendingToolIds?: string[];
  agents: Array<[string, AgentEntry]>;
  agentIdByConversation?: Array<[string, string]>;
  skills?: string[];
  mcpServers: string[];
  mcpErrors: string[];
  todos: TodoItem[];
  sessionTokens: SessionTokenUsage;
  lastTurnTokens: SessionTokenUsage;
  turnPending: boolean;
  seq: number;
  data: TranscriptData;
}

/**
 * Incremental parser for Antigravity CLI's transcript.jsonl files.
 * Round-trips through save()/load() so the shared byte-offset cursor works identically.
 */
export class AgyTranscriptParser {
  private tools = new Map<string, ToolEntry>();
  private pendingSteps: AgyPendingStep[] = [];
  private agents = new Map<string, AgentEntry>();
  private agentIdByConversation = new Map<string, string>();
  private skills = new Set<string>();
  private mcpServers = new Set<string>();
  private mcpErrors = new Set<string>();
  private todos: TodoItem[] = [];
  private sessionTokens: SessionTokenUsage = { ...ZERO_USAGE };
  private lastTurnTokens: SessionTokenUsage = { ...ZERO_USAGE };
  private turnPending = false;
  private seq = 0;
  private data: TranscriptData = {
    tools: [],
    skills: [],
    mcpServers: [],
    mcpErrors: [],
    agents: [],
    todos: [],
    compactionCount: 0,
  };

  private completeAgentByConversation(conversationId: string, at: Date): void {
    const key = this.agentIdByConversation.get(conversationId);
    const agent = key ? this.agents.get(key) : [...this.agents.values()].find((a) => a.agentId === conversationId);
    if (agent && agent.status === 'running') {
      agent.status = 'completed';
      agent.endTime = at;
    }
  }

  line(raw: string): void {
    let entry: AgyStepEntry | null = null;
    try {
      entry = raw.trim() ? JSON.parse(raw) as AgyStepEntry : null;
    } catch {
      return;
    }
    if (!entry || typeof entry !== 'object') return;

    const at = typeof entry.created_at === 'string' ? new Date(entry.created_at) : null;
    const validAt = at && !Number.isNaN(at.getTime()) ? at : null;
    if (validAt && !this.data.sessionStart) this.data.sessionStart = validAt;

    const type = typeof entry.type === 'string' ? entry.type : '';
    if (type === 'USER_INPUT') {
      this.turnPending = true;
      return;
    }

    if (type === 'CHECKPOINT' || type === 'COMPACTION') {
      this.data.compactionCount = (this.data.compactionCount ?? 0) + 1;
      return;
    }

    if (type === 'SYSTEM_MESSAGE') {
      if (typeof entry.content === 'string') {
        const completedAt = validAt ?? new Date();
        for (const match of entry.content.matchAll(SUBAGENT_SENDER_RE)) {
          this.completeAgentByConversation(match[1], completedAt);
        }
      }
      return;
    }

    if (type === 'PLANNER_RESPONSE') {
      this.onPlannerResponse(entry, validAt);
      return;
    }

    // Subsequent tool execution steps complete the pending tool/subagent calls in order.
    if (this.pendingSteps.length > 0) {
      const done = entry.status === 'DONE' || entry.status === 'ERROR' || entry.status === 'FAILED' || entry.status === 'CANCELLED';
      if (done) {
        const step = this.pendingSteps.shift()!;
        const failed = entry.status === 'ERROR' || entry.status === 'FAILED'
          || (typeof entry.exit_code === 'number' && entry.exit_code !== 0);
        const doneAt = validAt ?? new Date();

        if (step.kind === 'subagent' && step.id) {
          const agent = this.agents.get(step.id);
          if (agent) {
            if (typeof entry.content === 'string') {
              const convMatch = CONVERSATION_ID_RE.exec(entry.content);
              if (convMatch) {
                agent.agentId = convMatch[1];
                this.agentIdByConversation.set(convMatch[1], agent.id);
                cap(this.agentIdByConversation, AGENTS_KEPT * 2);
              }
            }
            if (failed) {
              agent.status = 'completed';
              agent.endTime = doneAt;
            }
          }
          return;
        }

        if (step.kind === 'tool' && step.id) {
          const tool = this.tools.get(step.id);
          if (tool) {
            tool.status = failed ? 'error' : 'completed';
            tool.endTime = doneAt;
            if (tool.name.startsWith('mcp:') && failed) {
              this.mcpErrors.add(tool.name.slice(4));
              cap(this.mcpErrors, MCP_ERRORS_MAX);
            } else if (tool.name.startsWith('mcp:') && !failed) {
              this.mcpErrors.delete(tool.name.slice(4));
            }
          }
        }
      }
    }
  }

  private onPlannerResponse(entry: AgyStepEntry, at: Date | null): void {
    if (at) this.data.lastAssistantResponseAt = at;
    const model = sanitizeTranscriptModel(entry.model);
    if (model) this.data.lastAssistantModel = model;

    const usage: SessionTokenUsage = {
      inputTokens: count(entry.input_tokens),
      outputTokens: count(entry.output_tokens),
      cacheCreationTokens: count(entry.cache_creation_tokens),
      cacheReadTokens: count(entry.cache_read_tokens),
    };
    if (usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheCreationTokens > 0) {
      if (this.turnPending) {
        this.turnPending = false;
        this.lastTurnTokens = { ...ZERO_USAGE };
      }
      addUsage(this.sessionTokens, usage);
      addUsage(this.lastTurnTokens, usage);
      const contextTokens = usage.inputTokens + usage.cacheCreationTokens + usage.cacheReadTokens;
      if (contextTokens > 0) this.data.contextTokens = contextTokens;
    }

    // Any previous pending synchronous tools from an earlier planner response have finished by now.
    const nowAt = at ?? new Date();
    for (const stale of this.pendingSteps) {
      if (stale.kind !== 'tool' || !stale.id) continue;
      const tool = this.tools.get(stale.id);
      if (tool && tool.status === 'running') {
        tool.status = 'completed';
        tool.endTime = nowAt;
      }
    }
    this.pendingSteps = [];

    if (!Array.isArray(entry.tool_calls)) return;
    for (const call of entry.tool_calls) {
      const toolName = cleanName(call?.name);
      if (!toolName) continue;
      const args = call?.args && typeof call.args === 'object' ? call.args : undefined;

      if (toolName === 'update_steps') {
        const rawSteps = unwrapAgyArg(args?.steps);
        if (Array.isArray(rawSteps)) {
          const nextTodos: TodoItem[] = [];
          for (const item of rawSteps as Array<{ title?: unknown; status?: unknown }>) {
            const content = cleanText(item?.title);
            const status = mapStepStatus(item?.status);
            if (content && status) nextTodos.push({ content, status });
          }
          this.todos = nextTodos;
        }
        this.pendingSteps.push({ kind: 'ignore' });
        continue;
      }

      if (toolName === 'invoke_subagent') {
        const id = `agy-agent-${++this.seq}`;
        this.agents.set(id, {
          id,
          type: cleanName(args?.Role ?? args?.TypeName) ?? 'subagent',
          model: sanitizeTranscriptModel(args?.Model),
          description: cleanText(args?.Prompt)?.slice(0, 80),
          status: 'running',
          startTime: nowAt,
          background: true,
        });
        cap(this.agents, AGENTS_KEPT);
        this.pendingSteps.push({ kind: 'subagent', id });
        continue;
      }

      if (toolName === 'manage_subagents') {
        const action = cleanName(args?.Action);
        if (action === 'kill_all') {
          for (const agent of this.agents.values()) {
            if (agent.status === 'running') {
              agent.status = 'completed';
              agent.endTime = nowAt;
            }
          }
        } else if (action === 'kill') {
          const ids = unwrapAgyArg(args?.ConversationIds);
          if (Array.isArray(ids)) {
            for (const cid of ids) {
              if (typeof cid === 'string' && cid.trim()) {
                this.completeAgentByConversation(cid.trim(), nowAt);
              }
            }
          }
        }
      }

      if (toolName === 'read_file') {
        const skill = extractSkillFromPath(cleanText(args?.Path ?? args?.path ?? args?.file_path));
        if (skill) {
          this.skills.add(skill);
          cap(this.skills, SKILLS_MAX);
        }
      }

      const id = `agy-tool-${++this.seq}`;
      let displayToolName = toolName;
      if (toolName === 'call_mcp_tool') {
        const server = cleanName(args?.ServerName);
        if (server) {
          this.mcpServers.add(server);
          displayToolName = `mcp:${server}`;
        }
      }
      this.tools.set(id, {
        id,
        name: displayToolName,
        target: agyToolTarget(toolName, args),
        status: 'running',
        startTime: nowAt,
      });
      this.pendingSteps.push({ kind: 'tool', id });
      cap(this.tools, TOOLS_TRACKED);
    }
  }

  save(): AgySavedState {
    return {
      tools: [...this.tools],
      pendingSteps: [...this.pendingSteps],
      agents: [...this.agents],
      agentIdByConversation: [...this.agentIdByConversation],
      skills: [...this.skills],
      mcpServers: [...this.mcpServers],
      mcpErrors: [...this.mcpErrors],
      todos: this.todos,
      sessionTokens: this.sessionTokens,
      lastTurnTokens: this.lastTurnTokens,
      turnPending: this.turnPending,
      seq: this.seq,
      data: this.data,
    };
  }

  static load(s: AgySavedState): AgyTranscriptParser {
    const parser = new AgyTranscriptParser();
    parser.tools = new Map(s.tools);
    parser.pendingSteps = Array.isArray(s.pendingSteps)
      ? [...s.pendingSteps]
      : (s.pendingToolIds ?? []).map((id) => ({ kind: 'tool' as const, id }));
    parser.agents = new Map(s.agents);
    parser.agentIdByConversation = new Map(s.agentIdByConversation ?? []);
    parser.skills = new Set(s.skills ?? []);
    parser.mcpServers = new Set(s.mcpServers);
    parser.mcpErrors = new Set(s.mcpErrors);
    parser.todos = s.todos;
    parser.sessionTokens = s.sessionTokens;
    parser.lastTurnTokens = s.lastTurnTokens;
    parser.turnPending = s.turnPending;
    parser.seq = s.seq;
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
    };
  }
}
