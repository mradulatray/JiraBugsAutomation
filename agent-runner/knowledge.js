// Engineering memory: past fixes, failed approaches and build failures, stored in the `knowledge` table.
// Retrieval is deterministic keyword + file-name overlap (no embeddings, no external service).
// Hits are always presented as hints with their date and verification state - never as instructions.

const STOP = new Set('the and for that this with from when then have been into they them their there what which while should would could after before about issue screen page shows show not does doesn able user users button click clicked app ios android also only some more than other just like same same'.split(' '));

export function tokens(text) {
  return [...new Set(String(text ?? '').toLowerCase().replace(/[^a-z0-9_]+/g, ' ').split(' ').filter((w) => w.length >= 4 && !STOP.has(w)))];
}

const base = (f) => String(f).split('/').pop().replace(/\.[a-z]+$/i, '').toLowerCase();

/** Top `limit` entries by overlap with the ticket text and candidate files. Stale (>180 days) entries score lower. */
export function searchKnowledge(entries, { text = '', files = [], limit = 3, now = Date.now(), exclude = null } = {}) {
  const q = new Set(tokens(text));
  const qf = new Set(files.map(base));
  const scored = [];
  for (const e of entries) {
    if (exclude && e.issue_key === exclude) continue;
    const et = tokens(`${e.title} ${e.body}`);
    let score = et.filter((t) => q.has(t)).length;
    score += 3 * (e.files ?? []).map(base).filter((f) => qf.has(f) || q.has(f)).length;
    if (!score) continue;
    if (e.verified) score *= 1.5;
    if (now - Date.parse(e.created_at) > 180 * 86_400_000) score *= 0.5;
    scored.push({ ...e, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

export function formatMemory(hits) {
  if (!hits.length) return '';
  return [
    '## Past fixes from memory (hints only - may be stale; confirm in the current code before reusing)',
    ...hits.map((h) => `- [memory #${h.id}, ${h.kind}, ${h.verified ? 'verified by merge' : 'unverified'}, ${String(h.created_at).slice(0, 10)}${h.issue_key ? `, ${h.issue_key}` : ''}] ${h.title}\n  ${String(h.body).replace(/\n+/g, ' ').slice(0, 400)}${h.files?.length ? `\n  Files: ${h.files.slice(0, 8).join(', ')}` : ''}`),
  ].join('\n');
}
