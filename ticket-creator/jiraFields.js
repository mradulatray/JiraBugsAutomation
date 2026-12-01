// Jira's own rules for a project + issue type (createmeta) -> the extra form fields the portal shows,
// their validation, and their Jira REST v3 values. Fields the form already covers are "handled".

const HANDLED = new Set(['project', 'issuetype', 'summary', 'description', 'priority', 'assignee', 'labels', 'components', 'reporter', 'attachment', 'issuelinks', 'parent']);
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

function kindOf(f) {
  const custom = String(f.schema?.custom ?? '');
  const type = f.schema?.type;
  const items = f.schema?.items;
  if (custom.endsWith('gh-epic-link')) return 'epic';
  if (custom.endsWith(':textarea')) return 'textarea';
  if (type === 'string') return 'text';
  if (type === 'number') return 'number';
  if (type === 'option') return 'option';
  if (type === 'option-with-child') return 'cascade';
  if (type === 'array' && items === 'option') return 'multi';
  if (type === 'array' && items === 'string') return 'labels';
  if (type === 'date') return 'date';
  return 'unsupported';
}

/** createmeta field list -> compact descriptors. */
export function simplifyMeta(rawFields = []) {
  return rawFields.map((f) => ({
    id: f.fieldId ?? f.key,
    name: String(f.name ?? f.fieldId).trim(),
    required: Boolean(f.required),
    hasDefault: Boolean(f.hasDefaultValue),
    kind: kindOf(f),
    allowed: (f.allowedValues ?? []).filter((v) => v && !v.disabled && (v.value ?? v.name)).slice(0, 200).map((v) => ({
      value: String(v.value ?? v.name),
      children: (v.children ?? []).filter((c) => !c.disabled).map((c) => String(c.value ?? c.name)),
    })),
  }));
}

/**
 * Splits the project's fields into what the portal needs to know:
 *  extras   - fields to render generically (required ones + recommended optional ones from config)
 *  epic     - the Epic Link field (or null)
 *  blockers - required fields the portal cannot fill (creation would fail)
 */
export function planFields(meta, cfg, issueType) {
  const recommended = new Set((cfg.optionalFields?.[issueType] ?? []).map(norm));
  const handled = new Set([...HANDLED, cfg.severity?.field]);
  const extras = [];
  const blockers = [];
  let epic = null;
  for (const f of meta) {
    if (handled.has(f.id)) continue;
    if (f.kind === 'epic') {
      if (f.required || recommended.has(norm(f.name)) || issueType === 'Story') epic = f;
      continue;
    }
    const wanted = (f.required && !f.hasDefault) || recommended.has(norm(f.name));
    if (!wanted) continue;
    if (f.kind === 'unsupported') {
      if (f.required && !f.hasDefault) blockers.push(f.name);
      continue;
    }
    extras.push(f);
  }
  return {
    extras,
    epic,
    blockers,
    componentsRequired: meta.some((f) => f.id === 'components' && f.required),
    hasField: (id) => meta.some((f) => f.id === id),
  };
}

const isEmpty = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !v.value);

/** Normalises the browser/drafter value of one extra field (labels, not ids). */
export function normalizeExtraValue(f, v) {
  if (isEmpty(v)) return undefined;
  const s = (x, n = 500) => String(x ?? '').trim().slice(0, n);
  switch (f.kind) {
    case 'text': return s(v, 255) || undefined;
    case 'textarea': return s(v, 5000) || undefined;
    case 'number': { const n = Number(v); return Number.isFinite(n) ? n : undefined; }
    case 'date': return /^\d{4}-\d{2}-\d{2}$/.test(s(v)) ? s(v) : undefined;
    case 'option': return s(typeof v === 'object' ? v.value : v, 200) || undefined;
    case 'multi': return [...new Set((Array.isArray(v) ? v : [v]).map((x) => s(x, 200)).filter(Boolean))].slice(0, 20);
    case 'labels': return [...new Set((Array.isArray(v) ? v : String(v).split(/[,\s]+/)).map((x) => s(x, 100).replace(/\s+/g, '_')).filter(Boolean))].slice(0, 20);
    case 'cascade': {
      const [value, child] = typeof v === 'string' ? v.split(/\s*\/\s*/) : [v.value, v.child];
      const out = { value: s(value, 200) };
      if (s(child, 200)) out.child = s(child, 200);
      return out.value ? out : undefined;
    }
    default: return undefined;
  }
}

/** Problems for the extra fields (empty = valid). */
export function validateExtras(extra, plan) {
  const problems = [];
  for (const f of plan.extras) {
    const v = extra[f.id];
    if (isEmpty(v)) {
      if (f.required) problems.push(`${f.name} is required`);
      continue;
    }
    const names = f.allowed.map((a) => a.value);
    if (f.kind === 'option' && names.length && !names.includes(v)) problems.push(`${f.name}: "${v}" is not an allowed value`);
    if (f.kind === 'multi' && names.length) {
      const bad = v.filter((x) => !names.includes(x));
      if (bad.length) problems.push(`${f.name}: not allowed: ${bad.join(', ')}`);
    }
    if (f.kind === 'cascade') {
      const parent = f.allowed.find((a) => a.value === v.value);
      if (!parent) problems.push(`${f.name}: "${v.value}" is not an allowed value`);
      else if (v.child && !parent.children.includes(v.child)) problems.push(`${f.name}: "${v.child}" is not allowed under "${v.value}"`);
      else if (!v.child && parent.children.length && f.required) problems.push(`${f.name}: choose a value under "${v.value}"`);
    }
  }
  return problems;
}

const adfText = (text) => ({
  type: 'doc', version: 1,
  content: String(text).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).map((p) => ({
    type: 'paragraph',
    content: p.split('\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]),
  })),
});

/** Jira REST v3 field values for the filled extras (+ epic link). */
export function extrasToJira(extra, plan, epicKey) {
  const out = {};
  for (const f of plan.extras) {
    const v = extra[f.id];
    if (isEmpty(v)) continue;
    switch (f.kind) {
      case 'textarea': out[f.id] = adfText(v); break;
      case 'option': out[f.id] = { value: v }; break;
      case 'multi': out[f.id] = v.map((value) => ({ value })); break;
      case 'cascade': out[f.id] = v.child ? { value: v.value, child: { value: v.child } } : { value: v.value }; break;
      default: out[f.id] = v;
    }
  }
  if (plan.epic && epicKey) out[plan.epic.id] = epicKey;
  return out;
}

/** Compact description of the fields for Claude's prompt. */
export function describeForPrompt(plan) {
  const lines = plan.extras.map((f) => {
    const vals = f.allowed.length
      ? ` one of: ${f.allowed.slice(0, 40).map((a) => (a.children.length ? `"${a.value}" (child: ${a.children.slice(0, 15).map((c) => `"${c}"`).join(', ')})` : `"${a.value}"`)).join(', ')}`
      : '';
    const shape = { multi: 'array of values', cascade: '{"value": parent, "child": child}', number: 'number', date: 'YYYY-MM-DD', labels: 'array of words', textarea: 'text', text: 'short text', option: 'one value' }[f.kind];
    return `    - "${f.id}" = ${f.name}${f.required ? ' (REQUIRED)' : ' (optional)'} - ${shape}${vals}`;
  });
  return lines.join('\n') || '    (none)';
}
