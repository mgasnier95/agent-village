# RFC — Sociétés multi-projets, manager orchestrateur et devs par projet

**Statut :** implémenté (S1 à S5, voir [les jalons](./milestones-societes-multi-projets.md)) · **Date :** 2026-12-02 · **Amende :** [`rfc.md`](./rfc.md) §3.2, §3.7, §3.8, §8.2

Issue de l'interview de cadrage du 2026-12-02.

## 1. Besoin

Une société correspond aujourd'hui à un seul dépôt git. On veut qu'elle regroupe **plusieurs projets**, par exemple un front et un back. On veut aussi qu'un **manager** orchestre une mission qui traverse ces projets, en confiant le travail à **un dev par projet**, à qui l'on peut aussi parler directement.

## 2. Modèle

| Terme | Avant | Après |
|---|---|---|
| Projet | — | Un dépôt git : ce qu'est une « société » aujourd'hui. |
| Société | Un dépôt | Un groupe nommé de projets. Son nom est modifiable. |
| Mission | Implicite : un manager, un worktree | Un dossier qui contient un worktree par projet choisi, tous sur une même branche. |
| Manager | Une session qui code dans son worktree | Une session qui **coordonne** une mission. |
| Dev | — | Une session Claude **attachée à un projet** d'une mission. |

Règles :
- Un projet appartient à **une seule** société. On peut le déplacer d'une société à une autre.
- Sous-agents et skills : la sélection d'un **projet** est installée chez ses devs, celle de la **société** chez le manager.

## 3. Mission

### 3.1 Embauche du manager

Le formulaire demande la mission et la **liste des projets concernés**. Ce choix est obligatoire, aucun projet n'est coché par défaut. Le daemon crée :

```
~/.agent-village/missions/<missionId>/
├── CLAUDE.md        ← la mission, les projets, le rôle de coordinateur, les outils MCP
├── front/           ← worktree du projet front, branche <branche-mission>
└── back/            ← worktree du projet back, même nom de branche
```

- La branche porte le **même nom** dans chaque dépôt (`branchNameFor(mission)`).
- Le manager démarre à la racine du dossier de mission (`cwd = missions/<id>/`), avec `--mcp-config` qui pointe vers le serveur MCP du village (§4).
- Son rôle lui est donné par `--append-system-prompt` : **découper, déléguer, suivre et vérifier, sans modifier aucun fichier**.
- Le `CLAUDE.md` de la mission reste **neutre** : il décrit seulement la mission et ses projets. Claude Code lit les `CLAUDE.md` en remontant l'arborescence, donc un dev lancé dans `front/` lit aussi celui de la mission. Une consigne de rôle écrite là ferait croire à chaque dev qu'il est le manager.

### 3.2 Devs

- Un dev = une session Claude lancée dans `missions/<id>/<projet>/`, avec les sous-agents et skills du projet installés avant le démarrage.
- **Au plus un dev par projet et par mission.** Deux sessions qui écrivent dans le même worktree se marchent dessus.
- On peut le créer de deux façons :
  - par le **manager**, avec l'outil MCP `hire_dev` ;
  - par l'**utilisateur**, avec le bouton « Ajouter un dev » sur un projet de la mission.
- Embaucher un dev sur un projet **absent de la mission** crée son worktree à la volée, sur la branche de la mission, et met à jour le `CLAUDE.md`.
- L'utilisateur parle directement à chaque dev par son terminal, comme à un manager aujourd'hui.

### 3.3 Retour vers le manager

Quand un dev passe à **terminé** (idle après un tour) ou à **bloqué** (permission, question), le daemon écrit dans le PTY du manager :

```
[dev back] terminé : <dernière réponse du dev, tronquée>
[dev front] bloqué : <libellé du blocage>
```

Le manager n'a donc pas besoin de surveiller lui-même. La notification n'est pas répétée tant que l'état du dev n'a pas changé. Un message n'est injecté que si le manager **attend une saisie**, sinon il est mis en file d'attente.

### 3.4 Fin de mission

- **Renvoyer un dev** : sa session s'arrête et il disparaît. Le worktree de son projet **reste**, puisqu'il appartient à la mission.
- **Renvoyer le manager** : la confirmation propose la case **« Renvoyer aussi les devs de la mission »**, **décochée par défaut**.
  - Décochée : seul le manager part, les devs continuent.
  - Cochée : le manager et tous les devs partent, puis le dossier de mission est supprimé.
- Le dossier de mission et ses worktrees sont supprimés quand **le dernier membre** part, avec les garde-fous de §3.7 du RFC : refus sur arbre sale ou branche non fusionnée, puis **une seule confirmation** qui liste les projets concernés.

## 4. Serveur MCP du village

- Fichier `src/mcp/village-mcp.mjs` : un serveur **stdio** JSON-RPC écrit à la main. Le SDK MCP serait une nouvelle dépendance, ce que la Definition of done interdit sans décision au §4 du RFC.
- Il est lancé par le manager via `--mcp-config`. Il connaît `missionId` et le port du daemon par variables d'environnement, et appelle l'API HTTP du daemon.

| Outil | Effet |
|---|---|
| `list_projects` | Les projets de la société, en indiquant ceux qui sont dans la mission. |
| `hire_dev(project, task)` | Crée le dev du projet, avec le worktree s'il manque, et lui donne sa tâche. Refuse si un dev est déjà sur ce projet. |
| `message_dev(project, text)` | Écrit dans le PTY du dev. Le texte est mis en file d'attente si le dev est occupé. |
| `devs_status` | L'état de chaque dev de la mission : en réflexion, bloqué ou terminé, avec sa dernière action et sa dernière réponse. |

Le serveur MCP envoie `Origin: http://127.0.0.1:<port>`. C'est le même compromis que celui acté au §7 du RFC : un processus local peut piloter le daemon.

## 5. Village

- Une société = un quartier.
- Chaque **projet est un bâtiment** du quartier. Les **devs** travaillent dans le bâtiment de leur projet, sous leur mission en étiquette.
- Les **managers** sont sur la **place centrale** du quartier.
- Au survol ou à la sélection d'un manager, ses devs sont mis en évidence par un lien ou une couleur commune, pour retrouver l'équipe d'une mission.
- Le panneau de la société liste ses projets et permet d'en ajouter, d'en retirer, d'en déplacer et de régler leurs sous-agents et skills. La société peut être renommée.

## 6. Persistance

```sql
societies (id, name, created_at)                      -- repo_path, origin et default_branch passent dans projects
projects  (id, society_id, name, repo_path UNIQUE, origin, default_branch, created_at)
missions  (id, society_id, text, branch, dir, created_at)
mission_projects (mission_id, project_id, worktree_path)
sessions  (id, mission_id, role 'manager'|'dev', project_id NULL pour le manager,
           session_id UNIQUE, pid, state, created_at, ended_at)   -- remplace managers
society_agents / society_skills   -- conservées : sélection du manager
project_agents / project_skills   -- nouvelles : sélection des devs
```

### Migration (une fois, au démarrage, dans une transaction)

1. Création d'une société **par défaut**, nommée « Mon village » et renommable.
2. Chaque ancienne ligne de `societies` devient un `project` de cette société. Ses `society_agents` et `society_skills` deviennent des `project_agents` et `project_skills`.
3. Chaque ancien manager devient une **mission à un seul projet**, dont `dir` est son worktree actuel, et une session `role = 'manager'`. Ces missions héritées gardent leur comportement d'origine, où le manager code lui-même : on ne déplace pas un worktree qui tourne.
4. Le pool d'espaces préparés à l'avance passe d'**un par société** à **un par projet**, et l'adoption au démarrage suit la même clé.

## 7. Découpage

| Étape | Contenu | Taille |
|---|---|---|
| S1 | Schéma, migration, `projects` et `missions`, adaptation de `world.mjs` et de l'API. L'interface affiche la société par défaut et ses projets. | M |
| S2 | Missions multi-projets : dossier de mission, worktrees par projet, `CLAUDE.md`, formulaire d'embauche avec choix des projets, pool par projet. | L |
| S3 | Devs : embauche manuelle, terminal, renvoi, sélection par projet des sous-agents et skills. | M |
| S4 | Serveur MCP et retour vers le manager (file d'attente, injection quand le manager attend une saisie). | L |
| S5 | Village : bâtiments par projet, place des managers, liens d'équipe, panneau de société. Renvoi du manager avec la case pour les devs. | L |

Chaque étape doit respecter la Definition of done de [`milestones.md`](./milestones.md).

## 8. Décisions prises à l'implémentation

- **Fin de tour.** Le lecteur de transcripts expose `turnEnded`. Il vaut vrai après un message de l'assistant avec `stop_reason: end_turn`, suivi d'une entrée `system/turn_duration`, sans outil en attente. Toute entrée `user` le remet à faux. Le relais n'attend donc pas les 45 s du seuil `IDLE_MS`.
- **Livraison au manager.** Une file est livrée seulement si :
  - le tour du manager est terminé ;
  - aucun blocage n'est visible, ni dans le transcript ni sur le PTY ;
  - son transcript a bougé depuis la livraison précédente.

  Les lignes en attente partent en un seul collage (bracketed paste), suivi d'Entrée. Une invite de permission ne reçoit jamais de texte.
- **Mission figée côté MCP.** Le serveur MCP lit `VILLAGE_MISSION` dans son environnement. Un `missionId` passé dans les arguments d'un outil est écrasé : le manager n'agit que sur sa propre mission.
- **Pas de jeton par mission.** La page appelle les mêmes actions sans jeton. En ajouter un côté MCP ne fermerait rien de plus que ce que l'amendement §7 du RFC accepte déjà.
- **Ids conservés à la migration.** Une ancienne société devient un projet sous le même id : le pool sur disque (`w/<id8>/spare…`) reste adoptable. Un ancien manager garde son id, donc sa clé de PTY et sa session.
- **Membres sans transcript.** Un membre en `preparing`, ou un membre lancé qui n'a pas encore écrit, est projeté quand même dans le monde. Sans cela, une embauche n'affichait rien pendant toute la préparation.
- **Procédures.** Une société et chaque projet ont un texte libre de procédures (colonne `rules`, ajoutée aux bases existantes au démarrage). Elles passent par `--append-system-prompt`, pas par le `CLAUDE.md` : ce sont des règles, et celles d'un projet ne concernent que ses devs.
  - Un dev reçoit celles de la société et de son projet.
  - Le manager reçoit celles de la société et de tous les projets de la mission, pour vérifier le travail.
  - Un manager hérité reçoit celles de la société et de son projet.
  - Elles sont relues à l'embauche et au réveil : un agent déjà lancé ne voit pas une modification.
- **Arguments variadiques.** `--mcp-config` et `--allowedTools` sont placés avant `--permission-mode`, sinon ils avaleraient le prompt positionnel.

## 9. Questions ouvertes

- Faut-il proposer au manager de lancer les **tests de chaque projet** avant de déclarer la mission finie, par un outil MCP `run_checks` ?
- Le texte transmis au manager est la dernière réponse du dev, tronquée à 600 caractères. Si cela ne suffit pas en usage réel, le manager peut appeler `devs_status`, ou on peut élargir la limite.
- Les règles de `.claude/settings` d'un projet ne sont pas recopiées dans le dossier de mission. Le manager les découvre donc en lisant, pas en les appliquant.
