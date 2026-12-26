"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { performance } = require("node:perf_hooks");
const { detectConflicts } = require("../src/conflict");

test("ENF4 • EF3 traite 104 fichiers sur 52 semaines en moins de 5 s", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adom-perf-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = path.join(__dirname, "..", "data_SujetA");
  const home = fs.readFileSync(path.join(data, "planningDom", "S20_Dom_Alberti.pla"));
  const worker = fs.readFileSync(path.join(data, "planningInterv", "S20_Int_Gross.pla"), "utf8");

  // Un rendez-vous absent côté intervenant par semaine permet de vérifier
  // que la détection visite effectivement toute la plage, sans doublon C4.
  const modified = worker.replace(/^M\. Alberti \([^;]+\);/m, "vide;");
  assert.notEqual(modified, worker);
  for (let week = 1; week <= 52; week++) {
    fs.writeFileSync(path.join(dir, 'S' + week + '_Dom_Alberti.pla'), home);
    fs.writeFileSync(path.join(dir, 'S' + week + '_Int_Gross.pla'), modified);
  }

  // Chronométrer la lecture et l’analyse EF3 sans la fabrication du jeu.
  const start = performance.now();
  const r = detectConflicts({ paths: [dir], from: 1, to: 52 });
  const ms = performance.now() - start;
  t.diagnostic("EF3 • 104 PLA / 52 semaines en " + (ms / 1000).toFixed(3) + " s");
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.invalidFiles, []);
  assert.deepEqual(r.summary.parType, { C1: 52, C2: 0, C3: 0, C4: 0 });
  assert.deepEqual(r.conflicts.map(c => c.week), Array.from({ length: 52 }, (_, i) => i + 1));
  assert.ok(ms < 5000, "Temps EF3 en ms : " + ms);
});
