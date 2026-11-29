// classify-tests.mjs <repo> [summary|files|F|M|C|O|json]
// Deterministic, read-only classification of tracked tests and pending D22 destinations.
//   C  behaviour  : imports/requires/spawns product code and does NOT read product source as text
//   F  source-text: reads product source files as text (readFileSync/readFile/?raw) and does not execute product code
//   M  mixed      : both
//   O  other      : neither pattern (helpers-only, pure-data, shell)
// "Product source read" = the file has a read call AND one non-import, non-spawn line gives evidence:
//   (1) a read call whose own line names product code (top-level product dir literal, path segments, __dirname/..,
//       require.resolve, or any literal with a code extension), excluding fixtures/tmp/.json/.sql/worker/test files;
//   (2) a product path literal with a code extension elsewhere in the file (helper read("src/x.ts"), file tables).
// Output "files": kind, file, reads, evidence, subject (legacy: tests/desktop path forces desktop), content subject (never by path),
// guard (a = V1 text guard / b = Desktop by content / c = intentional static guard in static-guards.allowlist.txt), directory.
// Limits: text heuristic. A test that reads source only to locate something, or that both spawns and reads a script,
// lands in M. Audit with mode "files" (prints the evidence line per file).
// Exempt (not a read): a code path used only as an argument of a spawn/exec/fork call, or passed as data to a function
// imported from a relative product module. Known gap: a spawn aimed at a reader (node -e "readFileSync(...)", grep over
// source) is exempt like any spawn line; the imported module is not inspected for readFile.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { repoArg, tracked, read, head } from './lib.mjs';
const repo = repoArg();
const mode = process.argv[3] || 'summary';

const DIRS = [
  ['tests/component-dom', f => /^tests\/component-dom\/[^/]+\.test\.tsx?$/.test(f)],
  ['tests/integration', f => /^tests\/integration\/[^/]+\.test\.tsx?$/.test(f)],
  ['tests/desktop', f => /^tests\/desktop\/[^/]+\.test\.tsx?$/.test(f)],
  ['tests/unit+component', f => /^tests\/(unit|component)\/[^/]+\.test\.tsx?$/.test(f)],
  ['tests/e2e-web', f => /^tests\/e2e-web\/[^/]+\.(test|e2e)\.(mjs|cjs)$/.test(f)],
  ['tests/e2e (Desktop)', f => /^tests\/e2e\/[^/]+\.e2e\.mjs$/.test(f)],
  ['tests/catalog-harness', f => /^tests\/catalog-harness\/[^/]+\.e2e\.mjs$/.test(f)],
  ['tests/playback-*', f => /^tests\/playback-[^/]+\/[^/]+\.test\.mjs$/.test(f)],
  ['tests/(root)', f => /^tests\/[^/]+\.(test\.(mjs|sh)|browser\.mjs)$/.test(f)],
  ['cloud-server/tests', f => /^cloud-server\/tests\/[^/]+\.(test|integration|runner)\.(cjs|mjs)$/.test(f)],
  ['cloud-server/tests/catalog', f => /^cloud-server\/tests\/catalog\/[^/]+\.(test|integration)\.cjs$/.test(f)],
  ['cloud-server/tests/catalog-harness', f => /^cloud-server\/tests\/catalog-harness\/[^/]+\.(test|integration)\.cjs$/.test(f)],
  ['scripts (guards)', f => /^scripts\/(regression-[^/]+|test-[^/]+|[^/]+\.test|run-regressions(?:-desktop)?)\.(mjs|cjs|ts)$/.test(f) || /^scripts\/catalog-bench\/[^/]+\.test\.cjs$/.test(f)],
];

const Q = '[\'"`]';
const READ_CALL = /\b(readFileSync|readFile)\s*\(/;
const RAW_IMPORT = new RegExp('\\?raw' + Q);
const IMPORT_LINE = new RegExp('^\\s*(import\\b|\\}?\\s*from\\s+' + Q + '|export\\b.*\\bfrom\\b|.*\\brequire\\s*\\(|.*\\bimport\\s*\\(|.*\\b(vi|jest)\\.(mock|doMock|importActual)\\s*\\()');
const SPAWN_LINE = /\b(spawnSync|execFileSync|execSync|spawn|fork|execFile)\s*\(/;
const TOP = '(?:\\.{1,2}/)*(?:src|cloud-server|src-tauri|\\.github|scripts|deploy|public|DESIGN|BLUEPRINT)/';
const CODE_EXT = '(?:tsx?|jsx?|cjs|mjs|rs|css|ya?ml|ps1|sh|html|toml|conf)';
const PRODUCT_LITERAL = new RegExp(Q + '(' + TOP + '[^\'"`\\n]*|index\\.html|vite\\.config\\.ts|package\\.json|VERSION)' + Q);
const ANY_CODE_LITERAL = new RegExp(Q + '[^\'"`\\n]*\\.' + CODE_EXT + Q);
const ENDS_CODE = new RegExp('\\.' + CODE_EXT + '$');
const JOIN_SEG = new RegExp(Q + '(src|cloud-server|src-tauri|\\.github|scripts|deploy|public)' + Q + '\\s*,');
const UP_DIR = new RegExp('__dirname\\s*,\\s*' + Q + '\\.\\.' + Q + '|require\\.resolve\\(|new URL\\(\\s*' + Q + '\\.\\.?/');
const TESTISH = /(\.worker\.|\.test\.|\.integration\.|\.e2e\.|fixtures?|helpers?\/|tmp|\.json['"`]|\.sql['"`])/i;
const IMPORT_PRODUCT = new RegExp(
  '(from\\s+' + Q + '(?:\\.\\./)+(?:src|cloud-server|scripts)/' +
  '|from\\s+' + Q + '@/' +
  '|from\\s+' + Q + '\\./(?!helpers)' +
  '|import\\(\\s*' + Q + '(?:\\.\\./)+(?:src|cloud-server|scripts)/' +
  '|import\\(\\s*' + Q + '@/' +
  '|require\\(\\s*' + Q + '\\.\\./(?:\\.\\./)*(?!tests/|helpers/|fixtures/|node_modules/)[^\'"`]+' + Q + '\\s*\\)' +
  '|require\\(\\s*path\\.(?:join|resolve)\\([^)]*\\.\\.[^)]*\\)\\s*\\))');
const SPAWN = SPAWN_LINE;
const WDIO = new RegExp('\\bbrowser\\.(url|execute|\\$)|\\$\\(\\s*' + Q);

// A path that is never read: (a) bound to a name whose every other use is inside a spawn/exec/fork call, or
// (b) passed as data to a function imported from product code (callee imported from a non-helper module).
const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// (b) applies only to RELATIVE modules (require('../x') / from './x'), never node:* or packages (path.join/resolve are not product code).
const RELATIVE_MODULE = new RegExp('(?:require\\(|from)\\s*' + Q + '\\.{1,2}/');
// Fail-closed: true when the imported module cannot be found/read or itself contains a read call (it may read the path).
let currentFile = '';
function moduleReads(importLine) {
  const spec = /(?:require\(|from)\s*['"`](\.{1,2}\/[^'"`]+)['"`]/.exec(importLine)?.[1];
  if (!spec) return true;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(currentFile), spec));
  for (const ext of ['', '.js', '.cjs', '.mjs', '.ts', '.tsx', '/index.js', '/index.ts']) {
    const text = read(repo, base + ext);
    if (text) return READ_CALL.test(text);
  }
  return true;
}
// True when the spawn call starting on line j is still open (parentheses unbalanced) at line i with no read call between.
function spawnOpenAt(ls, j, i) {
  if (j === i) return true;
  const m = SPAWN_LINE.exec(ls[j]);
  let depth = 0;
  for (let k = j; k < i; k++) {
    const text = k === j ? ls[k].slice(m.index) : ls[k];
    if (k > j && READ_CALL.test(text)) return false;
    for (const ch of text.replace(/'[^'\n]*'|"[^"\n]*"/g, "''")) { if (ch === '(') depth++; else if (ch === ')') depth--; }
    if (depth <= 0) return false;
  }
  return true;
}
// A cpSync/copyFileSync whose destination is then launched (spawn/exec/fork/require/import naming the same destination
// expression, or the name it is bound to) copies code to RUN it, not to read it. Fail-closed: single-line copy calls only,
// and any read call that names the destination keeps the copy as source-text evidence.
const COPY_CALL = /\b(?:cpSync|copyFileSync)\s*\(/;
function topLevelArgs(text) {
  const out = []; let depth = 0, quote = '', cur = '';
  for (const ch of text) {
    if (quote) { cur += ch; if (ch === quote) quote = ''; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) { out.push(cur.trim()); return out; } depth--; }
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  return null;
}
function copyIsLaunched(l, ls) {
  const m = COPY_CALL.exec(l);
  if (!m) return false;
  const args = topLevelArgs(l.slice(m.index + m[0].length));
  if (!args || args.length < 2 || !args[1]) return false;
  const norm = x => x.replace(/\s+/g, '');
  const dest = norm(args[1]);
  const bound = /^[A-Za-z_$][\w$]*$/.test(dest);
  const names = new RegExp('(?<![\\w$.])' + esc(dest) + '(?![\\w$])');
  const uses = ls.filter(x => x !== l && (bound ? names.test(x.replace(/'[^'\n]*'|"[^"\n]*"/g, "''")) : norm(x).includes(dest)));
  if (!uses.length || uses.some(x => READ_CALL.test(x))) return false;
  return uses.some(x => SPAWN_LINE.test(x) || /\b(require|import)\s*\(/.test(x));
}
function notRead(l, ls) {
  if (copyIsLaunched(l, ls)) return true;
  const decl = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(l);
  if (decl) {
    const id = new RegExp('(?<![\\w$.])' + esc(decl[1]) + '(?![\\w$])');
    // a use is a launch when its line, or one of the two lines above (multi-line call), holds the spawn call
    // (another declaration of the same name is a different scope: ignored)
    const redecl = new RegExp('^\\s*(?:const|let|var)\\s+' + esc(decl[1]) + '\\s*=');
    const idx = ls.map((x, i) => (x !== l && !/^\s*\/\//.test(x) && id.test(x.replace(/'[^'\n]*'|"[^"\n]*"/g, "''")) && !redecl.test(x) ? i : -1)).filter(i => i >= 0);
    const launched = i => !READ_CALL.test(ls[i]) && [i, i - 1, i - 2].some(j => j >= 0 && SPAWN_LINE.test(ls[j]) && spawnOpenAt(ls, j, i));
    if (idx.length && idx.every(launched)) return true;
  }
  const call = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(\s*\[?\s*['"`]/.exec(l);
  if (call && !READ_CALL.test(l)) {
    const name = esc(call[1]);
    const imp = new RegExp('^\\s*(?:(?:const|let|var)\\s+\\{[^}]*\\b' + name + '\\b[^}]*\\}\\s*=\\s*require|import\\s*\\{[^}]*\\b' + name + '\\b[^}]*\\}\\s*from)');
    const src = ls.find(x => imp.test(x));
    if (src && RELATIVE_MODULE.test(src) && !/helpers?\b|fixtures?\b/i.test(src) && !moduleReads(src)) return true;
  }
  return false;
}

function sourceEvidence(ls) {
  for (const l of ls) {
    if (RAW_IMPORT.test(l)) return l.trim();
    if (IMPORT_LINE.test(l) && !READ_CALL.test(l)) continue;
    if (SPAWN_LINE.test(l)) continue;
    if (READ_CALL.test(l)) {
      if (PRODUCT_LITERAL.test(l) || JOIN_SEG.test(l)) { if (!TESTISH.test(l)) return l.trim(); else continue; }
      if (UP_DIR.test(l) && !TESTISH.test(l)) return l.trim();
      if (ANY_CODE_LITERAL.test(l) && !TESTISH.test(l)) return l.trim();
      continue;
    }
    const m = PRODUCT_LITERAL.exec(l);
    if (m && notRead(l, ls)) continue;
    if (m && ENDS_CODE.test(m[1]) && !TESTISH.test(m[1])) return l.trim();
    if (m && /^(src|cloud-server)\/[a-z-]+$/.test(m[1])) return l.trim(); // walk("src/features")
    if (JOIN_SEG.test(l) && ANY_CODE_LITERAL.test(l) && !TESTISH.test(l) && !notRead(l, ls)) return l.trim();
  }
  return '';
}

// Subject of an F/M test (derived, fail-closed): "desktop" only when every product path it names is Desktop-only
// (src files reachable only through DesktopExperience per src-reach `desktop-only`, src-tauri/, DESIGN/, release/Desktop
// scripts and workflows). Any other or unrecognised code path, or no recognisable path at all, gives "v1".
const SEG = new RegExp(Q + '([^\'"`\\s,()]+)' + Q, 'g');
const RUN = new RegExp(Q + '[^\'"`\\s,()]+' + Q + '(?:\\s*,\\s*' + Q + '[^\'"`\\s,()]+' + Q + ')+', 'g');
const KNOWN_TOP = /^(src|cloud-server|src-tauri|\.github|scripts|deploy|public|DESIGN|BLUEPRINT)\//;
const ROOT_FILES = /^(index\.html|vite\.config\.ts|package\.json|VERSION)$/;
const DESKTOP_PATH = /^(src-tauri\/|DESIGN\/|\.github\/workflows\/release-desktop)|^scripts\/[^/]*(release|desktop|tauri|updater|authenticode|windows|macos|msi|nsis)[^/]*$/i;
let desktopSrc = null;
function desktopOnlySrc() {
  if (!desktopSrc) {
    const out = execFileSync(process.execPath, [fileURLToPath(new URL('src-reach.mjs', import.meta.url)), repo, 'desktop-only'], { encoding: 'utf8', maxBuffer: 1 << 26 });
    desktopSrc = new Set(out.split(/\r?\n/).map(l => l.split('\t')[0]).filter(Boolean));
  }
  return desktopSrc;
}
export function namedPaths(text) {
  const cands = new Set();
  for (const l of text.split(/\r?\n/)) {
    if (IMPORT_LINE.test(l) && !READ_CALL.test(l)) continue;
    for (const m of l.matchAll(RUN)) {
      const segs = [...m[0].matchAll(SEG)].map(x => x[1]).filter(x => !/^(utf-?8|latin1|ascii|binary)$/i.test(x));
      if (segs.length > 1 && !segs[0].includes('/')) cands.add(segs.join('/'));
    }
    for (const m of l.matchAll(SEG)) cands.add(m[1]);
  }
  const known = [], unknown = [];
  for (const c of cands) {
    const n = c.replace(/^(\.{1,2}\/)+/, '');
    if (KNOWN_TOP.test(n) || ROOT_FILES.test(n)) known.push(n);
    else if (ENDS_CODE.test(c) && !TESTISH.test(c)) unknown.push(c);
  }
  return { known, unknown };
}
export function subjectOf(text, isDesktopSrc = f => desktopOnlySrc().has(f)) {
  const { known, unknown } = namedPaths(text);
  const product = known.filter(f => !TESTISH.test(f) || /^src\//.test(f));
  if (!product.length || unknown.length) return 'v1';
  const isDir = f => !/\.[a-z0-9]+$/i.test(f);
  return product.every(f => DESKTOP_PATH.test(f) || (/^src\//.test(f) && !isDir(f) && isDesktopSrc(f))) ? 'desktop' : 'v1';
}

const rows = [];
const allowlist = new Set(read(repo, 'scripts/metrics/static-guards.allowlist.txt').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')));
// Include new worktree tests so the ratchet can be checked before the integrator commits.
const added = execFileSync('git', ['-C', repo, '-c', 'core.quotepath=off', 'ls-files', '--others', '--exclude-standard', '-z', '--', 'tests/desktop', 'scripts/run-regressions-desktop.mjs'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const files = [...new Set([...tracked(repo, 'tests', 'cloud-server/tests', 'scripts'), ...added])]
  .filter(f => existsSync(path.join(repo, f))).sort();
for (const [dir, pred] of DIRS) {
  for (const f of files.filter(pred)) {
    const t = read(repo, f);
    currentFile = f;
    const ls = t.split(/\r?\n/);
    const hasRead = READ_CALL.test(t) || RAW_IMPORT.test(t);
    const evidence = hasRead ? sourceEvidence(ls) : '';
    const readsSource = !!evidence;
    // import evidence must sit on a real import/require line, never inside an assertion string
    const importLines = ls.filter(l => /^\s*(import\b|\}\s*from\b|export\b)/.test(l) || (/\b(require|import)\s*\(/.test(l) && !/\b(expect|toContain|toMatch|includes)\b|assert\./.test(l)));
    const executes = importLines.some(l => IMPORT_PRODUCT.test(l)) || SPAWN.test(t) || WDIO.test(t);
    const kind = readsSource && executes ? 'M' : readsSource ? 'F' : executes ? 'C' : 'O';
    const reads = (t.match(/\b(readFileSync|readFile)\s*\(/g) || []).length;
    const hasDesktopEntry = dir === 'tests/desktop' || f === 'scripts/run-regressions-desktop.mjs';
    const isText = kind === 'F' || kind === 'M';
    const contentSubject = isText ? subjectOf(t) : '';
    const subject = isText ? hasDesktopEntry ? 'desktop' : contentSubject : '';
    // guard (E1): c = intentional static guard (allowlist), b = Desktop by CONTENT, a = text guard with V1 subject. The path
    // (`dir`, last column) is reported but never decides: a tests/desktop file that names V1 code is still (a).
    const guard = !isText ? '' : allowlist.has(f) ? 'c' : contentSubject === 'desktop' ? 'b' : 'a';
    rows.push({ dir, file: f, kind, reads, evidence: evidence.slice(0, 140), subject, contentSubject, guard });
  }
}
if (mode === 'json') { console.log(JSON.stringify(rows, null, 1)); }
else if (mode === 'files') { for (const r of rows) console.log([r.kind, r.file, r.reads, r.evidence, r.subject, r.contentSubject, r.guard, r.dir].join('\t')); }
else if ('FMOC'.includes(mode) && mode.length === 1) { for (const r of rows) if (r.kind === mode) console.log(r.file); }
else {
  console.log('HEAD ' + head(repo));
  console.log(['directory', 'files', 'C_behaviour', 'F_source_text', 'M_mixed', 'O_other'].join('\t'));
  const tot = { n: 0, C: 0, F: 0, M: 0, O: 0 };
  for (const [dir] of DIRS) {
    const rs = rows.filter(r => r.dir === dir);
    const c = k => rs.filter(r => r.kind === k).length;
    console.log([dir, rs.length, c('C'), c('F'), c('M'), c('O')].join('\t'));
    tot.n += rs.length; for (const k of 'CFMO') tot[k] += c(k);
  }
  console.log(['TOTAL', tot.n, tot.C, tot.F, tot.M, tot.O].join('\t'));
}
