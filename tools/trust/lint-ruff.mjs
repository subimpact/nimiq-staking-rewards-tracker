#!/usr/bin/env node
// ruff layer (written by trust-kit): tools/lint/ruff.toml (named rules) with the kit's pinned ruff
// (host file toolchain_ruff). Old hits are counted per file and rule in tools/lint/ruff-baseline.json
// (a ruff-ratchet shape): above the count fails, a pair that is gone fails as stale, a lower count
// reminds. Never add a suppression comment to a product file for an old hit.
//
//   node tools/trust/lint-ruff.mjs --record   create (first time) or lower the baseline (never raises)
// Node built-ins only.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { hostPath, isMain, readJsonOr, readTrust, relTo, result, ROOT, run, writeAtomic } from './lib.mjs';

export const BASELINE_REL = 'tools/lint/ruff-baseline.json';
const CONFIG_REL = 'tools/lint/ruff.toml';
const DOC = 'Old ruff hits per file and rule code (tools/lint/ruff.toml). Written only by trust-kit (init / record); never hand-edit. It can only shrink.';

export function ruffHits(trust) {
  const bin = hostPath('toolchain_ruff'); // env TRUST_RUFF wins (BRIEF-K6 item 1)
  if (!existsSync(bin)) return { problem: `ruff: toolchain missing: ${bin}; run: ask the orchestrator to install the kit toolchains (host file toolchain_ruff)` };
  const dirs = [...new Set(trust.units.filter((u) => u.stack === 'python').map((u) => u.dir))];
  if (!dirs.length) return { hits: [] };
  const r = run(bin, ['check', '--config', CONFIG_REL, '--output-format', 'json', '--no-cache', '--quiet', '--exit-zero', ...dirs], { timeoutS: 300 });
  if (r.timedOut) return { problem: 'ruff: timed out' };
  if (r.code !== 0) return { problem: `ruff: exit ${r.code}: ${r.stderr.trim().split('\n')[0]}` };
  let raw;
  try {
    raw = JSON.parse(r.stdout || '[]');
  } catch {
    return { problem: `ruff gave no JSON: ${r.stdout.slice(0, 200)}` };
  }
  return { hits: raw.map((h) => ({ file: relTo(ROOT, h.filename), line: h.location?.row ?? 0, code: h.code ?? 'syntax-error', message: h.message })) };
}

const countsOf = (hits) => {
  const out = {};
  for (const h of hits) {
    out[h.file] ??= {};
    out[h.file][h.code] = (out[h.file][h.code] ?? 0) + 1;
  }
  return out;
};

export const baselineTotal = (files) => Object.values(files ?? {}).reduce((n, c) => n + Object.values(c).reduce((a, b) => a + b, 0), 0);

export async function runStep({ trust }) {
  const { hits, problem } = ruffHits(trust);
  if (problem) return result(false, 'ruff problem (1)', [problem]);
  const base = readJsonOr(join(ROOT, BASELINE_REL), null);
  if (!base) return result(false, 'baseline missing (1 file)', [`ruff: ${BASELINE_REL} is missing: run trust-kit record ${trust.repo?.name} ruff`]);
  const now = countsOf(hits);
  const notes = [];
  let fresh = 0;
  let stale = 0;
  const name = trust.repo?.name ?? '<repo>';
  for (const [file, codes] of Object.entries(now)) {
    for (const [code, n] of Object.entries(codes)) {
      const allowed = base.files?.[file]?.[code] ?? 0;
      if (n > allowed) {
        fresh += 1;
        for (const h of hits.filter((x) => x.file === file && x.code === code).slice(0, 10)) notes.push(`ruff: ${h.file}:${h.line} ${h.code} ${h.message}`);
        notes.push(`ruff: ^ ${file} ${code}: ${n} now, ${allowed} in the baseline: fix the new hit at the root cause (no suppression comment, no baseline raise). See trust-kit docs/RULES.md#ruff`);
      }
    }
  }
  for (const [file, codes] of Object.entries(base.files ?? {})) {
    for (const [code, allowed] of Object.entries(codes)) {
      const n = now[file]?.[code] ?? 0;
      if (n === 0) {
        stale += 1;
        notes.push(`ruff: stale baseline entry ${file} ${code} no longer occurs (good): run trust-kit record ${name} ruff to shrink ${BASELINE_REL}, and commit it (see trust-kit docs/RULES.md#baselines)`);
      } else if (n < allowed) notes.push(`note  ruff: ${file} ${code} dropped from ${allowed} to ${n}: run trust-kit record ${name} ruff to shrink the baseline`);
    }
  }
  const bt = baselineTotal(base.files);
  return result(fresh === 0 && stale === 0, `${hits.length} hits, baseline ${bt}, ${fresh} new, ${stale} stale`, notes, { counts: { ruffBaseline: bt } });
}

export function record(trust = readTrust()) {
  const { hits, problem } = ruffHits(trust);
  if (problem) return { ok: false, message: problem };
  const file = join(ROOT, BASELINE_REL);
  const base = readJsonOr(file, null);
  const now = countsOf(hits);
  let files = now;
  if (base && !base.pending) {
    files = {};
    for (const [f, codes] of Object.entries(base.files ?? {})) {
      for (const [code, allowed] of Object.entries(codes)) {
        const n = Math.min(allowed, now[f]?.[code] ?? 0);
        if (n > 0) (files[f] ??= {})[code] = n;
      }
    }
  }
  const sorted = Object.fromEntries(Object.keys(files).sort().map((f) => [f, Object.fromEntries(Object.keys(files[f]).sort().map((c) => [c, files[f][c]]))]));
  writeAtomic(file, `${JSON.stringify({ _doc: DOC, files: sorted }, null, 2)}\n`);
  return { ok: true, message: `ruff: ${base ? 'shrunk to' : 'recorded'} ${baselineTotal(sorted)} hits in ${BASELINE_REL}` };
}

if (isMain(import.meta)) {
  if (process.argv.includes('--record')) {
    const r = record();
    console.log(r.message);
    process.exitCode = r.ok ? 0 : 1;
  } else {
    const r = await runStep({ trust: readTrust() });
    for (const n of r.notes) console.log(n);
    console.log(`ruff: ${r.summary}`);
    process.exitCode = r.ok ? 0 : 1;
  }
}
