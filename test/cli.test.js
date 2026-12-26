"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { version } = require("../package.json");

// Exécuter le vrai point d'entrée, sans shell, depuis la racine du projet.
function cli(...args) {
  const result = spawnSync(process.execPath, ["src/cli.js", ...args], {
    cwd: path.join(__dirname, ".."), encoding: "utf8", timeout: 15000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  result.stdout = require("node:util").stripVTControlCharacters(result.stdout); return result;
}

test("CLI • --help présente l’usage et les options globales", () => {
  const r = cli("--help");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /usage\s+.*adom/i);
  assert.match(r.stdout, /--help/);
  assert.match(r.stdout, /--version/);
});

test("CLI • --version correspond à package.json", () => {
  const r = cli("--version");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), version);
});

test("CLI • validate accepte les six fichiers malgré un avertissement", () => {
  const r = cli("validate", "data_SujetA");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Summary: 6 file\(s\), 5 OK, 1 with warnings, 0 with errors/);
});

test("CLI • un chemin absent est signalé sur stderr avec le code 1", () => {
  const r = cli("validate", "data_SujetA/absent-test-cli.pla");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /absent-test-cli\.pla.*(?:ENOENT|not found|cannot access)/i);
});
