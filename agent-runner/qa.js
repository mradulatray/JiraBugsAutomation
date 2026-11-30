// QA agent (code-driven): impact-based test selection, `xcodebuild test`, real results only.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const TEST_SUFFIX = /(ITTestCases|ITTestCase|TestCases|TestCase|ITCase|ItCase|Tests|Test)$/;

/** Test classes under `testDirs` (relative to appDir): [{ className, file, content }]. */
export function discoverTests(appDir, testDirs) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.swift')) {
        const className = name.replace(/\.swift$/, '');
        const content = readFileSync(p, 'utf8');
        if (new RegExp(`class\\s+${className}\\b`).test(content)) out.push({ className, file: path.relative(appDir, p), content });
      }
    }
  };
  for (const d of testDirs) if (existsSync(path.join(appDir, d))) walk(path.join(appDir, d));
  return out;
}

/**
 * Tests related to the changed files: a test that names a changed type, a test whose name stem is the
 * prefix of a changed file (NGJobDetailITCase ↔ NGJobDetailViewController), or a changed test itself.
 * Returns [{ className, why }], at most maxClasses.
 */
export function selectTests({ changedFiles, tests, testDirs, maxClasses = 6 }) {
  const picked = new Map();
  const changedTests = changedFiles.filter((f) => testDirs.some((d) => f.startsWith(`${d}/`)));
  for (const f of changedTests) {
    const t = tests.find((x) => x.file === f);
    if (t) picked.set(t.className, 'test file changed');
  }
  const sources = changedFiles.filter((f) => f.endsWith('.swift') && !changedTests.includes(f)).map((f) => path.basename(f, '.swift'));
  for (const t of tests) {
    if (picked.has(t.className)) continue;
    const stem = t.className.replace(TEST_SUFFIX, '');
    for (const s of sources) {
      if (new RegExp(`\\b${s}\\b`).test(t.content)) { picked.set(t.className, `uses ${s}`); break; }
      if (stem.length >= 6 && s.startsWith(stem)) { picked.set(t.className, `same module as ${s}`); break; }
    }
  }
  return [...picked].slice(0, maxClasses).map(([className, why]) => ({ className, why }));
}

/** XCTest lines → [{ test: 'Target/Class/method', result }] (last result wins for retried tests). */
export function parseTestResults(log) {
  const map = new Map();
  for (const m of String(log).matchAll(/Test Case '-\[([\w]+)\.([\w]+) ([\w]+)\]' (passed|failed)/g)) map.set(`${m[1]}/${m[2]}/${m[3]}`, m[4]);
  return [...map].map(([test, result]) => ({ test, result }));
}

export function createQaRunner({ config, run }) {
  const qa = config.qa;
  /** Runs xcodebuild test; `only` = ['Class', …] or null for the whole target. */
  async function runTests({ cwd, only, logFile, signal, derivedData }) {
    const args = ['test', '-workspace', qa.workspace ?? 'NaukriGulf.xcworkspace', '-scheme', qa.scheme, '-configuration', 'Debug',
      '-destination', qa.destination, '-derivedDataPath', derivedData, 'CODE_SIGNING_ALLOWED=NO',
      ...(only ? only.map((c) => `-only-testing:${qa.target}/${c}`) : [`-only-testing:${qa.target}`])];
    const r = await run('xcodebuild', args, { cwd, signal, timeoutMs: (qa.timeoutMin ?? 30) * 60_000, logFile });
    if (r.aborted) throw Object.assign(new Error('aborted'), { aborted: true });
    const out = `${r.stdout}\n${r.stderr}`;
    const results = parseTestResults(out);
    const lastError = out.split('\n').filter((l) => /error:|xcodebuild: error|Unable to find a destination/.test(l)).slice(-3).join(' | ').slice(0, 400);
    return {
      results,
      timedOut: r.timedOut,
      // No test ran at all: simulator/build/setup problem - never reported as a test result.
      envError: results.length === 0 ? (r.timedOut ? `timed out after ${qa.timeoutMin} min` : lastError || `xcodebuild test exited ${r.code} without running tests`) : null,
      tail: out.split('\n').filter((l) => /error|failed|Test Case/.test(l)).slice(-60).join('\n').slice(0, 8000),
    };
  }
  return { runTests };
}
