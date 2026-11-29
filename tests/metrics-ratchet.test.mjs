import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareBaselines } from '../scripts/metrics/ratchet.mjs';

const originalGuard = 'tests/original.test.mjs';
const nextGuard = 'tests/new-text.test.mjs';
const baseline = { metrics: { P1: 2, S1: 3, CY: 1, CYF: 9, 'F+M': 1 }, sourceTextTests: [originalGuard] };

function runRatchet(t, {
  p1 = 2, cycles = [1, 9], extraRows = [], files = [['F', originalGuard]], allowlist = [], flags = [], baselineExtra = {},
} = {}) {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'metrics-ratchet-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const dir = path.join(repo, 'scripts', 'metrics');
  mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'ratchet.mjs');
  copyFileSync(new URL('../scripts/metrics/ratchet.mjs', import.meta.url), script);
  const write = (name, content) => writeFileSync(path.join(dir, name), content);
  write('ratchet-baseline.json', JSON.stringify({ ...baseline, metrics: { ...baseline.metrics, ...baselineExtra } }));
  write('static-guards.allowlist.txt', allowlist.join('\n'));
  const metrics = [
    'HEAD fixture', 'metric\tvalue\tdetail',
    `P1 Express patches\t${p1}\t`, 'S1 Singletons\t3\t', 'C4 total\t999\t', ...extraRows,
  ].join('\n');
  const f = files.filter(([kind]) => kind === 'F').length;
  const m = files.filter(([kind]) => kind === 'M').length;
  const summary = [
    'HEAD fixture', 'directory\tfiles\tC_behaviour\tF_source_text\tM_mixed\tO_other',
    `TOTAL\t${f + m}\t0\t${f}\t${m}\t0`,
  ].join('\n');
  const fileTsv = files.map(([kind, file, subject, guard]) => [kind, file, '1', '', ...(subject || guard ? [subject || ''] : []), ...(guard ? ['', guard] : [])].join('\t')).join('\n');
  write('metrics.mjs', `console.log(${JSON.stringify(metrics)});\n`);
  write('src-reach.mjs', `console.log(${JSON.stringify(`HEAD fixture
import cycles (SCC size>1) in src runtime graph: ${cycles[0]}  files inside cycles: ${cycles[1]}  largest: 9`)});
`);
  write('classify-tests.mjs', `console.log(process.argv[3] === 'summary'
    ? ${JSON.stringify(summary)} : ${JSON.stringify(fileTsv)});\n`);
  const result = spawnSync(process.execPath, [script, repo, ...flags], { encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

test('acepta métricas iguales e ignora el conteo informativo C4', t => {
  const result = runRatchet(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS trinquete: 7 métricas, 1 pruebas F\/M/);
});

test('bloquea y nombra cada métrica que sube', t => {
  const result = runRatchet(t, { p1: 3, files: [['F', originalGuard], ['M', nextGuard]], allowlist: [nextGuard] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /P1 sube de 2 a 3/);
  assert.match(result.stderr, /F\+M sube de 1 a 2/);
});

test('bloquea un ciclo de importación nuevo (métrica 7)', t => {
  const result = runRatchet(t, { cycles: [2, 11] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CY sube de 1 a 2/);
  assert.match(result.stderr, /CYF sube de 9 a 11/);
});

test('acepta una mejora con aviso', t => {
  const result = runRatchet(t, { p1: 1 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /P1 baja de 2 a 1: actualiza el baseline/);
});

test('una mejora bloquea con --strict-improve', t => {
  const result = runRatchet(t, { p1: 1, flags: ['--strict-improve'] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /P1 baja de 2 a 1: actualiza el baseline/);
});

test('bloquea y nombra una métrica nueva sin umbral', t => {
  const result = runRatchet(t, { extraRows: ['N1 métrica nueva\t99\t'] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Métrica sin baseline: N1 métrica nueva/);
});

for (const kind of ['F', 'M']) {
  test(`bloquea un archivo ${kind} nuevo aunque el conteo literal no suba`, t => {
    const result = runRatchet(t, { files: [[kind, nextGuard]] });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`Prueba de texto nueva (F/M) fuera de la lista: ${nextGuard}`));
  });
}

test('acepta una excepción nominal si F+M queda dentro del umbral', t => {
  const result = runRatchet(t, { files: [['M', nextGuard]], allowlist: [nextGuard] });
  assert.equal(result.status, 0, result.stderr);
});

test('protege umbrales y rutas iniciales del baseline histórico', () => {
  const previous = { metrics: { P1: 2, S1: 3, 'F+M': 1 }, sourceTextTests: new Set(baseline.sourceTextTests) };
  const current = { metrics: { P1: 3, 'F+M': 0 }, sourceTextTests: new Set([nextGuard]) };
  assert.deepEqual(compareBaselines(current, previous), [
    'Baseline: P1 sube de 2 a 3',
    'Baseline: falta el umbral anterior de S1',
    `Baseline: archivo nuevo en el conjunto base de pruebas de texto: ${nextGuard}`,
  ]);
});

test('permite bajar umbrales y retirar rutas del baseline histórico', () => {
  const previous = { ...baseline, sourceTextTests: new Set(baseline.sourceTextTests) };
  const current = { metrics: { ...baseline.metrics, P1: 1, 'F+M': 0 }, sourceTextTests: new Set() };
  assert.deepEqual(compareBaselines(current, previous), []);
});

const raise = { metric: 'X1p', to: 3, reason: 'Nueva fábrica', review: 'Revisión E15' };
for (const [name, entries, inherited, value, allowed] of [
  ['acepta la entrada nueva válida', [raise], [], 3, true],
  ['rechaza la entrada heredada aunque se edite', [raise], [{ ...raise, to: 2 }], 3, false],
  ['rechaza un destino distinto', [{ ...raise, to: 4 }], [], 3, false],
  ['rechaza un aumento de dos', [{ ...raise, to: 4 }], [], 4, false],
  ['rechaza un motivo ausente', [{ ...raise, reason: undefined }], [], 3, false],
  ['rechaza una revisión en blanco', [{ ...raise, review: '  ' }], [], 3, false],
  ['rechaza una métrica sin entrada', [], [], 3, false],
]) {
  test(`aumentos justificados: ${name}`, () => {
    const common = { sourceTextTests: new Set() };
    const previous = { ...common, metrics: { X1p: 2 }, justifiedRaises: inherited };
    const current = { ...common, metrics: { X1p: value }, justifiedRaises: entries };
    const notices = [];
    const errors = compareBaselines(current, previous, { reportRaise: message => notices.push(message) });
    assert.deepEqual(errors, allowed ? [] : [`Baseline: X1p sube de 2 a ${value}`]);
    assert.deepEqual(notices, allowed ? ['AUMENTO JUSTIFICADO: X1p 2→3 — Nueva fábrica'] : []);
  });
}

test('F+M:v1 y F+M:desktop se miden aparte; sin 5.ª columna cuenta como v1', t => {
  const withKeys = { files: [['F', originalGuard, 'desktop']], baselineExtra: { 'F+M:v1': 0, 'F+M:desktop': 1 } };
  const ok = runRatchet(t, withKeys);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /v1 0, desktop 1/);
  const fail = runRatchet(t, { files: [['F', originalGuard]], baselineExtra: { 'F+M:v1': 0, 'F+M:desktop': 1 } });
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /F\+M:v1 sube de 0 a 1/);
});

test('un baseline anterior sin las claves por sujeto permite la primera instalación', () => {
  const previous = { ...baseline, sourceTextTests: new Set(baseline.sourceTextTests) };
  const current = { metrics: { ...baseline.metrics, 'F+M:v1': 1, 'F+M:desktop': 0 }, sourceTextTests: new Set(baseline.sourceTextTests) };
  assert.deepEqual(compareBaselines(current, previous), []);
});

test('etiqueta por sujeto: solo-Desktop => desktop; módulo V1 o indeterminado => v1', t => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'metrics-subject-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  put('src/main.tsx', "import './app/WebExperience';\nimport './app/DesktopExperience';\n");
  put('src/app/WebExperience.tsx', "import '../web';\n");
  put('src/app/DesktopExperience.tsx', "import '../desk';\n");
  put('src/web.ts', 'export const a = 1;\n');
  put('src/desk.ts', 'export const b = 1;\n');
  const fn = ['read', 'FileSync'].join(''); // evita que esta prueba se clasifique como lectura de texto
  const reader = lit => `import { ${fn} } from 'node:fs';\nconst s = ${fn}(${lit}, 'utf8');\n`;
  put('tests/integration/onlyDesktop.test.ts', reader('"src/desk.ts"'));
  put('tests/integration/readsV1.test.ts', reader('"src/web.ts"'));
  put('tests/integration/mixed.test.ts', reader('"src/desk.ts"') + reader('"src/web.ts"'));
  put('tests/integration/unknown.test.ts', reader('"src/desk.ts"') + reader('join(here, "mystery.ts")'));
  const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  const run = spawnSync(process.execPath, [
    fileURLToPath(new URL('../scripts/metrics/classify-tests.mjs', import.meta.url)), repo, 'files',
  ], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const subject = Object.fromEntries(run.stdout.trim().split(/\r?\n/).map(l => l.split('\t'))
    .map(c => [path.basename(c[1]), c[4]]));
  assert.deepEqual(subject, {
    'onlyDesktop.test.ts': 'desktop',
    'readsV1.test.ts': 'v1',
    'mixed.test.ts': 'v1',
    'unknown.test.ts': 'v1',
  });
});

test('una ruta de código usada solo para lanzar un proceso o pasada como dato no es lectura de texto', t => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'metrics-notread-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  const fn = ['read', 'FileSync'].join('');
  // toda fixture lee un archivo temporal (no código) para que la ruta de código sea lo único que decide la clase
  const head = "const path = require('node:path');\nconst { spawnSync } = require('node:child_process');\n"
    + `require('node:fs').${fn}(path.join(process.cwd(), 'out.txt'), 'utf8');\n`;
  const bin = "const bin = path.join(__dirname, '..', '..', 'scripts', 'tool.cjs');\n";
  put('scripts/tool.cjs', 'console.log(1);\n');
  put('cloud-server/tests/spawnOnly.test.cjs', `${head}${bin}spawnSync(process.execPath, [bin, '--help']);\n`);
  put('cloud-server/tests/multiLine.test.cjs', `${head}${bin}// usa bin
const r = spawnSync('bash', ['-c', 'x',
  bin, 'y'], {
  cwd: '.' });
`);
  put('cloud-server/tests/spawnAndRead.test.cjs', `${head}const fs = require('node:fs');\n${bin}spawnSync(process.execPath, [bin]);\nconst s = fs.${fn}(bin, 'utf8');\n`);
  put('cloud-server/tests/readsProd.test.cjs', `${head}const fs = require('node:fs');\nspawnSync(process.execPath, ['x']);\nconst s = fs.${fn}(path.join(__dirname, '..', 'server.js'), 'utf8');\n`);
  put('cloud-server/tests/dataToImported.test.cjs', `${head}const { assertDiff } = require('../scripts/tool.cjs');\nassertDiff(['cloud-server/billing.js']);\n`);
  put('cloud-server/tests/dataToLocalReader.test.cjs', `${head}const fs = require('node:fs');\nconst rd = f => fs.${fn}(f, 'utf8');\nrd('cloud-server/billing.js');\nspawnSync(process.execPath, ['x']);\n`);
  // casos negativos de la revisión L2: deben seguir siendo M
  put('cloud-server/scripts/loader.cjs', `module.exports = { loadText: p => require('node:fs').${fn}(p, 'utf8') };\n`);
  put('cloud-server/scripts/tool.cjs', 'module.exports = { assertDiff: () => {} };\n');
  put('cloud-server/tests/nodePathMultiline.test.cjs', `${head}const { join } = require('node:path');\nconst fs = require('node:fs');\nspawnSync(process.execPath, ['x']);\nconst s = fs.${fn}(\n  join('cloud-server', 'server.js'), 'utf8');\n`);
  put('tests/integration/esmResolveMultiline.test.ts', `import { resolve } from 'node:path';\nimport fs from 'node:fs';\nimport { spawnSync } from 'node:child_process';\nspawnSync('x');\nconst s = fs.${fn}(\n  resolve('src/app.ts'), 'utf8');\n`);
  put('cloud-server/tests/localReaderAfterSpawn.test.cjs', `${head}const fs = require('node:fs');\n${bin}const rd = p => fs.${fn}(p, 'utf8');\nspawnSync(process.execPath, [bin]);\nrd(bin);\n`);
  put('cloud-server/tests/importedReader.test.cjs', `${head}const { loadText } = require('../scripts/loader.cjs');\nspawnSync(process.execPath, ['x']);\nloadText('cloud-server/billing.js');\n`);
  const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  const run = spawnSync(process.execPath, [
    fileURLToPath(new URL('../scripts/metrics/classify-tests.mjs', import.meta.url)), repo, 'files',
  ], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const kind = Object.fromEntries(run.stdout.trim().split(/\r?\n/).map(l => l.split('\t')).map(c => [path.basename(c[1]), c[0]]));
  assert.deepEqual(kind, {
    'spawnOnly.test.cjs': 'C',
    'multiLine.test.cjs': 'C',
    'dataToImported.test.cjs': 'C',
    'spawnAndRead.test.cjs': 'M',
    'readsProd.test.cjs': 'M',
    'dataToLocalReader.test.cjs': 'M',
    'nodePathMultiline.test.cjs': 'M',
    'esmResolveMultiline.test.ts': 'M',
    'localReaderAfterSpawn.test.cjs': 'M',
    'importedReader.test.cjs': 'M',
    'nodePathMultiline.test.cjs': 'M',
    'esmResolveMultiline.test.ts': 'M',
    'localReaderAfterSpawn.test.cjs': 'M',
    'importedReader.test.cjs': 'M',
  });
});

test('copiar un script a una raíz temporal para ejecutarlo no es leer texto; copiarlo y asertar su texto sí', t => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'metrics-copy-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  const fn = ['read', 'FileSync'].join('');
  const head = "const path = require('node:path');\nconst fs = require('node:fs');\nconst { spawnSync } = require('node:child_process');\n"
    + `fs.${fn}(path.join(process.cwd(), 'out.txt'), 'utf8');\n`;
  const copy = "fs.cpSync(path.join(repoRoot, 'scripts', 'tool.cjs'), path.join(root, 'scripts', 'tool.cjs'));\n";
  put('scripts/tool.cjs', 'console.log(1);\n');
  put('cloud-server/tests/copyRun.test.cjs', `${head}${copy}spawnSync(process.execPath, [path.join(root, 'scripts', 'tool.cjs')]);\n`);
  put('cloud-server/tests/copyBoundRun.test.cjs', `${head}const dst = path.join(root, 'tool.cjs');\nfs.copyFileSync(path.join(repoRoot, 'scripts', 'tool.cjs'), dst);\nspawnSync(process.execPath, [dst]);\n`);
  put('cloud-server/tests/copyOnly.test.cjs', `${head}${copy}spawnSync('echo', ['x']);\n`);
  put('cloud-server/tests/copyAssert.test.cjs', `${head}${copy}const txt = fs.${fn}(path.join(root, 'scripts', 'tool.cjs'), 'utf8');\nspawnSync(process.execPath, [path.join(root, 'scripts', 'tool.cjs')]);\nassert.match(txt, /console/);\n`);
  put('cloud-server/tests/copyBoundAssert.test.cjs', `${head}const dst = path.join(root, 'tool.cjs');\nfs.copyFileSync(path.join(repoRoot, 'scripts', 'tool.cjs'), dst);\nconst txt = fs.${fn}(dst, 'utf8');\nspawnSync(process.execPath, [dst]);\n`);
  const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  const run = spawnSync(process.execPath, [
    fileURLToPath(new URL('../scripts/metrics/classify-tests.mjs', import.meta.url)), repo, 'files',
  ], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const kind = Object.fromEntries(run.stdout.trim().split(/\r?\n/).map(l => l.split('\t')).map(c => [path.basename(c[1]), c[0]]));
  assert.deepEqual(kind, {
    'copyRun.test.cjs': 'C',
    'copyBoundRun.test.cjs': 'C',
    'copyOnly.test.cjs': 'M',
    'copyAssert.test.cjs': 'M',
    'copyBoundAssert.test.cjs': 'M',
  });
});

// D22-c: traslados Desktop (mutación M1 del revisor: archivo F/M nuevo declarado como traslado).
const origin = 'tests/integration/appX.test.ts';
const moved = 'tests/desktop/appX.test.ts';
const originBody = 'import { it } from "vitest";\nit("a", () => {\n  expect(app).toContain("x");\n});\nit("b", () => {\n  expect(app).toContain("y");\n});\n';
function relocationState(destinationBody, { frozenPairs = {}, pair = { [moved]: origin } } = {}) {
  const previous = {
    metrics: { 'F+M': 1, 'F+M:v1': 1, 'F+M:desktop': 0 },
    sourceTextTests: new Set([origin]),
    desktopRelocations: frozenPairs,
  };
  const current = {
    metrics: { 'F+M': 2, 'F+M:v1': 1, 'F+M:desktop': 1 },
    sourceTextTests: new Set([origin, moved]),
    desktopRelocations: pair,
  };
  const content = {
    readOrigin: file => (file === origin ? originBody : undefined),
    readDestination: file => (file === moved ? destinationBody : undefined),
  };
  return { previous, current, content };
}

test('M1: un traslado Desktop con contenido ajeno al origen se rechaza', () => {
  const { previous, current, content } = relocationState('import fs from "node:fs";\nit("nuevo", () => {\n  expect(1).toBe(1);\n});\n');
  const errors = compareBaselines(current, previous, content);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /contenido que no existía/);
});

test('un traslado Desktop cuyas líneas existían en el origen (salvo imports) se acepta', () => {
  const { previous, current, content } = relocationState('import fs from "node:fs";\nit("b", () => {\n  expect(app).toContain("y");\n});\n');
  assert.deepEqual(compareBaselines(current, previous, content), []);
});

test('un traslado sin contenido legible del origen no se acepta', () => {
  const { previous, current } = relocationState('it("b", () => {});\n');
  const errors = compareBaselines(current, previous, { readOrigin: () => undefined, readDestination: () => 'x' });
  assert.match(errors[0], /sin contenido verificable/);
});

test('el mapa de traslados queda congelado: un par nuevo se rechaza', () => {
  const frozenPairs = { 'tests/desktop/other.test.ts': 'tests/integration/other.test.ts' };
  const { previous, current } = relocationState('it("b", () => {});\n', { frozenPairs });
  previous.sourceTextTests.add('tests/integration/other.test.ts');
  const errors = compareBaselines(current, previous);
  assert.ok(errors.some(error => error.includes(`par de traslado Desktop nuevo tras D22: ${moved} <- ${origin}`)), errors.join('\n'));
});

// ---- E1: métricas honestas ----
const metricsDir = fileURLToPath(new URL('../scripts/metrics/', import.meta.url));

function makeRepo(t, files) {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'metrics-e1-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  }
  const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.email=t@example.test', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  return repo;
}

function runScript(repo, script, ...args) {
  const run = spawnSync(process.execPath, [path.join(metricsDir, script), repo, ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

const metricRows = out => Object.fromEntries(out.trim().split(/\r?\n/).slice(2).map(l => l.split('\t'))
  .map(([label, value, detail]) => [label.split(' ', 1)[0], { value, detail, label }]));

test('E1/O1: `vitest run <dir>` en un script de package.json selecciona las pruebas de ese directorio', t => {
  const repo = makeRepo(t, {
    'package.json': JSON.stringify({ scripts: { 'test:desktop': 'vitest run tests/desktop --environment jsdom && node x.mjs' } }),
    'tests/desktop/inside.test.ts': 'export {};\n',
    'tests/elsewhere/outside.test.ts': 'export {};\n',
  });
  const row = metricRows(runScript(repo, 'metrics.mjs', 'orphans')).O1;
  assert.equal(row.value, '1');
  assert.match(row.detail, /tests\/elsewhere\/outside\.test\.ts/);
  assert.doesNotMatch(row.detail, /inside\.test\.ts/);
});

test('E1/src-reach: sigue el alias de Vite (index.ts -> index.web.ts) solo en el grafo Web', t => {
  const files = {
    'src/main.tsx': "import './app/WebExperience';\nimport './app/DesktopExperience';\n",
    'src/app/WebExperience.tsx': "import '../platform';\n",
    'src/app/DesktopExperience.tsx': "import '../desk';\n",
    'src/desk.ts': 'export const d = 1;\n',
    'src/platform/index.ts': "import './desktopAdapter';\nimport './webAdapter';\n",
    'src/platform/index.web.ts': "import './webAdapter';\n",
    'src/platform/desktopAdapter.ts': 'export const a = 1;\n',
    'src/platform/webAdapter.ts': 'export const w = 1;\n',
  };
  const withAlias = makeRepo(t, { ...files, 'vite.config.ts': 'const x = { to: path.join(platformDir, "index.web.ts"), dir: "platform" };\n' });
  assert.equal(runScript(withAlias, 'src-reach.mjs', 'unreachable').trim(), '');
  const desktopOnly = runScript(withAlias, 'src-reach.mjs', 'desktop-only');
  assert.match(desktopOnly, /src\/platform\/desktopAdapter\.ts/);
  assert.match(desktopOnly, /src\/platform\/index\.ts/);
  assert.doesNotMatch(desktopOnly, /index\.web\.ts|webAdapter/);
  const without = makeRepo(t, files);
  assert.match(runScript(without, 'src-reach.mjs', 'unreachable'), /src\/platform\/index\.web\.ts/);
});

test('E1/cloud-reach: las herramientas citadas en docs operativos son declaradas, no código muerto', t => {
  const repo = makeRepo(t, {
    'cloud-server/server.js': "require('./live');\n",
    'cloud-server/live.js': 'module.exports = {};\n',
    'cloud-server/ops-tool.js': "require('./ops-helper');\n",
    'cloud-server/ops-helper.js': 'module.exports = {};\n',
    'cloud-server/scripts/uncited.cjs': "require('../uncited-helper');\n",
    'cloud-server/uncited-helper.js': 'module.exports = {};\n',
    'cloud-server/test-only.js': 'module.exports = {};\n',
    'cloud-server/tests/a.test.cjs': "require('../test-only');\n",
    'cloud-server/nothing.js': 'module.exports = {};\n',
    'docs/operations/RUNBOOK.md': 'Run `node cloud-server/ops-tool.js` once.\n',
    'docs/plans/OLD.md': 'Historic: cloud-server/nothing.js\n',
  });
  const names = mode => runScript(repo, 'cloud-reach.mjs', mode).trim().split(/\r?\n/).map(l => l.split('\t')[0]).sort();
  assert.deepEqual(names('declared-tools'), ['cloud-server/ops-helper.js', 'cloud-server/ops-tool.js']);
  assert.deepEqual(names('undeclared-tools'), ['cloud-server/uncited-helper.js']);
  assert.deepEqual(names('tests-only'), ['cloud-server/test-only.js']);
  const summary = runScript(repo, 'cloud-reach.mjs');
  assert.match(summary, /declared tools[^\n]*\t2\t/);
  assert.match(summary, /NOT a declared tool[^\n]*\t3\t/);
});

test('E1/X1: exports públicos de direct-transport-control separados de los miembros de __testing', t => {
  const repo = makeRepo(t, {
    'cloud-server/direct-transport-control.js': [
      'module.exports = {', '  enabled,', '  poolStatus,', '  __testing: {', '    seamA,', '    setFetch(fn) {', '      impl = fn;', '    },', '    seamC,', '  },', '};', '',
    ].join('\n'),
  });
  const rows = metricRows(runScript(repo, 'metrics.mjs', 'exports'));
  assert.equal(rows.X1p.value, '2');
  assert.equal(rows.X1t.value, '3');
});

test('E1/G1w: WeakSet/Set/Map vacíos de módulo cuentan como estado de proceso; constantes y let ya medidos en S3 no', t => {
  const repo = makeRepo(t, {
    'cloud-server/state.js': [
      'const marks = new WeakSet();', 'const registry = new Map();', 'var seen = new Set();', 'let weakLet = new WeakMap();',
      "const KINDS = new Set(['a', 'b']);", 'let mapLet = new Map();', '  const nested = new Set();',
      'module.exports = {};', '',
    ].join('\n'),
  });
  assert.equal(metricRows(runScript(repo, 'metrics.mjs', 'patches')).G1w.value, '4');
  assert.equal(metricRows(runScript(repo, 'metrics.mjs', 'singletons')).S3.value, '1');
});

test('E1/T12g: un módulo que solo reexporta o delega es pasarela; uno con lógica no', async () => {
  const { isGatewayModule } = await import('../scripts/metrics/trace-files.mjs');
  assert.equal(isGatewayModule("'use strict';\nmodule.exports = require('./real');\n"), true);
  assert.equal(isGatewayModule("export * from './real';\nexport type { T } from './types';\n"), true);
  assert.equal(isGatewayModule("const a = require('./a');\nconst { b } = require('./b');\nmodule.exports = {\n  a,\n  b,\n  c: require('./c').c,\n};\n"), true);
  assert.equal(isGatewayModule("const a = require('./a');\nmodule.exports = { run: () => a.run() };\n"), false);
  assert.equal(isGatewayModule("const a = require('./a');\nfunction go() { return a.go(); }\nmodule.exports = { go };\n"), false);
  assert.equal(isGatewayModule('// comentario\n'), false);
});

test('E1/F+M: la categoría sale del contenido y de la lista permitida, no de la ruta tests/desktop', t => {
  const fn = ['read', 'FileSync'].join('');
  const reader = lit => `import { ${fn} } from 'node:fs';\nconst s = ${fn}(${lit}, 'utf8');\n`;
  const repo = makeRepo(t, {
    'src/main.tsx': "import './app/WebExperience';\nimport './app/DesktopExperience';\n",
    'src/app/WebExperience.tsx': "import '../web';\n",
    'src/app/DesktopExperience.tsx': "import '../desk';\n",
    'src/web.ts': 'export const a = 1;\n',
    'src/desk.ts': 'export const b = 1;\n',
    'tests/desktop/readsV1.test.ts': reader('"src/web.ts"'),
    'tests/desktop/readsDesktop.test.ts': reader('"src/desk.ts"'),
    'tests/integration/desktopByContent.test.ts': reader('"src/desk.ts"'),
    'tests/integration/intentional.test.ts': reader('"src/web.ts"'),
    'tests/integration/plainV1.test.ts': reader('"src/web.ts"'),
    'scripts/metrics/static-guards.allowlist.txt': '# guardas\ntests/integration/intentional.test.ts\n',
  });
  const cols = Object.fromEntries(runScript(repo, 'classify-tests.mjs', 'files').trim().split(/\r?\n/).map(l => l.split('\t'))
    .map(c => [path.basename(c[1]), { subject: c[4], content: c[5], guard: c[6], dir: c[7] }]));
  assert.deepEqual(cols['readsV1.test.ts'], { subject: 'desktop', content: 'v1', guard: 'a', dir: 'tests/desktop' });
  assert.deepEqual(cols['readsDesktop.test.ts'], { subject: 'desktop', content: 'desktop', guard: 'b', dir: 'tests/desktop' });
  assert.equal(cols['desktopByContent.test.ts'].guard, 'b');
  assert.equal(cols['intentional.test.ts'].guard, 'c');
  assert.equal(cols['plainV1.test.ts'].guard, 'a');
});

test('E1/F+M: el trinquete mide F+M:a/b/c aparte; sin la 7.ª columna todo cuenta como (a)', t => {
  const withGuards = { baselineExtra: { 'F+M:a': 0, 'F+M:c': 1 } };
  const ok = runRatchet(t, { ...withGuards, files: [['F', originalGuard, undefined, 'c']] });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /por contenido a 0, b 0, c 1/);
  const fail = runRatchet(t, { ...withGuards, files: [['F', originalGuard]] });
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /F\+M:a sube de 0 a 1/);
});

// X114: restitución de casos V1 devueltos desde tests/desktop.
function restitutionState(restoredBody, { retirePair = true, newOrigin = origin } = {}) {
  const previous = {
    metrics: { 'F+M': 1, 'F+M:v1': 0, 'F+M:desktop': 1, 'F+M:a': 0, 'F+M:b': 1 },
    sourceTextTests: new Set([moved]),
    desktopRelocations: { [moved]: origin },
  };
  const current = {
    metrics: { 'F+M': 2, 'F+M:v1': 1, 'F+M:desktop': 1, 'F+M:a': 1, 'F+M:b': 1 },
    sourceTextTests: new Set([moved, newOrigin]),
    desktopRelocations: retirePair ? {} : { [moved]: origin },
  };
  const content = {
    readOrigin: file => (file === moved ? originBody : undefined),
    readDestination: file => (file === newOrigin ? restoredBody : undefined),
  };
  return { previous, current, content };
}

test('X114 (1): una restitución válida (líneas ya presentes en el destino anterior) pasa', () => {
  const { previous, current, content } = restitutionState('import fs from "node:fs";\nit("b", () => {\n  expect(app).toContain("y");\n});\n');
  assert.deepEqual(compareBaselines(current, previous, content), []);
});

test('X114 (2): un archivo V1 con nombre de origen pero contenido distinto se rechaza', () => {
  const { previous, current, content } = restitutionState('it("nuevo", () => {\n  expect(1).toBe(1);\n});\n');
  const errors = compareBaselines(current, previous, content);
  assert.ok(errors.some(error => /Restitución con contenido que no existía/.test(error)), errors.join('\n'));
  assert.ok(errors.some(error => error.includes('F+M:v1 sube')), errors.join('\n'));
});

test('X114 (3): subir v1 sin restitución (archivo V1 nuevo, sin par previo) se rechaza', () => {
  const { previous, current, content } = restitutionState('it("b", () => {});\n', { newOrigin: 'tests/integration/otro.test.ts' });
  const errors = compareBaselines(current, previous, content);
  assert.ok(errors.some(error => error.includes('F+M:v1 sube de 0 a 1')), errors.join('\n'));
  assert.ok(errors.some(error => error.includes('archivo nuevo en el conjunto base')), errors.join('\n'));
});
