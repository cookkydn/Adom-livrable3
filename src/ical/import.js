"use strict";

// ============================================================================
// Import iCalendar vers fichiers PLA (EF7) et vérification --verify (EF3).
// ============================================================================

const fs = require("node:fs");
const path = require("node:path");
const { validatePaths, normalizeName } = require("../pla");
const {
  SLOTS_PER_DAY,
  DAY_COUNT,
  EMPTY_CELL,
  CRLF,
  DEFAULT_FROM_WEEK,
  DEFAULT_TO_WEEK,
  MAX_WEEK,
  makeAnomaly,
  writeFileSafely,
  expandEvent,
} = require("./time");

// ----------------------------------------------------------------------------
// 1. Lecture des lignes et analyse iCalendar (RFC 5545)
// ----------------------------------------------------------------------------

/**
 * Découpe le texte en lignes et recolle les lignes "repliées".
 * La RFC 5545 (§3.1) coupe les lignes trop longues : la suite commence par un
 * espace ou une tabulation. On garde le numéro de la ligne d'origine pour que
 * les messages d'erreur indiquent la bonne ligne (ENF5).
 * @param {string} content
 * @returns {{text: string, number: number}[]}
 */
function unfoldLines(content) {
  const lines = [];

  content.split(/\r?\n/).forEach((raw, index) => {
    const isContinuation = raw.startsWith(" ") || raw.startsWith("\t");
    if (isContinuation && lines.length > 0) {
      lines[lines.length - 1].text += raw.slice(1);
    } else if (raw.trim() !== "") {
      lines.push({ text: raw, number: index + 1 });
    }
  });

  return lines;
}

/**
 * Découpe une ligne en nom, paramètres et valeur.
 * On coupe au premier ":" car la valeur peut elle-même contenir des ":"
 * (ex. une heure dans une description).
 * @param {string} text
 * @returns {{name: string, params: Object<string, string>, value: string}|null}
 */
function parseProperty(text) {
  const colonIndex = text.indexOf(":");
  if (colonIndex === -1) {
    return null;
  }

  const head = text.slice(0, colonIndex).split(";");
  const params = {};
  for (const param of head.slice(1)) {
    const [key, value] = param.split("=");
    params[key.toUpperCase()] = value;
  }

  return {
    name: head[0].toUpperCase(),
    params,
    value: text.slice(colonIndex + 1),
  };
}

/**
 * Analyse le texte d'un fichier iCalendar.
 * Ne lève jamais d'exception : les problèmes sont renvoyés dans "anomalies".
 * @param {string} content Texte du fichier.
 * @param {string} filePath Chemin du fichier, utilisé dans les anomalies.
 * @returns {{events: Object[], anomalies: Object[]}}
 */
function parseIcsContent(content, filePath) {
  const anomalies = [];
  const events = [];

  // Le BOM UTF-8 (caractère invisible en début de fichier) est ignoré.
  if (content.charCodeAt(0) === 0xfeff) {
    content = content.slice(1);
  }

  const lines = unfoldLines(content);

  // Exigé par EF7 : un fichier sans BEGIN:VCALENDAR n'est pas un iCalendar.
  if (!lines.some((line) => line.text === "BEGIN:VCALENDAR")) {
    anomalies.push(makeAnomaly("error", filePath, "BEGIN:VCALENDAR not found: not an iCalendar file"));
    return { events, anomalies };
  }

  let current = null; // événement en cours de lecture, null hors d'un VEVENT

  for (const line of lines) {
    if (line.text === "BEGIN:VEVENT") {
      current = { line: line.number, properties: {} };
    } else if (line.text === "END:VEVENT") {
      if (current !== null) {
        events.push(current);
      }
      current = null;
    } else if (current !== null) {
      const property = parseProperty(line.text);
      if (property === null) {
        anomalies.push(makeAnomaly("warning", filePath, `unreadable line ignored: "${line.text}"`, line.number));
      } else {
        current.properties[property.name] = property;
      }
    }
  }

  // Un VEVENT ouvert mais jamais fermé : on le signale sans le garder.
  if (current !== null) {
    anomalies.push(makeAnomaly("warning", filePath, "event without END:VEVENT ignored", current.line));
  }

  // Exigé par EF7 : aucun événement → simple avertissement.
  if (events.length === 0) {
    anomalies.push(makeAnomaly("warning", filePath, "no VEVENT found"));
  }

  return { events, anomalies };
}

/**
 * Lit un fichier iCalendar sur le disque, puis l'analyse.
 * @param {string} filePath
 * @returns {{events: Object[], anomalies: Object[]}}
 */
function parseIcsFile(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    return {
      events: [],
      anomalies: [makeAnomaly("error", filePath, `cannot read file: ${error.message}`)],
    };
  }
  return parseIcsContent(content, filePath);
}

// ----------------------------------------------------------------------------
// 2. Grilles hebdomadaires et reconnaissance des domiciles
// ----------------------------------------------------------------------------

// Noms des jours pour les messages (en anglais, ENF5).
const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
// Caractères autorisés dans un mot de la grammaire ABNF (lettres, chiffres, ' - .).
const FORBIDDEN_CHARS_RE = /[^\p{L}\p{N}'.-]+/gu;

/**
 * Fabrique une cellule "Indisponible (...)" à partir du SUMMARY d'un événement.
 * Les caractères interdits par la grammaire (":", "(", ";", ","...) sont
 * remplacés par des espaces, sinon le fichier PLA produit serait invalide.
 * @param {string} summary
 * @returns {string}
 */
function makeUnavailableCell(summary) {
  const cleaned = summary.replace(FORBIDDEN_CHARS_RE, " ").trim().replace(/\s+/g, " ");
  return `Indisponible (${cleaned || "Agenda"})`;
}

/**
 * Prépare la liste des domiciles connus (plannings "home" lus par EF1), pour
 * reconnaître un bénéficiaire dans un événement importé (option --verify).
 * Une même personne peut avoir plusieurs fichiers : elle n'est gardée qu'une fois.
 * @param {Object[]} plannings Plannings produits par EF1.
 * @returns {{normalized: string, address: string, cell: string}[]}
 */
function indexHomes(plannings) {
  const homes = new Map();
  for (const planning of plannings) {
    if (!planning || planning.type !== "home" || !planning.person) {
      continue;
    }
    const { normalized, civility, name, address } = planning.person;
    if (homes.has(normalized)) {
      continue;
    }
    const title = civility === "M" ? "M." : civility;
    homes.set(normalized, {
      normalized,
      address: normalizeName(address),
      // Cellule d'intervenant "Bénéficiaire (Adresse)" de la grammaire du CDC.
      cell: `${title} ${name} (${address})`,
    });
  }
  return [...homes.values()];
}

/**
 * Indique si un texte normalisé contient une suite de mots entiers.
 * Ex. "soins m jeannot" contient "m jeannot", mais "m jeannotte" ne le contient pas.
 * @param {string} text
 * @param {string} words
 * @returns {boolean}
 */
function containsWords(text, words) {
  return words !== "" && ` ${text} `.includes(` ${words} `);
}

/**
 * Cherche le domicile connu désigné par un événement : son nom dans SUMMARY,
 * ou son adresse dans LOCATION (comparaison normalisée, mots entiers).
 * @param {{summary: string, location: string}} occurrence
 * @param {{normalized: string, address: string, cell: string}[]} homes
 * @returns {{normalized: string, address: string, cell: string}|null}
 */
function matchHome(occurrence, homes) {
  const summary = normalizeName(occurrence.summary || "");
  const location = normalizeName(occurrence.location || "");
  return homes.find((home) =>
    containsWords(summary, home.normalized) || containsWords(location, home.address)) || null;
}

/**
 * Formate un créneau pour les messages, ex. 13 -> "06h30".
 * @param {number} slot
 * @returns {string}
 */
function formatSlot(slot) {
  const hours = String(Math.floor(slot / 2)).padStart(2, "0");
  return `${hours}h${slot % 2 === 0 ? "00" : "30"}`;
}

/**
 * Crée une grille 48 x 7 entièrement vide.
 * @returns {string[][]}
 */
function emptyGrid() {
  return Array.from({ length: SLOTS_PER_DAY }, () => new Array(DAY_COUNT).fill(EMPTY_CELL));
}

/**
 * Remplit une grille 48 x 7 par semaine à partir des occurrences.
 * Si deux événements tombent sur le même créneau, le premier est gardé et un
 * avertissement est émis (CDC, EF7), une seule fois par occurrence.
 * @param {Object[]} occurrences Occurrences produites par expandEvent().
 * @param {string} filePath Utilisé dans les anomalies.
 * @param {{normalized: string, address: string, cell: string}[]} [homes] Domiciles connus (--verify).
 * @returns {{grids: Map<number, string[][]>, anomalies: Object[]}}
 */
function buildWeekGrids(occurrences, filePath, homes = []) {
  const grids = new Map();
  const anomalies = [];

  for (const occurrence of occurrences) {
    if (!grids.has(occurrence.week)) {
      grids.set(occurrence.week, emptyGrid());
    }
    const grid = grids.get(occurrence.week);
    // Bénéficiaire reconnu (--verify) : vraie cellule d'intervention ; sinon Indisponible.
    const home = matchHome(occurrence, homes);
    const cell = home ? home.cell : makeUnavailableCell(occurrence.summary);
    let conflictSlot = null;

    for (let slot = occurrence.startSlot; slot < occurrence.endSlot; slot += 1) {
      if (grid[slot][occurrence.day] === EMPTY_CELL) {
        grid[slot][occurrence.day] = cell;
      } else if (conflictSlot === null) {
        conflictSlot = slot;
      }
    }

    if (conflictSlot !== null) {
      anomalies.push(makeAnomaly(
        "warning",
        filePath,
        `two events on the same slot (week ${occurrence.week}, ${DAY_NAMES[occurrence.day]} ` +
          `${formatSlot(conflictSlot)}): first one kept, "${occurrence.summary}" ignored on this slot`,
      ));
    }
  }

  return { grids, anomalies };
}

// ----------------------------------------------------------------------------
// 3. Génération des fichiers PLA
// ----------------------------------------------------------------------------

const DAYS_LINE = "lundi;mardi;mercredi;jeudi;vendredi;samedi;dimanche";

/**
 * Regroupe les semaines consécutives de grilles identiques en périodes
 * (CDC, EF7 : un fichier PLA par période de semaines identiques).
 * Une semaine sans événement reçoit une grille vide, pour couvrir toute la plage.
 * @param {Map<number, string[][]>} grids Grilles produites par buildWeekGrids().
 * @param {number} fromWeek
 * @param {number} toWeek
 * @returns {{firstWeek: number, lastWeek: number, grid: string[][]}[]}
 */
function groupPeriods(grids, fromWeek, toWeek) {
  const periods = [];

  for (let week = fromWeek; week <= toWeek; week += 1) {
    const grid = grids.get(week) ?? emptyGrid();
    const previous = periods[periods.length - 1];

    // Deux grilles sont identiques si leur texte l'est.
    if (previous && JSON.stringify(previous.grid) === JSON.stringify(grid)) {
      previous.lastWeek = week;
    } else {
      periods.push({ firstWeek: week, lastWeek: week, grid });
    }
  }

  return periods;
}

/**
 * Écrit le texte d'un fichier PLA d'intervenant (grammaire "fichier-int" du CDC).
 * @param {string} worker Intervenant au format "Nom -- Fonction".
 * @param {string[][]} grid Grille 48 x 7.
 * @returns {string}
 */
function renderPla(worker, grid) {
  const lines = [
    `### ${worker}`,
    DAYS_LINE,
    ...grid.map((row) => row.map((cell) => `${cell};`).join("")),
  ];
  return lines.join(CRLF) + CRLF;
}

/**
 * Construit le nom d'un fichier PLA d'intervenant, ex. "S1_19_Int_Champs.pla".
 * On garde le dernier mot du nom, sans accents ni caractères spéciaux, comme
 * dans le jeu de données (S20_Int_Gross.pla pour "C. Gross").
 * @param {string} worker Intervenant au format "Nom -- Fonction".
 * @param {number} firstWeek
 * @param {number} lastWeek
 * @returns {string}
 */
function plaFileName(worker, firstWeek, lastWeek) {
  const name = worker.split(" -- ")[0].trim();
  const lastWord = name.split(/\s+/).pop() || "";
  const slug =
    lastWord.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]/g, "") || "Inconnu";
  const weeks = firstWeek === lastWeek ? `S${firstWeek}` : `S${firstWeek}_${lastWeek}`;
  return `${weeks}_Int_${slug}.pla`;
}

// ----------------------------------------------------------------------------
// 4. Orchestration de l'import et écriture disque (EF7)
// ----------------------------------------------------------------------------

// Intervenant attendu par --worker : "Nom -- Fonction" (CDC, EF7).
const WORKER_RE = /^\S.* -- \S.*$/;

/**
 * Importe un fichier iCalendar : calcule les fichiers PLA à produire et le
 * rapport d'import, sans rien écrire sur le disque (voir writePlaFiles()).
 * @param {string} icsPath Fichier .ics à importer.
 * @param {{worker: string, year: number, fromWeek?: number, toWeek?: number, homes?: Object[]}} options
 *   homes : domiciles connus préparés par indexHomes() (option --verify).
 */
function importIcs(icsPath, options) {
  const anomalies = [];
  const report = { read: 0, retained: 0, ignored: 0, rounded: 0 };
  const fromWeek = options.fromWeek ?? DEFAULT_FROM_WEEK;
  const toWeek = options.toWeek ?? DEFAULT_TO_WEEK;
  const fail = (message) => ({ files: [], report, anomalies: [makeAnomaly("error", icsPath, message)] });

  // 1. Vérification des options.
  if (!options.worker || !WORKER_RE.test(options.worker)) {
    return fail('invalid worker: expected "Name -- Function", e.g. "M. Champs -- Infirmière"');
  }
  if (!Number.isInteger(options.year)) {
    return fail("invalid year: expected a year such as 2026");
  }
  const validRange =
    Number.isInteger(fromWeek) && Number.isInteger(toWeek) && fromWeek >= 1 && toWeek <= MAX_WEEK && fromWeek <= toWeek;
  if (!validRange) {
    return fail(`invalid week range: expected 1 <= from <= to <= ${MAX_WEEK}`);
  }

  // 2. Lecture du fichier : en cas d'erreur ou sans événement, aucun fichier (EF7).
  const parsed = parseIcsFile(icsPath);
  anomalies.push(...parsed.anomalies);
  if (parsed.events.length === 0 || parsed.anomalies.some((item) => item.severity === "error")) {
    return { files: [], report, anomalies };
  }

  // 3. Développement des événements et rapport d'import.
  const weekOptions = { year: options.year, fromWeek, toWeek };
  const occurrences = [];
  for (const event of parsed.events) {
    report.read += 1;
    const expanded = expandEvent(event, weekOptions, icsPath);
    anomalies.push(...expanded.anomalies);

    if (expanded.occurrences.length === 0) {
      report.ignored += 1; // écarté, ou hors de la plage de semaines
      continue;
    }
    report.retained += 1;
    if (expanded.rounded) {
      report.rounded += 1;
    }
    occurrences.push(...expanded.occurrences);
  }

  if (occurrences.length === 0) {
    anomalies.push(makeAnomaly("warning", icsPath, "no event in the requested weeks: no file written"));
    return { files: [], report, anomalies };
  }

  // 4. Grilles, puis un fichier PLA par période de semaines identiques.
  const built = buildWeekGrids(occurrences, icsPath, options.homes || []);
  anomalies.push(...built.anomalies);

  const files = groupPeriods(built.grids, fromWeek, toWeek).map((period) => ({
    fileName: plaFileName(options.worker, period.firstWeek, period.lastWeek),
    firstWeek: period.firstWeek,
    lastWeek: period.lastWeek,
    content: renderPla(options.worker, period.grid),
  }));

  return { files, report, anomalies };
}

/**
 * Écrit les fichiers PLA produits par importIcs() dans le dossier de sortie.
 * Un fichier existant n'est jamais écrasé sans l'option force.
 * @param {{fileName: string, content: string}[]} files
 * @param {string} outputDir Dossier de sortie (créé s'il n'existe pas).
 * @param {{force?: boolean}} [options]
 * @returns {{written: string[], anomalies: Object[]}}
 */
function writePlaFiles(files, outputDir, options = {}) {
  const written = [];
  const anomalies = [];

  try {
    fs.mkdirSync(outputDir, { recursive: true });
  } catch (error) {
    return { written, anomalies: [makeAnomaly("error", outputDir, `cannot create output directory: ${error.message}`)] };
  }

  for (const file of files) {
    const result = writeFileSafely(path.join(outputDir, file.fileName), file.content, { force: options.force });
    if (result.written !== null) {
      written.push(result.written);
    } else {
      anomalies.push(result.anomaly);
    }
  }

  return { written, anomalies };
}

// ----------------------------------------------------------------------------
// 5. Vérification de compatibilité (--verify, EF7)
// ----------------------------------------------------------------------------

/**
 * Lit les plannings du dossier --verify (EF1) et prépare la liste des
 * domiciles connus, pour reconnaître les bénéficiaires à l'import.
 * Les fichiers contenant une erreur sont ignorés.
 * @param {string[]} verifyPaths Fichiers ou dossiers PLA.
 * @returns {{normalized: string, address: string, cell: string}[]}
 */
function loadHomes(verifyPaths) {
  const report = validatePaths(verifyPaths);
  const plannings = report.files.filter((file) => file.errors === 0).map((file) => file.planning);
  return indexHomes(plannings);
}

/**
 * Vérifie que les plannings PLA importés sont compatibles avec les plannings
 * du dossier --verify, en réutilisant la détection des conflits d'EF3.
 * Ne garde que les conflits de l'intervenant importé.
 * @param {string} outputDir Dossier où les fichiers PLA importés ont été écrits.
 * @param {string[]} verifyPaths Fichiers ou dossiers PLA de référence (--verify).
 * @param {{worker: string, fromWeek?: number, toWeek?: number}} options
 * @returns {{conflicts: Object[], anomalies: Object[]}}
 */
function verifyImport(outputDir, verifyPaths, options) {
  // Chargé ici pour éviter toute dépendance circulaire entre modules.
  const { detectConflicts } = require("../conflict");
  const source = verifyPaths.join(", ");

  // 1. Le dossier de référence doit exister.
  const missing = verifyPaths.filter((item) => !fs.existsSync(item));
  if (missing.length > 0) {
    return {
      conflicts: [],
      anomalies: missing.map((item) => makeAnomaly("error", item, "cannot access verification path")),
    };
  }

  // 2. Détection des conflits (EF3), filtrée sur l'intervenant importé.
  const result = detectConflicts({
    paths: [outputDir, ...verifyPaths],
    worker: options.worker.split(" -- ")[0],
    from: options.fromWeek ?? DEFAULT_FROM_WEEK,
    to: options.toWeek ?? DEFAULT_TO_WEEK,
  });

  // 3. Erreur renvoyée par EF3 (code en anglais, ENF5).
  if (!result.ok) {
    return {
      conflicts: [],
      anomalies: [makeAnomaly("error", source, `verification failed (${result.code})`)],
    };
  }

  // 4. Fichiers invalides : écartés de la vérification, avec un avertissement.
  const anomalies = result.invalidFiles.map((file) =>
    makeAnomaly("warning", file.path, "invalid PLA file ignored by the verification"));

  return { conflicts: result.conflicts, anomalies };
}

module.exports = {
  unfoldLines,
  parseProperty,
  parseIcsContent,
  parseIcsFile,
  makeUnavailableCell,
  indexHomes,
  matchHome,
  buildWeekGrids,
  groupPeriods,
  renderPla,
  plaFileName,
  importIcs,
  writePlaFiles,
  loadHomes,
  verifyImport,
};