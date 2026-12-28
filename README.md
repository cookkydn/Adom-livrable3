# Adom (v1.0.0)

Logiciel en ligne de commande de traitement des plannings d'intervention (format PlanInfo `.pla`) de l'association **Adom** (Tiloint), développé dans le cadre du cours **GL02 (UTT, Automne 2026 - Sujet A)**.

- **Version :** `1.0.0` (maintenance et évolution à partir de la base `v0.1.0`)
- **Licence :** **MIT** (voir [`LICENCE`](LICENCE))
- **Auteurs :** équipe **WhiteRock** (Livrable 3) à partir du code initial de l'équipe **Hadès** (Livrable 2)
- **Fonctionnement :** 100 % hors ligne une fois les dépendances installées (ENF7)

## Prérequis et environnement

| Composant | Version requise / utilisée |
| --- | --- |
| Application Adom | `1.0.0` (tag de départ `v0.1.0`, tag final `v1.0.0`) |
| Node.js | `>= 18` (testé sur Node.js `22 LTS`) |
| npm | `>= 9` |
| `@caporal/core` | `^2.0.7` (parseur CLI) |
| `vega` | `^5.33.1` (rendu graphique SVG) |
| `vega-lite` | `^5.23.0` (spécification graphique EF4/EF5) |
| Tests automatisés | `node:test` natif (aucune dépendance externe) |

## Installation pas à pas

```bash
git clone https://github.com/cookkydn/Adom-livrable3.git
cd Adom-livrable3
npm install
```

Vérifier l'installation et la version :

```bash
node src/cli.js --version
node src/cli.js --help
```

## Commandes principales (EF1 à EF7)

Les commandes s'exécutent via `node src/cli.js <commande>` ou `npm start -- <commande>` (sans argument, l'aide s'affiche).

```bash
# EF1 - Valider des fichiers ou dossiers PLA (sans les modifier)
node src/cli.js validate data_SujetA
node src/cli.js validate data_SujetA --strict

# EF2 - Consulter le planning d'un bénéficiaire ou d'un intervenant
node src/cli.js show data_SujetA --client "M. Alberti" --week 20 --format list
node src/cli.js show data_SujetA --worker "C. Gross" --week 20 --day lundi --full

# EF3 - Détecter les conflits (C1 à C4) entre plannings
node src/cli.js conflicts data_SujetA --from 1 --to 52
node src/cli.js conflicts data_SujetA --week 20 --output rapport_conflits.txt

# EF4 - Graphique SVG du nombre d'interventions par semaine
node src/cli.js graphsem domicile NULL --dir data_SujetA --client "M. Alberti" --from 1 --to 52 --output alberti.svg --force
node src/cli.js graphsem intervenant NULL --dir data_SujetA --worker "C. Gross" --from 1 --to 52 --output gross.svg --force

# EF5 - Graphique SVG du nombre d'intervenants distincts par jour
node src/cli.js graphdist "M. Alberti" 20 --dir data_SujetA --output alberti_s20.svg --force

# EF6 - Exporter un planning vers un fichier iCalendar (.ics)
node src/cli.js export-ics data_SujetA --worker "C. Gross" --year 2026 --output exports/gross.ics

# EF7 - Importer un agenda iCalendar (.ics) en fichiers PLA avec vérification de conflits
node src/cli.js import-ics test/data/champs.ics --worker "M. Champs -- Infirmière" --year 2026 --output import_pla --verify data_SujetA
```

Raccourci pour valider le jeu de données fourni :

```bash
npm run validate:data
```

## Vérification et tests

```bash
npm run check   # vérifie la syntaxe JavaScript des fichiers src/ et test/
npm test        # lance toute la suite de tests unitaires et de performance (node:test)
```

Les tests s'appuient sur le jeu de données de référence `data_SujetA/` (3 plannings de domicile pour M. Alberti dans `planningDom/` et 3 plannings d'intervenant pour C. Gross dans `planningInterv/`).

## Documentation et Wiki

- **Wiki GitHub :** [Accueil du Wiki](https://github.com/cookkydn/Adom-livrable3/wiki)
  - [Guide de démarrage utilisateur](https://github.com/cookkydn/Adom-livrable3/wiki/Guide-utilisateur) : prise en main rapide et exemples de commandes.
  - [Guide développeur et maintenance](https://github.com/cookkydn/Adom-livrable3/wiki/Guide-developpeur) : architecture du code, modèle interne, tests et pistes d'évolution à moyen terme.
  - **Plan de test et résultats de recette :** lien public accessible depuis le Wiki GitHub.
- **Documentation dans le dépôt :**
  - [`docs/README.md`](docs/README.md) : référence complète des commandes et options.
  - [`docs/PROBLEMES_CDC.md`](docs/PROBLEMES_CDC.md) : ambiguïtés du cahier des charges et décisions techniques.
  - [`CONTRIBUTING.md`](CONTRIBUTING.md) : guide de contribution au projet.

## Arborescence du dépôt

```text
Adom-livrable3/
├── package.json
├── LICENCE
├── README.md
├── CONTRIBUTING.md
├── Cahier des charges.pdf
├── data_SujetA/
│   ├── planningDom/
│   └── planningInterv/
├── docs/
│   ├── README.md
│   ├── PROBLEMES_CDC.md
│   └── exemples_graphiques/
├── src/
│   ├── cli.js
│   ├── pla.js
│   ├── consult.js
│   ├── conflict.js
│   ├── graph.js
│   ├── ical.js
│   └── ical/
│       ├── time.js
│       ├── import.js
│       └── export.js
└── test/
    ├── data/
    │   ├── champs.ics
    │   └── sample.ics
    ├── cli.test.js
    ├── conflict.test.js
    ├── consult.test.js
    ├── graph.test.js
    ├── ical.test.js
    ├── perf.test.js
    └── pla.test.js
```

## Auteurs

- **Maintenance et évolution (Phase C / Livrable 3) - Équipe WhiteRock :**
  - BAH Alhadji
  - BENSABEUR Mohamed-Hichem
  - KRIMI Malek
  - NICOLAS Elouann
- **Implémentation initiale (Phase B / Livrable 2) :** Équipe **Hadès**

## Licence

Ce projet est distribué sous **licence MIT**. Vous pouvez utiliser, copier, modifier et redistribuer le code source librement, sous réserve de conserver la mention de copyright et le texte de la licence disponibles dans le fichier [`LICENCE`](LICENCE).
