#!/usr/bin/env node
// Escape-hatch ratchet (Foundation v1 part 2), written by trust-kit.
// Counts escape hatches in tracked source files (git ls-files; node_modules, dist, .astro, vendored and generated
// files skipped) and the sizes of the lint baselines. Only the counters that apply to the stack are counted
// (trust.json "counters"). Compared with tools/trust/ratchet-caps.json:
//   above a cap: FAIL with the count, the cap and the files (first line per file);
//   below a cap: a reminder to lower the cap (no failure);
//   an unknown key or a missing counter in the caps file: FAIL.
//
//   node tools/trust/ratchet.mjs               compare
//   node tools/trust/ratchet.mjs --init-caps   write the caps file with today's counts (keeps existing caps)
// This file is not scanned (its own patterns would count). Node built-ins only.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { isMain, lintFiles, readJsonOr, readTrust, result, ROOT, run, TRUST_REL, writeAtomic } from './lib.mjs';

export const CAPS_REL = 'tools/trust/ratchet-caps.json';
const SELF_REL = 'tools/trust/ratchet.mjs';
const JS = /\.(js|mjs|cjs|jsx|ts|tsx|mts|cts|astro|vue|svelte|html)$/;
const TS = /\.(ts|tsx|mts|cts|astro|vue|svelte)$/;
const PY = /\.py$/;
const GO = /\.go$/;
const SKIP = /(^|\/)(node_modules|dist|\.astro|vendor|third_party|\.venv|venv|__pycache__|\.deploy-snapshots|playwright-report)\//;
const GENERATED = /(^\/\/ Code generated .* DO NOT EDIT\.$)|@generated\b/m;
// Directive texts are built at run time, so this file does not count itself if it is ever scanned.
const D = { ed: ['eslint', 'disable'].join('-'), ti: ['@ts', 'ignore'].join('-'), te: ['@ts', 'expect', 'error'].join('-'), tn: ['@ts', 'nocheck'].join('-') };
const NOQA = new RegExp(`#\\s*${['no', 'qa'].join('')}\\b`, 'i');
const TYPE_IGNORE = new RegExp(`#\\s*type:\\s*${'ignore'}\\b`);
const NOLINT = new RegExp(`//\\s*${['no', 'lint'].join('')}\\b`);
const AS_ANY = new RegExp(`\\bas ${'any'}\\b`);

/** Line patterns per counter: test(line) and the file extensions they apply to. */
export const PATTERNS = {
  eslintDisable: { ext: JS, test: (l) => l.includes(D.ed) },
  eslintDisableNoReason: { ext: JS, test: (l) => l.includes(D.ed) && !/ -- \S/.test(l) },
  tsIgnore: { ext: JS, test: (l) => l.includes(D.ti) },
  tsExpectError: { ext: JS, test: (l) => l.includes(D.te) },
  tsNocheck: { ext: JS, test: (l) => l.includes(D.tn) },
  asAny: { ext: TS, test: (l) => AS_ANY.test(l) },
  noqa: { ext: PY, test: (l) => NOQA.test(l) },
  typeIgnore: { ext: PY, test: (l) => TYPE_IGNORE.test(l) },
  nolint: { ext: GO, test: (l) => NOLINT.test(l) },
};

/** Baseline sizes: counter -> function(root) giving the number of old findings held. */
const sumCounts = (obj) => Object.values(obj ?? {}).reduce((n, rules) => n + Object.values(rules).reduce((a, r) => a + (typeof r === 'number' ? r : (r.count ?? 0)), 0), 0);
export const BASELINES = {
  eslintSuppressions: (root) => sumCounts(readJsonOr(join(root, 'tools/lint/eslint-suppressions.json'), {})),
  ruffBaseline: (root) => sumCounts(readJsonOr(join(root, 'tools/lint/ruff-baseline.json'), { files: {} }).files),
  typecheckBaseline: (root) => (readJsonOr(join(root, 'tools/lint/typecheck-baseline.json'), { entries: [] }).entries ?? []).reduce((n, e) => n + (e.count ?? 1), 0),
  staticcheckBaseline: (root) => (readJsonOr(join(root, 'tools/lint/staticcheck-baseline.json'), { entries: [] }).entries ?? []).reduce((n, e) => n + (e.count ?? 1), 0),
};

/** The counted files: the lint file list (lib.mjs lintFiles: tracked minus lint.ignore, BRIEF-K9 item 3) minus kit skips. */
export function sourceFiles(root = ROOT, trust = readTrust(root)) {
  return lintFiles(trust, root).files.filter((f) => f !== SELF_REL && !SKIP.test(f) && !/\.min\.js$/.test(f) && existsSync(join(root, f)));
}

/**
 * BRIEF-K9 item 3: an ignore entry must not hide code by accident. One note per lint.ignore entry with the number of
 * tracked files it leaves out; an entry that matches 0 tracked files is a finding (a typo, or code that moved).
 */
export function ignoreNotes(trust, root = ROOT) {
  const notes = [];
  const failures = [];
  for (const { glob, count } of lintFiles(trust, root).perEntry) {
    if (count === 0) failures.push(`ratchet: trust.json lint.ignore ${JSON.stringify(glob)} matches 0 tracked files: fix or remove the entry (an ignore entry must name files that exist)`);
    else notes.push(`note  ratchet: trust.json lint.ignore ${JSON.stringify(glob)} leaves out ${count} tracked files (lint, baselines and counters)`);
  }
  return { notes, failures };
}

/** Count the counters of this repo. Returns { counts, files: { counter: [{ file, line, count }] } }. */
export function countEscapeHatches(trust, root = ROOT) {
  const wanted = trust.counters ?? [];
  const counts = {};
  const files = {};
  for (const k of wanted) {
    counts[k] = 0;
    files[k] = [];
  }
  const linePats = wanted.filter((k) => PATTERNS[k]);
  if (linePats.length) {
    for (const rel of sourceFiles(root, trust)) {
      if (!linePats.some((k) => PATTERNS[k].ext.test(rel))) continue;
      let text;
      try {
        text = readFileSync(join(root, rel), 'utf8');
      } catch {
        continue;
      }
      if (GENERATED.test(text.slice(0, 2000))) continue;
      const lines = text.split('\n');
      for (const k of linePats) {
        if (!PATTERNS[k].ext.test(rel)) continue;
        let n = 0;
        let first = 0;
        lines.forEach((l, i) => {
          if (PATTERNS[k].test(l)) {
            n += 1;
            if (!first) first = i + 1;
          }
        });
        if (n) {
          counts[k] += n;
          files[k].push({ file: rel, line: first, count: n });
        }
      }
    }
  }
  for (const k of wanted) if (BASELINES[k]) counts[k] = BASELINES[k](root);
  return { counts, files };
}

/** Compare counts with caps. Pure function. */
export function compareCaps(counts, caps, files = {}) {
  const failures = [];
  const reminders = [];
  for (const [kind, cap] of Object.entries(caps)) {
    if (kind.startsWith('_') || kind === 'floors') continue;
    const n = counts[kind];
    if (n === undefined) {
      failures.push({ kind, message: `${CAPS_REL}: unknown counter "${kind}" (not counted for this stack): remove the key; caps hold only the counters in trust.json "counters"` });
    } else if (!Number.isInteger(cap)) {
      failures.push({ kind, message: `${CAPS_REL}: cap for "${kind}" is not an integer` });
    } else if (n > cap) {
      const where = (files[kind] ?? []).slice().sort((a, b) => b.count - a.count).slice(0, 20).map((f) => `${f.file}:${f.line} (${f.count})`).join(', ');
      failures.push({ kind, count: n, cap, message: `${kind}: ${n} is above the cap ${cap}.${where ? ` Files: ${where}.` : ''} Remove the new escape hatch and fix the root cause; never raise the cap (see trust-kit docs/RULES.md#ratchet)` });
    } else if (n < cap) {
      reminders.push({ kind, count: n, cap, message: `${kind}: ${n} is below the cap ${cap}. Lower the cap in ${CAPS_REL} to ${n} (good: it went down).` });
    }
  }
  for (const kind of Object.keys(counts)) {
    if (!(kind in caps)) failures.push({ kind, message: `${CAPS_REL}: no cap for "${kind}": add it with today's count (${counts[kind]}) by re-running trust-kit init` });
  }
  return { failures, reminders };
}

const isCapKey = (k) => !k.startsWith('_') && k !== 'floors';
const short = (c) => (c ? c.slice(0, 7) : 'the working tree');
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * trust.json cap_raises (BRIEF-K7 item 1): [{ key, to, reason, date }], a raise that the owner accepts. Returns
 * { entries, problems }: a bad entry is a problem (fail closed), never a silent accept.
 */
export function capRaises(trust) {
  const list = trust?.cap_raises;
  if (list === undefined) return { entries: [], problems: [] };
  if (!Array.isArray(list)) return { entries: [], problems: [`${TRUST_REL} cap_raises is not a list of { key, to, reason, date }`] };
  const entries = [];
  const problems = [];
  list.forEach((e, i) => {
    const at = `${TRUST_REL} cap_raises[${i}]`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) problems.push(`${at} is not an object { key, to, reason, date }`);
    else if (typeof e.key !== 'string' || !e.key) problems.push(`${at}: key must be a counter name`);
    else if (!Number.isInteger(e.to)) problems.push(`${at}: to must be the new cap (an integer)`);
    else if (typeof e.reason !== 'string' || e.reason.trim().length < 10) problems.push(`${at}: reason must say why (10 or more characters)`);
    else if (typeof e.date !== 'string' || !DATE.test(e.date)) problems.push(`${at}: date must be YYYY-MM-DD`);
    else entries.push(e);
  });
  return { entries, problems };
}

const git = (root, args) => run('git', args, { cwd: root, timeoutS: 60 });
function jsonAt(root, rev, rel) {
  const r = git(root, ['show', `${rev}:${rel}`]);
  if (r.code !== 0) return undefined;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

/**
 * BRIEF-K7 item 1: a cap must never go up. The caps of every commit on this branch that changed the caps file (oldest
 * first), then the working tree (a change that is not committed), give the lowest cap of each key. A cap that is above
 * that lowest value fails, with the key, both values and the commit. A raise counts as accepted only when the same
 * commit (or the working tree) also changes `kit` in trust.json (a kit update with a new rule), or when trust.json
 * cap_raises has { key, to } with `to` equal to the raised cap; an accepted raise starts a new lowest value.
 * A shallow clone, or a caps file that no commit holds yet: a note (no history to compare). Returns { failures, notes }.
 */
export function capHistory(root, caps, trust) {
  const failures = [];
  const notes = [];
  const { entries, problems } = capRaises(trust);
  for (const p of problems) failures.push(`ratchet: ${p}: fix it or remove it (see trust-kit docs/RULES.md#ratchet)`);
  for (const e of entries) notes.push(`note  ratchet: cap raise accepted by ${TRUST_REL} cap_raises: ${e.key} to ${e.to} (${e.date}): ${e.reason.trim()}${caps[e.key] === e.to ? '' : ` (the cap is now ${caps[e.key]}: remove the entry when no commit needs it)`}`);
  if (git(root, ['rev-parse', '--is-shallow-repository']).stdout.trim() === 'true') {
    notes.push(`note  ratchet: shallow clone: the cap history of ${CAPS_REL} is not checked (a full clone checks it)`);
    return { failures, notes };
  }
  const log = git(root, ['log', '--format=%H %P', '--reverse', '--topo-order', 'HEAD', '--', CAPS_REL]);
  const commits = log.code === 0 ? log.stdout.split('\n').filter(Boolean).map((l) => l.split(' ')) : [];
  if (!commits.length) {
    notes.push(`note  ratchet: no commit holds ${CAPS_REL} yet: the cap history starts with the first commit`);
    return { failures, notes };
  }
  const kitOf = (t) => (t && typeof t === 'object' ? t.kit ?? null : null);
  const states = commits.map(([c, parent]) => ({
    commit: c,
    caps: jsonAt(root, c, CAPS_REL),
    kitChanged: kitOf(jsonAt(root, c, TRUST_REL)) !== kitOf(parent ? jsonAt(root, parent, TRUST_REL) : null),
  }));
  const head = jsonAt(root, 'HEAD', CAPS_REL);
  if (JSON.stringify(head) !== JSON.stringify(caps)) {
    states.push({ commit: null, caps, kitChanged: kitOf(trust) !== kitOf(jsonAt(root, 'HEAD', TRUST_REL)) });
  }
  if (states.length < 2) notes.push(`note  ratchet: one commit holds ${CAPS_REL}: no earlier cap to compare yet`);
  const low = {};
  for (const s of states) {
    if (!s.caps || typeof s.caps !== 'object' || Array.isArray(s.caps)) continue; // a commit whose caps file did not parse
    for (const [k, v] of Object.entries(s.caps)) {
      if (!isCapKey(k) || !Number.isInteger(v)) continue;
      const was = low[k];
      if (!was || v < was.value) low[k] = { value: v, commit: s.commit };
      else if (v > was.value && (s.kitChanged || entries.some((e) => e.key === k && e.to === v))) low[k] = { value: v, commit: s.commit };
    }
  }
  for (const [k, v] of Object.entries(caps)) {
    if (!isCapKey(k) || !Number.isInteger(v) || !low[k] || v <= low[k].value) continue;
    failures.push(`ratchet: ${k}: the cap ${v} is above ${low[k].value}, the lowest cap of an earlier commit (${short(low[k].commit)}): never raise a cap: set it back to ${low[k].value}. A kit update that finds old problems raises it in the commit that changes trust.json kit, or the owner adds trust.json cap_raises { "key": "${k}", "to": ${v}, "reason": "...", "date": "YYYY-MM-DD" } (see trust-kit docs/RULES.md#ratchet)`);
  }
  return { failures, notes };
}

const DOC = 'Caps for escape hatches in tracked source files and for the lint baseline sizes, counted by tools/trust/ratchet.mjs (trust-kit). Set to the counts at trust-kit init. Lower a cap when the count drops; never raise one.';

export function initCaps(trust = readTrust(), root = ROOT) {
  const { counts } = countEscapeHatches(trust, root);
  const file = join(root, CAPS_REL);
  const prev = readJsonOr(file, null);
  const caps = { _doc: prev?._doc ?? DOC };
  for (const k of trust.counters ?? []) caps[k] = prev && Number.isInteger(prev[k]) ? prev[k] : counts[k];
  if (prev?.floors) caps.floors = prev.floors;
  writeAtomic(file, `${JSON.stringify(caps, null, 2)}\n`);
  return caps;
}

export async function runStep({ trust }) {
  const capsFile = join(ROOT, CAPS_REL);
  if (!existsSync(capsFile)) return result(false, 'caps missing (1 file)', [`ratchet: ${CAPS_REL} is missing: re-run trust-kit init (it writes today's counts)`]);
  const caps = JSON.parse(readFileSync(capsFile, 'utf8'));
  const { counts, files } = countEscapeHatches(trust);
  const { failures, reminders } = compareCaps(counts, caps, files);
  const hist = capHistory(ROOT, caps, trust);
  const ign = ignoreNotes(trust);
  const notes = [...failures.map((f) => `ratchet: ${f.message}`), ...hist.failures, ...ign.failures, ...reminders.map((r) => `note  ratchet: ${r.message}`), ...hist.notes, ...ign.notes];
  const raised = hist.failures.length ? `, ${hist.failures.length} caps raised` : '';
  const empty = ign.failures.length ? `, ${ign.failures.length} ignore entries match 0 files` : '';
  return result(failures.length + hist.failures.length + ign.failures.length === 0, `${failures.length} above cap, ${reminders.length} below cap${raised}${empty}, ${Object.keys(counts).length} counters`, notes, { counts });
}

if (isMain(import.meta)) {
  const trust = readTrust();
  if (process.argv.includes('--init-caps')) {
    const caps = initCaps(trust);
    console.log(`ratchet: caps written to ${CAPS_REL}: ${Object.entries(caps).filter(([k]) => !k.startsWith('_')).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  } else {
    const r = await runStep({ trust });
    if (process.argv.includes('--json')) console.log(JSON.stringify(r, null, 2));
    else {
      for (const n of r.notes) console.log(n);
      console.log(`ratchet: ${r.summary}`);
    }
    process.exitCode = r.ok ? 0 : 1;
  }
}
