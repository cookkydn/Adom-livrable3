"use strict";

// ============================================================================
// Tests unitaires du cœur métier EF1 (lecture et validation des fichiers PLA).
//
// Ces tests utilisent uniquement le module intégré "node:test" : aucune
// dépendance à installer. Ils s'appuient sur le jeu de données du CDC placé
// dans data_SujetA/ (ENF8).
//
// Lancer les tests : npm test
// ============================================================================

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { parseFileName, normalizeName, parsePlaFile, validatePaths } = require("../src/pla");

const PROJECT_ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(PROJECT_ROOT, "data_SujetA");
const HOME_DIR = path.join(DATA_DIR, "planningDom");
const WORKER_DIR = path.join(DATA_DIR, "planningInterv");
const FILES_PER_DIRECTORY = 3;

/**
 * Liste triée des fichiers .pla d'un dossier.
 * @param {string} directory
 * @returns {string[]}
 */
function listPlaFiles(directory) {
  if (!fs.existsSync(directory)) {
    return [];
  }
  return fs
    .readdirSync(directory)
    .filter((name) => /\.pla$/i.test(name))
    .sort();
}

// ----------------------------------------------------------------------------
// 1. Nom de fichier
// ----------------------------------------------------------------------------

test("parseFileName accepte les noms conformes au format PlanInfo", () => {
  assert.deepEqual(parseFileName("S20_Dom_Alberti.pla"), {
    ok: true,
    type: "home",
    firstWeek: 20,
    lastWeek: 20,
    slug: "Alberti",
  });

  assert.deepEqual(parseFileName("S1_19_Int_Gros.pla"), {
    ok: true,
    type: "worker",
    firstWeek: 1,
    lastWeek: 19,
    slug: "Gros",
  });

  assert.deepEqual(parseFileName("S21_52_Dom_Alberti.pla"), {
    ok: true,
    type: "home",
    firstWeek: 21,
    lastWeek: 52,
    slug: "Alberti",
  });
});

test("parseFileName rejette les noms non conformes", () => {
  const invalidNames = [
    "Alberti.pla",
    "S20_Alberti.pla",
    "S20_Dom_Alberti.txt",
    "S0_Dom_Alberti.pla",
    "S54_Dom_Alberti.pla",
    "S21_20_Dom_Alberti.pla",
  ];

  for (const name of invalidNames) {
    assert.equal(parseFileName(name).ok, false, `${name} aurait dû être rejeté`);
  }
});

// ----------------------------------------------------------------------------
// 2. Normalisation des identites
// ----------------------------------------------------------------------------

test("normalizeName ignore casse, accents, points et espaces superflus", () => {
  assert.equal(normalizeName("Mme. Val"), "mme val");
  assert.equal(normalizeName("Ménage"), "menage");
  assert.equal(normalizeName("Infirmière  (C. Gross)"), "infirmiere (c gross)");
  assert.equal(normalizeName("  M.  Alberti "), "m alberti");
});

// ----------------------------------------------------------------------------
// 3. Analyse du jeu de données fourni (data_SujetA)
// ----------------------------------------------------------------------------

for (const directory of [HOME_DIR, WORKER_DIR]) {
  const names = listPlaFiles(directory);
  const skipReason =
    names.length === 0 ? `aucun fichier .pla dans ${directory} (jeu de données absent)` : false;

  test(`les plannings de ${path.basename(directory)} sont valides`, { skip: skipReason }, () => {
    assert.equal(
      names.length,
      FILES_PER_DIRECTORY,
      `${path.basename(directory)} doit contenir ${FILES_PER_DIRECTORY} fichiers .pla`,
    );

    for (const name of names) {
      const filePath = path.join(directory, name);
      const result = parsePlaFile(filePath);
      const errors = result.anomalies.filter((item) => item.severity === "error");

      assert.deepEqual(errors, [], `${name} ne doit contenir aucune erreur`);
      assert.ok(result.planning, `${name} doit produire un planning`);
      assert.equal(result.planning.source.fileName, name);
    }
  });
}

test(
  "validatePaths analyse les deux dossiers sans erreur",
  {
    skip:
      listPlaFiles(HOME_DIR).length === 0 || listPlaFiles(WORKER_DIR).length === 0
        ? "jeu de données data_SujetA absent"
        : false,
  },
  () => {
    const report = validatePaths([HOME_DIR, WORKER_DIR]);

    assert.equal(report.files.length, 2 * FILES_PER_DIRECTORY);
    assert.equal(report.withErrors, 0);
    assert.equal(report.errorCount, 0);

    for (const file of report.files) {
      assert.equal(file.errors, 0, `${file.path} ne doit contenir aucune erreur`);
    }
  },
);

// EF1 / ENF6 • les mutations sont limitées à des copies temporaires.
const { spawnSync } = require("node:child_process");
const { tmpdir } = require("node:os");
const sourceAlberti = path.join(HOME_DIR, "S20_Dom_Alberti.pla");

function copieAlberti(t, modifier, nom = path.basename(sourceAlberti)) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "adom-ef1-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, nom);
  fs.writeFileSync(file, modifier(fs.readFileSync(sourceAlberti, "utf8")));
  return file;
}

test("EF1 • le BOM UTF-8 est signalé sans altérer le planning", (t) => {
  const file = copieAlberti(t, text => "\uFEFF" + text);
  const result = parsePlaFile(file);
  assert.deepEqual(result.anomalies.map(a => [a.severity, a.message]),
    [["warning", "UTF-8 BOM ignored"]]);
  assert.deepEqual(result.planning.slots, parsePlaFile(sourceAlberti).planning.slots);
});

test("ENF6 • un fichier tronqué ne bloque pas la lecture des six autres", (t) => {
  const file = copieAlberti(t, text => text.replace("Alberti", "Martin").split("\r\n").slice(0, 10).join("\r\n"), "S20_Dom_Martin.pla");
  const r = validatePaths([file, DATA_DIR]);
  assert.equal(r.files.length, 7);
  assert.equal(r.withErrors, 1);
  assert.equal(r.files.filter(f => f.errors === 0).length, 6);
  assert.ok(r.anomalies.some(a => a.file === file && a.severity === "error" &&
    /expected 50 lines, got 10/.test(a.message)));
});

function lancerValidation(...args) {
  const r = spawnSync(process.execPath, ["src/cli.js", "validate", ...args],
    { cwd: PROJECT_ROOT, encoding: "utf8", timeout: 15000 });
  assert.ifError(r.error);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  return r.stderr;
}

test("EF1 • --strict convertit l’avertissement 8h de la ligne 18 en erreur", () => {
  const file = path.join(WORKER_DIR, "S20_Int_Gross.pla");
  const normal = parsePlaFile(file).anomalies;
  assert.equal(normal.length, 1);
  assert.equal(normal[0].severity, "warning");
  assert.equal(normal[0].line, 18);
  assert.match(normal[0].message, /8h/);
  assert.deepEqual(parsePlaFile(file, { strict: true }).anomalies,
    [{ ...normal[0], severity: "error" }]);
  assert.match(lancerValidation(DATA_DIR, "--strict"), /S20_Int_Gross\.pla:18 .*8h/);
});

test("ENF6 • la CLI situe la deuxième cellule de la ligne 3", (t) => {
  const file = copieAlberti(t, text => text.replace("vide;vide;", "vide;???;"));
  const errors = lancerValidation(file);
  assert.ok(errors.includes(file + ":3:2 – invalid home cell"), errors);
});
