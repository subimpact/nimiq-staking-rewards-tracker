// Shared helpers for the trust tools (written by trust-kit; do not edit, re-run `trust-kit init` to update).
// Node built-ins only: these files run under the hub's minimal env.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const TRUST_REL = 'tools/trust/trust.json';
export const RULES = 'trust-kit docs/RULES.md';
const MB = 1024 * 1024;

/**
 * BRIEF-K9 item 1: a finding message can hold the absolute folder of the checkout (`typeof import("/x/repo/src/a")`),
 * so a baseline made in one folder was red in every other one. Every message and file name of a stored finding has
 * the repo root replaced with this one token before it becomes a key.
 */
export const ROOT_TOKEN = '<repo-root>';
const PATH_CHAR = 'A-Za-z0-9._~-';
const reEscape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The forms of the repo root: as given, its real path, and $PWD when it is a link to the same folder. Longest first. */
export function rootForms(root = ROOT) {
  const forms = new Set([root]);
  let real = null;
  try {
    real = realpathSync(root);
    forms.add(real);
  } catch {
    // a missing folder has only the form as given
  }
  const pwd = process.env.PWD;
  if (pwd && real) {
    try {
      if (realpathSync(pwd) === real) forms.add(pwd);
    } catch {
      // $PWD is gone: not a form of the root
    }
  }
  return [...forms].map((f) => f.replace(/\/+$/, '')).filter((f) => f.startsWith('/') && f.length > 1).sort((a, b) => b.length - a.length);
}

/**
 * The text with each repo root form replaced by ROOT_TOKEN. A root matches only as a whole path: no path character
 * before it (`/b/a/repo` is another folder; `file:///a/repo` is the root) and none after it except `/` (`/a/repo-old/x` is another folder).
 */
export function withRootToken(text, roots = rootForms()) {
  let t = String(text ?? '');
  for (const r of [...roots].sort((a, b) => b.length - a.length)) t = t.replace(new RegExp(`(?<![${PATH_CHAR}])${reEscape(r)}(?![${PATH_CHAR}])`, 'g'), ROOT_TOKEN);
  return t;
}

/** A file name of a finding: repo-relative when it is under the root (any form), else as it is (with the token). */
export function relFile(file, roots = rootForms()) {
  const t = withRootToken(file, roots);
  return t.startsWith(`${ROOT_TOKEN}/`) ? t.slice(ROOT_TOKEN.length + 1) : t;
}

export function readTrust(root = ROOT) {
  const file = join(root, TRUST_REL);
  if (!existsSync(file)) throw new Error(`${TRUST_REL} is missing: run trust-kit init <repo> --stack <s>`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * The host file (BRIEF-K6 item 1): every host path that the trust tools read comes from ONE file on the host, never
 * from the repo: env TRUST_KIT_HOST, else /etc/trust-kit.json (installed by the orchestrator with `trust-kit
 * host-config`). The TRUST_* env override of a key wins over the file. A missing or broken file, or a missing key,
 * is a HostError with one line that names the file: the tools fail closed, they never guess a path.
 */
export const HOST_FILE = '/etc/trust-kit.json';
export const HOST_ENV = {
  toolchain_node: 'TRUST_NODE_TOOLCHAIN',
  toolchain_ruff: 'TRUST_RUFF',
  toolchain_go: 'TRUST_GO_TOOLCHAIN',
  parity_dir: 'TRUST_PARITY_DIR',
  ledger_dir: 'TRUST_DEPLOY_LEDGER_DIR',
  projects_dir: 'TRUST_PROJECTS_DIR',
  hermes_jobs: 'TRUST_HERMES_JOBS',
  hermes_scripts: 'TRUST_HERMES_SCRIPTS',
  cron_map: 'TRUST_CRON_MAP',
  cron_d: 'TRUST_CROND_DIR',
  systemd_dir: 'TRUST_SYSTEMD_DIR',
  hub_config: 'TRUST_HUB_CONFIG',
};
export class HostError extends Error {}

export const hostFile = () => process.env.TRUST_KIT_HOST || HOST_FILE;

/** The host file as an object; throws HostError (one line, names the file) when it is missing or broken. */
export function readHost() {
  const file = hostFile();
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new HostError(`host file ${file} is ${error.code === 'ENOENT' ? 'missing' : `not readable (${error.code})`}: the orchestrator installs it (trust-kit host-config); env TRUST_KIT_HOST names another file`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new HostError(`host file ${file} is not valid JSON (${String(error.message).split('\n')[0]}): fix it (trust-kit host-config prints a good one)`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HostError(`host file ${file} is not a JSON object: fix it (trust-kit host-config prints a good one)`);
  return data;
}

/** One host path: its TRUST_* env override, else the host file key (a non-empty string), else a HostError. */
export function hostPath(key) {
  const envName = HOST_ENV[key];
  if (envName && process.env[envName]) return process.env[envName];
  const data = readHost();
  const v = data[key];
  if (typeof v !== 'string' || !v) throw new HostError(`host file ${hostFile()} has no "${key}" (a non-empty string): add it (trust-kit host-config prints a good file)`);
  return v;
}

export function readJsonOr(file, fallback) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, text);
  renameSync(temp, file);
}

/** Synchronous run with a timeout; never throws. */
export function run(cmd, args, { cwd = ROOT, timeoutS = 600, env = process.env, input } = {}) {
  const r = spawnSync(cmd, args, {
    // K11 review 11: `git status` and `git diff` refresh the index under .git/index.lock when they can; a publish job that
    // runs `git add` at that moment fails. A check only reads, so it never takes that lock.
    cwd, env: cmd === 'git' ? { ...env, GIT_OPTIONAL_LOCKS: '0' } : env, input, encoding: 'utf8', maxBuffer: 256 * MB, timeout: timeoutS * 1000, killSignal: 'SIGKILL',
  });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error, timedOut: r.error?.code === 'ETIMEDOUT' };
}

/**
 * Run a command in its own process group with a timeout. On timeout the WHOLE group gets SIGKILL
 * (the hub runner does the same). Resolves { code, out, timedOut, error }.
 */
export function runGroup(argv, { cwd = ROOT, timeoutS = 600, env = process.env, maxKeep = 4 * MB } = {}) {
  return new Promise((done) => {
    let out = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      done({ code: null, out: '', timedOut: false, error });
      return;
    }
    const keep = (b) => {
      out += b.toString('utf8');
      if (out.length > maxKeep) out = out.slice(-maxKeep);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const killGroup = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // the group is already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutS * 1000);
    child.on('error', (error) => {
      clearTimeout(timer);
      done({ code: null, out, timedOut, error });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      killGroup(); // leftovers of the step (background children) go with it
      setTimeout(() => done({ code, out, timedOut }), 50);
    });
  });
}

export function gitLs(root = ROOT) {
  const r = run('git', ['ls-files', '-z'], { cwd: root, timeoutS: 120 });
  if (r.code !== 0) throw new Error(`git ls-files failed: ${r.stderr.trim()}`);
  return r.stdout.split('\0').filter(Boolean);
}

/**
 * One glob of trust.json lint.ignore as a RegExp, read as ESLint reads its ignores (a minimatch subset, relative to the
 * repo root, dot files included): `**` crosses folders (`a/**` is the folder a and all below it), `*` and `?` stay in
 * one folder, `[...]`, `{a,b}`, and a backslash makes the next character literal (init escapes folder names). A glob
 * that ends in `/` is a folder: it covers every path below it.
 */
export function globRegExp(glob) {
  let g = String(glob);
  const folder = g.endsWith('/');
  if (folder) g = g.slice(0, -1);
  let re = '';
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i];
    if (c === '\\' && i + 1 < g.length) {
      re += reEscape(g[i + 1]);
      i += 1;
    } else if (c === '*' && g[i + 1] === '*') {
      const start = i === 0 || g[i - 1] === '/';
      if (start && g[i + 2] === '/') {
        re += '(?:[^/]*/)*';
        i += 2;
      } else if (start && i + 2 === g.length && re.endsWith('/')) {
        re = `${re.slice(0, -1)}(?:/.*)?`;
        i += 1;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = g.indexOf(']', i + 2);
      if (end < 0) re += '\\[';
      else {
        const body = g.slice(i + 1, end).replace(/[\\[\]]/g, '\\$&').replace(/^!/, '^');
        re += `[${body}]`;
        i = end;
      }
    } else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end < 0) re += '\\{';
      else {
        re += `(?:${g.slice(i + 1, end).split(',').map(reEscape).join('|')})`;
        i = end;
      }
    } else re += reEscape(c);
  }
  return new RegExp(`^${re}${folder ? '(?:/.*)?' : ''}$`);
}

/**
 * BRIEF-K9 item 3: the ONE file list of the lint layers, for init, record, verify and the ratchet counters: the
 * tracked files (git index) minus trust.json lint.ignore. A `!glob` entry takes files back (the last entry that matches
 * decides). Returns { files, ignored, perEntry: [{ glob, count }] } (count: tracked files that the entry matches).
 */
export function lintFiles(trust, root = ROOT) {
  const globs = Array.isArray(trust?.lint?.ignore) ? trust.lint.ignore.filter((x) => typeof x === 'string' && x) : [];
  const rules = globs.map((glob) => ({ glob, neg: glob.startsWith('!'), re: globRegExp(glob.replace(/^!/, '')), count: 0 }));
  const files = [];
  const ignored = [];
  for (const f of gitLs(root)) {
    let out = false;
    for (const r of rules) {
      if (!r.re.test(f)) continue;
      r.count += 1;
      out = !r.neg;
    }
    (out ? ignored : files).push(f);
  }
  return { files, ignored, perEntry: rules.map(({ glob, count }) => ({ glob, count })) };
}

/** The kit paths that must be committed (BRIEF-K7 item 9). */
export const KIT_PATHS = ['tools/trust', 'tools/lint', 'ops/jobs.json'];

/** BRIEF-K9 item 6: the kit paths that must be in git, AGENTS.md (its kit block) included. */
export const KIT_TRACKED = [...KIT_PATHS, 'AGENTS.md'];
const TEMP_WRITE = /\.tmp-\d+$/; // writeAtomic's temp name while a kit tool writes

/**
 * The files that the kit writes (templates/common, the baselines, caps, allowlist and trust.json). test/k9.test.mjs
 * checks the list against the templates folder.
 */
export const KIT_FILES = [
  'AGENTS.md', 'ops/jobs.json',
  ...['baseline.mjs', 'build-sources.mjs', 'deploy-guard.sh', 'deploy-info.mjs', 'deploy-wiring.mjs', 'go-lint.mjs', 'image-commit.sh',
    'jobs-check.mjs', 'jobs-lib.mjs', 'lib.mjs', 'lint-eslint.mjs', 'lint-ruff.mjs', 'output-scan.mjs', 'parity.mjs', 'pins.mjs',
    'public-paths.mjs', 'ratchet.mjs', 'site-check.mjs', 'step.mjs', 'tracked-out.mjs', 'typecheck.mjs', 'verify.mjs',
    'trust.json', 'ratchet-caps.json', 'allowlist-pins.json'].map((f) => `tools/trust/${f}`),
  ...['eslint.config.mjs', 'ruff.toml', 'eslint-suppressions.json', 'ruff-baseline.json', 'typecheck-baseline.json', 'staticcheck-baseline.json'].map((f) => `tools/lint/${f}`),
];

/**
 * BRIEF-K9 item 6: the kit files that git ignores (a repo that ignores *.md): git add skips them, so they never land.
 * Only the files that the kit writes count: another file that the owner keeps in tools/trust/ and ignores is no kit file.
 */
export function kitFilesIgnored(root = ROOT) {
  const r = run('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...KIT_TRACKED], { cwd: root, timeoutS: 60 });
  const kit = new Set(KIT_FILES);
  return r.code === 0 ? r.stdout.split('\0').filter((f) => f && !TEMP_WRITE.test(f) && kit.has(f)).sort() : [];
}

/**
 * BRIEF-K7 item 9: the kit files that are not in HEAD: untracked files (git does not ignore them) and files that are
 * staged but not committed. A tree whose kit files are not committed is no proof of what the repo holds. BRIEF-K9 item
 * 6: AGENTS.md counts too, and so do kit files that git ignores.
 */
export function kitFilesNotCommitted(root = ROOT) {
  const split = (r) => (r.code === 0 ? r.stdout.split('\0').filter(Boolean) : []);
  const others = split(run('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', ...KIT_TRACKED], { cwd: root, timeoutS: 60 }));
  const hasHead = run('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: root, timeoutS: 30 }).code === 0;
  const staged = split(hasHead
    ? run('git', ['diff', '--cached', '--name-only', '-z', '--diff-filter=A', 'HEAD', '--', ...KIT_TRACKED], { cwd: root, timeoutS: 60 })
    : run('git', ['ls-files', '-z', '--', ...KIT_TRACKED], { cwd: root, timeoutS: 60 }));
  return [...new Set([...others, ...staged, ...kitFilesIgnored(root)])].sort();
}

/**
 * BRIEF-K8 item 2: the files that git neither tracks nor ignores (`git status --porcelain -z --untracked-files=all`):
 * a `COPY . .` or a page build ships them. A nested git repo is one entry (`<folder>/`). Returns { ok, files } or
 * { ok: false, error } when git status fails (the caller refuses: no count is a guess).
 */
export function untrackedFiles(root = ROOT) {
  const r = run('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root, timeoutS: 120 });
  if (r.code !== 0 || r.error) return { ok: false, error: `git status failed (exit ${r.code ?? 'none'}): ${`${r.stderr}`.trim().split('\n')[0] || r.error?.code || 'no output'}` };
  const parts = r.stdout.split('\0');
  const files = [];
  for (let i = 0; i < parts.length; i += 1) {
    const e = parts[i];
    if (!e) continue;
    if (e.startsWith('?? ')) files.push(e.slice(3));
    else if (/[RC]/.test(e.slice(0, 2))) i += 1; // a rename or copy: the next field is the old path
  }
  return { ok: true, files: files.sort() };
}

/** A path for one output line: as it is, or as a JSON text when it holds a quote, a backslash or a control character. */
export const shownPath = (p) => (/[\u0000-\u001f\u007f"\\]/.test(p) ? JSON.stringify(p) : p);

export function gitHead(root = ROOT) {
  const r = run('git', ['rev-parse', 'HEAD'], { cwd: root, timeoutS: 30 });
  return r.code === 0 ? r.stdout.trim() : null;
}

export const lastLine = (text) => String(text ?? '').trim().split('\n').filter(Boolean).slice(-1)[0] ?? '';
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

// A pytest summary line, with or without the = signs (-q prints "179 passed, 1 warning in 9.82s"; BRIEF-K6 item 5).
const PYTEST = /^(?:=+ )?(?:\d+ (?:passed|failed|errors?|skipped|warnings?|deselected|xfailed|xpassed|rerun)(?:, | ))+in [\d.]+s\b.*$/;
// A plain runner line: "13 passed, 0 failed" or "=== 18 passed, 0 failed ===".
const PLAIN = /^[=\s-]*(\d+) passed, (\d+) failed[=\s-]*$/;

/**
 * Test counts from runner output (the hub contract patterns, and the pytest -q and plain lines of BRIEF-K6 item 5).
 * Returns { passed, failed } or null. The exit code stays the judge: a count never turns a red run green.
 */
export function parseTestCounts(text) {
  const t = String(text ?? '').replace(ANSI, '').slice(-65536);
  const v = /Tests\s+(?:(\d+) failed\s*\|\s*)?(?:(\d+) skipped\s*\|\s*)?(\d+) passed/.exec(t);
  if (v) return { passed: Number(v[3]), failed: Number(v[1] ?? 0) };
  const np = [...t.matchAll(/^(?:ℹ|#) pass (\d+)\s*$/gm)];
  if (np.length) {
    const nf = [...t.matchAll(/^(?:ℹ|#) fail (\d+)\s*$/gm)];
    return { passed: Number(np.at(-1)[1]), failed: Number(nf.at(-1)?.[1] ?? 0) };
  }
  const py = t.split('\n').filter((l) => PYTEST.test(l.trim()) || /=+ .* in [\d.]+s/.test(l)).at(-1);
  if (py) return { passed: Number(/(\d+) passed/.exec(py)?.[1] ?? 0), failed: Number(/(\d+) failed/.exec(py)?.[1] ?? 0) };
  const ran = /Ran (\d+) tests?/.exec(t);
  if (ran) {
    const f = /FAILED \((?:failures=(\d+))?(?:, )?(?:errors=(\d+))?/.exec(t);
    const failed = f ? Number(f[1] ?? 0) + Number(f[2] ?? 0) : 0;
    return { passed: Number(ran[1]) - failed, failed };
  }
  // BRIEF-K11 item 14 (B8 8): a plain line after a prefix text ("ALL CHECKS PASSED - 135 passed, 0 failed"), the
  // "<n>/<total> passed, <m> failed" and "<n>/<total> checks passed" forms; a loop over files prints one line per file,
  // so the plain lines add up. A last line that is the total of the lines before it (their sum, and a word such as
  // "Total" or two or more lines before it) is not counted again (K11 review 5).
  const lines = t.split('\n').map((l) => l.trim());
  const plain = lines.map((l) => PLAIN.exec(l) ?? PLAIN_PREFIX.exec(l)).filter(Boolean);
  if (plain.length) {
    const sum = (list) => list.reduce((a, m) => ({ passed: a.passed + Number(m[1]), failed: a.failed + Number(m[2]) }), { passed: 0, failed: 0 });
    const last = sum(plain.slice(-1));
    const before = sum(plain.slice(0, -1));
    const isTotal = last.passed === before.passed && last.failed === before.failed && (plain.length > 2 || /^\W*(?:grand |sub)?(?:total|all|sum|summary|overall|result)/i.test(plain.at(-1)[0]));
    return isTotal ? last : sum(plain);
  }
  const slash = lines.map((l) => SLASH.exec(l)).filter(Boolean).at(-1);
  if (slash) return { passed: Number(slash[1]), failed: slash[3] !== undefined ? Number(slash[3]) : Number(slash[2]) - Number(slash[1]) };
  return null;
}
const PLAIN_PREFIX = /^[A-Za-z][^\d]*?[\s:\u2014-]\s*(\d+) passed, (\d+) failed[=\s.-]*$/;
const SLASH = /^(?:[A-Za-z][^\d]*?[\s:]\s*)?(\d+)\/(\d+) (?:checks |tests )?passed(?:, (\d+) failed)?[=\s.-]*$/;

/** A summary the hub accepts: at most 120 chars, ^[A-Za-z0-9 ./:,()%=+-]+$, holds a digit. */
export function hubSafe(text, fallbackCount = 1) {
  let s = String(text ?? '').replace(/[^A-Za-z0-9 ./:,()%=+-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!/\d/.test(s)) s = `${s} (${fallbackCount})`.trim();
  if (s.length > 120) s = `${s.slice(0, 116).trim()} ...`;
  if (!/\d/.test(s)) s = `${s.slice(0, 110)} (${fallbackCount})`;
  return s;
}

/**
 * A literal path as a glob for ESLint (minimatch): the glob characters [ ] * ? { } ( ) ! get a backslash, so
 * `functions/s/[slug].ts` matches only that file (BRIEF-K4 items 4 and 6).
 */
export const globEscape = (path) => String(path).replace(/[[\]*?{}()!\\]/g, '\\$&');

/**
 * JSON with comments and trailing commas (tsconfig.json, wrangler.jsonc). Comments and commas inside strings stay
 * ("src/**\/*.ts"). Throws like JSON.parse on other errors (BRIEF-K4 items 10 and 12).
 */
export function parseJsonc(text) {
  const t = String(text);
  let out = '';
  for (let i = 0; i < t.length; i += 1) {
    const c = t[i];
    if (c === '"') {
      let j = i + 1;
      while (j < t.length && t[j] !== '"') j += t[j] === '\\' ? 2 : 1;
      out += t.slice(i, j + 1);
      i = j;
    } else if (c === '/' && t[i + 1] === '/') {
      while (i < t.length && t[i] !== '\n') i += 1;
      out += '\n';
    } else if (c === '/' && t[i + 1] === '*') {
      const end = t.indexOf('*/', i + 2);
      i = end < 0 ? t.length : end + 1;
      out += ' ';
    } else out += c;
  }
  // Trailing commas: a comma before } or ] (strings are intact, so look only outside them).
  let res = '';
  for (let i = 0; i < out.length; i += 1) {
    const c = out[i];
    if (c === '"') {
      let j = i + 1;
      while (j < out.length && out[j] !== '"') j += out[j] === '\\' ? 2 : 1;
      res += out.slice(i, j + 1);
      i = j;
    } else if (c === ',' && /^\s*[}\]]/.test(out.slice(i + 1, i + 200))) continue;
    else res += c;
  }
  return JSON.parse(res);
}

/**
 * A line without the quoted message text of echo and printf (BRIEF-K5 item 8a): `echo "npx cache cleaned"` prints
 * text, it does not run npx. The command words stay. Double-quoted text with $(...) or backticks stays too: the shell
 * runs what is inside.
 */
export function withoutEchoText(line) {
  return String(line).replace(/\b(echo|printf)((?:\s+-[A-Za-z]+)*)\s+(["'])((?:\\.|(?!\3)[^\\])*)\3/g,
    (all, cmd, flags, quote, text) => (quote === '"' && /\$\(|`/.test(text) ? all : `${cmd}${flags}`));
}

/** Repo-relative posix path. */
export const relTo = (root, p) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p);

/** A JSON result line for step.mjs: { ok, summary, notes, counts? }. */
export function result(ok, summary, notes = [], extra = {}) {
  return { ok, summary, notes, ...extra };
}

/** Why trust.json build.env is not an object of string values, or null (BRIEF-K3 item A2). */
export function buildEnvProblem(trust) {
  const e = trust.build?.env;
  if (e === undefined || e === null) return null;
  if (typeof e !== 'object' || Array.isArray(e)) return 'trust.json build.env is not an object of string values';
  const bad = Object.keys(e).find((k) => typeof e[k] !== 'string');
  return bad === undefined ? null : `trust.json build.env.${bad} is not a string (${JSON.stringify(e[bad])}): use a string value`;
}

/**
 * BRIEF-K7 item 4: the caller's interpreter settings never reach a step, a test or a build: a PYTHONPATH with a module
 * of a standard name, a PYTHONHOME of another Python, a VIRTUAL_ENV, NODE_OPTIONS and NODE_PATH change what runs. A
 * repo that needs one of them sets it in trust.json build.env (it reaches the tests and the build). NODE_TEST_CONTEXT
 * goes too (set when verify itself runs under node --test; it hides the child's counts).
 */
export const CALLER_ONLY_ENV = ['PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_TEST_CONTEXT'];
export function cleanEnv(base = process.env) {
  const env = { ...base };
  for (const k of CALLER_ONLY_ENV) delete env[k];
  return env;
}

/** The repo's main tree: the parent of the git common dir, so it is the same in every worktree. */
export function repoRoot() {
  const r = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (r.code !== 0) throw new Error(`git rev-parse --git-common-dir failed: ${r.stderr.trim()}`);
  return dirname(r.stdout.trim());
}

/**
 * The build environment of parity.mjs AND of the verify --full build step (BRIEF-K4 item 1): the caller's env (or
 * `base`), CI=1, no NODE_TEST_CONTEXT, then trust.json build.env (a repo value wins). ${KIT_REPO_ROOT} in a value is
 * the repo's main tree (BRIEF-K3 item A2; for example GAME_ROOT=${KIT_REPO_ROOT}/../game, a sibling repo).
 * Throws with the buildEnvProblem reason when build.env is not an object of string values. The verify tests step
 * uses it too (BRIEF-K5 item 4), with `ci: false`: it adds build.env and keeps the caller's CI as before.
 */
export function buildEnv(trust, base = process.env, { ci = true } = {}) {
  const why = buildEnvProblem(trust);
  if (why) throw new Error(why);
  const env = ci ? { ...cleanEnv(base), CI: '1' } : cleanEnv(base);
  const extra = Object.entries(trust.build?.env ?? {});
  const root = extra.some(([, v]) => v.includes('${KIT_REPO_ROOT}')) ? repoRoot() : null;
  for (const [k, v] of extra) env[k] = v.replaceAll('${KIT_REPO_ROOT}', root);
  return env;
}

export function isMain(meta) {
  return Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(meta.url);
}
