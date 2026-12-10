/**
 * Persistence — node:sqlite, built into Node ≥ 22.5, so no dependency.
 *
 * Societies, projects, missions and their members are persisted. Subagents are
 * NOT: they are derived entirely from files on disk, which are the source of
 * truth. Persisting a copy would create a second truth to reconcile (RFC §3.8).
 *
 * THE MODEL (rfc-societes-multi-projets §2, §6).
 *
 *   society ─┬─ project (one git repository; belongs to exactly one society)
 *            └─ mission ─┬─ mission_projects (one worktree per project chosen)
 *                        └─ managers (the members: one `manager`, `dev`s)
 *
 * The members' table keeps its historical name, `managers`: every PTY, shell,
 * preview and diff in the daemon is keyed by a member id, and a dev is driven
 * exactly like a manager — a session in a directory. Only `role` tells them
 * apart.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

// node:sqlite emits an ExperimentalWarning on every process start. Silence
// that one line only — a blanket --no-warnings would also hide the warnings
// worth reading. The filter must be installed before the module loads, hence
// the dynamic import below.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
	const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
	if (type === 'ExperimentalWarning' && /SQLite/i.test(String(warning))) return;
	return emitWarning.call(process, warning, ...rest);
};
const { DatabaseSync } = await import('node:sqlite');

export const HOME = path.join(os.homedir(), '.agent-village');

/** The society every pre-existing project lands in, and the first one created. */
export const DEFAULT_SOCIETY_NAME = 'Mon village';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS societies (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  rules         TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL
);

/* One git repository. UNIQUE path: a project belongs to one society only. */
CREATE TABLE IF NOT EXISTS projects (
  id             TEXT PRIMARY KEY,
  society_id     TEXT NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  repo_path      TEXT NOT NULL UNIQUE,
  origin         TEXT,
  default_branch TEXT NOT NULL,
  rules          TEXT NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_by_society ON projects(society_id);

/*
 * A mission: one branch name, one directory holding a worktree per project.
 * \`legacy\` marks a mission migrated from the one-repository model: its
 * directory IS its single worktree, and its manager codes rather than
 * coordinates.
 */
CREATE TABLE IF NOT EXISTS missions (
  id            TEXT PRIMARY KEY,
  society_id    TEXT NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
  text          TEXT NOT NULL,
  branch        TEXT NOT NULL,
  dir           TEXT NOT NULL,
  legacy        INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

/* Which projects a mission spans, and where each one's worktree is. */
CREATE TABLE IF NOT EXISTS mission_projects (
  mission_id    TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  folder        TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (mission_id, project_id)
);

/*
 * The members of a mission. \`role\` is 'manager' or 'dev'; \`project_id\` is the
 * project a dev works in (null for a coordinating manager, set for a legacy
 * one). \`worktree_path\` is where the session runs: the mission directory for
 * a manager, the project's worktree for a dev.
 */
CREATE TABLE IF NOT EXISTS managers (
  id            TEXT PRIMARY KEY,
  mission_id    TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  role          TEXT NOT NULL DEFAULT 'manager',
  project_id    TEXT REFERENCES projects(id) ON DELETE SET NULL,
  mission       TEXT NOT NULL,
  session_id    TEXT NOT NULL UNIQUE,
  worktree_path TEXT NOT NULL,
  branch        TEXT NOT NULL,
  pid           INTEGER,
  state         TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  ended_at      INTEGER
);
CREATE INDEX IF NOT EXISTS managers_by_mission ON managers(mission_id);

/*
 * Selections of subagent templates and skills.
 *
 * The society's own lists go to its managers; a project's lists go to the
 * devs working in it — an Angular front and a Rust back have no business
 * sharing reviewers. Tables rather than columns, so removing the owner takes
 * its selection with it. Names reference the libraries only by convention:
 * templates are files on disk, and one deleted since is simply ignored.
 */
CREATE TABLE IF NOT EXISTS society_agents (
  society_id    TEXT NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  PRIMARY KEY (society_id, name)
);
CREATE TABLE IF NOT EXISTS society_skills (
  society_id    TEXT NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  PRIMARY KEY (society_id, name)
);
CREATE TABLE IF NOT EXISTS project_agents (
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  PRIMARY KEY (project_id, name)
);
CREATE TABLE IF NOT EXISTS project_skills (
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  PRIMARY KEY (project_id, name)
);

/*
 * The procedure library: named sets of rules, written once and given to
 * societies and projects. Unlike skills they are not files Claude Code reads:
 * the daemon puts their text into the agents' system prompt, so they live
 * here. Deleting one takes it out of every selection.
 */
/*
 * Finished missions. Closing a mission removes its row above; this keeps what
 * is needed to read it later and pick it up again (model/history.mjs). Lists
 * are stored as JSON: they are read whole, never queried.
 */
CREATE TABLE IF NOT EXISTS mission_history (
  id              TEXT PRIMARY KEY,
  society_id      TEXT NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
  title           TEXT NOT NULL DEFAULT '',
  text            TEXT NOT NULL,
  branch          TEXT NOT NULL,
  projects_json   TEXT NOT NULL DEFAULT '[]',
  prs_json        TEXT NOT NULL DEFAULT '[]',
  members_json    TEXT NOT NULL DEFAULT '[]',
  transcripts_dir TEXT,
  created_at      INTEGER,
  closed_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mission_history_by_society ON mission_history(society_id, closed_at);

CREATE TABLE IF NOT EXISTS procedures (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  body          TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS society_procedures (
  society_id    TEXT NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
  procedure_id  TEXT NOT NULL REFERENCES procedures(id) ON DELETE CASCADE,
  PRIMARY KEY (society_id, procedure_id)
);
CREATE TABLE IF NOT EXISTS project_procedures (
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  procedure_id  TEXT NOT NULL REFERENCES procedures(id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, procedure_id)
);

/* Small facts the daemon keeps about itself, e.g. which built-ins it seeded. */
CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL DEFAULT ''
);
`;

const newId = () => crypto.randomBytes(6).toString('hex');

function columnsOf(db, table) {
	try {
		return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
	} catch {
		return [];
	}
}

/**
 * One-time migration from the one-repository model.
 *
 * The old `societies` table carried `repo_path`: that is how the old schema is
 * recognised. Everything is read first, the old tables dropped, the new schema
 * created and refilled — in one transaction, with foreign keys off, so a
 * failure half-way leaves the old database exactly as it was.
 *
 * Ids are KEPT. An old society becomes a project under the same id, which is
 * what keeps the warm-workspace pool on disk (`w/<id8>/spare…`) adoptable; an
 * old manager keeps its id, so its PTY key, its shell and its session are the
 * same objects after the restart as before.
 */
export function migrateLegacy(db) {
	const cols = columnsOf(db, 'societies');
	if (!cols.includes('repo_path')) return { migrated: false };

	const read = (sql) => {
		try {
			return db.prepare(sql).all();
		} catch {
			return [];
		}
	};
	const oldSocieties = read('SELECT * FROM societies ORDER BY created_at');
	const oldManagers = read('SELECT * FROM managers ORDER BY created_at');
	const oldAgents = read('SELECT * FROM society_agents');
	const oldSkills = read('SELECT * FROM society_skills');

	db.exec('PRAGMA foreign_keys = OFF');
	db.exec('BEGIN');
	try {
		for (const t of ['managers', 'society_agents', 'society_skills', 'societies']) {
			db.exec(`DROP TABLE IF EXISTS ${t}`);
		}
		db.exec('DROP INDEX IF EXISTS managers_by_society');
		db.exec(SCHEMA);

		const now = Date.now();
		const societyId = newId();
		if (oldSocieties.length) {
			db.prepare('INSERT INTO societies (id, name, created_at) VALUES (?, ?, ?)').run(
				societyId,
				DEFAULT_SOCIETY_NAME,
				now,
			);
		}

		const insProject = db.prepare(
			`INSERT INTO projects (id, society_id, name, repo_path, origin, default_branch, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		);
		for (const s of oldSocieties) {
			insProject.run(
				s.id,
				societyId,
				s.name,
				s.repo_path,
				s.origin ?? null,
				s.default_branch,
				s.created_at ?? now,
			);
		}

		const insPA = db.prepare('INSERT OR IGNORE INTO project_agents (project_id, name) VALUES (?, ?)');
		for (const a of oldAgents) insPA.run(a.society_id, a.name);
		const insPS = db.prepare('INSERT OR IGNORE INTO project_skills (project_id, name) VALUES (?, ?)');
		for (const a of oldSkills) insPS.run(a.society_id, a.name);

		const insMission = db.prepare(
			`INSERT INTO missions (id, society_id, text, branch, dir, legacy, created_at)
			 VALUES (?, ?, ?, ?, ?, 1, ?)`,
		);
		const insMP = db.prepare(
			`INSERT INTO mission_projects (mission_id, project_id, folder, worktree_path, created_at)
			 VALUES (?, ?, ?, ?, ?)`,
		);
		const insMember = db.prepare(
			`INSERT INTO managers
			 (id, mission_id, role, project_id, mission, session_id, worktree_path, branch, pid, state, created_at, ended_at)
			 VALUES (?, ?, 'manager', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		const known = new Set(oldSocieties.map((s) => s.id));
		for (const m of oldManagers) {
			if (!known.has(m.society_id)) continue;
			const created = m.created_at ?? now;
			insMission.run(m.id, societyId, m.mission, m.branch, m.worktree_path, created);
			insMP.run(m.id, m.society_id, path.basename(m.worktree_path), m.worktree_path, created);
			insMember.run(
				m.id,
				m.id,
				m.society_id,
				m.mission,
				m.session_id,
				m.worktree_path,
				m.branch,
				m.pid ?? null,
				m.state,
				created,
				m.ended_at ?? null,
			);
		}
		db.exec('COMMIT');
	} catch (e) {
		db.exec('ROLLBACK');
		db.exec('PRAGMA foreign_keys = ON');
		throw e;
	}
	db.exec('PRAGMA foreign_keys = ON');
	return { migrated: true, projects: oldSocieties.length, missions: oldManagers.length };
}

export function openDb(file = path.join(HOME, 'village.db')) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const db = new DatabaseSync(file);
	db.exec('PRAGMA journal_mode = WAL');
	db.exec('PRAGMA foreign_keys = ON');
	const migration = migrateLegacy(db);
	db.exec(SCHEMA);
	addMissingColumns(db);

	/**
	 * Fold the write-ahead log back into the database after every mutation.
	 *
	 * The daemon is a long-lived process that can be killed abruptly, and the
	 * data here is a handful of rows: leaving days of societies and managers
	 * living only in a .wal file buys nothing and risks everything. Cheap at
	 * this size, and it keeps an external reader from seeing an empty database.
	 */
	const flush = () => {
		try {
			db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
		} catch {
			/* a concurrent reader can block a checkpoint; the next write retries */
		}
	};
	if (migration.migrated) flush();

	const names = (sql, id) => db.prepare(sql).all(id).map((r) => r.name);
	const replaceNames = (table, col, id, list) => {
		db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(id);
		const insert = db.prepare(`INSERT OR IGNORE INTO ${table} (${col}, name) VALUES (?, ?)`);
		for (const name of list ?? []) insert.run(id, String(name));
		flush();
	};

	/** The procedures selected for a society or a project, by name. */
	const chosenProcedures = (table, col, id) =>
		db
			.prepare(
				`SELECT p.* FROM procedures p JOIN ${table} j ON j.procedure_id = p.id WHERE j.${col} = ? ORDER BY p.name COLLATE NOCASE`,
			)
			.all(id)
			.map(rowToProcedure);
	const replaceProcedures = (table, col, id, ids) => {
		db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(id);
		const insert = db.prepare(
			`INSERT OR IGNORE INTO ${table} (${col}, procedure_id) SELECT ?, id FROM procedures WHERE id = ?`,
		);
		for (const pid of ids ?? []) insert.run(id, String(pid));
		flush();
	};

	return {
		raw: db,
		flush,
		migration,

		// ----------------------------------------------------------- procedures
		procedures() {
			return db.prepare('SELECT * FROM procedures ORDER BY name COLLATE NOCASE').all().map(rowToProcedure);
		},
		procedure(id) {
			const r = db.prepare('SELECT * FROM procedures WHERE id = ?').get(id);
			return r ? rowToProcedure(r) : null;
		},
		/** Create (no id) or update one; returns its id. */
		saveProcedure({ id, name, description = '', body = '' }) {
			const now = Date.now();
			if (id && db.prepare('SELECT 1 FROM procedures WHERE id = ?').get(id)) {
				db.prepare('UPDATE procedures SET name = ?, description = ?, body = ?, updated_at = ? WHERE id = ?').run(
					String(name),
					String(description),
					String(body),
					now,
					id,
				);
			} else {
				id = newId();
				db.prepare(
					'INSERT INTO procedures (id, name, description, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
				).run(id, String(name), String(description), String(body), now, now);
			}
			flush();
			return id;
		},
		removeProcedure(id) {
			db.prepare('DELETE FROM procedures WHERE id = ?').run(id);
			flush();
		},
		/**
		 * Put a built-in procedure in the library, once.
		 *
		 * Once, not every start: the user may edit it or delete it, and a
		 * deleted built-in coming back at the next restart would be a bug.
		 */
		seedProcedure({ id, name, description = '', body = '' }) {
			const key = `seeded:procedure:${id}`;
			if (db.prepare('SELECT 1 FROM meta WHERE key = ?').get(key)) return false;
			const now = Date.now();
			// A procedure of the user's already has this name: theirs wins.
			const clash = db.prepare('SELECT 1 FROM procedures WHERE name = ? COLLATE NOCASE').get(String(name));
			if (!clash) {
				db.prepare(
					'INSERT OR IGNORE INTO procedures (id, name, description, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
				).run(id, String(name), String(description), String(body), now, now);
			}
			db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, String(now));
			flush();
			return true;
		},
		societyProcedures: (societyId) => chosenProcedures('society_procedures', 'society_id', societyId),
		setSocietyProcedures: (societyId, ids) => replaceProcedures('society_procedures', 'society_id', societyId, ids),
		projectProcedures: (projectId) => chosenProcedures('project_procedures', 'project_id', projectId),
		setProjectProcedures: (projectId, ids) => replaceProcedures('project_procedures', 'project_id', projectId, ids),
		/** Who uses a procedure: shown before it is changed or deleted. */
		procedureUsers(id) {
			return {
				societies: db.prepare('SELECT society_id AS id FROM society_procedures WHERE procedure_id = ?').all(id).map((r) => r.id),
				projects: db.prepare('SELECT project_id AS id FROM project_procedures WHERE procedure_id = ?').all(id).map((r) => r.id),
			};
		},


		// ------------------------------------------------------------ societies
		addSociety(s) {
			const id = s.id ?? newId();
			db.prepare('INSERT INTO societies (id, name, created_at) VALUES (?, ?, ?)').run(
				id,
				String(s.name),
				Date.now(),
			);
			flush();
			return id;
		},
		/** The procedures every agent of this society follows (free text). */
		setSocietyRules(id, rules) {
			db.prepare('UPDATE societies SET rules = ? WHERE id = ?').run(String(rules ?? ''), id);
			flush();
		},
		renameSociety(id, name) {
			db.prepare('UPDATE societies SET name = ? WHERE id = ?').run(String(name), id);
			flush();
		},
		removeSociety(id) {
			db.prepare('DELETE FROM societies WHERE id = ?').run(id);
			flush();
		},
		societies() {
			return db.prepare('SELECT * FROM societies ORDER BY created_at, name').all().map(rowToSociety);
		},
		society(id) {
			const r = db.prepare('SELECT * FROM societies WHERE id = ?').get(id);
			return r ? rowToSociety(r) : null;
		},

		/** The templates this society's managers are hired with. */
		societyAgents: (societyId) =>
			names('SELECT name FROM society_agents WHERE society_id = ? ORDER BY name', societyId),
		/** Replaces the whole selection: the UI sends the set it wants, not a diff. */
		setSocietyAgents: (societyId, list) => replaceNames('society_agents', 'society_id', societyId, list),
		societySkills: (societyId) =>
			names('SELECT name FROM society_skills WHERE society_id = ? ORDER BY name', societyId),
		setSocietySkills: (societyId, list) => replaceNames('society_skills', 'society_id', societyId, list),

		// ------------------------------------------------------------- projects
		addProject(p) {
			db.prepare(
				`INSERT INTO projects (id, society_id, name, repo_path, origin, default_branch, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			).run(p.id, p.societyId, p.name, p.repoPath, p.origin ?? null, p.defaultBranch, Date.now());
			flush();
			return p.id;
		},
		removeProject(id) {
			db.prepare('DELETE FROM projects WHERE id = ?').run(id);
			flush();
		},
		/** The procedures this project's devs follow, on top of the society's. */
		setProjectRules(id, rules) {
			db.prepare('UPDATE projects SET rules = ? WHERE id = ?').run(String(rules ?? ''), id);
			flush();
		},
		moveProject(id, societyId) {
			db.prepare('UPDATE projects SET society_id = ? WHERE id = ?').run(societyId, id);
			flush();
		},
		projects() {
			return db.prepare('SELECT * FROM projects ORDER BY created_at, name').all().map(rowToProject);
		},
		projectsOf(societyId) {
			return db
				.prepare('SELECT * FROM projects WHERE society_id = ? ORDER BY created_at, name')
				.all(societyId)
				.map(rowToProject);
		},
		project(id) {
			const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
			return r ? rowToProject(r) : null;
		},
		projectByPath(repoPath) {
			const r = db.prepare('SELECT * FROM projects WHERE repo_path = ?').get(repoPath);
			return r ? rowToProject(r) : null;
		},
		/** The templates the devs of this project are hired with. */
		projectAgents: (projectId) =>
			names('SELECT name FROM project_agents WHERE project_id = ? ORDER BY name', projectId),
		setProjectAgents: (projectId, list) => replaceNames('project_agents', 'project_id', projectId, list),
		projectSkills: (projectId) =>
			names('SELECT name FROM project_skills WHERE project_id = ? ORDER BY name', projectId),
		setProjectSkills: (projectId, list) => replaceNames('project_skills', 'project_id', projectId, list),

		// ------------------------------------------------------------- missions
		addMission(m) {
			db.prepare(
				`INSERT INTO missions (id, society_id, title, text, branch, dir, legacy, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(m.id, m.societyId, String(m.title ?? ''), m.text, m.branch, m.dir, m.legacy ? 1 : 0, Date.now());
			flush();
			return m.id;
		},
		/** A mission's short name: what the village calls its team. */
		setMissionTitle(id, title) {
			db.prepare('UPDATE missions SET title = ? WHERE id = ?').run(String(title ?? ''), id);
			flush();
		},
		// ------------------------------------------------------------- history
		addHistory(e) {
			db.prepare(
				`INSERT OR REPLACE INTO mission_history
				 (id, society_id, title, text, branch, projects_json, prs_json, members_json, transcripts_dir, created_at, closed_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				e.id,
				e.societyId,
				String(e.title ?? ''),
				String(e.text ?? ''),
				String(e.branch ?? ''),
				JSON.stringify(e.projects ?? []),
				JSON.stringify(e.prs ?? []),
				JSON.stringify(e.members ?? []),
				e.transcriptsDir ?? null,
				e.createdAt ?? null,
				e.closedAt ?? Date.now(),
			);
			flush();
		},
		/** A society's finished missions, the most recent first. */
		historyOf(societyId) {
			return db
				.prepare('SELECT * FROM mission_history WHERE society_id = ? ORDER BY closed_at DESC')
				.all(societyId)
				.map(rowToHistory);
		},
		historyEntry(id) {
			const r = db.prepare('SELECT * FROM mission_history WHERE id = ?').get(String(id));
			return r ? rowToHistory(r) : null;
		},
		setHistoryPrs(id, prs) {
			db.prepare('UPDATE mission_history SET prs_json = ? WHERE id = ?').run(JSON.stringify(prs ?? []), String(id));
			flush();
		},
		removeHistory(id) {
			db.prepare('DELETE FROM mission_history WHERE id = ?').run(String(id));
			flush();
		},

		removeMission(id) {
			db.prepare('DELETE FROM missions WHERE id = ?').run(id);
			flush();
		},
		missions() {
			return db.prepare('SELECT * FROM missions ORDER BY created_at').all().map(rowToMission);
		},
		missionsOf(societyId) {
			return db
				.prepare('SELECT * FROM missions WHERE society_id = ? ORDER BY created_at')
				.all(societyId)
				.map(rowToMission);
		},
		mission(id) {
			const r = db.prepare('SELECT * FROM missions WHERE id = ?').get(id);
			return r ? rowToMission(r) : null;
		},

		addMissionProject(mp) {
			db.prepare(
				`INSERT INTO mission_projects (mission_id, project_id, folder, worktree_path, created_at)
				 VALUES (?, ?, ?, ?, ?)`,
			).run(mp.missionId, mp.projectId, mp.folder, mp.worktreePath, Date.now());
			flush();
		},
		removeMissionProject(missionId, projectId) {
			db.prepare('DELETE FROM mission_projects WHERE mission_id = ? AND project_id = ?').run(
				missionId,
				projectId,
			);
			flush();
		},
		missionProjects(missionId) {
			return db
				.prepare('SELECT * FROM mission_projects WHERE mission_id = ? ORDER BY created_at, folder')
				.all(missionId)
				.map(rowToMissionProject);
		},
		/** Every mission a project is part of: a project in use cannot be removed. */
		missionsUsing(projectId) {
			return db
				.prepare('SELECT mission_id FROM mission_projects WHERE project_id = ?')
				.all(projectId)
				.map((r) => r.mission_id);
		},

		// -------------------------------------------------------------- members
		addManager(m) {
			db.prepare(
				`INSERT INTO managers
				 (id, mission_id, role, project_id, mission, session_id, worktree_path, branch, pid, state, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				m.id,
				m.missionId,
				m.role ?? 'manager',
				m.projectId ?? null,
				m.mission,
				m.sessionId,
				m.worktreePath,
				m.branch,
				m.pid ?? null,
				m.state ?? 'preparing',
				Date.now(),
			);
			flush();
			return m.id;
		},
		updateManager(id, patch) {
			const cols = [];
			const vals = [];
			const map = { pid: 'pid', state: 'state', endedAt: 'ended_at' };
			for (const [k, col] of Object.entries(map)) {
				if (k in patch) {
					cols.push(`${col} = ?`);
					vals.push(patch[k]);
				}
			}
			if (!cols.length) return;
			vals.push(id);
			db.prepare(`UPDATE managers SET ${cols.join(', ')} WHERE id = ?`).run(...vals);
			flush();
		},
		removeManager(id) {
			db.prepare('DELETE FROM managers WHERE id = ?').run(id);
			flush();
		},
		/** Every member, with the society its mission belongs to. */
		managers() {
			return db
				.prepare(
					`SELECT m.*, mi.society_id AS society_id FROM managers m
					 JOIN missions mi ON mi.id = m.mission_id ORDER BY m.created_at`,
				)
				.all()
				.map(rowToManager);
		},
		manager(id) {
			const r = db
				.prepare(
					`SELECT m.*, mi.society_id AS society_id FROM managers m
					 JOIN missions mi ON mi.id = m.mission_id WHERE m.id = ?`,
				)
				.get(id);
			return r ? rowToManager(r) : null;
		},
		/** The members of a mission: its manager and its devs. */
		membersOf(missionId) {
			return db
				.prepare(
					`SELECT m.*, mi.society_id AS society_id FROM managers m
					 JOIN missions mi ON mi.id = m.mission_id WHERE m.mission_id = ? ORDER BY m.created_at`,
				)
				.all(missionId)
				.map(rowToManager);
		},
		/** Every member working in a society, whatever the mission. */
		managersOf(societyId) {
			return db
				.prepare(
					`SELECT m.*, mi.society_id AS society_id FROM managers m
					 JOIN missions mi ON mi.id = m.mission_id WHERE mi.society_id = ? ORDER BY m.created_at`,
				)
				.all(societyId)
				.map(rowToManager);
		},

		close() {
			db.close();
		},
	};
}

const rowToProcedure = (r) => ({
	id: r.id,
	name: r.name,
	description: r.description ?? '',
	body: r.body ?? '',
	updatedAt: r.updated_at,
});

const rowToSociety = (r) => ({ id: r.id, name: r.name, rules: r.rules ?? '', createdAt: r.created_at });

/**
 * Columns added after a table first shipped. CREATE TABLE IF NOT EXISTS
 * leaves an existing table alone, so each one is added here when missing.
 */
function addMissingColumns(db) {
	const added = [
		['societies', 'rules', "TEXT NOT NULL DEFAULT ''"],
		['projects', 'rules', "TEXT NOT NULL DEFAULT ''"],
		['missions', 'title', "TEXT NOT NULL DEFAULT ''"],
	];
	for (const [table, col, type] of added) {
		const has = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
		if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
	}
}

const rowToProject = (r) => ({
	id: r.id,
	societyId: r.society_id,
	name: r.name,
	repoPath: r.repo_path,
	origin: r.origin,
	defaultBranch: r.default_branch,
	rules: r.rules ?? '',
	createdAt: r.created_at,
});

const rowToMission = (r) => ({
	id: r.id,
	societyId: r.society_id,
	title: r.title ?? '',
	text: r.text,
	branch: r.branch,
	dir: r.dir,
	legacy: Boolean(r.legacy),
	createdAt: r.created_at,
});

const parseList = (json) => {
	try {
		const v = JSON.parse(json ?? '[]');
		return Array.isArray(v) ? v : [];
	} catch {
		return [];
	}
};

const rowToHistory = (r) => ({
	id: r.id,
	societyId: r.society_id,
	title: r.title ?? '',
	text: r.text,
	branch: r.branch,
	projects: parseList(r.projects_json),
	prs: parseList(r.prs_json),
	members: parseList(r.members_json),
	transcriptsDir: r.transcripts_dir ?? null,
	createdAt: r.created_at ?? null,
	closedAt: r.closed_at,
});

const rowToMissionProject = (r) => ({
	missionId: r.mission_id,
	projectId: r.project_id,
	folder: r.folder,
	worktreePath: r.worktree_path,
	createdAt: r.created_at,
});

const rowToManager = (r) => ({
	id: r.id,
	missionId: r.mission_id,
	societyId: r.society_id ?? null,
	role: r.role ?? 'manager',
	projectId: r.project_id ?? null,
	mission: r.mission,
	sessionId: r.session_id,
	worktreePath: r.worktree_path,
	branch: r.branch,
	pid: r.pid,
	state: r.state,
	createdAt: r.created_at,
	endedAt: r.ended_at,
});
