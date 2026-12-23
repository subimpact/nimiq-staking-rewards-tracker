#!/usr/bin/env node
// deploy-wiring step (written by trust-kit): every deploy script in trust.json deploy.scripts must run
// tools/trust/deploy-guard.sh near its top. Report mode until `trust-kit init --wire-deploy` wires them,
// then blocking. Node built-ins only.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { isMain, readTrust, result, ROOT } from './lib.mjs';

const MARK = 'tools/trust/deploy-guard.sh';

/** A shell line without its comment (a # at the start of a word, outside quotes). */
function code(line) {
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

// A deploy command: wrangler (also npx, a pinned version, node_modules/.bin, or a variable named *WRANGLER*) deploy.
const DEPLOY = /(?:\bwrangler(?:@[\w.-]+)?|\$\{?\w*WRANGLER\w*\}?)"?\s+(?:pages\s+)?deploy\b/;
const SET_E = /^\s*set\s+(?:-[a-zA-Z]*e[a-zA-Z]*\b|-o\s+errexit\b)/;
const SET_PLUS_E = /^\s*set\s+(?:\+[a-zA-Z]*e[a-zA-Z]*\b|\+o\s+errexit\b)/;

/**
 * BRIEF-K9 item 7: a poller that deploys a clean clone is wired when it runs `deploy-guard.sh --check` BEFORE its deploy
 * command, with a check whose failure stops the script (`|| exit`, `|| fail`, `|| { ...; exit 1; }`, or `set -e` in
 * force with no `||`), and `deploy-guard.sh --record` AFTER the deploy command. A comment, `|| true`, a check after the
 * deploy or no record is a finding. Returns null (wired) or the reason.
 */
export function pollerProblem(text) {
  const raw = text.split('\n');
  // Logical lines: a line that ends in a backslash goes on in the next one.
  const lines = [];
  for (let i = 0; i < raw.length; i += 1) {
    let l = code(raw[i]);
    const at = i;
    while (/\\\s*$/.test(l) && i + 1 < raw.length) {
      i += 1;
      l = `${l.replace(/\\\s*$/, ' ')}${code(raw[i])}`;
    }
    lines.push({ at: at + 1, text: l, end: i });
  }
  const guard = (x, opt) => x.text.includes('deploy-guard.sh') && new RegExp(`(^|\\s)${opt}(\\s|;|$)`).test(x.text);
  const checks = lines.filter((x) => guard(x, '--check'));
  const deploys = lines.filter((x) => DEPLOY.test(x.text));
  if (!checks.length) return 'deploy script has no guard line';
  if (!deploys.length) return `deploy script runs deploy-guard.sh --check (line ${checks[0].at}) but has no deploy command that the kit knows (wrangler deploy) after it`;
  const deploy = deploys[0];
  const check = checks.filter((x) => x.at < deploy.at).pop();
  if (!check) return `deploy-guard.sh --check (line ${checks[0].at}) comes after the deploy command (line ${deploy.at}): run the check before the deploy`;
  const after = check.text.split('deploy-guard.sh').slice(1).join('deploy-guard.sh');
  let stops = false;
  const or = /\|\|\s*(.*)$/.exec(after);
  if (or) {
    const rest = or[1].trim();
    if (/^(exit|fail|die|abort)\b/.test(rest) && !/^exit\s+0\b/.test(rest)) stops = true;
    else if (rest.startsWith('{')) {
      // the block up to its closing brace (a `}` that ends a command: `; }` or a line of its own); it must exit with
      // a failure (exit 1, a bare exit after a failed check keeps its status, or fail)
      const closes = (l) => /(^|;)\s*\}\s*$/.test(l.trim());
      let block = rest.slice(1);
      for (let i = check.end + 1; !closes(rest) && i < raw.length; i += 1) {
        const l = code(raw[i]);
        block += `\n${l}`;
        if (closes(l)) break;
      }
      stops = /(^|[;\s])(exit\s+[1-9]\d*|exit\s*(;|$|\})|fail\b|die\b)/m.test(block) && !/(^|[;\s])exit\s+0\b/m.test(block);
    }
  } else {
    let on = false;
    for (const x of lines) {
      if (x.at >= check.at) break;
      if (/^\s/.test(raw[x.at - 1])) continue; // a set inside a function or block does not count
      if (SET_E.test(x.text)) on = true;
      else if (SET_PLUS_E.test(x.text)) on = false;
    }
    stops = on;
  }
  if (!stops) return `deploy-guard.sh --check (line ${check.at}) does not stop the script when it fails: add || exit 1 (or || fail ..., or set -e), never || true`;
  if (!lines.some((x) => x.at > deploy.at && guard(x, '--record'))) return `deploy script runs deploy-guard.sh --check (line ${check.at}) but no deploy-guard.sh --record after the deploy command (line ${deploy.at}): add it, so the ledger knows the live commit`;
  return null;
}

export function unwired(trust, root = ROOT) {
  const out = [];
  for (const f of trust.deploy?.scripts ?? []) {
    const p = join(root, f);
    if (!existsSync(p)) {
      out.push(`${f}:1 deploy script listed in trust.json deploy.scripts is missing: remove it from the list or restore it`);
      continue;
    }
    const text = readFileSync(p, 'utf8');
    const head = text.split('\n').slice(0, 12);
    // The guard line near the top (init --wire-deploy); a --check or --record line is a poller line (rule below).
    if (head.some((l) => l.includes(MARK) && !l.trim().startsWith('#') && !/\s--(check|record)\b/.test(code(l)))) continue;
    // BRIEF-K11 item 14: a client of the site deploy bridge (a request with X-Deploy-Token, not in a comment) is wired:
    // the bridge runs the guard of the site (as init and doctor count it since K10).
    // K11 review 6: not when the script also runs a deploy command itself (the bridge guards only its own deploy).
    const lines = text.split('\n').map(code);
    if (lines.some((l) => /X-Deploy-Token:/i.test(l)) && !lines.some((l) => DEPLOY.test(l))) continue;
    const why = pollerProblem(text);
    if (why === 'deploy script has no guard line') {
      out.push(`${f}:1 deploy script has no guard line: run trust-kit init <repo> --stack ${trust.stack} --wire-deploy (it refuses a dirty tree and a release that drops the live commit; a poller runs --check before and --record after its deploy; see trust-kit docs/RULES.md#deploy-wiring)`);
    } else if (why) out.push(`${f}:1 ${why} (see trust-kit docs/RULES.md#release-ancestry)`);
  }
  return out;
}

export async function runStep({ trust }) {
  const hits = unwired(trust);
  const n = (trust.deploy?.scripts ?? []).length;
  return result(hits.length === 0, `${n - hits.length} of ${n} deploy scripts wired`, hits.map((h) => `deploy-wiring: ${h}`));
}

if (isMain(import.meta)) {
  const r = await runStep({ trust: readTrust() });
  for (const x of r.notes) console.log(x);
  console.log(`deploy-wiring: ${r.summary}`);
  process.exitCode = r.ok ? 0 : 1;
}
