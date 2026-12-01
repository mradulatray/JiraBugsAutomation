// Minimal Jira Cloud REST v3 client (Basic auth: account email + API token).
// - credentials are only ever sent to the configured https origin (redirects are refused)
// - every request has a timeout and a response size cap
// - error objects never include response bodies (they can echo request data)
export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

export class JiraApiError extends Error {
  constructor(status, path, { retryAfterSec, detail } = {}) {
    super(`Jira API ${status} for ${path}${detail ? ` (${detail})` : ''}`);
    this.name = 'JiraApiError';
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

function assertIssueKey(key) {
  if (typeof key !== 'string' || !ISSUE_KEY_RE.test(key)) throw new Error(`Invalid issue key: ${String(key).slice(0, 40)}`);
}

/**
 * One blank-line-separated chunk of a plain-text comment -> ADF blocks:
 * "- x" lines become a bullet list, "1. x" lines a numbered list, a short line ending in ":" a bold heading,
 * other lines a paragraph (single newlines kept as line breaks).
 */
export function commentBlocks(chunk) {
  const blocks = [];
  let para = null;
  let list = null;
  const textNode = (t, bold = false) => ({ type: 'text', text: t, ...(bold ? { marks: [{ type: 'strong' }] } : {}) });
  for (const line of chunk.split('\n')) {
    const bullet = /^\s*[-*•]\s+(.+)$/.exec(line);
    const num = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (bullet || num) {
      const type = bullet ? 'bulletList' : 'orderedList';
      if (!list || list.type !== type) blocks.push((list = { type, content: [] }));
      list.content.push({ type: 'listItem', content: [{ type: 'paragraph', content: [textNode((bullet ?? num)[1])] }] });
      para = null;
      continue;
    }
    list = null;
    if (/^[^\s].{0,60}:$/.test(line.trim()) && !/https?:/.test(line)) {
      blocks.push({ type: 'paragraph', content: [textNode(line.trim(), true)] });
      para = null;
      continue;
    }
    if (!para) blocks.push((para = { type: 'paragraph', content: [] }));
    else para.content.push({ type: 'hardBreak' });
    if (line) para.content.push(textNode(line));
  }
  return blocks;
}

/** Side exits a post-merge transition never takes on its way to the target. */
export const DEFAULT_AVOID = ['Blocked', 'On hold', 'Deferred', 'Reopened', 'Open'];

export function createJiraClient({ baseUrl, email, getToken, fetchImpl = globalThis.fetch, timeoutMs = 15_000, maxBytes = 5 * 1024 * 1024 }) {
  if (!baseUrl) throw new Error('jira.baseUrl is not configured');
  if (!email) throw new Error('jira.email is not configured');
  const origin = new URL(baseUrl);
  if (origin.protocol !== 'https:') throw new Error('jira.baseUrl must use https');

  async function request(method, path, { query, body, form, timeout = timeoutMs } = {}) {
    const url = new URL(path, origin);
    if (url.origin !== origin.origin) throw new Error('Refusing cross-origin Jira request');
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));

    const token = await getToken();
    const headers = {
      Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`,
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (form) headers['X-Atlassian-Token'] = 'no-check'; // required by the attachments endpoint

    const res = await fetchImpl(url, {
      method,
      headers,
      body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });

    if (!res.ok) {
      const ra = Number(res.headers.get('retry-after'));
      // 400 = a workflow validator / field rule; its errorMessages (e.g. "Please update the Work Category")
      // are what the user needs to see, plus the per-field `errors` map on create ("components: ...").
      // Only those, clipped - never the rest of the body.
      let detail;
      if (res.status === 400) {
        try {
          const j = JSON.parse((await res.text()).slice(0, 20_000));
          const m = (Array.isArray(j.errorMessages) ? j.errorMessages : []).filter((x) => typeof x === 'string');
          for (const [k, v] of Object.entries(j.errors && typeof j.errors === 'object' ? j.errors : {})) if (typeof v === 'string') m.push(`${k}: ${v}`);
          detail = m.join('; ').slice(0, 400) || undefined;
        } catch {}
      } else {
        await res.body?.cancel().catch(() => {});
      }
      throw new JiraApiError(res.status, url.pathname, { retryAfterSec: Number.isFinite(ra) && ra > 0 ? ra : undefined, detail });
    }
    const len = Number(res.headers.get('content-length'));
    if (len > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Jira response too large (${len} bytes)`);
    }
    const text = await res.text();
    if (text.length > maxBytes) throw new Error('Jira response too large');
    return text ? JSON.parse(text) : null;
  }

  /** JQL search via the enhanced endpoint (POST /rest/api/3/search/jql, token pagination). */
  async function searchIssues(jql, { fields = ['summary'], pageSize = 50, maxPages = 5 } = {}) {
    const issues = [];
    let nextPageToken;
    for (let page = 0; page < maxPages; page++) {
      const r = await request('POST', '/rest/api/3/search/jql', { body: { jql, fields, maxResults: pageSize, nextPageToken } });
      issues.push(...(r?.issues ?? []));
      nextPageToken = r?.nextPageToken;
      if (!nextPageToken || r?.isLast) break;
    }
    return issues;
  }

  async function getIssue(key, { fields } = {}) {
    assertIssueKey(key);
    return request('GET', `/rest/api/3/issue/${key}`, { query: { fields: fields?.join(',') } });
  }

  /** Full changelog (oldest first), capped at maxPages * 100 histories. */
  async function getChangelog(key, { maxPages = 20 } = {}) {
    assertIssueKey(key);
    const out = [];
    let startAt = 0;
    for (let page = 0; page < maxPages; page++) {
      const r = await request('GET', `/rest/api/3/issue/${key}/changelog`, { query: { startAt, maxResults: 100 } });
      const values = r?.values ?? [];
      out.push(...values);
      startAt += values.length;
      if (r?.isLast || values.length === 0 || (Number.isFinite(r?.total) && startAt >= r.total)) break;
    }
    return out;
  }

  /** Most recent comments first. */
  async function getComments(key, { maxResults = 15 } = {}) {
    assertIssueKey(key);
    const r = await request('GET', `/rest/api/3/issue/${key}/comment`, { query: { orderBy: '-created', maxResults } });
    return r?.comments ?? [];
  }

  const myself = () => request('GET', '/rest/api/3/myself');

  /** Adds a plain-text comment (paragraphs split on blank lines) as the token's user. */
  async function addComment(key, text) {
    assertIssueKey(key);
    const paragraphs = String(text).replace(/\r\n/g, '\n').trim().split(/\n{2,}/).filter(Boolean);
    if (!paragraphs.length) throw new Error('Empty comment');
    const content = paragraphs.flatMap(commentBlocks);
    return request('POST', `/rest/api/3/issue/${key}/comment`, { body: { body: { type: 'doc', version: 1, content } } });
  }

  /** Workflow transitions available for the issue right now ({ id, name, to: { name }, fields }). */
  async function getTransitions(key) {
    assertIssueKey(key);
    return (await request('GET', `/rest/api/3/issue/${key}/transitions`, { query: { expand: 'transitions.fields' } }))?.transitions ?? [];
  }

  const lc = (s) => String(s ?? '').trim().toLowerCase();

  /**
   * Moves the issue to status `target` (case-insensitive) on ANY workflow (Bug, Story, Task…), walking forward one
   * transition at a time, because the workflow map itself is admin-only. At each status it ranks the transitions Jira offers:
   *   1. straight to `target`;  2. the `via` statuses, in order (e.g. "Start [In Dev]");
   *   3. forward progress: an in-progress status before a to-do one.
   * Never: a status already visited, a side exit in `avoid` (Blocked, On hold…), or another done status (Closed,
   * Verified…). A transition whose required fields cannot be filled is skipped; `resolution` (e.g. "Fixed") fills a
   * required Resolution, `fill` = { fieldId: value } fills others. A step Jira rejects (validator) -> next candidate.
   * `answers` = [{ match: RegExp on the field name, value, reason }]: checklist questions some transition screens
   * enforce with validators (not marked required, e.g. "Any new third party library/JS introduced?") - filled whenever
   * a screen shows a matching field with that allowed value; the ones used are returned in `answered`.
   * `visited` (array, updated in place): statuses already passed through - pass the same array on every retry so a
   * retry can never walk back (e.g. Groomed -> Ready for Grooming) after a refused step.
   * Returns { done, from, to, path } or throws listing the path so far and what was available.
   */
  async function transitionTo(key, target, { via = [], resolution = '', avoid = DEFAULT_AVOID, fill = {}, answers = [], maxHops = 8, visited: seen = [], answered = [] } = {}) {
    if (!lc(target)) throw new Error('No target status given');
    const status = async () => (await getIssue(key, { fields: ['status'] }))?.fields?.status?.name;
    const first = await status();
    const path = [];
    const remember = (st) => {
      if (st && !seen.some((x) => lc(x) === lc(st))) seen.push(st);
    };
    remember(first);
    const visited = { has: (d) => seen.some((x) => lc(x) === d) };
    const avoided = new Set(avoid.map(lc));
    const viaOrder = via.map(lc);
    let from = first;

    /** Fields to send with the transition, or null when a required field cannot be filled. */
    const fieldsFor = (t) => {
      const out = {};
      for (const [id, f] of Object.entries(t.fields ?? {})) {
        if (!f?.required || f.hasDefaultValue) continue;
        if (id === 'resolution') {
          const want = [resolution, 'Fixed', 'Done'].filter(Boolean).map(lc);
          const v = want.map((w) => (f.allowedValues ?? []).find((x) => lc(x.name) === w)).find(Boolean);
          if (!v) return null;
          out.resolution = { id: String(v.id) };
        } else if (fill[id] !== undefined) {
          out[id] = fill[id];
        } else if (!answerValue(f)) return null;
      }
      for (const [id, f] of Object.entries(t.fields ?? {})) {
        if (out[id] !== undefined) continue;
        const a = answerValue(f);
        if (a) out[id] = a.json;
      }
      return out;
    };
    /** Answer for a screen field (option / multi-option / text), only with a value Jira allows. */
    const answerValue = (f) => {
      const a = answers.find((x) => x.match.test(String(f?.name ?? '')));
      if (!a) return null;
      const allowed = (f.allowedValues ?? []).map((v) => v.value ?? v.name);
      if (allowed.length && !allowed.some((v) => lc(v) === lc(a.value))) return null;
      const v = allowed.find((x) => lc(x) === lc(a.value)) ?? a.value;
      const type = f.schema?.type;
      const json = type === 'option' ? { value: v } : type === 'array' && f.schema?.items === 'option' ? [{ value: v }] : v;
      return { json, name: String(f.name).trim(), value: v, reason: a.reason };
    };
    const dest = (t) => t.to?.name ?? t.name;
    const rank = (t) => {
      const d = lc(dest(t));
      if (d === lc(target)) return 0;
      const v = viaOrder.indexOf(d);
      if (v >= 0) return 1 + v / 100;
      const cat = t.to?.statusCategory?.key;
      return cat === 'indeterminate' ? 2 : cat === 'new' ? 3 : 2.5; // unknown category: between the two
    };

    for (let hop = 0; hop < maxHops; hop++) {
      if (lc(from) === lc(target)) return { done: path.length > 0, from: first, to: from, path, answered };
      const list = await getTransitions(key);
      const skipped = [];
      const candidates = list
        .filter((t) => {
          const d = lc(dest(t));
          if (d === lc(target)) return true;
          return !visited.has(d) && !avoided.has(d) && t.to?.statusCategory?.key !== 'done';
        })
        .map((t) => ({ t, fields: fieldsFor(t) }))
        .filter((c) => {
          if (c.fields) return true;
          skipped.push(lc(dest(c.t)) === lc(target) && c.t.fields?.resolution?.required
            ? `"${dest(c.t)}" needs a Resolution; "${resolution || '(none set)'}" is not offered (${(c.t.fields.resolution.allowedValues ?? []).map((x) => x.name).join(', ')})`
            : `"${dest(c.t)}" needs fields this service can't fill`);
          return false;
        })
        .sort((a, b) => rank(a.t) - rank(b.t));
      let moved = false;
      let refusedRank = Infinity;
      for (const c of candidates) {
        // after Jira refused a forward step, never fall back to a lower-ranked one (e.g. Groomed -> Ready for Grooming)
        if (rank(c.t) > refusedRank) break;
        const body = { transition: { id: String(c.t.id) } };
        if (Object.keys(c.fields).length) body.fields = c.fields;
        try {
          await request('POST', `/rest/api/3/issue/${key}/transitions`, { body });
        } catch (err) {
          if (err?.status !== 400) throw err;
          skipped.push(`"${dest(c.t)}" refused by Jira (${String(err.message).slice(0, 160)})`);
          refusedRank = Math.min(refusedRank, rank(c.t));
          continue;
        }
        path.push(dest(c.t));
        for (const f of Object.values(c.t.fields ?? {})) {
          const a = answerValue(f);
          if (a && !answered.some((x) => x.name === a.name)) answered.push({ name: a.name, value: a.value, reason: a.reason });
        }
        moved = true;
        break;
      }
      if (!moved) {
        const why = skipped.length ? skipped.join('; ') : 'no forward transition';
        throw new Error(`Cannot move ${key} from "${from}" to "${target}"${path.length ? ` (got as far as ${[first, ...path].join(' → ')})` : ''}: ${why}. Available: ${list.map(dest).join(', ') || 'none'}`);
      }
      from = await status();
      remember(from);
    }
    if (lc(from) === lc(target)) return { done: true, from: first, to: from, path, answered };
    throw new Error(`Gave up moving ${key} to "${target}" after ${[first, ...path].join(' → ')}`);
  }

  /**
   * Sets a select / cascading-select field only when it is empty. `value` = { value, child? }.
   * Returns { set: boolean, current }. Fails with Jira's message if the field is not on the edit screen.
   */
  async function setOptionIfEmpty(key, fieldId, { value, child } = {}) {
    assertIssueKey(key);
    if (!/^customfield_\d+$/.test(String(fieldId)) || !value) throw new Error('setOptionIfEmpty needs a customfield id and a value');
    const cur = (await getIssue(key, { fields: [fieldId] }))?.fields?.[fieldId];
    if (cur?.value) return { set: false, current: cur.child?.value ? `${cur.value} / ${cur.child.value}` : cur.value };
    const option = child ? { value, child: { value: child } } : { value };
    await request('PUT', `/rest/api/3/issue/${key}`, { query: { notifyUsers: false }, body: { fields: { [fieldId]: option } } });
    return { set: true, current: child ? `${value} / ${child}` : value };
  }

  const assertProject = (p) => {
    if (typeof p !== 'string' || !/^[A-Z][A-Z0-9_]{1,30}$/.test(p)) throw new Error(`Invalid project key: ${String(p).slice(0, 40)}`);
  };

  /** Component names of a project. */
  async function getComponents(project) {
    assertProject(project);
    return ((await request('GET', `/rest/api/3/project/${project}/components`)) ?? []).map((c) => c.name).filter(Boolean);
  }

  /** Fields on the create screen of project + issue type id (required flag, schema, allowed values). */
  async function getCreateMeta(project, issueTypeId) {
    assertProject(project);
    if (!/^\d+$/.test(String(issueTypeId))) throw new Error('Invalid issue type id');
    const r = await request('GET', `/rest/api/3/issue/createmeta/${project}/issuetypes/${issueTypeId}`, { query: { maxResults: 200 } });
    return r?.fields ?? r?.values ?? [];
  }

  /** Creates an issue from a ready `fields` object; returns { id, key }. */
  async function createIssue(fields) {
    const r = await request('POST', '/rest/api/3/issue', { body: { fields } });
    return { id: r?.id, key: r?.key };
  }

  /** Users that can be assigned issues in the project, matching `query` (name or email). */
  async function searchAssignableUsers(project, query, { maxResults = 10 } = {}) {
    assertProject(project);
    const r = await request('GET', '/rest/api/3/user/assignable/search', { query: { project, query, maxResults } });
    return (r ?? []).filter((u) => u?.accountId && u.active !== false).map((u) => ({ accountId: u.accountId, displayName: u.displayName ?? u.accountId }));
  }

  /** "Relates" (or another link type) between two issues. */
  async function linkIssues(fromKey, toKey, type = 'Relates') {
    assertIssueKey(fromKey);
    assertIssueKey(toKey);
    await request('POST', '/rest/api/3/issueLink', { body: { type: { name: type }, outwardIssue: { key: fromKey }, inwardIssue: { key: toKey } } });
  }

  /** Uploads one file (Buffer) as an attachment. */
  async function addAttachment(key, { filename, contentType, data }) {
    assertIssueKey(key);
    const form = new FormData();
    form.append('file', new Blob([data], { type: contentType || 'application/octet-stream' }), filename);
    const r = await request('POST', `/rest/api/3/issue/${key}/attachments`, { form, timeout: 120_000 });
    return (r ?? []).map((a) => ({ id: a.id, filename: a.filename, size: a.size }));
  }

  return { getComponents, getCreateMeta, createIssue, searchAssignableUsers, linkIssues, addAttachment, searchIssues, getIssue, getChangelog, getComments, addComment, getTransitions, transitionTo, setOptionIfEmpty, myself, browseUrl: (key) => new URL(`/browse/${key}`, origin).href };
}
