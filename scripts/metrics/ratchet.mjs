import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const baselinePath = 'scripts/metrics/ratchet-baseline.json';
const allowlistPath = 'scripts/metrics/static-guards.allowlist.txt';
const textMetric = 'F+M';
const subjectMetrics = { v1: 'F+M:v1', desktop: 'F+M:desktop' };
// E1: la misma población F/M por CONTENIDO (no por ruta): a = guarda de texto con sujeto V1, b = Desktop, c = guarda estática intencional.
const guardMetrics = { a: 'F+M:a', b: 'F+M:b', c: 'F+M:c' };
const metricHeader = 'metric\tvalue\tdetail';
const summaryHeader = 'directory\tfiles\tC_behaviour\tF_source_text\tM_mixed\tO_other';
const informationalIds = new Set([
  'P1b', 'P1c', 'H5', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'R1', 'O1', 'O2',
]);
const informationalRows = new Set([
  'T  local definitions of sqlError in cloud-server/catalog',
  'T  local definitions of mutationTx in cloud-server/catalog',
  'T  local definitions of readTx in cloud-server/catalog',
  'Z  src: files / lines',
  'Z  src: top 15',
  'Z  cloud prod JS: files / lines',
  'Z  cloud prod JS: top 15',
  'T12 A  POST /auth/login (Web form -> session)',
  "T12 B  Edit a beat's metadata (Drawer Save -> SQL UPDATE)",
  'T12 C  Upload a beat (Add beat -> Direct B -> worker commit)',
]);
const transactionTokens = 'T  literal BEGIN/COMMIT/ROLLBACK tokens in cloud-server/catalog';

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function parseCount(raw, label) {
  if (/^\d+$/.test(raw) && isCount(Number(raw))) return Number(raw);
  throw new Error(`Valor de métrica inválido para ${label}: ${raw}`);
}

function tsvRows(tsv, header) {
  const lines = tsv.trimEnd().split(/\r?\n/);
  if (lines.shift()?.startsWith('HEAD ') && lines.shift() === header) return lines;
  throw new Error(`Cabecera TSV inválida. Se esperaba ${header}`);
}

function textTestPaths(paths, label) {
  if (!Array.isArray(paths) || paths.some(file => typeof file !== 'string'
    || !/^(?:tests|cloud-server\/tests|scripts)\/[^\\\t\r\n]+$/.test(file)
    || file.split('/').some(segment => segment === '.' || segment === '..' || segment === 'helpers' || !segment))) {
    throw new Error(`${label}: se esperan rutas nominales de archivos de prueba`);
  }
  const unique = new Set(paths);
  if (unique.size !== paths.length) throw new Error(`${label}: rutas duplicadas`);
  return unique;
}

function parseBaseline(json) {
  const { metrics, sourceTextTests, desktopRelocations = {}, justifiedRaises = [] } = JSON.parse(json);
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)
    || !Object.hasOwn(metrics, textMetric) || Object.values(metrics).some(value => !isCount(value))) {
    throw new Error(`${baselinePath}: se esperan umbrales enteros, incluido ${textMetric}`);
  }
  const files = textTestPaths(sourceTextTests, baselinePath);
  for (const [destination, origin] of Object.entries(desktopRelocations)) {
    const regressionSplit = destination === 'scripts/run-regressions-desktop.mjs'
      && origin === 'scripts/run-regressions.mjs';
    const vitestMove = typeof origin === 'string'
      && /^tests\/(component-dom|integration)\/[^/]+\.test\.tsx?$/.test(origin)
      && destination === `tests/desktop/${path.posix.basename(origin)}`;
    if (!regressionSplit && !vitestMove) throw new Error(`Traslado Desktop inválido: ${destination}`);
  }
  if (!Array.isArray(justifiedRaises)) throw new Error(`${baselinePath}: justifiedRaises debe ser un arreglo`);
  return { metrics, sourceTextTests: files, desktopRelocations, justifiedRaises };
}

const importLine = /^import\s/;
const normalizedLines = text => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

// D22-c: un traslado Vitest solo es válido si cada línea del destino (salvo imports) ya existía en el origen del ref.
function relocationContentErrors(destination, origin, content) {
  if (destination === 'scripts/run-regressions-desktop.mjs') return [];
  const originText = content.readOrigin(origin);
  const destinationText = content.readDestination(destination);
  if (originText === undefined || destinationText === undefined) {
    return [`Traslado Desktop sin contenido verificable: ${destination}`];
  }
  const known = new Set(normalizedLines(originText));
  const foreign = normalizedLines(destinationText).filter(line => !importLine.test(line) && !known.has(line));
  return foreign.length
    ? [`Traslado Desktop con contenido que no existía en ${origin}: ${destination} (${foreign.length} línea(s), p. ej. ${foreign[0]})`]
    : [];
}

export function compareBaselines(current, previous, content) {
  const errors = [];
  // D22-c: el mapa de traslados queda congelado: si el baseline anterior ya lo declara, no admite pares nuevos.
  const frozen = Object.keys(previous.desktopRelocations ?? {});
  if (frozen.length) {
    for (const [destination, origin] of Object.entries(current.desktopRelocations ?? {})) {
      if (previous.desktopRelocations[destination] !== origin) {
        errors.push(`Baseline: par de traslado Desktop nuevo tras D22: ${destination} <- ${origin}`);
      }
    }
  }
  // D22: only named paths already present in the historical baseline can migrate.
  const relocations = new Map(Object.entries(current.desktopRelocations ?? {})
    .filter(([destination, origin]) => current.sourceTextTests.has(destination)
      && !previous.sourceTextTests.has(destination) && previous.sourceTextTests.has(origin)));
  if (content) {
    for (const [destination, origin] of relocations) errors.push(...relocationContentErrors(destination, origin, content));
  }
  // X114: RESTITUCIÓN. Un origen V1 de un par del baseline anterior que vuelve a existir (no estaba en el conjunto anterior)
  // admite subir F+M, v1 (y a/b) en 1 si cada línea no-import del origen actual ya estaba en su destino Desktop del ref anterior.
  const restituted = new Set();
  const previousPairs = previous.desktopRelocations ?? {};
  for (const [destination, origin] of Object.entries(previousPairs)) {
    if (!current.sourceTextTests.has(origin) || previous.sourceTextTests.has(origin)) continue;
    if (!content) continue;
    const previousDestination = content.readOrigin(destination);
    const restoredText = content.readDestination(origin);
    if (previousDestination === undefined || restoredText === undefined) {
      errors.push(`Restitución sin contenido verificable: ${origin}`);
      continue;
    }
    const known = new Set(normalizedLines(previousDestination));
    const foreign = normalizedLines(restoredText).filter(line => !importLine.test(line) && !known.has(line));
    if (foreign.length) errors.push(`Restitución con contenido que no existía en ${destination}: ${origin} (${foreign.length} línea(s), p. ej. ${foreign[0]})`);
    else restituted.add(origin);
  }
  const splits = [...relocations.values()].filter(origin => current.sourceTextTests.has(origin)).length;
  const v1Decrease = Math.max(0, (previous.metrics[subjectMetrics.v1] ?? 0) - (current.metrics[subjectMetrics.v1] ?? 0));
  const inheritedRaises = new Set((previous.justifiedRaises ?? []).map(entry => entry?.metric));
  for (const [metric, limit] of Object.entries(previous.metrics)) {
    const restitution = [textMetric, subjectMetrics.v1, guardMetrics.a, guardMetrics.b].includes(metric) ? restituted.size : 0;
    const extra = metric === textMetric ? splits + restitution
      : metric === subjectMetrics.desktop ? Math.min(relocations.size, splits + v1Decrease) : restitution;
    if (!Object.hasOwn(current.metrics, metric)) {
      errors.push(`Baseline: falta el umbral anterior de ${metric}`);
    } else if (current.metrics[metric] > limit + extra) {
      const value = current.metrics[metric];
      const justification = (current.justifiedRaises ?? []).find(entry => entry?.metric === metric
        && entry.to === value
        && typeof entry.reason === 'string' && entry.reason.trim()
        && typeof entry.review === 'string' && entry.review.trim());
      if (justification && !inheritedRaises.has(metric) && value - limit <= 1) {
        const reason = justification.reason.trim().replace(/\s+/g, ' ');
        content?.reportRaise?.(`AUMENTO JUSTIFICADO: ${metric} ${limit}→${value} — ${reason}`);
      } else {
        errors.push(`Baseline: ${metric} sube de ${limit + extra} a ${value}`);
      }
    }
  }
  for (const file of current.sourceTextTests) {
    if (!previous.sourceTextTests.has(file) && !relocations.has(file) && !restituted.has(file)) {
      errors.push(`Baseline: archivo nuevo en el conjunto base de pruebas de texto: ${file}`);
    }
  }
  return errors;
}

function readPreviousBaseline(repo, ref) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  const commit = git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim();
  if (!git('ls-tree', commit, '--', baselinePath).trim()) {
    if (git('ls-tree', commit, '--', 'scripts/metrics/ratchet.mjs').trim()) {
      throw new Error(`Falta el baseline en ${ref}, que ya contiene el trinquete`);
    }
    console.log(`Baseline inicial: ${ref} es anterior al trinquete`);
    return;
  }
  return parseBaseline(git('show', `${commit}:${baselinePath}`));
}

function readMetrics(tsv, limits, errors) {
  const measured = new Map();
  for (const row of tsvRows(tsv, metricHeader)) {
    const [label, value] = row.split('\t');
    const id = label.split(' ', 1)[0];
    if (informationalIds.has(id) || informationalRows.has(label)) continue;
    const key = label === transactionTokens ? 'T' : id === 'T' ? label : id;
    if (key === textMetric || !Object.hasOwn(limits, key)) {
      errors.push(`Métrica sin baseline: ${label}`);
    } else if (measured.has(key)) {
      errors.push(`Métrica duplicada: ${label}`);
    } else {
      measured.set(key, parseCount(value, label));
    }
  }
  return measured;
}

function readTextTests(summary, files) {
  const [total, , , rawF, rawM] = tsvRows(summary, summaryHeader).at(-1).split('\t');
  if (total !== 'TOTAL') throw new Error('Falta la fila TOTAL del clasificador de pruebas');
  const counts = { F: parseCount(rawF, 'F'), M: parseCount(rawM, 'M') };
  const rows = files.trimEnd().split(/\r?\n/).map(line => line.split('\t'));
  const observed = {
    F: rows.filter(([kind]) => kind === 'F').map(([, file]) => file),
    M: rows.filter(([kind]) => kind === 'M').map(([, file]) => file),
  };
  if (observed.F.length !== counts.F || observed.M.length !== counts.M) {
    throw new Error('El resumen F/M y el listado del clasificador difieren');
  }
  // 5.ª columna = sujeto derivado por el clasificador; ausente o desconocido => v1 (fail-closed)
  const desktop = rows.filter(([kind, , , , subject]) => (kind === 'F' || kind === 'M') && subject === 'desktop').length;
  // 7.ª columna = categoría (a|b|c) derivada por el clasificador; ausente o desconocida => a (fail-closed)
  const byGuard = { a: 0, b: 0, c: 0 };
  for (const [kind, , , , , , guard] of rows) if (kind === 'F' || kind === 'M') byGuard[guard === 'b' || guard === 'c' ? guard : 'a']++;
  return {
    count: counts.F + counts.M,
    bySubject: { desktop, v1: counts.F + counts.M - desktop },
    byGuard,
    files: textTestPaths([...observed.F, ...observed.M], 'Clasificador F/M'),
  };
}

function main() {
  const { values, positionals } = parseArgs({
    options: { against: { type: 'string' }, 'strict-improve': { type: 'boolean' } },
    allowPositionals: true,
  });
  if (positionals.length !== 1) {
    throw new Error('Uso: node scripts/metrics/ratchet.mjs <repo> [--against <ref>] [--strict-improve]');
  }
  const repo = path.resolve(positionals[0]);
  const read = file => readFileSync(path.join(repo, file), 'utf8');
  const run = (file, ...args) => execFileSync(process.execPath, [
    fileURLToPath(new URL(file, import.meta.url)), repo, ...args,
  ], { encoding: 'utf8' });
  const baseline = parseBaseline(read(baselinePath));
  const allowlist = textTestPaths(read(allowlistPath).split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !line.startsWith('#')), allowlistPath);
  const errors = [];
  if (values.against !== undefined) {
    const previous = readPreviousBaseline(repo, values.against);
    if (previous) {
      const commit = execFileSync('git', ['-C', repo, 'rev-parse', '--verify', '--end-of-options', `${values.against}^{commit}`], { encoding: 'utf8' }).trim();
      const readOrigin = origin => {
        try {
          return execFileSync('git', ['-C', repo, 'show', `${commit}:${origin}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
        } catch { return undefined; }
      };
      const readDestination = destination => {
        try { return read(destination); } catch { return undefined; }
      };
      errors.push(...compareBaselines(baseline, previous, { readOrigin, readDestination, reportRaise: console.log }));
    }
  }
  const measured = readMetrics(run('metrics.mjs'), baseline.metrics, errors);
  // Métrica 7: ciclos de importación del grafo de ejecución de src (src-reach cycles): nº de ciclos y archivos dentro de ciclos.
  const cyc = /cycles \(SCC size>1\) in src runtime graph: (\d+)\s+files inside cycles: (\d+)/.exec(run('src-reach.mjs', 'cycles'));
  if (cyc) { measured.set('CY', Number(cyc[1])); measured.set('CYF', Number(cyc[2])); }
  else errors.push('No se pudo leer la métrica 7 (ciclos) de src-reach.mjs cycles');
  const textTests = readTextTests(run('classify-tests.mjs', 'summary'), run('classify-tests.mjs', 'files'));
  measured.set(textMetric, textTests.count);
  measured.set(subjectMetrics.v1, textTests.bySubject.v1);
  measured.set(subjectMetrics.desktop, textTests.bySubject.desktop);
  // Un baseline anterior sin estas claves sigue siendo válido: solo se miden si el baseline las declara.
  for (const [guard, metric] of Object.entries(guardMetrics)) {
    if (Object.hasOwn(baseline.metrics, metric)) measured.set(metric, textTests.byGuard[guard]);
  }
  for (const file of textTests.files) {
    if (!baseline.sourceTextTests.has(file) && !allowlist.has(file)) {
      errors.push(`Prueba de texto nueva (F/M) fuera de la lista: ${file}`);
    }
  }

  for (const [metric, limit] of Object.entries(baseline.metrics)) {
    const value = measured.get(metric);
    if (value === undefined) {
      errors.push(`Métrica del baseline ausente en la medición: ${metric}`);
    } else if (value > limit) {
      errors.push(`${metric} sube de ${limit} a ${value}`);
    } else if (value < limit) {
      const message = `${metric} baja de ${limit} a ${value}: actualiza el baseline`;
      if (values['strict-improve']) errors.push(message);
      else console.warn(message);
    }
  }
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    console.log(`PASS trinquete: ${measured.size} métricas, ${textTests.count} pruebas F/M (v1 ${textTests.bySubject.v1}, desktop ${textTests.bySubject.desktop}; por contenido a ${textTests.byGuard.a}, b ${textTests.byGuard.b}, c ${textTests.byGuard.c})`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
