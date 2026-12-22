#!/usr/bin/env node
// Site check (written by trust-kit): a pure Node check over the built or shipped HTML folder.
//   (a) every internal href and src resolves to a file in the folder (query and fragment stripped,
//       directory index and "<path>.html" allowed);
//   (b) every <script type="application/ld+json"> parses as JSON and has @context and @type;
//   (c) no noindex unless trust.json site.noindex_ok lists the path;
//   (d) the <link rel="canonical"> host equals trust.json site.host.
// A static site with no build reads the TRACKED files (git ls-files); a built site reads site.dir after build.
//
//   node tools/trust/site-check.mjs [<dir>]
// Node built-ins only.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

import { gitLs, isMain, readTrust, result, ROOT } from './lib.mjs';

const SKIP_LINK = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\{|\$|<|%7B)/i;

function walk(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, base));
    else out.push(p.slice(base.length + 1));
  }
  return out;
}

const lineAt = (text, index) => text.slice(0, index).split('\n').length;

/** Check one site folder. files: paths relative to the folder. read(rel) gives the text. */
export function checkSite({ files, read, label, host, noindexOk = [] }) {
  const set = new Set(files);
  const exists = (p) => set.has(p);
  const resolves = (p) => {
    if (p === '' || p.endsWith('/')) return exists(`${p}index.html`) || (p === '' && exists('index.html'));
    return exists(p) || exists(`${p}.html`) || exists(`${p}/index.html`);
  };
  const hits = [];
  const html = files.filter((f) => /\.html?$/i.test(f));
  for (const rel of html) {
    const text = read(rel);
    const shown = label(rel);
    const scrubbed = text.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (m, a, body, c) => `${a}${body.replace(/(?:href|src)=/gi, 'x-x=')}${c}`)
      .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/(?:href|src)=/gi, 'x-x='));
    for (const m of scrubbed.matchAll(/<(?:a|link|img|script|source|iframe|use|image|video|audio)\b[^>]*?\s(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      const raw = (m[2] ?? m[3] ?? '').trim();
      if (!raw || SKIP_LINK.test(raw)) continue;
      if (/rel=["'](?:preconnect|dns-prefetch)["']/i.test(m[0])) continue;
      let path = raw.split('#')[0].split('?')[0];
      try {
        path = decodeURI(path);
      } catch {
        // keep it as it is
      }
      const target = path.startsWith('/') ? path.slice(1) : posix.normalize(posix.join(posix.dirname(rel), path)).replace(/^\.\/?/, '');
      if (target.startsWith('..')) {
        hits.push(`${shown}:${lineAt(text, m.index)} link ${raw} points outside the site folder: use a path inside it`);
        continue;
      }
      if (!resolves(target === '.' ? '' : target)) hits.push(`${shown}:${lineAt(text, m.index)} link ${raw} does not resolve to a file in the site folder: fix the link or add the file (see trust-kit docs/RULES.md#site-check)`);
    }
    for (const m of text.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      const at = `${shown}:${lineAt(text, m.index)}`;
      let data;
      try {
        data = JSON.parse(m[1]);
      } catch (error) {
        hits.push(`${at} JSON-LD block is not valid JSON (${String(error.message).slice(0, 60)}): fix the block, search engines drop it`);
        continue;
      }
      for (const item of Array.isArray(data) ? data : [data]) {
        if (!item || typeof item !== 'object') {
          hits.push(`${at} JSON-LD block is not an object: give it @context and @type`);
          continue;
        }
        if (!item['@context']) hits.push(`${at} JSON-LD block has no @context: add "@context": "https://schema.org"`);
        const graph = Array.isArray(item['@graph']) ? item['@graph'] : null;
        if (!item['@type'] && !(graph && graph.every((g) => g?.['@type']))) hits.push(`${at} JSON-LD block has no @type: add the schema type`);
      }
    }
    for (const m of text.matchAll(/<meta\b[^>]*name\s*=\s*["'](?:robots|googlebot)["'][^>]*>/gi)) {
      if (/noindex/i.test(m[0]) && !noindexOk.some((p) => rel === p || rel.startsWith(p))) {
        hits.push(`${shown}:${lineAt(text, m.index)} noindex in a production page: remove it, or list the path in trust.json site.noindex_ok with a reason`);
      }
    }
    if (host) {
      for (const m of text.matchAll(/<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*>/gi)) {
        const href = /href\s*=\s*["']([^"']+)["']/i.exec(m[0])?.[1];
        let h = null;
        try {
          h = new URL(href).host;
        } catch {
          hits.push(`${shown}:${lineAt(text, m.index)} canonical href ${href ?? '(none)'} is not an absolute URL: use https://${host}/...`);
          continue;
        }
        if (h !== host) hits.push(`${shown}:${lineAt(text, m.index)} canonical host ${h} is not ${host} (trust.json site.host): fix the canonical URL`);
      }
    }
  }
  return { hits, pages: html.length };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const longText = (x) => typeof x === 'string' && x.trim().length >= 10;

/** site.noindex_ok: a path, or { path, reason } (BRIEF-K7 item 5). Returns { paths, problems }. */
export function noindexPaths(list) {
  const paths = [];
  const problems = [];
  if (!Array.isArray(list)) return { paths, problems: ['trust.json site.noindex_ok is not a list of paths or { path, reason }'] };
  list.forEach((e, i) => {
    if (typeof e === 'string' && e) paths.push(e);
    else if (e && typeof e === 'object' && !Array.isArray(e) && typeof e.path === 'string' && e.path && longText(e.reason)) paths.push(e.path);
    else problems.push(`trust.json site.noindex_ok[${i}] is not a path or { "path": "<page>", "reason": "<10 or more characters>" }: fix it`);
  });
  return { paths, problems };
}

/**
 * site.known_problems (BRIEF-K7 item 5): [{ file, contains, reason, until }]. A problem in `file` whose text holds
 * `contains` is a note; the entry must match a problem (else it is stale), `until` must not have passed and may be
 * at most 90 days ahead. Every other problem still blocks. Returns { hits, notes, problems, known }.
 */
export function applyKnown(hits, list, today = new Date().toISOString().slice(0, 10)) {
  const notes = [];
  const problems = [];
  if (list === undefined) return { hits, notes, problems, known: 0 };
  if (!Array.isArray(list)) return { hits, notes, problems: ['trust.json site.known_problems is not a list of { file, contains, reason, until }'], known: 0 };
  const limit = new Date(Date.parse(`${today}T00:00:00Z`) + 90 * 86400000).toISOString().slice(0, 10);
  const entries = [];
  list.forEach((e, i) => {
    const at = `trust.json site.known_problems[${i}]`;
    if (!e || typeof e !== 'object' || Array.isArray(e) || typeof e.file !== 'string' || !e.file || typeof e.contains !== 'string' || !e.contains || !longText(e.reason) || typeof e.until !== 'string' || !DATE.test(e.until)) {
      problems.push(`${at} is not { "file": "<shown path>", "contains": "<text of the problem>", "reason": "<10 or more characters>", "until": "YYYY-MM-DD" }: fix it`);
      return;
    }
    if (e.until < today) problems.push(`${at} (${e.file}): until ${e.until} has passed: fix the problem, then remove the entry`);
    else if (e.until > limit) problems.push(`${at} (${e.file}): until ${e.until} is more than 90 days ahead (the last day is ${limit}): fix it sooner, or set a nearer date`);
    entries.push({ e, at, used: 0 });
  });
  const rest = [];
  for (const h of hits) {
    const k = entries.find((x) => h.startsWith(`${x.e.file}:`) && h.includes(x.e.contains));
    if (!k) {
      rest.push(h);
      continue;
    }
    k.used += 1;
    notes.push(`note  site-check: known problem (until ${k.e.until}: ${k.e.reason.trim()}): ${h}`);
  }
  for (const x of entries) if (!x.used) problems.push(`${x.at} (${x.e.file}): matches no problem (stale): remove it`);
  return { hits: rest, notes, problems, known: hits.length - rest.length };
}

export async function runStep({ trust, full }) {
  const site = trust.site;
  if (!site?.dir) return result(true, '0 pages (no site in trust.json)');
  const notes = [];
  let files;
  let read;
  let label;
  if (site.built) {
    const dir = join(ROOT, site.dir);
    if (!existsSync(dir)) return result(false, 'no build output (0 pages)', [`site-check: ${site.dir} is missing: it runs after the build step in --full mode (node tools/trust/verify.mjs --full)`]);
    files = walk(dir);
    read = (rel) => readFileSync(join(dir, rel), 'utf8');
    label = (rel) => posix.join(site.dir, rel);
  } else {
    const prefix = site.dir === '.' ? '' : `${site.dir}/`;
    files = gitLs().filter((f) => f.startsWith(prefix) && existsSync(join(ROOT, f))).map((f) => f.slice(prefix.length));
    read = (rel) => readFileSync(join(ROOT, prefix, rel), 'utf8');
    label = (rel) => `${prefix}${rel}`;
  }
  if (!site.host) notes.push('note  site-check: trust.json site.host is not set, so the canonical host is not checked');
  const noindex = noindexPaths(site.noindex_ok ?? []);
  const found = checkSite({ files, read, label, host: site.host, noindexOk: noindex.paths });
  const { hits, notes: knownNotes, problems, known } = applyKnown(found.hits, site.known_problems);
  for (const h of hits) notes.push(`site-check: ${h}`);
  for (const p of [...noindex.problems, ...problems]) notes.push(`site-check: ${p} (see trust-kit docs/RULES.md#site-check)`);
  notes.push(...knownNotes);
  void full;
  const bad = hits.length + noindex.problems.length + problems.length;
  return result(bad === 0, `${hits.length} problems, ${known ? `${known} known, ` : ''}${found.pages} pages`, notes);
}

if (isMain(import.meta)) {
  const r = await runStep({ trust: readTrust(), full: true });
  for (const n of r.notes) console.log(n);
  console.log(`site-check: ${r.summary}`);
  process.exitCode = r.ok ? 0 : 1;
}
