#!/usr/bin/env node
// Output scan (written by trust-kit): fails when a built file holds a credential NAME or a token shape, or
// when a file named .env*, *.key or *.pem is in the output. It prints the file, the line and the pattern id,
// NEVER the matched text. Node built-ins only.
//
// trust.json output_scan.allow (BRIEF-K4 item 2): a list of { file: <glob>, rule: <pattern id>, match: <exact
// text>, reason: <text> }. A hit whose file matches the glob (repo-relative; * and ? stay in one folder, ** crosses
// folders), whose id is the rule and whose matched text is exactly match, is allowlisted (a note, not a failure).
// An entry that allows no hit is stale and fails the step (the same rule as the pins allowlist).
//
//   node tools/trust/output-scan.mjs <dir> [--json]   (applies the allow entries; a stale entry is a note only)
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import { isMain, readTrust, relTo, result, ROOT } from './lib.mjs';

// Pattern sources are split so that this file does not hold a token shape itself. A token shape starts at a left
// boundary (no letter, digit, _ or - before it), so a class name such as "mask-image-linear-from-pos" (tailwind-merge
// in a Next.js bundle: "ma" + "sk-...") is not an sk- token (BRIEF-K4 item 2). The credential names keep no boundary:
// MY_CLOUDFLARE_API_TOKEN is still a credential name.
const LEFT = '(?<![A-Za-z0-9_-])';
export const PATTERNS = [
  ['cloudflare-api-token-name', ['CLOUDFLARE', 'API', 'TOKEN'].join('_')],
  ['github-api-token-name', ['GITHUB', 'API', 'TOKEN'].join('_')],
  ['github-token-name', `${['GITHUB', 'TOKEN'].join('_')}(?![A-Z_])`],
  ['matrix-access-token-name', ['MATRIX', 'ACCESS', 'TOKEN'].join('_')],
  ['matrix-syt-token', `${LEFT}${'sy'}t_[A-Za-z0-9_]{10,}`],
  ['github-ghp-token', `${LEFT}${'gh'}p_[A-Za-z0-9]{30,}`],
  ['github-pat', `${LEFT}${'github'}_pat_`],
  ['private-key-block', `${'BEGIN'} [A-Z ]*PRIVATE KEY`],
  ['sk-token', `${LEFT}${'s'}k-[A-Za-z0-9_-]{20,}`],
  ['aws-access-key', `${LEFT}${'AK'}IA[0-9A-Z]{16}`],
  ['google-api-key', `${LEFT}${'AI'}za[0-9A-Za-z_-]{35}`],
  ['slack-token', `${LEFT}${'xo'}x[abprs]-`],
  ['stripe-live-key', `${LEFT}(?:sk|rk)_${'live'}_`],
  ['apify-token', `${LEFT}${'apify'}_api_`],
].map(([id, src]) => ({ id, re: new RegExp(src, 'g') }));
const NAMES = [['file-name-env', /^\.env/], ['file-name-key', /\.key$/], ['file-name-pem', /\.pem$/]];
const MAX = 64 * 1024 * 1024;

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else if (st.isFile()) out.push(p);
  }
  return out;
}

/** A repo-relative glob as a RegExp: ** crosses folders, * and ? stay in one folder, {a,b} is a choice. */
export function globRe(glob) {
  let re = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i += 1;
      if (glob[i + 1] === '/') {
        i += 1;
        re += '(?:.*/)?';
      } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') {
      depth += 1;
      re += '(?:';
    } else if (c === '}' && depth > 0) {
      depth -= 1;
      re += ')';
    } else if (c === ',' && depth > 0) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Why an output_scan.allow list is not valid, or null. */
export function allowProblem(allow) {
  if (allow === undefined || allow === null) return null;
  if (!Array.isArray(allow)) return 'trust.json output_scan.allow is not a list';
  const ids = new Set([...PATTERNS.map((p) => p.id), ...NAMES.map(([id]) => id)]);
  for (const [i, e] of allow.entries()) {
    if (!e || ['file', 'rule', 'match', 'reason'].some((k) => typeof e[k] !== 'string' || !e[k].trim())) return `trust.json output_scan.allow[${i}] needs file, rule, match and reason (non-empty strings)`;
    if (!ids.has(e.rule)) return `trust.json output_scan.allow[${i}].rule "${e.rule}" is not a pattern id (${[...ids].join(', ')})`;
  }
  return null;
}

/** Every match in the output: [{ file, line, id, text }] (text stays in memory; it is never printed). */
function matches(dir) {
  const out = [];
  for (const p of walk(dir)) {
    const file = relTo(ROOT, p);
    for (const [id, re] of NAMES) if (re.test(basename(p))) out.push({ file, line: 0, id, text: basename(p) });
    if (statSync(p).size > MAX) continue;
    const text = readFileSync(p).toString('latin1');
    for (const { id, re } of PATTERNS) {
      let line = 1;
      let from = 0;
      for (const m of text.matchAll(re)) {
        for (let k = text.indexOf('\n', from); k !== -1 && k < m.index; k = text.indexOf('\n', k + 1)) {
          line += 1;
          from = k + 1;
        }
        out.push({ file, line, id, text: m[0] });
      }
    }
  }
  return out;
}

/**
 * Scan with an allow list. Returns { hits: [{ file, line, id }] (the first line of each file and id that is not
 * allowed), allowed: [{ file, line, id, reason }], stale: [entry] }. Never the matched text.
 */
export function scanAll(dir, allow = []) {
  const rules = allow.map((e) => ({ ...e, re: globRe(e.file) }));
  const used = new Set();
  const hits = [];
  const allowed = [];
  const seen = new Set();
  for (const m of matches(dir)) {
    const i = rules.findIndex((e) => e.rule === m.id && e.match === m.text && e.re.test(m.file));
    if (i >= 0) {
      used.add(i);
      allowed.push({ file: m.file, line: m.line, id: m.id, reason: rules[i].reason });
      continue;
    }
    const key = `${m.file}\u0000${m.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({ file: m.file, line: m.line, id: m.id });
  }
  return { hits, allowed, stale: allow.filter((_, i) => !used.has(i)) };
}

/** Returns [{ file, line, id }] (never the text), with no allow list. */
export function scan(dir) {
  return scanAll(dir).hits;
}

const message = (h) => `${h.file}${h.line ? `:${h.line}` : ''} ${h.id}: a credential name or token shape is in the built output; remove it from the source or the build env and rotate the credential if it is real (see trust-kit docs/RULES.md#output-scan)`;
const allowedNote = (a) => `note  output-scan: allowlisted: ${a.file}${a.line ? `:${a.line}` : ''} ${a.id} (${a.reason})`;
const staleNote = (e) => `output-scan: stale allow entry ${e.file} ${e.rule} matches no hit: remove it from trust.json output_scan.allow (see trust-kit docs/RULES.md#output-scan)`;

export async function runStep({ trust }) {
  const out = trust.build?.out ?? 'dist';
  const dir = join(ROOT, out);
  const why = allowProblem(trust.output_scan?.allow);
  if (why) return result(false, 'bad output_scan.allow (1 entry)', [`output-scan: ${why} (see trust-kit docs/RULES.md#output-scan)`]);
  if (!existsSync(dir)) return result(false, `no build output in ${out} (0 files)`, [`output-scan: ${out} is missing: it runs after the build step (verify --full)`]);
  const { hits, allowed, stale } = scanAll(dir, trust.output_scan?.allow ?? []);
  const notes = [...hits.map((h) => `output-scan: ${message(h)}`), ...allowed.map(allowedNote), ...stale.map(staleNote)];
  return result(hits.length === 0 && stale.length === 0, `${hits.length} hits, ${allowed.length} allowlisted, ${stale.length} stale, ${walk(dir).length} files`, notes);
}

function cliAllow() {
  try {
    const allow = readTrust().output_scan?.allow;
    return allowProblem(allow) ? [] : (allow ?? []);
  } catch {
    return [];
  }
}

if (isMain(import.meta)) {
  const target = process.argv.slice(2).find((a) => !a.startsWith('--'));
  if (!target) {
    console.error('usage: node tools/trust/output-scan.mjs <dir> [--json]');
    process.exitCode = 2;
  } else if (!existsSync(target)) {
    console.error(`output-scan: ${target} does not exist`);
    process.exitCode = 2;
  } else {
    const { hits, allowed, stale } = scanAll(target, cliAllow());
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: hits.length === 0, hits, allowed }, null, 2));
    else {
      for (const h of hits) console.log(`output-scan: ${message(h)}`);
      for (const a of allowed) console.log(allowedNote(a));
      for (const e of stale) console.log(`note  ${staleNote(e)}`);
      console.log(`output-scan: ${hits.length} hits${allowed.length ? `, ${allowed.length} allowlisted` : ''}`);
    }
    process.exitCode = hits.length ? 1 : 0;
  }
}

