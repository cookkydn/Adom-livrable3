"use strict";

// Cœur métier EF3 : comparaison croisée des plannings PLA, sans affichage ni écriture.
const { normalizeName, validatePaths } = require("./pla");
const { collecterPlanningsValides, findPerson, JOURS } = require("./consult");

const MIN_WEEK = 1;
const MAX_WEEK = 53;
const SLOT_COUNT = 48;
const OVERLAP_REGEX = /^overlapping periods for /;

function cellText(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return !text || normalizeName(text) === "vide" ? "" : text;
}

function parseCell(value) {
  const text = cellText(value);
  const match = /^(.*?)\s*\((.*)\)$/.exec(text);
  return match ? { label: match[1].trim(), detail: match[2].trim() } : null;
}

function isOverlapAnomaly(anomaly) {
  return Boolean(anomaly && OVERLAP_REGEX.test(anomaly.message));
}

function formatTime(index) {
  const minutes = index * 30;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}h${String(minutes % 60).padStart(2, "0")}`;
}

function getRange(options) {
  if (options.week !== undefined) {
    if (!Number.isInteger(options.week) || options.week < MIN_WEEK || options.week > MAX_WEEK) {
      return { ok: false, code: "INVALID_RANGE", message: "Week must be an integer between 1 and 53." };
    }
    return { ok: true, range: { from: options.week, to: options.week } };
  }
  const from = options.from === undefined ? 1 : options.from;
  const to = options.to === undefined ? 52 : options.to;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < MIN_WEEK || to > MAX_WEEK || from > to) {
    return { ok: false, code: "INVALID_RANGE", message: "Week range must use integers between 1 and 53, with from less than or equal to to." };
  }
  return { ok: true, range: { from, to } };
}

function getCell(planning, day, slot) {
  return planning && Array.isArray(planning.slots) && Array.isArray(planning.slots[slot])
    ? cellText(planning.slots[slot][day]) : "";
}

function groupConflicts(conflicts) {
  const parSemaine = {};
  const parPersonne = {};
  for (const conflict of conflicts) {
    (parSemaine[conflict.week] ||= []).push(conflict);
    for (const personne of conflict.personnes || []) (parPersonne[personne] ||= []).push(conflict);
  }
  return { parSemaine, parPersonne };
}

function addConflict(conflicts, seen, conflict) {
  const signature = [conflict.type, conflict.week, conflict.jour, conflict.slotIndex,
    ...(conflict.personnes || []).map(normalizeName).sort()].join("|");
  if (seen.has(signature)) return;
  seen.add(signature);
  conflicts.push(conflict);
}

function addNonVerifiable(nonVerifiables, seenNonVerifiable, key, entry) {
  if (seenNonVerifiable.has(key)) return;
  seenNonVerifiable.add(key);
  nonVerifiables.push(entry);
}

function makeSlotConflict(type, week, day, slot, personnes, versionDomicile, versionIntervenant, message) {
  return {
    type,
    gravite: "erreur",
    week,
    jour: JOURS[day],
    slotIndex: slot,
    debut: formatTime(slot),
    fin: formatTime(slot + 1),
    personnes,
    versionDomicile,
    versionIntervenant,
    message,
  };
}

// Sépare les fichiers valides (y compris ceux avec C4) des fichiers invalides sur le format.
function splitValidAndInvalid(report) {
  const overlapCounts = new Map();
  for (const anomaly of report.anomalies || []) {
    if (anomaly.severity === "error" && isOverlapAnomaly(anomaly)) {
      overlapCounts.set(anomaly.file, (overlapCounts.get(anomaly.file) || 0) + 1);
    }
  }
  const effectiveErrors = (file) => Math.max(0, file.errors - (overlapCounts.get(file.path) || 0));
  const validReport = {
    ...report,
    files: (report.files || []).map((file) => (effectiveErrors(file) === 0 ? { ...file, errors: 0 } : file)),
  };
  const plannings = collecterPlanningsValides(validReport);
  const invalidFiles = (report.files || [])
    .filter((file) => effectiveErrors(file) > 0)
    .map((file) => ({
      path: file.path,
      errors: effectiveErrors(file),
      warnings: file.warnings,
      anomalies: (report.anomalies || []).filter((item) => item.file === file.path && !isOverlapAnomaly(item)),
    }));
  return { plannings, invalidFiles };
}

// C4 : fichiers multiples d'une même personne couvrant la même semaine.
function detectC4ForWeek(week, weekPlannings, filterNormalized, conflicts, seen) {
  const grouped = new Map();
  for (const p of weekPlannings) {
    const key = `${p.type}|${p.person.normalized}`;
    (grouped.get(key) || grouped.set(key, []).get(key)).push(p);
  }
  for (const group of grouped.values()) {
    if (group.length < 2) continue;
    const p = group[0];
    if (filterNormalized && p.person.normalized !== filterNormalized) continue;
    addConflict(conflicts, seen, {
      type: "C4",
      gravite: "erreur",
      week,
      jour: null,
      slotIndex: null,
      debut: null,
      fin: null,
      personnes: [p.person.raw],
      fichiers: group.map((item) => item.source.path),
      versionDomicile: p.type === "home" ? { fichiers: group.map((item) => item.source.fileName) } : null,
      versionIntervenant: p.type === "worker" ? { fichiers: group.map((item) => item.source.fileName) } : null,
      message: `Multiple files for ${p.person.raw} cover week ${week}.`,
    });
  }
}

// C3 : le même intervenant figure dans au moins deux domiciles distincts au même créneau.
function detectC3ForWeek(week, homes, byWorker, selected, conflicts, seen) {
  for (let day = 0; day < JOURS.length; day += 1) {
    for (let slot = 0; slot < SLOT_COUNT; slot += 1) {
      const appearances = new Map();
      for (const home of homes) {
        const parsed = parseCell(getCell(home, day, slot));
        if (!parsed) continue;
        const who = normalizeName(parsed.detail);
        const byDistinctHome = appearances.get(who) || new Map();
        if (!byDistinctHome.has(home.person.normalized)) {
          byDistinctHome.set(home.person.normalized, { home, role: parsed.label });
        }
        appearances.set(who, byDistinctHome);
      }
      for (const [workerId, distinctHomes] of appearances) {
        const items = [...distinctHomes.values()];
        if (items.length < 2) continue;
        const worker = byWorker.get(workerId) || null;
        if (!worker) continue;
        if (!items.some((item) => selected(item.home, worker))) continue;
        const names = [worker.person.raw, ...items.map((item) => item.home.person.raw)];
        addConflict(conflicts, seen, makeSlotConflict(
          "C3",
          week,
          day,
          slot,
          names,
          { domiciles: items.map((item) => ({ client: item.home.person.raw, address: item.home.person.address, intervenant: item.role })) },
          { intervenant: worker.person.raw, valeur: getCell(worker, day, slot) },
          `The same worker is scheduled at multiple homes in the same time slot: ${items.map((item) => item.home.person.raw).join(", ")}.`,
        ));
      }
    }
  }
}

// C1 : le domicile affecte un intervenant absent ou occupé ailleurs.
function detectC1ForWeek(week, homes, byWorker, byHome, selected, conflicts, seen, nonVerifiables, seenNonVerifiable) {
  for (const home of homes) {
    for (let day = 0; day < JOURS.length; day += 1) {
      for (let slot = 0; slot < SLOT_COUNT; slot += 1) {
        const homeText = getCell(home, day, slot);
        const homeCell = parseCell(homeText);
        if (!homeCell) continue;
        const workerId = normalizeName(homeCell.detail);
        const worker = byWorker.get(workerId) || null;
        if (!worker) {
          if (selected(home, null)) {
            const key = [week, day, slot, workerId, home.person.normalized].join("|");
            addNonVerifiable(nonVerifiables, seenNonVerifiable, key, {
              week,
              jour: JOURS[day],
              slotIndex: slot,
              debut: formatTime(slot),
              fin: formatTime(slot + 1),
              personne: homeCell.detail,
              role: homeCell.label,
              domicile: home.person.raw,
              adresse: home.person.address,
              source: "domicile",
              message: `Worker ${homeCell.detail} is assigned but no valid worker planning is loaded.`,
            });
          }
          continue;
        }
        if (!selected(home, worker)) continue;
        const workerCellText = getCell(worker, day, slot);
        const workerCell = parseCell(workerCellText);
        const workerHome = workerCell ? byHome.get(normalizeName(workerCell.label)) : null;
        const agrees = workerCell && normalizeName(workerCell.label) === home.person.normalized;
        if (!agrees) {
          addConflict(conflicts, seen, makeSlotConflict(
            "C1",
            week,
            day,
            slot,
            [home.person.raw, worker.person.raw],
            { domicile: home.person.raw, adresse: home.person.address, intervenantAttendu: worker.person.raw, role: homeCell.label, valeur: homeText },
            { intervenant: worker.person.raw, domicileAttendu: workerCell?.label || null, adresseAttendue: workerCell?.detail || null, domicileObserve: workerHome?.person.raw || null, valeur: workerCellText || "vide" },
            `Home ${home.person.raw} expects ${homeCell.label} (${worker.person.raw}); ${worker.person.raw}'s planning lists ${workerCellText || "empty"}.`,
          ));
        }
      }
    }
  }
}

// C2 : l'intervenant prévoit un domicile qui est vide ou attribué à un autre intervenant.
function detectC2ForWeek(week, workers, byHome, selected, conflicts, seen, nonVerifiables, seenNonVerifiable) {
  for (const worker of workers) {
    for (let day = 0; day < JOURS.length; day += 1) {
      for (let slot = 0; slot < SLOT_COUNT; slot += 1) {
        const workerText = getCell(worker, day, slot);
        const workerCell = parseCell(workerText);
        if (!workerCell || normalizeName(workerCell.label) === "indisponible") continue;
        const home = byHome.get(normalizeName(workerCell.label));
        if (!home) {
          if (selected(null, worker)) {
            const key = [week, day, slot, worker.person.normalized, normalizeName(workerCell.label)].join("|");
            addNonVerifiable(nonVerifiables, seenNonVerifiable, key, {
              week,
              jour: JOURS[day],
              slotIndex: slot,
              debut: formatTime(slot),
              fin: formatTime(slot + 1),
              personne: workerCell.label,
              adresse: workerCell.detail,
              intervenant: worker.person.raw,
              source: "intervenant",
              message: `Home ${workerCell.label} is listed but no valid home planning is loaded.`,
            });
          }
          continue;
        }
        if (!selected(home, worker)) continue;
        const homeText = getCell(home, day, slot);
        const homeCell = parseCell(homeText);
        const agrees = homeCell && normalizeName(homeCell.detail) === worker.person.normalized;
        if (!agrees) {
          addConflict(conflicts, seen, makeSlotConflict(
            "C2",
            week,
            day,
            slot,
            [worker.person.raw, home.person.raw],
            { domicile: home.person.raw, adresse: home.person.address, intervenantObserve: homeCell?.detail || null, valeur: homeText || "vide" },
            { intervenant: worker.person.raw, domicileAttendu: home.person.raw, adresseAttendue: workerCell.detail, valeur: workerText },
            `Worker ${worker.person.raw} lists ${home.person.raw}; the planning for ${home.person.raw} lists ${homeText || "empty"}.`,
          ));
        }
      }
    }
  }
}

// Point d'entrée EF3 : valide les chemins PLA et retourne les conflits C1..C4 et créneaux non vérifiables.
function detectConflicts(options = {}) {
  const rangeResult = getRange(options);
  if (!rangeResult.ok) return { ok: false, code: rangeResult.code, message: rangeResult.message };
  const range = rangeResult.range;
  if (options.client !== undefined && options.worker !== undefined) {
    return { ok: false, code: "INVALID_FILTER", message: "Only one of --client or --worker may be provided." };
  }

  const paths = options.paths ?? options.dossier;
  const inputPaths = paths === undefined ? [] : (Array.isArray(paths) ? paths : [paths]);
  const report = validatePaths(inputPaths, { strict: Boolean(options.strict) });
  const { plannings, invalidFiles } = splitValidAndInvalid(report);
  if (plannings.length === 0) {
    return { ok: false, code: "NO_VALID_FILE", message: "No valid, usable PLA file was found.", details: { invalidFiles } };
  }

  const filter = options.client !== undefined
    ? { value: options.client, type: "home" }
    : options.worker !== undefined ? { value: options.worker, type: "worker" } : null;
  let filterNormalized = null;
  if (filter) {
    const found = findPerson(filter.value, filter.type, plannings);
    if (found.status !== "found") {
      return { ok: false, code: "UNKNOWN_PERSON", message: `Unknown person: ${filter.value}.`, details: { person: filter.value, type: filter.type } };
    }
    filterNormalized = found.person.normalized;
  }

  const conflicts = [];
  const nonVerifiables = [];
  const seen = new Set();
  const seenNonVerifiable = new Set();
  const selected = (home, worker) => !filterNormalized ||
    (filter.type === "home" ? home?.person?.normalized === filterNormalized : worker?.person?.normalized === filterNormalized);

  for (let week = range.from; week <= range.to; week += 1) {
    const weekPlannings = plannings.filter((p) => p.period && p.period.firstWeek <= week && week <= p.period.lastWeek);
    const homes = weekPlannings.filter((p) => p.type === "home");
    const workers = weekPlannings.filter((p) => p.type === "worker");
    const byWorker = new Map(workers.map((p) => [p.person.normalized, p]));
    const byHome = new Map(homes.map((p) => [p.person.normalized, p]));

    detectC4ForWeek(week, weekPlannings, filterNormalized, conflicts, seen);
    detectC3ForWeek(week, homes, byWorker, selected, conflicts, seen);
    detectC1ForWeek(week, homes, byWorker, byHome, selected, conflicts, seen, nonVerifiables, seenNonVerifiable);
    detectC2ForWeek(week, workers, byHome, selected, conflicts, seen, nonVerifiables, seenNonVerifiable);
  }

  conflicts.sort((a, b) => a.week - b.week || (a.slotIndex ?? -1) - (b.slotIndex ?? -1) || a.type.localeCompare(b.type));
  nonVerifiables.sort((a, b) => a.week - b.week || a.slotIndex - b.slotIndex);
  const parType = { C1: 0, C2: 0, C3: 0, C4: 0 };
  for (const item of conflicts) parType[item.type] += 1;
  const summary = { parType, nonVerifiables: nonVerifiables.length };
  return { ok: true, range, conflicts, nonVerifiables, invalidFiles, summary, groups: groupConflicts(conflicts) };
}

module.exports = { detectConflicts, groupConflicts, formatTime };
