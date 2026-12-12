import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectHost,
  deriveHostAuthInfo,
  enrichHostStdin,
  getAgyUsageFromStdin,
  mergeCodexMeta,
  mergeHostAgents,
  normalizeStdin,
} from '../src/host.ts';
import { parseTranscript } from '../src/transcript.ts';
import { countConfigs } from '../src/config-reader.ts';
import { stripAnsi } from '../src/render/ansi.ts';
import {
  buildCodexStdin,
  discoverCodexSession,
  hostPaths,
  logicPaths,
  readCodexDefaults,
  releaseCodexClaim,
  writeCodexClaim,
} from '../collector.mjs';
import { runCage } from '../hud.mjs';
import { install } from '../install.mjs';
import { parseWrapperArgs, resolveCodexBinary, shouldBypassHud } from '../scripts/codex-tmux.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('multi-host normalization and detection', () => {
  it('detects claude, agy, and codex hosts accurately', () => {
    assert.equal(detectHost({ model: { display_name: 'Opus' } }), 'claude');
    assert.equal(detectHost({ product: 'antigravity', cwd: '/tmp' }), 'agy');
    assert.equal(detectHost({ conversation_id: 'abc-123' }), 'agy');
    assert.equal(detectHost({ product: 'codex', cwd: '/tmp' }), 'codex');
    assert.equal(detectHost({ model: { display_name: 'Opus' } }, 'codex'), 'codex');
  });

  it('normalizes AGY stdin payload into canonical StdinData', () => {
    const raw = {
      product: 'antigravity',
      conversation_id: 'conv-1',
      conversation_title: 'Refactor HUD',
      workspace: { current_dir: '/repo/app', project_dir: '/repo' },
      model: { id: 'Gemini 4 Neon (High)', display_name: 'Gemini 4 Neon (High)', effort: 'high' },
      cycle_mode: 'plan',
      cost: { total_usd: 1.25, subagent_usd: 0.1, estimated: false },
      plan_tier: 'Pro',
      email: 'cob@example.com',
    };
    const normalized = normalizeStdin(raw);
    assert.equal(normalized.session_id, 'conv-1');
    assert.equal(normalized.session_name, 'Refactor HUD');
    assert.equal(normalized.cwd, '/repo/app');
    assert.equal(normalized.effort?.level, 'high');
    assert.equal(normalized.output_style?.name, 'plan');
    assert.equal(normalized.cost?.total_cost_usd, 1.25);

    const auth = deriveHostAuthInfo(normalized, { tools: [], skills: [], mcpServers: [], mcpErrors: [], agents: [], todos: [] }, 'agy');
    assert.deepEqual(auth, { method: 'Antigravity Pro', user: 'cob', email: 'cob@example.com' });
  });

  it('converts AGY quota buckets including short, weekly, scoped, and disabled entries', () => {
    const now = Date.parse('2026-12-13T00:00:00Z');
    const usage = getAgyUsageFromStdin({
      product: 'antigravity',
      quota: {
        'disabled-bucket': { remaining_fraction: 0.1, disabled: true },
        'burst-5h': { remaining_fraction: 0.75, reset_in_seconds: 3600 },
        'gemini-weekly': { remaining_fraction: 0.4, reset_time: '2026-12-20T00:00:00Z' },
        'claude-weekly': { remaining_fraction: 0.2, reset_in_seconds: 86400 * 3 },
      },
    }, now);
    assert.ok(usage);
    assert.equal(usage.fiveHour, 25);
    assert.equal(usage.sevenDay, 60);
    assert.equal(usage.fiveHourResetAt?.getTime(), now + 3600 * 1000);
    assert.equal(usage.sevenDayResetAt?.toISOString(), '2026-12-20T00:00:00.000Z');
    assert.equal(usage.scopedWindows?.length, 1);
    assert.equal(usage.scopedWindows?.[0].label, 'Claude');
    assert.equal(usage.scopedWindows?.[0].percent, 80);
  });

  it('merges live AGY subagents into transcript agents without duplicating', () => {
    const base = { tools: [], skills: [], mcpServers: [], mcpErrors: [], agents: [], todos: [] };
    const merged = mergeHostAgents({
      product: 'antigravity',
      subagents: [
        { name: 'research-1', role: 'Codebase Researcher', status: 'running' },
        { name: 'research-1', role: 'Codebase Researcher', status: 'running' },
        { name: 'verifier', role: 'Verifier', status: 'completed' },
      ],
    }, base, 1700000000000);
    assert.equal(merged.agents.length, 2);
    assert.equal(merged.agents[0].status, 'running');
    assert.equal(merged.agents[1].status, 'completed');
  });
});

describe('AGY and Codex incremental transcript parsers', () => {
  it('parses AGY transcript.jsonl with JSON-encoded tool args and incremental cursor resume', async () => {
    const dir = makeTmpDir('hud-agy-tr-');
    try {
      const file = path.join(dir, 'transcript.jsonl');
      const dataDir = path.join(dir, 'data');
      const part1 = [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-13T00:00:00Z', content: 'hi' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-13T00:00:02Z',
          model: 'gemini-4-neon-high',
          input_tokens: 10000,
          cache_read_tokens: 2000,
          output_tokens: 300,
          tool_calls: [
            { name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Step A', status: 'done' }, { title: 'Step B', status: 'in_progress' }]) } },
            { name: 'run_command', args: { toolSummary: '"Run tests"' } },
            { name: 'call_mcp_tool', args: { ServerName: '"claude-mem"', ToolName: '"search"' } },
          ],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'OK', created_at: '2026-12-13T00:00:04Z' }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', exit_code: 0, created_at: '2026-12-13T00:00:05Z' }),
      ].join('\n') + '\n';
      fs.writeFileSync(file, part1);

      const first = await parseTranscript(file, dataDir, 'agy');
      assert.equal(first.lastAssistantModel, 'gemini-4-neon-high');
      assert.equal(first.contextTokens, 12000);
      assert.equal(first.todos.length, 2);
      assert.equal(first.todos[0].status, 'completed');
      assert.equal(first.todos[1].content, 'Step B');
      assert.deepEqual(first.mcpServers, ['claude-mem']);
      assert.equal(first.tools[0].target, 'Run tests');
      assert.equal(first.tools[0].status, 'completed');
      assert.equal(first.tools[1].status, 'running');

      // Append tool error for the second call and verify incremental resume updates it.
      const part2 = JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', exit_code: 1, created_at: '2026-12-13T00:00:06Z' }) + '\n';
      fs.appendFileSync(file, part2);
      const second = await parseTranscript(file, dataDir, 'agy');
      assert.equal(second.tools[1].status, 'error');
      assert.deepEqual(second.mcpErrors, ['claude-mem']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Codex rollout JSONL accurately without double-counting cached input tokens', async () => {
    const dir = makeTmpDir('hud-codex-tr-');
    try {
      const file = path.join(dir, 'rollout-2026-12-13T00-00-00-11111111-2222-3333-4444-555555555555.jsonl');
      const dataDir = path.join(dir, 'data');
      const lines = [
        JSON.stringify({
          timestamp: '2026-12-13T00:00:00Z',
          type: 'session_meta',
          payload: { session_id: '11111111-2222-3333-4444-555555555555', cwd: '/repo', cli_version: '0.175.0', context_window: 258400 },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:01Z',
          type: 'turn_context',
          payload: { cwd: '/repo', model: 'gpt-6.2-sol', effort: 'high', approval_policy: 'never' },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:02Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'call_plan',
            name: 'update_plan',
            arguments: JSON.stringify({ plan: [{ step: 'Build adapter', status: 'completed' }, { step: 'Run tests', status: 'in_progress' }] }),
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:03Z',
          type: 'response_item',
          payload: { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test' }) },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:04Z',
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'call_1', output: 'Process exited with code 0' },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:05Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 50000, cached_input_tokens: 10000, cache_write_input_tokens: 0, output_tokens: 500, total_tokens: 50500 },
              last_token_usage: { input_tokens: 50000, cached_input_tokens: 10000, cache_write_input_tokens: 0, output_tokens: 500, total_tokens: 50500 },
              model_context_window: 258400,
            },
            rate_limits: {
              primary: { used_percent: 12, window_minutes: 300, resets_at: 1800000000 },
              secondary: { used_percent: 45, window_minutes: 10080, resets_at: 1800500000 },
              plan_type: 'plus',
            },
          },
        }),
      ];
      fs.writeFileSync(file, `${lines.join('\n')}\n`);

      const parsed = await parseTranscript(file, dataDir, 'codex');
      assert.equal(parsed.codexMeta?.model, 'gpt-6.2-sol');
      assert.equal(parsed.codexMeta?.effort, 'high');
      assert.equal(parsed.codexMeta?.contextTokens, 50000);
      assert.equal(parsed.codexMeta?.planType, 'plus');
      assert.equal(parsed.codexMeta?.rateLimits?.five_hour?.used_percentage, 12);
      assert.equal(parsed.codexMeta?.rateLimits?.seven_day?.used_percentage, 45);
      // Total tokens must equal 50500 (uncached 40000 + cached 10000 + output 500), never 60500.
      assert.equal(parsed.sessionTokens?.inputTokens, 40000);
      assert.equal(parsed.sessionTokens?.cacheReadTokens, 10000);
      assert.equal(parsed.sessionTokens?.outputTokens, 500);
      assert.equal(parsed.tools.length, 1);
      assert.equal(parsed.tools[0].status, 'completed');
      assert.equal(parsed.todos.length, 2);

      const merged = mergeCodexMeta({ product: 'codex', cwd: '/repo' }, parsed.codexMeta);
      assert.equal(merged.context_window?.used_percentage, 19);
      assert.equal(merged.version, '0.175.0');
      assert.equal(merged.rate_limits?.five_hour?.used_percentage, 12);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Codex session discovery, multi-window claims, and config counts', () => {
  it('extracts cwd from session_meta with huge base_instructions and isolates multi-window claims', () => {
    const dir = makeTmpDir('hud-codex-disc-');
    try {
      const codexDir = path.join(dir, '.codex');
      const dayDir = path.join(codexDir, 'sessions', '2026', '12', '13');
      const repoDir = path.join(dir, 'repo');
      const claimDir = path.join(dir, 'claims');
      fs.mkdirSync(dayDir, { recursive: true });
      fs.mkdirSync(repoDir, { recursive: true });

      const hugeInstructions = 'x'.repeat(80_000);
      const id1 = '11111111-1111-1111-1111-111111111111';
      const id2 = '22222222-2222-2222-2222-222222222222';
      const f1 = path.join(dayDir, `rollout-2026-12-13T00-01-00-${id1}.jsonl`);
      const f2 = path.join(dayDir, `rollout-2026-12-13T00-02-00-${id2}.jsonl`);
      fs.writeFileSync(f1, `${JSON.stringify({ type: 'session_meta', payload: { session_id: id1, cwd: repoDir, base_instructions: hugeInstructions } })}\n`);
      fs.writeFileSync(f2, `${JSON.stringify({ type: 'session_meta', payload: { session_id: id2, cwd: repoDir, base_instructions: hugeInstructions } })}\n`);
      const now = Date.now();
      fs.utimesSync(f1, (now - 1000) / 1000, (now - 1000) / 1000);
      fs.utimesSync(f2, now / 1000, now / 1000);

      // Pane A claims newest (id2); Pane B in same cwd gets the unclaimed id1.
      const sA = discoverCodexSession({ codexDir, cwd: repoDir, startedAtMs: now - 5000, claimDir, ownerId: 'pane-A' });
      assert.equal(sA.sessionId, id2);
      const sB = discoverCodexSession({ codexDir, cwd: repoDir, startedAtMs: now - 5000, claimDir, ownerId: 'pane-B' });
      assert.equal(sB.sessionId, id1);
      // Pane C started after both rollouts sees waiting=true instead of stealing Pane A/B's sessions.
      const sC = discoverCodexSession({ codexDir, cwd: repoDir, startedAtMs: now + 10_000, claimDir, ownerId: 'pane-C' });
      assert.equal(sC.waiting, true);
      assert.equal(sC.rolloutPath, null);

      writeCodexClaim(claimDir, { sessionId: id2, ownerId: 'pane-A' });
      releaseCodexClaim(claimDir, 'pane-A');
      releaseCodexClaim(claimDir, 'pane-B');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads Codex config.toml defaults and counts Codex/AGY configs', () => {
    const dir = makeTmpDir('hud-cfg-');
    try {
      const home = path.join(dir, 'home');
      const repo = path.join(dir, 'repo');
      const codexDir = path.join(home, '.codex');
      const agyDir = path.join(home, '.gemini', 'antigravity-cli');
      fs.mkdirSync(path.join(codexDir, 'rules'), { recursive: true });
      fs.mkdirSync(path.join(agyDir, 'mcp', 'claude-mem'), { recursive: true });
      fs.mkdirSync(path.join(repo, '.agents', 'rules'), { recursive: true });

      fs.writeFileSync(path.join(codexDir, 'config.toml'), [
        'model = "gpt-6.2-sol"',
        'model_reasoning_effort = "medium"',
        '',
        '[mcp_servers.alpha]',
        'command = "a"',
        '[mcp_servers.beta]',
        'command = "b"',
      ].join('\n'));
      fs.writeFileSync(path.join(codexDir, 'AGENTS.md'), '# global');
      fs.writeFileSync(path.join(codexDir, 'rules', 'r1.md'), '# rule');
      fs.writeFileSync(path.join(codexDir, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [], Stop: [] } }));
      fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# project');
      fs.writeFileSync(path.join(repo, 'GEMINI.md'), '# gemini');
      fs.writeFileSync(path.join(repo, '.agents', 'rules', 'style.md'), '# style');
      fs.writeFileSync(path.join(agyDir, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [] } }));

      assert.deepEqual(readCodexDefaults(path.join(codexDir, 'config.toml')), { model: 'gpt-6.2-sol', effort: 'medium' });

      const codexPathsObj = logicPaths(hostPaths('codex', { HOME: home }, home), { product: 'codex', cwd: repo });
      assert.deepEqual(countConfigs(codexPathsObj), { claudeMdCount: 2, rulesCount: 1, mcpCount: 2, hooksCount: 2 });

      const agyPathsObj = logicPaths(hostPaths('agy', { HOME: home }, home), { product: 'antigravity', cwd: repo });
      assert.deepEqual(countConfigs(agyPathsObj), { claudeMdCount: 2, rulesCount: 1, mcpCount: 1, hooksCount: 1 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sandboxed runCage audit for AGY and Codex + installer + codex-tmux', () => {
  it('renders AGY and Codex payloads inside the permission cage with zero out-of-grant accesses', async () => {
    const dir = makeTmpDir('hud-cage-multi-');
    try {
      const home = path.join(dir, 'home');
      const repo = path.join(dir, 'repo');
      const env = { HOME: home };
      fs.mkdirSync(repo, { recursive: true });

      // Enable optional elements via shared config to exercise config counts, version, tools, todos, auth.
      const claudeHudDir = path.join(home, '.claude', 'plugins', 'claude-hud');
      fs.mkdirSync(claudeHudDir, { recursive: true });
      fs.writeFileSync(path.join(claudeHudDir, 'config.json'), JSON.stringify({
        display: {
          showTools: true,
          showTodos: true,
          showAgents: true,
          showConfigCounts: true,
          showClaudeCodeVersion: true,
          showAuth: true,
          showAuthUser: true,
          showUsage: true,
          showCost: true,
        },
      }));

      // 1) AGY caged render with audit
      const agyTranscript = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'c1', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(agyTranscript), { recursive: true });
      fs.writeFileSync(agyTranscript, [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-13T00:00:00Z' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-13T00:00:01Z',
          model: 'gemini-4-neon-high',
          input_tokens: 40000,
          output_tokens: 500,
          tool_calls: [{ name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Ship AGY HUD', status: 'in_progress' }]) } }],
        }),
      ].join('\n') + '\n');
      fs.writeFileSync(path.join(repo, 'GEMINI.md'), '# gem');

      const agyOut = await runCage({
        host: 'agy',
        audit: true,
        env,
        now: Date.parse('2026-12-13T00:05:00Z'),
        stdin: {
          product: 'antigravity',
          cwd: repo,
          conversation_id: 'c1',
          transcript_path: agyTranscript,
          version: '1.5.30',
          model: { id: 'Gemini 4 Neon', display_name: 'Gemini 4 Neon', effort: 'high' },
          context_window: { context_window_size: 1000000, used_percentage: 12 },
          quota: { 'gemini-weekly': { remaining_fraction: 0.7, reset_in_seconds: 86400 } },
          plan_tier: 'Pro',
          email: 'cob@example.com',
          cost: { total_usd: 0.35 },
          terminal_width: 120,
        },
      });
      assert.deepEqual(agyOut.outside, []);
      const agyText = stripAnsi(agyOut.lines.join('\n'));
      assert.match(agyText, /Gemini 4 Neon/);
      assert.match(agyText, /AGY v1\.5\.30/);
      assert.match(agyText, /Antigravity Pro · cob/);
      assert.match(agyText, /1 GEMINI\.md/);
      assert.match(agyText, /Ship AGY HUD/);

      // 2) Codex caged render with audit
      const codexDir = path.join(home, '.codex');
      const dayDir = path.join(codexDir, 'sessions', '2026', '12', '13');
      fs.mkdirSync(dayDir, { recursive: true });
      const cid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const rollout = path.join(dayDir, `rollout-2026-12-13T00-00-00-${cid}.jsonl`);
      fs.writeFileSync(rollout, [
        JSON.stringify({ timestamp: '2026-12-13T00:00:00Z', type: 'session_meta', payload: { session_id: cid, cwd: repo, cli_version: '0.175.0', context_window: 200000 } }),
        JSON.stringify({ timestamp: '2026-12-13T00:00:01Z', type: 'turn_context', payload: { cwd: repo, model: 'gpt-6.2-sol', effort: 'medium' } }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:02Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { last_token_usage: { input_tokens: 50000, output_tokens: 200 }, model_context_window: 200000 },
            rate_limits: { primary: { used_percent: 15, window_minutes: 300, resets_at: 1800000000 }, plan_type: 'plus' },
          },
        }),
      ].join('\n') + '\n');
      fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# agents');

      const session = discoverCodexSession({ codexDir, cwd: repo });
      const codexStdin = buildCodexStdin({ codexDir, cwd: repo, session });
      const codexOut = await runCage({
        host: 'codex',
        audit: true,
        env,
        now: Date.parse('2026-12-13T00:05:00Z'),
        stdin: codexStdin,
      });
      assert.deepEqual(codexOut.outside, []);
      const codexText = stripAnsi(codexOut.lines.join('\n'));
      assert.match(codexText, /gpt-6\.2-sol/);
      assert.match(codexText, /Codex v0\.175\.0/);
      assert.match(codexText, /Codex Plus/);
      assert.match(codexText, /1 AGENTS\.md/);
      assert.match(codexText, /25%/);
      assert.match(codexText, /15%/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('installs AGY statusLine safely and installs codex-hud-mux wrapper without touching codex', () => {
    const dir = makeTmpDir('hud-inst-multi-');
    try {
      const agyConfigDir = path.join(dir, 'agy');
      fs.mkdirSync(agyConfigDir, { recursive: true });
      fs.writeFileSync(path.join(agyConfigDir, 'settings.json'), JSON.stringify({ model: 'Gemini 4 Neon' }));

      const agyReport = install({ configDir: agyConfigDir, host: 'agy', argv: ['--stack-with-default'], env: { HOME: dir } });
      assert.equal(agyReport.host, 'agy');
      assert.equal(agyReport.stackWithDefault, true);
      const saved = JSON.parse(fs.readFileSync(path.join(agyConfigDir, 'settings.json'), 'utf8'));
      assert.equal(saved.model, 'Gemini 4 Neon');
      assert.equal(saved.statusLine.type, 'command');
      assert.equal(saved.statusLine.stack_with_default, true);
      assert.ok(fs.existsSync(path.join(agyConfigDir, 'plugins', 'claude-hud', 'statusline-agy.mjs')));

      const binDir = path.join(dir, 'bin');
      const codexReport = install({ configDir: dir, host: 'codex', argv: ['--bin-dir', binDir], env: { HOME: dir } });
      assert.equal(codexReport.host, 'codex');
      assert.equal(path.basename(codexReport.binPath), 'codex-hud-mux');
      const wrapper = fs.readFileSync(codexReport.binPath, 'utf8');
      assert.match(wrapper, /Managed by claude-hud codex-tmux/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses codex-tmux wrapper args and skips HUD shims when resolving codex binary', () => {
    const { opts, codexArgs } = parseWrapperArgs([
      '--hud-height', '4',
      '-C', '/tmp/work',
      'resume', '11111111-2222-3333-4444-555555555555',
    ]);
    assert.equal(opts.height, 4);
    assert.equal(opts.cwd, path.resolve('/tmp/work'));
    assert.equal(opts.session, '11111111-2222-3333-4444-555555555555');
    assert.deepEqual(codexArgs, ['-C', '/tmp/work', 'resume', '11111111-2222-3333-4444-555555555555']);
    assert.equal(shouldBypassHud(['--version'], true, true), true);
    assert.equal(shouldBypassHud(['exec', 'hi'], true, true), true);
    assert.equal(shouldBypassHud(['resume', '11111111-2222-3333-4444-555555555555'], true, true), false);
    assert.equal(shouldBypassHud([], false, true), true);

    const dir = makeTmpDir('hud-bin-');
    try {
      const shimDir = path.join(dir, 'shim');
      const realDir = path.join(dir, 'real');
      fs.mkdirSync(shimDir);
      fs.mkdirSync(realDir);
      const shim = path.join(shimDir, 'codex');
      const real = path.join(realDir, 'codex');
      fs.writeFileSync(shim, '#!/bin/sh\n# Managed by Codex HUD\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(real, '#!/bin/sh\necho real\n', { mode: 0o755 });
      const resolved = resolveCodexBinary({ PATH: `${shimDir}${path.delimiter}${realDir}` });
      assert.equal(resolved, real);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('derives duration and cache hit ratio for AGY/Codex and preserves Codex cached token split', () => {
    const start = new Date('2026-12-13T00:00:00Z');
    const now = Date.parse('2026-12-13T00:15:00Z');
    const codexStdin = mergeCodexMeta(
      { product: 'codex', cwd: '/tmp/work' },
      {
        model: 'gpt-6.2-sol',
        contextWindowSize: 400_000,
        contextTokens: 100_000,
        lastUncachedInputTokens: 10_000,
        lastCachedInputTokens: 90_000,
        lastCacheWriteTokens: 0,
        lastOutputTokens: 1_200,
      },
    );
    assert.equal(codexStdin.context_window.current_usage.input_tokens, 10_000);
    assert.equal(codexStdin.context_window.current_usage.cache_read_input_tokens, 90_000);

    const enriched = enrichHostStdin(codexStdin, {
      tools: [],
      skills: [],
      mcpServers: [],
      mcpErrors: [],
      agents: [],
      todos: [],
      sessionStart: start,
      sessionTokens: { inputTokens: 100_000, outputTokens: 5_000, cacheCreationTokens: 0, cacheReadTokens: 900_000 },
    }, 'codex', now);
    assert.equal(enriched.cost.total_duration_ms, 15 * 60 * 1000);
    assert.equal(enriched.prompt_cache.hit_ratio, 0.9);
    assert.equal(enriched.prompt_cache.caching_observed, undefined);
  });

  it('tracks AGY subagent completion via sender conversationId, step alignment, and SKILL.md activation', async () => {
    const dir = makeTmpDir('hud-agy-subagent-');
    try {
      const log = path.join(dir, 'transcript.jsonl');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir);
      const lines = [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-13T00:00:00Z',
          model: 'gemini-4-neon-high',
          input_tokens: 1000,
          cache_read_tokens: 9000,
          output_tokens: 300,
          tool_calls: [
            { name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Step 1', status: 'in_progress' }]) } },
            { name: 'read_file', args: { Path: '"/config/.agents/skills/hyperframes/SKILL.md"' } },
            { name: 'invoke_subagent', args: { Role: '"Codebase Researcher"', TypeName: '"research"', Prompt: '"Inspect repo"' } },
            { name: 'invoke_subagent', args: { Role: '"Test Runner"', TypeName: '"self"', Prompt: '"Run tests"' } },
          ],
        }),
        JSON.stringify({ type: 'GENERIC', status: 'DONE', created_at: '2026-12-13T00:00:01Z', content: 'OK' }),
        JSON.stringify({ type: 'GENERIC', status: 'DONE', created_at: '2026-12-13T00:00:02Z', content: 'Showing lines 1-50' }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-13T00:00:03Z',
          content: 'Created the following subagent: { "conversationId": "12c295ec-304e-43ee-9207-47b06143ba21" }',
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-13T00:00:04Z',
          content: 'Created the following subagent: { "conversationId": "f7787237-56ef-43fe-aeb4-cb7f9169c623" }',
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-13T00:00:10Z',
          content: '[Message] timestamp=2026-12-13T00:00:10Z sender=12c295ec-304e-43ee-9207-47b06143ba21 content=done',
        }),
      ];
      fs.writeFileSync(log, `${lines.join('\n')}\n`);

      const parsed = await parseTranscript(log, dataDir, 'agy');
      assert.deepEqual(parsed.skills, ['hyperframes']);
      assert.equal(parsed.tools.length, 1);
      assert.equal(parsed.tools[0].status, 'completed');
      assert.equal(parsed.agents.length, 2);
      assert.equal(parsed.agents[0].agentId, '12c295ec-304e-43ee-9207-47b06143ba21');
      assert.equal(parsed.agents[0].status, 'completed');
      assert.equal(parsed.agents[1].agentId, 'f7787237-56ef-43fe-aeb4-cb7f9169c623');
      assert.equal(parsed.agents[1].status, 'running');

      // Incremental append: kill remaining subagent via manage_subagents
      fs.appendFileSync(log, `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-13T00:00:20Z',
        tool_calls: [{ name: 'manage_subagents', args: { Action: '"kill"', ConversationIds: '["f7787237-56ef-43fe-aeb4-cb7f9169c623"]' } }],
      })}\n`);
      const updated = await parseTranscript(log, dataDir, 'agy');
      assert.equal(updated.agents[1].status, 'completed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks Codex subagents (spawn_agent, SubAgentActivity, world_state, close_agent), skills, and duration', async () => {
    const dir = makeTmpDir('hud-codex-subagent-');
    try {
      const log = path.join(dir, 'rollout.jsonl');
      const dataDir = path.join(dir, 'data');
      fs.mkdirSync(dataDir);
      const lines = [
        JSON.stringify({ timestamp: '2026-12-13T00:00:00Z', type: 'session_meta', payload: { id: 'sess-1', cwd: dir, cli_version: '0.120.0' } }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:05Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'call_read',
            name: 'exec',
            arguments: JSON.stringify({ cmd: 'cat /config/.agents/skills/openfilm/SKILL.md' }),
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:06Z',
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'call_read', output: 'ok' },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:10Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'call_spawn_1',
            name: 'spawn_agent',
            arguments: JSON.stringify({ task_name: 'build', description: 'Build package' }),
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:11Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'SubAgentActivity',
              model: 'gpt-6.2-sol',
              reasoning_effort: 'medium',
              id: 'call_spawn_1',
              kind: 'started',
              agent_thread_id: 'thread-build-1',
              agent_path: '/root/build',
            },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:12Z',
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'call_spawn_1', output: '{"task_name":"/root/build"}' },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T00:00:13Z',
          type: 'world_state',
          payload: { full: false, state: { environments: { subagents: '<agent name="/root/build" />' } } },
        }),
      ];
      fs.writeFileSync(log, `${lines.join('\n')}\n`);

      const running = await parseTranscript(log, dataDir, 'codex');
      assert.deepEqual(running.skills, ['openfilm']);
      assert.equal(running.agents.length, 1);
      assert.equal(running.agents[0].type, 'build');
      assert.equal(running.agents[0].model, 'gpt-6.2-sol');
      assert.equal(running.agents[0].effort, 'medium');
      assert.equal(running.agents[0].status, 'running');

      // Incremental append: subagent disappears from world_state snapshot -> completed
      fs.appendFileSync(log, `${JSON.stringify({
        timestamp: '2026-12-13T00:00:30Z',
        type: 'world_state',
        payload: { full: false, state: { environments: { subagents: '' } } },
      })}\n`);
      const done = await parseTranscript(log, dataDir, 'codex');
      assert.equal(done.agents[0].status, 'completed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
