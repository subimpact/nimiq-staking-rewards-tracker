// Shrink-only baselines of today's findings (written by trust-kit). A finding key is (file, code, message)
// with no line numbers, so an edit above a finding does not break the baseline. Rules for every baseline:
//   - a key that is new, or whose count went UP, fails (fix the new finding; never add it to the baseline);
//   - a key that no longer occurs fails as stale (shrink the baseline: trust-kit record <repo> <baseline>);
//   - a count that went down but is not 0 gives a reminder (shrink when convenient).
// Node built-ins only.
import { ROOT_TOKEN } from './lib.mjs';

const SEP = '\u0000';
// A finding of one project of a solution tsconfig also names the project (BRIEF-K4 item 10); every other key is
// (file, code, message) as before, so older baselines keep their keys.
export const keyOf = (e) => [e.file, e.code, e.message ?? '', ...(e.project ? [e.project] : [])].join(SEP);
const fromKey = (k) => {
  const [file, code, message, project] = k.split(SEP);
  return project ? { project, file, code, message } : { file, code, message };
};
const where = (f) => (f.project ? `${f.project}: ` : '');

export function countFindings(findings) {
  const m = new Map();
  for (const f of findings) m.set(keyOf(f), (m.get(keyOf(f)) ?? 0) + 1);
  return m;
}

/** Compare findings [{file, line, code, message}] with entries [{file, code, message, count}]. Pure. */
export function compareKeyed(findings, entries) {
  const now = countFindings(findings);
  const base = new Map();
  for (const e of entries) base.set(keyOf(e), (base.get(keyOf(e)) ?? 0) + (e.count ?? 1));
  const fresh = [];
  const stale = [];
  const lowered = [];
  for (const [k, n] of now) {
    const b = base.get(k) ?? 0;
    if (n > b) {
      const at = findings.filter((f) => keyOf(f) === k);
      fresh.push({ ...fromKey(k), now: n, base: b, at });
    }
  }
  for (const [k, b] of base) {
    const n = now.get(k) ?? 0;
    if (n === 0) stale.push({ ...fromKey(k), now: 0, base: b });
    else if (n < b) lowered.push({ ...fromKey(k), now: n, base: b });
  }
  return { fresh, stale, lowered };
}

const reEscape = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * BRIEF-K9 item 1: the folder that an old baseline message holds where a finding of today has ROOT_TOKEN, or null.
 * Every token must stand for the same absolute folder (`/x/repo`, no space or quote, not ending in `/`).
 */
export function tokenFolder(tokenised, old) {
  const parts = String(tokenised).split(ROOT_TOKEN);
  if (parts.length < 2) return null;
  const re = new RegExp(`^${parts.map(reEscape).map((p, i) => (i === 0 ? p : i === 1 ? `(/[^\\s"'\`<>]*[^\\s"'\`<>/])${p}` : `\\1${p}`)).join('')}$`);
  return re.exec(String(old))?.[1] ?? null;
}

/**
 * BRIEF-K9 item 1: baseline entries that are a finding of today with the checkout folder in place of ROOT_TOKEN (a
 * baseline of an older kit, made in this folder or another one). Same file, code and project. [{ entry, message, folder }].
 */
export function pathRekeys(findings, entries) {
  const nowKeys = new Set(findings.map(keyOf));
  const out = [];
  for (const e of entries) {
    if (nowKeys.has(keyOf(e)) || String(e.message ?? '').includes(ROOT_TOKEN)) continue;
    for (const f of findings) {
      if (f.file !== e.file || f.code !== e.code || (f.project ?? '') !== (e.project ?? '')) continue;
      const folder = tokenFolder(f.message ?? '', e.message ?? '');
      if (folder) {
        out.push({ entry: e, message: f.message, folder });
        break;
      }
    }
  }
  return out;
}

/** The entries with each path rekey applied (the message of today, with the token). */
export function applyRekeys(entries, rekeys) {
  return entries.map((e) => {
    const k = rekeys.find((x) => x.entry === e);
    return k ? { ...e, message: k.message } : e;
  });
}

/**
 * compareKeyed with the path rule of BRIEF-K9 item 1: an entry that holds a checkout folder is not a silent accept
 * and not a "new" plus "stale" pair: it is in `paths`, and the caller fails with the repair command (record).
 */
export function compareWithPaths(findings, entries) {
  const rekeys = pathRekeys(findings, entries);
  return { ...compareKeyed(findings, applyRekeys(entries, rekeys)), paths: rekeys };
}

/** Lower-only update: min(base, now) per key; keys that are gone are dropped; never adds a key. */
export function shrinkKeyed(findings, entries0) {
  const now = countFindings(findings);
  const out = [];
  // An entry with a checkout folder in its message gets the token (BRIEF-K9 item 1): the same finding, a stable key.
  const entries = applyRekeys(entries0, pathRekeys(findings, entries0));
  for (const e of entries) {
    const n = Math.min(e.count ?? 1, now.get(keyOf(e)) ?? 0);
    if (n > 0) out.push({ ...(e.project ? { project: e.project } : {}), file: e.file, code: e.code, message: e.message ?? '', count: n });
  }
  return out;
}

export function entriesFromFindings(findings) {
  const out = [];
  for (const [k, count] of countFindings(findings)) out.push({ ...fromKey(k), count });
  return out.sort((a, b) => (a.project ?? '').localeCompare(b.project ?? '') || a.file.localeCompare(b.file) || a.code.localeCompare(b.code) || a.message.localeCompare(b.message));
}

export const total = (entries) => entries.reduce((n, e) => n + (e.count ?? 1), 0);

/** Notes for verify: what was found, where, what to do, and why. */
export function baselineNotes(kind, repoName, cmp, { max = 40 } = {}) {
  const notes = [];
  for (const p of cmp.paths ?? []) notes.push(`${kind}: baseline entry ${where(p.entry)}${p.entry.file} ${p.entry.code} holds the folder ${p.folder} of a checkout: run trust-kit record ${repoName} ${kind} to store it with the token ${ROOT_TOKEN} (the same key in every folder), and commit it. See trust-kit docs/RULES.md#baselines`);
  for (const f of cmp.fresh) {
    for (const a of f.at.slice(0, 10)) notes.push(`${kind}: ${where(a)}${a.file}:${a.line ?? 0} ${a.code} ${a.message}`);
    notes.push(`${kind}: ^ ${f.now} now, ${f.base} in the baseline: fix the new finding in this change (only old findings may stay in the baseline). See trust-kit docs/RULES.md#${kind}`);
  }
  for (const s of cmp.stale) notes.push(`${kind}: stale baseline entry ${where(s)}${s.file} ${s.code} "${s.message}" no longer occurs (good): run trust-kit record ${repoName} ${kind} to shrink the baseline, and commit it. See trust-kit docs/RULES.md#baselines`);
  for (const l of cmp.lowered) notes.push(`note  ${kind}: ${where(l)}${l.file} ${l.code} dropped from ${l.base} to ${l.now}: run trust-kit record ${repoName} ${kind} to shrink the baseline`);
  return notes.slice(0, max).concat(notes.length > max ? [`${kind}: ... ${notes.length - max} more`] : []);
}
