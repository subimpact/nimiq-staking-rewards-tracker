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

import { gitLs, isMain, readJsonOr, readTrust, result, ROOT, writeAtomic } from './lib.mjs';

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

export function sourceFiles(root = ROOT, extraSkip = []) {
  const skips = extraSkip.map((g) => g.replace(/\/\*\*$/, '/'));
  return gitLs(root).filter((f) => f !== SELF_REL && !SKIP.test(f) && !/\.min\.js$/.test(f)
    && !skips.some((s) => f.startsWith(s)) && existsSync(join(root, f)));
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
    for (const rel of sourceFiles(root, trust.lint?.ignore ?? [])) {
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
  const notes = [...failures.map((f) => `ratchet: ${f.message}`), ...reminders.map((r) => `note  ratchet: ${r.message}`)];
  return result(failures.length === 0, `${failures.length} above cap, ${reminders.length} below cap, ${Object.keys(counts).length} counters`, notes, { counts });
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
