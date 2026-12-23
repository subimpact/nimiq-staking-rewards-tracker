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
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { hostPath, parseJsonc, run, withoutEchoText } from './lib.mjs';

export const SCHEMA = 'trust-jobs/v1';
export const KEY_PREFIXES = ['hermes:', 'crontab:', 'systemd:', 'worker:', 'docker:', 'n8n:', 'hostinger:'];
const STATUSES = ['active', 'paused', 'one-shot'];
const OUTPUTS = ['silent-ok', 'report'];
const KINDS = ['service', 'job', 'deploy'];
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
  // BRIEF-K7 item 6: a launcher (cronwrap.py run ... -- '<command>') is not the job: only its command names a repo.
  const launcher = /cronwrap\.py\s+run\b/.test(c.command) && c.command.includes(' -- ');
  return { label, script, arg, names: launcher ? cmd : c.command };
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
export function scanLive(root, name, { owner = name, all = false } = {}) {
  const src = SRC();
  const paths = repoPaths(root, name);
  const jobs = [];
  const oneShots = [];
  const left = []; // BRIEF-K11 item 1 (all mode): units of our own that are no job (a boot unit), with the reason
  const add = (e, hint = null) => {
    if (jobs.some((j) => j.key === e.key)) return;
    if (hint) Object.defineProperty(e, 'hint', { value: hint, enumerable: false });
    jobs.push(e);
  };
  // BRIEF-K11 item 1: in all mode (the ops repo) every cron.d file and systemd unit of our own counts, not only the
  // ones that name the repo. "Our own" by rule: not a file that a distribution package owns (dpkg -S), not a snap
  // unit, not a link into /usr/lib or /lib (a packaged unit) or to /dev/null (masked).
  const own = all ? ownFiles(src) : null;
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
      const mine = Boolean(own?.cronD.has(f));
      for (const c of parseCrontab(readText(join(src.cronD, f)), { userField: true })) cronEntries.push({ ...c, from: `cron.d/${f}`, file: join(src.cronD, f), mine });
    }
  }
  // K11 review 1: a script of our own in cron.hourly, cron.daily, cron.weekly or cron.monthly (run-parts) is a job too
  for (const p of own?.periodic ?? []) add({ key: `crontab:cron.${p.period}/${p.name}`, name: p.name, cadence: `@${p.period}`, runs: p.path, output: 'silent-ok', report: { fields: [] }, writes: [], status: 'active' }, `it runs ${p.path}`);
  // Key: crontab:<label or script name>. When two lines share that key (one script, different arguments), each
  // gets crontab:<script>#<first non-flag argument> (BRIEF-K2 item 5); `legacy` is the old shared key, which an
  // ops/jobs.json from before K2 may still list for one of them.
  const cronHits = [];
  for (const c of cronEntries) {
    const info = crontabInfo(c);
    const hit = (all && (c.from === 'crontab' || c.mine)) || namesRepo(info.names, paths) || (info.script && namesRepo(readText(info.script), paths));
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
    add(entry, `it runs ${script ?? 'a command with no script path'}${c.file ? ` (${c.file})` : ' (crontab)'}`);
    if (isYearlyOneShot(c)) oneShots.push({ key, cadence: c.cadence });
  }
  // systemd
  if (existsSync(src.systemd)) {
    for (const unit of readdirSync(src.systemd).filter((u) => u.endsWith('.service')).sort()) {
      const text = readText(join(src.systemd, unit));
      if (!text) continue;
      const { exec, runs, runs_note: runsNote } = systemdRuns(text, paths);
      let hit = namesRepo(text, paths) || (exec && namesRepo(readText(exec), paths));
      if (!hit && own?.units.has(unit)) {
        // a live job: the unit is enabled, or an enabled timer, path or socket unit starts it (K11 review 2: also one with
        // another name, Unit=); a unit with no such starter must run until it is stopped
        const started = own.starts.has(unit);
        if (!own.enabled.has(unit) && !started) continue;
        if (!started && !isFile(join(src.systemd, unit.replace(/\.service$/, '.timer'))) && /^Type=oneshot\s*$/m.test(text)) {
          left.push({ key: `systemd:${unit}`, why: 'a boot unit (Type=oneshot, no timer): it is no job and no service' });
          continue;
        }
        hit = true;
      }
      if (!hit) continue;
      const limit = /^(?:TimeoutStartSec|RuntimeMaxSec)=(\S+)/m.exec(text)?.[1];
      const cadence = systemdCadence(src.systemd, unit, text);
      const entry = { key: `systemd:${unit}`, name: /^Description=(.*)$/m.exec(text)?.[1]?.slice(0, 100) ?? unit, cadence, ...(cadence.startsWith('service') ? { kind: 'service' } : {}), runs, ...(runsNote ? { runs_note: runsNote } : {}), output: 'silent-ok', report: { fields: [] }, writes: [], status: 'active' };
      if (limit && seconds(limit)) {
        entry.timeout_s = seconds(limit);
        entry.timeout_by = `systemd ${/^(TimeoutStartSec|RuntimeMaxSec)=/m.exec(text)[1]}`;
      }
      add(entry, `it runs ${runs ?? exec ?? 'no ExecStart'} (${join(src.systemd, unit)})`);
    }
  }
  // Worker crons in the repo
  for (const w of workerCrons(root)) {
    add({ key: `worker:${w.file}#${w.cron}`, name: `Worker cron ${w.cron}${w.env ? ` (env ${w.env})` : ''}`, cadence: w.cron, runs: w.main, contract: 'worker', output: 'silent-ok', report: { fields: [] }, writes: [], status: 'active' });
  }
  return { jobs, oneShots, left, noDpkg: own?.noDpkg ?? null, live: jobs.filter((j) => j.status !== 'paused').map((j) => ({ key: j.key, name: j.name, ...(j.legacy ? { legacy: j.legacy } : {}) })) };
}

/**
 * BRIEF-K11 item 1: the files of a distribution package. One `dpkg -S <path>...` call (env TRUST_DPKG names the binary;
 * its output lines are `<pkg>[, <pkg>]: <path>`). Returns { owned: Set of paths, noDpkg: null or the binary that is
 * missing }.
 */
export function packageFiles(list) {
  const bin = process.env.TRUST_DPKG || 'dpkg';
  if (!list.length) return { owned: new Set(), noDpkg: null };
  const r = run(bin, ['-S', ...list], { timeoutS: 120 });
  if (r.error || r.code === null) return { owned: new Set(), noDpkg: bin };
  const owned = new Set();
  for (const line of r.stdout.split('\n')) {
    const m = /^([^\s:][^:]*): (\/.+)$/.exec(line);
    if (m && !line.startsWith('diversion ')) owned.add(m[2]);
  }
  return { owned, noDpkg: null };
}

const PACKAGE_LINK = /^\/(?:usr\/)?lib\//;
const linkTarget = (p) => {
  try {
    return lstatSync(p).isSymbolicLink() ? resolve(dirname(p), readlinkSync(p)) : null;
  } catch {
    return null;
  }
};

/**
 * BRIEF-K11 item 1: the cron.d files and systemd units of our own (by rule, not by name), and the enabled units (a
 * link in a *.wants or *.requires folder of the systemd folder; read only, no systemctl).
 */
function ownFiles(src) {
  const units = [];
  const cronFiles = [];
  if (existsSync(src.systemd)) {
    for (const u of readdirSync(src.systemd).filter((x) => x.endsWith('.service')).sort()) {
      if (u.startsWith('snap.') || u.includes('@.')) continue; // a snap unit; a template has no instance of its own
      const target = linkTarget(join(src.systemd, u));
      if (target && (target === '/dev/null' || PACKAGE_LINK.test(target))) continue;
      units.push(u);
    }
  }
  if (existsSync(src.cronD)) for (const f of readdirSync(src.cronD).sort()) if (!f.startsWith('.')) cronFiles.push(f);
  // run-parts runs the executable files whose name holds only letters, digits, _ and -
  const periodic = [];
  for (const period of ['hourly', 'daily', 'weekly', 'monthly']) {
    const dir = join(dirname(src.cronD), `cron.${period}`);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (/^[\w-]+$/.test(name) && isFile(path) && statSync(path).mode & 0o111) periodic.push({ period, name, path });
    }
  }
  const pkg = packageFiles([...units.map((u) => join(src.systemd, u)), ...cronFiles.map((f) => join(src.cronD, f)), ...periodic.map((p) => p.path)]);
  const enabled = new Set();
  if (existsSync(src.systemd)) {
    for (const d of readdirSync(src.systemd).filter((x) => /\.(wants|requires)$/.test(x))) {
      try {
        for (const u of readdirSync(join(src.systemd, d))) enabled.add(u);
      } catch {
        // not a folder
      }
    }
  }
  const starts = new Set(); // the services that an enabled timer, path or socket unit starts
  for (const u of enabled) {
    if (!/\.(timer|path|socket)$/.test(u)) continue;
    starts.add(/^(?:Unit|Service)=(\S+)/m.exec(readText(join(src.systemd, u)) ?? '')?.[1] ?? u.replace(/\.\w+$/, '.service'));
  }
  return {
    starts,
    periodic: periodic.filter((p) => !pkg.owned.has(p.path)),
    units: new Set(units.filter((u) => !pkg.owned.has(join(src.systemd, u)))),
    cronD: new Set(cronFiles.filter((f) => !pkg.owned.has(join(src.cronD, f)))),
    enabled,
    noDpkg: pkg.noDpkg,
  };
}

/**
 * BRIEF-K7 item 7: a repo whose tree is the live script folder (trust.json jobs.live_root, for example the folder
 * that the scheduler runs). In a worktree or a clone of it, an entry that names the live path is read from THIS tree,
 * so a branch proves its own fix. A file that this tree does not hold is read from the live path (as before).
 */
export function treeFile(abs, root, liveRoot) {
  const live = typeof liveRoot === 'string' && isAbsolute(liveRoot) ? liveRoot.replace(/\/+$/, '') : '';
  if (!live || !abs.startsWith(`${live}/`) || realOr(root) === realOr(live)) return abs;
  const mine = join(root, abs.slice(live.length + 1));
  return existsSync(mine) ? mine : abs;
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
    // A clone of this same repo (trust.json repo.name is this name, for example a deploy clone in the projects folder)
    // is no other owner.
    if (name && readJson(join(dir, 'tools/trust/trust.json'))?.repo?.name === name) continue;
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
 * For the ops repo (OPS_OWNER), BRIEF-K11 item 1: EVERY live job of the host, so that a job that no list holds is a
 * finding here: each enabled Hermes job (also one that the cron map gives to a repo: the map is only a hint, kept in
 * owner_hint), each crontab line, each line of an own file of the cron.d folder, and each own systemd timer job and long-running
 * service (all mode of scanLive), plus the Worker crons of the repo. The draft (lib/jobs.mjs) leaves out a key that
 * another repo lists; the jobs step says "listed by <repo>". Each entry has a non-enumerable `hint` (the map repo or
 * the path) for the finding text.
 */
export function scanOps(root = null) {
  const src = SRC();
  const map = readJson(src.cronMap);
  const mapRepo = new Map();
  for (const [repo, ids] of Object.entries(map?.map ?? {})) for (const id of Array.isArray(ids) ? ids : []) if (!mapRepo.has(id)) mapRepo.set(id, repo);
  const jobs = [];
  for (const j of readJson(src.hermesJobs)?.jobs ?? []) {
    if (j.enabled === false) continue;
    const scriptPath = hermesScriptPath(j.script, src);
    const mapped = mapRepo.get(j.id);
    const e = { key: `hermes:${j.id}`, name: String(j.name ?? j.id).slice(0, 100), cadence: hermesCadence(j), runs: scriptPath, owner: 'ops', ...(mapped ? { owner_hint: `the cron map gives it to ${mapped}` } : {}), output: j.no_agent ? 'silent-ok' : 'report', report: { fields: [] }, writes: [], status: isOnce(j) ? 'one-shot' : 'active' };
    Object.defineProperty(e, 'hint', { value: mapped ? `the cron map gives it to ${mapped}` : scriptPath ? `it runs ${scriptPath}` : 'a Hermes job with no script (an agent prompt)', enumerable: false });
    jobs.push(e);
  }
  let oneShots = [];
  let left = [];
  let noDpkg = null;
  if (root) {
    const live = scanLive(root, OPS_OWNER, { all: true });
    for (const e of live.jobs.filter((x) => !x.key.startsWith('hermes:') && x.status !== 'paused')) {
      const x = { ...e, owner: 'ops' };
      if (e.legacy) Object.defineProperty(x, 'legacy', { value: e.legacy, enumerable: false }); // the older shared crontab key
      Object.defineProperty(x, 'hint', { value: e.hint ?? (e.runs ? `it runs ${e.runs}` : null), enumerable: false });
      jobs.push(x);
    }
    oneShots = live.oneShots;
    left = live.left;
    noDpkg = live.noDpkg;
  }
  return Object.assign(jobs, { oneShots, left, noDpkg });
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
    if (j.kind !== undefined && !KINDS.includes(j.kind)) p.push(`${at}: kind must be "service", "job" or "deploy" (default: "service" for a docker: key and for a systemd: key whose cadence starts with "service")`);
    if (j.module_dirs !== undefined && !(Array.isArray(j.module_dirs) && j.module_dirs.every((d) => typeof d === 'string' && isAbsolute(d)))) p.push(`${at}: module_dirs must be a list of absolute folders`);
    if (j.installs_note !== undefined && !installsNote(j)) p.push(`${at}: installs_note must say in 10 or more characters why the job installs a package at run time, and how the version is checked`);
    if (j.writes_note !== undefined && typeof j.writes_note !== 'string') p.push(`${at}: writes_note must be a text (what the job publishes)`);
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

/**
 * BRIEF-K7 item 2: a package install at run time. A lock-file install (npm ci, pnpm install --frozen-lockfile, and
 * pip install with == pins or a -r file with == pins and hashes) is right in a deploy job (kind "deploy"); npm
 * install, npm i, pnpm add, yarn add and an unpinned pip install are findings for every kind. `code` is a script line
 * (in a shell script: without its message text). Returns null or the message.
 */
export function installFault(code, { deploy = false, dirs = [] } = {}) {
  const RUNTIME = 'installs packages at run time: install once at deploy, with pinned versions';
  const LOCK = ' (a deploy job that installs from its lock file: set "kind": "deploy" in ops/jobs.json; only npm ci, pnpm install --frozen-lockfile and a pinned pip install count)';
  if (/\bnpm\s+(install|i|add)\b/.test(code) || /\bpnpm\s+add\b/.test(code) || /\byarn\s+add\b/.test(code)) return RUNTIME;
  if (/\bnpm\s+ci\b/.test(code)) return deploy ? null : `${RUNTIME}${LOCK}`;
  if (/\bpnpm\s+(install|i)\b/.test(code)) return deploy && /\s--frozen-lockfile\b/.test(code) ? null : `${RUNTIME}${LOCK}`;
  const pip = /\bpip3?\s+install\b(.*)$/.exec(code);
  if (pip) return deploy && pinnedPip(pip[1], dirs) ? null : `${RUNTIME}${LOCK}`;
  return null;
}

/** pip install arguments: every package has ==, every -r file has only == pins with --hash, and at least one of them. */
function pinnedPip(args, dirs) {
  const words = String(args).replace(/["']/g, ' ').split(/\s+/).filter(Boolean);
  let n = 0;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (/^(\d?>|&>|>|<|\||&&|;|\|\|)/.test(w)) break;
    if (w === '-r' || w === '--requirement' || /^--requirement=/.test(w)) {
      const f = w.includes('=') ? w.split('=')[1] : words[(i += 1)];
      const text = f ? (isAbsolute(f) ? readText(f) : dirs.map((d) => readText(join(d, f))).find((x) => x !== null)) : null;
      const reqs = (text ?? '').replace(/\\\n/g, ' ').split('\n').map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
      if (!text || !reqs.length || !reqs.every((x) => x.includes('==') && /--hash=\w+:/.test(x))) return false;
      n += 1;
    } else if (w.startsWith('-')) continue;
    else if (w.includes('==')) n += 1;
    else return false;
  }
  return n > 0;
}
const NET = {
  sh: /\b(curl|wget|ssh|scp|rsync|nc|ftp)\s|\bgit\s+(?:(?:-[Cc]\s+\S+|--[\w-]+(?:=\S+)?)\s+)*(clone|fetch|pull|push|ls-remote)\b/,
  py: /\b(requests|httpx)\.(get|post|put|delete|head|patch|request)\(|urlopen\(|HTTPS?Connection\(|subprocess\.(run|call|check_output|check_call)\(/,
  node: /\bfetch\(|\b(execSync|spawnSync|execFileSync)\(/,
};
const COVERED = {
  sh: (l) => /\btimeout\s+(-\S+\s+)*\d/.test(l) || /\bcurl\b.*(--max-time|\s-m\s*\d)/.test(l),
  py: (ls) => /timeout\s*=/.test(ls),
  node: (ls) => /AbortSignal\.timeout|signal\s*:|timeout\s*:/.test(ls),
};

// ---------------------------------------------------------------------------------------------------------------
// BRIEF-K7 item 3: network rules that name real faults only.

const MSG_CMDS = new Set(['echo', 'printf']);
const POSITIONAL = /\$(?:[@*1-9]|\{[@*1-9][^}]*\}|#)/;
// The first words of a statement that read an argument without running it.
const READS_ARG = new Set(['echo', 'printf', 'local', 'export', 'declare', 'readonly', 'typeset', '[', '[[', 'test', ':', 'shift', 'return', 'case']);

/** Split shell code at ; && || | & outside quotes and brackets (the parts of a command list). */
function shParts(code) {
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
    else if (depth === 0 && (c === ';' || c === '|' || c === '&' || c === '\n')) {
      out.push(code.slice(start, i));
      if ((c === '|' || c === '&' || c === ';') && code[i + 1] === c) i += 1;
      start = i + 1;
    }
  }
  out.push(code.slice(start));
  return out.map((x) => x.trim()).filter(Boolean);
}

/**
 * The functions of a shell script that only print or send their arguments: each part of the body that reads an
 * argument ($1, "$@", "$*") is an echo, printf, assignment, test or a call of another such function (alert "$*" that
 * calls dc_post "$*", whose printf "$1" goes into a pipe). A function that passes an argument to any other command
 * (ssh "$host" "$@", python3 -c '...' "$1", eval) is no message function.
 */
function messageFunctions(text) {
  const lines = String(text).split('\n');
  const fns = new Map(); // name -> the parts of its body
  for (let i = 0; i < lines.length; i += 1) {
    const code = shCode(lines[i]).trim();
    const m = /^(?:function\s+([\w.:-]+)(?:\s*\(\s*\))?|([\w.:-]+)\s*\(\s*\))\s*(\{.*)?$/.exec(code);
    if (!m) continue;
    let open = m[3] ?? null;
    let j = i + 1;
    if (open === null) {
      while (j < lines.length && !shCode(lines[j]).trim()) j += 1;
      const next = shCode(lines[j] ?? '').trim();
      if (!next.startsWith('{')) continue;
      open = next;
      j += 1;
    }
    const body = [open.replace(/^\{/, '')];
    let depth = braceDelta(open);
    for (; depth > 0 && j < lines.length; j += 1) {
      const c = shCode(lines[j]);
      depth += braceDelta(c);
      body.push(depth <= 0 ? c.replace(/\}\s*;?\s*$/, '') : c);
    }
    if (depth <= 0 && body.length === 1) body[0] = body[0].replace(/\}\s*;?\s*$/, '');
    fns.set(m[1] ?? m[2], shParts(body.join('\n')));
  }
  const ok = new Set(fns.keys());
  for (let changed = true; changed;) {
    changed = false;
    for (const name of [...ok]) {
      const good = fns.get(name).every((part) => {
        if (!POSITIONAL.test(part) || /\beval\b/.test(part)) return !/\beval\b/.test(part);
        const words = part.replace(/^(?:(?:then|do|else|if|elif|while|until|\{|\(|!)\s+)+/, '').split(/\s+/);
        const w = words.find((x) => !ASSIGN_WORD.test(x));
        return w === undefined || READS_ARG.has(w) || (ok.has(w) && w !== name);
      });
      if (!good) {
        ok.delete(name);
        changed = true;
      }
    }
  }
  return ok;
}

// After a quoted text, in the same statement: a pipe into a shell or xargs, or a redirect into a script file.
const RUNS_TEXT = /^[^;]*?(?:(?<!\|)\|(?!\|)&?\s*(?:(?:sudo|env|nohup|timeout\s+(?:-\S+\s+)*\S+)\s+)*(?:\S*\/)?(?:(?:ba|da|z|k)?sh|xargs)\b|>\s*["']?[^\s"';|&]+\.(?:sh|bash|py)\b)/;
const DECL_WORD = /^(?:local|export|readonly|declare|typeset|-\w+)$/;
const ASSIGN_WORD = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;
const KEYWORD = /^(?:then|do|else|elif|if|while|until|!|time|\{|\()$/;

/**
 * Shell text with the quoted text of a message blanked (spaces; line ends stay): the quoted arguments of echo,
 * printf and of a function of the script that only prints or sends its arguments (alert "...", fail "..."), and the
 * quoted value of an assignment whose variable is never run as a command. `$(...)` and backticks inside a quoted text
 * stay: the shell runs them. Comments are blanked too; heredoc bodies stay as they are.
 */
export function shellMessageMask(text) {
  const t = String(text);
  const n = t.length;
  const out = t.split('');
  const fns = messageFunctions(t);
  const blanked = [];
  const blank = (a, b) => {
    if (b > a) blanked.push([a, Math.min(b, n)]);
    for (let k = a; k < b && k < n; k += 1) if (out[k] !== '\n') out[k] = ' ';
  };
  const runAsCommand = (name) => new RegExp(String.raw`(?:^|[;&|{(\x60]|\$\(|!\s|\b(?:if|elif|while|until|time|then|do|else|exec|eval|command|nohup|xargs|sudo)\s|\btimeout\s+(?:-\S+\s+)*\S+\s|-c\s)\s*"?\$\{?${name}\b`, 'm').test(t)
    || new RegExp(String.raw`\beval\b[^\n]*\$\{?${name}\b`).test(t);
  const isMessage = (prefix) => {
    const words = prefix.trim().split(/\s+/).filter(Boolean);
    while (words.length && KEYWORD.test(words[0])) words.shift();
    if (!words.length) return false;
    const cur = /\S*$/.exec(prefix)[0];
    const head = /\s$/.test(prefix) || !cur ? words : words.slice(0, -1);
    if (cur && ASSIGN_WORD.test(cur) && /=$/.test(cur) && head.every((w) => DECL_WORD.test(w) || ASSIGN_WORD.test(w))) {
      return !runAsCommand(/^[A-Za-z_]\w*/.exec(cur)[0]);
    }
    const cmd = words.find((w) => !ASSIGN_WORD.test(w));
    return Boolean(cmd) && (MSG_CMDS.has(cmd) || fns.has(cmd));
  };
  const skipHeredoc = (i, h) => {
    let at = i;
    while (at < n) {
      const e = t.indexOf('\n', at);
      const end = e < 0 ? n : e;
      const line = t.slice(at, end);
      at = end + 1;
      if ((h.dash ? line.trim() : line) === h.word) break;
    }
    return Math.min(at, n);
  };
  const skipParam = (i) => {
    let depth = 1;
    let j = i;
    while (j < n && depth > 0) {
      if (t[j] === '\\') j += 1;
      else if (t[j] === '{') depth += 1;
      else if (t[j] === '}') depth -= 1;
      j += 1;
    }
    return j;
  };
  function scanSingle(i, msg, ansi) {
    let j = i + 1;
    while (j < n && t[j] !== "'") j += ansi && t[j] === '\\' ? 2 : 1;
    if (msg) blank(i + 1, j);
    return j + 1;
  }
  function scanDouble(i, msg) {
    let j = i + 1;
    let seg = j;
    while (j < n) {
      const c = t[j];
      if (c === '\\') j += 2;
      else if (c === '"') {
        if (msg) blank(seg, j);
        return j + 1;
      } else if (c === '$' && t[j + 1] === '(') {
        if (msg) blank(seg, j);
        j = scanCode(j + 2, ')');
        seg = j;
      } else if (c === '`') {
        if (msg) blank(seg, j);
        j = scanCode(j + 1, '`');
        seg = j;
      } else if (c === '$' && t[j + 1] === '{') j = skipParam(j + 2);
      else j += 1;
    }
    if (msg) blank(seg, n);
    return n;
  }
  function scanCode(i0, stop) {
    let i = i0;
    let depth = 0;
    let start = i0;
    const heredocs = [];
    while (i < n) {
      const c = t[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '\n') {
        i += 1;
        for (const h of heredocs.splice(0)) i = skipHeredoc(i, h);
        start = i;
        continue;
      }
      if (stop === '`' && c === '`') return i + 1;
      if (c === '#' && (i === 0 || /[\s;&|(]/.test(t[i - 1]))) {
        const e = t.indexOf('\n', i);
        const end = e < 0 ? n : e;
        blank(i, end);
        i = end;
        continue;
      }
      if (c === "'" || c === '"') {
        i = c === "'" ? scanSingle(i, isMessage(t.slice(start, i)), false) : scanDouble(i, isMessage(t.slice(start, i)));
        continue;
      }
      if (c === '$' && (t[i + 1] === "'" || t[i + 1] === '"')) {
        const msg = isMessage(t.slice(start, i));
        i = t[i + 1] === "'" ? scanSingle(i + 1, msg, true) : scanDouble(i + 1, msg);
        continue;
      }
      if (c === '`') {
        i = scanCode(i + 1, '`');
        continue;
      }
      if (c === '$' && t[i + 1] === '(') {
        i = scanCode(i + 2, ')');
        continue;
      }
      if (c === '$' && t[i + 1] === '{') {
        i = skipParam(i + 2);
        continue;
      }
      if (c === '<' && t[i + 1] === '<' && t[i + 2] !== '<') {
        const m = /^<<(-?)\s*(['"]?)([\w.-]+)\2/.exec(t.slice(i, i + 200));
        if (m) {
          heredocs.push({ dash: m[1] === '-', word: m[3] });
          i += m[0].length;
          continue;
        }
      }
      if (stop === ')') {
        if (c === '(') depth += 1;
        else if (c === ')') {
          if (depth === 0) return i + 1;
          depth -= 1;
        }
      }
      if (';&|(){}'.includes(c)) start = i + 1;
      i += 1;
    }
    return n;
  }
  scanCode(0, null);
  // A text that goes into a shell or a script file is code, not a message: echo "curl ..." | bash, printf '...' > x.sh.
  // The rest of the statement is read with its own texts blanked, so a message that only names "| bash" stays blank.
  const masked = out.join('');
  for (const [a, b] of blanked) {
    const e = masked.indexOf('\n', b);
    if (RUNS_TEXT.test(masked.slice(b, e < 0 ? n : e))) for (let k = a; k < b; k += 1) out[k] = t[k];
  }
  return out.join('');
}

// Python: the network tools of a subprocess call (BRIEF-K7 item 3); a local docker ps, ssh-keygen or systemctl is none.
const NET_TOOLS = new Set(['ssh', 'scp', 'sftp', 'curl', 'wget', 'rsync', 'gh', 'rclone', 'wrangler', 'npx', 'nc', 'ftp', 'oci', 'aws', 'gcloud', 'az']);
const PY_SUBPROCESS = /\bsubprocess\.(run|call|check_output|check_call)\(/;
const PY_HTTP = /\b(requests|httpx)\.(get|post|put|delete|head|patch|request)\(|urlopen\(|HTTPS?Connection\(/;

/** The text of a Python call from its open bracket at `open` to the closing bracket (quote-aware, across lines). */
export function pyCallText(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (c === '#') {
      const e = text.indexOf('\n', i);
      i = e < 0 ? text.length : e;
    } else if (c === '"' || c === "'") {
      const q = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + q.length;
      while (j < text.length && !text.startsWith(q, j)) j += text[j] === '\\' ? 2 : 1;
      i = j + q.length - 1;
    } else if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

/** Has the call its own `timeout=` argument with a value (not None)? A comment, a text and an inner call do not count. */
function pyHasTimeout(call) {
  return pyArgs(call.slice(1, -1)).some((a) => /^timeout\s*=\s*(?!None\b)\S/.test(a));
}

/** Split Python source at top-level commas (quote- and bracket-aware). */
function pyArgs(s) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === '"' || c === "'") {
      const q = s.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + q.length;
      while (j < s.length && !s.startsWith(q, j)) j += s[j] === '\\' ? 2 : 1;
      i = j + q.length - 1;
    } else if (c === '#') {
      const e = s.indexOf('\n', i);
      const end = e < 0 ? s.length : e;
      s = `${s.slice(0, i)}${' '.repeat(end - i)}${s.slice(end)}`;
      i = end;
    } else if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (c === ',' && depth === 0) {
      out.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(s.slice(start).trim());
  return out.filter(Boolean);
}

const pyLiteral = (s) => {
  const m = /^(?:[rRbBuU]{0,2})(["'])((?:\\.|(?!\1).)*)\1$/s.exec(String(s).trim());
  return m ? m[2] : null;
};

/**
 * Is a subprocess call (its text from the open bracket) a network call, and is it limited? Returns { net, covered }.
 * The command is read from the source: a list of literal texts, a literal text (with shell=True: the whole text is
 * read as shell), else it cannot be read and counts as a network call.
 */
export function pySubprocessNet(call) {
  const args = pyArgs(call.slice(1, -1));
  const first = args[0] ?? '';
  const kw = pyHasTimeout(call);
  const shell = /\bshell\s*=\s*True\b/.test(call);
  const lit = pyLiteral(first);
  if (lit !== null) {
    if (shell) {
      const code = shellMessageMask(lit);
      return { net: NET.sh.test(`${code} `), covered: kw || COVERED.sh(code) };
    }
    return toolNet(lit.split(/\s+/).filter(Boolean), kw);
  }
  const list = /^[[(]([\s\S]*)[\])]$/.exec(first);
  if (list) {
    const items = pyArgs(list[1]).map(pyLiteral);
    const words = [];
    for (const it of items) {
      if (it === null) break;
      words.push(it);
    }
    if (!words.length) return { net: true, covered: kw };
    // docker exec <container> <command>: the container is often a variable, so read the literal words behind it too.
    if (words[0].split('/').pop() === 'docker' && (items.includes('exec', 1) || items.includes('run', 1))) return toolNet(items.map((x) => x ?? '$'), kw);
    return toolNet(words, kw, words.length < items.length);
  }
  return { net: true, covered: kw }; // the command cannot be read from the source
}

function toolNet(words, kw, partial = false) {
  let w = [...words];
  let covered = kw;
  for (;;) {
    const b = (w[0] ?? '').split('/').pop();
    if (b === 'timeout') {
      covered = true;
      w = w.slice(1);
      while (w[0]?.startsWith('-')) w = w.slice(w[0] === '-s' || w[0] === '-k' ? 2 : 1);
      w = w.slice(1);
    } else if (b === 'sudo' || b === 'nice' || b === 'env') {
      w = w.slice(1);
      while (w[0] && (w[0].startsWith('-') || /^[A-Za-z_]\w*=/.test(w[0]))) w = w.slice(1);
    } else break;
  }
  if (!w.length) return { net: partial, covered };
  const tool = w[0].split('/').pop();
  const sub = (skip) => {
    for (let i = 1; i < w.length; i += 1) {
      if (skip.includes(w[i])) i += 1;
      else if (!w[i].startsWith('-')) return w[i];
    }
    return partial ? null : '';
  };
  if (NET_TOOLS.has(tool)) return { net: true, covered };
  if (/^(?:ba|da|z|k)?sh$/.test(tool)) {
    const at = w.findIndex((x) => /^-[a-z]*c$/.test(x));
    if (at < 0) return { net: false, covered }; // a script file: its own entry checks it
    if (w[at + 1] === undefined) return { net: true, covered }; // the command cannot be read from the source
    const code = shellMessageMask(w[at + 1]);
    return { net: NET.sh.test(`${code} `), covered: covered || COVERED.sh(code) };
  }
  if (tool === 'git') {
    const s = sub(['-C', '-c']);
    return { net: s === null || ['fetch', 'pull', 'push', 'clone', 'ls-remote'].includes(s), covered };
  }
  if (tool === 'docker') {
    // The docker sub-command decides (docker ps, docker cp are local); `docker compose pull` reads one word more.
    const words2 = w.slice(1).filter((x) => !x.startsWith('-'));
    const s = ['compose', 'image', 'buildx'].includes(words2[0]) ? words2[1] : words2[0];
    if (['exec', 'run'].includes(s)) {
      const inner = w.findIndex((x, i) => i > 1 && (NET_TOOLS.has(x.split('/').pop()) || /^(?:\S*\/)?(?:ba|da|z|k)?sh$/.test(x)));
      return inner < 0 ? { net: false, covered } : toolNet(w.slice(inner), covered, partial);
    }
    return { net: s === undefined ? partial : ['pull', 'push', 'login', 'search'].includes(s), covered };
  }
  return { net: false, covered };
}

// BRIEF-K8 item 6: the other ways to start a process. `from subprocess import run` (also `as`), `import subprocess as
// sp`, `subprocess.Popen` (the limit is a timeout binary, or `timeout=` on its `communicate` or `wait`), and
// `os.system` / `os.popen` (no time limit is possible: a finding when the command is a network tool or cannot be read).
const SUBPROCESS_FNS = ['run', 'call', 'check_output', 'check_call', 'Popen'];
const OS_FNS = ['system', 'popen'];
const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The names under which a Python text reaches the subprocess and os functions: { mods, fns }. */
export function pyCallNames(text) {
  const src = String(text ?? '');
  const mods = { subprocess: new Set(['subprocess']), os: new Set(['os']) };
  const fns = new Map(); // local name -> { mod, fn }
  for (const m of src.matchAll(/^[ \t]*import[ \t]+([^\n#;]+)/gm)) {
    for (const part of m[1].split(',')) {
      const mm = /^\s*(\w+)\s+as\s+(\w+)\s*$/.exec(part);
      if (mm && mods[mm[1]]) mods[mm[1]].add(mm[2]);
    }
  }
  for (const m of src.matchAll(/^[ \t]*from[ \t]+(subprocess|os)[ \t]+import[ \t]+(\([^)]*\)|[^\n#;]+)/gm)) {
    for (const part of m[2].replace(/#[^\n]*/g, '').replace(/[()]/g, '').split(',')) {
      const mm = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
      if (mm && (m[1] === 'subprocess' ? SUBPROCESS_FNS : OS_FNS).includes(mm[1])) fns.set(mm[2] ?? mm[1], { mod: m[1], fn: mm[1] });
    }
  }
  return { mods, fns };
}

/** One regex per way of calling: [{ re, fnOf(match) -> { mod, fn } }]. */
function pyCallRegexes(names) {
  const out = [];
  const bound = '(?<![\\w.])';
  out.push({ re: new RegExp(`${bound}(?:${[...names.mods.subprocess].map(reEsc).join('|')})\\.(${SUBPROCESS_FNS.join('|')})\\(`), fnOf: (m) => ({ mod: 'subprocess', fn: m[1] }) });
  out.push({ re: new RegExp(`${bound}(?:${[...names.mods.os].map(reEsc).join('|')})\\.(${OS_FNS.join('|')})\\(`), fnOf: (m) => ({ mod: 'os', fn: m[1] }) });
  if (names.fns.size) {
    out.push({ re: new RegExp(`${bound}(?<!\\b(?:def|class)\\s+)(${[...names.fns.keys()].map(reEsc).join('|')})\\(`), fnOf: (m) => names.fns.get(m[1]) });
  }
  out.push({ re: PY_HTTP, fnOf: () => ({ mod: 'http', fn: 'http' }) });
  return out;
}

/** Popen: a `communicate` or `wait` call with `timeout=` on its process (assigned, `with ... as`, or chained). */
function popenLimited(text, lineStart, at, call, open) {
  const after = text.slice(open + call.length);
  const chained = /^\s*\.(communicate|wait)\(/.exec(after);
  if (chained) return pyHasTimeout(pyCallText(after, chained[0].length - 1));
  const v = /(\w+)\s*=\s*$/.exec(text.slice(lineStart, at))?.[1] ?? /^\s*as\s+(\w+)/.exec(after)?.[1];
  if (!v) return false;
  for (const m of text.matchAll(new RegExp(`(?<![\\w.])${reEsc(v)}\\.(?:communicate|wait)\\(`, 'g'))) {
    if (pyHasTimeout(pyCallText(text, m.index + m[0].length - 1))) return true;
  }
  return false;
}

/** os.system / os.popen: the command text is read as shell; a command that cannot be read counts as a network call. */
function osCallNet(call) {
  const lit = pyLiteral(pyArgs(call.slice(1, -1))[0] ?? '');
  if (lit === null) return { net: true, covered: false };
  const code = shellMessageMask(lit);
  return { net: NET.sh.test(`${code} `), covered: COVERED.sh(code) };
}

/** Is position `at` of a Python line inside a quoted text of that line (a call named in a message is no call)? */
function inPyText(line, at) {
  let q = null;
  for (let i = 0; i < at; i += 1) {
    const c = line[i];
    if (q) {
      if (c === '\\') i += 1;
      else if (c === q) q = null;
    } else if (c === '#') return true;
    else if (c === '"' || c === "'") q = c;
  }
  return q !== null;
}

/** Python network calls with no time limit: [{ line }]. The whole call, up to its closing bracket, is read. */
export function pythonNetFaults(text) {
  text = String(text);
  const lines = text.split('\n');
  const starts = [0];
  for (const l of lines) starts.push(starts.at(-1) + l.length + 1);
  const regexes = pyCallRegexes(pyCallNames(text));
  const found = [];
  lines.forEach((l, i) => {
    if (l.trim().startsWith('#')) return;
    let best = null;
    for (const r of regexes) {
      const re = new RegExp(r.re.source, 'g');
      for (const m of l.matchAll(re)) {
        if (inPyText(l, m.index)) continue;
        if (!best || m.index < best.m.index) best = { m, ...r.fnOf(m) };
        break;
      }
    }
    if (!best) return;
    const at = starts[i] + best.m.index;
    const open = starts[i] + best.m.index + best.m[0].length - 1;
    const call = pyCallText(text, open);
    let r;
    if (best.mod === 'http') r = { net: true, covered: pyHasTimeout(call) };
    else if (best.mod === 'os') r = osCallNet(call);
    else {
      r = pySubprocessNet(call);
      if (best.fn === 'Popen' && r.net && !r.covered) r.covered = popenLimited(text, starts[i], at, call, open);
    }
    if (r.net && !r.covered) found.push({ line: i + 1 });
  });
  return found;
}

/** The imports of a Python text that are not standard: [{ line, top }]. */
export function pyImports(text) {
  const found = [];
  String(text ?? '').split('\n').forEach((l, i) => {
    const m = /^\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+(?:\s*,\s*[\w.]+)*))/.exec(l);
    if (!m) return;
    const mods = m[1] ? [m[1]] : m[2].split(',').map((x) => x.trim().split(/\s+/)[0]);
    for (const mod of mods) {
      const top = mod.split('.')[0];
      if (!top || STDLIB.has(top) || top.startsWith('_')) continue;
      found.push({ line: i + 1, top });
    }
  });
  return found;
}

const moduleFile = (dir, top) => [join(dir, `${top}.py`), join(dir, top, '__init__.py')].find(isFile) ?? null;

/**
 * BRIEF-K7 item 8: is `top` a module of a module_dirs folder, and does it (and each module of the same folder that it
 * imports) import only the standard library and modules of that folder? Returns { found, problem }.
 */
export function moduleDirFault(top, dirs) {
  for (const d of dirs) {
    const first = moduleFile(d, top);
    if (!first) continue;
    const seen = new Set([first]);
    const queue = [first];
    while (queue.length) {
      const file = queue.shift();
      for (const imp of pyImports(readText(file))) {
        const next = moduleFile(d, imp.top) ?? moduleFile(dirname(file), imp.top);
        if (!next) return { found: true, problem: `${file}:${imp.line} imports ${imp.top}, which is not in the standard library or ${d}` };
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return { found: true, problem: null };
  }
  return { found: false, problem: null };
}

const installsNote = (j) => typeof j.installs_note === 'string' && j.installs_note.trim().length >= 10;

/** Check one entry against the job contract. Returns [{ file, line, message }] (and .notes: info lines). */
export function checkEntry(entry, root, { paths = [root], liveRoot = null } = {}) {
  const found = [];
  const notes = [];
  Object.defineProperty(found, 'notes', { value: notes, enumerable: false }); // BRIEF-K7 item 8: info lines
  const label = entry.key;
  const out = { push: (f) => found.push({ ...f, key: label }) };
  const service = isService(entry);
  if (service && entry.status !== 'paused') {
    if (!entry.runs) out.push({ file: 'ops/jobs.json', line: 0, message: `${label}: a service needs runs (the script or binary that the container or unit starts)` });
    if (!RESTART.test(String(entry.cadence ?? ''))) out.push({ file: 'ops/jobs.json', line: 0, message: `${label}: a service needs a restart policy in cadence (for example "service (docker compose restart: unless-stopped)" or "service (Restart=always)"), else a crash stops it for good` });
  }
  // BRIEF-K7 item 2: a deploy job says what it publishes.
  if (entry.kind === 'deploy' && entry.status !== 'paused' && !(Array.isArray(entry.writes) && entry.writes.length) && !(typeof entry.writes_note === 'string' && entry.writes_note.trim().length >= 10)) {
    out.push({ file: 'ops/jobs.json', line: 0, message: `${label}: kind "deploy" needs writes (the tracked files it rewrites) or a writes_note that says what it publishes (for example "the dist/ build to the Pages project of the site")` });
  }
  if (!entry.runs) return found; // an agent (prompt) job: no script to check
  const abs = treeFile(isAbsolute(entry.runs) ? entry.runs : join(root, entry.runs), root, liveRoot);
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
  // BRIEF-K7 item 3: in a shell script, the quoted text of a message (echo, printf, alert "...", MSG="...") is no call.
  const code = kind === 'sh' ? shellMessageMask(text).split('\n') : lines;
  lines.forEach((l, i) => {
    const t = code[i].trim();
    if (t.startsWith('#') || t.startsWith('//') || !l.trim() || l.trim().startsWith('#')) return;
    const inst = installFault(t, { deploy: entry.kind === 'deploy', dirs: [dirname(abs), root] });
    // K11 review 10: a job whose purpose is an install (a tool that updates itself to a verified release) says so
    if (inst && installsNote(entry)) notes.push(`${shown}:${i + 1} installs packages at run time on purpose: ${entry.installs_note.trim()} [${label}]`);
    else if (inst) out.push({ file: shown, line: i + 1, message: inst });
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
      // BRIEF-K7 item 8: entry.module_dirs, absolute folders of local modules (sys.path.insert(0, '<folder>')).
      const moduleDirs = Array.isArray(entry.module_dirs) ? entry.module_dirs.filter((d) => typeof d === 'string' && isAbsolute(d)) : [];
      for (const d of moduleDirs) {
        if (run('git', ['-C', d, 'rev-parse', '--show-toplevel'], { timeoutS: 30 }).code !== 0) notes.push(`module_dirs ${d} is not in a git repo: its modules have no history or review [${label}]`);
      }
      for (const { line, top } of pyImports(text)) {
        if (existsSync(join(dir, `${top}.py`)) || existsSync(join(dir, top))) continue;
        const local = moduleDirFault(top, moduleDirs);
        if (local.found) {
          if (local.problem) out.push({ file: shown, line, message: `imports ${top} from module_dirs, but ${local.problem}: a local module may import only the standard library and the modules of its own folder` });
          continue;
        }
        out.push({ file: shown, line, message: `imports ${top}, which is not in the standard library or the script's folder${moduleDirs.length ? ` or a module_dirs folder (${moduleDirs.join(', ')})` : ''}: use the standard library, list the folder of a local module in entry.module_dirs, or name a pinned interpreter (entry.interpreter) and a requirements file with == pins (entry.requirements)` });
      }
    }
  }
  // time limit
  if (NET[kind] && entry.contract !== 'worker' && !service && !(entry.timeout_s && entry.timeout_by)) {
    const NO_LIMIT = 'network call with no time limit: wrap it (timeout <s> ..., timeout=, AbortSignal.timeout) or set timeout_s and timeout_by (the launcher that enforces it) in ops/jobs.json';
    if (kind === 'py') {
      // BRIEF-K7 item 3: only a network command, read up to the closing bracket of the call.
      for (const f of pythonNetFaults(text)) out.push({ file: shown, line: f.line, message: NO_LIMIT });
    } else {
      lines.forEach((l, i) => {
        const c = code[i];
        if (c.trim().startsWith('#') || c.trim().startsWith('//') || !NET[kind].test(`${c} `)) return;
        const ctx = lines.slice(i, i + 4).join('\n');
        // Shell: each command of the line needs its own limit (timeout 5 true; curl ... has none for curl).
        const ok = kind === 'sh' ? !shParts(c).some((x) => NET.sh.test(`${x} `) && !COVERED.sh(x)) : COVERED[kind](ctx);
        if (!ok) out.push({ file: shown, line: i + 1, message: NO_LIMIT });
      });
    }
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

/** A test as a whole statement: [ ... ], [[ ... ]] or test ... (no && or || after it). */
export function isTestCommand(s) {
  const bare = String(s).replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""');
  if (/&&|\|/.test(bare)) return false;
  return /^\[\s.*\s\]$/.test(bare) || /^\[\[\s.*\s\]\]$/.test(bare) || /^test\s+\S/.test(bare);
}

const NOT_MAIN = /^(echo|printf|:|true|false|fi|done|esac|then|else|do|\}|\)|set|shift|cd|trap|sleep|wait)(\s|$)/;
/** The statement before `<var>=$?` is the job's main command: a command (or an assignment with $( ) or backticks). */
function isMainCommand(s) {
  if (!s) return false;
  if (isAssignment(s)) return /\$\(|`/.test(s) && !DECLARE.test(s);
  return !NOT_MAIN.test(s);
}

/**
 * K11 review 9: can this only statement of a script be a job on its own? Not when the file defines a function (the call
 * of a function that hides its failures), not a plain message (echo with no file), and not exit, return, source or eval.
 */
function oneCommand(s, text) {
  if (/^\s*(?:function\s+[\w-]+|[\w-]+\s*\(\s*\))/m.test(text)) return false;
  if (/^(?:exit|return|source|eval|\.)(?:\s|$)/.test(s)) return false;
  return isMainCommand(s) || /^(?:echo|printf)\s.*>\s*\/\S/.test(s.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""'));
}

/**
 * Shell: a finding unless (a) `set -e` (or -euo pipefail, -o errexit) comes before the first top-level command that is
 * not an assignment or a `set` line, at any line number, and no later `set +e` stays on to the end (an -e in the
 * shebang does not count: `bash <file>` does not read it), (b) the last top-level command is
 * `exec <cmd>`, or (c) the script ends `exit $<var>` and `<var>=$?` came straight after the main command,
 * or (d) the script runs ONE simple command only (its status is the exit code; no pipe, list, bracket or background, K11 review 9).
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
  const only = st.filter((s) => !isAssignment(s.text) && !setTokens(s.text));
  if (stays && only.length === 1 && only[0] === last && oneCommand(last.text, text) && !/^(?:if|for|while|until|case|function|\{|\(|!)|[|]|(?<![<>&])&(?![>&\d])|&&/.test(last.text.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""'))) return null;
  if (last && execsCommand(last.text)) return null;
  if (last && isTestCommand(last.text)) return null; // BRIEF-K7 item 3: the last test IS the exit code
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
