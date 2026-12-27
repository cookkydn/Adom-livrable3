"use strict";

// ============================================================================
// Export de plannings PLA vers le format iCalendar RFC 5545 (EF6).
// ============================================================================

const path = require("node:path");
const { validatePaths, normalizeName } = require("../pla");
const {
  SLOT_MINUTES,
  SLOTS_PER_DAY,
  DAY_COUNT,
  EMPTY_CELL,
  CRLF,
  MAX_WEEK,
  makeAnomaly,
  writeFileSafely,
  isoWeekToDate,
} = require("./time");

// ----------------------------------------------------------------------------
// 1. Regroupement des créneaux en interventions
// ----------------------------------------------------------------------------

/**
 * Normalise le libellé d'une case pour comparer deux créneaux :
 * espaces superflus retirés, casse ignorée.
 * @param {string} cell
 * @returns {string}
 */
function normalizeLabel(cell) {
  return String(cell).trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Regroupe les créneaux consécutifs d'un même jour portant le même libellé
 * normalisé en une seule intervention. Les cases "vide" sont ignorées.
 * @param {string[][]} slots grille [48][7] (créneau, jour)
 * @returns {{day:number, startSlot:number, endSlot:number, label:string}[]}
 *   endSlot est exclusif (48 = minuit).
 */
function groupInterventions(slots) {
  const interventions = [];
  for (let day = 0; day < DAY_COUNT; day++) {
    let current = null;
    for (let slot = 0; slot < SLOTS_PER_DAY; slot++) {
      const label = String(slots[slot][day]).trim();
      const key = normalizeLabel(label);
      if (current && current.key === key) {
        current.endSlot = slot + 1;
        continue;
      }
      if (key === EMPTY_CELL) {
        current = null;
      } else {
        current = { key, day, startSlot: slot, endSlot: slot + 1, label };
        interventions.push(current);
      }
    }
  }
  return interventions.map(({ key, ...intervention }) => intervention);
}

// ----------------------------------------------------------------------------
// 2. Formatage iCalendar (RFC 5545)
// ----------------------------------------------------------------------------

const MAX_LINE_OCTETS = 75;

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * Convertit une position de grille en date-heure iCalendar locale
 * (AAAAMMJJTHHMMSS, heure flottante). Le créneau 48 (24h00) devient
 * 00h00 le lendemain.
 * @param {number} year année ISO
 * @param {number} week semaine ISO
 * @param {number} day 0 = lundi ... 6 = dimanche
 * @param {number} slot 0 à 48
 * @returns {string}
 */
function slotToIcsDateTime(year, week, day, slot) {
  const isMidnight = slot === SLOTS_PER_DAY;
  const date = isoWeekToDate(year, week, isMidnight ? day + 1 : day);
  const minutes = isMidnight ? 0 : slot * SLOT_MINUTES;
  const hour = Math.floor(minutes / 60);
  return `${date.year}${pad2(date.month)}${pad2(date.day)}T${pad2(hour)}${pad2(minutes % 60)}00`;
}

/**
 * Échappe un texte pour une propriété iCalendar (RFC 5545, 3.3.11).
 * @param {string} text
 * @returns {string}
 */
function escapeIcsText(text) {
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

/**
 * Plie une ligne trop longue : 75 octets maximum par ligne, les lignes
 * de continuation commencent par un espace. Ne coupe jamais un caractère.
 * @param {string} line
 * @returns {string}
 */
function foldLine(line) {
  const parts = [];
  let current = "";
  let size = 0;
  for (const char of line) {
    const charSize = Buffer.byteLength(char, "utf8");
    const limit = parts.length === 0 ? MAX_LINE_OCTETS : MAX_LINE_OCTETS - 1;
    if (size + charSize > limit) {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += char;
    size += charSize;
  }
  parts.push(current);
  return parts.join(`${CRLF} `);
}

// ----------------------------------------------------------------------------
// 3. Construction des événements VEVENT et du calendrier VCALENDAR
// ----------------------------------------------------------------------------

const UID_DOMAIN = "adom-tiloint";
const UNAVAILABLE_LABEL_RE = /^indisponible\b/i;
// Case d'intervenant : "Bénéficiaire (Adresse)".
const WORKER_LABEL_RE = /^(.+?)\s*\((.+)\)$/;
const PRODID = "-//Adom Tiloint//Plannings 1.0//FR";

function formatUtcStamp(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function clipPeriod(period, fromWeek, toWeek) {
  const start = Math.max(period.firstWeek, fromWeek);
  const end = Math.min(period.lastWeek, toWeek);
  return start <= end ? { start, end } : null;
}

/**
 * Calcule le résumé et le lieu d'une intervention selon le type de planning :
 * - domicile : la case telle quelle, lieu = adresse du domicile ;
 * - intervenant, "Indisponible (...)" : la case telle quelle, sans lieu ;
 * - intervenant, "Bénéficiaire (Adresse)" : "Fonction – Bénéficiaire", lieu = adresse.
 * @param {object} planning
 * @param {string} label libellé de la case
 * @returns {{summary:string, location:string|null}}
 */
function describeIntervention(planning, label) {
  if (planning.type !== "worker") {
    return { summary: label, location: planning.person.address };
  }
  if (UNAVAILABLE_LABEL_RE.test(label)) {
    return { summary: label, location: null };
  }
  const match = WORKER_LABEL_RE.exec(label);
  if (!match) {
    return { summary: `${planning.person.role} – ${label}`, location: null };
  }
  return { summary: `${planning.person.role} – ${match[1]}`, location: match[2].trim() };
}

/**
 * Construit les VEVENT d'un planning : un événement par intervention,
 * répété chaque semaine de la période (RRULE COUNT).
 * @param {object} planning planning lu par parsePlaFile
 * @param {{year:number, fromWeek:number, toWeek:number, now:Date}} options
 * @returns {string[]} un bloc VEVENT (lignes CRLF, pliées) par intervention
 */
function buildEvents(planning, options) {
  const { year, fromWeek, toWeek, now } = options;
  const weeks = clipPeriod(planning.period, fromWeek, toWeek);
  if (!weeks) return [];
  const stamp = formatUtcStamp(now);
  const owner = planning.person.normalized.replace(/[^a-z0-9]+/g, "-");
  const description = `Planning ${planning.source.fileName}, semaines S${weeks.start} à S${weeks.end}`;

  return groupInterventions(planning.slots).map((item) => {
    const { summary, location } = describeIntervention(planning, item.label);
    const category = UNAVAILABLE_LABEL_RE.test(item.label) ? "Indisponible" : "Intervention";
    const lines = [
      "BEGIN:VEVENT",
      `UID:${owner}-${year}-S${weeks.start}-J${item.day}-C${item.startSlot}@${UID_DOMAIN}`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${slotToIcsDateTime(year, weeks.start, item.day, item.startSlot)}`,
      `DTEND:${slotToIcsDateTime(year, weeks.start, item.day, item.endSlot)}`,
      `RRULE:FREQ=WEEKLY;COUNT=${weeks.end - weeks.start + 1}`,
      `SUMMARY:${escapeIcsText(summary)}`,
    ];
    if (location) lines.push(`LOCATION:${escapeIcsText(location)}`);
    lines.push(`CATEGORIES:${category}`);
    lines.push(`DESCRIPTION:${escapeIcsText(description)}`);
    lines.push("END:VEVENT");
    return lines.map(foldLine).join(CRLF);
  });
}

/**
 * Assemble un calendrier iCalendar complet (RFC 5545) à partir de VEVENT.
 * Produit un calendrier valide même sans événement.
 * @param {string} name nom affiché du calendrier (X-WR-CALNAME)
 * @param {string[]} events blocs VEVENT produits par buildEvents
 * @returns {string} contenu du fichier .ics, terminé par CRLF
 */
function buildCalendar(name, events) {
  const header = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${PRODID}`,
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcsText(name)}`,
  ].map(foldLine);
  return [...header, ...events, "END:VCALENDAR"].join(CRLF) + CRLF;
}

// ----------------------------------------------------------------------------
// 4. Orchestration de l'export et écriture disque (EF6)
// ----------------------------------------------------------------------------

/**
 * Exporte en iCalendar le planning d'un intervenant (--worker) ou d'un
 * bénéficiaire (--client) à partir de fichiers PLA. N'affiche rien et ne
 * lève pas d'exception : les problèmes sont renvoyés dans "anomalies".
 * @param {string[]} paths fichiers ou dossiers PLA
 * @param {{worker?:string, client?:string, year:number, fromWeek?:number,
 *   toWeek?:number, now?:Date}} options
 * @returns {{content:string|null, anomalies:object[], summary:{plannings:number, events:number}}}
 */
function exportIcs(paths, options = {}) {
  const { worker, client, year, now = new Date() } = options;
  const explicitFromWeek = options.fromWeek;
  const explicitToWeek = options.toWeek;
  const source = paths.join(", ");
  const fail = (message, anomalies = []) => ({
    content: null,
    anomalies: [...anomalies, makeAnomaly("error", source, message)],
    summary: { plannings: 0, events: 0 },
  });
  const validWeek = (value) => Number.isInteger(value) && value >= 1 && value <= MAX_WEEK;

  // 1. Options
  if (Boolean(worker) === Boolean(client)) {
    return fail("exactly one of --worker or --client is required");
  }
  if (!Number.isInteger(year)) {
    return fail(`invalid year "${year}"`);
  }
  if ((explicitFromWeek !== undefined && !validWeek(explicitFromWeek))
    || (explicitToWeek !== undefined && !validWeek(explicitToWeek))) {
    return fail(`invalid week range: expected 1 <= from <= to <= ${MAX_WEEK}`);
  }
  if (explicitFromWeek !== undefined && explicitToWeek !== undefined
    && explicitFromWeek > explicitToWeek) {
    return fail(`invalid week range ${explicitFromWeek} to ${explicitToWeek} (expected 1 <= from <= to <= ${MAX_WEEK})`);
  }

  // 2. Lecture des plannings (EF1)
  const report = validatePaths(paths);
  const type = worker ? "worker" : "home";
  const kind = worker ? "worker" : "client";
  const query = (worker || client).split(" -- ")[0];
  const wanted = normalizeName(query);

  // 3. Recherche de la personne
  const sameType = report.files.filter((file) =>
    file.planning && file.planning.type === type && file.planning.person && file.planning.period);
  const matching = sameType.filter((file) => file.planning.person.normalized === wanted);

  // 4. Anomalies utiles : fichiers de la personne + chemins illisibles
  const allPaths = new Set(report.files.map((file) => file.path));
  const matchingPaths = new Set(matching.map((file) => file.path));
  const anomalies = report.anomalies.filter((item) =>
    !allPaths.has(item.file) || matchingPaths.has(item.file));

  // 5. Personne inconnue
  if (matching.length === 0) {
    const known = [...new Set(sameType.map((file) => file.planning.person.raw))].sort();
    return fail(`unknown ${kind} "${query}". Known ${kind}s: ${known.join(", ") || "none"}`, anomalies);
  }
  const plannings = matching.filter((file) => file.errors === 0).map((file) => file.planning);
  if (plannings.length === 0) {
    return fail(`no valid planning for ${kind} "${query}"`, anomalies);
  }
  const coveredFrom = Math.min(...plannings.map((planning) => planning.period.firstWeek));
  const coveredTo = Math.max(...plannings.map((planning) => planning.period.lastWeek));
  const fromWeek = explicitFromWeek ?? coveredFrom;
  const toWeek = explicitToWeek ?? coveredTo;
  const validRange = Number.isInteger(fromWeek) && Number.isInteger(toWeek)
    && fromWeek >= 1 && toWeek <= MAX_WEEK && fromWeek <= toWeek;
  if (!validRange) {
    return fail(`invalid week range ${fromWeek} to ${toWeek} (expected 1 <= from <= to <= ${MAX_WEEK})`);
  }

  // 6. Construction du calendrier
  const events = plannings.flatMap((planning) =>
    buildEvents(planning, { year, fromWeek, toWeek, now }));
  const person = plannings[0].person;
  const name = worker ? `${person.raw} -- ${person.role}` : `${person.civility}. ${person.name}`;
  const content = buildCalendar(`Planning ${name}`, events);

  // 7. Aucune intervention
  if (events.length === 0) {
    anomalies.push(makeAnomaly("warning", source,
      `no intervention between weeks ${fromWeek} and ${toWeek}: empty calendar`));
  }

  return { content, anomalies, summary: { plannings: plannings.length, events: events.length } };
}

/**
 * Écrit le calendrier sur le disque. N'écrase pas un fichier existant sans
 * l'option force. Crée le dossier de destination si besoin.
 * @param {string} content contenu iCalendar produit par exportIcs
 * @param {string} outputPath chemin du fichier .ics à écrire
 * @param {{force?: boolean}} [options]
 * @returns {{written: string|null, anomalies: object[]}}
 */
function writeIcsFile(content, outputPath, options = {}) {
  const target = path.resolve(outputPath);
  const result = writeFileSafely(target, content, { force: options.force, ensureDir: true });
  return { written: result.written, anomalies: result.anomaly ? [result.anomaly] : [] };
}

module.exports = {
  groupInterventions,
  slotToIcsDateTime,
  escapeIcsText,
  foldLine,
  buildEvents,
  buildCalendar,
  exportIcs,
  writeIcsFile,
};