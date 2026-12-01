// Microsoft Teams channel notifications via a Teams "Workflows" webhook (Power Automate:
// "Post to a channel when a webhook request is received") or a classic Incoming Webhook.
// Both accept the same Adaptive Card envelope. The URL is a secret (Keychain: teams-webhook-url)
// and is only ever sent to Microsoft hosts; failures are logged, never thrown (a notification
// must not break a job).

const ALLOWED_HOST = /(^|\.)(webhook\.office\.com|logic\.azure\.com|powerautomate\.com|powerplatform\.com|office\.com)$/i;
const URL_RE = /https?:\/\/[^\s)]+/g;
const ATTENTION = /fail|needs|approval|review|timed out|security|closed|error/i;
const GOOD = /ready|merged|started|resolved|created|fixed/i;

export function validTeamsUrl(raw) {
  try {
    const u = new URL(String(raw).trim());
    return u.protocol === 'https:' && ALLOWED_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

/** Adaptive Card for one event: "NGRES-1: merged" + message + buttons (Jira, any link in the message). */
export function teamsCard({ title, message = '', jiraBaseUrl = '', service = 'ngauto' }) {
  const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
  const t = clean(title, 150);
  const m = clean(message, 1000);
  const key = /^([A-Z][A-Z0-9_]+-\d+)\b/.exec(t)?.[1];
  const actions = [];
  if (key && /^https:\/\//.test(jiraBaseUrl)) actions.push({ type: 'Action.OpenUrl', title: `Open ${key}`, url: `${jiraBaseUrl.replace(/\/$/, '')}/browse/${key}` });
  for (const url of (m.match(URL_RE) ?? []).slice(0, 2)) {
    actions.push({ type: 'Action.OpenUrl', title: /merge_requests/.test(url) ? 'Open MR' : 'Open link', url });
  }
  const color = ATTENTION.test(t) ? 'Attention' : GOOD.test(t) ? 'Good' : 'Default';
  return {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      contentUrl: null,
      content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
        type: 'AdaptiveCard',
        version: '1.4',
        body: [
          { type: 'TextBlock', text: t, weight: 'Bolder', size: 'Medium', color, wrap: true },
          ...(m ? [{ type: 'TextBlock', text: m, wrap: true }] : []),
          { type: 'TextBlock', text: `${service} · ${new Date().toLocaleString('en-GB', { hour12: false })}`, isSubtle: true, size: 'Small', spacing: 'Small' },
        ],
        ...(actions.length ? { actions } : {}),
      },
    }],
  };
}

export function createTeamsNotifier({ getUrl, jiraBaseUrl = '', logger, fetchImpl = globalThis.fetch, timeoutMs = 10_000 }) {
  let warnedMissing = false;
  async function send(title, message = '') {
    let url;
    try {
      url = await getUrl();
    } catch {
      url = null;
    }
    if (!url) {
      if (!warnedMissing) logger?.warn('notify.teams_disabled', { hint: 'store the Teams webhook URL: node cli/ngauto.js secret set teams-webhook-url' });
      warnedMissing = true;
      return { ok: false, reason: 'missing_url' };
    }
    if (!validTeamsUrl(url)) {
      logger?.warn('notify.teams_bad_url', { hint: 'teams-webhook-url must be an https Teams/Power Automate webhook URL' });
      return { ok: false, reason: 'bad_url' };
    }
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(teamsCard({ title, message, jiraBaseUrl })),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel().catch(() => {});
      if (!res.ok) {
        logger?.warn('notify.teams_failed', { status: res.status });
        return { ok: false, reason: `http_${res.status}` };
      }
      return { ok: true };
    } catch (err) {
      logger?.warn('notify.teams_failed', { err: { message: String(err?.message ?? err).slice(0, 200) } });
      return { ok: false, reason: 'network' };
    }
  }
  return send;
}
