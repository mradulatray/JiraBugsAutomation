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

export function createJiraClient({ baseUrl, email, getToken, fetchImpl = globalThis.fetch, timeoutMs = 15_000, maxBytes = 5 * 1024 * 1024 }) {
  if (!baseUrl) throw new Error('jira.baseUrl is not configured');
  if (!email) throw new Error('jira.email is not configured');
  const origin = new URL(baseUrl);
  if (origin.protocol !== 'https:') throw new Error('jira.baseUrl must use https');

  async function request(method, path, { query, body } = {}) {
    const url = new URL(path, origin);
    if (url.origin !== origin.origin) throw new Error('Refusing cross-origin Jira request');
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));

    const token = await getToken();
    const headers = {
      Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`,
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetchImpl(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const ra = Number(res.headers.get('retry-after'));
      // 400 = a workflow validator / field rule; its errorMessages (e.g. "Please update the Work Category")
      // are what the user needs to see. Only that array, clipped - never the rest of the body.
      let detail;
      if (res.status === 400) {
        try {
          const m = JSON.parse((await res.text()).slice(0, 20_000)).errorMessages;
          detail = Array.isArray(m) ? m.filter((x) => typeof x === 'string').join('; ').slice(0, 200) || undefined : undefined;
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
    const content = paragraphs.map((p) => ({
      type: 'paragraph',
      content: p.split('\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]),
    }));
    return request('POST', `/rest/api/3/issue/${key}/comment`, { body: { body: { type: 'doc', version: 1, content } } });
  }

  /** Workflow transitions available for the issue right now ({ id, name, to: { name }, fields }). */
  async function getTransitions(key) {
    assertIssueKey(key);
    return (await request('GET', `/rest/api/3/issue/${key}/transitions`, { query: { expand: 'transitions.fields' } }))?.transitions ?? [];
  }

  const lc = (s) => String(s ?? '').trim().toLowerCase();

  /**
   * Moves the issue to status `target` (case-insensitive). If the direct transition is missing, or needs a
   * Resolution that it does not offer (e.g. Open → Resolved has no "Fixed"), it first walks through the
   * `via` statuses in order (e.g. "Start [In Dev]"). Sets `resolution` when a transition requires one.
   * Returns { done, from, to, path } or throws listing what is available.
   */
  async function transitionTo(key, target, { via = [], resolution = '' } = {}) {
    if (!lc(target)) throw new Error('No target status given');
    const status = async () => (await getIssue(key, { fields: ['status'] }))?.fields?.status?.name;
    const first = await status();
    const path = [];
    for (let hop = 0; hop < 5; hop++) {
      const from = hop === 0 ? first : await status();
      if (lc(from) === lc(target)) return { done: path.length > 0, from: first, to: from, path };
      const list = await getTransitions(key);
      const usable = (t) => {
        const f = t.fields?.resolution;
        if (!f?.required) return { ok: true, fields: undefined };
        const v = (f.allowedValues ?? []).find((x) => lc(x.name) === lc(resolution));
        return v ? { ok: true, fields: { resolution: { id: String(v.id) } } } : { ok: false };
      };
      const direct = list.find((t) => lc(t.to?.name) === lc(target)) ?? list.find((t) => lc(t.name) === lc(target));
      let pick = direct && usable(direct).ok ? direct : null;
      if (!pick) pick = via.map((v) => list.find((t) => lc(t.to?.name) === lc(v) && lc(v) !== lc(from))).find((t) => t && usable(t).ok) ?? null;
      if (!pick) {
        const why = direct ? `"${direct.to?.name}" needs a Resolution; "${resolution || '(none set)'}" is not offered (${(direct.fields?.resolution?.allowedValues ?? []).map((x) => x.name).join(', ')})` : 'no such transition';
        throw new Error(`Cannot move ${key} from "${from}" to "${target}": ${why}. Available: ${list.map((t) => t.to?.name ?? t.name).join(', ') || 'none'}`);
      }
      const body = { transition: { id: String(pick.id) } };
      const fields = usable(pick).fields;
      if (fields) body.fields = fields;
      await request('POST', `/rest/api/3/issue/${key}/transitions`, { body });
      path.push(pick.to?.name ?? pick.name);
    }
    throw new Error(`Gave up moving ${key} to "${target}" after ${path.join(' → ')}`);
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

  return { searchIssues, getIssue, getChangelog, getComments, addComment, getTransitions, transitionTo, setOptionIfEmpty, myself, browseUrl: (key) => new URL(`/browse/${key}`, origin).href };
}
