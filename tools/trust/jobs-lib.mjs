// Jobs contract library (Foundation v1 part 4), written by trust-kit. Reads the live job sources READ-ONLY and
// checks ops/jobs.json entries. It never copies a prompt or a command line (privacy rule): only keys, names,
// cadences and script paths. Node built-ins only.
//
// Sources: each path is a key of the host file (lib.mjs hostPath, BRIEF-K6 item 1); its env override wins.
//   Hermes jobs      hermes_jobs      (TRUST_HERMES_JOBS), scripts in hermes_scripts (TRUST_HERMES_SCRIPTS)
//   cron map         cron_map         (TRUST_CRON_MAP)
//   crontab          TRUST_CRONTAB_FILE, else `crontab -l`
//   cron.d folder    cron_d           (TRUST_CROND_DIR)
//   systemd units    systemd_dir      (TRUST_SYSTEMD_DIR)
//   Worker crons     wrangler.toml [triggers] crons, wrangler.json(c) triggers.crons in the repo
//   other lists      projects_dir (TRUST_PROJECTS_DIR)/*/ops/jobs.json, and the repos outside it: TRUST_EXTRA_REPOS
//                    (a colon list of folders), else the hub config (hub_config, TRUST_HUB_CONFIG) checks.extra_repos
//                    [{ name, path }], else none (BRIEF-K5 item 1)
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { hostPath, parseJsonc, run, withoutEchoText } from './lib.mjs';

export const SCHEMA = 'trust-jobs/v1';
export const KEY_PREFIXES = ['hermes:', 'crontab:', 'systemd:', 'worker:', 'docker:', 'n8n:', 'hostinger:'];
const STATUSES = ['active', 'paused', 'one-shot'];
const OUTPUTS = ['silent-ok', 'report'];
const KINDS = ['service', 'job'];
// A restart policy in the cadence of a service: "service (docker compose restart: unless-stopped)", "Restart=always".
const RESTART = /\brestart\s*[:=]?\s*(always|unless-stopped|on-failure|on-abnormal|on-abort|on-watchdog)\b/i;

/**
 * BRIEF-K6 item 4: a long-running service (kind "service"; the default for a docker: key, and for a systemd: key whose
 * cadence starts with "service", that is a unit with no timer). It runs until it is stopped, so it needs no time
 * limit, no exit rule and no host interpreter (its interpreter is in the container or the unit); it needs runs and a
 * restart policy in cadence.
 */
export function isService(entry) {
  if (entry.kind) return entry.kind === 'service';
  if (String(entry.key).startsWith('docker:')) return true;
  return String(entry.key).startsWith('systemd:') && /^service\b/.test(String(entry.cadence ?? ''));
}

/** The ops repo: its list holds the jobs that belong to no product repo (it scans every source for itself). */
export const OPS_OWNER = 'hermes-scripts';
const SRC = () => ({
  hermesJobs: hostPath('hermes_jobs'),
  hermesScripts: hostPath('hermes_scripts'),
  cronMap: hostPath('cron_map'),
  crontabFile: process.env.TRUST_CRONTAB_FILE || null,
  cronD: hostPath('cron_d'),
  systemd: hostPath('systemd_dir'),
});

const readText = (p) => {
  try {
    return statSync(p).isFile() && statSync(p).size < 4 * 1024 * 1024 ? readFileSync(p, 'utf8') : null;
  } catch {
    return null;
  }
};
const readJson = (p) => {
  const t = readText(p);
  if (t === null) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
};

/**
 * The paths that "name the repo": its real path, <projects_dir>/<name>, every worktree of the repo (`git worktree
 * list --porcelain`: a job can run from a worktree with another folder name, BRIEF-K4 item 12), and the install
 * copies in trust.json install_paths (BRIEF-K6 item 7: a unit that runs from an install copy of the repo).
 */
export function repoPaths(root, name) {
  const out = new Set([root]);
  for (const p of installPaths(root)) out.add(p);
  try {
    out.add(realpathSync(root));
  } catch {
    // keep root
  }
  if (name) out.add(join(hostPath('projects_dir'), name));
  const wt = run('git', ['worktree', 'list', '--porcelain'], { cwd: root, timeoutS: 30 });
  if (wt.code === 0) for (const m of wt.stdout.matchAll(/^worktree (.+)$/gm)) out.add(m[1]);
  return [...out];
}

/** trust.json install_paths: absolute folders (an install copy of the repo outside its folder). */
export function installPaths(root) {
  const list = readJson(join(root, 'tools/trust/trust.json'))?.install_paths;
  return Array.isArray(list) ? list.filter((p) => typeof p === 'string' && isAbsolute(p)).map((p) => p.replace(/\/+$/, '')).filter(Boolean) : [];
}

function namesRepo(text, paths) {
  if (!text) return false;
  return paths.some((p) => {
    let i = text.indexOf(p);
    while (i >= 0) {
      const next = text[i + p.length];
      if (next === undefined || !/[\w.-]/.test(next)) return true;
      i = text.indexOf(p, i + 1);
    }
    return false;
  });
}

const SCRIPT_TOKEN = /^(?:\/|\.{0,2}\/?[\w.-]+\/)[^\s'"<>|;&]*\.(?:sh|bash|py|mjs|cjs|js|ts|rb|pl)$/;

/** A repo-relative path when the script is inside the repo, else the absolute path. */
function shownPath(p, paths) {
  for (const base of paths) if (p.startsWith(`${base}/`)) return p.slice(base.length + 1);
  return p;
}

function hermesScriptPath(script, src) {
  if (!script) return null;
  return isAbsolute(script) ? script : join(src.hermesScripts, script);
}

function hermesCadence(j) {
  const s = j.schedule ?? {};
  if (s.kind === 'cron' && s.expr) return s.expr;
  return s.display ?? j.schedule_display ?? 'unknown';
}
const isOnce = (j) => j.schedule?.kind === 'once' || /^once\b/i.test(j.schedule?.display ?? j.schedule_display ?? '');

/** Parse crontab text. Returns [{ min, hour, dom, mon, dow, cadence, command }]. */
export function parseCrontab(text, { userField = false } = {}) {
  const out = [];
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(line)) continue;
    let m = /^(@\w+)\s+(.*)$/.exec(line);
    if (m) {
      const rest = userField ? m[2].replace(/^\S+\s+/, '') : m[2];
      out.push({ cadence: m[1], dom: '*', mon: '*', command: rest });
      continue;
    }
    m = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const rest = userField ? m[6].replace(/^\S+\s+/, '') : m[6];
    out.push({ cadence: m.slice(1, 6).join(' '), dom: m[3], mon: m[4], command: rest });
  }
  return out;
}

export const isYearlyOneShot = (c) => /^\d+$/.test(c.dom) && /^\d+$/.test(c.mon) && !/date\s+\+%Y|\$\(date[^)]*%Y/.test(c.command);

function crontabInfo(c) {
  const label = /--label\s+["']?([\w.-]+)/.exec(c.command)?.[1] ?? /cronwrap\.py\s+run\s+([\w.-]+)/.exec(c.command)?.[1] ?? null;
  const cmd = c.command.includes(' -- ') ? c.command.slice(c.command.indexOf(' -- ') + 4) : c.command;
  const tokens = cmd.replace(/["']/g, ' ').split(/\s+/).filter(Boolean);
  const cd = /\bcd\s+(\S+)\s*&&/.exec(cmd.replace(/["']/g, ''))?.[1];
  let at = tokens.findIndex((t) => SCRIPT_TOKEN.test(t) && !t.endsWith('/cronwrap.py') && t.startsWith('/'));
  let script = at >= 0 ? tokens[at] : null;
  if (!script) {
    const i = tokens.findIndex((t) => SCRIPT_TOKEN.test(t) && !t.startsWith('/'));
    if (i >= 0 && cd) {
      script = join(cd, tokens[i]);
      at = i;
    }
  }
  // The first argument after the script that is not a flag (stops at a redirection or a shell operator).
  let arg = null;
  if (script) {
    for (const t of tokens.slice(at + 1)) {
      if (/^(\d?>|&>|>|<|\||&&|;)/.test(t)) break;
      if (t.startsWith('-')) continue;
      arg = t.replace(/[^\w.@:+-]/g, '_');
      break;
    }
  }
  return { label, script, arg };
}

function systemdCadence(dir, unit, text = '') {
  const timer = readText(join(dir, unit.replace(/\.service$/, '.timer')));
  // BRIEF-K6 item 4: no timer: a long-running service; the cadence names its restart policy.
  if (!timer) return `service (Restart=${/^Restart=(\S+)/m.exec(text)?.[1] ?? 'no'})`;
  const parts = [];
  for (const k of ['OnCalendar', 'OnUnitActiveSec', 'OnBootSec', 'OnActiveSec']) {
    for (const m of timer.matchAll(new RegExp(`^${k}=(.+)$`, 'gm'))) parts.push(`${k}=${m[1].trim()}`);
  }
  return parts.join('; ') || 'timer';
}

const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * BRIEF-K4 item 11: what a systemd service runs. `runs` is the first ExecStart word (the binary or an argument) that
 * is a file under WorkingDirectory or the repo, resolved from WorkingDirectory; else the binary, with a runs_note.
 */
export function systemdRuns(text, paths) {
  const line = /^ExecStart=[-@+!:]*(.*)$/m.exec(text)?.[1]?.trim() ?? '';
  const words = line.replace(/["']/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return { exec: null, runs: null };
  const wd = /^WorkingDirectory=-?(.+)$/m.exec(text)?.[1]?.trim() ?? null;
  const bases = [...(wd && isAbsolute(wd) ? [wd] : []), ...paths];
  const inside = (p) => bases.some((b) => p.startsWith(`${b}/`));
  for (const w of words) {
    if (w.startsWith('-')) continue;
    const abs = isAbsolute(w) ? w : wd && isAbsolute(wd) ? join(wd, w) : null;
    if (abs && inside(abs) && isFile(abs)) return { exec: words[0], runs: shownPath(abs, paths) };
  }
  return {
    exec: words[0],
    runs: shownPath(words[0], paths),
    runs_note: `ExecStart names no script under WorkingDirectory or the repo, so runs is the binary ${words[0]}: set runs to the script it starts, if any`,
  };
}

function seconds(v) {
  const m = /^(\d+)\s*(s|sec|min|m|h)?$/.exec(String(v).trim());
  if (!m) return null;
  return Number(m[1]) * ({ min: 60, m: 60, h: 3600 }[m[2]] ?? 1);
}

const cronList = (text) => [...String(text ?? '').matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);

/** Worker crons of wrangler.toml: [triggers] crons, [env.<name>.triggers] crons, and triggers = { crons = [...] }. */
function tomlCrons(toml) {
  const sections = new Map([['', '']]);
  let at = '';
  for (const line of toml.split('\n')) {
    const h = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (h) {
      at = h[1].trim();
      sections.set(at, sections.get(at) ?? '');
    } else sections.set(at, `${sections.get(at)}${line}\n`);
  }
  const main = (sec) => /^\s*main\s*=\s*["']([^"']+)["']/m.exec(sections.get(sec) ?? '')?.[1] ?? null;
  const out = [];
  for (const [sec, body] of sections) {
    let crons = null;
    let env = null;
    if (sec === 'triggers' || /^env\.[^.]+\.triggers$/.test(sec)) {
      crons = /^\s*crons\s*=\s*\[([^\]]*)\]/m.exec(body)?.[1];
      env = sec === 'triggers' ? null : sec.split('.')[1];
    } else if (sec === '' || /^env\.[^.]+$/.test(sec)) {
      crons = /^\s*triggers\s*=\s*\{[^}]*crons\s*=\s*\[([^\]]*)\]/m.exec(body)?.[1];
      env = sec === '' ? null : sec.split('.')[1];
    }
    if (crons === null || crons === undefined) continue;
    for (const cron of cronList(crons)) out.push({ cron, env, main: (env && main(`env.${env}`)) || main('') });
  }
  return out;
}

/** Worker crons in the repo (BRIEF-K4 item 12: wrangler.jsonc with comments and trailing commas, env.<name>.triggers). */
export function workerCrons(root) {
  const out = [];
  const toml = readText(join(root, 'wrangler.toml'));
  if (toml) for (const c of tomlCrons(toml)) out.push({ file: 'wrangler.toml', ...c });
  for (const f of ['wrangler.json', 'wrangler.jsonc']) {
    const t = readText(join(root, f));
    if (!t) continue;
    let j = null;
    try {
      j = parseJsonc(t);
    } catch {
      continue;
    }
    for (const c of j?.triggers?.crons ?? []) out.push({ file: f, cron: c, env: null, main: j.main ?? null });
    for (const [env, e] of Object.entries(j?.env ?? {})) {
      for (const c of e?.triggers?.crons ?? []) out.push({ file: f, cron: c, env, main: e.main ?? j.main ?? null });
    }
  }
  return out;
}

/**
 * Every live job that names the repo. Returns { jobs: [draft entries], live: [{ key, name, enabled }], oneShots: [...] }.
 * Draft entries hold only key, name, cadence, runs, timeout_s, timeout_by, output, report, writes, status.
 */
export function scanLive(root, name, { owner = name } = {}) {
  const src = SRC();
  const paths = repoPaths(root, name);
  const jobs = [];
  const oneShots = [];
  const add = (e) => {
    if (!jobs.some((j) => j.key === e.key)) jobs.push(e);
  };
  // Hermes
  const hermes = readJson(src.hermesJobs)?.jobs ?? [];
  const map = readJson(src.cronMap);
  const mapped = new Set(owner === OPS_OWNER ? [] : (map?.map?.[name] ?? []));
  for (const j of hermes) {
    const scriptPath = hermesScriptPath(j.script, src);
    const hit = mapped.has(j.id) || namesRepo(j.workdir ?? '', paths) || namesRepo(j.prompt ?? '', paths)
      || (scriptPath && (namesRepo(scriptPath, paths) || namesRepo(readText(scriptPath), paths)));
    if (!hit) continue;
    add({
      key: `hermes:${j.id}`,
      name: String(j.name ?? j.id).slice(0, 100),
      cadence: hermesCadence(j),
      runs: scriptPath ? shownPath(scriptPath, paths) : null,
      output: j.no_agent ? 'silent-ok' : 'report',
      report: { fields: [] },
      writes: [],
      status: j.enabled === false ? 'paused' : isOnce(j) ? 'one-shot' : 'active',
    });
  }
  // crontab and the cron.d folder
  let crontab = '';
  if (src.crontabFile) crontab = readText(src.crontabFile) ?? '';
  else {
    const r = run('crontab', ['-l'], { timeoutS: 20 });
    crontab = r.code === 0 ? r.stdout : '';
  }
  const cronEntries = parseCrontab(crontab).map((c) => ({ ...c, from: 'crontab' }));
  if (existsSync(src.cronD)) {
    for (const f of readdirSync(src.cronD).sort()) {
      if (f.startsWith('.')) continue;
      for (const c of parseCrontab(readText(join(src.cronD, f)), { userField: true })) cronEntries.push({ ...c, from: `cron.d/${f}` });
    }
  }
  // Key: crontab:<label or script name>. When two lines share that key (one script, different arguments), each
  // gets crontab:<script>#<first non-flag argument> (BRIEF-K2 item 5); `legacy` is the old shared key, which an
  // ops/jobs.json from before K2 may still list for one of them.
  const cronHits = [];
  for (const c of cronEntries) {
    const info = crontabInfo(c);
    const hit = namesRepo(c.command, paths) || (info.script && namesRepo(readText(info.script), paths));
    if (!hit) continue;
    const base = `crontab:${c.from === 'crontab' ? '' : `${c.from}#`}${info.label ?? (info.script ? basename(info.script) : 'line')}`;
    cronHits.push({ c, ...info, base });
  }
  const shared = new Set(cronHits.filter((h, i) => cronHits.findIndex((x) => x.base === h.base) !== i).map((h) => h.base));
  for (const { c, label, script, arg, base } of cronHits) {
    const split = shared.has(base) && !label && script;
    const key = split ? `${base}#${arg ?? 'no-arg'}` : base;
    const entry = { key, name: label ?? (script ? `${basename(script)}${split && arg ? ` ${arg}` : ''}` : 'crontab line'), cadence: c.cadence, runs: script ? shownPath(script, paths) : null, output: 'silent-ok', report: { fields: [] }, writes: [], status: 'active' };
    if (split) Object.defineProperty(entry, 'legacy', { value: base, enumerable: false });
    add(entry);
    if (isYearlyOneShot(c)) oneShots.push({ key, cadence: c.cadence });
  }
  // systemd
  if (existsSync(src.systemd)) {
    for (const unit of readdirSync(src.systemd).filter((u) => u.endsWith('.service')).sort()) {
      const text = readText(join(src.systemd, unit));
      if (!text) continue;
      const { exec, runs, runs_note: runsNote } = systemdRuns(text, paths);
      const hit = namesRepo(text, paths) || (exec && namesRepo(readText(exec), paths));
      if (!hit) continue;
      const limit = /^(?:TimeoutStartSec|RuntimeMaxSec)=(\S+)/m.exec(text)?.[1];
      const cadence = systemdCadence(src.systemd, unit, text);
      const entry = { key: `systemd:${unit}`, name: /^Description=(.*)$/m.exec(text)?.[1]?.slice(0, 100) ?? unit, cadence, ...(cadence.startsWith('service') ? { kind: 'service' } : {}), runs, ...(runsNote ? { runs_note: runsNote } : {}), output: 'silent-ok', report: { fields: [] }, writes: [], status: 'active' };
      if (limit && seconds(limit)) {
        entry.timeout_s = seconds(limit);
        entry.timeout_by = `systemd ${/^(TimeoutStartSec|RuntimeMaxSec)=/m.exec(text)[1]}`;
      }
      add(entry);
    }
  }
  // Worker crons in the repo
  for (const w of workerCrons(root)) {
    add({ key: `worker:${w.file}#${w.cron}`, name: `Worker cron ${w.cron}${w.env ? ` (env ${w.env})` : ''}`, cadence: w.cron, runs: w.main, contract: 'worker', output: 'silent-ok', report: { fields: [] }, writes: [], status: 'active' });
  }
  return { jobs, oneShots, live: jobs.filter((j) => j.status !== 'paused').map((j) => ({ key: j.key, name: j.name, ...(j.legacy ? { legacy: j.legacy } : {}) })) };
}

const realOr = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The extra repo folders: TRUST_EXTRA_REPOS (colon list), else the hub config checks.extra_repos, else none. */
export function extraRepos() {
  if (process.env.TRUST_EXTRA_REPOS) return process.env.TRUST_EXTRA_REPOS.split(':').filter(Boolean).map((path) => ({ name: null, path }));
  const cfg = readJson(hostPath('hub_config'));
  const extra = cfg?.checks?.extra_repos;
  if (!Array.isArray(extra)) return [];
  return extra.map((e) => (typeof e === 'string' ? { name: null, path: e } : { name: typeof e?.name === 'string' ? e.name : null, path: e?.path }))
    .filter((e) => typeof e.path === 'string' && e.path);
}

/**
 * BRIEF-K5 item 1: the job lists of the OTHER repos: <projects_dir>/<d>/ops/jobs.json (name <d>) and the extra repos
 * (name: the hub config name, else trust.json repo.name, else the folder name). The repo itself is skipped (its real
 * path, its main tree or worktrees, or its name). Returns { lists: [{ repo, file, keys }], broken: [{ repo, file,
 * error }] }: a file that does not parse, or has no jobs list, is broken, and none of its keys count as listed.
 */
export function otherLists(root, name, { projectsDir = hostPath('projects_dir') } = {}) {
  const self = new Set((root ? repoPaths(root, name) : []).map(realOr));
  const dirs = [];
  if (existsSync(projectsDir)) for (const d of readdirSync(projectsDir).sort()) dirs.push({ repo: d, dir: join(projectsDir, d) });
  for (const e of extraRepos()) {
    const trustName = readJson(join(e.path, 'tools/trust/trust.json'))?.repo?.name;
    dirs.push({ repo: e.name ?? (typeof trustName === 'string' && trustName ? trustName : basename(e.path.replace(/\/+$/, ''))), dir: e.path });
  }
  const lists = [];
  const broken = [];
  const seen = new Set();
  for (const { repo, dir } of dirs) {
    const file = join(dir, 'ops/jobs.json');
    if (!isFile(file)) continue;
    const real = realOr(dir);
    if (repo === name || self.has(real) || seen.has(real)) continue;
    seen.add(real);
    const text = readText(file);
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      broken.push({ repo, file, error: String(error.message).split('\n')[0] });
      continue;
    }
    if (!Array.isArray(data?.jobs)) {
      broken.push({ repo, file, error: 'no jobs list' });
      continue;
    }
    lists.push({ repo, file, keys: new Set(data.jobs.map((j) => j?.key).filter((k) => typeof k === 'string')) });
  }
  return { lists, broken };
}

/** The repos (names) whose list holds `key` (or the older shared crontab key `legacy`). */
export const listedBy = (others, key, legacy) => others.lists.filter((l) => l.keys.has(key) || (legacy && l.keys.has(legacy))).map((l) => l.repo);

/**
 * For the ops repo (OPS_OWNER): every enabled Hermes job that the cron map gives to no repo (owner ops), plus the crontab lines,
 * systemd units and Worker crons that name the repo (BRIEF-K5 item 1, B2 kit problem 2). The draft (lib/jobs.mjs)
 * leaves out a key that another repo lists; the jobs step says "listed by <repo>".
 */
export function scanOps(root = null) {
  const src = SRC();
  const map = readJson(src.cronMap);
  const mappedIds = new Set(Object.values(map?.map ?? {}).flat());
  const jobs = [];
  for (const j of readJson(src.hermesJobs)?.jobs ?? []) {
    if (j.enabled === false || mappedIds.has(j.id)) continue;
    const scriptPath = hermesScriptPath(j.script, src);
    jobs.push({ key: `hermes:${j.id}`, name: String(j.name ?? j.id).slice(0, 100), cadence: hermesCadence(j), runs: scriptPath, owner: 'ops', output: j.no_agent ? 'silent-ok' : 'report', report: { fields: [] }, writes: [], status: isOnce(j) ? 'one-shot' : 'active' });
  }
  let oneShots = [];
  if (root) {
    const live = scanLive(root, OPS_OWNER);
    for (const e of live.jobs.filter((x) => !x.key.startsWith('hermes:'))) {
      const x = { ...e, owner: 'ops' };
      if (e.legacy) Object.defineProperty(x, 'legacy', { value: e.legacy, enumerable: false }); // the older shared crontab key
      jobs.push(x);
    }
    oneShots = live.oneShots;
  }
  return Object.assign(jobs, { oneShots });
}

/** Shape check of ops/jobs.json. Returns a list of problems (strings). */
export function validateJobsFile(data, rel = 'ops/jobs.json') {
  const p = [];
  if (!data || typeof data !== 'object') return [`${rel} is not a JSON object`];
  if (data.schema !== SCHEMA) p.push(`${rel}: schema must be "${SCHEMA}"`);
  if (typeof data.owner !== 'string' || !data.owner) p.push(`${rel}: owner must be the repo name (or ${OPS_OWNER})`);
  if (!Array.isArray(data.jobs)) return [...p, `${rel}: jobs must be a list`];
  const seen = new Set();
  data.jobs.forEach((j, i) => {
    const at = `${rel} jobs[${i}]`;
    if (typeof j.key !== 'string' || !KEY_PREFIXES.some((k) => j.key.startsWith(k))) p.push(`${at}: key "${j.key}" has no known source prefix (${KEY_PREFIXES.join(' ')})`);
    if (seen.has(j.key)) p.push(`${at}: duplicate key "${j.key}"`);
    seen.add(j.key);
    if (typeof j.cadence !== 'string' || !j.cadence) p.push(`${at}: cadence must be a cron expression, "every <n>m" or "once <ISO>"`);
    if (j.runs !== null && j.runs !== undefined && typeof j.runs !== 'string') p.push(`${at}: runs must be a script path or null`);
    if (j.timeout_s !== undefined && j.timeout_s !== null && !(Number.isInteger(j.timeout_s) && j.timeout_s > 0)) p.push(`${at}: timeout_s must be a positive integer`);
    if (j.output !== undefined && !OUTPUTS.includes(j.output)) p.push(`${at}: output must be ${OUTPUTS.join(' or ')}`);
    if (j.writes !== undefined && !(Array.isArray(j.writes) && j.writes.every((w) => typeof w === 'string'))) p.push(`${at}: writes must be a list of tracked repo paths`);
    if (!STATUSES.includes(j.status)) p.push(`${at}: status must be ${STATUSES.join(', ')}`);
    if (j.kind !== undefined && !KINDS.includes(j.kind)) p.push(`${at}: kind must be "service" or "job" (default: "service" for a docker: key and for a systemd: key whose cadence starts with "service")`);
  });
  return p;
}

// Python standard library (3.14) top-level modules; names that start with "_" are also standard.
const STDLIB = new Set(`__future__ abc aifc annotationlib antigravity argparse array ast asyncio atexit audioop base64 bdb binascii bisect builtins bz2
cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall compression concurrent
configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime dbm decimal
difflib dis doctest email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch
fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac
html http idlelib imaplib imghdr importlib inspect io ipaddress itertools json keyword lib2to3 linecache
locale logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt multiprocessing
netrc nis nntplib nt ntpath nturl2path numbers opcode operator optparse os ossaudiodev pathlib pdb pickle
pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile
pyclbr pydoc pydoc_data pyexpat queue quopri random re readline reprlib resource rlcompleter runpy sched
secrets select selectors shelve shlex shutil signal site smtplib sndhdr socket socketserver spwd sqlite3
sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess sunau symtable
sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap this threading time timeit tkinter
token tokenize tomllib trace traceback tracemalloc tty turtle turtledemo types typing unicodedata unittest
urllib uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile
zipimport zlib zoneinfo`.split(/\s+/));

const lang = (file, text) => {
  if (/\.py$/.test(file) || /^#!.*python/.test(text)) return 'py';
  if (/\.(sh|bash)$/.test(file) || /^#!.*\b(ba|da|z)?sh\b/.test(text)) return 'sh';
  if (/\.(mjs|cjs|js|ts|mts)$/.test(file) || /^#!.*\b(node|tsx|deno|bun)\b/.test(text)) return 'node';
  return 'other';
};

const MARKER = /trust:\s*exit-checked\s+\S/;
const NET = {
  sh: /\b(curl|wget|ssh|scp|rsync|nc|ftp)\s|\bgit\s+(clone|fetch|pull|push)\b/,
  py: /\b(requests|httpx)\.(get|post|put|delete|head|patch|request)\(|urlopen\(|HTTPS?Connection\(|subprocess\.(run|call|check_output|check_call)\(/,
  node: /\bfetch\(|\b(execSync|spawnSync|execFileSync)\(/,
};
const COVERED = {
  sh: (l) => /\btimeout\s+(-\S+\s+)*\d/.test(l) || /\bcurl\b.*(--max-time|\s-m\s*\d)/.test(l),
  py: (ls) => /timeout\s*=/.test(ls),
  node: (ls) => /AbortSignal\.timeout|signal\s*:|timeout\s*:/.test(ls),
};

/** Check one entry against the job contract. Returns [{ file, line, message }]. */
export function checkEntry(entry, root, { paths = [root] } = {}) {
  const found = [];
  const label = entry.key;
  const out = { push: (f) => found.push({ ...f, key: label }) };
  const service = isService(entry);
  if (service && entry.status !== 'paused') {
    if (!entry.runs) out.push({ file: 'ops/jobs.json', line: 0, message: `${label}: a service needs runs (the script or binary that the container or unit starts)` });
    if (!RESTART.test(String(entry.cadence ?? ''))) out.push({ file: 'ops/jobs.json', line: 0, message: `${label}: a service needs a restart policy in cadence (for example "service (docker compose restart: unless-stopped)" or "service (Restart=always)"), else a crash stops it for good` });
  }
  if (!entry.runs) return found; // an agent (prompt) job: no script to check
  const abs = isAbsolute(entry.runs) ? entry.runs : join(root, entry.runs);
  const shown = shownPath(abs, paths);
  const text = readText(abs);
  if (text === null) {
    // A file that exists but is not a text script (a 100 MB node binary) is not missing; it has nothing to check.
    if (isFile(abs)) return found;
    out.push({ file: 'ops/jobs.json', line: 0, message: `${label}: runs ${entry.runs}, which does not exist: restore the script or fix the entry (a job that calls a missing file fails every run)` });
    return found;
  }
  if (entry.status === 'paused') return found;
  const lines = text.split('\n');
  const kind = lang(abs, text);
  const marker = MARKER.test(text);
  // pinned: nothing installed or fetched unpinned at run time
  lines.forEach((l, i) => {
    const t = l.trim();
    if (t.startsWith('#') || t.startsWith('//')) return;
    if (/\bpip3?\s+install\b|\bnpm\s+(install|i|ci)\b|\bpnpm\s+(install|add)\b|\byarn\s+add\b/.test(t)) out.push({ file: shown, line: i + 1, message: `installs packages at run time: install once at deploy, with pinned versions` });
    if (/\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(t)) out.push({ file: shown, line: i + 1, message: `pipes a download into a shell at run time: vendor or pin the script` });
    if (/@latest\b/.test(t)) out.push({ file: shown, line: i + 1, message: `uses @latest: pin the version` });
    else if (/\bnpx\s+(?:-\S+\s+)*[@\w][\w./-]*(?:\s|$)/.test(withoutEchoText(t)) && !/\bnpx\s+(?:-\S+\s+)*[@\w][\w./-]*@\d/.test(t)) out.push({ file: shown, line: i + 1, message: `npx with no version: pin it (npx <tool>@<version>)` });
  });
  // Python imports: standard library and the script's own folder only, unless a pinned interpreter is named (a
  // service runs in its container or unit, with its own interpreter: no host interpreter check)
  if (kind === 'py' && !service) {
    const pinnedEnv = entry.interpreter && existsSync(entry.interpreter) && entry.requirements && (() => {
      const req = readText(isAbsolute(entry.requirements) ? entry.requirements : join(root, entry.requirements));
      const reqLines = (req ?? '').split('\n').map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
      return req !== null && reqLines.length > 0 && reqLines.every((x) => x.includes('=='));
    })();
    if (!pinnedEnv) {
      const dir = dirname(abs);
      lines.forEach((l, i) => {
        const m = /^\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+(?:\s*,\s*[\w.]+)*))/.exec(l);
        if (!m) return;
        const mods = m[1] ? [m[1]] : m[2].split(',').map((x) => x.trim().split(/\s+/)[0]);
        for (const mod of mods) {
          const top = mod.split('.')[0];
          if (!top || STDLIB.has(top) || top.startsWith('_')) continue;
          if (existsSync(join(dir, `${top}.py`)) || existsSync(join(dir, top))) continue;
          out.push({ file: shown, line: i + 1, message: `imports ${top}, which is not in the standard library or the script's folder: use the standard library, or name a pinned interpreter (entry.interpreter) and a requirements file with == pins (entry.requirements)` });
        }
      });
    }
  }
  // time limit
  if (NET[kind] && entry.contract !== 'worker' && !service && !(entry.timeout_s && entry.timeout_by)) {
    lines.forEach((l, i) => {
      if (l.trim().startsWith('#') || l.trim().startsWith('//') || !NET[kind].test(l)) return;
      const ctx = lines.slice(i, i + 4).join('\n');
      const ok = kind === 'sh' ? COVERED.sh(l) : COVERED[kind](ctx);
      if (!ok) out.push({ file: shown, line: i + 1, message: `network call with no time limit: wrap it (timeout <s> ..., timeout=, AbortSignal.timeout) or set timeout_s and timeout_by (the launcher that enforces it) in ops/jobs.json` });
    });
  }
  // exits non-zero on failure (BRIEF-K6 item 2: a finding names a real fault only)
  if (!marker && entry.contract !== 'worker' && !service) {
    if (kind === 'sh') {
      const why = shellExitFault(text);
      if (why) out.push({ file: shown, line: why.line, message: why.message });
    }
    // An uncaught exception already exits 1: no `__main__` with sys.exit is a finding only with a broad handler that
    // swallows the failure (at module level or in a main function), named by its line.
    if (kind === 'py' && !(/if\s+__name__\s*==\s*["']__main__["']\s*:/.test(text) && /sys\.exit\(|raise\s+SystemExit\(/.test(text))) {
      const sw = pythonSwallows(text);
      if (sw.length) {
        const more = sw.length > 1 ? ` (also lines ${sw.slice(1).map((h) => h.line).join(', ')})` : '';
        out.push({ file: shown, line: sw[0].line, message: `broad "${sw[0].text}" handler${more} does not raise, exit non-zero or set the exit code, and there is no if __name__ == "__main__": with sys.exit(...): the job exits 0 after an error: re-raise, exit non-zero, or add the marker "trust: exit-checked <reason>"` });
      }
      const lost = sw.length ? [] : pythonLostReturn(text);
      if (lost.length) out.push({ file: shown, line: lost[0].line, message: `${lost[0].name}() returns ${lost[0].value}, but no sys.exit(${lost[0].name}()) reads it: the job exits 0 after this failure: use sys.exit(${lost[0].name}()), or add the marker "trust: exit-checked <reason>"` });
    }
    if (kind === 'node' && !/process\.exitCode\s*=|process\.exit\(\s*[1-9a-zA-Z]/.test(text)) {
      out.push({ file: shown, line: 1, message: `no process.exitCode or process.exit(1) path: the job must exit non-zero on failure` });
    }
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// Exit-code rules (BRIEF-K6 item 2). A finding must name a real fault: a script that can end with exit 0 after a
// failed step. Text rules only (Node built-ins): no shell or Python is run.

/** Quote-aware scan: the text without a trailing comment (a # at the start of a word, outside quotes). */
function shCode(line) {
  let q = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (q) {
      if (c === '\\' && q === '"') i += 1;
      else if (c === q) q = null;
    } else if (c === '\\') i += 1;
    else if (c === '"' || c === "'") q = c;
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/** Split one code line into statements at ; outside quotes and ( ) (not ;;). */
function shSplit(code) {
  const out = [];
  let q = null;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < code.length; i += 1) {
    const c = code[i];
    if (q) {
      if (c === '\\' && q === '"') i += 1;
      else if (c === q) q = null;
      continue;
    }
    if (c === '\\') i += 1;
    else if (c === '"' || c === "'" || c === '`') q = c;
    else if (c === '(') depth += 1;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ';' && depth === 0) {
      if (code[i + 1] === ';') {
        i += 1;
        continue;
      }
      out.push(code.slice(start, i));
      start = i + 1;
    }
  }
  out.push(code.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

/** The change of { } depth in a code line (quotes and ${...} left out). */
function braceDelta(code) {
  let d = 0;
  let q = null;
  let param = 0;
  for (let i = 0; i < code.length; i += 1) {
    const c = code[i];
    if (q) {
      if (c === '\\' && q === '"') i += 1;
      else if (c === q) q = null;
      else if (q === '"' && c === '$' && code[i + 1] === '{') {
        param += 1;
        i += 1;
      } else if (q === '"' && c === '}' && param > 0) param -= 1;
    } else if (c === '\\') i += 1;
    else if (c === '"' || c === "'") q = c;
    else if (c === '$' && code[i + 1] === '{') {
      param += 1;
      i += 1;
    } else if (c === '}' && param > 0) param -= 1;
    else if (c === '{') d += 1;
    else if (c === '}') d -= 1;
  }
  return d;
}

const FUNC_DEF = /^(?:function\s+[\w.:-]+(?:\s*\(\s*\))?|[\w.:-]+\s*\(\s*\))\s*(\{.*)?$/;

/**
 * The top-level statements of a shell script: [{ line, text }]. Comments, blank lines, heredoc bodies and function
 * bodies are left out; a line that ends in a backslash joins the next one.
 */
export function shStatements(text) {
  const lines = String(text).split('\n');
  const out = [];
  let heredoc = null;
  let fnDepth = 0;
  let fnOpen = false; // a definition line whose { is on the next line
  for (let i = 0; i < lines.length; i += 1) {
    const at = i + 1;
    let raw = lines[i];
    if (heredoc) {
      if ((heredoc.dash ? raw.trim() : raw) === heredoc.word) heredoc = null;
      continue;
    }
    while (/\\$/.test(raw) && i + 1 < lines.length) {
      i += 1;
      raw = `${raw.slice(0, -1)} ${lines[i]}`;
    }
    const code = shCode(raw).trim();
    const hd = /<<(-?)\s*(['"]?)([\w.-]+)\2/.exec(code);
    if (hd) heredoc = { dash: hd[1] === '-', word: hd[3] };
    if (!code) continue;
    if (fnDepth > 0 || fnOpen) {
      if (fnOpen && code.startsWith('{')) fnOpen = false;
      fnDepth += braceDelta(code);
      if (fnDepth < 0) fnDepth = 0;
      continue;
    }
    const fn = FUNC_DEF.exec(code);
    if (fn) {
      if (fn[1]) fnDepth = Math.max(0, braceDelta(code));
      else fnOpen = true;
      continue;
    }
    for (const s of shSplit(code)) out.push({ line: at, text: s });
  }
  return out;
}

/** The first word of a statement and the rest, quote-aware ($( ) and quotes stay in one word). */
function firstWord(s) {
  let q = null;
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (q) {
      if (c === '\\' && q === '"') i += 1;
      else if (c === q) q = null;
    } else if (c === '\\') i += 1;
    else if (c === '"' || c === "'" || c === '`') q = c;
    else if (c === '(') depth += 1;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (/\s/.test(c) && depth === 0) return [s.slice(0, i), s.slice(i).trim()];
  }
  return [s, ''];
}

const ASSIGN = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/;
const DECLARE = /^(export|readonly|declare|typeset|local)\b/;
/** A statement that only sets variables (no command runs after the assignments). */
export function isAssignment(s) {
  if (DECLARE.test(s)) return true;
  let rest = s;
  let n = 0;
  while (rest && ASSIGN.test(rest)) {
    [, rest] = firstWord(rest);
    n += 1;
  }
  return n > 0 && rest === '';
}

const setTokens = (s) => (/^set\s/.test(s) ? s.split(/\s+/).slice(1) : null);
/** set -e, set -euo pipefail, set -o errexit (any order of options). */
export function isSetE(s) {
  const tok = setTokens(s);
  if (!tok) return false;
  return tok.some((x, i) => /^-[a-zA-Z]*e[a-zA-Z]*$/.test(x) || (x === '-o' && tok[i + 1] === 'errexit'));
}

/** Is errexit off for the last part of the script: the last top-level switch is `set +e` (or `set +o errexit`)? */
function offAtEnd(st) {
  const off = (s) => {
    const tok = setTokens(s) ?? [];
    return tok.some((x, i) => /^\+[a-zA-Z]*e[a-zA-Z]*$/.test(x) || (x === '+o' && tok[i + 1] === 'errexit'));
  };
  const last = st.filter((s) => isSetE(s.text) || off(s.text)).at(-1);
  return Boolean(last && off(last.text));
}

/** `exec <cmd>` (also after `cd <dir> &&`): the job's exit code is the command's. `exec >log` runs no command. */
function execsCommand(s) {
  const last = s.split('&&').at(-1).trim();
  if (!/^exec\s/.test(last)) return false;
  let [, r] = firstWord(last);
  // skip redirections: exec >log 2>&1, exec 9>"$LOCK", exec > >(tee log)
  for (let m = /^(\d*(?:>>|<<|<>|>&|<&|>|<)|&>>?)\s*/.exec(r); r && m; m = /^(\d*(?:>>|<<|<>|>&|<&|>|<)|&>>?)\s*/.exec(r)) {
    r = r.slice(m[0].length);
    [, r] = firstWord(r);
  }
  return r !== '';
}

const NOT_MAIN = /^(echo|printf|:|true|false|fi|done|esac|then|else|do|\}|\)|set|shift|cd|trap|sleep|wait)(\s|$)/;
/** The statement before `<var>=$?` is the job's main command: a command (or an assignment with $( ) or backticks). */
function isMainCommand(s) {
  if (!s) return false;
  if (isAssignment(s)) return /\$\(|`/.test(s) && !DECLARE.test(s);
  return !NOT_MAIN.test(s);
}

/**
 * Shell: a finding unless (a) `set -e` (or -euo pipefail, -o errexit) comes before the first top-level command that is
 * not an assignment or a `set` line, at any line number, and no later `set +e` stays on to the end (an -e in the
 * shebang does not count: `bash <file>` does not read it), (b) the last top-level command is
 * `exec <cmd>`, or (c) the script ends `exit $<var>` and `<var>=$?` came straight after the main command.
 * Returns null, or { line, message }.
 */
export function shellExitFault(text) {
  const st = shStatements(text);
  const stays = !offAtEnd(st);
  let firstCmd = null;
  for (const s of st) {
    if (isSetE(s.text) && stays) return null;
    if (isAssignment(s.text) || setTokens(s.text)) continue;
    firstCmd = s;
    break;
  }
  const last = st.at(-1);
  if (last && execsCommand(last.text)) return null;
  const ex = last && /^exit\s+"?\$\{?([A-Za-z_]\w*)\}?"?$/.exec(last.text);
  if (ex) {
    const v = ex[1];
    const at = st.findLastIndex((s, i) => i < st.length - 1 && new RegExp(`^(?:local\\s+)?${v}=`).test(s.text));
    if (at > 0 && new RegExp(`^${v}="?\\$\\?"?$`).test(st[at].text) && isMainCommand(st[at - 1].text)) return null;
  }
  return {
    line: firstCmd?.line ?? 1,
    message: `no "set -e" before the first command${firstCmd ? ` (line ${firstCmd.line})` : ''}${stays ? '' : ' that stays on (the last switch is "set +e")'}, no final "exec <cmd>" and no "exit $<rc>" with <rc>=$? straight after the main command: a failed command must fail the job (or add the marker "trust: exit-checked <reason>")`,
  };
}

const indentOf = (l) => /^[ \t]*/.exec(l)[0].replace(/\t/g, '        ').length;
const SUPPRESS = /^\s*(?:async\s+)?with\s+(?:contextlib\.)?suppress\([^)]*\b(?:Exception|BaseException)\b[^)]*\)\s*:/;
const BROAD = /^\s*except\s*(:|\(?\s*(?:[\w.]+\s*,\s*)*(?:Exception|BaseException)\b[^:]*:)/;
const NONZERO = String.raw`\(\s*(?!0\s*\)|\)|None\s*\)|False\s*\))`;
const EXITS = new RegExp(String.raw`(?:^|[:;])\s*raise\b|\bsys\.exit${NONZERO}|\bos\._exit${NONZERO}|(?:^|[^.\w])exit${NONZERO}|\bSystemExit${NONZERO}`);
const TRIPLE = /"""|'''/;

/** The scope of each Python line, and the main functions of the script. */
function pyScopes(text) {
  const lines = String(text).split('\n');
  const owner = []; // each line's innermost def or class (null at module level)
  const stack = [];
  let inString = null;
  for (const l of lines) {
    if (inString) {
      owner.push(stack.at(-1) ?? null);
      if (l.includes(inString)) inString = null;
      continue;
    }
    const tq = TRIPLE.exec(l);
    if (tq && l.split(tq[0]).length % 2 === 0) inString = tq[0];
    if (!l.trim() || l.trim().startsWith('#')) {
      owner.push(stack.at(-1) ?? null);
      continue;
    }
    const ind = indentOf(l);
    while (stack.length && ind <= stack.at(-1).indent) stack.pop();
    owner.push(stack.at(-1) ?? null);
    const d = /^\s*(?:async\s+)?(def|class)\s+(\w+)/.exec(l);
    if (d) stack.push({ indent: ind, name: d[2], kind: d[1], top: stack.length === 0 });
  }
  const defs = new Set(lines.map((l) => /^(?:async\s+)?def\s+(\w+)/.exec(l)?.[1]).filter(Boolean));
  // The main functions: the functions that the `__main__` block calls; with no such block, the functions that a
  // module-level statement calls (`main()`, `sys.exit(main())`; not `X = load()`, a helper that sets a constant).
  const mains = new Set();
  const guard = lines.findIndex((l) => /^if\s+__name__\s*==\s*["']__main__["']\s*:/.test(l));
  lines.forEach((l, i) => {
    if (owner[i] !== null || !l.trim() || /^\s*(def|class|@|#)/.test(l)) return;
    if (guard >= 0 ? i <= guard || (indentOf(l) === 0) : indentOf(l) !== 0 || /^[\w.\[\], ]+\s*[+\-*|]?=(?!=)/.test(l)) return;
    for (const m of l.matchAll(/\b(\w+)\s*\(/g)) if (defs.has(m[1])) mains.add(m[1]);
  });
  const inMain = (o) => o !== null && o.kind === 'def' && o.top && mains.has(o.name);
  // A main function's return value is the exit code only when sys.exit(...) or SystemExit(...) wraps its call.
  const reaches = (name) => new RegExp(`\\b(?:sys\\.exit|SystemExit|os\\._exit)\\(\\s*${name}\\(`).test(text);
  return { lines, owner, inMain, reaches };
}

/**
 * Python: a main function returns a failure number (`return 1`), but no sys.exit(...) or SystemExit(...) wraps its call:
 * the job exits 0. Returns [{ line, name, value }].
 */
export function pythonLostReturn(text) {
  const { lines, owner, inMain, reaches } = pyScopes(text);
  const found = [];
  lines.forEach((l, i) => {
    const m = /^\s+return\s+(-?[1-9]\d*)\s*(?:#.*)?$/.exec(l);
    if (m && inMain(owner[i]) && !reaches(owner[i].name)) found.push({ line: i + 1, name: owner[i].name, value: m[1] });
  });
  return found;
}

/**
 * Python: an uncaught exception already exits 1. A finding only where a broad handler (`except:`, `except Exception`,
 * `except BaseException`) at module level or in a main function (a function that the module level or the `__main__`
 * block calls) does not raise, exit non-zero or set the exit code (assign a name that `sys.exit(...)`,
 * `SystemExit(...)` or the main function's `return` reads, or return a value from the main function). Returns
 * [{ line, text }] (the handler lines).
 */
export function pythonSwallows(text) {
  const { lines, owner, inMain, reaches } = pyScopes(text);
  // Names that decide the exit code: read by sys.exit(...), SystemExit(...), os._exit(...), exit(...) or a main return.
  const exitNames = new Set();
  lines.forEach((l, i) => {
    const m = /\b(?:sys\.exit|SystemExit|os\._exit|exit)\((.*)\)/.exec(l) ?? (inMain(owner[i]) && reaches(owner[i].name) ? /^\s*return\s+(.+)$/.exec(l) : null);
    if (m) for (const n of m[1].matchAll(/\b[A-Za-z_]\w*\b/g)) exitNames.add(n[0]);
  });
  const setsExit = (b) => {
    const a = /^\s*([A-Za-z_]\w*)\s*(?:\+=|-=|\|=|=(?!=)|\.(?:append|add|extend)\()/.exec(b);
    return Boolean(a && exitNames.has(a[1]));
  };
  const found = [];
  lines.forEach((l, i) => {
    if (SUPPRESS.test(l) && (owner[i] === null || inMain(owner[i]))) {
      found.push({ line: i + 1, text: l.trim().replace(/\s*#.*$/, '') });
      return;
    }
    if (!BROAD.test(l) || !(owner[i] === null || inMain(owner[i]))) return;
    const ind = indentOf(l);
    const body = [];
    const inline = /:\s*([^#\s].*)$/.exec(l.replace(/\s#.*$/, ''));
    if (inline) body.push(inline[1]);
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j].trim() || lines[j].trim().startsWith('#')) continue;
      if (indentOf(lines[j]) <= ind) break;
      body.push(lines[j].replace(/\s#.*$/, ''));
    }
    const returns = inMain(owner[i]) && reaches(owner[i].name) && body.some((b) => /^\s*return\s+(?!0\s*$|None\s*$|False\s*$)\S/.test(b));
    if (body.some((b) => EXITS.test(b) || setsExit(b)) || returns) return;
    found.push({ line: i + 1, text: l.trim().replace(/\s*#.*$/, '') });
  });
  return found;
}
