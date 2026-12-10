/**
 * The wire contract, transcribed from `src/model/world.mjs`.
 *
 * The daemon stays in plain `.mjs`: this file is the frontend's reading of the
 * projection it receives, not a shared source of truth. Nothing here is
 * enforced at runtime — if `world.mjs` changes shape, this must follow.
 */

/**
 * `orphan` is deliberately distinct from `idle`: idle means nothing to do,
 * orphan means there is something to do about it. It carries a wake affordance.
 */
export type AgentState =
  | 'working'
  | 'thinking'
  | 'idle'
  | 'blocked'
  | 'done'
  | 'preparing'
  | 'orphan'
  | 'crashed';

export type BlockerKind = 'question' | 'permission';

/**
 * Why an agent is waiting. `hash` is what makes one blocker one notification:
 * alerts fire on hash transition, never per tick (RFC §3.11).
 */
export interface Blocker {
  kind: BlockerKind;
  label: string;
  hash: string;
}

/** A subagent. Derived entirely from transcripts, never persisted. */
export interface Subagent {
  id: string;
  name: string;
  description: string;
  agentType: string;
  model: string;
  color: string;
  state: AgentState;
  action: string | null;
  ageMs: number;
  blocker: Blocker | null;
}

/**
 * A member of a mission (rfc-societes-multi-projets §2).
 *
 * `manager` coordinates a mission from its root, or — legacy, `projectId`
 * set — codes in its one project as before. `dev` works in one project of a
 * mission. Both are driven the same way: a session in a directory.
 */
export type Role = 'manager' | 'dev';

export interface Manager {
  id: string;
  role: Role;
  missionId: string;
  /** The project a dev (or a legacy manager) works in; null for a coordinator. */
  projectId: string | null;
  projectName: string | null;
  /** Its folder inside the mission directory, e.g. `front`. */
  folder: string | null;
  sessionId: string;
  title: string | null;
  mission: string | null;
  branch: string | null;
  worktreePath: string | null;
  model: string | null;
  state: AgentState;
  action: string | null;
  ageMs: number;
  blocker: Blocker | null;
  /** The last turn has ended: what the relay tells the manager about. */
  turnEnded?: boolean;
  /** Its whole mission has finished: every member done, nobody blocked. */
  missionDone?: boolean;
  lastText?: string | null;
  color: string;
  /** False for sessions started outside the app: readable, not driveable. */
  driveable: boolean;
  subagents: Subagent[];
}

/** One git repository. It belongs to exactly one society. */
export interface Project {
  id: string;
  name: string;
  repoPath: string;
  origin: string | null;
  defaultBranch: string;
  /** Procedures its devs follow, on top of the society's (free text). */
  rules: string;
  /** Procedures from the library its devs follow, by id. */
  procedures?: string[];
  /** What this project's devs are hired with. */
  agents: string[];
  skills: string[];
}

export interface MissionProject {
  projectId: string;
  folder: string;
  name: string;
  worktreePath: string;
}

/** One branch name, one directory, a worktree per project it spans. */
export interface Mission {
  id: string;
  /** Its short name; empty for missions created before titles existed. */
  title?: string;
  /** The whole brief the manager started from. */
  text: string;
  branch: string;
  dir: string;
  /** Migrated from the one-repository model: one project, no devs. */
  legacy: boolean;
  projects: MissionProject[];
}

/** A named group of projects, and the missions run across them. */
export interface Society {
  id: string;
  name: string;
  /** False for the read-only buckets that group external sessions. */
  managed: boolean;
  /** Procedures every agent of the society follows (free text). */
  rules?: string;
  /** Procedures from the library every agent follows, by id. */
  procedures?: string[];
  /** Subagent templates this society's MANAGERS are hired with. */
  agents?: string[];
  /** Skills its managers are hired with, chosen the same way. */
  skills?: string[];
  projects: Project[];
  missions: Mission[];
  /** Every member, managers and devs alike, each with its role. */
  managers: Manager[];
}

export interface Counts {
  total: number;
  working: number;
  blocked: number;
  idle: number;
  done: number;
  thinking: number;
  preparing: number;
  orphan: number;
}

export interface World {
  now: number;
  societies: Society[];
  counts: Counts;
}

/** What the character component renders — a manager or a subagent alike. */
export interface Renderable {
  id: string;
  name: string;
  state: AgentState;
  action: string | null;
  color: string;
  blocker: Blocker | null;
  agentType?: string;
  model?: string | null;
  description?: string;
}

// ------------------------------------------------------------------ messages

export type OutboundMessage =
  | { type: 'ping' }
  | { type: 'society:list' }
  | { type: 'society:create'; name: string }
  | { type: 'society:rename'; id: string; name: string }
  | { type: 'society:remove'; id: string }
  | { type: 'society:setAgents'; societyId: string; names: string[] }
  | { type: 'society:setSkills'; societyId: string; names: string[] }
  | { type: 'society:setRules'; societyId: string; rules: string; procedures?: string[] }
  | { type: 'project:setRules'; projectId: string; rules: string; procedures?: string[] }
  | { type: 'procedure:list' }
  | { type: 'procedure:save'; procedure: Procedure }
  | { type: 'procedure:remove'; id: string }
  | { type: 'project:add'; target: string; societyId?: string }
  | { type: 'project:pick' }
  | { type: 'project:remove'; id: string }
  | { type: 'project:move'; id: string; societyId: string }
  | { type: 'project:setAgents'; projectId: string; names: string[] }
  | { type: 'project:setSkills'; projectId: string; names: string[] }
  | {
      type: 'manager:hire';
      societyId: string;
      projectIds: string[];
      mission: string;
      title?: string;
      /** An existing branch to work on; empty for a new one. */
      branch?: string;
      /** Staged uploads, by id: they move into the mission's folder. */
      attachments?: string[];
      agents?: string[];
      skills?: string[];
    }
  | { type: 'dev:hire'; missionId: string; projectId: string; task?: string }
  | { type: 'manager:agents'; managerId: string }
  | { type: 'manager:agentAdd'; managerId: string; name: string }
  | { type: 'manager:agentRemove'; managerId: string; name: string }
  | { type: 'manager:skills'; managerId: string }
  | { type: 'manager:skillAdd'; managerId: string; name: string }
  | { type: 'manager:skillRemove'; managerId: string; name: string }
  | { type: 'manager:reload'; managerId: string }
  | { type: 'agent:list' }
  | { type: 'agent:get'; name: string }
  | { type: 'agent:save'; agent: AgentTemplate }
  | { type: 'agent:remove'; name: string }
  | { type: 'agent:discover'; projectId: string }
  | { type: 'agent:import'; projectId: string; names: string[] }
  | { type: 'skill:list' }
  | { type: 'skill:get'; name: string }
  | { type: 'skill:save'; skill: SkillTemplate }
  | { type: 'skill:remove'; name: string }
  | { type: 'skill:discover'; projectId: string }
  | { type: 'skill:discover'; source: 'user' }
  | { type: 'skill:import'; projectId: string; names: string[] }
  | { type: 'skill:import'; source: 'user'; names: string[] }
  | { type: 'manager:stop'; managerId: string }
  | { type: 'manager:wake'; managerId: string }
  | { type: 'manager:summary'; managerId: string }
  | { type: 'manager:changes'; managerId: string }
  | { type: 'manager:tree'; managerId: string; range?: DiffRange }
  | { type: 'manager:fileDiff'; managerId: string; path: string; full?: boolean; range?: DiffRange }
  | { type: 'manager:commits'; managerId: string }
  | { type: 'manager:readFile'; managerId: string; path: string }
  | { type: 'manager:writeFile'; managerId: string; path: string; content: string; hash: string }
  | { type: 'delivery:status'; managerId: string }
  | { type: 'delivery:proposeCommit'; managerId: string }
  | { type: 'delivery:commit'; managerId: string; key: string; title: string; body?: string }
  | { type: 'delivery:proposePr'; managerId: string; key: string }
  | { type: 'delivery:createPr'; managerId: string; key: string; title: string; body: string }
  | { type: 'manager:dismiss'; managerId: string; force?: boolean; withDevs?: boolean }
  | { type: 'mission:rename'; missionId: string; title: string }
  | { type: 'attachment:discard'; id: string }
  | { type: 'branches:list'; projectIds: string[]; fetch?: boolean }
  | { type: 'tickets:status' }
  | { type: 'tickets:list' }
  | { type: 'tickets:detail'; ref: string }
  | { type: 'tickets:disconnect' }
  | {
      type: 'tickets:connect';
      provider: TicketProvider;
      site: string;
      project?: string;
      email?: string;
      token: string;
    }
  | { type: 'preview:start'; managerId?: string; projectId?: string }
  | { type: 'preview:stop'; managerId?: string; projectId?: string }
  | { type: 'preview:status'; managerId?: string; projectId?: string }
  | { type: 'preview:list' }
  | { type: 'open:path'; managerId?: string; projectId?: string; missionId?: string; mode?: OpenMode }
  | { type: 'open:tools' }
  | { type: 'history:list'; societyId: string }
  | { type: 'history:refresh'; id: string }
  | { type: 'history:remove'; id: string }
  | { type: 'history:relaunch'; id: string }
  | {
      type: 'mission:proposeBranch';
      societyId: string;
      projectIds: string[];
      title: string;
      text: string;
      ticket: { key: string; title: string; type: string } | null;
    }
  | { type: 'shell:open'; managerId: string }
  | { type: 'shell:close'; managerId: string }
  | { type: 'pty:input'; managerId: string; data: string }
  | { type: 'pty:resize'; managerId: string; cols: number; rows: number }
  | { type: 'pty:attach'; managerId: string };

/**
 * A subagent template — the `.claude/agents/*.md` file, split for editing.
 * `raw` is the source of truth; the rest is what the form shows.
 */
export interface AgentTemplate {
  name: string;
  description: string;
  model: string;
  color: string;
  body: string;
  raw?: string;
}

export interface AgentListReply extends Reply {
  agents?: AgentTemplate[];
}

/**
 * A skill — the `.claude/skills/<name>/` directory, split for editing.
 *
 * `files` is everything the skill bundles beside its `SKILL.md`: scripts,
 * references, assets. The editor here only edits the `SKILL.md`, so the list
 * is shown rather than hidden — a skill that carries scripts is one you should
 * know not to treat as a single text file.
 */
export interface SkillTemplate {
  name: string;
  description: string;
  /** Claude Code's own `allowed-tools` frontmatter key, kept verbatim. */
  allowedTools?: string;
  body?: string;
  raw?: string;
  files?: string[];
}

/**
 * A procedure from the library: rules the agents follow at all times, put
 * into their system prompt — unlike a skill, opened only when it fits.
 */
export interface Procedure {
  /** Absent until it is saved. */
  id?: string;
  name: string;
  /** What it is for, in a line: shown where it is chosen. */
  description: string;
  body: string;
  updatedAt?: number;
  /** Who follows it: society and project ids. */
  usedBy?: { societies: string[]; projects: string[] };
}

export interface ProcedureListReply extends Reply {
  procedures?: Procedure[];
  procedure?: Procedure;
}

export interface SkillListReply extends Reply {
  skills?: SkillTemplate[];
}

// ----------------------------------------------------------------- branches

/** A branch a mission could start on, and the projects that already have it. */
export interface BranchOption {
  name: string;
  /** Last commit, in ms. */
  date: number;
  subject: string;
  projects: { id: string; name: string; local: boolean; remote: string | null }[];
  /** Worktrees that already have it open: git will not open it twice. */
  inUse: { project: string; path: string }[];
}

export interface BranchesReply extends Reply {
  branches?: BranchOption[];
  errors?: string[];
}

// ------------------------------------------------------------------ tickets

export type TicketProvider = 'azure' | 'jira';
/** Three columns every tracker maps to. */
export type TicketStage = 'todo' | 'doing' | 'review' | 'done';

/** One ticket, the same shape whether it came from Azure DevOps or Jira. */
export interface Ticket {
  id: string;
  /** `#123` on Azure, `APP-12` on Jira. */
  key: string;
  title: string;
  type: string;
  state: string;
  stage: TicketStage;
  priority: string | null;
  project: string;
  sprint: string | null;
  updated: string | null;
  url: string;
}

/** What the page knows of the connection: never the token. */
export interface TicketsReply extends Reply {
  connected?: boolean;
  provider?: TicketProvider;
  site?: string;
  project?: string | null;
  email?: string | null;
  user?: string | null;
  tickets?: Ticket[];
}

/** Every reply carries `ok`; the rest depends on the message. */
export interface Reply {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

export interface SummaryReply extends Reply {
  branch?: string;
  commits?: string[];
  /** Committed work only: `base...HEAD`. Empty for a mission still in flight. */
  stat?: string;
  files?: string[];
  /** Staged and unstaged against HEAD — what the agent has done but not committed. */
  workingStat?: string;
  /** No diff will ever show these, so they are listed on their own. */
  untracked?: string[];
  dirty?: boolean;
  dirtyCount?: number;
}

export interface DismissReply extends Reply {
  needsConfirm?: boolean;
  reason?: 'dirty' | 'unmerged';
  count?: number;
  /** One line per project at stake, when a whole mission would close. */
  details?: string[];
  missionClosed?: boolean;
}

export interface HireReply extends Reply {
  missionId?: string;
  managerId?: string;
  devId?: string;
}

/** `U` is untracked — a file git has never seen, so no diff mentions it. */
export type ChangeStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'U';

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  insertions: number | null;
  deletions: number | null;
  binary: boolean;
}

export interface ChangesReply extends Reply {
  base?: string;
  branch?: string;
  files?: ChangedFile[];
}

/** Every file in the project; `status` is present only on the changed ones. */
export interface TreeFile {
  path: string;
  status?: ChangeStatus;
  insertions?: number | null;
  deletions?: number | null;
}

/** An open pull request of a branch, as `gh pr view` gives it. */
export interface PullRequestRef {
  number: number;
  url: string;
  state: string;
  title: string;
}

/** One project a member delivers (src/model/delivery.mjs). */
export interface DeliveryProject {
  key: string;
  folder: string;
  name: string;
  base: string;
  branch: string;
  /** Files a commit would take now. */
  pending: string[];
  /** Commits on the branch that the base does not have. */
  ahead: number;
  pr: PullRequestRef | null;
  missing?: boolean;
}

export interface DeliveryStatusReply extends Reply {
  projects?: DeliveryProject[];
}

export interface CommitProposal {
  key: string;
  name: string;
  folder: string;
  files: string[];
  stat: string;
  title: string;
  body: string;
  /** Set when Claude could not propose and the title is a default. */
  warning: string;
}

export interface CommitProposalReply extends Reply {
  proposals?: CommitProposal[];
}

export interface CommitReply extends Reply {
  key?: string;
  sha?: string;
}

export interface PrProposalReply extends Reply {
  key?: string;
  name?: string;
  branch?: string;
  base?: string;
  title?: string;
  body?: string;
  pr?: PullRequestRef | null;
}

export interface PrCreateReply extends Reply {
  key?: string;
  url?: string;
  updated?: boolean;
}

export interface TreeReply extends Reply {
  base?: string;
  branch?: string;
  files?: TreeFile[];
  truncated?: boolean;
  total?: number;
}

/** Which slice of a branch a diff shows. */
export type DiffRange = 'all' | 'committed' | 'uncommitted' | `commit:${string}`;

export interface BranchCommit {
  sha: string;
  short: string;
  date: string;
  subject: string;
  /** The project's folder, in a mission of several projects. */
  folder: string;
}

export interface CommitsReply extends Reply {
  commits?: BranchCommit[];
}

export interface FileDiffReply extends Reply {
  path?: string;
  diff?: string;
  untracked?: boolean;
  tooLarge?: boolean;
  size?: number;
}

/** A worktree file's text, and the hash a save must still match. */
export interface ReadFileReply extends Reply {
  path?: string;
  content?: string;
  hash?: string;
}

export interface AttachReply extends Reply {
  buffer?: string;
  live?: boolean;
}

export interface AddSocietyReply extends Reply {
  name?: string;
  /** The society the project landed in. */
  societyName?: string;
  cloned?: boolean;
  /** The folder was not a repository and the daemon made it one. */
  initialised?: boolean;
}

export interface PickFolderReply extends Reply {
  path?: string;
  cancelled?: boolean;
}

/** A blocker worth telling the user about, pushed on the `alert` event. */
export interface AlertEvent {
  society: string;
  agent: string;
  blocker: Blocker;
}

/** What piled up while no page was open, replayed once on connect. */
export type BacklogEvent = AlertEvent[];

export interface PtyEvent {
  managerId: string;
  chunk: string;
}

/**
 * A dev server the daemon started, so the project can actually be looked at.
 *
 * `starting` — the process is up but has not said where it listens yet.
 * `headless` — it is up, and nothing is listening: plenty of `dev` scripts run
 * a CLI or a watcher rather than a web server, and handing out a link to a
 * refused connection would read as a broken app instead of a project that was
 * never a website.
 * `guessed` — nothing was announced, but the port we handed out answers, so
 * the URL is inferred. Labelled rather than presented as fact.
 */
export interface Preview {
  id: string;
  label: string;
  dir: string;
  command: string;
  port: number;
  url: string | null;
  guessed: boolean;
  state: 'starting' | 'running' | 'headless' | 'stopped' | 'failed';
  startedAt: number;
  exitCode: number | null;
  output: string[];
}

export interface PreviewReply extends Reply {
  preview?: Preview | null;
  already?: boolean;
}

/** Where a folder is opened: the file manager, or one of the editors found. */
export type OpenMode = 'files' | 'editor' | 'vscode' | 'rider';

/** An editor the daemon found on this machine. */
export interface EditorInfo {
  id: 'vscode' | 'rider';
  name: string;
}

/** A finished mission, kept to be read and picked up again. */
export interface HistoryEntry {
  id: string;
  societyId: string;
  title: string;
  text: string;
  branch: string;
  projects: { projectId: string; name: string; folder: string }[];
  prs: { project: string; number: number; url: string; state: string; title: string }[];
  members: { role: string; label: string; project: string | null; report: string; transcript: string | null }[];
  transcriptsDir: string | null;
  createdAt: number | null;
  closedAt: number;
}
