// Answers for the security checklist some Jira transitions require (NGRES/NGBUGS Story workflow, "Start [In Dev]"):
//   - Any new third party library/JS introduced?
//   - Any new user-controlled data shown on website?
//   - New SQL/System command/JS/XML/JSON/New Parameter introduced?
// Derived from the merged change itself (changed files + Security agent verdict), never guessed blindly;
// every answer carries the reason, which is posted to Jira.

const DEPENDENCY_FILE = /(^|\/)(Podfile(\.lock)?|Package\.swift|Package\.resolved|Cartfile(\.resolved)?|[^/]+\.podspec|package(-lock)?\.json|yarn\.lock|build\.gradle(\.kts)?)$|\.js$/i;
const WEB_FILE = /\.(html?|php|jsp|js|tsx?|vue)$/i;
const API_FILE = /(api|service|request|network|endpoint|client|repository|query|sql|parser|json|xml)/i;

/** Local calendar date YYYY-MM-DD (Jira date pickers are day-based, in the team's timezone). */
const day = (iso) => {
  const d = iso ? new Date(iso) : new Date();
  return Number.isNaN(d.getTime()) ? new Date().toLocaleDateString('en-CA') : d.toLocaleDateString('en-CA');
};

/** Team-convention values for transition fields, by exact field name (postMerge.jiraFieldDefaults, e.g. VR Request = NA). */
export function configuredAnswers(defaults = {}) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return Object.entries(defaults ?? {}).filter(([k, v]) => k && v !== undefined && v !== null && v !== '')
    .map(([name, value]) => ({ match: new RegExp(`^\\s*${esc(name.trim())}\\s*\\.?$`, 'i'), value: String(value), reason: 'team default (config)' }));
}

/** Dev Date = the day the automation started work, Dev End Date = the merge day (screens may require them). */
export function deriveDateAnswers({ startedAt, mergedAt } = {}) {
  return [
    { match: /^\s*dev\s*(start\s*)?date\s*\.?$/i, value: day(startedAt), reason: 'work started' },
    { match: /^\s*dev\s*end\s*date\s*\.?$/i, value: day(mergedAt), reason: 'merged' },
  ];
}

const list = (xs) => xs.slice(0, 3).join(', ') + (xs.length > 3 ? ` +${xs.length - 3} more` : '');

/** [{ match: RegExp (Jira field name), value: 'Yes'|'No', reason }] for jiraClient.transitionTo({ answers }). */
export function deriveSecurityAnswers(analysis) {
  const files = Array.isArray(analysis?.files) ? analysis.files : [];
  const sec = analysis?.security ?? {};
  const deps = files.filter((f) => DEPENDENCY_FILE.test(f));
  const web = files.filter((f) => WEB_FILE.test(f));
  const api = files.filter((f) => API_FILE.test(f.split('/').pop() ?? ''));
  const flagged = sec.output?.sensitive === true || Boolean(sec.required) || sec.output?.verdict === 'fail' || sec.output?.verdict === 'concerns';
  const known = files.length > 0;
  return [
    {
      match: /third\s*party\s*library/i,
      value: deps.length ? 'Yes' : 'No',
      reason: deps.length ? `dependency/JS files changed: ${list(deps)}` : known ? 'no dependency or JS files changed' : 'changed files unknown; the automation cannot edit dependency files',
    },
    {
      match: /user[- ]controlled data/i,
      value: web.length ? 'Yes' : 'No',
      reason: web.length ? `web files changed: ${list(web)}` : 'no website files changed (iOS app change)',
    },
    {
      match: /sql|system command|new parameter/i,
      value: flagged || api.length ? 'Yes' : 'No',
      reason: flagged
        ? `Security agent flagged the change (${sec.output?.verdict ?? (sec.required ? 'review required' : 'sensitive')})`
        : api.length
          ? `API/request code changed: ${list(api)}`
          : sec.status === 'ok' ? 'Security agent: not sensitive; no API/request code changed' : 'no API/request code changed',
    },
  ];
}
