/**
 * tenants.ts — Multi-tenant control plane: tenants, bearer tokens, and the
 * per-tenant {@link Environment}.
 *
 * Harbor Core trusts its caller: identity is `AGENT_ENV_ROOM` /
 * `AGENT_ENV_SESSION` in the process environment, which the launching operator
 * controls. A network service cannot — the caller controls every byte it sends.
 * So in Server mode identity comes from a CREDENTIAL:
 *
 *     bearer token  →  (tenant, room, optional capability ceiling)
 *
 * and the room is FIXED by the token; a client cannot choose or change it.
 *
 * Layout, under one data directory:
 *
 *     <data>/control.db                     tenants + token hashes (SQLite)
 *     <data>/tenants/<tenant-id>/           that tenant's Environment root:
 *         .agent-env/  .agents/skills/  rooms/  workspace/  data/  archive/
 *
 * Each tenant therefore has its own skill pool, config, audit log, budgets and
 * session store — there is no shared table to leak across.
 *
 * Token hygiene:
 *  - `hbr_<id>_<secret>`; the secret is 256 random bits, shown ONCE at creation.
 *  - Only SHA-256(secret) is stored; the id is a public handle for list/revoke.
 *  - Comparison is constant-time, and an unknown id still costs a hash, so a
 *    caller cannot enumerate ids by timing.
 *  - Every failure is one opaque result for the client; the specific reason is
 *    for the operator's log only.
 *  - `admin` (the room-gate bypass) cannot be put on a token unless the operator
 *    passes `allowAdmin`, and is stripped from a session otherwise even if a
 *    room's config lists it.
 *
 * People, not just tokens. A token may name a `principal` (the human it was
 * issued to). Every audit row for that session then carries the person, the
 * operator can suspend or revoke a person in one step (offboarding), and daily
 * delivery quotas are counted per person — so a person cannot multiply their
 * allowance by holding several tokens or opening several sessions.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { Database } from "bun:sqlite";

import { Config } from "./config.ts";
import { ConfigEditError, ensureRoomInConfig } from "./config-edit.ts";
import { closeDbsUnder, openDb } from "./db.ts";
import { Environment } from "./env.ts";
import { Capability } from "./isolation.ts";
import { isRealPathWithin, isValidRoomName } from "./sandbox.ts";
import { isSensitivity, SENSITIVITIES, type Sensitivity } from "./sensitivity.ts";

/** 3–40 chars, lowercase alphanumerics and hyphens, not starting/ending with a hyphen. */
export const TENANT_ID_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
export const TOKEN_PREFIX = "hbr_";
/** A person: letters, digits and `._@+-` (so an email address works), 1–128 chars. */
export const PRINCIPAL_RE = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,127}$/;
const TOKEN_RE = /^hbr_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;
/** `last_used_at` is written at most this often per token (no write per request). */
const LAST_USED_GRANULARITY_S = 60;

export type TenantStatus = "active" | "suspended";

export type TenantErrorCode =
  | "invalid_tenant_id"
  | "tenant_exists"
  | "no_such_tenant"
  | "invalid_room"
  | "unknown_room"
  | "invalid_capability"
  | "admin_not_allowed"
  | "no_such_token"
  | "config_escape"
  | "invalid_ttl"
  | "invalid_principal"
  | "invalid_sensitivity"
  | "no_such_principal"
  | "principal_suspended"
  | "invalid_quota"
  | "invalid_delegate";

export class TenantError extends Error {
  readonly code: TenantErrorCode;
  constructor(code: TenantErrorCode, message: string) {
    super(message);
    this.name = "TenantError";
    this.code = code;
  }
}

export interface TenantRecord {
  id: string;
  status: TenantStatus;
  note: string;
  createdAt: number;
}

export type PrincipalStatus = "active" | "suspended";

export interface PrincipalRecord {
  tenantId: string;
  id: string;
  status: PrincipalStatus;
  createdAt: number;
  /** Tokens not revoked (expiry not considered). */
  activeTokens: number;
  /** Delivered today (UTC), summed over all this person's tokens and sessions. */
  usedTokensToday: number;
  usedReadsToday: number;
}

/**
 * What a house agent may do FOR one person: the room it works in, how sensitive
 * a thing it may hand them, and how much per day. One grant per person.
 */
export interface GrantRecord {
  tenantId: string;
  principal: string;
  room: string;
  /** The highest sensitivity the person may be handed through a delegate. Required: no implicit "everything". */
  clearance: Sensitivity;
  dailyTokenQuota: number | null;
  dailyReadQuota: number | null;
  updatedAt: number;
}

export interface SetGrantOptions {
  room: string;
  clearance: Sensitivity;
  dailyTokenQuota?: number;
  dailyReadQuota?: number;
}

/** Why a delegated request was refused — for the operator's log, never for the client. */
export type DelegationFailure = "invalid_person" | "unknown_person" | "person_suspended" | "no_grant" | "room_unavailable";

export type DelegationResult =
  | {
      ok: true;
      principal: string;
      room: string;
      clearance: Sensitivity;
      dailyTokenQuota: number | null;
      dailyReadQuota: number | null;
    }
  | { ok: false; reason: DelegationFailure };

export interface TokenRecord {
  id: string;
  tenantId: string;
  room: string;
  label: string;
  /** The person this token was issued to ("" if none). */
  principal: string;
  /** Skill-content tokens this token's holder may receive per UTC day (null = unlimited). */
  dailyTokenQuota: number | null;
  /** Skill loads per UTC day (null = unlimited). */
  dailyReadQuota: number | null;
  /** Highest sensitivity label this token may be handed (null = no ceiling). */
  maxSensitivity: Sensitivity | null;
  /**
   * A house-agent token: it has no room, person, quota or ceiling of its own and
   * acts only FOR a named person, with that person's grant (see {@link GrantRecord}).
   */
  delegate: boolean;
  /** Capability ceiling; null = whatever the room's config grants. */
  capabilities: string[] | null;
  adminAllowed: boolean;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
}

export interface CreateTokenOptions {
  tenantId: string;
  /** The room (required, except for a delegate token, which has none). */
  room?: string;
  label?: string;
  /** Lifetime in seconds; omit for a non-expiring token. */
  ttlSeconds?: number;
  /** Ceiling on the room's capabilities (must be known capability names). */
  capabilities?: string[];
  /** Permit `admin` in `capabilities`. Off by default. */
  allowAdmin?: boolean;
  /** Skip the "room must be configured" check (a room configured later). */
  allowUnconfiguredRoom?: boolean;
  /** The person this token is for. Enables per-person audit, suspend/revoke and shared quotas. */
  principal?: string;
  /**
   * Cap on skill-content tokens delivered per UTC day, counted across ALL of the
   * principal's tokens and sessions (per token when there is no principal).
   */
  dailyTokenQuota?: number;
  /** Cap on skill loads (`read_skill` + `activate_skill`) per UTC day, same accounting. */
  dailyReadQuota?: number;
  /**
   * Highest sensitivity a skill may carry to be delivered to this token. Above it
   * is hidden and refused; unlabeled is refused too (see sensitivity.ts). Omit for
   * no ceiling.
   */
  maxSensitivity?: Sensitivity;
  /**
   * Issue a delegate (house-agent) token. It must not name a room, person, quota
   * or ceiling — each request carries the person it acts for, and that person's
   * grant supplies all of them — and it can never carry `admin`.
   */
  delegate?: boolean;
}

/** Why authentication failed — for the operator's log, never for the client. */
export type AuthFailure =
  | "malformed"
  | "unknown_token"
  | "bad_secret"
  | "revoked"
  | "expired"
  | "unknown_tenant"
  | "tenant_suspended"
  | "principal_suspended";

export type AuthResult =
  | {
      ok: true;
      tenantId: string;
      room: string;
      tokenId: string;
      /** Capability ceiling from the token, or null. */
      capabilities: string[] | null;
      adminAllowed: boolean;
      /** The person the token was issued to, or "". */
      principal: string;
      dailyTokenQuota: number | null;
      dailyReadQuota: number | null;
      /** Highest sensitivity label the token may be handed, or null for none. */
      maxSensitivity: Sensitivity | null;
      /** A house-agent token: the person, room, ceiling and quotas come from a grant, per request. */
      delegate: boolean;
    }
  | { ok: false; reason: AuthFailure };

/** Limits for {@link ControlPlane.chargeUsage}; null = unlimited. */
export interface UsageLimits {
  tokens: number | null;
  reads: number | null;
}

export type ChargeResult =
  | { ok: true; usedTokens: number; usedReads: number }
  | { ok: false; reason: string; usedTokens: number; usedReads: number };

export interface PackEntitlement {
  tenantId: string;
  packId: string;
  version: string;
  previousVersion: string | null;
  /** Room scope; empty means every room in the tenant. */
  room: string;
  updatedAt: number;
}
export interface GovernedApproval {
  id: string;
  tenantId: string;
  principal: string;
  approver: string;
  packId: string;
  contractId: string;
  contractVersion: string;
  tool: string;
  inputHash: string;
  level: string;
  room: string;
  expiresAt: number;
  usedAt: number | null;
  createdAt: number;
}
export interface ControlAuditEvent {
  id: number;
  tenantId: string;
  event: string;
  resource: string;
  detail: string;
  createdAt: number;
  prevHash: string;
  entryHash: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (
  id         TEXT PRIMARY KEY,
  status     TEXT NOT NULL DEFAULT 'active',
  note       TEXT NOT NULL DEFAULT '',
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  room          TEXT NOT NULL,
  label         TEXT NOT NULL DEFAULT '',
  secret_hash   TEXT NOT NULL,
  capabilities  TEXT,
  admin_allowed INTEGER NOT NULL DEFAULT 0,
  created_at    REAL NOT NULL,
  expires_at    REAL,
  revoked_at    REAL,
  last_used_at  REAL,
  principal          TEXT NOT NULL DEFAULT '',
  daily_token_quota  INTEGER,
  daily_read_quota   INTEGER,
  max_sensitivity    TEXT,
  delegate           INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tokens_tenant ON tokens(tenant_id);
CREATE TABLE IF NOT EXISTS principals (
  tenant_id  TEXT NOT NULL REFERENCES tenants(id),
  id         TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active',
  created_at REAL NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE IF NOT EXISTS grants (
  tenant_id         TEXT NOT NULL REFERENCES tenants(id),
  principal         TEXT NOT NULL,
  room              TEXT NOT NULL,
  clearance         TEXT NOT NULL,
  daily_token_quota INTEGER,
  daily_read_quota  INTEGER,
  updated_at        REAL NOT NULL,
  PRIMARY KEY (tenant_id, principal)
);
CREATE TABLE IF NOT EXISTS usage (
  tenant_id TEXT NOT NULL,
  subject   TEXT NOT NULL,
  day       TEXT NOT NULL,
  tokens    INTEGER NOT NULL DEFAULT 0,
  reads     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, subject, day)
);
CREATE TABLE IF NOT EXISTS pack_entitlements (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  pack_id   TEXT NOT NULL,
  version   TEXT NOT NULL,
  previous_version TEXT,
  room      TEXT NOT NULL DEFAULT '',
  updated_at REAL NOT NULL,
  PRIMARY KEY (tenant_id, pack_id)
);
CREATE TABLE IF NOT EXISTS governed_approvals (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  principal TEXT NOT NULL,
  approver TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  contract_version TEXT NOT NULL,
  tool TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'human',
  room TEXT NOT NULL DEFAULT '',
  expires_at REAL NOT NULL,
  used_at REAL,
  created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_governed_approvals_tenant ON governed_approvals(tenant_id, expires_at);
CREATE TABLE IF NOT EXISTS control_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  event TEXT NOT NULL,
  resource TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at REAL NOT NULL,
  prev_hash TEXT NOT NULL DEFAULT '',
  entry_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_control_audit_tenant ON control_audit(tenant_id, id);
CREATE TABLE IF NOT EXISTS governed_idempotency (
  key TEXT PRIMARY KEY,
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS control_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

/** The UTC calendar day (YYYY-MM-DD) that quotas reset on. */
export function utcDay(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

/**
 * Who a delivery quota is counted against: the person when the token names one
 * (so several tokens share one allowance), else the token itself.
 */
export function usageSubject(principal: string, tokenId: string): string {
  return principal ? `p:${principal}` : `t:${tokenId}`;
}

const sha256 = (v: string): Buffer => createHash("sha256").update(v).digest();
const nowSec = (): number => Date.now() / 1000;

interface TenantRow {
  id: string;
  status: string;
  note: string;
  created_at: number;
}
interface TokenRow {
  id: string;
  tenant_id: string;
  room: string;
  label: string;
  secret_hash: string;
  capabilities: string | null;
  admin_allowed: number;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  last_used_at: number | null;
  principal: string;
  daily_token_quota: number | null;
  daily_read_quota: number | null;
  max_sensitivity: string | null;
  delegate: number;
}
interface GrantRow {
  tenant_id: string;
  principal: string;
  room: string;
  clearance: string;
  daily_token_quota: number | null;
  daily_read_quota: number | null;
  updated_at: number;
}
interface PrincipalRow {
  tenant_id: string;
  id: string;
  status: string;
  created_at: number;
}

const toTenant = (r: TenantRow): TenantRecord => ({
  id: r.id,
  status: r.status === "suspended" ? "suspended" : "active",
  note: r.note,
  createdAt: r.created_at,
});
// A stored clearance that is not a tier (a hand-edited database) is the LOWEST one.
const clearanceOf = (v: string): Sensitivity => (isSensitivity(v) ? v : "public");
const toGrant = (r: GrantRow): GrantRecord => ({
  tenantId: r.tenant_id,
  principal: r.principal,
  room: r.room,
  clearance: clearanceOf(r.clearance),
  dailyTokenQuota: r.daily_token_quota ?? null,
  dailyReadQuota: r.daily_read_quota ?? null,
  updatedAt: r.updated_at,
});
const toToken = (r: TokenRow): TokenRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  room: r.room,
  label: r.label,
  principal: r.principal ?? "",
  dailyTokenQuota: r.daily_token_quota ?? null,
  dailyReadQuota: r.daily_read_quota ?? null,
  // A stored value that is not a tier (a hand-edited database) becomes the LOWEST
  // ceiling, never "no ceiling".
  maxSensitivity: r.max_sensitivity == null ? null : isSensitivity(r.max_sensitivity) ? r.max_sensitivity : "public",
  delegate: r.delegate === 1,
  capabilities: r.capabilities === null ? null : (JSON.parse(r.capabilities) as string[]),
  adminAllowed: r.admin_allowed === 1,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  revokedAt: r.revoked_at,
  lastUsedAt: r.last_used_at,
});

const KNOWN_CAPABILITIES = new Set<string>(Object.values(Capability));

/** Render a token's public handle (safe to log): `hbr_<id>_…`. */
export function tokenHandle(id: string): string {
  return `${TOKEN_PREFIX}${id}_…`;
}

interface CachedEnv {
  env: Environment;
  configMtimeMs: number;
}

/** The control plane for one data directory. */
export class ControlPlane {
  readonly dataDir: string;
  private readonly db: Database;
  private readonly envCache = new Map<string, CachedEnv>();

  constructor(dataDir: string) {
    this.dataDir = resolve(dataDir);
    mkdirSync(this.dataDir, { recursive: true });
    mkdirSync(this.tenantsDir, { recursive: true });
    this.db = openDb(join(this.dataDir, "control.db"), (d) => {
      d.exec("PRAGMA busy_timeout = 5000");
      d.exec("PRAGMA journal_mode = WAL");
      d.exec("PRAGMA foreign_keys = ON");
    }).db;
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /**
   * Bring a control.db created by an earlier release up to date. `CREATE TABLE
   * IF NOT EXISTS` never alters an existing table, so columns added later are
   * added here, idempotently (and tolerant of two processes racing to do it).
   */
  private migrate(): void {
    const have = new Set(
      (this.db.query("PRAGMA table_info(tokens)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const add = (name: string, ddl: string): void => {
      if (have.has(name)) return;
      try {
        this.db.exec(`ALTER TABLE tokens ADD COLUMN ${ddl}`);
      } catch (err) {
        if (!String((err as Error).message).includes("duplicate column")) throw err;
      }
    };
    add("principal", "principal TEXT NOT NULL DEFAULT ''");
    add("daily_token_quota", "daily_token_quota INTEGER");
    add("daily_read_quota", "daily_read_quota INTEGER");
    add("max_sensitivity", "max_sensitivity TEXT");
    add("delegate", "delegate INTEGER NOT NULL DEFAULT 0");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_tokens_principal ON tokens(tenant_id, principal)");
    const addColumn = (table: string, name: string, ddl: string): void => {
      const cols = new Set((this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      if (cols.has(name)) return;
      try { this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`); }
      catch (err) { if (!String((err as Error).message).includes("duplicate column")) throw err; }
    };
    addColumn("pack_entitlements", "room", "room TEXT NOT NULL DEFAULT ''");
    addColumn("control_audit", "prev_hash", "prev_hash TEXT NOT NULL DEFAULT ''");
    addColumn("control_audit", "entry_hash", "entry_hash TEXT NOT NULL DEFAULT ''");
    addColumn("governed_approvals", "level", "level TEXT NOT NULL DEFAULT 'human'");
    addColumn("governed_approvals", "room", "room TEXT NOT NULL DEFAULT ''");
    this.backfillControlAuditChain();
  }

  get tenantsDir(): string {
    return join(this.dataDir, "tenants");
  }

  /** Cheap liveness probe for /readyz. */
  ping(): boolean {
    try {
      return (this.db.query("SELECT 1 AS ok").get() as { ok: number }).ok === 1;
    } catch {
      return false;
    }
  }

  // ── Tenants ────────────────────────────────────────────────────────────────

  static isValidTenantId(id: string): boolean {
    return TENANT_ID_RE.test(id);
  }

  /** Where the tenant's `config.toml` lives (it may not exist yet for an unseeded tenant). */
  tenantConfigPath(id: string): string {
    return join(this.tenantRoot(id), ".agent-env", "config.toml");
  }

  /** The tenant's Environment root. Validates the id first: it becomes a path segment. */
  tenantRoot(id: string): string {
    if (!TENANT_ID_RE.test(id)) throw new TenantError("invalid_tenant_id", `invalid tenant id: ${JSON.stringify(id)}`);
    return join(this.tenantsDir, id);
  }

  createTenant(id: string, options: { note?: string } = {}): TenantRecord {
    const root = this.tenantRoot(id);
    if (this.getTenant(id)) throw new TenantError("tenant_exists", `tenant '${id}' already exists`);
    for (const sub of [".agent-env", ".agents/skills", "rooms", "workspace", "data", "archive"]) {
      mkdirSync(join(root, sub), { recursive: true });
    }
    // Seed the tenant's config so the ordinary CLI can manage it safely:
    // `harbor skill-install --config <this file> ...` roots at `paths.home`,
    // which would otherwise default to the OPERATOR's home directory. (The
    // server itself never reads `paths.home` — it roots every tenant explicitly.)
    // `wx`: never overwrite a config that is already there.
    try {
      writeFileSync(
        this.tenantConfigPath(id),
        `# Harbor tenant "${id}". Manage with: harbor <command> --config <this file>\n` +
          `[paths]\nhome = ${JSON.stringify(root)}\n`,
        { flag: "wx" },
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    try {
      this.db
        .query("INSERT INTO tenants (id, status, note, created_at) VALUES (?, 'active', ?, ?)")
        .run(id, options.note ?? "", nowSec());
    } catch (err) {
      // Lost a create/create race between two processes: the PRIMARY KEY caught it.
      if (this.getTenant(id)) throw new TenantError("tenant_exists", `tenant '${id}' already exists`);
      throw err;
    }
    return this.requireTenant(id);
  }

  /**
   * Create a room for a tenant: `rooms/<room>/room_rules.md` on disk and an
   * empty `[skills.rooms.<room>]` in the tenant's config. This is what the
   * existing `skill-install --room` requires to already exist, and what
   * `createToken` requires to be configured. Idempotent; never overwrites an
   * existing `room_rules.md`.
   *
   * The new room holds NO skills. On a server session that means "nothing is
   * readable" (see `strictRoom` in isolation.ts) until skills are installed.
   */
  createRoom(tenantId: string, room: string, options: { description?: string } = {}): { created: boolean } {
    this.requireTenant(tenantId);
    if (!isValidRoomName(room)) {
      throw new TenantError("invalid_room", `invalid room name: ${JSON.stringify(room)}`);
    }
    const root = this.tenantRoot(tenantId);
    const roomDir = join(root, "rooms", room);
    mkdirSync(roomDir, { recursive: true });
    let created = false;
    try {
      writeFileSync(
        join(roomDir, "room_rules.md"),
        `# ${room}\n\n${options.description ? `${options.description}\n\n` : ""}Rules for the ${room} room.\n`,
        { flag: "wx" },
      );
      created = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    try {
      const env = new Environment(root, Config.load(this.tenantConfigPath(tenantId)), this.tenantConfigPath(tenantId));
      if (ensureRoomInConfig(env, room).changed) created = true;
    } catch (err) {
      if (err instanceof ConfigEditError) throw new TenantError("invalid_room", err.message);
      throw err;
    }
    this.envCache.delete(tenantId);
    return { created };
  }

  getTenant(id: string): TenantRecord | null {
    const row = this.db.query("SELECT * FROM tenants WHERE id = ?").get(id) as TenantRow | null;
    return row ? toTenant(row) : null;
  }

  private requireTenant(id: string): TenantRecord {
    const t = this.getTenant(id);
    if (!t) throw new TenantError("no_such_tenant", `no such tenant: ${JSON.stringify(id)}`);
    return t;
  }

  listTenants(): TenantRecord[] {
    return (this.db.query("SELECT * FROM tenants ORDER BY created_at, id").all() as TenantRow[]).map(toTenant);
  }

  /** Suspend or resume a tenant: every token it holds stops authenticating (or resumes). */
  setTenantStatus(id: string, status: TenantStatus): TenantRecord {
    this.requireTenant(id);
    this.db.query("UPDATE tenants SET status = ? WHERE id = ?").run(status, id);
    return this.requireTenant(id);
  }

  // ── Tokens ─────────────────────────────────────────────────────────────────

  /**
   * Mint a token. The returned `token` is the ONLY time the secret exists in
   * plaintext — it is not stored and cannot be recovered.
   */
  createToken(options: CreateTokenOptions): { token: string; record: TokenRecord } {
    this.requireTenant(options.tenantId);
    const delegate = options.delegate === true;
    if (delegate) {
      // A delegate acts FOR a person with THEIR grant. Anything it carried itself
      // would be a second, competing source of entitlement — and `admin` would
      // make a token that can act as anyone unbounded.
      const own = [
        options.room ? "a room" : "",
        options.principal !== undefined ? "a person" : "",
        options.maxSensitivity !== undefined ? "a sensitivity ceiling" : "",
        options.dailyTokenQuota !== undefined || options.dailyReadQuota !== undefined ? "quotas" : "",
        options.allowAdmin || options.capabilities?.includes(Capability.ADMIN) ? "admin" : "",
      ].filter(Boolean);
      if (own.length > 0) {
        throw new TenantError(
          "invalid_delegate",
          `a delegate token acts for a person with that person's grant; it cannot carry ${own.join(", ")}`,
        );
      }
    } else {
      const room = options.room ?? "";
      if (!isValidRoomName(room)) {
        throw new TenantError("invalid_room", `invalid room name: ${JSON.stringify(options.room)}`);
      }
      if (!options.allowUnconfiguredRoom) {
        const cfg = this.tenantEnvironment(options.tenantId).config;
        if (!cfg.hasRoom(room) && room !== cfg.skillDefaultRoom) {
          throw new TenantError(
            "unknown_room",
            `room '${room}' is not configured for tenant '${options.tenantId}' ` +
              `(configured: ${Object.keys(cfg.roomSkills).join(", ") || "none"}; default: ${cfg.skillDefaultRoom})`,
          );
        }
      }
    }
    let capabilities: string[] | null = null;
    if (options.capabilities) {
      const unique = [...new Set(options.capabilities)];
      for (const c of unique) {
        if (!KNOWN_CAPABILITIES.has(c)) throw new TenantError("invalid_capability", `unknown capability: ${JSON.stringify(c)}`);
      }
      if (unique.includes(Capability.ADMIN) && !options.allowAdmin) {
        throw new TenantError("admin_not_allowed", "the 'admin' capability bypasses room gating; pass allowAdmin to grant it");
      }
      capabilities = unique;
    }
    if (options.ttlSeconds !== undefined && !(Number.isFinite(options.ttlSeconds) && options.ttlSeconds > 0)) {
      throw new TenantError("invalid_ttl", "ttlSeconds must be a positive number");
    }
    for (const [label, v] of [
      ["dailyTokenQuota", options.dailyTokenQuota],
      ["dailyReadQuota", options.dailyReadQuota],
    ] as const) {
      if (v !== undefined && !(Number.isInteger(v) && v >= 1)) {
        throw new TenantError("invalid_quota", `${label} must be a whole number ≥ 1`);
      }
    }
    if (options.maxSensitivity !== undefined && !isSensitivity(options.maxSensitivity)) {
      throw new TenantError(
        "invalid_sensitivity",
        `maxSensitivity must be one of ${SENSITIVITIES.join(", ")}; got ${JSON.stringify(options.maxSensitivity)}`,
      );
    }
    const principal = options.principal ?? "";
    if (options.principal !== undefined) {
      if (!PRINCIPAL_RE.test(principal)) {
        throw new TenantError("invalid_principal", `invalid principal: ${JSON.stringify(principal)}`);
      }
      const existing = this.getPrincipalRow(options.tenantId, principal);
      if (existing && existing.status !== "active") {
        throw new TenantError(
          "principal_suspended",
          `principal '${principal}' is ${existing.status}; resume them before issuing a new token`,
        );
      }
    }

    const id = randomBytes(6).toString("hex");
    const secret = randomBytes(32).toString("base64url");
    const now = nowSec();
    if (principal) {
      this.db
        .query("INSERT OR IGNORE INTO principals (tenant_id, id, status, created_at) VALUES (?, ?, 'active', ?)")
        .run(options.tenantId, principal, now);
    }
    this.db
      .query(
        `INSERT INTO tokens (id, tenant_id, room, label, secret_hash, capabilities, admin_allowed, created_at, expires_at,
                             principal, daily_token_quota, daily_read_quota, max_sensitivity, delegate)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        options.tenantId,
        delegate ? "" : (options.room as string),
        options.label ?? "",
        sha256(secret).toString("hex"),
        capabilities === null ? null : JSON.stringify(capabilities),
        options.allowAdmin ? 1 : 0,
        now,
        options.ttlSeconds === undefined ? null : now + options.ttlSeconds,
        principal,
        options.dailyTokenQuota ?? null,
        options.dailyReadQuota ?? null,
        options.maxSensitivity ?? null,
        delegate ? 1 : 0,
      );
    const record = toToken(this.db.query("SELECT * FROM tokens WHERE id = ?").get(id) as TokenRow);
    return { token: `${TOKEN_PREFIX}${id}_${secret}`, record };
  }

  listTokens(tenantId?: string): TokenRecord[] {
    const rows = (
      tenantId === undefined
        ? this.db.query("SELECT * FROM tokens ORDER BY created_at, id").all()
        : this.db.query("SELECT * FROM tokens WHERE tenant_id = ? ORDER BY created_at, id").all(tenantId)
    ) as TokenRow[];
    return rows.map(toToken);
  }

  /** Revoke by id. Idempotent; a token that never existed is an error. */
  revokeToken(id: string): TokenRecord {
    const row = this.db.query("SELECT * FROM tokens WHERE id = ?").get(id) as TokenRow | null;
    if (!row) throw new TenantError("no_such_token", `no such token: ${JSON.stringify(id)}`);
    if (row.revoked_at === null) this.db.query("UPDATE tokens SET revoked_at = ? WHERE id = ?").run(nowSec(), id);
    return toToken(this.db.query("SELECT * FROM tokens WHERE id = ?").get(id) as TokenRow);
  }

  /** Verify a presented bearer token. Never throws. */
  authenticate(bearer: string, now: number = nowSec()): AuthResult {
    const m = TOKEN_RE.exec(bearer);
    if (!m) return { ok: false, reason: "malformed" };
    const id = m[1] as string;
    const secret = m[2] as string;

    const row = this.db.query("SELECT * FROM tokens WHERE id = ?").get(id) as TokenRow | null;
    // Hash and compare even for an unknown id, so timing does not reveal which ids exist.
    const expected = row ? Buffer.from(row.secret_hash, "hex") : Buffer.alloc(32);
    const matches = timingSafeEqual(sha256(secret), expected);
    if (!row) return { ok: false, reason: "unknown_token" };
    if (!matches) return { ok: false, reason: "bad_secret" };
    if (row.revoked_at !== null) return { ok: false, reason: "revoked" };
    if (row.expires_at !== null && row.expires_at <= now) return { ok: false, reason: "expired" };

    const tenant = this.getTenant(row.tenant_id);
    if (!tenant) return { ok: false, reason: "unknown_tenant" };
    if (tenant.status !== "active") return { ok: false, reason: "tenant_suspended" };
    if (row.principal) {
      const person = this.getPrincipalRow(row.tenant_id, row.principal);
      if (!person || person.status !== "active") return { ok: false, reason: "principal_suspended" };
    }

    if (row.last_used_at === null || now - row.last_used_at >= LAST_USED_GRANULARITY_S) {
      this.db.query("UPDATE tokens SET last_used_at = ? WHERE id = ?").run(now, id);
    }
    const rec = toToken(row);
    return {
      ok: true,
      tenantId: rec.tenantId,
      room: rec.room,
      tokenId: rec.id,
      capabilities: rec.capabilities,
      adminAllowed: rec.adminAllowed,
      principal: rec.principal,
      dailyTokenQuota: rec.dailyTokenQuota,
      dailyReadQuota: rec.dailyReadQuota,
      maxSensitivity: rec.maxSensitivity,
      delegate: rec.delegate,
    };
  }

  // ── People ─────────────────────────────────────────────────────────────────

  private getPrincipalRow(tenantId: string, id: string): PrincipalRow | null {
    return this.db
      .query("SELECT * FROM principals WHERE tenant_id = ? AND id = ?")
      .get(tenantId, id) as PrincipalRow | null;
  }

  private requirePrincipal(tenantId: string, id: string): PrincipalRow {
    this.requireTenant(tenantId);
    const row = this.getPrincipalRow(tenantId, id);
    if (!row) throw new TenantError("no_such_principal", `no such principal in tenant '${tenantId}': ${JSON.stringify(id)}`);
    return row;
  }

  /** The people issued tokens in a tenant (all tenants if omitted), with today's delivery. */
  listPrincipals(tenantId?: string, now: number = Date.now()): PrincipalRecord[] {
    const rows = (
      tenantId === undefined
        ? this.db.query("SELECT * FROM principals ORDER BY tenant_id, id").all()
        : this.db.query("SELECT * FROM principals WHERE tenant_id = ? ORDER BY id").all(tenantId)
    ) as PrincipalRow[];
    const day = utcDay(now);
    return rows.map((r) => {
      const active = this.db
        .query("SELECT COUNT(*) AS n FROM tokens WHERE tenant_id = ? AND principal = ? AND revoked_at IS NULL")
        .get(r.tenant_id, r.id) as { n: number };
      const used = this.db
        .query("SELECT tokens, reads FROM usage WHERE tenant_id = ? AND subject = ? AND day = ?")
        .get(r.tenant_id, usageSubject(r.id, ""), day) as { tokens: number; reads: number } | null;
      return {
        tenantId: r.tenant_id,
        id: r.id,
        status: r.status === "suspended" ? "suspended" : "active",
        createdAt: r.created_at,
        activeTokens: active.n,
        usedTokensToday: used?.tokens ?? 0,
        usedReadsToday: used?.reads ?? 0,
      };
    });
  }

  /**
   * Suspend or resume one person: all their tokens in the tenant stop
   * authenticating (or resume) on their next request. Reversible.
   */
  setPrincipalStatus(tenantId: string, id: string, status: PrincipalStatus): PrincipalRecord {
    this.requirePrincipal(tenantId, id);
    this.db.query("UPDATE principals SET status = ? WHERE tenant_id = ? AND id = ?").run(status, tenantId, id);
    return this.listPrincipals(tenantId).find((p) => p.id === id) as PrincipalRecord;
  }

  /**
   * Offboarding: permanently revoke every token issued to this person. (The
   * person stays on record so audit rows still resolve; suspend/resume is the
   * reversible tool.) Returns how many tokens were newly revoked.
   */
  revokePrincipalTokens(tenantId: string, id: string): number {
    this.requirePrincipal(tenantId, id);
    // Offboarding also ends what a house agent may do for them.
    this.db.query("DELETE FROM grants WHERE tenant_id = ? AND principal = ?").run(tenantId, id);
    return this.db
      .query("UPDATE tokens SET revoked_at = ? WHERE tenant_id = ? AND principal = ? AND revoked_at IS NULL")
      .run(nowSec(), tenantId, id).changes;
  }

  // ── Grants (what a house agent may do for a person) ────────────────────────

  /**
   * Set what a delegate token may do FOR `principal`: the room, the highest
   * sensitivity, and daily quotas. Replaces any earlier grant. Creates the person
   * on record if new, so suspend and offboarding find them.
   */
  setGrant(tenantId: string, principal: string, options: SetGrantOptions): GrantRecord {
    this.requireTenant(tenantId);
    if (!PRINCIPAL_RE.test(principal)) {
      throw new TenantError("invalid_principal", `invalid principal: ${JSON.stringify(principal)}`);
    }
    if (!isSensitivity(options.clearance)) {
      throw new TenantError(
        "invalid_sensitivity",
        `clearance must be one of ${SENSITIVITIES.join(", ")}; got ${JSON.stringify(options.clearance)}`,
      );
    }
    if (!isValidRoomName(options.room)) {
      throw new TenantError("invalid_room", `invalid room name: ${JSON.stringify(options.room)}`);
    }
    const cfg = this.tenantEnvironment(tenantId).config;
    if (!cfg.hasRoom(options.room) && options.room !== cfg.skillDefaultRoom) {
      throw new TenantError(
        "unknown_room",
        `room '${options.room}' is not configured for tenant '${tenantId}' ` +
          `(configured: ${Object.keys(cfg.roomSkills).join(", ") || "none"}; default: ${cfg.skillDefaultRoom})`,
      );
    }
    for (const [label, v] of [
      ["dailyTokenQuota", options.dailyTokenQuota],
      ["dailyReadQuota", options.dailyReadQuota],
    ] as const) {
      if (v !== undefined && !(Number.isInteger(v) && v >= 1)) {
        throw new TenantError("invalid_quota", `${label} must be a whole number ≥ 1`);
      }
    }
    const now = nowSec();
    this.db.transaction(() => {
      this.db
        .query("INSERT OR IGNORE INTO principals (tenant_id, id, status, created_at) VALUES (?, ?, 'active', ?)")
        .run(tenantId, principal, now);
      this.db
        .query(
          `INSERT INTO grants (tenant_id, principal, room, clearance, daily_token_quota, daily_read_quota, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, principal) DO UPDATE SET
             room = excluded.room, clearance = excluded.clearance,
             daily_token_quota = excluded.daily_token_quota, daily_read_quota = excluded.daily_read_quota,
             updated_at = excluded.updated_at`,
        )
        .run(tenantId, principal, options.room, options.clearance, options.dailyTokenQuota ?? null, options.dailyReadQuota ?? null, now);
    })();
    return toGrant(
      this.db.query("SELECT * FROM grants WHERE tenant_id = ? AND principal = ?").get(tenantId, principal) as GrantRow,
    );
  }

  /** Remove a person's grant (a delegate can no longer act for them). Returns whether one existed. */
  removeGrant(tenantId: string, principal: string): boolean {
    this.requireTenant(tenantId);
    return this.db.query("DELETE FROM grants WHERE tenant_id = ? AND principal = ?").run(tenantId, principal).changes > 0;
  }

  listGrants(tenantId?: string): GrantRecord[] {
    const rows = (
      tenantId === undefined
        ? this.db.query("SELECT * FROM grants ORDER BY tenant_id, principal").all()
        : this.db.query("SELECT * FROM grants WHERE tenant_id = ? ORDER BY principal").all(tenantId)
    ) as GrantRow[];
    return rows.map(toGrant);
  }

  /**
   * What a delegate token may do for the person it names, right now. Checked on
   * EVERY request, so suspending or offboarding a person, or changing their
   * grant, takes effect on the next call. Never throws.
   */
  resolveDelegation(tenantId: string, person: string): DelegationResult {
    if (!PRINCIPAL_RE.test(person)) return { ok: false, reason: "invalid_person" };
    const who = this.getPrincipalRow(tenantId, person);
    if (!who) return { ok: false, reason: "unknown_person" };
    if (who.status !== "active") return { ok: false, reason: "person_suspended" };
    const g = this.db.query("SELECT * FROM grants WHERE tenant_id = ? AND principal = ?").get(tenantId, person) as GrantRow | null;
    if (!g) return { ok: false, reason: "no_grant" };
    return {
      ok: true,
      principal: g.principal,
      room: g.room,
      clearance: clearanceOf(g.clearance),
      dailyTokenQuota: g.daily_token_quota ?? null,
      dailyReadQuota: g.daily_read_quota ?? null,
    };
  }

  // ── Delivery quotas ────────────────────────────────────────────────────────

  /**
   * Atomically add `amount` to a subject's usage for the UTC day of `nowMs`, or
   * refuse if it would exceed a limit (nothing is recorded on refusal).
   *
   * BEGIN IMMEDIATE, like the session budget: concurrent charges serialize, so
   * two requests cannot both read "under the limit" and both pass. Because the
   * subject is the PERSON, opening more sessions or holding more tokens does not
   * buy a second allowance.
   */
  chargeUsage(
    tenantId: string,
    subject: string,
    amount: { tokens: number; reads: number },
    limits: UsageLimits,
    nowMs: number = Date.now(),
  ): ChargeResult {
    const day = utcDay(nowMs);
    const run = this.db.transaction((): ChargeResult => {
      const row = this.db
        .query("SELECT tokens, reads FROM usage WHERE tenant_id = ? AND subject = ? AND day = ?")
        .get(tenantId, subject, day) as { tokens: number; reads: number } | null;
      const usedTokens = row?.tokens ?? 0;
      const usedReads = row?.reads ?? 0;
      if (limits.tokens !== null && usedTokens + amount.tokens > limits.tokens) {
        return {
          ok: false,
          usedTokens,
          usedReads,
          reason: `daily token quota exceeded (${usedTokens}/${limits.tokens} delivered today; resets 00:00 UTC)`,
        };
      }
      if (limits.reads !== null && usedReads + amount.reads > limits.reads) {
        return {
          ok: false,
          usedTokens,
          usedReads,
          reason: `daily load quota exceeded (${usedReads}/${limits.reads} loads today; resets 00:00 UTC)`,
        };
      }
      this.db
        .query(
          `INSERT INTO usage (tenant_id, subject, day, tokens, reads) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, subject, day)
           DO UPDATE SET tokens = tokens + excluded.tokens, reads = reads + excluded.reads`,
        )
        .run(tenantId, subject, day, amount.tokens, amount.reads);
      return { ok: true, usedTokens: usedTokens + amount.tokens, usedReads: usedReads + amount.reads };
    });
    return run.immediate();
  }

  // ── Governed packs: entitlements, version pins, approvals, control audit ──

  get packsDir(): string {
    return join(this.dataDir, "packs");
  }

  private static controlHash(prev: string, tenantId: string, event: string, resource: string, detail: string, createdAt: number): string {
    const parts = [prev, tenantId, event, resource, detail, String(createdAt)];
    return createHash("sha256").update(parts.map((x)=>`${x.length}:${x}`).join("|")).digest("hex");
  }

  private backfillControlAuditChain(): void {
    const marker = this.db.query("SELECT value FROM control_meta WHERE key = 'audit_chain_v1'").get() as any;
    if (marker) return;
    const run = this.db.transaction(() => {
    const rows = this.db.query("SELECT * FROM control_audit ORDER BY tenant_id, id").all() as Array<any>;
    const prevByTenant = new Map<string,string>();
    for (const row of rows) {
      const prev = prevByTenant.get(row.tenant_id) ?? "";
      if (!row.entry_hash) {
        const hash = ControlPlane.controlHash(prev, row.tenant_id, row.event, row.resource, row.detail, row.created_at);
        this.db.query("UPDATE control_audit SET prev_hash = ?, entry_hash = ? WHERE id = ?").run(prev, hash, row.id);
        prevByTenant.set(row.tenant_id, hash);
      } else prevByTenant.set(row.tenant_id, row.entry_hash);
    }
    this.db.query("INSERT OR IGNORE INTO control_meta (key, value) VALUES ('audit_chain_v1', '1')").run();
    });
    run.immediate();
  }

  /** Append a hash-chained control audit event. Public for gateway/check wiring. */
  recordControlAudit(tenantId: string, event: string, resource: string, detail: string): void {
    this.requireTenant(tenantId);
    const run = this.db.transaction(() => {
      const last = this.db.query("SELECT entry_hash FROM control_audit WHERE tenant_id = ? ORDER BY id DESC LIMIT 1").get(tenantId) as {entry_hash:string}|null;
      const prev = last?.entry_hash ?? "";
      const createdAt = nowSec();
      const hash = ControlPlane.controlHash(prev, tenantId, event, resource, detail, createdAt);
      this.db.query("INSERT INTO control_audit (tenant_id, event, resource, detail, created_at, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(tenantId, event, resource, detail, createdAt, prev, hash);
    });
    run.immediate();
  }
  private controlAudit(tenantId: string, event: string, resource: string, detail: string): void {
    this.recordControlAudit(tenantId, event, resource, detail);
  }

  verifyControlAuditChain(tenantId: string): { ok: boolean; checked: number; badId?: number } {
    this.requireTenant(tenantId);
    const rows = this.db.query("SELECT * FROM control_audit WHERE tenant_id = ? ORDER BY id ASC").all(tenantId) as Array<any>;
    let prev = "";
    for (const row of rows) {
      const expected = ControlPlane.controlHash(prev, row.tenant_id, row.event, row.resource, row.detail, row.created_at);
      if (row.prev_hash !== prev || row.entry_hash !== expected) return { ok: false, checked: rows.length, badId: row.id };
      prev = row.entry_hash;
    }
    return { ok: true, checked: rows.length };
  }

  /** Grant or re-pin a pack. Default deny: no row means no entitlement. */
  grantPack(tenantId: string, packId: string, version: string, options: { room?: string } = {}): PackEntitlement {
    this.requireTenant(tenantId);
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(packId)) throw new TenantError("invalid_room", `invalid pack id: ${JSON.stringify(packId)}`);
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) throw new TenantError("invalid_room", `invalid pack version: ${JSON.stringify(version)}`);
    const room = options.room ?? this.packEntitlement(tenantId, packId)?.room ?? "";
    if (room && !isValidRoomName(room)) throw new TenantError("invalid_room", `invalid room name: ${JSON.stringify(room)}`);
    const existing = this.packEntitlement(tenantId, packId);
    const previous = existing && existing.version !== version ? existing.version : (existing?.previousVersion ?? null);
    const grantTx = this.db.transaction(() => {
    this.db.query(`INSERT INTO pack_entitlements (tenant_id, pack_id, version, previous_version, room, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, pack_id) DO UPDATE SET version = excluded.version, previous_version = excluded.previous_version, room = excluded.room, updated_at = excluded.updated_at`)
      .run(tenantId, packId, version, previous, room, nowSec());
    this.controlAudit(tenantId, "pack.grant", packId, `version=${version} previous=${previous ?? ""} room=${room || "*"}`);
    });
    grantTx.immediate();
    return this.packEntitlement(tenantId, packId)!;
  }

  revokePack(tenantId: string, packId: string): boolean {
    this.requireTenant(tenantId);
    const before = this.packEntitlement(tenantId, packId);
    if (!before) return false;
    const tx = this.db.transaction(() => {
      this.db.query("DELETE FROM pack_entitlements WHERE tenant_id = ? AND pack_id = ?").run(tenantId, packId);
      this.controlAudit(tenantId, "pack.revoke", packId, `version=${before.version}`);
    }); tx.immediate();
    return true;
  }

  packEntitlement(tenantId: string, packId: string): PackEntitlement | null {
    const row = this.db.query("SELECT * FROM pack_entitlements WHERE tenant_id = ? AND pack_id = ?").get(tenantId, packId) as any;
    return row ? { tenantId: row.tenant_id, packId: row.pack_id, version: row.version, previousVersion: row.previous_version, room: row.room ?? "", updatedAt: row.updated_at } : null;
  }

  listPackEntitlements(tenantId: string): PackEntitlement[] {
    this.requireTenant(tenantId);
    return (this.db.query("SELECT * FROM pack_entitlements WHERE tenant_id = ? ORDER BY pack_id").all(tenantId) as Array<any>)
      .map((row) => ({ tenantId: row.tenant_id, packId: row.pack_id, version: row.version, previousVersion: row.previous_version, room: row.room ?? "", updatedAt: row.updated_at }));
  }

  entitledPackIds(tenantId: string): Set<string> {
    return new Set(this.listPackEntitlements(tenantId).map((e) => e.packId));
  }

  rollbackPack(tenantId: string, packId: string): PackEntitlement | null {
    const current = this.packEntitlement(tenantId, packId);
    if (!current?.previousVersion) return null;
    const rolled = this.grantPack(tenantId, packId, current.previousVersion, { room: current.room });
    this.controlAudit(tenantId, "pack.rollback", packId, `from=${current.version} to=${rolled.version}`);
    return rolled;
  }

  /** Create a single-use approval. Approver must differ from requester. */
  createGovernedApproval(args: Omit<GovernedApproval, "id"|"expiresAt"|"usedAt"|"createdAt"|"level"|"room"> & { ttlSeconds?: number; level?: string; room?: string }): GovernedApproval {
    this.requireTenant(args.tenantId);
    const principalOk = PRINCIPAL_RE.test(args.principal) || /^token:[A-Za-z0-9_-]+$/.test(args.principal);
    if (!principalOk || !PRINCIPAL_RE.test(args.approver)) throw new TenantError("invalid_principal", "principal and approver must be valid principals");
    const approverRow = this.getPrincipalRow(args.tenantId, args.approver);
    if (!approverRow || approverRow.status !== "active") throw new TenantError("no_such_principal", `approver '${args.approver}' is not an active principal in tenant '${args.tenantId}'`);
    if (!this.packEntitlement(args.tenantId, args.packId)) throw new TenantError("invalid_room", `tenant is not entitled to pack '${args.packId}'`);
    const level = args.level ?? "human";
    if (!["human","reviewer","owner"].includes(level)) throw new TenantError("invalid_room", `invalid approval level: ${level}`);
    if (args.principal === args.approver) throw new TenantError("invalid_principal", "approver must differ from requester");
    const ttl = args.ttlSeconds ?? 3600;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 86400) throw new TenantError("invalid_ttl", "approval ttlSeconds must be 1..86400");
    const id = `apr_${randomBytes(12).toString("hex")}`;
    const now = nowSec();
    const tx = this.db.transaction(() => {
      this.db.query(`INSERT INTO governed_approvals (id, tenant_id, principal, approver, pack_id, contract_id, contract_version, tool, input_hash, level, room, expires_at, used_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`)
        .run(id, args.tenantId, args.principal, args.approver, args.packId, args.contractId, args.contractVersion, args.tool, args.inputHash, level, args.room ?? "", now + ttl, now);
      this.controlAudit(args.tenantId, "approval.create", `${args.packId}/${args.contractId}`, `tool=${args.tool} approver=${args.approver} principal=${args.principal} level=${level}`);
    }); tx.immediate();
    return this.governedApproval(id)!;
  }

  governedApproval(id: string): GovernedApproval | null {
    const row = this.db.query("SELECT * FROM governed_approvals WHERE id = ?").get(id) as any;
    return row ? { id: row.id, tenantId: row.tenant_id, principal: row.principal, approver: row.approver, packId: row.pack_id, contractId: row.contract_id, contractVersion: row.contract_version, tool: row.tool, inputHash: row.input_hash, level: row.level ?? "human", room: row.room ?? "", expiresAt: row.expires_at, usedAt: row.used_at, createdAt: row.created_at } : null;
  }

  /** Atomically consume an approval only on exact tenant/principal/pack/contract/tool/input match. */
  consumeGovernedApproval(id: string, expected: { tenantId: string; principal: string; approver?: string; packId: string; contractId: string; contractVersion: string; tool: string; inputHash: string; level?: string; room?: string }): GovernedApproval | null {
    const now = nowSec();
    const run = this.db.transaction((): GovernedApproval | null => {
      const row = this.db.query("SELECT * FROM governed_approvals WHERE id = ?").get(id) as any;
      if (!row || row.used_at !== null || row.expires_at <= now) return null;
      if (row.tenant_id !== expected.tenantId || row.principal !== expected.principal || row.pack_id !== expected.packId ||
          row.contract_id !== expected.contractId || row.contract_version !== expected.contractVersion || row.tool !== expected.tool ||
          row.input_hash !== expected.inputHash || row.approver === expected.principal || (expected.approver && row.approver !== expected.approver) ||
          (expected.room && row.room && row.room !== expected.room) ||
          (expected.level && ({human:0,reviewer:1,owner:2} as any)[row.level ?? "human"] < ({human:0,reviewer:1,owner:2} as any)[expected.level])) return null;
      const changed = this.db.query("UPDATE governed_approvals SET used_at = ? WHERE id = ? AND used_at IS NULL").run(now, id).changes;
      return changed === 1 ? this.governedApproval(id) : null;
    });
    const approval = run.immediate();
    this.controlAudit(expected.tenantId, approval ? "approval.consume" : "approval.deny", `${expected.packId}/${expected.contractId}`, `tool=${expected.tool} principal=${expected.principal}`);
    return approval;
  }

  controlAuditEvents(tenantId: string, limit = 100): ControlAuditEvent[] {
    this.requireTenant(tenantId);
    const n = Math.min(1000, Math.max(1, Math.trunc(limit)));
    return (this.db.query("SELECT * FROM control_audit WHERE tenant_id = ? ORDER BY id DESC LIMIT ?").all(tenantId, n) as Array<any>)
      .map((row) => ({ id: row.id, tenantId: row.tenant_id, event: row.event, resource: row.resource, detail: row.detail, createdAt: row.created_at, prevHash: row.prev_hash ?? "", entryHash: row.entry_hash ?? "" }));
  }

  governedIdempotencyStore() {
    return {
      reserve: (key: string, inputHash: string) => {
        const now = nowSec();
        try {
          this.db.query("INSERT INTO governed_idempotency (key, input_hash, status, created_at, updated_at) VALUES (?, ?, 'in_progress', ?, ?)").run(key, inputHash, now, now);
          return { state: "new" as const };
        } catch {
          const row = this.db.query("SELECT * FROM governed_idempotency WHERE key = ?").get(key) as any;
          if (!row) return { state: "existing" as const };
          if (row.input_hash !== inputHash) return { state: "conflict" as const };
          if (row.status === "complete" && row.result_json) return { state: "existing" as const, result: JSON.parse(row.result_json) };
          return { state: "existing" as const };
        }
      },
      complete: (key: string, result: unknown) => {
        this.db.query("UPDATE governed_idempotency SET status='complete', result_json=?, updated_at=? WHERE key=?").run(JSON.stringify(result), nowSec(), key);
      },
      release: (key: string) => { this.db.query("DELETE FROM governed_idempotency WHERE key=? AND status='in_progress'").run(key); },
    };
  }

  exportTenant(tenantId: string): Record<string, unknown> {
    const tenant = this.requireTenant(tenantId);
    return {
      format: "harbor-tenant-export/v1",
      tenant,
      packs: this.listPackEntitlements(tenantId),
      tokens: this.listTokens(tenantId).map((t) => ({ ...t })),
      controlAudit: this.controlAuditEvents(tenantId, 1000),
      controlAuditChain: { ...this.verifyControlAuditChain(tenantId), headHash: this.controlAuditEvents(tenantId, 1)[0]?.entryHash ?? "", totalEvents: (this.db.query("SELECT COUNT(*) AS n FROM control_audit WHERE tenant_id=?").get(tenantId) as any).n },
    };
  }

  // ── Per-tenant Environment ─────────────────────────────────────────────────

  /**
   * Forget a tenant's cached Environment and close its open database handles.
   * Called for idle tenants so a server with many tenants holds file
   * descriptors only for the ones in use. The next request reopens lazily.
   */
  evictTenant(id: string): number {
    this.envCache.delete(id);
    return closeDbsUnder(this.tenantRoot(id));
  }

  /**
   * The tenant's Environment, rooted at its own directory with its own
   * `config.toml` (or built-in defaults). Never falls back to the operator's
   * config: {@link Environment.load} with no argument would, which is exactly
   * the cross-tenant leak this method exists to prevent.
   *
   * Reloaded when the tenant's config file changes on disk, so operator edits
   * (`harbor skill-room-add --root <tenant root>`) apply without a restart.
   *
   * A config whose `paths.*` point OUTSIDE the tenant root (an absolute
   * `skills_dir = "/etc"`, or a symlink out) is refused: `Environment.resolve`
   * honors absolute paths, so an unvalidated tenant-editable config would be a
   * read primitive over the host.
   */
  tenantEnvironment(id: string): Environment {
    const root = this.tenantRoot(id);
    this.requireTenant(id);
    const cfgPath = this.tenantConfigPath(id);
    const mtime = existsSync(cfgPath) ? statSync(cfgPath).mtimeMs : 0;
    const cached = this.envCache.get(id);
    if (cached && cached.configMtimeMs === mtime) return cached.env;

    const config = mtime > 0 ? Config.load(cfgPath) : Config.defaults();
    const env = new Environment(root, config, mtime > 0 ? cfgPath : null);
    for (const [label, path] of [
      ...env.skillsDirs.map((path, i) => [`paths.skills_dir[${i}]`, path] as const),
      ["paths.state_dir", env.stateDir],
    ] as const) {
      if (!isRealPathWithin(path, root)) {
        throw new TenantError("config_escape", `tenant '${id}': ${label} resolves outside the tenant root (${path})`);
      }
    }
    this.envCache.set(id, { env, configMtimeMs: mtime });
    return env;
  }
}
