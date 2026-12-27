/**
 * isolation.ts — Capability-based security isolation for agent sessions.
 *
 * Every session runs with a declared identity (room + capabilities). Tools
 * enforce these capabilities at call time; the agent cannot escalate. Model is
 * capability-based (Unix file-descriptors), not role-based.
 *
 * Design principles (ARCHITECTURE.md):
 *   - Deterministic: no ML in the enforcement path. Pure allow/deny.
 *   - Room-gated: skill, MCP, data, and file access.
 *   - Audit-logged: every denial and privileged operation is recorded.
 *
 * De-personalization (BUILD_BRIEF §3) — the prototype hardcoded `ROOM_CAPABILITIES`
 * for a fixed set of machine-specific room names and used a hardcoded privileged
 * room name as a bypass for data/file gating. Both are gone:
 *   - Room capabilities come from config (`config.roomCapabilities(room)`), with
 *     a deny-by-default baseline ({@link DEFAULT_CAPABILITIES}) for unconfigured
 *     rooms. No room name is hardcoded.
 *   - The privilege bypass is the {@link Capability.ADMIN} capability, not a
 *     hardcoded room name.
 *
 * Honest enforcement note (BUILD_BRIEF §6): this is cooperative, tool-level
 * enforcement — not OS-level isolation. An agent with raw filesystem access
 * could bypass it. True unbypassable isolation is a later concern.
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";

import { DEFAULT_CAPABILITIES } from "./config.ts";
import { openDb } from "./db.ts";
import type { Environment } from "./env.ts";
import { RoomJailViolation, createRoomSandbox, realpathLoose, type RoomRootKind } from "./sandbox.ts";
import { effectiveSensitivity, withinCeiling, type Sensitivity } from "./sensitivity.ts";

// ── Capabilities ─────────────────────────────────────────────────────────────

/** Named capabilities a session can hold (string-valued for stable wire form). */
export enum Capability {
  READ_SKILL = "read_skill",
  LIST_SKILLS = "list_skills",
  SEARCH_SKILLS = "search_skills",
  ACTIVATE_SKILL = "activate_skill",
  DEACTIVATE_SKILL = "deactivate_skill",
  READ_SKILL_DIGEST = "read_skill_digest",
  MCP_ACCESS = "mcp_access",
  MCP_MERGE = "mcp_merge",
  DATA_READ = "data_read",
  FILE_READ = "file_read",
  FILE_WRITE = "file_write",
  SCHEDULE = "schedule",
  COMPACT = "compact",
  AUDIT_READ = "audit_read",
  CONTRACT_SUMMARY = "contract_summary",
  EXTERNAL_TOOL = "external_tool",
  EXECUTE_WORKFLOW = "execute_workflow",
  /** Unrestricted privilege (bypasses data/file room-gating). Bootstrap only. */
  ADMIN = "admin",
}

export { DEFAULT_CAPABILITIES };

export type Decision = "allowed" | "denied";

// ── Errors ───────────────────────────────────────────────────────────────────

export class AccessDenied extends Error {
  readonly session: AgentSession | null;
  readonly capability: string;
  readonly resource: string;
  constructor(
    message: string,
    options: { session?: AgentSession | null; capability?: string; resource?: string } = {},
  ) {
    super(message);
    this.name = "AccessDenied";
    this.session = options.session ?? null;
    this.capability = options.capability ?? "";
    this.resource = options.resource ?? "";
  }
}

// ── Agent session ────────────────────────────────────────────────────────────

let sessionCounter = 0;

export interface AgentSessionInit {
  room: string;
  agentId?: string;
  capabilities?: Iterable<string>;
  sessionId?: string;
  createdAt?: number;
  activeSkill?: string | null;
  /**
   * A CONFIGURED room whose skill list is empty grants nothing, instead of the
   * Core default of "no restriction configured ⇒ every skill". Core keeps that
   * default (a fresh single-user install relies on it); a network server sets
   * this, because there the default is a cross-room read: removing the last
   * skill from `finance` would let a `finance` token `read_skill` anything in the
   * pool. The unconfigured default room stays unrestricted either way.
   */
  strictRoom?: boolean;
  /**
   * The highest sensitivity label this session may be handed (see
   * sensitivity.ts). Absent = no ceiling. With a ceiling, an UNLABELED skill is
   * never delivered.
   */
  maxSensitivity?: Sensitivity | null;
}

/** A session with an identity and a fixed capability set. */
export class AgentSession {
  readonly room: string;
  readonly agentId: string;
  readonly capabilities: Set<string>;
  readonly sessionId: string;
  readonly createdAt: number;
  readonly strictRoom: boolean;
  /** Null = no ceiling. */
  readonly maxSensitivity: Sensitivity | null;
  activeSkill: string | null = null;
  activeSkillStartedAt: number | null = null;
  /** Governed contract summaries already shown in this session (pack@version:skill@version). */
  readonly contractSummariesSeen = new Set<string>();
  readonly contractSummaryCalls = new Map<string,string>();

  constructor(init: AgentSessionInit) {
    this.room = init.room;
    this.agentId = init.agentId ?? "";
    this.capabilities = new Set(init.capabilities ?? DEFAULT_CAPABILITIES);
    this.createdAt = init.createdAt ?? Date.now() / 1000;
    this.strictRoom = init.strictRoom ?? false;
    this.maxSensitivity = init.maxSensitivity ?? null;
    this.activeSkill = init.activeSkill ?? null;
    if (this.activeSkill) this.activeSkillStartedAt = this.createdAt;
    this.sessionId =
      init.sessionId ??
      createHash("sha256")
        .update(`${this.room}:${this.agentId}:${this.createdAt}:${sessionCounter++}`)
        .digest("hex")
        .slice(0, 16);
  }

  /** Spec compatibility alias for `sessionId`. */
  get id(): string {
    return this.sessionId;
  }

  has(capability: string): boolean {
    return this.capabilities.has(capability);
  }

  /** Throw {@link AccessDenied} if the capability is not held; audit on denial. */
  check(capability: string, resource = "", env?: Environment): void {
    if (!this.has(capability)) {
      if (env) {
        auditLog(env, this, {
          event: "capability_denied",
          capability,
          resource,
          decision: "denied",
          reason: `room '${this.room}' lacks '${capability}'`,
        });
      }
      throw new AccessDenied(
        `Agent in room '${this.room}' lacks capability '${capability}'` +
          (resource ? ` for '${resource}'` : ""),
        { session: this, capability, resource },
      );
    }
  }

  /** Skills allowed for this room (empty ⇒ no room-skill restriction). */
  roomSkills(env: Environment): Set<string> {
    return env.config.roomSkillSet(this.room);
  }

  /**
   * May this session's room load `skillName`?
   *
   * FAIL CLOSED ON AN UNKNOWN ROOM. `roomSkills` returns an empty set both for
   * a configured room that restricts nothing and for a room that isn't in
   * config at all, and "empty ⇒ unrestricted" applied to the second case is a
   * full isolation bypass: any unrecognized room string — an empty
   * `AGENT_ENV_ROOM`, a typo, or a client that passed the literal
   * `${AGENT_ENV_ROOM}` because it does not expand placeholders — read every
   * skill in the pool, across every room. Verified live 2026-07-23: an empty
   * room read a legal-room skill's full content while the correctly-scoped
   * `productivity` room was properly denied the same skill.
   *
   * The configured default room is exempt on a NON-strict (Core) session: a fresh
   * install legitimately runs in a default room (e.g. "general") that has no
   * `[skills.rooms.*]` section yet, and that has always meant "unrestricted" — see
   * skill-install.ts's isDefaultRoom branch, which likewise declines to write a
   * config entry for it. On a STRICT (server) session it grants nothing until it is
   * configured with a skill list. Every OTHER unconfigured room is an error state,
   * not a wildcard.
   */
  roomSkillAllowed(env: Environment, skillName: string): boolean {
    const configured = env.config.hasRoom(this.room);
    if (!configured && this.room !== env.config.skillDefaultRoom) {
      return false;
    }
    const allowed = this.roomSkills(env);
    // Empty list ⇒ "no restriction configured" — except on a strict (server)
    // session, where an empty room grants nothing. That includes the UNCONFIGURED
    // default room: "unrestricted" is a single-operator convenience (Core), but on a
    // server it would let a token for `general` read every room's skills.
    if (allowed.size === 0) return !this.strictRoom;
    return allowed.has(skillName);
  }

  /**
   * May this session be HANDED `skillName` (its label is within the session's
   * ceiling)? Always true without a ceiling. Labels resolve against `room`
   * (default: this session's room), so an ADMIN listing another room is judged by
   * that room's default.
   */
  sensitivityAllowed(env: Environment, skillName: string, room: string = this.room): boolean {
    if (this.maxSensitivity === null) return true;
    return withinCeiling(effectiveSensitivity(env.config, room, skillName), this.maxSensitivity);
  }

  /**
   * Drop skills this session may not see. On a strict (server) session,
   * visibility is the target room's explicit allowlist intersected with the
   * sensitivity ceiling — assigned/default-room enumeration must never name a
   * skill the session cannot read. Core keeps its single-operator behavior.
   */
  filterVisible<T extends { name: string }>(env: Environment, skills: T[], room: string = this.room): T[] {
    return skills.filter((s) => {
      if (this.strictRoom && !this.has(Capability.ADMIN)) {
        const allowed = env.config.roomSkillSet(room);
        if (!allowed.has(s.name)) return false;
      }
      return this.sensitivityAllowed(env, s.name, room);
    });
  }

  roomMcpAllowed(env: Environment, mcpServer: string): boolean {
    const servers = env.config.roomMcpServers(this.room);
    if (servers.length === 0) return false;
    return servers.includes(mcpServer);
  }
}

// ── Capability decorator / wrapper ───────────────────────────────────────────

/**
 * Wrap a tool function so its capability is enforced before it runs. The wrapped
 * function takes the {@link AgentSession} as its first argument (matches the
 * prototype's `require_capability` decorator; this is the building block Phase 3
 * `gate.ts` composes on).
 */
export function requireCapability<A extends unknown[], R>(
  capability: Capability | string,
  fn: (session: AgentSession, ...args: A) => R,
): (session: AgentSession, ...args: A) => R {
  return (session: AgentSession, ...args: A): R => {
    session.check(capability);
    return fn(session, ...args);
  };
}

// ── Per-resource enforcement ─────────────────────────────────────────────────

/** Full skill access check: capability + room membership. */
export function checkSkillAccess(
  session: AgentSession,
  env: Environment,
  skillName: string,
): boolean {
  if (!session.has(Capability.READ_SKILL)) return false;
  return session.roomSkillAllowed(env, skillName);
}

/** Full MCP access check: capability + room ownership of the server. */
export function checkMcpAccess(
  session: AgentSession,
  env: Environment,
  mcpServer: string,
): boolean {
  if (!session.has(Capability.MCP_ACCESS)) return false;
  return session.roomMcpAllowed(env, mcpServer);
}

/**
 * Does `path` resolve — symlinks followed, `..` applied to the resolved path —
 * inside the room's roots under `base`? An unsafe room name (empty, `..`,
 * separators) or any resolution failure is a denial.
 *
 * An unrooted session must be denied, not granted the shared parent: with no
 * room segment, `join(base, "data", "")` collapses to `${base}/data` and every
 * room's data would count as "within". {@link createRoomSandbox} rejects the
 * empty and traversal-shaped names outright.
 */
function roomContains(base: string, room: string, kind: RoomRootKind, path: string): boolean {
  try {
    return createRoomSandbox(base, room, kind).contains(path, base);
  } catch {
    return false;
  }
}

/** Data access: capability + the DB must resolve under `data/<room>/` (or ADMIN). */
export function checkDataAccess(
  session: AgentSession,
  dbPath: string,
  env?: Environment,
): boolean {
  if (!session.has(Capability.DATA_READ)) return false;
  // ADMIN is the only intended bypass, and it sits BEFORE the room guard so a
  // room-less bootstrap session keeps its explicit escalation.
  if (session.has(Capability.ADMIN)) return true;
  const base = env ? env.root : homedir();
  return roomContains(base, session.room, "data", dbPath);
}

/**
 * File access: capability + the path must resolve under `rooms/<room>/` or
 * `workspace/<room>/` (or ADMIN). Symlink-safe: see sandbox.ts.
 */
export function checkFileAccess(
  session: AgentSession,
  filePath: string,
  mode: "read" | "write" = "read",
  env?: Environment,
): boolean {
  const cap = mode === "write" ? Capability.FILE_WRITE : Capability.FILE_READ;
  if (!session.has(cap)) return false;
  if (session.has(Capability.ADMIN)) return true;
  const base = env ? env.root : homedir();
  return roomContains(base, session.room, "files", filePath);
}

/** Cap audited paths so a hostile caller cannot bloat the audit table. */
function auditableResource(path: string): string {
  return path.length > 512 ? `${path.slice(0, 509)}...` : path;
}

function enforceRoomPath(
  session: AgentSession,
  path: string,
  cap: Capability,
  kind: RoomRootKind,
  env: Environment | undefined,
): string {
  // Capability first: throws AccessDenied (and audits it) when not held.
  session.check(cap, auditableResource(path), env);
  const base = env ? env.root : homedir();
  if (session.has(Capability.ADMIN)) return realpathLoose(path, base);
  try {
    return createRoomSandbox(base, session.room, kind).resolve(path, base);
  } catch (err) {
    if (err instanceof RoomJailViolation && env) {
      auditLog(env, session, {
        event: "room_jail_violation",
        capability: cap,
        resource: auditableResource(path),
        decision: "denied",
        reason: err.reason,
      });
    }
    throw err;
  }
}

/**
 * Throwing, auditing form of {@link checkFileAccess} for a tool gateway: returns
 * the REAL path to open, or throws {@link AccessDenied} (missing capability) /
 * {@link RoomJailViolation} (path leaves the room; audited as
 * `room_jail_violation`). Open the returned path, not the caller's string.
 */
export function enforceFileAccess(
  session: AgentSession,
  filePath: string,
  mode: "read" | "write" = "read",
  env?: Environment,
): string {
  return enforceRoomPath(
    session,
    filePath,
    mode === "write" ? Capability.FILE_WRITE : Capability.FILE_READ,
    "files",
    env,
  );
}

/** Throwing, auditing form of {@link checkDataAccess}; see {@link enforceFileAccess}. */
export function enforceDataAccess(session: AgentSession, dbPath: string, env?: Environment): string {
  return enforceRoomPath(session, dbPath, Capability.DATA_READ, "data", env);
}

// ── Audit logging ────────────────────────────────────────────────────────────
// Schema satisfies the contract columns (decision, reason) and keeps the
// prototype's agent_id / event for fidelity.

const AUDIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp REAL NOT NULL,
    session_id TEXT NOT NULL,
    room TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL DEFAULT '',
    event TEXT NOT NULL DEFAULT '',
    capability TEXT NOT NULL DEFAULT '',
    resource TEXT NOT NULL DEFAULT '',
    decision TEXT NOT NULL DEFAULT 'denied',
    reason TEXT NOT NULL DEFAULT '',
    prev_hash TEXT NOT NULL DEFAULT '',
    entry_hash TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_audit_session ON audit_log(session_id);
CREATE INDEX IF NOT EXISTS idx_audit_room ON audit_log(room);
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);
`;

export interface AuditEntry {
  id: number;
  timestamp: number;
  sessionId: string;
  room: string;
  agentId: string;
  event: string;
  capability: string;
  resource: string;
  decision: Decision;
  reason: string;
  prevHash: string;
  entryHash: string;
}

export interface AuditLogInput {
  event: string;
  capability?: string;
  resource?: string;
  decision?: Decision;
  reason?: string;
}

/**
 * The audit log's long-lived, cached connection (one per `isolation.db` path).
 * Audit writes are append-only inserts; sharing a single connection means an
 * in-process denial is serialized and immediately visible to the next
 * `auditRead`/`denialsToday`, and (with `busy_timeout`) concurrent writers from
 * other connections wait rather than dropping the row — denials always land.
 */
function auditDb(env: Environment): Database {
  const path = env.isolationDb;
  mkdirSync(dirname(path), { recursive: true });
  // `isolationDb` is now shared with approval.ts's grant store (same physical
  // file), and db.ts's cache runs `init` only on the FIRST open of a given
  // path — whichever module opens it first wins, the other's init is skipped.
  // So AUDIT_SCHEMA must not live only inside `init`: if approval.ts's
  // grantDb() opens this path first, an init-only AUDIT_SCHEMA would never
  // run and every audit write would throw "no such table". `CREATE TABLE IF
  // NOT EXISTS` is idempotent and cheap, so run it unconditionally instead —
  // correct regardless of which module opens the connection first.
  const db = openDb(path, (d) => {
    // busy_timeout before journal_mode — see compaction.ts: the WAL switch can
    // need recovery, and a concurrent first-open without the timeout set fails
    // immediately with SQLITE_BUSY_RECOVERY instead of waiting for the lock.
    d.exec("PRAGMA busy_timeout = 5000");
    d.exec("PRAGMA journal_mode = WAL");
  }).db;
  db.exec(AUDIT_SCHEMA);
  const cols = new Set((db.query("PRAGMA table_info(audit_log)").all() as Array<{name:string}>).map((c)=>c.name));
  for (const [name, ddl] of [["prev_hash","prev_hash TEXT NOT NULL DEFAULT ''"],["entry_hash","entry_hash TEXT NOT NULL DEFAULT ''"]] as const) {
    if (!cols.has(name)) {
      try { db.exec(`ALTER TABLE audit_log ADD COLUMN ${ddl}`); }
      catch (err) { if (!String((err as Error).message).includes("duplicate column")) throw err; }
    }
  }
  db.exec("CREATE TABLE IF NOT EXISTS audit_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const marker = db.query("SELECT value FROM audit_meta WHERE key='chain_v1'").get() as any;
  const legacy = marker ? [] : db.query("SELECT * FROM audit_log WHERE entry_hash = '' ORDER BY id ASC").all() as Array<any>;
  if (!marker) { const tx = db.transaction(() => {
    let prev = (db.query("SELECT entry_hash FROM audit_log WHERE entry_hash != '' ORDER BY id DESC LIMIT 1").get() as any)?.entry_hash ?? "";
    // Backfill only a legacy prefix in id order; rows after a hashed row keep chain order by id.
    const all = db.query("SELECT * FROM audit_log ORDER BY id ASC").all() as Array<any>;
    prev = "";
    for (const row of all) {
      if (!row.entry_hash) {
        const hash = auditHash(prev, row);
        db.query("UPDATE audit_log SET prev_hash = ?, entry_hash = ? WHERE id = ?").run(prev, hash, row.id);
        prev = hash;
      } else prev = row.entry_hash;
    }
    db.query("INSERT OR IGNORE INTO audit_meta (key,value) VALUES ('chain_v1','1')").run();
  }); tx.immediate(); }
  return db;
}

function auditHash(prev: string, row: {timestamp:number;session_id:string;room:string;agent_id:string;event:string;capability:string;resource:string;decision:string;reason:string}): string {
  const parts=[prev,String(row.timestamp),row.session_id,row.room,row.agent_id,row.event,row.capability,row.resource,row.decision,row.reason]; return createHash("sha256").update(parts.map((x)=>`${x.length}:${x}`).join("|")).digest("hex");
}

/** Record an audit event. Defaults to a "denied" decision (deny-by-default). */
export function auditLog(env: Environment, session: AgentSession, input: AuditLogInput): void {
  const db = auditDb(env);
  const run = db.transaction(() => {
    const row = {
      timestamp: Date.now() / 1000,
      session_id: session.sessionId,
      room: session.room,
      agent_id: session.agentId,
      event: input.event,
      capability: input.capability ?? "",
      resource: input.resource ?? "",
      decision: input.decision ?? "denied",
      reason: input.reason ?? "",
    };
    const prev = (db.query("SELECT entry_hash FROM audit_log ORDER BY id DESC LIMIT 1").get() as any)?.entry_hash ?? "";
    const hash = auditHash(prev, row);
    db.query(`INSERT INTO audit_log (timestamp, session_id, room, agent_id, event, capability, resource, decision, reason, prev_hash, entry_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.timestamp,row.session_id,row.room,row.agent_id,row.event,row.capability,row.resource,row.decision,row.reason,prev,hash);
  });
  run.immediate();
}

export function auditVerify(env: Environment): { ok: boolean; checked: number; badId?: number } {
  const rows = auditDb(env).query("SELECT * FROM audit_log ORDER BY id ASC").all() as Array<any>;
  let prev = "";
  for (const row of rows) {
    if (row.prev_hash !== prev || row.entry_hash !== auditHash(prev, row)) return { ok: false, checked: rows.length, badId: row.id };
    prev = row.entry_hash;
  }
  return { ok: true, checked: rows.length };
}

/** Read recent audit entries, optionally filtered by room. */
export function auditRead(
  env: Environment,
  options: { room?: string; agentId?: string; sessionId?: string; limit?: number } = {},
): AuditEntry[] {
  // Non-negative: SQLite treats a negative LIMIT as "no limit".
  const limit = Math.max(0, Math.trunc(options.limit ?? 50));
  const db = auditDb(env);
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (options.room) {
    where.push("room = ?");
    params.push(options.room);
  }
  if (options.agentId !== undefined) {
    where.push("agent_id = ?");
    params.push(options.agentId);
  }
  if (options.sessionId !== undefined) {
    where.push("session_id = ?");
    params.push(options.sessionId);
  }
  const rows = db
    .query(`SELECT * FROM audit_log${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY timestamp DESC LIMIT ?`)
    .all(...params, limit) as AuditRow[];
  return rows.map(rowToAudit);
}

/** Count denied access attempts today (since UTC midnight). */
export function auditDenialsToday(env: Environment, room?: string): number {
  const nowSec = Date.now() / 1000;
  const todayStart = nowSec - (nowSec % 86400);
  const db = auditDb(env);
  const row = room
    ? (db
        .query(
          "SELECT COUNT(*) AS n FROM audit_log WHERE timestamp >= ? AND room = ? AND decision = 'denied'",
        )
        .get(todayStart, room) as { n: number })
    : (db
        .query("SELECT COUNT(*) AS n FROM audit_log WHERE timestamp >= ? AND decision = 'denied'")
        .get(todayStart) as { n: number });
  return row.n;
}

interface AuditRow {
  id: number;
  timestamp: number;
  session_id: string;
  room: string;
  agent_id: string;
  event: string;
  capability: string;
  resource: string;
  decision: string;
  reason: string;
  prev_hash?: string;
  entry_hash?: string;
}

function rowToAudit(r: AuditRow): AuditEntry {
  return {
    id: r.id,
    timestamp: r.timestamp,
    sessionId: r.session_id,
    room: r.room,
    agentId: r.agent_id,
    event: r.event,
    capability: r.capability,
    resource: r.resource,
    decision: r.decision as Decision,
    reason: r.reason,
    prevHash: r.prev_hash ?? "",
    entryHash: r.entry_hash ?? "",
  };
}

// ── Session factory ──────────────────────────────────────────────────────────

export interface CreateSessionOptions {
  room: string;
  agentId?: string;
  /** Explicit capabilities; otherwise resolved from config, then the baseline. */
  capabilities?: Iterable<string>;
  /** Resolves room capabilities from config and enables audit logging. */
  env?: Environment;
  sessionId?: string;
  createdAt?: number;
  /** See {@link AgentSessionInit.strictRoom}. */
  strictRoom?: boolean;
  /** See {@link AgentSessionInit.maxSensitivity}. */
  maxSensitivity?: Sensitivity | null;
}

/**
 * Create an agent session with room-resolved capabilities. Logs creation to the
 * audit trail when `env` is provided.
 */
export function createSession(options: CreateSessionOptions): AgentSession {
  const capabilities =
    options.capabilities ??
    (options.env ? options.env.config.roomCapabilities(options.room) : DEFAULT_CAPABILITIES);

  const session = new AgentSession({
    room: options.room,
    agentId: options.agentId,
    capabilities,
    sessionId: options.sessionId,
    createdAt: options.createdAt,
    ...(options.strictRoom ? { strictRoom: true } : {}),
    ...(options.maxSensitivity ? { maxSensitivity: options.maxSensitivity } : {}),
  });

  if (options.env) {
    auditLog(options.env, session, {
      event: "session_created",
      decision: "allowed",
      reason: `room=${options.room} caps=${[...session.capabilities].sort().join(",")}`,
    });
  }
  return session;
}
