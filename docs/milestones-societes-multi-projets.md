# Jalons — Sociétés multi-projets

**RFC :** [`rfc-societes-multi-projets.md`](./rfc-societes-multi-projets.md)

Cinq étapes, à faire dans l'ordre. Chacune doit respecter la Definition of done de [`milestones.md`](./milestones.md) :
- `node --test` passe ;
- aucune dépendance n'est ajoutée ;
- le daemon démarre et s'arrête proprement ;
- la console du navigateur n'affiche aucune erreur.

**Base de départ (2026-12-02).** `npm test` : 192 passent, 3 échouent déjà avant toute modification et 1 est ignoré.
- Les tests `daemon.test.mjs` n° 41 et 44 font des appels réseau, refusés dans le sandbox.
- Le test `societies.test.mjs` « short root » vérifie une marge sous la limite de chemin Windows, sans objet sur macOS.

Ces trois échecs ne bloquent aucun des jalons ci-dessous.

**Ordre :** `S1 → S2 → S3 → S4 → S5`

## Avancement

| Étape | État | Tests |
|---|---|---|
| S1 — Modèle et migration | ✅ clos | `daemon.test.mjs` (stockage, migration), `societies.test.mjs` |
| S2 — Missions multi-projets | ✅ clos | `missions.test.mjs`, `hiring.test.mjs` |
| S3 — Devs par projet | ✅ clos | `missions.test.mjs` |
| S4 — Serveur MCP et retour vers le manager | ✅ clos | `mcp.test.mjs`, `relay.test.mjs`, `transcripts.test.mjs` |
| S5 — Village : bâtiments, place, équipes | ✅ clos | `pixel.spec.ts`, `village.spec.ts`, `ng build` sans avertissement |

### Vérification — 2026-12-02

- `npm test` : 226 tests, dont 222 passent, 1 est ignoré et 3 échouent. Ce sont les 3 échecs de la base de départ, aucun nouveau.
- `ng test` : 72 tests, tous passent.
- Essai de bout en bout sur un vrai daemon, avec un dossier personnel temporaire et un faux `claude` :
  - création d'une société et ajout de deux projets ;
  - mission sur les deux projets ;
  - appels `list_projects`, `hire_dev` et `message_dev` via l'API du MCP ;
  - diff agrégé ;
  - renvoi du manager seul, puis du dernier dev avec le garde-fou regroupé, puis forcé : le dossier de mission est supprimé et la branche reste dans le dépôt.
- Capture de la carte et du panneau dans Chrome sans interface.

**Non vérifié** : un vrai `claude` qui appelle réellement le serveur MCP, et le relais face à de vrais transcripts. La lecture de `turnEnded` est en revanche calée sur des transcripts réels de cette machine.

---

## S1 — Modèle et migration · M

**Livre**
- Le schéma `societies` / `projects` / `missions` / `mission_projects` / `managers`, où `managers` porte un `role`, un `mission_id` et un `project_id`.
- Les tables `project_agents` et `project_skills`.
- La migration de l'ancien schéma, en une transaction :
  - la société par défaut « Mon village » est créée ;
  - les anciennes sociétés deviennent des projets **sous le même id**, ce qui garde le pool sur disque ;
  - les anciens managers deviennent des missions héritées à un seul projet.
- Messages `society:create|rename|remove` et `project:add|remove|move|setAgents|setSkills`.
- `world.mjs` expose `society.projects`, `society.missions`, et pour chaque membre `role`, `missionId` et `projectId`.

**Vérification**
- `tests/store.test.mjs` : une base à l'ancien schéma, migrée, ne perd ni société, ni manager, ni sélection de sous-agents ou de skills.
- Un projet ne peut appartenir qu'à une société (`repo_path UNIQUE`).
- On ne peut pas retirer un projet utilisé par une mission, ni une société qui a des missions.

## S2 — Missions multi-projets · L

**Livre**
- `<racine>/m/<mission8>/` contient un worktree par projet choisi, tous sur la même branche.
- Un `CLAUDE.md` neutre, valable pour le manager comme pour les devs, décrit la mission et ses projets.
- Le pool d'espaces préparés à l'avance est tenu **par projet**. Un espace réservé pour une mission est déplacé avec `git worktree move`, puis sa branche est renommée.
- `manager:hire` exige `projectIds`.
- Le manager démarre à la racine de la mission avec `--append-system-prompt` (rôle de coordinateur), `--mcp-config` et `--allowedTools mcp__village`.
- Le diff, l'arbre et le résumé d'un manager coordinateur agrègent tous les projets de la mission, préfixés par le nom du dossier.

**Vérification**
- `tests/missions.test.mjs` sur deux vrais dépôts temporaires :
  - deux worktrees sur la même branche ;
  - un `CLAUDE.md` qui liste les deux projets ;
  - un diff agrégé dont les chemins sont préfixés.
- Embaucher sans projet est refusé avec un message lisible.

## S3 — Devs par projet · M

**Livre**
- `dev:hire` (`missionId`, `projectId`, `task`) : au plus un dev par projet et par mission. Si le projet manque à la mission, son worktree est ajouté à la volée et le `CLAUDE.md` est réécrit.
- Les sous-agents et skills du **projet** sont installés dans le worktree avant le démarrage.
- `manager:dismiss` accepte `withDevs`.
  - Un dev renvoyé seul laisse le worktree.
  - Quand le dernier membre part, la mission est supprimée, avec les garde-fous regroupés : une seule demande de confirmation liste tous les projets concernés.
- Au réveil (`--resume`), chaque session retrouve son rôle et, pour le manager, son serveur MCP.
- Un membre en `preparing` apparaît dans le village avant même d'avoir un transcript.

**Vérification**
- Un deuxième dev sur le même projet est refusé.
- Un dev sur un projet absent de la mission ajoute bien le worktree.
- Le renvoi du dernier membre exige une confirmation si un worktree a des changements non commités.

## S4 — Serveur MCP et retour vers le manager · L

**Livre**
- `src/mcp/village-mcp.mjs` : un serveur stdio JSON-RPC sans dépendance. Il gère `initialize`, `tools/list`, `tools/call` et `ping`, et expose quatre outils : `list_projects`, `hire_dev`, `message_dev` et `devs_status`.
- `message_dev` colle le texte dans le terminal du dev (bracketed paste, puis Entrée).
- Le transcript expose `turnEnded`, vrai quand le dernier message de l'assistant se termine par `end_turn` sans outil en attente.
- Le daemon détecte la fin d'un tour ou un blocage chez un dev, met une ligne en file pour le manager, et ne la livre que lorsque le manager a fini son tour et n'est pas bloqué. Ainsi, une invite de permission ne reçoit jamais de texte.

**Vérification**
- `tests/mcp.test.mjs` : le serveur, lancé en sous-processus, répond à `initialize` et `tools/list`, et relaie `tools/call` vers un faux daemon.
- `tests/notify.test.mjs` : la file n'est pas livrée tant que le manager travaille ou est bloqué, puis elle l'est en un seul envoi.

## S5 — Village : bâtiments, place, équipes · L

**Livre**
- Une société = un quartier, qui contient un bâtiment par projet et une place pour les managers.
- Dans un bâtiment, un bureau par dev et un par manager hérité. Sur la place, les managers coordinateurs.
- Au survol d'un membre, des traits le relient aux autres membres de sa mission.
- Le panneau de la société permet :
  - de la renommer ;
  - de gérer ses projets : ajouter, retirer, déplacer, aperçu, dossier ;
  - de choisir les sous-agents et skills du manager et de chaque projet ;
  - d'embaucher un manager avec un choix obligatoire de projets ;
  - de voir ses missions et d'ajouter un dev.
- Le bouton « congédier » d'un manager coordinateur propose la case « Renvoyer aussi les devs de la mission », décochée par défaut.
- En-tête : « + Projet » choisit la société cible, « + Société » en crée une.

**Vérification**
- Tests de `pixel/layout` : bâtiments par projet, managers sur la place, devs dans le bâtiment de leur projet, mise en page déterministe.
- `ng build` sans erreur.
