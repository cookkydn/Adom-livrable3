"use strict";

// ============================================================================
// Constantes et utilitaires partagés des modules iCalendar (EF6 et EF7),
// dates iCalendar, semaines ISO 8601, créneaux PLA et règles de récurrence.
// ============================================================================

const fs = require("node:fs");
const path = require("node:path");

// ----------------------------------------------------------------------------
// 1. Constantes et utilitaires communs
// ----------------------------------------------------------------------------

const SLOT_MINUTES = 30; // un créneau PLA dure une demi-heure
const SLOTS_PER_DAY = 48;
const DAY_COUNT = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const EMPTY_CELL = "vide";
const CRLF = "\r\n"; // fin de ligne imposée par les formats PLA et iCalendar

const DEFAULT_FROM_WEEK = 1;
const DEFAULT_TO_WEEK = 52;
const MAX_WEEK = 53;

/**
 * Crée une anomalie au même format que src/pla.js.
 * @param {"error"|"warning"} severity
 * @param {string} file
 * @param {string} message
 * @param {number} [line]
 */
function makeAnomaly(severity, file, message, line) {
  return { severity, file, message, line };
}

/**
 * Écrit un fichier texte en UTF-8 sans écraser un fichier existant (sauf si force).
 * @param {string} filePath
 * @param {string} content
 * @param {{force?: boolean, ensureDir?: boolean}} [options]
 * @returns {{written: string|null, anomaly: Object|null}}
 */
function writeFileSafely(filePath, content, options = {}) {
  if (fs.existsSync(filePath) && !options.force) {
    return {
      written: null,
      anomaly: makeAnomaly("error", filePath, "file already exists (use --force to overwrite)"),
    };
  }
  try {
    if (options.ensureDir) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    }
    fs.writeFileSync(filePath, content, "utf8");
  } catch (error) {
    return {
      written: null,
      anomaly: makeAnomaly("error", filePath, `cannot write file: ${error.message}`),
    };
  }
  return { written: filePath, anomaly: null };
}

// ----------------------------------------------------------------------------
// 2. Dates et heures
// ----------------------------------------------------------------------------

// Date-heure iCalendar : AAAAMMJJ "T" HHMMSS, suivie d'un "Z" si l'heure est en UTC.
const DATE_TIME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/;
// Date seule (événement "journée entière") : AAAAMMJJ.
const DATE_ONLY_RE = /^\d{8}$/;

// Sert à convertir une heure UTC en heure française (été comme hiver).
const PARIS_FORMAT = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Paris",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/**
 * Lit la valeur d'une propriété DTSTART ou DTEND.
 * Une heure UTC (suffixe Z) est convertie en heure française (CDC, annexe EF7).
 * @param {{params: Object, value: string}} property
 * @returns {{allDay: true}|{allDay: false, year: number, month: number, day: number, hour: number, minute: number}|null}
 */
function parseIcsDateTime(property) {
  const value = property.value.trim();

  if (property.params.VALUE === "DATE" || DATE_ONLY_RE.test(value)) {
    return { allDay: true };
  }

  const match = DATE_TIME_RE.exec(value);
  if (!match) {
    return null;
  }

  const [, year, month, day, hour, minute, , utc] = match.map((part, index) =>
    index >= 1 && index <= 6 ? Number(part) : part,
  );

  if (utc !== "Z") {
    return { allDay: false, year, month, day, hour, minute };
  }

  // Heure UTC : on demande à Intl l'heure correspondante à Paris.
  const instant = new Date(Date.UTC(year, month - 1, day, hour, minute));
  const parts = {};
  for (const part of PARIS_FORMAT.formatToParts(instant)) {
    parts[part.type] = part.value;
  }

  return {
    allDay: false,
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

// ----------------------------------------------------------------------------
// 3. Semaines ISO et créneaux PLA
// ----------------------------------------------------------------------------

/**
 * Calcule la semaine ISO 8601 d'une date et son jour (0 = lundi ... 6 = dimanche).
 * Une semaine appartient à l'année de son jeudi : le 1er janvier 2027 (vendredi)
 * est donc en semaine 53 de 2026.
 * @param {number} year
 * @param {number} month 1 à 12
 * @param {number} day 1 à 31
 * @returns {{weekYear: number, week: number, day: number}}
 */
function isoWeek(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  const dayIndex = (date.getUTCDay() + 6) % 7; // getUTCDay : 0 = dimanche

  // Jeudi de la même semaine : il donne l'année ISO.
  const thursday = new Date(date);
  thursday.setUTCDate(date.getUTCDate() - dayIndex + 3);
  const weekYear = thursday.getUTCFullYear();

  // Le 4 janvier est toujours en semaine 1 : on part du jeudi de cette semaine.
  const firstThursday = new Date(Date.UTC(weekYear, 0, 4));
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3);

  const week = 1 + Math.round((thursday - firstThursday) / (7 * DAY_MS));
  return { weekYear, week, day: dayIndex };
}

/**
 * Inverse de isoWeek() : donne la date d'un jour d'une semaine ISO.
 * Le 4 janvier est toujours en semaine 1 : on part du lundi de cette semaine,
 * puis on avance de (semaine - 1) x 7 + jour jours. Par exemple, la semaine 21
 * de 2026 commence le lundi 18/05/2026 (CDC, annexe C).
 * @param {number} year Année ISO de la semaine.
 * @param {number} week 1 à 53
 * @param {number} day 0 = lundi ... 6 = dimanche
 * @returns {{year: number, month: number, day: number}}
 */
function isoWeekToDate(year, week, day) {
  const january4 = new Date(Date.UTC(year, 0, 4));
  const mondayOfWeek1 = january4.getTime() - ((january4.getUTCDay() + 6) % 7) * DAY_MS;
  const date = new Date(mondayOfWeek1 + ((week - 1) * 7 + day) * DAY_MS);

  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

/**
 * Convertit une date-heure lue par parseIcsDateTime() en créneau PLA.
 * Une heure qui ne tombe pas sur une demi-heure est arrondie : vers le bas pour
 * un début, vers le haut pour une fin, afin que l'intervention soit couverte
 * en entier. Une fin à minuit donne le créneau 48 ("fin de journée").
 * @param {{year: number, month: number, day: number, hour: number, minute: number}} dateTime
 * @param {"start"|"end"} mode
 * @returns {{weekYear: number, week: number, day: number, slot: number, rounded: boolean}}
 */
function toSlot(dateTime, mode) {
  const exact = (dateTime.hour * 60 + dateTime.minute) / SLOT_MINUTES;
  const slot = mode === "end" ? Math.ceil(exact) : Math.floor(exact);

  return {
    ...isoWeek(dateTime.year, dateTime.month, dateTime.day),
    slot,
    rounded: !Number.isInteger(exact),
  };
}

// ----------------------------------------------------------------------------
// 4. Récurrence et développement des événements
// ----------------------------------------------------------------------------

// Garde-fou : nombre maximal de semaines parcourues pour une répétition sans fin.
const MAX_WEEKS = 600;
// Codes des jours dans BYDAY (RFC 5545), dans l'ordre des colonnes PLA.
const BYDAY_INDEX = { MO: 0, TU: 1, WE: 2, TH: 3, FR: 4, SA: 5, SU: 6 };

/**
 * Découpe une règle de répétition, ex. "FREQ=WEEKLY;COUNT=3".
 * @param {string} value
 * @returns {Object<string, string>}
 */
function parseRrule(value) {
  const rule = {};
  for (const part of value.split(";")) {
    const [key, val] = part.split("=");
    rule[key.toUpperCase()] = val;
  }
  return rule;
}

/**
 * Liste les dates d'une répétition hebdomadaire (COUNT, UNTIL, BYDAY, INTERVAL).
 * Les dates sont manipulées en UTC uniquement comme un calendrier, pour éviter
 * tout décalage lié aux changements d'heure.
 * @param {{year: number, month: number, day: number}} start Première occurrence.
 * @param {Object<string, string>} rule
 * @param {{year: number}} options
 * @returns {{year: number, month: number, day: number}[]}
 */
function expandWeekly(start, rule, options) {
  const interval = Number(rule.INTERVAL || 1);
  const count = rule.COUNT ? Number(rule.COUNT) : Infinity;
  // UNTIL est inclus ; seule sa partie date (AAAAMMJJ) nous intéresse.
  const untilUtc = rule.UNTIL
    ? Date.UTC(Number(rule.UNTIL.slice(0, 4)), Number(rule.UNTIL.slice(4, 6)) - 1, Number(rule.UNTIL.slice(6, 8)))
    : Infinity;

  const startUtc = Date.UTC(start.year, start.month - 1, start.day);
  const startDay = (new Date(startUtc).getUTCDay() + 6) % 7;
  const mondayUtc = startUtc - startDay * DAY_MS;
  const days = rule.BYDAY
    ? rule.BYDAY.split(",")
        .map((code) => BYDAY_INDEX[code.slice(-2).toUpperCase()])
        .filter((day) => day !== undefined)
        .sort((a, b) => a - b)
    : [startDay];

  const dates = [];
  for (let weekIndex = 0; weekIndex < MAX_WEEKS; weekIndex += interval) {
    for (const day of days) {
      const utc = mondayUtc + (weekIndex * 7 + day) * DAY_MS;
      if (utc < startUtc) {
        continue; // un jour de BYDAY situé avant la première occurrence
      }
      const date = new Date(utc);
      const current = { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
      // On s'arrête à COUNT, à UNTIL, ou une fois l'année demandée dépassée.
      if (dates.length >= count || utc > untilUtc || isoWeek(current.year, current.month, current.day).weekYear > options.year) {
        return dates;
      }
      dates.push(current);
    }
  }
  return dates;
}

/**
 * Développe un événement en occurrences : une par jour où il a lieu, dans
 * l'année et la plage de semaines demandées (options --year, --from, --to).
 * Les événements que le CDC demande d'écarter sont signalés par un avertissement.
 * @param {Object} event
 * @param {{year: number, fromWeek: number, toWeek: number}} options
 * @param {string} filePath Utilisé dans les anomalies.
 * @returns {{occurrences: Object[], rounded: boolean, ignored: boolean, anomalies: Object[]}}
 */
function expandEvent(event, options, filePath) {
  const props = event.properties;
  const ignore = (message) => ({
    occurrences: [],
    rounded: false,
    ignored: true,
    anomalies: [makeAnomaly("warning", filePath, message, event.line)],
  });

  if (props.STATUS && props.STATUS.value.toUpperCase() === "CANCELLED") {
    return ignore("cancelled event ignored");
  }
  if (!props.DTSTART || !props.DTEND) {
    return ignore("event without DTSTART or DTEND ignored");
  }

  const start = parseIcsDateTime(props.DTSTART);
  const end = parseIcsDateTime(props.DTEND);
  if (start === null || end === null) {
    return ignore("unreadable date, event ignored");
  }
  if (start.allDay || end.allDay) {
    return ignore("all-day event ignored");
  }

  const startSlot = toSlot(start, "start");
  const endSlot = toSlot(end, "end");

  // Un fichier PLA découpe les jours : l'événement doit finir le même jour,
  // ou exactement à minuit le lendemain (créneau 48).
  const daysBetween =
    (Date.UTC(end.year, end.month - 1, end.day) - Date.UTC(start.year, start.month - 1, start.day)) / DAY_MS;
  let lastSlot;
  if (daysBetween === 0) {
    lastSlot = endSlot.slot;
  } else if (daysBetween === 1 && endSlot.slot === 0) {
    lastSlot = SLOTS_PER_DAY;
  } else {
    return ignore("event spanning several days ignored");
  }
  if (lastSlot <= startSlot.slot) {
    return ignore("event without duration ignored");
  }

  let dates = [start];
  if (props.RRULE) {
    const rule = parseRrule(props.RRULE.value);
    if ((rule.FREQ || "").toUpperCase() !== "WEEKLY") {
      return ignore(`non-weekly recurrence ignored (FREQ=${rule.FREQ})`);
    }
    dates = expandWeekly(start, rule, options);
  }

  const occurrences = [];
  for (const date of dates) {
    const { weekYear, week, day } = isoWeek(date.year, date.month, date.day);
    if (weekYear !== options.year || week < options.fromWeek || week > options.toWeek) {
      continue;
    }
    occurrences.push({
      week,
      day,
      startSlot: startSlot.slot,
      endSlot: lastSlot,
      summary: props.SUMMARY ? props.SUMMARY.value : "",
      location: props.LOCATION ? props.LOCATION.value : "",
    });
  }

  return {
    occurrences,
    rounded: startSlot.rounded || endSlot.rounded,
    ignored: false,
    anomalies: [],
  };
}

module.exports = {
  SLOT_MINUTES,
  SLOTS_PER_DAY,
  DAY_COUNT,
  DAY_MS,
  EMPTY_CELL,
  CRLF,
  DEFAULT_FROM_WEEK,
  DEFAULT_TO_WEEK,
  MAX_WEEK,
  makeAnomaly,
  writeFileSafely,
  parseIcsDateTime,
  isoWeek,
  isoWeekToDate,
  toSlot,
  parseRrule,
  expandEvent,
};