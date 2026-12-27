"use strict";

// ============================================================================
// Façade publique des fonctionnalités EF6 et EF7 (échange iCalendar).
// L'implémentation est découpée dans src/ical/.
// ============================================================================

const time = require("./ical/time");
const icalImport = require("./ical/import");
const icalExport = require("./ical/export");

module.exports = {
  unfoldLines: icalImport.unfoldLines,
  parseProperty: icalImport.parseProperty,
  parseIcsContent: icalImport.parseIcsContent,
  parseIcsFile: icalImport.parseIcsFile,
  parseIcsDateTime: time.parseIcsDateTime,
  isoWeek: time.isoWeek,
  isoWeekToDate: time.isoWeekToDate,
  toSlot: time.toSlot,
  parseRrule: time.parseRrule,
  expandEvent: time.expandEvent,
  makeUnavailableCell: icalImport.makeUnavailableCell,
  buildWeekGrids: icalImport.buildWeekGrids,
  groupPeriods: icalImport.groupPeriods,
  renderPla: icalImport.renderPla,
  plaFileName: icalImport.plaFileName,
  importIcs: icalImport.importIcs,
  writePlaFiles: icalImport.writePlaFiles,
  groupInterventions: icalExport.groupInterventions,
  slotToIcsDateTime: icalExport.slotToIcsDateTime,
  escapeIcsText: icalExport.escapeIcsText,
  foldLine: icalExport.foldLine,
  buildEvents: icalExport.buildEvents,
  buildCalendar: icalExport.buildCalendar,
  exportIcs: icalExport.exportIcs,
  writeIcsFile: icalExport.writeIcsFile,
  indexHomes: icalImport.indexHomes,
  matchHome: icalImport.matchHome,
  loadHomes: icalImport.loadHomes,
  verifyImport: icalImport.verifyImport,
};