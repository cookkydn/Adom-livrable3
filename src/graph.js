"use strict";

// ============================================================================
// Cœur métier des fonctionnalités EF4 et EF5 : génération de graphiques SVG
// (Vega-Lite) à partir de plannings PLA validés par EF1 (src/pla.js).
//
// Ce module ne modifie jamais les fichiers source et reste indépendant de la
// CLI pour pouvoir être réutilisé par d'autres interfaces (ENF1).
//
// Convention du projet :
//   - commentaires en français ;
//   - messages d'anomalie et d'erreur en anglais (ENF5).
// ============================================================================

const fs = require("node:fs");
const path = require("node:path");
const { normalizeName, validatePaths } = require("./pla");
const { groupInterventions } = require("./ical");

// ----------------------------------------------------------------------------
// 1. Constantes des graphiques, des plannings et des semaines
// ----------------------------------------------------------------------------

const SLOT_COUNT = 48;
const DAYS = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
const DEFAULT_FROM_WEEK = 1;
const DEFAULT_TO_WEEK = 52;
const MAX_WEEK = 53;
const UNAVAILABLE_RE = /^indisponible\b/i;
const OVERLAP_ANOMALY_RE = /^overlapping periods for /;

// ----------------------------------------------------------------------------
// 2. Rendu Vega-Lite vers SVG
// ----------------------------------------------------------------------------

let vegaModulesPromise = null;

/**
 * Charge dynamiquement Vega et Vega-Lite en ESM.
 * @returns {Promise<{vega: Object, vegaLite: Object}>}
 */
async function loadVegaModules() {
  if (!vegaModulesPromise) {
    vegaModulesPromise = Promise.all([import("vega"), import("vega-lite")]).then(
      ([vegaMod, vegaLiteMod]) => ({
        vega: vegaMod.default ?? vegaMod,
        vegaLite: vegaLiteMod.default ?? vegaLiteMod,
      }),
    );
  }
  return vegaModulesPromise;
}

/**
 * Compile une spécification Vega-Lite et produit une chaîne SVG.
 * @param {Object} vlSpec
 * @returns {Promise<string>}
 */
async function renderSvg(vlSpec) {
  const { vega, vegaLite } = await loadVegaModules();
  const compiled = vegaLite.compile(vlSpec).spec;
  const runtime = vega.parse(compiled);
  const view = new vega.View(runtime, { renderer: "none" });
  const svg = await view.toSVG();
  view.finalize();
  return svg;
}

/**
 * Construit une spécification Vega-Lite d'histogramme commune à EF4 et EF5.
 * @param {{title: string, values: Object[], width: number, color: string, x: Object, y: Object}} params
 * @returns {Object}
 */
function buildBarChartSpec({ title, values, width, color, x, y }) {
  return {
    $schema: "https://vega.github.io/schema/vega-lite/v5.json",
    width,
    height: 380,
    background: "#ffffff",
    title: { text: title, fontSize: 16, anchor: "middle" },
    data: { values },
    mark: { type: "bar", color },
    encoding: { x, y },
  };
}

// ----------------------------------------------------------------------------
// 3. Validation des paramètres et chargement EF1 partagés (EF4 et EF5)
// ----------------------------------------------------------------------------

/**
 * Vérifie qu'un numéro de semaine ISO est un entier compris entre 1 et 53.
 * @param {unknown} week
 * @returns {boolean}
 */
function isValidWeek(week) {
  return Number.isInteger(week) && week >= DEFAULT_FROM_WEEK && week <= MAX_WEEK;
}

/**
 * Valide une plage de semaines ISO (1 <= fromWeek <= toWeek <= 53).
 * @param {unknown} fromWeek
 * @param {unknown} toWeek
 * @returns {{ok: true}|{ok: false, error: string}}
 */
function validateWeekRange(fromWeek, toWeek) {
  if (!isValidWeek(fromWeek) || !isValidWeek(toWeek) || fromWeek > toWeek) {
    return {
      ok: false,
      error: `Invalid week range: expected ${DEFAULT_FROM_WEEK} <= from <= to <= ${MAX_WEEK}.`,
    };
  }
  return { ok: true };
}

/**
 * Formate une période de semaines pour les messages d'erreur (ex. "S1_19" ou "S20").
 * @param {{firstWeek: number, lastWeek: number}} period
 * @returns {string}
 */
function formatPeriodLabel(period) {
  return period.firstWeek === period.lastWeek
    ? `S${period.firstWeek}`
    : `S${period.firstWeek}_${period.lastWeek}`;
}

/**
 * Charge uniquement les plannings validés par EF1 (src/pla.js).
 * Les anomalies de recouvrement inter-fichiers (C4) sont distinguées des erreurs
 * de syntaxe/strict afin que EF5 puisse les signaler explicitement.
 * @param {string[]} inputPaths
 * @param {{strict?: boolean}} [options]
 * @returns {{ok: boolean, error?: string, anomalies: Array<Object>, plannings: Array<{path: string, fileName: string, planning: Object}>}}
 */
function loadValidatedPlannings(inputPaths, options = {}) {
  const report = validatePaths(inputPaths, { strict: Boolean(options.strict) });
  const anomalies = [...report.anomalies];

  if (report.files.length === 0 && anomalies.some((a) => a.severity === "error")) {
    return {
      ok: false,
      error: "cannot read input path",
      anomalies,
      plannings: [],
    };
  }

  const overlapCounts = new Map();
  for (const anomaly of anomalies) {
    if (anomaly.severity === "error" && OVERLAP_ANOMALY_RE.test(anomaly.message)) {
      overlapCounts.set(anomaly.file, (overlapCounts.get(anomaly.file) ?? 0) + 1);
    }
  }

  const plannings = [];
  for (const item of report.files) {
    const syntaxErrors = Math.max(0, item.errors - (overlapCounts.get(item.path) ?? 0));
    const planning = item.planning;
    if (
      syntaxErrors > 0 ||
      !planning ||
      !planning.type ||
      !planning.period ||
      !planning.person?.normalized ||
      !Array.isArray(planning.slots)
    ) {
      continue;
    }

    plannings.push({
      path: item.path,
      fileName: planning.source?.fileName ?? path.basename(item.path),
      planning,
    });
  }

  return { ok: true, anomalies, plannings };
}

// ----------------------------------------------------------------------------
// 4. Comptage des interventions et des intervenants distincts
// ----------------------------------------------------------------------------

/**
 * Compte les interventions d'une grille 48 x 7 (créneaux consécutifs
 * identiques fusionnés par jour), hors indisponibilités.
 * @param {string[][]} slots
 * @returns {number}
 */
function countMergedInterventions(slots) {
  if (!Array.isArray(slots) || slots.length === 0) {
    return 0;
  }
  return groupInterventions(slots).filter((item) => !UNAVAILABLE_RE.test(item.label)).length;
}

/**
 * Extrait le nom normalisé de l'intervenant depuis une cellule domicile,
 * ex. "Infirmière (C. Gross)" -> "c gross" ou "Repas(Sodoxa)" -> "sodoxa".
 * @param {string} cell
 * @returns {string|null}
 */
function extractWorkerFromHomeCell(cell) {
  const trimmed = String(cell ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "vide") {
    return null;
  }
  const match = /\(([^()]+)\)/.exec(trimmed);
  if (!match) {
    return null;
  }
  const worker = normalizeName(match[1]);
  return worker.length > 0 ? worker : null;
}

/**
 * Compte les intervenants distincts par jour (lundi -> dimanche) pour un
 * planning de domicile.
 * @param {string[][]} slots
 * @returns {{day: string, count: number}[]}
 */
function countDistinctWorkersByDay(slots) {
  return DAYS.map((day, dayIndex) => {
    const distinct = new Set();
    for (let slot = 0; slot < SLOT_COUNT; slot += 1) {
      const cell = slots?.[slot]?.[dayIndex] ?? "";
      const worker = extractWorkerFromHomeCell(cell);
      if (worker) {
        distinct.add(worker);
      }
    }
    return { day, count: distinct.size };
  });
}

// ----------------------------------------------------------------------------
// 5. Agrégation des données par semaine (EF4) et par jour (EF5)
// ----------------------------------------------------------------------------

/**
 * Vérifie si un planning validé correspond à la cible demandée par EF4.
 * @param {Object} planning
 * @param {"client"|"worker"|"all"} targetType
 * @param {string} normalizedTarget
 * @returns {boolean}
 */
function matchesWeeklyTarget(planning, targetType, normalizedTarget) {
  const personNorm = planning.person.normalized;
  if (targetType === "client") {
    return planning.type === "home" && personNorm === normalizedTarget;
  }
  if (targetType === "worker") {
    return planning.type === "worker" && personNorm === normalizedTarget;
  }
  return targetType === "all" && planning.type === "worker";
}

/**
 * Calcule le nombre d'interventions par semaine (EF4) à partir des plannings
 * validés par EF1. Les semaines non couvertes ne sont pas mises à 0.
 * @param {string[]} inputPaths
 * @param {{targetType: "client"|"worker"|"all", targetName?: string, fromWeek?: number, toWeek?: number, strict?: boolean}} options
 */
function computeWeeklyInterventions(inputPaths, options) {
  const fromWeek = options?.fromWeek ?? DEFAULT_FROM_WEEK;
  const toWeek = options?.toWeek ?? DEFAULT_TO_WEEK;
  const rangeCheck = validateWeekRange(fromWeek, toWeek);
  if (!rangeCheck.ok) {
    return {
      ok: false,
      error: rangeCheck.error,
      anomalies: [],
      byWeek: {},
      total: 0,
      missingWeeks: [],
      matchedWorkers: [],
    };
  }

  const loaded = loadValidatedPlannings(inputPaths, { strict: options?.strict });
  if (!loaded.ok) {
    return {
      ok: false,
      error: loaded.error,
      anomalies: loaded.anomalies,
      byWeek: {},
      total: 0,
      missingWeeks: [],
      matchedWorkers: [],
    };
  }

  const normalizedTarget = options.targetName ? normalizeName(options.targetName) : "";
  const byWeek = {};
  const matchedWorkers = new Set();
  let matchedPlannings = 0;

  for (const { planning } of loaded.plannings) {
    if (!matchesWeeklyTarget(planning, options.targetType, normalizedTarget)) {
      continue;
    }

    matchedPlannings += 1;
    if (planning.type === "worker" && planning.person.raw) {
      matchedWorkers.add(planning.person.raw);
    }

    const weeklyCount = countMergedInterventions(planning.slots);
    const start = Math.max(planning.period.firstWeek, fromWeek);
    const end = Math.min(planning.period.lastWeek, toWeek);

    for (let week = start; week <= end; week += 1) {
      byWeek[week] = (byWeek[week] ?? 0) + weeklyCount;
    }
  }

  const coveredWeeks = Object.keys(byWeek).map(Number);
  if (matchedPlannings === 0 || coveredWeeks.length === 0) {
    return {
      ok: false,
      error: "no validated PLA planning covers the target in the requested range",
      anomalies: loaded.anomalies,
      byWeek: {},
      total: 0,
      missingWeeks: [],
      matchedWorkers: Array.from(matchedWorkers),
    };
  }

  const missingWeeks = [];
  for (let week = fromWeek; week <= toWeek; week += 1) {
    if (byWeek[week] === undefined) {
      missingWeeks.push(week);
    }
  }

  const total = coveredWeeks.reduce((sum, week) => sum + byWeek[week], 0);
  return {
    ok: true,
    anomalies: loaded.anomalies,
    byWeek,
    total,
    missingWeeks,
    matchedWorkers: Array.from(matchedWorkers),
  };
}

/**
 * Calcule le nombre d'intervenants distincts par jour (EF5) pour un domicile
 * et une semaine donnée, avec une gestion d'erreur alignée sur EF2 (liste des
 * clients/périodes connus et signalement d'un conflit C4 si plusieurs fichiers
 * couvrent la même semaine).
 * @param {string[]} inputPaths
 * @param {{client: string, week: number, strict?: boolean}} options
 */
function computeDailyWorkers(inputPaths, options) {
  const week = options?.week;
  if (!isValidWeek(week)) {
    return {
      ok: false,
      kind: "week",
      code: "INVALID_WEEK",
      error: `Week must be an integer between ${DEFAULT_FROM_WEEK} and ${MAX_WEEK}.`,
      details: { week },
      anomalies: [],
      stats: [],
    };
  }

  const loaded = loadValidatedPlannings(inputPaths, { strict: options?.strict });
  if (!loaded.ok) {
    return {
      ok: false,
      kind: "io",
      code: "IO_ERROR",
      error: loaded.error,
      anomalies: loaded.anomalies,
      stats: [],
    };
  }

  const normalizedClient = normalizeName(options.client ?? "");
  const knownClientsMap = new Map();
  const knownWorkersSet = new Set();
  const clientPlannings = [];

  for (const entry of loaded.plannings) {
    const { planning } = entry;
    if (planning.type === "worker") {
      knownWorkersSet.add(planning.person.normalized);
      continue;
    }

    if (planning.type === "home") {
      if (!knownClientsMap.has(planning.person.normalized)) {
        knownClientsMap.set(planning.person.normalized, planning.person.raw);
      }
      if (normalizedClient && planning.person.normalized === normalizedClient) {
        clientPlannings.push(entry);
      }
    }
  }

  if (clientPlannings.length === 0) {
    const knownClients = Array.from(knownClientsMap.values()).sort((a, b) =>
      a.localeCompare(b, "en"),
    );
    const knownList = knownClients.length > 0 ? knownClients.join(", ") : "none";

    if (normalizedClient && knownWorkersSet.has(normalizedClient)) {
      return {
        ok: false,
        kind: "client",
        code: "WRONG_TYPE",
        error: `Unknown client: ${options.client} (this person is a worker). Known clients: ${knownList}.`,
        details: { client: options.client, actualType: "worker", knownClients },
        anomalies: loaded.anomalies,
        stats: [],
      };
    }

    return {
      ok: false,
      kind: "client",
      code: "UNKNOWN_CLIENT",
      error: `Unknown client: ${options.client}. Known clients: ${knownList}.`,
      details: { client: options.client, knownClients },
      anomalies: loaded.anomalies,
      stats: [],
    };
  }

  const matching = clientPlannings.filter(
    ({ planning }) => week >= planning.period.firstWeek && week <= planning.period.lastWeek,
  );

  if (matching.length === 0) {
    const periods = clientPlannings.map(({ fileName, planning }) => ({
      fileName,
      firstWeek: planning.period.firstWeek,
      lastWeek: planning.period.lastWeek,
    }));
    const formatted = periods.map(
      (period) => `${period.fileName} (${formatPeriodLabel(period)})`,
    );
    return {
      ok: false,
      kind: "week",
      code: "NO_PERIOD",
      error: `No planning period covers week ${week} for ${options.client}. Available periods: ${formatted.join(", ")}.`,
      details: { week, periods },
      anomalies: loaded.anomalies,
      stats: [],
    };
  }

  if (matching.length > 1) {
    const files = matching.map((entry) => entry.path);
    return {
      ok: false,
      kind: "conflict",
      code: "MULTIPLE_FILES",
      error: `Multiple files cover week ${week} for ${options.client}: ${files.join(", ")} (C4 conflict).`,
      details: { week, files },
      anomalies: loaded.anomalies,
      stats: [],
    };
  }

  return {
    ok: true,
    anomalies: loaded.anomalies,
    stats: countDistinctWorkersByDay(matching[0].planning.slots),
  };
}

// ----------------------------------------------------------------------------
// 6. Construction des graphiques SVG
// ----------------------------------------------------------------------------

/**
 * Génère le SVG Vega-Lite pour EF4 (interventions par semaine).
 * Quand includeReport est vrai ("OUI"), encapsule le graphique dans un bloc
 * dédié au rapport d'activité avec récapitulatif et légende.
 * @param {{title: string, byWeek: Object<number, number>, fromWeek: number, toWeek: number, total?: number, includeReport?: boolean}} params
 * @returns {Promise<string>}
 */
async function buildWeeklyChartSvg({ title, byWeek, fromWeek, toWeek, total = 0, includeReport = false }) {
  const values = [];
  for (let week = fromWeek; week <= toWeek; week += 1) {
    if (typeof byWeek[week] === "number") {
      values.push({
        semaine: `S${week}`,
        ordre: week,
        interventions: byWeek[week],
      });
    }
  }

  const vlSpec = buildBarChartSpec({
    title,
    values,
    width: 820,
    color: "#2563eb",
    x: {
      field: "semaine",
      type: "ordinal",
      sort: { field: "ordre", order: "ascending" },
      title: "Semaine",
    },
    y: {
      field: "interventions",
      type: "quantitative",
      title: "Nombre d'interventions",
    },
  });

  const svg = await renderSvg(vlSpec);
  if (!includeReport) {
    return svg;
  }

  return [
    '<section class="rapport-activite" data-integration="OUI">',
    `  <h2>${title}</h2>`,
    `  <p>Période : S${fromWeek} à S${toWeek} - Total des interventions : ${total}</p>`,
    `  <figure>\n    ${svg}\n    <figcaption>Rapport d'activité - ${title}</figcaption>\n  </figure>`,
    "</section>",
  ].join("\n");
}

/**
 * Génère le SVG Vega-Lite pour EF5 (intervenants distincts par jour, 7 barres).
 * @param {{title: string, stats: {day: string, count: number}[]}} params
 * @returns {Promise<string>}
 */
async function buildDailyChartSvg({ title, stats }) {
  const vlSpec = buildBarChartSpec({
    title,
    values: stats,
    width: 720,
    color: "#0d9488",
    x: {
      field: "day",
      type: "ordinal",
      sort: DAYS,
      title: "Jour de la semaine",
    },
    y: {
      field: "count",
      type: "quantitative",
      axis: { tickMinStep: 1, format: "d" },
      title: "Nombre d'intervenants",
    },
  });

  return renderSvg(vlSpec);
}

// ----------------------------------------------------------------------------
// 7. Écriture sécurisée du fichier SVG
// ----------------------------------------------------------------------------

/**
 * Contrôle le chemin cible SVG avant écriture (extension, dossier, droits, écrasement).
 * @param {string} outPath
 * @param {boolean} force
 * @returns {{ok: true, resolved: string}|{ok: false, error: string, usageError?: boolean}}
 */
function validateSvgTarget(outPath, force) {
  if (path.extname(outPath).toLowerCase() !== ".svg") {
    return { ok: false, usageError: true, error: "unsupported output extension: expected .svg" };
  }

  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) {
    return { ok: false, error: `cannot write file: directory not found (${dir})` };
  }

  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch (error) {
    return { ok: false, error: `cannot write file: ${error.message}` };
  }

  if (fs.existsSync(resolved) && !force) {
    return { ok: false, error: `file already exists: ${resolved} (use --force to overwrite)` };
  }

  return { ok: true, resolved };
}

/**
 * Vérifie la sortie SVG et écrit le fichier sur le disque.
 * @param {string} outPath
 * @param {string} content
 * @param {{force?: boolean}} [options]
 * @returns {{ok: boolean, error?: string, usageError?: boolean}}
 */
function writeSvgFile(outPath, content, options = {}) {
  const check = validateSvgTarget(outPath, Boolean(options.force));
  if (!check.ok) {
    return check;
  }

  try {
    fs.writeFileSync(check.resolved, content, "utf8");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `cannot write file: ${error.message}` };
  }
}

// ----------------------------------------------------------------------------
// 8. API publique
// ----------------------------------------------------------------------------

module.exports = {
  DEFAULT_FROM_WEEK,
  DEFAULT_TO_WEEK,
  MAX_WEEK,
  isValidWeek,
  validateWeekRange,
  loadValidatedPlannings,
  countMergedInterventions,
  extractWorkerFromHomeCell,
  countDistinctWorkersByDay,
  computeWeeklyInterventions,
  computeDailyWorkers,
  buildWeeklyChartSvg,
  buildDailyChartSvg,
  writeSvgFile,
};