#!/usr/bin/env node
// context-budget.mjs — per-folder eager CLAUDE.md chain size + SessionStart hook payload, as a token estimate.
// help-safe: --help prints usage and exits with no side effects
// Usage: /usr/bin/node scripts/context-budget.mjs [--root <dir>] [--global <path>] [--json] [--folder <name>]... [--bytes-per-token <n>] [--no-hook] [--probe]
//   Real /context: --context [--cwd <dir>] [--model <m>] [--full-settings] [--json]  (runs `claude -p /context`, parses the table)
//   Size ratchet: --check [--rev <rev>] [--paths-from <base>..<rev>] | --suggest <path> [--rev <rev>] | --tighten | --seed | --raise <relpath> <bytes> --reason "..."  [--baseline <path>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// claude-launcher/ is not materialized in a sparse workspace for most folders, so its modules load lazily, only the
// closure check and the probe use them. Tries each root's claude-launcher/, this checkout's, then the canonical one.
let launcher = null;
export async function loadLauncher(roots = []) {
  if (launcher) return launcher;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dirs = [...roots.map((r) => path.join(r, 'claude-launcher')), path.join(here, '..', 'claude-launcher'), path.join(process.env.HOME || os.homedir(), 'servers', 'claude-launcher')];
  for (const d of dirs) {
    try {
      const [a, b] = await Promise.all(['compose-profile.mjs', 'profile-spawn.mjs'].map((m) => import(pathToFileURL(path.join(d, m)).href)));
      launcher = { composeProfile: a.composeProfile, profileLaunchFor: b.profileLaunchFor };
      return launcher;
    } catch { /* try the next candidate */ }
  }
  return null;
}
await loadLauncher();

export const TARGET_TOKENS = 20000;
export const BASE_TARGET_TOKENS = 5000;
export const CONTEXT_TARGET_TOKENS = 25000;
export const CONTEXT_MODEL = 'claude-haiku-5-5';
export const DEFAULT_CAP_BYTES = 10240;
const DEFAULT_BASELINE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'context-budget.baseline');
const DEFAULT_HOOK = path.join(os.homedir(), '.claude', 'hooks', 'session-manifest.sh');
const LAUNCHER_CLAUDE_BIN = path.join(os.homedir(), '.local', 'bin', 'claude');
const USAGE = 'Usage: /usr/bin/node scripts/context-budget.mjs [--root <dir>] [--global <path>] [--json] [--folder <name>]... [--bytes-per-token <n>] [--no-hook] [--probe] | --context [--cwd <dir>] [--model <m>] [--full-settings] | --check [--rev <rev>] [--paths-from <base>..<rev>] | --suggest <path> [--rev <rev>] | --tighten | --seed | --raise <relpath> <bytes> --reason <text> [--baseline <path>]';

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const sizeOf = (p) => { try { const s = fs.statSync(p); return s.isFile() ? s.size : null; } catch { return null; } };
const skipDirName = (n) => n.startsWith('.') || n === 'node_modules' || n.endsWith('-claude');

// Calibrated 2026-10-12 with --probe: each folder's CLAUDE.md bytes over its extra probe tokens vs __root__ gave
// matrix 2.59, e2e 2.52, claude-launcher 2.59, windmill 2.34. These docs are path- and code-dense; the generic 4 undercounts ~1.6x.
export const DEFAULT_BYTES_PER_TOKEN = 2.5;
export const tokensFor = (bytes, bpt = DEFAULT_BYTES_PER_TOKEN) => Math.ceil(bytes / bpt);

const toRel = (root, p) => { const r = path.relative(root, p); return r.startsWith('..') || path.isAbsolute(r) ? null : r.split(path.sep).join('/'); };
const skipRelPath = (rel) => rel.split('/').slice(0, -1).some((n) => skipDirName(n) || n === 'dist' || n === '.templates');

// Where file facts come from: the disk (a full checkout) or a jj revision (any workspace, sparse or not).
// size/isDir/text take absolute paths; paths outside root fall back to the disk (the global CLAUDE.md).
export const diskFs = {
  size: sizeOf,
  isDir,
  text: (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } },
  topDirs: (root) => fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !skipDirName(d.name)).map((d) => d.name),
  claudeMds: (root) => { const out = []; walk(root, (p) => { if (path.basename(p) === 'CLAUDE.md') out.push(p); }); return out; },
};

const jj = (root, args) => {
  const r = spawnSync('jj', ['--no-pager', '--color=never', '--ignore-working-copy', ...args], { cwd: root, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`jj ${args.join(' ')} failed: ${r.error?.message || String(r.stderr).trim()}`);
  return r.stdout;
};

export function revFs(root, rev) {
  const files = new Set(jj(root, ['file', 'list', '-r', rev]).toString('utf8').split('\n').filter(Boolean));
  const dirs = new Set();
  for (const f of files) { const segs = f.split('/'); for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join('/')); }
  const cache = new Map();
  const read = (rel) => { if (!cache.has(rel)) cache.set(rel, jj(root, ['file', 'show', '-r', rev, `root-file:${JSON.stringify(rel)}`])); return cache.get(rel); };
  const inRev = (p) => { const rel = toRel(root, p); return rel === null ? null : rel; };
  return {
    size: (p) => { const rel = inRev(p); if (rel === null) return sizeOf(p); return files.has(rel) ? read(rel).length : null; },
    isDir: (p) => { const rel = inRev(p); if (rel === null) return isDir(p); return rel === '' || dirs.has(rel); },
    text: (p) => { const rel = inRev(p); if (rel === null) return diskFs.text(p); return files.has(rel) ? read(rel).toString('utf8') : null; },
    topDirs: () => [...new Set([...files].filter((f) => f.includes('/')).map((f) => f.split('/')[0]))].filter((n) => !skipDirName(n)),
    claudeMds: () => [...files].filter((f) => path.posix.basename(f) === 'CLAUDE.md' && !skipRelPath(f)).map((f) => path.join(root, f)),
  };
}

// Repo-relative files changed between the two ends of a "<base>..<rev>" range.
export function changedPaths(root, range) {
  const m = /^(.+)\.\.(.+)$/.exec(range);
  if (!m) throw new Error(`bad --paths-from ${range} (want <base>..<rev>)`);
  return new Set(jj(root, ['diff', '--from', m[1], '--to', m[2], '--name-only']).toString('utf8').split('\n').filter(Boolean));
}

// [{ folder, present }] — manifest folders union top-level dirs holding a CLAUDE.md.
export function discoverFolders(root, fsx = diskFs) {
  const found = new Map();
  for (const e of readManifest(root, fsx)) {
    if (!e || typeof e.folder !== 'string') continue;
    const present = e.folder === '__root__' || fsx.isDir(path.join(root, e.folder));
    found.set(e.folder, { folder: e.folder, present });
  }
  for (const d of fsx.topDirs(root)) {
    if (fsx.size(path.join(root, d, 'CLAUDE.md')) !== null) found.set(d, { folder: d, present: true });
  }
  return [...found.values()];
}

// [{ path, bytes }] in load order; absent files skipped.
export function chainFor(root, folder, globalPath, fsx = diskFs) {
  const cands = [globalPath, path.join(root, 'CLAUDE.md'), path.join(root, 'CLAUDE.local.md')];
  if (folder !== '__root__') {
    const d = path.join(root, folder);
    cands.push(path.join(d, 'CLAUDE.md'), path.join(d, 'CLAUDE.local.md'), path.join(d, '.claude', 'CLAUDE.md'));
  }
  const out = [];
  for (const p of cands) { const b = fsx.size(p); if (b !== null) out.push({ path: p, bytes: b }); }
  return out;
}

export const readManifest = (root, fsx = diskFs) => { try { const m = JSON.parse(fsx.text(path.join(root, 'claude-launcher', 'folder-manifest.json'))); return Array.isArray(m) ? m : []; } catch { return []; } };

// Startup closure of a profiled session (step 14a of "Per-app context packs"): the tagged app, its ancestors,
// required links and domains load their CLAUDE.md at startup through --add-dir; optional links are pointer lines.
// { apps, bytes } sums those CLAUDE.md files (apps sorted), the repo root and global chain not included.
export function closureFor(root, folder, manifest = readManifest(root), fsx = diskFs) {
  if (folder === '__root__') return { apps: [], bytes: 0 };
  let result;
  try { result = launcher.composeProfile({ manifest, tag: `app: ${folder}` }); } catch { return { apps: [], bytes: 0 }; }
  const apps = result.apps.map((a) => a.app).sort();
  const dirs = [...apps.map((a) => path.join(root, a)), ...result.domains.map((d) => path.join(root, 'domains', d.name))];
  const bytes = dirs.reduce((sum, d) => sum + ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md'].reduce((n, f) => n + (fsx.size(path.join(d, f)) ?? 0), 0), 0);
  return { apps, bytes };
}

// Folders whose worst-case startup closure (base chain + closureFor) is over the token cap. A baseline line
// `closure:<folder> <tokens>` widens one folder's cap, the same ratchet as the per-file byte caps.
export function checkClosures({ root, globalPath, entries, capTokens = TARGET_TOKENS, bytesPerToken = DEFAULT_BYTES_PER_TOKEN, fsx = diskFs }) {
  const manifest = readManifest(root, fsx);
  const baseBytes = chainFor(root, '__root__', globalPath, fsx).reduce((a, c) => a + c.bytes, 0);
  const over = [];
  for (const { folder, present } of discoverFolders(root, fsx)) {
    if (folder === '__root__' || !present) continue;
    const c = closureFor(root, folder, manifest, fsx);
    const tokens = tokensFor(baseBytes + c.bytes, bytesPerToken);
    const cap = entries.get(`closure:${folder}`) ?? capTokens;
    if (tokens > cap) over.push({ folder, tokens, cap, apps: c.apps });
  }
  return over.sort((a, b) => a.folder.localeCompare(b.folder));
}

// Runs the SessionStart hook for a cwd; never throws.
export function hookPayload(cwd, { hookPath = process.env.CONTEXT_BUDGET_SESSION_HOOK || DEFAULT_HOOK, n = 0 } = {}) {
  const sid = `context-budget-${process.pid}-${n}`;
  try {
    const r = spawnSync(hookPath, [], { input: JSON.stringify({ session_id: sid, cwd }), encoding: 'utf8', timeout: 60000, cwd });
    if (r.error) return { hookBytes: 0, hookError: String(r.error.message || r.error) };
    if (r.status !== 0) return { hookBytes: 0, hookError: `hook exited ${r.status}` };
    const ctx = JSON.parse(r.stdout)?.hookSpecificOutput?.additionalContext;
    if (typeof ctx !== 'string') return { hookBytes: 0, hookError: 'hook emitted no additionalContext' };
    return { hookBytes: Buffer.byteLength(ctx, 'utf8') };
  } catch (e) {
    return { hookBytes: 0, hookError: String(e.message || e) };
  } finally {
    try { fs.rmSync(path.join(process.env.HOME || os.homedir(), '.claude', 'state', 'session-dedup', sid), { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function walk(dir, cb) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!skipDirName(e.name) && e.name !== 'dist' && e.name !== '.templates') walk(p, cb); }
    else if (e.isFile()) cb(p);
  }
}

// eager = root + top-level folder CLAUDE.md; on-demand = docs/**, *.ai.md, deeper CLAUDE.md.
export function instructionTotals(root) {
  let eagerBytes = 0; let onDemandBytes = 0;
  walk(root, (p) => {
    const segs = path.relative(root, p).split(path.sep);
    const name = segs[segs.length - 1];
    const bytes = sizeOf(p) ?? 0;
    if (name === 'CLAUDE.md' && segs.length <= 2) eagerBytes += bytes;
    else if (name === 'CLAUDE.md') onDemandBytes += bytes;
    else if (name.endsWith('.ai.md')) onDemandBytes += bytes;
    else if (name.endsWith('.md') && ((segs[0] === 'docs' && segs.length > 1) || (segs[1] === 'docs' && segs.length > 2))) onDemandBytes += bytes;
  });
  return { eagerBytes, onDemandBytes };
}

export const OVERSIZE_MESSAGE = 'A CLAUDE.md over its cap loads into every session that touches the folder. Route content instead of deleting it: about one directory → <dir>/CLAUDE.md; a nameable topic → <app>/docs/<topic>.md plus a Read-when row; why one file is the way it is → <file>.ai.md; a procedure → a skill. Routing table: docs/agent-reference/context-budget.md. Sanctioned widening, recorded in the baseline: /usr/bin/node scripts/context-budget.mjs --raise <path> <bytes> --reason "...".';
export const CLOSURE_MESSAGE = 'A closure-over-cap folder loads too much at startup: its own CLAUDE.md plus its ancestors, required links and domains, plus the base chain. Shrink one of them (route content to a doc or a path-scoped rule), make a heavy required link optional, or widen with /usr/bin/node scripts/context-budget.mjs --raise closure:<folder> <tokens> --reason "...".';
const SEED_HEADER = [
  '# context-budget.baseline — per-file byte caps for CLAUDE.md files over the default cap (10240 B).',
  '# Format: <repo-relative path> <max-bytes>. Caps only ratchet down (--tighten); widen with --raise <path> <bytes> --reason "...".',
  '# See docs/agent-reference/context-budget.md.',
];

// { lines, entries: Map<rel, cap> } — comments (#) and blanks kept in lines.
export function parseBaseline(text) {
  const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n');
  const entries = new Map();
  for (const ln of lines) {
    const m = /^(\S+)\s+(\d+)\s*$/.exec(ln);
    if (m && !ln.startsWith('#')) entries.set(m[1], Number(m[2]));
  }
  return { lines, entries };
}
const joinLines = (lines) => (lines.length ? lines.join('\n') + '\n' : '');

// [{ rel, bytes }] for every CLAUDE.md under root.
export function scanClaudeMds(root, fsx = diskFs) {
  const out = [];
  for (const p of fsx.claudeMds(root)) {
    const bytes = fsx.size(p);
    if (bytes !== null) out.push({ rel: path.relative(root, p).split(path.sep).join('/'), bytes });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function checkOversize(root, entries, fsx = diskFs, only = null) {
  const oversize = []; const slack = [];
  for (const { rel, bytes } of scanClaudeMds(root, fsx)) {
    if (only && !only.has(rel)) continue;
    const cap = entries.get(rel) ?? DEFAULT_CAP_BYTES;
    if (bytes > cap) oversize.push({ rel, bytes, cap });
    else if (entries.has(rel) && cap - bytes > 1024) slack.push({ rel, cap, bytes });
  }
  return { oversize, slack };
}

export function tightenBaseline(root, text) {
  const { lines } = parseBaseline(text);
  const lowered = [];
  const out = lines.map((ln) => {
    const m = /^(\S+)\s+(\d+)\s*$/.exec(ln);
    if (!m || ln.startsWith('#')) return ln;
    const bytes = sizeOf(path.join(root, m[1]));
    if (bytes === null || bytes >= Number(m[2])) return ln;
    lowered.push({ rel: m[1], from: Number(m[2]), to: bytes });
    return `${m[1]} ${bytes}`;
  });
  return { text: joinLines(out), lowered };
}

export function raiseBaseline(text, rel, bytes, reason, date) {
  if (!Number.isInteger(bytes) || bytes <= 0) throw new Error('bytes must be a positive integer');
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('--reason is required');
  const { lines, entries } = parseBaseline(text);
  const note = `# raised ${date} ${entries.get(rel) ?? DEFAULT_CAP_BYTES}→${bytes}: ${reason.trim()}`;
  const idx = lines.findIndex((ln) => !ln.startsWith('#') && ln.split(/\s+/)[0] === rel);
  if (idx >= 0) lines.splice(idx, 1, note, `${rel} ${bytes}`);
  else lines.push(note, `${rel} ${bytes}`);
  return joinLines(lines);
}

export function seedBaseline(root, text) {
  const { lines, entries } = parseBaseline(text);
  const out = lines.length ? lines : [...SEED_HEADER];
  const added = [];
  for (const { rel, bytes } of scanClaudeMds(root)) {
    if (bytes > DEFAULT_CAP_BYTES && !entries.has(rel)) { out.push(`${rel} ${bytes}`); added.push(rel); }
  }
  return { text: joinLines(out), added };
}

const kib = (n) => `${Math.round(n / 1024)}K`;
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };

const SUGGEST_FENCE = /^\s*(`{3,}|~{3,})/;
const slugOf = (h) => h.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'section';

// Splits a CLAUDE.md on "## " headings (not inside code fences): [{ heading, bytes }], the preface before the first one excluded.
export function sections(text) {
  const out = []; let cur = null; let fence = false;
  for (const line of text.split('\n')) {
    if (SUGGEST_FENCE.test(line)) fence = !fence;
    const h = !fence && /^## (.*)$/.exec(line);
    if (h) { cur = { heading: h[1].trim(), bytes: 0 }; out.push(cur); }
    if (cur) cur.bytes += Buffer.byteLength(line) + 1;
  }
  return out;
}

// Where one section could be routed, from the context-budget.md table: a procedure → a skill, a heading naming one file →
// <file>.ai.md, anything else a topic doc plus a Read-when row.
export function routeFor(rel, heading) {
  const dir = path.posix.dirname(rel);
  const file = /`([^`]+\.(?:mjs|js|ts|sh|py|json))`|\b([\w./-]+\.(?:mjs|js|ts|sh|py))\b/.exec(heading);
  if (file) return `${path.posix.join(dir, file[1] || file[2])}.ai.md`;
  if (/\b(procedure|runbook|how to|steps?|workflow|recipe)\b/i.test(heading)) return `a skill (.claude/skills/${slugOf(heading)}/SKILL.md)`;
  return `${dir === '.' ? 'docs/agent-reference' : path.posix.join(dir, 'docs')}/${slugOf(heading)}.md plus a Read-when row`;
}

export function suggestFor(rel, text, cap) {
  const bytes = Buffer.byteLength(text);
  const lines = [`suggest ${rel}: ${bytes} B, cap ${cap}${bytes > cap ? `, ${bytes - cap} bytes still to cut` : ', within its cap'}`];
  for (const s of sections(text).sort((a, b) => b.bytes - a.bytes).slice(0, 3)) lines.push(`  ## ${s.heading} — ${s.bytes} B → ${routeFor(rel, s.heading)}`);
  return lines.join('\n');
}

// Runs a ratchet mode; returns the exit code. Exit 3 = could not check (never the same as 1, over cap).
export function runRatchet(o, log = console.log, err = console.error) {
  let fsx = diskFs;
  let text = readText(o.baseline);
  if (o.rev && (o.mode === 'check' || o.suggest)) {
    try {
      fsx = revFs(o.root, o.rev);
      text = fsx.text(path.join(o.root, 'scripts', 'context-budget.baseline')) ?? text;
    } catch (e) { log(`check-unavailable ${e.message}`); return 3; }
  }
  if (o.suggest) {
    const abs = path.join(o.root, o.suggest);
    const body = fsx.text(abs);
    if (body === null) { err(`${o.suggest}: not found${o.rev ? ` in ${o.rev}` : ''}`); return 2; }
    log(suggestFor(o.suggest, body, parseBaseline(text).entries.get(o.suggest) ?? DEFAULT_CAP_BYTES));
    return 0;
  }
  if (o.mode === 'check') {
    const { entries } = parseBaseline(text);
    let only = null;
    if (o.pathsFrom) {
      try { only = changedPaths(o.root, o.pathsFrom); } catch (e) { log(`check-unavailable ${e.message}`); return 3; }
    }
    const r = checkOversize(o.root, entries, fsx, only);
    for (const f of r.oversize) log(`claude-md-oversize ${f.rel} ${f.bytes} ${f.cap}`);
    for (const f of r.slack) log(`claude-md-slack ${f.rel} ${kib(f.cap)}→${kib(f.bytes)}`);
    if (r.oversize.length) err(OVERSIZE_MESSAGE);
    // Closures are a whole-tree property, so a range-limited check leaves them out.
    let closures = []; let skipped = false;
    if (!o.pathsFrom) {
      if (launcher) {
        closures = checkClosures({ root: o.root, globalPath: o.globalPath, entries, bytesPerToken: o.bytesPerToken, fsx });
        for (const f of closures) log(`closure-over-cap ${f.folder} ${f.tokens} ${f.cap} (${f.apps.join(' ')})`);
        if (closures.length) err(CLOSURE_MESSAGE);
      } else { skipped = true; log('closure-check-skipped claude-launcher/ not found (tried this root, this checkout and ~/servers); startup closures were not checked'); }
    }
    return r.oversize.length || closures.length ? 1 : 0;
  }
  if (o.mode === 'tighten') {
    const r = tightenBaseline(o.root, text);
    if (r.lowered.length) fs.writeFileSync(o.baseline, r.text);
    for (const l of r.lowered) log(`lowered ${l.rel} ${l.from}→${l.to}`);
    return 0;
  }
  if (o.mode === 'seed') {
    const r = seedBaseline(o.root, text);
    fs.writeFileSync(o.baseline, r.text);
    for (const a of r.added) log(`seeded ${a}`);
    return 0;
  }
  if (o.mode === 'raise') {
    try {
      const bytes = /^\d+$/.test(o.raiseBytes) ? Number(o.raiseBytes) : NaN;
      fs.writeFileSync(o.baseline, raiseBaseline(text, o.raisePath, bytes, o.reason, new Date().toISOString().slice(0, 10)));
      return 0;
    } catch (e) { err(`${e.message}\n${USAGE}`); return 2; }
  }
  return 2;
}

export function defaultRunner(cwd, extra = {}) {
  const bin = claudeBin();
  // The result JSON is printed within seconds, but the process can then sit in Stop hooks until killed
  // (seen 2026-10-12), so a timeout with a complete result on stdout still counts as success.
  const r = spawnSync(bin, ['-p', 'reply ok', '--model', 'claude-haiku-5-5', '--output-format', 'json',
    // Same as claude-launcher/haiku-oneshot.mjs: user-settings hooks add ~110 s of startup. This also drops the
    // SessionStart payload from the probe, which the byte columns already report separately.
    '--setting-sources', 'project,local', ...(extra.args || [])], { cwd, env: { ...process.env, ...(extra.env || {}) }, input: '', encoding: 'utf8', timeout: Number(process.env.CONTEXT_BUDGET_PROBE_TIMEOUT_MS) || 90000 });
  if (r.stdout && r.stdout.includes('"usage"')) return { ok: true, stdout: r.stdout };
  if (r.error) return { ok: false, error: String(r.error.message || r.error) };
  return { ok: false, error: `claude exited ${r.status}` };
}

function claudeBin() {
  // Agent shells don't have `claude` on PATH; the launcher spawns this binary (claude-launcher/server.js CLAUDE_BIN).
  return process.env.CLAUDE_BIN || (fs.existsSync(LAUNCHER_CLAUDE_BIN) ? LAUNCHER_CLAUDE_BIN : 'claude');
}

// Real `claude -p /context` run; success iff the report header is on stdout.
export function contextRunner(cwd, { model = CONTEXT_MODEL, fullSettings = false, args: extraArgs = [], env: extraEnv = {} } = {}) {
  const args = ['-p', '/context', '--model', model, '--no-session-persistence'];
  if (!fullSettings) args.push('--setting-sources', 'project,local');
  args.push(...extraArgs);
  const r = spawnSync(claudeBin(), args, { cwd, env: { ...process.env, ...extraEnv }, input: '', encoding: 'utf8', timeout: Number(process.env.CONTEXT_BUDGET_CONTEXT_TIMEOUT_MS) || 300000 });
  if (r.stdout && r.stdout.includes('## Context Usage')) return { ok: true, stdout: r.stdout };
  if (r.error) return { ok: false, error: String(r.error.message || r.error) };
  return { ok: false, error: `claude exited ${r.status}` };
}

// "42.7k"→42700, "1m"→1000000, "~120"→120, "< 20"→20.
export function parseTokenString(str) {
  const m = /^[~<\s]*([\d.]+)\s*([km]?)\s*$/i.exec(String(str).trim());
  if (!m) return 0;
  return Math.round(Number(m[1]) * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] || 1));
}

// Rows (arrays of cell strings) of the table under the "### <heading>" section.
function sectionRows(md, heading) {
  const lines = md.split('\n');
  const i = lines.findIndex((l) => l.trim() === `### ${heading}`);
  if (i < 0) return [];
  const rows = [];
  for (let j = i + 1; j < lines.length && !lines[j].startsWith('### '); j++) {
    const l = lines[j].trim();
    if (!l.startsWith('|') || /^\|[-\s|]+\|$/.test(l)) continue;
    rows.push(l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
  }
  return rows.slice(1); // drop header row
}

const sumBy = (items, key) => items.reduce((o, it) => { o[it[key]] = (o[it[key]] || 0) + it.tokens; return o; }, {});

// Parses the markdown `/context` report.
export function parseContext(md) {
  const model = /^\*\*Model:\*\*\s*(.+?)\s*$/m.exec(md)?.[1] ?? null;
  const t = /^\*\*Tokens:\*\*\s*(\S+)\s*\/\s*(\S+)/m.exec(md);
  const categories = {};
  for (const [name, tok] of sectionRows(md, 'Estimated usage by category')) categories[name] = parseTokenString(tok);
  const memoryFiles = sectionRows(md, 'Memory Files').map(([type, p, tok]) => ({ type, path: p, tokens: parseTokenString(tok) }));
  const skills = sectionRows(md, 'Skills').map(([name, source, tok]) => ({ name, source, tokens: parseTokenString(tok) }));
  const mcpTools = sectionRows(md, 'MCP Tools').map(([tool, server, tok]) => ({ tool, server, tokens: parseTokenString(tok) }));
  const agents = sectionRows(md, 'Custom Agents').map(([name, source, tok]) => ({ name, source, tokens: parseTokenString(tok) }));
  return {
    model, totalTokens: t ? parseTokenString(t[1]) : 0, windowTokens: t ? parseTokenString(t[2]) : 0,
    categories, memoryFiles, skills, mcpTools, agents,
    skillsBySource: sumBy(skills, 'source'), mcpByServer: sumBy(mcpTools, 'server'),
  };
}

// Never throws: {cwd, error} on any failure.
export function measureContext({ cwd, model = CONTEXT_MODEL, fullSettings = false, runner = contextRunner }) {
  try {
    const r = runner(cwd, { model, fullSettings });
    if (!r.ok) return { cwd, error: r.error || 'context run failed' };
    if (!String(r.stdout).includes('## Context Usage')) return { cwd, error: 'no "## Context Usage" in output' };
    return { ...parseContext(r.stdout), cwd, model, fullSettings };
  } catch (e) {
    return { cwd, error: String(e.message || e) };
  }
}

export function formatContext(m) {
  if (m.error) return `/context for ${m.cwd}: ERROR ${m.error}`;
  const L = [`/context for ${m.cwd} (${m.model}${m.fullSettings ? ', full settings' : ''}): ${m.totalTokens} / ${m.windowTokens} tokens (target ≤ ${CONTEXT_TARGET_TOKENS})${m.totalTokens > CONTEXT_TARGET_TOKENS ? ' OVER TARGET' : ''}`, ''];
  L.push('| Category | Tokens |', '|---|---|');
  for (const [k, v] of Object.entries(m.categories)) L.push(`| ${k} | ${v} |`);
  const list = (title, rows) => { if (rows.length) L.push('', `${title}:`, ...rows.map(([a, b]) => `- ${a}: ${b}`)); };
  list('Memory files', m.memoryFiles.map((f) => [`${f.type} ${f.path}`, f.tokens]));
  list('Skills by source', Object.entries(m.skillsBySource).sort((a, b) => b[1] - a[1]));
  list('MCP tools by server', Object.entries(m.mcpByServer).sort((a, b) => b[1] - a[1]));
  return L.join('\n');
}

export function probeFolder(cwd, runner = defaultRunner, extra) {
  try {
    const r = runner(cwd, extra);
    if (!r.ok) return { probeError: r.error || 'probe failed' };
    const u = JSON.parse(r.stdout).usage;
    if (!u) return { probeError: 'no usage in probe output' };
    return { probeTokens: (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.input_tokens || 0) };
  } catch (e) {
    return { probeError: String(e.message || e) };
  }
}

// The folder's generated session profile as probe flags, the way the launcher spawns it; null when it cannot be built.
// The profile dir is removed once the probe returns.
function withProfileFlags(root, folder, { home, trust }, fn) {
  const launch = launcher?.profileLaunchFor?.({ sessionName: `ctx-probe-${folder}`, cwd: root, folder, home, mode: 'all', manifest: readManifest(root), ...(trust ? { trust } : {}) });
  if (!launch) return { ...fn(undefined), profileError: true };
  try {
    return fn({ args: [...launch.packArgs, ...launch.mcpConfigArgs, ...launch.addDirArgs], env: launch.env });
  } finally {
    fs.rmSync(launch.dir, { recursive: true, force: true });
  }
}

export function buildReport({ root, globalPath, bytesPerToken = DEFAULT_BYTES_PER_TOKEN, noHook = false, only = [], probe = false, runner = defaultRunner, profile = true, home = os.homedir(), trust }) {
  const baseBytes = (chainFor(root, '__root__', globalPath)).reduce((a, c) => a + c.bytes, 0);
  const base = { bytes: baseBytes, tokens: tokensFor(baseBytes, bytesPerToken), target: BASE_TARGET_TOKENS };
  let list = discoverFolders(root);
  if (only.length) list = list.filter((f) => only.includes(f.folder));
  let n = 0;
  const folders = list.map(({ folder, present }) => {
    if (!present) return { folder, present, chainBytes: 0, folderBytes: 0, hookBytes: 0, eagerTokens: 0, over: false, chain: [] };
    const chain = chainFor(root, folder, globalPath);
    const chainBytes = chain.reduce((a, c) => a + c.bytes, 0);
    const folderBytes = folder === '__root__' ? 0 : chain.filter((c) => c.path.startsWith(path.join(root, folder) + path.sep)).reduce((a, c) => a + c.bytes, 0);
    const cwd = folder === '__root__' ? root : path.join(root, folder);
    const hook = noHook ? { hookBytes: 0 } : hookPayload(cwd, { n: n++ });
    const eagerTokens = tokensFor(chainBytes + hook.hookBytes, bytesPerToken);
    const row = { folder, present, chainBytes, folderBytes, ...hook, eagerTokens, over: eagerTokens > TARGET_TOKENS, chain };
    if (probe) {
      Object.assign(row, folder !== '__root__' && profile ? withProfileFlags(root, folder, { home, trust }, (extra) => probeFolder(cwd, runner, extra)) : probeFolder(cwd, runner));
      if (row.probeTokens) row.ratio = (chainBytes + hook.hookBytes) / row.probeTokens;
    }
    return row;
  });
  folders.sort((a, b) => b.eagerTokens - a.eagerTokens || a.folder.localeCompare(b.folder));
  return {
    bytesPerToken, base, folders,
    overCount: folders.filter((f) => f.present && f.over).length,
    totals: instructionTotals(root),
  };
}

export function formatReport(rep, probe = false) {
  const L = [];
  L.push(`| Folder | Folder CLAUDE.md | Hook | Eager tokens (est.) |${probe ? ' Probe tokens | Bytes/token |' : ''} |`);
  L.push(`|---|---|---|---|${probe ? '---|---|' : ''}---|`);
  for (const f of rep.folders) {
    if (!f.present) { L.push(`| ${f.folder} (absent) | - | - | - |${probe ? ' - | - |' : ''} |`); continue; }
    const pc = probe ? ` ${f.probeTokens ?? (f.probeError ? 'ERR' : '-')} | ${f.ratio ? f.ratio.toFixed(2) : '-'} |` : '';
    L.push(`| ${f.folder} | ${f.folderBytes} B | ${f.hookBytes} B${f.hookError ? ' (hookError)' : ''} | ${f.eagerTokens} |${pc} ${f.over ? 'OVER' : ''} |`);
  }
  L.push('');
  L.push(`Base chain (global + root): ${rep.base.bytes} B ≈ ${rep.base.tokens} tokens (target ≤ ${BASE_TARGET_TOKENS})`);
  L.push(`Folders over ${TARGET_TOKENS} tokens: ${rep.overCount}`);
  L.push(`Eager (root + top-level folder CLAUDE.md): ${rep.totals.eagerBytes} B`);
  L.push(`On-demand (docs/, *.ai.md, nested CLAUDE.md): ${rep.totals.onDemandBytes} B`);
  return L.join('\n');
}

export function parseArgs(argv) {
  const o = { root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), globalPath: path.join(process.env.HOME || os.homedir(), '.claude', 'CLAUDE.md'), json: false, only: [], bytesPerToken: DEFAULT_BYTES_PER_TOKEN, noHook: false, probe: false, context: false, cwd: null, model: CONTEXT_MODEL, fullSettings: false, help: false, mode: null, baseline: DEFAULT_BASELINE, reason: '', rev: null, pathsFrom: null, suggest: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`); return argv[++i]; };
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--root') o.root = path.resolve(val());
    else if (a === '--global') o.globalPath = val();
    else if (a === '--json') o.json = true;
    else if (a === '--folder') o.only.push(val());
    else if (a === '--bytes-per-token') { o.bytesPerToken = Number(val()); if (!(o.bytesPerToken > 0)) throw new Error('bad --bytes-per-token'); }
    else if (a === '--no-hook') o.noHook = true;
    else if (a === '--probe') o.probe = true;
    else if (a === '--context') o.context = true;
    else if (a === '--cwd') o.cwd = path.resolve(val());
    else if (a === '--model') o.model = val();
    else if (a === '--full-settings') o.fullSettings = true;
    else if (a === '--baseline') o.baseline = path.resolve(val());
    else if (a === '--rev') o.rev = val();
    else if (a === '--paths-from') o.pathsFrom = val();
    else if (a === '--suggest') o.suggest = val();
    else if (a === '--check') o.mode = 'check';
    else if (a === '--tighten') o.mode = 'tighten';
    else if (a === '--seed') o.mode = 'seed';
    else if (a === '--reason') o.reason = val();
    else if (a === '--raise') { o.mode = 'raise'; o.raisePath = val(); o.raiseBytes = val(); }
    else throw new Error(`unknown flag ${a}`);
  }
  // Standalone (plugin) layout: a baseline kept in the guarded repo wins over the one next to the script.
  if (o.baseline === DEFAULT_BASELINE) {
    const own = path.join(o.root, '.rule-toolkit', 'context-budget.baseline');
    if (fs.existsSync(own)) o.baseline = own;
  }
  return o;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`${e.message}\n${USAGE}`); process.exit(2); }
  if (o.help) { console.log(USAGE); process.exit(0); }
  await loadLauncher([o.root]);
  if (o.mode || o.suggest) process.exit(runRatchet(o));
  if (o.context) {
    const m = measureContext({ cwd: o.cwd || o.root, model: o.model, fullSettings: o.fullSettings });
    console.log(o.json ? JSON.stringify(m, null, 2) : formatContext(m));
    process.exit(m.error ? 1 : 0);
  }
  const rep = buildReport(o);
  console.log(o.json ? JSON.stringify(rep, null, 2) : formatReport(rep, o.probe));
}
