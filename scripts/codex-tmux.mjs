#!/usr/bin/env node
// Launches the real Codex CLI alongside a bottom claude-hud watch pane inside tmux.
// - Resolves the real `codex` binary by skipping known HUD shims (safe across nvm upgrades).
// - Keeps input focus in the Codex pane (-d), auto-fits HUD height, binds sessions per-window
//   for multi-pane safety, and cleans up the HUD pane unconditionally on exit.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const HUD_ENTRY = path.join(ROOT, 'hud.mjs');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SHIM_MARKERS = [
  'Managed by Codex HUD',
  'Managed by claude-hud codex-tmux',
];

function sameRealPath(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function isHudShim(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(512);
    const bytes = fs.readSync(fd, buf, 0, 512, 0);
    const head = buf.subarray(0, bytes).toString('utf8');
    return SHIM_MARKERS.some((marker) => head.includes(marker));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Finds the real `codex` executable on PATH, skipping this script and HUD shims. */
export function resolveCodexBinary(env = process.env, explicit = null) {
  const candidates = [explicit, env.CODEX_BIN, env.CODEX_HUD_CODEX_BIN].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && !isHudShim(candidate)) return candidate;
  }
  const pathEntries = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const exeName = process.platform === 'win32' ? 'codex.exe' : 'codex';
  for (const dir of pathEntries) {
    const candidate = path.join(dir, exeName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      if (sameRealPath(candidate, SELF)) continue;
      if (isHudShim(candidate)) continue;
      return candidate;
    } catch { /* try next */ }
  }
  return null;
}

/** Extracts HUD wrapper options and detects Codex's own `-C/--cd` and `resume <uuid>` args. */
export function parseWrapperArgs(argv) {
  const opts = {
    noHud: false,
    noTmux: false,
    help: false,
    height: 3,
    maxHeight: 6,
    autoHeight: true,
    interval: 800,
    session: null,
    cwd: null,
    codexBin: null,
  };
  const codexArgs = [];
  let passthrough = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (passthrough) {
      codexArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      passthrough = true;
      continue;
    }
    if (arg === '--hud-help') { opts.help = true; continue; }
    if (arg === '--no-hud') { opts.noHud = true; continue; }
    if (arg === '--no-tmux') { opts.noTmux = true; continue; }
    if (arg === '--no-auto-height') { opts.autoHeight = false; continue; }
    if (arg === '--hud-height' && i + 1 < argv.length) { opts.height = Math.max(2, Number.parseInt(argv[++i], 10) || 3); continue; }
    if (arg === '--hud-max-height' && i + 1 < argv.length) { opts.maxHeight = Math.max(2, Number.parseInt(argv[++i], 10) || 6); continue; }
    if (arg === '--hud-interval' && i + 1 < argv.length) { opts.interval = Math.max(200, Number.parseInt(argv[++i], 10) || 800); continue; }
    if (arg === '--hud-session' && i + 1 < argv.length) { opts.session = argv[++i]; continue; }
    if (arg === '--codex-bin' && i + 1 < argv.length) { opts.codexBin = argv[++i]; continue; }
    codexArgs.push(arg);
  }

  // Mirror Codex's own -C/--cd and `resume <uuid>` so the HUD tracks the exact directory & session.
  for (let i = 0; i < codexArgs.length; i++) {
    const arg = codexArgs[i];
    if ((arg === '-C' || arg === '--cd') && i + 1 < codexArgs.length && !opts.cwd) {
      opts.cwd = path.resolve(codexArgs[i + 1]);
    } else if (arg.startsWith('--cd=') && !opts.cwd) {
      opts.cwd = path.resolve(arg.slice('--cd='.length));
    } else if (arg === 'resume' && !opts.session) {
      const next = codexArgs[i + 1];
      if (next && UUID_RE.test(next)) opts.session = next;
    }
  }
  opts.cwd ??= process.cwd();
  return { opts, codexArgs };
}

const NON_INTERACTIVE_SUBCOMMANDS = new Set([
  'exec',
  'e',
  'login',
  'logout',
  'mcp',
  'mcp-server',
  'app-server',
  'completion',
  'features',
  'sandbox',
  'cloud',
  'apply',
  'help',
  'debug',
]);

/** Returns true for one-shot/non-TUI Codex invocations that should bypass the HUD pane. */
export function shouldBypassHud(codexArgs, stdinIsTty = process.stdin.isTTY, stdoutIsTty = process.stdout.isTTY) {
  if (!stdinIsTty || !stdoutIsTty) return true;
  for (const arg of codexArgs) {
    if (arg === '-V' || arg === '--version' || arg === '-h' || arg === '--help') return true;
  }
  const firstPositional = codexArgs.find((arg) => !arg.startsWith('-'));
  if (firstPositional && NON_INTERACTIVE_SUBCOMMANDS.has(firstPositional)) return true;
  return false;
}

const shellQuote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

function hasTmux() {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore', timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

function buildWatchArgs({ cwd, startedAtMs, parentPane, ownerId, opts }) {
  const args = [
    HUD_ENTRY,
    'watch',
    '--host', 'codex',
    '--cwd', cwd,
    '--interval', String(opts.interval),
    '--owner-id', ownerId,
  ];
  if (opts.session) {
    args.push('--session', opts.session);
  } else {
    args.push('--started-at', String(startedAtMs));
  }
  if (parentPane) args.push('--parent-pane', parentPane);
  if (opts.autoHeight) args.push('--auto-height', '--max-height', String(opts.maxHeight));
  return args;
}

function printHelp() {
  process.stdout.write([
    'codex-tmux (claude-hud) — Run Codex CLI with a synced bottom HUD pane in tmux',
    '',
    'Usage:',
    '  codex-hud-mux [HUD options] [--] [codex args...]',
    '',
    'HUD options:',
    '  --hud-height <n>       Initial HUD pane height (default: 3)',
    '  --hud-max-height <n>   Max height when auto-resizing (default: 6)',
    '  --no-auto-height       Disable automatic HUD pane height adjustment',
    '  --hud-interval <ms>    Refresh interval in ms (default: 800)',
    '  --hud-session <id>     Pin HUD to a specific Codex session ID',
    '  --codex-bin <path>     Explicit path to the real codex binary',
    '  --no-hud               Run codex directly without the HUD pane',
    '  --no-tmux              Do not auto-create a tmux session when outside tmux',
    '  --hud-help             Show this help message',
    '',
  ].join('\n'));
}

function runDirect(codexBin, codexArgs, cwd) {
  const child = spawn(codexBin, codexArgs, { stdio: 'inherit', cwd });
  return new Promise((resolve) => {
    child.on('error', (err) => {
      process.stderr.write(`codex-tmux: failed to launch ${codexBin}: ${err.message}\n`);
      resolve(1);
    });
    child.on('close', (code, signal) => {
      resolve(signal ? 1 : (code ?? 0));
    });
  });
}

async function runInsideTmux(codexBin, codexArgs, opts) {
  const parentPane = process.env.TMUX_PANE;
  const startedAtMs = Date.now();
  const ownerId = `tmux-${(parentPane ?? 'p').replace(/[^A-Za-z0-9_-]/g, '')}-${process.pid}`;
  const watchArgs = buildWatchArgs({ cwd: opts.cwd, startedAtMs, parentPane, ownerId, opts });
  const watchCmd = [process.execPath, ...watchArgs].map(shellQuote).join(' ');

  let hudPaneId = null;
  try {
    const splitArgs = [
      'split-window',
      '-v',
      '-d',
      '-l', String(opts.height),
      ...(parentPane ? ['-t', parentPane] : []),
      '-P',
      '-F', '#{pane_id}',
      watchCmd,
    ];
    hudPaneId = execFileSync('tmux', splitArgs, { encoding: 'utf8', timeout: 3000 }).trim() || null;
    if (hudPaneId) {
      try {
        execFileSync('tmux', ['set-option', '-p', '-t', hudPaneId, 'remain-on-exit', 'off'], { stdio: 'ignore', timeout: 1500 });
      } catch { /* older tmux */ }
    }
  } catch (err) {
    process.stderr.write(`codex-tmux: could not open HUD pane (${err instanceof Error ? err.message : err}); continuing without HUD.\n`);
  }

  let cleaned = false;
  const cleanupPane = () => {
    if (cleaned || !hudPaneId) return;
    cleaned = true;
    try {
      execFileSync('tmux', ['kill-pane', '-t', hudPaneId], { stdio: 'ignore', timeout: 1500 });
    } catch { /* already gone */ }
  };

  process.on('exit', cleanupPane);
  const child = spawn(codexBin, codexArgs, { stdio: 'inherit', cwd: opts.cwd });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      try { child.kill(sig); } catch { /* ignore */ }
    });
  }

  const exitCode = await new Promise((resolve) => {
    child.on('error', (err) => {
      process.stderr.write(`codex-tmux: failed to launch ${codexBin}: ${err.message}\n`);
      resolve(1);
    });
    child.on('close', (code, signal) => resolve(signal ? 1 : (code ?? 0)));
  });
  cleanupPane();
  return exitCode;
}

async function runBootstrapTmux(codexBin, codexArgs, opts) {
  const sessionName = `codex-hud-${process.pid}`;
  const innerArgs = [
    process.execPath,
    SELF,
    '--codex-bin', codexBin,
    '--hud-height', String(opts.height),
    '--hud-max-height', String(opts.maxHeight),
    ...(opts.autoHeight ? [] : ['--no-auto-height']),
    '--hud-interval', String(opts.interval),
    ...(opts.session ? ['--hud-session', opts.session] : []),
    '--',
    ...codexArgs,
  ].map(shellQuote).join(' ');

  const child = spawn('tmux', [
    'new-session',
    '-s', sessionName,
    '-c', opts.cwd,
    innerArgs,
  ], { stdio: 'inherit' });

  // Best-effort mouse & clean status bar inside the dedicated bootstrap session.
  setTimeout(() => {
    try {
      execFileSync('tmux', ['set-option', '-t', sessionName, 'mouse', 'on'], { stdio: 'ignore', timeout: 1000 });
      execFileSync('tmux', ['set-option', '-t', sessionName, 'status', 'off'], { stdio: 'ignore', timeout: 1000 });
    } catch { /* ignore */ }
  }, 150);

  return new Promise((resolve) => {
    child.on('error', () => resolve(runDirect(codexBin, codexArgs, opts.cwd)));
    child.on('close', (code, signal) => resolve(signal ? 1 : (code ?? 0)));
  });
}

export async function main(argv = process.argv.slice(2)) {
  const { opts, codexArgs } = parseWrapperArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }
  const codexBin = resolveCodexBinary(process.env, opts.codexBin);
  if (!codexBin) {
    process.stderr.write('codex-tmux: could not locate the real `codex` binary in PATH. Set CODEX_BIN or install @openai/codex.\n');
    return 127;
  }
  if (opts.noHud || shouldBypassHud(codexArgs)) {
    return runDirect(codexBin, codexArgs, opts.cwd);
  }
  if (process.env.TMUX) {
    return runInsideTmux(codexBin, codexArgs, opts);
  }
  if (!opts.noTmux && hasTmux()) {
    return runBootstrapTmux(codexBin, codexArgs, opts);
  }
  return runDirect(codexBin, codexArgs, opts.cwd);
}

if (process.argv[1] && sameRealPath(process.argv[1], SELF)) {
  process.exitCode = await main();
}
