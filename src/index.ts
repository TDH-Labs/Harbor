/**
 * Harbor — agent control plane (core).
 *
 * Phase 1 public surface: config + environment resolution and the four Agent OS
 * core modules (scheduler, compaction, isolation, session). Later phases import
 * these interfaces in-process.
 */

// ── Config + environment ─────────────────────────────────────────────────────
export {
  Config,
  ConfigError,
  DEFAULTS,
  DEFAULT_CAPABILITIES,
  DEFAULT_CONFIG_PATH,
  SCHEMA_VERSION,
  deepMerge,
  loadConfig,
  normalizeRoomEnv,
} from "./config.ts";
export type { RawConfig, RawRoom, RawMcpServer } from "./config.ts";

export { Environment } from "./env.ts";

// ── Scheduler ────────────────────────────────────────────────────────────────
export { Scheduler, SchedulingPolicy, TaskState } from "./scheduler.ts";
export type { Task, SubmitOptions, SchedulerOptions, QueueStats } from "./scheduler.ts";

// ── Compaction ───────────────────────────────────────────────────────────────
export { CompactionEngine, BudgetError, TIER_COSTS, estimateTokens, loadSkillTier } from "./compaction.ts";
export type {
  ContextEntry,
  CompactionOptions,
  CompactionStats,
  LoadOptions,
  SkillTier,
} from "./compaction.ts";

// ── Isolation ────────────────────────────────────────────────────────────────
export {
  AgentSession,
  AccessDenied,
  Capability,
  auditLog,
  auditRead,
  auditVerify,
  auditDenialsToday,
  checkSkillAccess,
  checkMcpAccess,
  checkDataAccess,
  checkFileAccess,
  createSession,
  enforceDataAccess,
  enforceFileAccess,
  requireCapability,
} from "./isolation.ts";
export type {
  AgentSessionInit,
  AuditEntry,
  AuditLogInput,
  CreateSessionOptions,
  Decision,
} from "./isolation.ts";

// ── Room path sandbox (symlink-safe containment) ─────────────────────────────
export {
  ROOM_JAIL_PREFIX,
  RoomJailViolation,
  RoomPathSandbox,
  createRoomSandbox,
  isRealPathWithin,
  isValidRoomName,
  realpathLoose,
  roomRoots,
} from "./sandbox.ts";
export type { RoomPathSandboxInit, RoomRootKind, SandboxCheck } from "./sandbox.ts";

// ── Session tracking ─────────────────────────────────────────────────────────
export { SessionTracker, listSessions, activeSession } from "./session.ts";
export type { SessionState, SessionSummary, StartOptions, TrackOptions } from "./session.ts";

// ── Beacon sync ──────────────────────────────────────────────────────────────
export {
  SYNC_STAMP,
  discoverAll,
  discoverHomeProjects,
  discoverWorkspaceProjects,
  ensureWorkspaceDir,
  fullSync,
  generateHomeAgentsMd,
  generateHomeClaudeMd,
  generateCursorrules,
  generateProjectAgentsMd,
  generateRoomIndex,
  isProjectDir,
  parseAgentMap,
  parseProjectTable,
  parseRoomTable,
  parseTable,
  runGenerate,
  writeIfChanged,
} from "./sync.ts";
export type { GenerateResult, TableRow } from "./sync.ts";

// ── Watcher ──────────────────────────────────────────────────────────────────
export {
  CooldownGate,
  PidFile,
  Watcher,
  runForeground,
  startDaemon,
  stopDaemon,
  watcherStatus,
} from "./watch.ts";
export type { SyncFn, WatcherOptions, WatcherStatus } from "./watch.ts";

// ── Dashboard ────────────────────────────────────────────────────────────────
export {
  DEFAULT_PORT,
  budgetClass,
  buildAudit,
  buildBudgets,
  buildHealth,
  buildHypervisor,
  buildMcpStatus,
  buildRooms,
  buildScheduler,
  buildSessions,
  buildSkillHealth,
  buildSkills,
  createDashboardApp,
  startDashboard,
} from "./dashboard.ts";
export type {
  AuditResponse,
  BudgetClass,
  BudgetsResponse,
  DashboardServer,
  HealthResponse,
  HypervisorResponse,
  LiveMessage,
  McpRoomStatus,
  McpServerStatus,
  McpStatusResponse,
  RoomsResponse,
  SchedulerResponse,
  SessionsResponse,
  SkillHealthResponse,
  SkillRoomHealth,
  SkillsResponse,
} from "./dashboard.ts";

// ── Benchmark ────────────────────────────────────────────────────────────────
export {
  WARMUP,
  conditionFor,
  formatSummary,
  isMeasured,
  latestReport,
  median,
  parseSessionJsonl,
  runBench,
  summarize,
} from "./bench.ts";
export type { BenchRun, BenchSummary, BenchOptions, ConditionStats, SessionMetrics } from "./bench.ts";

// ── Hypervisor primitives (Phase 3 — in-process, no bridge) ───────────────────-
export { spawn, awaitExit, listActiveSpawns, SpawnTimeoutError } from "./spawn.ts";
export type { HarborChildProcess, HarborSpawnOptions, SpawnInfo } from "./spawn.ts";

export { checkBudget, spendBudget, BudgetExceededError } from "./budget.ts";
export type { BudgetResult, BudgetOptions } from "./budget.ts";

export { gate, AccessDeniedError, runWithGateContext, currentGateContext } from "./gate.ts";
export type { DeliveryQuota, GateContext } from "./gate.ts";

export {
  audit,
  allow as auditAllow,
  deny as auditDeny,
  recent as auditRecent,
  denialsToday as auditDenialsTodayFor,
  onHypervisorEvent,
  emitHypervisorEvent,
} from "./audit.ts";
export type { HypervisorEvent, HypervisorEventKind, HypervisorEventListener } from "./audit.ts";

export { evict, lru as evictLru, retrieve as evictRetrieve, stats as evictStats } from "./evict.ts";
export type { EvictStats, EvictOptions, EvictLruOptions } from "./evict.ts";

// ── Skill / MCP tooling (Phase 4 — consumed by Phase 5's MCP server) ──────────-
export {
  assignCategorizedSkills,
  assignRooms,
  computeAssignments,
  findSkillDir,
  generateMasterIndex,
  generateRoomIndexes,
  getAllSkillNames,
  getSkill,
  getSkillDescription,
  getSkillRecommendedTools,
  listSkills,
  matchSkillsDeterministically,
  renderRoomIndex,
  routeSkillsForTurn,
  searchSkills,
  sieveLimits,
  MIN_DETERMINISTIC_SCORE,
  TURN_SIEVE_DEFAULT_MAX,
  TURN_SIEVE_ESCALATED_MAX,
} from "./skills.ts";
export type {
  SkillRecord,
  SkillDetail,
  RoomIndexResult,
  SkillSearchResult,
  TurnSieveResult,
  RouteSkillsOptions,
} from "./skills.ts";

// ── Governed packs: contracts, provenance, adapters, gateway ────────────────
export {
  APPROVALS,
  BLAST_RADII,
  CHECK_TYPES,
  buildContractIndex,
  checkContractLinks,
  contractSummary,
  estimateContractTokens,
  parseContract,
  parseFrontmatter,
  readContract,
  validateContract,
  walkTest,
} from "./contracts.ts";
export type {
  Approval,
  BlastRadius,
  CheckType,
  ContractCheck,
  ContractIndexEntry,
  ContractInput,
  ContractIssue,
  ContractOutput,
  ContractParseResult,
  SkillContract,
  WalkTestResult,
} from "./contracts.ts";
export { readPackManifest, searchEntitledContracts, validatePack, validatePackManifest } from "./packs.ts";
export type { EntitledPack, PackIssue, PackManifest, PackSkillRef } from "./packs.ts";
export { HarborGateway, defaultCheck, redactSecrets } from "./adapters.ts";
export { PackRegistry, contractSummaryText, entitledPackSkills, governedVisible, inputHash, resolveGovernedSkill } from "./enforcement.ts";
export type { GovernedContext, GovernedResolution, PackRegistryIssue, RegisteredPackSkill } from "./enforcement.ts";
export { ComposioConnector, FrappeConnector, N8nExecutor, TemporalExecutor, WindmillExecutor, envSecretProvider } from "./vendor-adapters.ts";
export type { ComposioOptions, FrappeOptions, FrappeSiteConfig, HttpAdapterOptions, N8nOptions, SecretProvider, TemporalOptions, WindmillOptions } from "./vendor-adapters.ts";
export { loadAdapterConfig } from "./adapter-config.ts";
export type { AdapterConfigResult } from "./adapter-config.ts";
export { createBackup, restoreBackup, verifyBackup } from "./backup.ts";
export type { BackupManifest } from "./backup.ts";
export type {
  CheckContext,
  CheckRunner,
  ConnectorAdapter,
  ConnectorCall,
  ExecutionRequest,
  ExecutionResult,
  ExecutorAdapter,
  GatewayAuditEvent,
  GatewayOptions,
  IdentityAdapter,
  StorageAdapter,
  VerifiedIdentity,
} from "./adapters.ts";

// ── Multi-tenant control plane + service definitions (Harbor Server) ─────────
// The HTTP server itself (`harbor-tugboat/http-server`) is a subpath export, like
// the MCP server: it imports this barrel, so it cannot also be re-exported from it.
export { ControlPlane, PRINCIPAL_RE, TENANT_ID_RE, TOKEN_PREFIX, TenantError, tokenHandle, usageSubject, utcDay } from "./tenants.ts";
export type {
  AuthFailure,
  AuthResult,
  ChargeResult,
  ControlAuditEvent,
  GovernedApproval,
  CreateTokenOptions,
  PackEntitlement,
  PrincipalRecord,
  PrincipalStatus,
  UsageLimits,
  TenantErrorCode,
  TenantRecord,
  TenantStatus,
  TokenRecord,
} from "./tenants.ts";
export { DEFAULT_EXCLUDE, DEFAULT_MAX_BYTES, guardPassed, scanFilename, scanText, scanTree } from "./guard.ts";
export type { GuardFinding, GuardOptions, GuardReport, GuardSkip } from "./guard.ts";
export { SERVICE_TARGETS, SERVICE_UNITS, ServiceError, renderService, splitCommand } from "./service.ts";
export type { RenderedService, ServiceOptions, ServiceTarget, ServiceUnit } from "./service.ts";

// ── System One router client + session-scoped Turn-Sieve ─────────────────────
export {
  DEFAULT_RESERVED_PORTS,
  ROUTE_SKILLS_PATH,
  SYSTEM_ONE_DEFAULT_URL,
  parseRouteSkillsResponse,
  requestRouteSkills,
  resolveRouteSkillsEndpoint,
} from "./system-one.ts";
export type { EndpointResolution, RouteSkillsAnswer } from "./system-one.ts";
export { formatTurnRoute, routeTurn } from "./turn-sieve.ts";
export type { RouteTurnResult } from "./turn-sieve.ts";

// ── Reflexion episodic memory ───────────────────────────────────────────────
export { logReflexionEvent, getReflexionLessons, sanitizeRemedy } from "./reflexion.ts";
export type { ReflexionEntry, ReflexionRecord, FailureCategory } from "./reflexion.ts";

export {
  checkCommand,
  checkEnvVars,
  extractEnvVars,
  generateRoomConfig,
  generateRoomConfigs,
  mergeConfigs,
  roomMcpConfig,
  roomsWithMcp,
  testConnect,
  validateAllRooms,
  validateRoom,
  validateServer,
  validateServerShape,
} from "./mcp.ts";
export type {
  CheckResult,
  McpConfig,
  McpServerEntry,
  MergeOptions,
  RoomValidation,
  ServerValidation,
  ValidateOptions,
} from "./mcp.ts";

export { scaffold, inferCategory, inferPrompt, nameToTags, SkillCreateError } from "./skill-create.ts";
export type { ScaffoldOptions, ScaffoldResult } from "./skill-create.ts";

export { install, SkillInstallError } from "./skill-install.ts";
export type { InstallOptions, InstallResult } from "./skill-install.ts";

export {
  assignOrphans,
  assignOrphansAndReload,
  deriveRoomSignals,
  getOrphanSkills,
  scoreSkillForRooms,
} from "./skill-assign.ts";
export type { AssignMode, AssignOptions, AssignResult, OrphanSuggestion } from "./skill-assign.ts";

export { addSkillToRoom, reloadEnv, ConfigEditError } from "./config-edit.ts";
export type { EditResult } from "./config-edit.ts";

// ── Agent integrations (Phase 5) ──────────────────────────────────────────────
// The MCP server (Tier 1) and Pi extension (Tier 2) live under `integrations/`
// and are reached via the `harbor/integrations/*` subpath exports (they import
// `harbor` themselves). The install command's config-emission API is core:
export { AGENT_IDS, applyConfig, emitSnippet, renderSnippet } from "./install.ts";
export type {
  AgentId,
  ApplyOptions,
  ApplyResult,
  ConfigFormat,
  EmitOptions,
  InstallSnippet,
} from "./install.ts";

// ── CLI command tree (extensible by later phases) ────────────────────────────-
export { main as cli, commonArgs, envFromArgs, setupTree } from "./cli.ts";
