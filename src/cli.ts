#!/usr/bin/env bun
/**
 * cli.ts — Unified Harbor CLI (citty).
 *
 * Thin command wrappers over the Phase 1 core + Phase 2 integration modules.
 * Logic lives in the modules; this file only parses args and prints results.
 *
 * Downstream contract: the command tree ({@link main}) is exported so later
 * phases extend it (Phase 3 adds `spawn`/`budget`/`audit`, Phase 4 adds
 * `mcp-*`/`skill-*`, Phase 5 adds `install`/`mcp-server`). Every subcommand
 * accepts the global `--config` / `--root` selectors via {@link commonArgs}, and
 * resolves its {@link Environment} through {@link envFromArgs}.
 *
 * De-personalization: no path or room name is hardcoded — the environment is
 * always resolved from `--config`, `--root`, or `os.homedir()` defaults.
 */
import { type ArgsDef, type CommandDef, defineCommand, runMain } from "citty";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import pkg from "../package.json" with { type: "json" };

import { Config } from "./config.ts";
import { CompactionEngine } from "./compaction.ts";
import { Environment } from "./env.ts";
import {
  auditDenialsToday,
  auditRead,
  createSession,
} from "./isolation.ts";
import { Scheduler, TaskState } from "./scheduler.ts";
import { SessionTracker, activeSession, listSessions } from "./session.ts";
import { runGenerate, fullSync, writeIfChanged } from "./sync.ts";
import { runBench, formatSummary, latestReport } from "./bench.ts";
import { startDashboard, DEFAULT_PORT, isLoopbackHost } from "./dashboard.ts";
import { closeAllDbs } from "./db.ts";
import { DEFAULT_EXCLUDE, DEFAULT_MAX_BYTES, guardPassed, scanTree } from "./guard.ts";
import { ConfigEditError } from "./config-edit.ts";
import { labelReport, setRoomLabel, setSkillLabel } from "./labels.ts";
import { visiblePath } from "./printable.ts";
import { ProposalError, approveProposal, listProposals, showProposal } from "./proposals.ts";
import type { Sensitivity } from "./sensitivity.ts";
import { ControlPlane, TenantError, tokenHandle } from "./tenants.ts";
import { buildContractIndex, checkContractLinks, contractSummary, readContract, walkTest } from "./contracts.ts";
import { validatePack } from "./packs.ts";
import { createBackup, restoreBackup, verifyBackup } from "./backup.ts";
import { inputHash } from "./enforcement.ts";
import { loadAdapterConfig } from "./adapter-config.ts";
import { SERVICE_TARGETS, SERVICE_UNITS, ServiceError, renderService, splitCommand, type ServiceTarget, type ServiceUnit } from "./service.ts";
import { runForeground, startDaemon, stopDaemon, watcherStatus, PidFile } from "./watch.ts";
import { spawn } from "./spawn.ts";
import { checkBudget, spendBudget, BudgetExceededError } from "./budget.ts";
import { gate, runWithGateContext, AccessDeniedError } from "./gate.ts";
import { audit } from "./audit.ts";
import { listSkills, generateRoomIndexes, findSkillDir, findDuplicateSkills } from "./skills.ts";
import {
  addServerToRoom,
  generateRoomConfig,
  generateRoomConfigs,
  mergeConfigs,
  removeServerFromRoom,
  roomsWithMcp,
  validateAllRooms,
  validateRoom,
} from "./mcp.ts";
import { scaffold } from "./skill-create.ts";
import { SkillInstallError, install } from "./skill-install.ts";
import { assignOrphans, assignOrphansAndReload, getOrphanSkills } from "./skill-assign.ts";
import { addSkillToAnotherRoom, listConfiguredRooms, roomsForSkill } from "./skill-room-add.ts";
import { update as updateSkill, removeSkill } from "./skill-update.ts";
import { canPrompt, confirmAction, pickRooms } from "./room-picker.ts";
import { AGENT_IDS, agentConfigPaths, applyConfig, emitSnippet, type AgentId } from "./install.ts";
import { computeMuseActivation, museInstalled, persistMuseRoom, resolveMuseRoom } from "./muse-code.ts";
import { getAllSkillNames } from "./skills.ts";
import { analyzeIsolation, formatReport } from "./isolation-doctor.ts";
import { findSensitive, planPack, writePack } from "./buzz-pack.ts";
import {
  ChannelToolsError,
  defaultPolicyPath,
  listChannels,
  mapChannel,
  resolveChannelTools,
} from "./channel-tools.ts";
import {
  listRoomPersonas,
  removeChannelPersona,
  resolveChannelPersona,
  setChannelPersonaFile,
  syncChannelPersona,
  writeCustomPersona,
  writeRoomPersona,
} from "./channel-personas.ts";
import { listGrants, saveGrant, purgeExpiredGrants, MAX_GRANT_SECONDS } from "./approval.ts";
import {
  describeSecrets,
  exportLines,
  getSecret,
  removeSecret,
  scanConfigs,
  setSecret,
  defaultHome,
} from "./secrets.ts";

// ── Environment resolution ────────────────────────────────────────────────────

/**
 * Print a value as pretty JSON with a BLOCKING write to fd 1.
 *
 * `console.log` on Bun writes to stdout asynchronously; when the output is a
 * pipe (as it is whenever a parent process — e.g. Buzz's desktop app reading
 * `harbor ... --json` via `Command::output()`) and the payload exceeds the OS
 * pipe buffer (~64 KB), the process can exit before the tail is flushed,
 * truncating the JSON mid-string. `writeSync` on the raw fd blocks until every
 * byte is handed to the kernel, so large `--json` outputs arrive whole. The
 * loop handles a short write (kernel accepting fewer bytes than offered).
 */
function printJson(value: unknown): void {
  const buf = Buffer.from(JSON.stringify(value, null, 2) + "\n");
  let offset = 0;
  while (offset < buf.length) {
    try {
      offset += writeSync(1, buf, offset, buf.length - offset);
    } catch (err) {
      // Bun marks a piped stdout non-blocking: once the ~64 KB pipe buffer
      // fills, writeSync throws EAGAIN instead of blocking. Retry until the
      // reader drains — dropping this catch is exactly what truncated large
      // `--json` payloads mid-string. The spin is bounded by output size.
      if ((err as NodeJS.ErrnoException).code === "EAGAIN") continue;
      throw err;
    }
  }
}

export const commonArgs = {
  config: { type: "string", description: "Path to config.toml (its paths.home sets the root)" },
  root: { type: "string", description: "Environment root (uses built-in defaults)" },
} satisfies ArgsDef;

interface CommonArgs {
  config?: string;
  root?: string;
}

/** Resolve an Environment from the global `--config` / `--root` selectors. */
export function envFromArgs(args: CommonArgs): Environment {
  if (args.config) return Environment.load(args.config);
  if (args.root) return Environment.load(Config.defaults(), args.root);
  return Environment.load();
}

/** Resolve once a long-running command should exit (SIGINT/SIGTERM). */
function awaitInterrupt(): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => resolve();
    process.on("SIGINT", done);
    process.on("SIGTERM", done);
  });
}

// ── sync / watch / dashboard ──────────────────────────────────────────────────

const syncCmd = defineCommand({
  meta: { name: "sync", description: "Generate beacons (and discover projects unless --generate-only)" },
  args: { ...commonArgs, "generate-only": { type: "boolean", description: "Regenerate beacons only" } },
  run({ args }) {
    const env = envFromArgs(args);
    if (args["generate-only"]) {
      const res = runGenerate(env);
      const n = Object.values(res.written).filter(Boolean).length;
      console.log(`sync: regenerated ${n} beacon file(s) under ${env.root}`);
    } else {
      const res = fullSync(env);
      console.log(`sync: ${res.projects.length} project(s), beacons regenerated under ${env.root}`);
    }
  },
});

const watchCmd = defineCommand({
  meta: { name: "watch", description: "Run the beacon watcher in the foreground" },
  args: { ...commonArgs, poll: { type: "boolean", description: "Force polling instead of native FSEvents" } },
  async run({ args }) {
    const env = envFromArgs(args);
    const handle = runForeground(env, args.poll ? { chokidarOptions: { usePolling: true } } : {});
    console.log(`watching ${env.watchPaths().length} path(s); Ctrl+C to stop`);
    await awaitInterrupt();
    await handle.stop();
  },
});

const startCmd = defineCommand({
  meta: { name: "start", description: "Start the watcher daemon (detached)" },
  args: { ...commonArgs },
  run({ args }) {
    const env = envFromArgs(args);
    const pid = startDaemon(env, import.meta.path);
    console.log(`watcher daemon running (pid ${pid})`);
  },
});

const stopCmd = defineCommand({
  meta: { name: "stop", description: "Stop the watcher daemon" },
  args: { ...commonArgs },
  run({ args }) {
    const stopped = stopDaemon(envFromArgs(args));
    console.log(stopped ? "watcher daemon stopped" : "no running watcher daemon");
  },
});

const dashboardCmd = defineCommand({
  meta: { name: "dashboard", description: "Serve the health dashboard (loopback by default)" },
  args: {
    ...commonArgs,
    port: { type: "string", description: `Port (default ${DEFAULT_PORT})` },
    host: {
      type: "string",
      description:
        "Bind address (default 127.0.0.1). A non-loopback host is refused unless HARBOR_DASHBOARD_TOKEN is set.",
    },
  },
  async run({ args }) {
    const env = envFromArgs(args);
    const port = args.port ? Number.parseInt(args.port, 10) : DEFAULT_PORT;
    // The token comes from the environment, never argv: an argv secret sits in
    // the process table for every local user to read (same rule as `harbor secrets`).
    const token = process.env.HARBOR_DASHBOARD_TOKEN || undefined;
    let server: ReturnType<typeof startDashboard>;
    try {
      server = startDashboard(env, {
        port,
        ...(args.host ? { host: args.host } : {}),
        ...(token ? { token } : {}),
      });
    } catch (err) {
      console.error(`dashboard: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
    console.log(`dashboard: http://${server.host.includes(":") ? `[${server.host}]` : server.host}:${server.port}`);
    if (token) {
      console.log("dashboard: token required — send `Authorization: Bearer <token>`, or open /?token=<token> once in a browser");
    }
    await awaitInterrupt();
    server.stop();
  },
});

// ── bench ─────────────────────────────────────────────────────────────────────

const benchCmd = defineCommand({
  meta: { name: "bench", description: "Benchmark harness (control vs harbor)" },
  subCommands: {
    run: defineCommand({
      meta: { name: "run", description: "Run an interleaved benchmark" },
      args: {
        ...commonArgs,
        task: { type: "string", description: "Task name", default: "all" },
        runs: { type: "string", description: "Number of runs", default: "10" },
        agent: { type: "string", description: "Agent binary to benchmark" },
      },
      run({ args }) {
        const env = envFromArgs(args);
        const summary = runBench(env, {
          task: args.task,
          runs: Number.parseInt(args.runs, 10),
          ...(args.agent ? { agent: args.agent } : {}),
        });
        console.log(formatSummary(summary));
      },
    }),
    report: defineCommand({
      meta: { name: "report", description: "Show the latest benchmark report" },
      args: { ...commonArgs, json: { type: "boolean", description: "Output JSON" } },
      run({ args }) {
        const summary = latestReport(envFromArgs(args));
        if (!summary) {
          console.log("no benchmark results found");
          return;
        }
        if (args.json) printJson(summary);
        else console.log(formatSummary(summary));
      },
    }),
  },
});

// ── scheduler ─────────────────────────────────────────────────────────────────

const schedulerCmd = defineCommand({
  meta: { name: "scheduler", description: "Priority-queue task scheduler" },
  subCommands: {
    stats: defineCommand({
      meta: { name: "stats", description: "Show task counts by state and per-room budgets" },
      args: { ...commonArgs },
      run({ args }) {
        const s = new Scheduler({ env: envFromArgs(args) });
        try {
          const stats = s.queueStats();
          console.log("tasks by state:");
          for (const [state, n] of Object.entries(stats.counts)) console.log(`  ${state}: ${n}`);
          for (const [room, b] of Object.entries(stats.budgets)) {
            console.log(`  budget[${room}]: ${b.used}/${b.limit} (remaining ${b.remaining})`);
          }
        } finally {
          s.close();
        }
      },
    }),
    submit: defineCommand({
      meta: { name: "submit", description: "Queue a task" },
      args: {
        ...commonArgs,
        name: { type: "positional", required: true, description: "Task name" },
        room: { type: "string", description: "Room", default: "" },
        cmd: { type: "string", description: "Command to run" },
        "task-args": { type: "string", description: "Space-separated command args" },
        priority: { type: "string", description: "Priority", default: "0" },
        "max-tokens": { type: "string", description: "Token budget", default: "0" },
        deadline: { type: "string", description: "Deadline (seconds from now)" },
        recurring: { type: "string", description: "Recurring interval (seconds)", default: "0" },
      },
      run({ args }) {
        const s = new Scheduler({ env: envFromArgs(args) });
        try {
          const id = s.submit(args.name, {
            room: args.room,
            command: args.cmd ?? "",
            args: args["task-args"] ? args["task-args"].split(" ").filter(Boolean) : [],
            priority: Number.parseInt(args.priority, 10),
            tokensBudget: Number.parseInt(args["max-tokens"], 10),
            deadline: args.deadline ? Date.now() / 1000 + Number.parseInt(args.deadline, 10) : null,
            recurringInterval: Number.parseInt(args.recurring, 10),
          });
          console.log(`queued task ${id}`);
        } finally {
          s.close();
        }
      },
    }),
    list: defineCommand({
      meta: { name: "list", description: "List tasks (optionally by state)" },
      args: { ...commonArgs, state: { type: "positional", required: false, description: "State filter" } },
      run({ args }) {
        const s = new Scheduler({ env: envFromArgs(args) });
        try {
          for (const t of s.listTasks(args.state)) {
            console.log(`${t.id}  ${t.state.padEnd(10)} p${t.priority}  ${t.room}/${t.name}`);
          }
        } finally {
          s.close();
        }
      },
    }),
    cancel: defineCommand({
      meta: { name: "cancel", description: "Cancel a queued task" },
      args: { ...commonArgs, "task-id": { type: "positional", required: true, description: "Task id" } },
      run({ args }) {
        const s = new Scheduler({ env: envFromArgs(args) });
        try {
          console.log(s.cancel(args["task-id"]) ? "cancelled" : "no such cancellable task");
        } finally {
          s.close();
        }
      },
    }),
    "run-once": defineCommand({
      meta: { name: "run-once", description: "Process at most one task" },
      args: { ...commonArgs },
      run({ args }) {
        const s = new Scheduler({ env: envFromArgs(args) });
        try {
          console.log(`processed ${s.runOnce()} task(s)`);
        } finally {
          s.close();
        }
      },
    }),
    daemon: defineCommand({
      meta: { name: "daemon", description: "Run the scheduler loop until interrupted" },
      args: { ...commonArgs, interval: { type: "string", description: "Idle poll seconds", default: "5" } },
      async run({ args }) {
        const s = new Scheduler({ env: envFromArgs(args) });
        const intervalMs = Number.parseInt(args.interval, 10) * 1000;
        let stop = false;
        const onSig = () => (stop = true);
        process.on("SIGINT", onSig);
        process.on("SIGTERM", onSig);
        console.log("scheduler daemon running; Ctrl+C to stop");
        while (!stop) {
          if (s.runOnce() === 0) await Bun.sleep(intervalMs);
        }
        s.close();
      },
    }),
  },
});

// ── compaction ────────────────────────────────────────────────────────────────

const compactionArgs = {
  ...commonArgs,
  "session-id": { type: "string", description: "Session id", default: "default" },
  room: { type: "string", description: "Room", default: "" },
} satisfies ArgsDef;

function compactionEngine(args: CommonArgs & { "session-id": string; room: string }): CompactionEngine {
  return new CompactionEngine({ env: envFromArgs(args), sessionId: args["session-id"], room: args.room });
}

const compactionCmd = defineCommand({
  meta: { name: "compaction", description: "Context compaction + archive" },
  subCommands: {
    stats: defineCommand({
      meta: { name: "stats", description: "Budget usage + archive size" },
      args: compactionArgs,
      run({ args }) {
        const e = compactionEngine(args);
        try {
          const s = e.stats();
          console.log(
            `tokens ${s.tokensUsed}/${s.tokenLimit} (${s.budgetPercent}%) · items ${s.loadedItems} · archived ${s.archivedCount}`,
          );
        } finally {
          e.close();
        }
      },
    }),
    archive: defineCommand({
      meta: { name: "archive", description: "Evict a context entry to the archive" },
      args: { ...compactionArgs, key: { type: "positional", required: true, description: "Context key" } },
      run({ args }) {
        const e = compactionEngine(args);
        try {
          console.log(e.evict(args.key) ? `archived ${args.key}` : `not loaded: ${args.key}`);
        } finally {
          e.close();
        }
      },
    }),
    retrieve: defineCommand({
      meta: { name: "retrieve", description: "Fetch archived content for a key" },
      args: { ...compactionArgs, key: { type: "positional", required: true, description: "Context key" } },
      run({ args }) {
        const e = compactionEngine(args);
        try {
          const content = e.retrieve(args.key);
          console.log(content === null ? `no archive for ${args.key}` : content.slice(0, 1000));
        } finally {
          e.close();
        }
      },
    }),
    "list-archive": defineCommand({
      meta: { name: "list-archive", description: "List archived entries" },
      args: compactionArgs,
      run({ args }) {
        const e = compactionEngine(args);
        try {
          for (const a of e.listArchive()) console.log(`${a.key}  ${a.tokens} tokens  ${a.tier}`);
        } finally {
          e.close();
        }
      },
    }),
  },
});

// ── isolation ─────────────────────────────────────────────────────────────────

const isolationCmd = defineCommand({
  meta: { name: "isolation", description: "Capability / room gating + audit" },
  subCommands: {
    doctor: defineCommand({
      meta: {
        name: "doctor",
        description: "Report the current isolation posture and what would break under real isolation (READ ONLY)",
      },
      args: { ...commonArgs, json: { type: "boolean", description: "Emit the raw report as JSON" } },
      run({ args }) {
        const report = analyzeIsolation(envFromArgs(args));
        if (args.json) printJson(report);
        else console.log(formatReport(report));
      },
    }),
    check: defineCommand({
      meta: { name: "check", description: "Check whether a room grants a capability" },
      args: {
        ...commonArgs,
        room: { type: "positional", required: true, description: "Room" },
        capability: { type: "positional", required: true, description: "Capability" },
      },
      run({ args }) {
        const env = envFromArgs(args);
        const session = createSession({ room: args.room, env });
        const allowed = session.has(args.capability);
        console.log(`${allowed ? "ALLOW" : "DENY"}  room=${args.room} capability=${args.capability}`);
        console.log(`  capabilities: ${[...session.capabilities].sort().join(", ")}`);
      },
    }),
    rooms: defineCommand({
      meta: { name: "rooms", description: "List rooms and their capabilities" },
      args: { ...commonArgs },
      run({ args }) {
        const env = envFromArgs(args);
        const rooms = Object.keys(env.config.roomSkills);
        if (rooms.length === 0) console.log("(no rooms configured)");
        for (const room of rooms) {
          console.log(`${room}: ${env.config.roomCapabilities(room).join(", ")}`);
        }
      },
    }),
    audit: defineCommand({
      meta: { name: "audit", description: "Show recent audit entries" },
      args: {
        ...commonArgs,
        room: { type: "string", description: "Filter by room" },
        limit: { type: "string", description: "Max entries", default: "50" },
      },
      run({ args }) {
        const env = envFromArgs(args);
        const entries = auditRead(env, {
          ...(args.room ? { room: args.room } : {}),
          limit: Number.parseInt(args.limit, 10),
        });
        for (const e of entries) {
          console.log(`${e.decision.padEnd(7)} ${e.room}/${e.event} ${e.capability} ${e.resource}`);
        }
      },
    }),
    denials: defineCommand({
      meta: { name: "denials", description: "Count today's denials" },
      args: { ...commonArgs, room: { type: "string", description: "Filter by room" } },
      run({ args }) {
        const env = envFromArgs(args);
        console.log(`${auditDenialsToday(env, args.room)} denial(s) today${args.room ? ` in ${args.room}` : ""}`);
      },
    }),
  },
});

// ── session ───────────────────────────────────────────────────────────────────

const sessionCmd = defineCommand({
  meta: { name: "session", description: "Agent session tracking" },
  subCommands: {
    start: defineCommand({
      meta: { name: "start", description: "Start a session" },
      args: {
        ...commonArgs,
        room: { type: "positional", required: true, description: "Room" },
        budget: { type: "positional", required: false, description: "Token budget" },
      },
      run({ args }) {
        const env = envFromArgs(args);
        const tracker = new SessionTracker({ env });
        const state = tracker.start(args.room, args.budget ? { budget: Number.parseInt(args.budget, 10) } : {});
        console.log(`session ${state.sessionId} started in ${state.room} (budget ${state.tokenLimit})`);
      },
    }),
    track: defineCommand({
      meta: { name: "track", description: "Record a context-load event on the active session" },
      args: {
        ...commonArgs,
        key: { type: "positional", required: true, description: "Context key" },
        tokens: { type: "positional", required: true, description: "Token count" },
      },
      run({ args }) {
        const env = envFromArgs(args);
        const active = activeSession(env);
        if (!active) {
          console.log("no active session");
          return;
        }
        const tracker = new SessionTracker({ env, sessionId: active.sessionId });
        tracker.track(args.key, Number.parseInt(args.tokens, 10));
        console.log(`tracked ${args.tokens} tokens for ${args.key}`);
      },
    }),
    end: defineCommand({
      meta: { name: "end", description: "End the active session" },
      args: {
        ...commonArgs,
        status: { type: "positional", required: false, description: "End status", default: "completed" },
        summary: { type: "positional", required: false, description: "Summary", default: "" },
      },
      run({ args }) {
        const env = envFromArgs(args);
        const active = activeSession(env);
        if (!active) {
          console.log("no active session");
          return;
        }
        const tracker = new SessionTracker({ env, sessionId: active.sessionId });
        tracker.end(args.status, args.summary);
        console.log(`session ${active.sessionId} ended (${args.status})`);
      },
    }),
    list: defineCommand({
      meta: { name: "list", description: "List rolled-up sessions" },
      args: { ...commonArgs, room: { type: "positional", required: false, description: "Filter by room" } },
      run({ args }) {
        const env = envFromArgs(args);
        for (const s of listSessions(env, args.room ? { room: args.room } : {})) {
          console.log(`${s.sessionId}  ${s.room}  ${s.tokensUsed}/${s.tokenLimit}  ${s.status}`);
        }
      },
    }),
    active: defineCommand({
      meta: { name: "active", description: "Show the active session" },
      args: { ...commonArgs },
      run({ args }) {
        const active = activeSession(envFromArgs(args));
        console.log(active ? `${active.sessionId}  ${active.room}  ${active.status}` : "no active session");
      },
    }),
  },
});

// ── check / init ──────────────────────────────────────────────────────────────

const checkCmd = defineCommand({
  meta: { name: "check", description: "Read-only health check of the environment" },
  args: { ...commonArgs },
  run({ args }) {
    const env = envFromArgs(args);
    const ok = (m: string) => console.log(`ok   ${m}`);
    const warn = (m: string) => console.log(`warn ${m}`);
    ok(`config schema ${env.config.schemaVersion}, root ${env.root}`);
    if (existsSync(env.agentMap)) ok("agent_map.md present");
    else warn("agent_map.md missing (run `harbor sync` or `harbor init`)");
    for (const target of env.config.homeBeaconTargets) {
      const p = `${env.root}/${target}`;
      if (!existsSync(p)) warn(`${target} missing`);
      else if (readFileSync(p, "utf8").includes("<!-- agent-env:sync -->")) ok(`${target} fresh`);
      else warn(`${target} present but unstamped (overwritten by another tool?)`);
    }
    const w = watcherStatus(env);
    console.log(`${w.running ? "ok  " : "warn"} watcher ${w.running ? `running (pid ${w.pid})` : "not running"}`);
    // Skill pool health: a pool that is configured but unreadable, or a skill
    // name that resolves from two pools, is invisible today — the room index
    // promises skills the MCP server will then refuse to serve.
    for (const pool of env.skillsDirs) {
      if (existsSync(pool)) ok(`skill pool ${pool}`);
      else warn(`skill pool ${pool} missing`);
    }
    const dups = findDuplicateSkills(env);
    if (dups.length === 0) {
      ok(`no duplicate skills across ${env.skillsDirs.length} pool(s)`);
    } else {
      const sample = dups.slice(0, 5).map((d) => d.name).join(", ");
      const more = dups.length > 5 ? ` (+${dups.length - 5} more)` : "";
      warn(`${dups.length} skill(s) resolve from more than one pool — first match wins: ${sample}${more}`);
    }
    if (museInstalled(env.root)) {
      const room = resolveMuseRoom(env);
      const act = computeMuseActivation(env, room);
      ok(`muse-code scoped to room '${room}' (${act.enabled.length} pool skills on, ${act.disabled.length} off; run 'harbor sync' to refresh)`);
    }
  },
});

const initCmd = defineCommand({
  meta: { name: "init", description: "Initialize the environment (seed agent_map.md + beacons)" },
  args: { ...commonArgs },
  run({ args }) {
    const env = envFromArgs(args);
    const seed = [
      "# Agent Map",
      "",
      "## Rooms",
      "",
      "| Room | Path | Purpose |",
      "|------|------|---------|",
      "",
      "## Projects",
      "",
      "| Project | Path | Status |",
      "|---------|------|--------|",
      "",
    ].join("\n");
    const wrote = !existsSync(env.agentMap) && writeIfChanged(env.agentMap, seed);
    runGenerate(env);
    console.log(`init: ${wrote ? "wrote" : "kept"} agent_map.md, generated beacons under ${env.root}`);
  },
});

/**
 * The bundled `extending-harbor` skill, seeded into the pool on `setup`. It is
 * the full step-by-step the beacon's always-read guardrail block points at:
 * how to add/route skills, add MCP servers, and reconcile — and the
 * anti-patterns (npx-global install, manual pool dumps, cross-agent symlinks)
 * that contaminate a Harbor environment. Bundling it as a string keeps the
 * package self-contained (no extra files in the npm allowlist) and makes every
 * `harbor setup` produce a machine that can teach an agent how to extend it.
 */
export const EXTENDING_HARBOR_SKILL = `---
name: extending-harbor
description: How to correctly add skills, MCP servers, and tools to a machine running Harbor. Read this before installing or routing anything — it prevents polluting the shared skill pool or leaking skills across agents.
---

# Extending a Harbor Environment

This machine runs Harbor, an agent control plane. Skills, MCP servers, and rooms
are managed through the \`harbor\` CLI. Going around it — \`npx skills add -g\`,
copying files into the pool, symlinking into an agent's auto-load directory —
breaks Harbor's routing and leaks one skill into every agent. Always use the
commands below.

## Add a skill

    harbor skill-install <source> --room <room>

\`<source>\` is a directory or a SKILL.md file. \`--room\` routes it so only that
room's agents see it; omit it to let Harbor auto-route by content.

To scaffold a brand-new skill first (TDD harness, placeholder content), fill
it in, then register it once ready:

    harbor skill-create <name> --no-register --dir <working-dir>
    # ...edit <working-dir>/<name>/SKILL.md...
    harbor skill-install <working-dir>/<name> --room <room>

Passing \`--room\` to \`skill-create\` WITHOUT \`--no-register\` copies the
placeholder into the pool and routes it immediately — \`--dir\` only changes
*where the working copy is written*, it does not stage or defer that. Always
pair \`--dir\` with \`--no-register\` for a genuine scaffold-then-fill workflow.

To overwrite an already-registered skill's content in place (e.g. filling in
a scaffold you registered too early):

    harbor skill-update <name> --source <file-or-dir>

To unregister/delete a skill:

    harbor skill-remove <name> --room <room>   # unregister from one room only
    harbor skill-remove <name>                 # unregister everywhere + delete pool files

NEVER do any of these:
- \`npx skills add -g <pkg>\` — dumps the skill flat in the pool and symlinks it
  into every agent's auto-load dir (the exact contamination this skill prevents).
- Manually \`cp\`/\`mv\` a skill into the pool (\`~/.agents/skills/\`).
- Hand-symlink a skill into an agent's directory.

## Route an existing pool skill to a room

    harbor skill-assign                 # report suggested routing
    harbor skill-assign --auto          # apply best-match routing
    harbor skill-assign --room <room>   # assign orphans to one room

If the room isn't in config yet but exists on disk
(\`~/rooms/<room>/room_rules.md\`), these create its config entry automatically.

## Wire Harbor's OWN meta-server into an agent

    harbor install --for <agent>          # print the config block (writes nothing)
    harbor install --for <agent> --write  # apply it (backs up the existing file)

Supported <agent>: claude-code, muse-code, cursor, opencode, codex, gemini, goose,
antigravity, pi, orchestrator. Muse Code is the exception to the MCP pattern:
it discovers the Harbor pool on the filesystem, so Harbor instead maintains
its room-scoped skills.activation block (harbor sync keeps it fresh). Each gets its own verified env-substitution
dialect — Antigravity is a DIFFERENT product from the Gemini CLI and has its
own config file. This wires Harbor's own \`read_skill\`/\`list_skills\`/etc. server —
it does NOT add a third-party MCP server (AgentPhone, Composio, ...); there is
no \`--command\`/\`--args\`/\`--env\` path through \`install\` for that.

## Add a THIRD-PARTY MCP server to a room

    harbor mcp-add --room <room> --name <name> --command <cmd> \\
      [--args a,b,c] [--env KEY=VALUE,KEY2=$VAR2]
    harbor mcp-gen --room <room>   # regenerate that room's .room-mcp.json

This is the sanctioned command for the thing \`harbor install\` above does NOT
do — it writes \`[[skills.rooms.<room>.mcp.servers]]\` structurally. Never hand-
edit that array in config.toml.

## After ANY change

    harbor sync

Regenerates the beacons (AGENTS.md / CLAUDE.md / .cursorrules) and every room's
skills_index.md so the environment reflects what you changed. Skipping this
leaves agents reading stale routing.

## Rules

- Don't hand-edit \`config.toml\` when a command owns the section (skill-install,
  skill-assign, skill-remove, mcp-add, install all write it structurally).
- Don't stop or fight the watcher; it owns the beacons and re-syncs on change.
- Verify your change landed: \`harbor skills-list --room <room>\` or \`harbor check\`.
`;

/**
 * Seed the bundled {@link EXTENDING_HARBOR_SKILL} into the pool if absent.
 * Idempotent — never overwrites an existing copy (an operator may have edited
 * it). Returns true when it wrote the file.
 */
export function seedExtendingHarborSkill(env: Environment): boolean {
  const p = join(env.skillsDir, "extending-harbor", "SKILL.md");
  if (existsSync(p)) return false;
  mkdirSync(join(env.skillsDir, "extending-harbor"), { recursive: true });
  writeFileSync(p, EXTENDING_HARBOR_SKILL);
  return true;
}

/**
 * Build the standard directory skeleton an Environment derives from config.
 * Mirrors the Python prototype's `create_tree` (cli.py:create_tree) — the
 * five-layer tree plus the state/skills/logs/sessions/archive dirs every core
 * module writes into. `mkdir -p`, so it is idempotent and safe to re-run.
 * Returns the directories that did not exist before this call.
 */
export function setupTree(env: Environment): string[] {
  const dirs = [
    env.root,
    env.workspace,
    env.rooms,
    env.dataDir,
    env.stateDir,
    env.skillsDir,
    env.logsDir,
    env.sessionsDir,
    env.archiveDir,
  ];
  const created: string[] = [];
  for (const d of dirs) {
    if (!existsSync(d)) created.push(d);
    mkdirSync(d, { recursive: true });
  }
  return created;
}

const setupCmd = defineCommand({
  meta: { name: "setup", description: "Build the directory tree from config and generate beacons" },
  args: { ...commonArgs },
  run({ args }) {
    const env = envFromArgs(args);
    const created = setupTree(env);
    const seededSkill = seedExtendingHarborSkill(env);
    // Seed agent_map.md if absent (init may already have written a richer one),
    // then generate beacons so a freshly-built tree is immediately usable.
    const seed = [
      "# Agent Map",
      "",
      "## Rooms",
      "",
      "| Room | Path | Purpose |",
      "|------|------|---------|",
      "",
      "## Projects",
      "",
      "| Project | Path | Status |",
      "|---------|------|--------|",
      "",
    ].join("\n");
    const wroteMap = !existsSync(env.agentMap) && writeIfChanged(env.agentMap, seed);
    runGenerate(env);
    console.log(
      `setup: created ${created.length} dir(s) under ${env.root}` +
        `${wroteMap ? ", seeded agent_map.md" : ""}` +
        `${seededSkill ? ", seeded extending-harbor skill" : ""}, generated beacons`,
    );
  },
});

// ── hypervisor: spawn / budget / gate / audit (Phase 3) ─────────────────────────

const spawnCmd = defineCommand({
  meta: { name: "spawn", description: "Spawn a Harbor-owned child process (room, budget, timeout)" },
  args: {
    ...commonArgs,
    room: { type: "string", description: "Room", default: "" },
    budget: { type: "string", description: "Token budget" },
    timeout: { type: "string", description: "Timeout (ms)" },
    "allow-path": { type: "string", description: "Allowed paths (':'-separated logical sandbox)" },
    confine: {
      type: "boolean",
      description: "Pin the child's cwd (and --allow-path entries) inside the room; symlink-safe",
    },
    cwd: { type: "string", description: "Working directory (must be inside the room with --confine)" },
  },
  async run({ args }) {
    const env = envFromArgs(args);
    const rest = ((args as unknown as { _?: string[] })._ ?? []).filter(Boolean);
    const command = rest[0];
    if (!command) {
      console.log("usage: harbor spawn [--room R] [--budget N] [--timeout MS] -- <command> [args...]");
      return;
    }
    const child = spawn(command, rest.slice(1), {
      harborEnv: env,
      ...(args.room ? { room: args.room } : {}),
      ...(args.budget ? { budget: Number.parseInt(args.budget, 10) } : {}),
      ...(args.timeout ? { timeout: Number.parseInt(args.timeout, 10) } : {}),
      ...(args["allow-path"] ? { allowedPaths: args["allow-path"].split(":").filter(Boolean) } : {}),
      ...(args.confine ? { confineToRoom: true } : {}),
      ...(args.cwd ? { cwd: args.cwd } : {}),
    });
    const code = await child.exited;
    if (child.stdout) {
      const out = (await new Response(child.stdout as ReadableStream).text()).trim();
      if (out) console.log(out);
    }
    console.log(
      `spawn: pid ${child.pid} room=${child.room} session=${child.sessionId} ` +
        `exit=${code}${child.timedOut ? " (timeout)" : ""} tokens=${child.tokensUsed}/${child.budget}`,
    );
  },
});

const budgetCmd = defineCommand({
  meta: { name: "budget", description: "In-process token budget check / spend" },
  subCommands: {
    check: defineCommand({
      meta: { name: "check", description: "Check whether tokens can be spent (no mutation)" },
      args: {
        ...commonArgs,
        "session-id": { type: "positional", required: true, description: "Session id" },
        key: { type: "positional", required: true, description: "Context key" },
        tokens: { type: "positional", required: true, description: "Token count" },
      },
      run({ args }) {
        const env = envFromArgs(args);
        const r = checkBudget(args["session-id"], args.key, Number.parseInt(args.tokens, 10), { env });
        console.log(`${r.ok ? "OK" : "DENY"}  ${r.used}/${r.limit} used, ${r.remaining} remaining${r.reason ? ` — ${r.reason}` : ""}`);
      },
    }),
    spend: defineCommand({
      meta: { name: "spend", description: "Debit tokens against a session budget" },
      args: {
        ...commonArgs,
        "session-id": { type: "positional", required: true, description: "Session id" },
        key: { type: "positional", required: true, description: "Context key" },
        tokens: { type: "positional", required: true, description: "Token count" },
      },
      run({ args }) {
        const env = envFromArgs(args);
        try {
          const r = spendBudget(args["session-id"], args.key, Number.parseInt(args.tokens, 10), { env });
          console.log(`spent: ${r.used}/${r.limit} used, ${r.remaining} remaining`);
        } catch (err) {
          if (err instanceof BudgetExceededError) console.log(`DENY  ${err.message}`);
          else throw err;
        }
      },
    }),
  },
});

const gateCmd = defineCommand({
  meta: { name: "gate", description: "Check whether a room may run a tool (room-gated capability check)" },
  args: {
    ...commonArgs,
    room: { type: "positional", required: true, description: "Room" },
    tool: { type: "positional", required: true, description: "Tool / capability name" },
    resource: { type: "positional", required: false, description: "Resource (e.g. skill name)" },
  },
  async run({ args }) {
    const env = envFromArgs(args);
    const session = createSession({ room: args.room, env });
    try {
      await runWithGateContext({ env, session }, () =>
        gate(args.tool, async (_resource: string) => true)(args.resource ?? ""),
      );
      console.log(`ALLOW  room=${args.room} tool=${args.tool}${args.resource ? ` resource=${args.resource}` : ""}`);
    } catch (err) {
      if (err instanceof AccessDeniedError) console.log(`DENY  ${err.message}`);
      else throw err;
    }
  },
});

const auditCmd = defineCommand({
  meta: { name: "audit", description: "Hypervisor audit trail (denials / allowances)" },
  subCommands: {
    recent: defineCommand({
      meta: { name: "recent", description: "Recent audit entries" },
      args: {
        ...commonArgs,
        room: { type: "string", description: "Filter by room" },
        limit: { type: "string", description: "Max entries", default: "20" },
      },
      run({ args }) {
        const env = envFromArgs(args);
        const entries = audit.recent({
          env,
          ...(args.room ? { room: args.room } : {}),
          limit: Number.parseInt(args.limit, 10),
        });
        for (const e of entries) {
          console.log(`${e.decision.padEnd(7)} ${e.room}/${e.event} ${e.capability} ${e.resource}`);
        }
      },
    }),
    denials: defineCommand({
      meta: { name: "denials", description: "Count today's denials" },
      args: { ...commonArgs, room: { type: "string", description: "Filter by room" } },
      run({ args }) {
        const env = envFromArgs(args);
        const n = audit.denialsToday(args.room, { env });
        console.log(`${n} denial(s) today${args.room ? ` in ${args.room}` : ""}`);
      },
    }),
  },
});

// ── Skill / MCP tooling ─────────────────────────────────────────────────────--

const skillsListCmd = defineCommand({
  meta: { name: "skills-list", description: "List pool skills with room assignments" },
  args: {
    ...commonArgs,
    room: { type: "string", description: "Filter to one room" },
    json: { type: "boolean", description: "Emit JSON (name/room/description per skill)" },
  },
  run({ args }) {
    const env = envFromArgs(args);
    const skills = listSkills(env, args.room);
    if (args.json) {
      printJson(skills);
      return;
    }
    if (skills.length === 0) {
      console.log(args.room ? `(no skills in room ${args.room})` : "(no skills in pool)");
      return;
    }
    for (const s of skills) {
      console.log(`${s.name.padEnd(28)} ${s.room.padEnd(16)} ${s.description}`);
    }
    console.log(`\n${skills.length} skill(s)`);
  },
});

const mcpCheckCmd = defineCommand({
  meta: { name: "mcp-check", description: "Validate MCP servers (command exists, env vars set)" },
  args: {
    ...commonArgs,
    room: { type: "string", description: "Check a single room" },
    connectivity: { type: "boolean", description: "Also run a brief process-start test" },
  },
  async run({ args }) {
    const env = envFromArgs(args);
    const opts = { connectivity: Boolean(args.connectivity) };
    const rooms = args.room ? [await validateRoom(env, args.room, opts)] : await validateAllRooms(env, opts);
    let allOk = true;
    for (const r of rooms) {
      if (r.status === "no_servers") {
        console.log(`  ${r.room}: no MCP servers configured`);
        continue;
      }
      for (const s of r.servers) {
        console.log(`  ${s.ok ? "✓" : "✗"} ${r.room}/${s.server} (${s.command} ${s.args.join(" ")})`);
        for (const c of s.checks) {
          if (!c.ok || !s.ok) console.log(`      ${c.ok ? "✓" : "✗"} ${c.check}: ${c.detail}`);
        }
        if (!s.ok) allOk = false;
      }
    }
    if (!allOk) process.exitCode = 1;
    else console.log("\n✅ All MCP servers OK");
  },
});

const mcpAddCmd = defineCommand({
  meta: {
    name: "mcp-add",
    description: "Add or update a third-party MCP server for a room (the structural alternative to hand-editing config.toml)",
  },
  args: {
    ...commonArgs,
    room: { type: "string", description: "Target room (existing in config, or on disk — see skill-room-add)" },
    name: { type: "string", description: "Server entry name" },
    command: { type: "string", description: "Server command" },
    args: { type: "string", description: "Comma-separated command args" },
    env: { type: "string", description: "Comma-separated KEY=VALUE env vars (stdio)" },
    url: { type: "string", description: "Remote MCP endpoint URL (HTTP/SSE) — alternative to --command" },
    type: { type: "string", description: "Remote transport: http (default) or sse" },
    headers: { type: "string", description: "Comma-separated KEY=VALUE headers for a remote server" },
  },
  run({ args }) {
    const env = envFromArgs(args);
    const room = args.room;
    const name = args.name;
    const command = args.command;
    const url = args.url;
    // A server is either stdio (--command) or remote (--url), never both.
    if (!room || !name) {
      console.error("mcp-add: --room and --name are required");
      process.exitCode = 1;
      return;
    }
    if (!command && !url) {
      console.error("mcp-add: one of --command (stdio) or --url (remote) is required");
      process.exitCode = 1;
      return;
    }
    if (command && url) {
      console.error("mcp-add: --command and --url are mutually exclusive");
      process.exitCode = 1;
      return;
    }
    const serverArgs = parseCommaList(args.args);
    const envVars = parseEnvPairs(args.env);
    const headerPairs = parseEnvPairs(args.headers);

    let result;
    try {
      result = addServerToRoom(env, room, {
        name,
        ...(url
          ? {
              url,
              type: args.type === "sse" ? "sse" : "http",
              ...(Object.keys(headerPairs).length > 0 ? { headers: headerPairs } : {}),
            }
          : {
              command: command as string,
              ...(serverArgs.length > 0 ? { args: serverArgs } : {}),
              ...(Object.keys(envVars).length > 0 ? { env: envVars } : {}),
            }),
      });
    } catch (err) {
      console.error(`mcp-add: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }

    if (!result.changed) {
      console.log(`'${name}' is already configured in '${room}' with this exact definition — no change.`);
    } else {
      console.log(`✓ Added '${name}' to room: ${room}${result.roomCreated ? " (room created)" : ""}`);
      console.log(`  Run 'harbor mcp-gen --room ${room}' to regenerate its .room-mcp.json.`);
    }
  },
});

const mcpRemoveCmd = defineCommand({
  meta: {
    name: "mcp-remove",
    description: "Remove an MCP server from a room (structural inverse of mcp-add)",
  },
  args: {
    ...commonArgs,
    room: { type: "string", description: "Room to remove the server from" },
    name: { type: "string", description: "Server entry name to remove" },
  },
  run({ args }) {
    const env = envFromArgs(args);
    const room = args.room;
    const name = args.name;
    if (!room || !name) {
      console.error("mcp-remove: --room and --name are both required");
      process.exitCode = 1;
      return;
    }
    let result;
    try {
      result = removeServerFromRoom(env, room, name);
    } catch (err) {
      console.error(`mcp-remove: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      result.changed
        ? `✓ Removed '${name}' from room: ${room}`
        : `'${name}' is not configured in '${room}' — nothing to remove.`,
    );
  },
});

const mcpGenCmd = defineCommand({
  meta: { name: "mcp-gen", description: "Generate per-room .room-mcp.json configs" },
  args: { ...commonArgs, room: { type: "string", description: "Generate for one room" } },
  run({ args }) {
    const env = envFromArgs(args);
    if (args.room) {
      const p = generateRoomConfig(env, args.room);
      console.log(p ? `  ${args.room}: MCP servers → ${p}` : `  ${args.room}: no MCP servers configured`);
      return;
    }
    const results = generateRoomConfigs(env);
    for (const [room, p] of Object.entries(results)) {
      console.log(p ? `  ${room}: MCP servers → ${p}` : `  ${room}: no MCP servers configured`);
    }
  },
});

const mcpMergeCmd = defineCommand({
  meta: { name: "mcp-merge", description: "Merge several rooms' MCP servers into one config" },
  args: {
    ...commonArgs,
    output: { type: "string", alias: "o", description: "Write merged JSON to this path" },
    "no-prefix": { type: "boolean", description: "Keep bare server names (prefix only on collision)" },
    list: { type: "boolean", description: "List rooms that declare MCP servers" },
  },
  run({ args }) {
    const env = envFromArgs(args);
    if (args.list) {
      console.log("Rooms with MCP servers:");
      for (const r of roomsWithMcp(env)) console.log(`  ${r}`);
      return;
    }
    // citty collects bare positionals (the room names) on args._.
    const positionals = ((args as Record<string, unknown>)._ as string[] | undefined) ?? [];
    const selected = positionals.length > 0 ? positionals : roomsWithMcp(env);
    if (selected.length === 0) {
      console.log("No rooms with MCP servers found");
      process.exitCode = 1;
      return;
    }
    const merged = mergeConfigs(env, selected, {
      prefix: !args["no-prefix"],
      ...(args.output ? { output: args.output } : {}),
    });
    if (args.output) {
      console.log(`Merged MCP config for ${selected.length} room(s) → ${args.output}`);
    } else {
      printJson(merged);
    }
  },
});

const skillCreateCmd = defineCommand({
  meta: { name: "skill-create", description: "Scaffold a new skill with a TDD harness" },
  args: {
    ...commonArgs,
    name: { type: "positional", required: true, description: "Skill slug" },
    room: {
      type: "string",
      description: "Target room — passing this registers the skill (copies into the pool + routes) immediately, unless --no-register",
    },
    description: { type: "string", description: "One-line description" },
    "no-register": {
      type: "boolean",
      description: "Scaffold only — never copy into the pool, even with --room. Follow up with skill-install once the content is ready",
    },
    dir: {
      type: "string",
      description:
        "Working copy location (default: <data dir>/skills-in-progress). Does NOT defer or stage registration — " +
        "that's controlled solely by --room/--no-register; use --no-register if you want to edit here before anything touches the pool",
    },
  },
  run({ args }) {
    const env = envFromArgs(args);
    const res = scaffold(env, args.name, {
      ...(args.room ? { room: args.room } : {}),
      ...(args.description ? { description: args.description } : {}),
      register: !args["no-register"] && Boolean(args.room),
      ...(args.dir ? { workDir: args.dir } : {}),
    });
    for (const f of res.files) console.log(`  created ${f}`);
    console.log(`\nScaffolded at ${res.skillDir}`);
    console.log(res.registered ? `Registered to room: ${res.room}` : "Not registered (--no-register or no --room).");
  },
});

// citty's ArgType has no repeatable/array flag — a re-declared `--room` just
// overwrites the previous value, it doesn't accumulate. Multi-room selection
// on the non-interactive path is exposed instead as a single comma-separated
// `--room a,b,c`, shared by skill-install and skill-room-add below. Splitting
// on `,` can never fragment a legitimate room name: isValidRoomName (see
// config-edit.ts) already forbids commas in a valid slug, and every value
// here is validated downstream by install()/addSkillToAnotherRoom() before
// it touches config or disk.
function parseCommaList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((r) => r.trim())
    .filter((r) => r.length > 0);
}

/** `--room` is the one caller with its own name for this same parsing. */
const parseRooms = parseCommaList;

/** Parse `--env KEY1=VAL1,KEY2=VAL2` into a plain object. Segments without a
 * `=` (or with an empty key) are dropped rather than producing a bad entry. */
function parseEnvPairs(value: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of parseCommaList(value)) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    out[pair.slice(0, eq).trim()] = pair.slice(eq + 1);
  }
  return out;
}

const skillInstallCmd = defineCommand({
  meta: { name: "skill-install", description: "Install a skill into the pool and route it to a room" },
  args: {
    ...commonArgs,
    // Positionals are read from args._ (citty mis-parses multiple declared
    // positionals). Forms: `<source>` (name = basename) or `<name> <source>`.
    name: { type: "string", description: "Skill slug (else derived from the source path)" },
    source: { type: "string", description: "Source directory or SKILL.md file" },
    room: { type: "string", description: "Target room, or comma-separated for several (first is primary). Else prompts interactively (or auto-routes by score with --auto / non-interactively)" },
    auto: { type: "boolean", description: "Auto-route by score, no prompt (for scripting/CI)" },
    "dry-run": { type: "boolean", description: "Report source/destination/room only" },
  },
  async run({ args }) {
    const env = envFromArgs(args);
    const positionals = ((args as Record<string, unknown>)._ as string[] | undefined) ?? [];
    let name = args.name;
    let source = args.source;
    if (!source) {
      // <name> <source> when two positionals; <source> alone otherwise.
      if (positionals.length >= 2) {
        name = name ?? positionals[0];
        source = positionals[1];
      } else if (positionals.length === 1) {
        source = positionals[0];
      }
    }
    if (!source) {
      console.error("skill-install: a source path is required");
      process.exitCode = 1;
      return;
    }
    name = name ?? basename(source.replace(/\/+$/, "")).replace(/\.md$/, "");
    const dryRun = Boolean(args["dry-run"]);
    const explicitRooms = parseRooms(args.room);

    // Interactive room picker: only when nothing already decided the room and
    // a human is actually there to ask. --room/--auto/--dry-run/non-TTY all
    // keep the prior silent single-room behavior unchanged (never hang a
    // scripted/CI/piped invocation waiting for input that can't arrive).
    if (explicitRooms.length === 0 && !args.auto && !dryRun && canPrompt()) {
      const rooms = listConfiguredRooms(env);
      // No configured rooms to choose from yet (e.g. the very first install):
      // pickRooms([]) returns [] with no prompt shown, which used to hit the
      // "at least one room is required" error below and block the install
      // entirely. Fall through instead to the same default-room path the
      // non-interactive branch uses — install() already handles a room-less
      // call via routeRoom's fallback to the configured default room.
      if (rooms.length > 0) {
        const peek = install(env, name, source, { dryRun: true }); // side-effect-free room suggestion
        const picked = await pickRooms(rooms, {
          message: `Which room(s) should '${name}' be installed into?`,
          suggested: rooms.some((r) => r.room === peek.room) ? [peek.room] : [],
        });
        if (picked === null) {
          console.log("Cancelled.");
          return;
        }
        if (picked.length === 0) {
          console.error("skill-install: at least one room is required");
          process.exitCode = 1;
          return;
        }
        const [primary, ...extra] = picked as [string, ...string[]];
        const res = install(env, name, source, { room: primary });
        console.log(`✓ Installed ${res.name} → ${res.installedPath}`);
        console.log(`✓ Routed to room: ${res.room}`);
        for (const room of extra) {
          const r = addSkillToAnotherRoom(env, name, room);
          console.log(`✓ Also granted in: ${r.room}${r.roomCreated ? " (room created)" : ""}`);
        }
        return;
      }
    }

    const [primaryRoom, ...extraRooms] = explicitRooms;
    const res = install(env, name, source, {
      ...(primaryRoom ? { room: primaryRoom } : {}),
      dryRun,
    });
    if (res.dryRun) {
      console.log(`Would install: ${res.name}`);
      console.log(`  from: ${res.source}`);
      console.log(`  to:   ${res.installedPath}`);
      console.log(`  room: ${res.room}`);
      for (const room of extraRooms) console.log(`  also: ${room}`);
    } else {
      console.log(`✓ Installed ${res.name} → ${res.installedPath}`);
      console.log(`✓ Routed to room: ${res.room}`);
      for (const room of extraRooms) {
        const r = addSkillToAnotherRoom(env, name, room);
        console.log(`✓ Also granted in: ${r.room}${r.roomCreated ? " (room created)" : ""}`);
      }
    }
  },
});

const skillAssignCmd = defineCommand({
  meta: { name: "skill-assign", description: "Route orphan skills to rooms (report / auto / one room)" },
  args: {
    ...commonArgs,
    auto: { type: "boolean", description: "Auto-assign each orphan to its best room" },
    room: { type: "string", description: "Assign all orphans to this room" },
  },
  run({ args }) {
    const env = envFromArgs(args);
    if (args.auto || args.room) {
      const mode = args.room ? "room" : "auto";
      const { result, env: fresh } = assignOrphansAndReload(env, mode, args.room ? { room: args.room } : {});
      const n = Object.keys(result.assigned).length;
      for (const [skill, room] of Object.entries(result.assigned)) console.log(`  ${skill} → ${room}`);
      generateRoomIndexes(fresh);
      const remaining = getOrphanSkills(fresh).length;
      console.log(`\nAssigned ${n} skill(s). ${remaining} orphan(s) remaining.`);
      return;
    }
    // report (default)
    const res = assignOrphans(env, "report");
    if (res.orphans.length === 0) {
      console.log("✅ All skills are assigned to rooms.");
      return;
    }
    console.log(`⚠️  ${res.orphans.length} unassigned skill(s):\n`);
    for (const o of res.orphans) {
      const sugg = o.scores.slice(0, 3).map((s) => `${s.room}(${s.score})`).join(", ") || "(no clear match)";
      console.log(`  ${o.name}\n    ${o.description.slice(0, 80)}\n    → ${sugg}\n`);
    }
  },
});

const skillRoomAddCmd = defineCommand({
  meta: {
    name: "skill-room-add",
    description: "Grant an already-installed skill access to another room (additive; a room created after the skill exists is fine)",
  },
  args: {
    ...commonArgs,
    skill: { type: "string", description: "Skill name (must already be in the pool)" },
    room: { type: "string", description: "Room(s) to grant, comma-separated for several. Else prompts interactively" },
  },
  async run({ args }) {
    const env = envFromArgs(args);
    const positionals = ((args as Record<string, unknown>)._ as string[] | undefined) ?? [];
    const skill = args.skill ?? positionals[0];
    const rooms = parseRooms(args.room ?? positionals[1]);
    if (!skill) {
      console.error("skill-room-add: a skill name is required");
      process.exitCode = 1;
      return;
    }

    if (rooms.length === 0) {
      if (!canPrompt()) {
        console.error("skill-room-add: --room is required in a non-interactive context");
        process.exitCode = 1;
        return;
      }
      // Fail fast on a mistyped/uninstalled skill BEFORE the interactive
      // prompt — addSkillToAnotherRoom checks this too, but only after the
      // full picker interaction, which is a wasted round-trip for the
      // operator on a simple typo.
      if (!findSkillDir(env, skill)) {
        console.error(`skill-room-add: skill '${skill}' not found in the pool`);
        process.exitCode = 1;
        return;
      }
      const already = roomsForSkill(env, skill);
      const configured = listConfiguredRooms(env);
      // Every configured room already granted ⇒ every picker option would be
      // disabled, but pickRooms' underlying prompt requires a selection —
      // an unwinnable prompt the operator could only escape via Ctrl+C.
      // Short-circuit before it can be shown.
      if (configured.length > 0 && configured.every((r) => already.includes(r.room))) {
        console.log(`'${skill}' is already granted in every configured room (${already.join(", ")}) — nothing to do.`);
        return;
      }
      const picked = await pickRooms(configured, {
        message:
          `Grant '${skill}' access to which additional room(s)?` +
          (already.length ? ` (already in: ${already.join(", ")})` : ""),
        disabledRooms: already,
      });
      if (picked === null) {
        console.log("Cancelled.");
        return;
      }
      if (picked.length === 0) {
        console.error("skill-room-add: at least one room is required");
        process.exitCode = 1;
        return;
      }
      for (const r of picked) {
        const result = addSkillToAnotherRoom(env, skill, r);
        console.log(`✓ Granted '${skill}' in: ${result.room}${result.roomCreated ? " (room created)" : ""}`);
      }
      return;
    }

    for (const r of rooms) {
      const result = addSkillToAnotherRoom(env, skill, r);
      if (!result.changed) {
        console.log(`'${skill}' is already granted in '${r}' — no change.`);
      } else {
        console.log(`✓ Granted '${skill}' in: ${result.room}${result.roomCreated ? " (room created)" : ""}`);
      }
    }
  },
});

const skillUpdateCmd = defineCommand({
  meta: {
    name: "skill-update",
    description: "Overwrite an already-installed skill's pool content in place (room grants untouched)",
  },
  args: {
    ...commonArgs,
    name: { type: "string", description: "Skill name (must already be in the pool)" },
    source: { type: "string", description: "Source directory or SKILL.md file" },
    "dry-run": { type: "boolean", description: "Report the planned overwrite only" },
  },
  run({ args }) {
    const env = envFromArgs(args);
    const positionals = ((args as Record<string, unknown>)._ as string[] | undefined) ?? [];
    const name = args.name ?? positionals[0];
    const source = args.source ?? positionals[1];
    if (!name || !source) {
      console.error("skill-update: a skill name and a source path are both required");
      process.exitCode = 1;
      return;
    }
    let res;
    try {
      res = updateSkill(env, name, source, { dryRun: Boolean(args["dry-run"]) });
    } catch (err) {
      console.error(`skill-update: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
    if (res.dryRun) {
      console.log(`Would overwrite: ${res.installedPath}`);
      console.log(`  from: ${res.source}`);
    } else {
      console.log(`✓ Updated ${res.name} ← ${res.source}`);
    }
  },
});

const skillRemoveCmd = defineCommand({
  meta: {
    name: "skill-remove",
    description:
      "Unregister a skill from one room (--room), or fully remove it — unregister everywhere + delete pool files",
  },
  args: {
    ...commonArgs,
    name: { type: "string", description: "Skill name" },
    room: { type: "string", description: "Only unregister from this room; omit for full removal" },
    yes: { type: "boolean", description: "Skip the confirmation prompt (required to proceed non-interactively)" },
  },
  async run({ args }) {
    const env = envFromArgs(args);
    const positionals = ((args as Record<string, unknown>)._ as string[] | undefined) ?? [];
    const name = args.name ?? positionals[0];
    if (!name) {
      console.error("skill-remove: a skill name is required");
      process.exitCode = 1;
      return;
    }
    const room = args.room;
    const isFullRemoval = !room;

    if (!args.yes) {
      const message = isFullRemoval
        ? `Fully remove '${name}' — unregister from every room and delete its pool files?`
        : `Unregister '${name}' from '${room}'? (pool files and other room grants are untouched)`;
      if (!canPrompt()) {
        console.error(`skill-remove: pass --yes to confirm in a non-interactive context (${message})`);
        process.exitCode = 1;
        return;
      }
      if (!(await confirmAction(message))) {
        console.log("Cancelled.");
        return;
      }
    }

    let res;
    try {
      res = removeSkill(env, name, room ? { room } : {});
    } catch (err) {
      console.error(`skill-remove: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
    if (res.roomsUnregistered.length === 0 && !res.poolDeleted) {
      console.log(`'${name}' was not registered in '${room}' — no change.`);
      return;
    }
    for (const r of res.roomsUnregistered) console.log(`✓ Unregistered from: ${r}`);
    if (res.poolDeleted) console.log(`✓ Deleted pool files for '${name}'`);
  },
});

// ── Agent integrations (Phase 5) ──────────────────────────────────────────────

const mcpServerCmd = defineCommand({
  meta: { name: "mcp-server", description: "Run the Harbor MCP server over stdio (JSON-RPC; Tier 1 universal)" },
  args: {
    ...commonArgs,
    room: { type: "string", description: "Room (overrides AGENT_ENV_ROOM for this server)" },
    session: { type: "string", description: "Session id (overrides AGENT_ENV_SESSION)" },
  },
  async run({ args }) {
    const env = envFromArgs(args);
    const procEnv: Record<string, string | undefined> = {
      ...process.env,
      ...(args.room ? { AGENT_ENV_ROOM: args.room } : {}),
      ...(args.session ? { AGENT_ENV_SESSION: args.session } : {}),
    };

    // ── Per-room orphan reaper ──────────────────────────────────────────────
    // Multiple MCP clients (e.g. Antigravity IDE + subagents + Claude Code +
    // `harbor mcp-check --connect`) legitimately run concurrent `harbor mcp-server`
    // processes in the same room, each owning its own private stdio pipe.
    // We MUST NOT kill a live predecessor whose parent process (ppid > 1) is
    // still alive — doing so severs an active client's MCP connection. We only
    // reap a predecessor if it has been orphaned (reparented to launchd/init,
    // ppid === 1). Active servers exit naturally on stdin EOF or idleTimer.
    const roomKey = args.room ?? procEnv.AGENT_ENV_ROOM ?? "default";
    const pidfile = new PidFile(join(env.stateDir, "mcp-server", `${roomKey}.pid`));
    const stalePid = pidfile.read();
    let predecessorAliveWithParent = false;
    if (stalePid !== null && stalePid !== process.pid && pidfile.isRunning()) {
      let ppid = -1;
      try {
        const out = Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(stalePid)], {
          stdout: "pipe",
          stderr: "ignore",
        });
        ppid = Number.parseInt(out.stdout.toString().trim(), 10);
      } catch {
        ppid = -1;
      }
      if (ppid === 1) {
        try {
          process.kill(stalePid, "SIGTERM");
        } catch {
          // already gone
        }
      } else if (ppid > 1) {
        predecessorAliveWithParent = true;
      }
    }
    if (!predecessorAliveWithParent) {
      pidfile.write(process.pid);
    }
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (pidfile.read() === process.pid) pidfile.remove();
    };
    process.on("exit", cleanup);
    process.on("SIGINT", () => {
      cleanup();
      process.exit(0);
    });
    process.on("SIGTERM", () => {
      cleanup();
      process.exit(0);
    });

    // ── Idle self-timeout ───────────────────────────────────────────────────
    // Covers the case where the harness abandons this connection without ever
    // sending a signal at all (it just stops writing to stdin). Exit on our
    // own rather than waiting to be reaped by the *next* invocation's
    // singleton check. Override with HARBOR_MCP_IDLE_TIMEOUT_MS; 0 disables.
    const idleTimeoutMs = Number(process.env.HARBOR_MCP_IDLE_TIMEOUT_MS ?? 15 * 60_000);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        cleanup();
        process.exit(0);
      }, idleTimeoutMs).unref();
    };
    if (idleTimeoutMs > 0) resetIdleTimer();

    // Lazily import the integration so the CLI's startup path stays light and the
    // `harbor` self-import in the server module is only resolved when serving.
    // `write` is injectable on runStdioServer specifically so we can piggyback
    // the idle-reset here instead of attaching a second consumer to stdin
    // (stdin is already locked by runStdioServer's own async-iterator read).
    const { createMcpServer, runStdioServer } = await import("../integrations/mcp-server.ts");
    const server = createMcpServer({ env, procEnv });
    await runStdioServer(server, undefined, (line) => {
      if (idleTimeoutMs > 0) resetIdleTimer();
      process.stdout.write(line);
    });
  },
});

const installCmd = defineCommand({
  meta: {
    name: "install",
    description: "Emit an agent's MCP/integration config (use --write to apply it with a backup)",
  },
  args: {
    ...commonArgs,
    for: { type: "string", description: `Agent: ${AGENT_IDS.join(" | ")}` },
    write: { type: "boolean", description: "Apply the config to the agent's file (backs it up first)" },
    path: { type: "string", description: "Override the target config path" },
    command: { type: "string", description: "Server command (default 'harbor')" },
    "server-name": { type: "string", description: "Entry name (default 'harbor')" },
    room: {
      type: "string",
      description:
        "Default room baked into the emitted config (defaults to the environment's configured default room). " +
        "Used by agents whose config can express a fallback or nothing at all; agents that interpolate live " +
        "still let AGENT_ENV_ROOM from the launching shell win.",
    },
  },
  run({ args }) {
    const agent = args.for as AgentId | undefined;
    if (!agent || !AGENT_IDS.includes(agent)) {
      console.error(`install: --for <agent> is required. Valid agents: ${AGENT_IDS.join(", ")}`);
      process.exitCode = 1;
      return;
    }
    const opts = {
      ...(args.command ? { command: args.command } : {}),
      ...(args["server-name"] ? { serverName: args["server-name"] } : {}),
      // Only the "orchestrator" target's format consumes `rooms` (one
      // connection per room); every other agent ignores it. Resolved here,
      // not inside install.ts, so that module stays free of any
      // Environment/config dependency of its own.
      ...(agent === "orchestrator" ? { rooms: Object.keys(envFromArgs(args).config.roomSkills) } : {}),
      // `room` is the room baked into the emitted config. Agents whose config
      // interpolates live (claude-code, gemini) use it only as the `:-default`
      // fallback; ones that cannot substitute at all (goose) use it as the
      // literal value; the rest ignore it. Resolved here, not inside
      // install.ts, so that module stays free of an Environment dependency.
      room: args.room ?? envFromArgs(args).config.skillDefaultRoom,
      // Muse Code has no MCP entry to emit: its integration is the
      // room-scoped skills.activation block computed from the live pool
      // (muse-code.ts). Resolved here so install.ts stays environment-free.
      ...(agent === "muse-code"
        ? (() => {
            const env = envFromArgs(args);
            const room = resolveMuseRoom(env, args.room);
            const act = computeMuseActivation(env, room);
            return {
              room,
              muse: { room, pool: getAllSkillNames(env), user: act.user, project: act.project, projectRoot: env.root },
            };
          })()
        : {}),
    };
    if (args.write) {
      const r = applyConfig(agent, { ...opts, ...(args.path ? { path: args.path } : {}) });
      if (agent === "muse-code") {
        // Record the room so `harbor sync` (and the watcher) keep Muse
        // scoped to it instead of reverting to the configured default.
        persistMuseRoom(envFromArgs(args), (opts as { room: string }).room);
        const muse = (opts as { muse: { room: string; user: Record<string, string> } }).muse;
        console.log(
          `install: muse-code scoped to room '${muse.room}' (${Object.keys(muse.user).length} pool skills disabled; harbor sync keeps this fresh)`,
        );
      }
      if (r.action === "unchanged") {
        console.log(`install: ${agent} already configured at ${r.path} (no change)`);
      } else {
        console.log(`install: ${r.action} ${r.path}${r.backup ? ` (backup: ${r.backup})` : ""}`);
      }
      return;
    }
    // Default: EMIT to stdout, mutate nothing.
    const s = emitSnippet(agent, opts);
    console.log(s.snippet);
    console.log("");
    for (const line of s.instructions.split("\n")) console.log(`# ${line}`);
    console.log(`#`);
    console.log(`# Nothing was written. Re-run with --write to apply (a backup is made first).`);
  },
});

const secretsCmd = defineCommand({
  meta: {
    name: "secrets",
    description: "Keychain-backed secrets — keep credentials out of agent config files",
  },
  subCommands: {
    set: defineCommand({
      meta: { name: "set", description: "Store a secret. The VALUE is read from stdin, never argv." },
      args: { name: { type: "positional", required: true, description: "Secret name" } },
      async run({ args }) {
        // stdin, never argv: a value passed as an argument is visible to `ps`
        // for the lifetime of the call.
        const value = (await Bun.stdin.text()).replace(/\n$/, "");
        if (!value) {
          console.error("secrets set: no value on stdin. Pipe it, e.g.:  printf %s \"$TOKEN\" | harbor secrets set my-key");
          process.exitCode = 1;
          return;
        }
        try {
          await setSecret(args.name, value);
        } catch (err) {
          console.error(`secrets set: ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 1;
          return;
        }
        console.log(`✓ stored '${args.name}' (${value.length} chars) in the OS keychain`);
      },
    }),
    get: defineCommand({
      meta: { name: "get", description: "Print a secret to stdout (for $(...) capture)" },
      args: { name: { type: "positional", required: true, description: "Secret name" } },
      async run({ args }) {
        const v = await getSecret(args.name);
        if (v == null) {
          console.error(`secrets get: '${args.name}' not found`);
          process.exitCode = 1;
          return;
        }
        process.stdout.write(v);
      },
    }),
    list: defineCommand({
      meta: { name: "list", description: "Show stored secrets by name + length (never the value)" },
      args: { name: { type: "string", description: "Comma-separated names to check" } },
      async run({ args }) {
        const names = parseCommaList(args.name);
        if (names.length === 0) {
          console.log("usage: harbor secrets list --name a,b,c");
          console.log("(the OS keychain has no portable list-by-service; pass the names to check)");
          return;
        }
        const infos = await describeSecrets(names);
        if (infos.length === 0) {
          console.log("(none of those names are stored)");
          return;
        }
        for (const i of infos) console.log(`  ${i.name.padEnd(28)} ${String(i.length).padStart(5)} chars  ${i.prefix}…`);
      },
    }),
    rm: defineCommand({
      meta: { name: "rm", description: "Remove a secret from the keychain" },
      args: { name: { type: "positional", required: true, description: "Secret name" } },
      async run({ args }) {
        console.log((await removeSecret(args.name)) ? `✓ removed '${args.name}'` : `'${args.name}' was not stored`);
      },
    }),
    export: defineCommand({
      meta: { name: "export", description: "Emit shell export lines that resolve from the keychain at run time" },
      args: { name: { type: "string", description: "Comma-separated secret names" } },
      async run({ args }) {
        const names = parseCommaList(args.name);
        if (names.length === 0) {
          console.error("secrets export: --name a,b,c is required");
          process.exitCode = 1;
          return;
        }
        for (const line of await exportLines(names)) console.log(line);
      },
    }),
    doctor: defineCommand({
      meta: {
        name: "doctor",
        description: "Scan every supported agent's config for credentials sitting in plaintext",
      },
      args: { home: { type: "string", description: "Home dir to resolve agent config paths under" } },
      run({ args }) {
        const home = args.home ?? defaultHome();
        const findings = scanConfigs(agentConfigPaths(home));
        if (findings.length === 0) {
          console.log("✅ No plaintext credentials found in any supported agent's config.");
          return;
        }
        console.log(`⚠️  ${findings.length} plaintext credential(s) found:\n`);
        for (const f of findings) {
          const tag = f.expired ? " [EXPIRED — delete it, do not migrate]" : "";
          console.log(`  ${f.file}`);
          console.log(`    ${f.location}  (${f.kind}, ${f.length} chars, ${f.prefix}…)${tag}`);
        }
        console.log(`\nMove each into the keychain, then reference it from the config:`);
        console.log(`  printf %s "$VALUE" | harbor secrets set <name>`);
        console.log(`  harbor secrets export --name <name>   # add to your shell profile`);
        console.log(`\nNote: clients differ on substitution syntax — see 'harbor install --for <agent>'.`);
        process.exitCode = 1;
      },
    }),
  },
});

const buzzPackCmd = defineCommand({
  meta: {
    name: "buzz-pack",
    description: "Emit a Buzz Persona Pack from Harbor rooms (one room -> one persona)",
  },
  args: {
    ...commonArgs,
    out: { type: "string", description: "Output directory for the pack" },
    room: { type: "string", description: "Emit a single room (default: every configured room)" },
    id: { type: "string", description: "Pack id (default 'com.harbor.rooms')" },
    name: { type: "string", description: "Pack display name (default 'Harbor Rooms')" },
    version: { type: "string", description: "Pack version (default '0.1.0')" },
    "dry-run": { type: "boolean", description: "Show what would be emitted, write nothing" },
    "private-term": {
      type: "string",
      description: "Comma-separated terms to warn about in descriptions before publishing",
    },
  },
  run({ args }) {
    const env = envFromArgs(args);
    let plan;
    try {
      plan = planPack(env, {
        ...(args.room ? { room: args.room } : {}),
        ...(args.id ? { packId: args.id } : {}),
        ...(args.name ? { packName: args.name } : {}),
        ...(args.version ? { version: args.version } : {}),
      });
    } catch (err) {
      console.error(`buzz-pack: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }

    console.log(`${plan.personas.length} persona(s) from Harbor rooms:`);
    for (const p of plan.personas) {
      console.log(`  ${p.name.padEnd(22)} ${String(p.skills.length).padStart(3)} skill(s)  ${p.mcp_servers.length} mcp`);
    }
    console.log(`  ${plan.skillsToCopy.length} unique skill(s) to copy`);

    // Buzz drops a command-less MCP server SILENTLY; say so here instead.
    for (const d of plan.droppedServers) {
      console.log(`  ⚠️  ${d.room}: dropped MCP server '${d.server}' — ${d.reason}`);
    }
    for (const m of plan.missingSkills) {
      console.log(`  ⚠️  ${m.room}: skill '${m.skill}' is not in the pool — omitted`);
    }

    // A pack embeds room descriptions and full skill CONTENT. Warn BEFORE it
    // is written, because publishing one is equivalent to publishing the
    // skills themselves.
    const terms = parseCommaList(args["private-term"]);
    const hits = findSensitive(plan, terms);
    if (hits.length > 0) {
      console.log("");
      console.log("⚠️  Private terms appear in:");
      for (const h of hits) console.log(`     ${h}`);
    }

    if (!args.out || args["dry-run"]) {
      console.log("");
      console.log(args.out ? "Dry run — nothing written." : "No --out given — nothing written.");
      return;
    }

    const res = writePack(env, plan, args.out);
    console.log("");
    console.log(`✓ Wrote pack to ${res.outDir}`);
    console.log(`  ${res.personaFiles.length} persona file(s), ${res.skillsCopied} skill(s) copied`);
    console.log("");
    console.log("Validate it with Buzz before use:  buzz pack validate " + res.outDir);
    console.log("A pack contains your skill CONTENT — review before publishing it anywhere.");
  },
});

const channelToolsCmd = defineCommand({
  meta: {
    name: "channel-tools",
    description: "Show the skills + MCP servers a Buzz channel exposes (reads ~/.buzz/channel-tools.toml)",
  },
  args: {
    ...commonArgs,
    channel: { type: "positional", required: false, description: "Channel name or UUID (omit for a directory of all mapped channels)" },
    policy: { type: "string", description: "Path to channel-tools.toml (default ~/.buzz/channel-tools.toml)" },
    map: { type: "boolean", description: "Scope this channel on the fly: create its room + record the mapping" },
    room: { type: "string", description: "Room to map to (with --map; default: derived from the channel name)" },
    json: { type: "boolean", description: "Emit JSON (the shape the Buzz GUI panel reads)" },
  },
  run({ args }) {
    const env = envFromArgs(args);
    const policyPath = args.policy ?? defaultPolicyPath();
    const channel = args.channel as string | undefined;

    // --map: ensure the channel is scoped (create room + mapping), then report.
    if (args.map) {
      if (!channel) {
        console.error("channel-tools --map: a channel is required");
        process.exitCode = 1;
        return;
      }
      let result;
      try {
        result = mapChannel(env, policyPath, channel, args.room);
      } catch (err) {
        if (err instanceof ChannelToolsError) {
          console.error(`channel-tools: ${err.message}`);
          process.exitCode = 1;
          return;
        }
        throw err;
      }
      if (args.json) {
        printJson(result);
        return;
      }
      console.log(
        result.mappingCreated
          ? `✓ Scoped '${result.channel}' → room '${result.room}'`
          : `'${result.channel}' is already scoped → room '${result.room}'`,
      );
      return;
    }

    // No channel argument → directory view of every mapped channel.
    if (!channel) {
      let channels;
      try {
        channels = listChannels(policyPath);
      } catch (err) {
        if (err instanceof ChannelToolsError) {
          console.error(`channel-tools: ${err.message}`);
          process.exitCode = 1;
          return;
        }
        throw err;
      }
      if (args.json) {
        printJson(channels);
        return;
      }
      if (channels.length === 0) {
        console.log(`(no channels mapped in ${policyPath})`);
        return;
      }
      console.log(`Channels mapped in ${policyPath}:`);
      for (const c of channels) console.log(`  ${c.channel.padEnd(28)} → ${c.room ?? "(no room)"}`);
      console.log("");
      console.log("Show one:  harbor channel-tools <channel>");
      return;
    }

    let tools;
    try {
      tools = resolveChannelTools(env, policyPath, channel);
    } catch (err) {
      if (err instanceof ChannelToolsError) {
        console.error(`channel-tools: ${err.message}`);
        process.exitCode = 1;
        return;
      }
      throw err;
    }

    if (args.json) {
      printJson(tools);
      return;
    }

    if (!tools.scoped) {
      console.log(`Channel '${channel}' has no entry in ${policyPath}.`);
      console.log("It is NOT Harbor-scoped — the agent keeps its harness's own configured extensions.");
      return;
    }
    if (!tools.room) {
      console.log(`Channel '${channel}' is mapped but has no room.`);
      if (tools.mcpServers.length > 0) {
        console.log("Explicit MCP servers:");
        for (const m of tools.mcpServers) console.log(`  ${m.name}  (${m.source})`);
      }
      return;
    }

    console.log(`Channel '${channel}' → room '${tools.room}'`);
    console.log("");
    console.log(`Skills (${tools.skills.length}):`);
    if (tools.skills.length === 0) console.log("  (none)");
    for (const s of tools.skills) {
      const flag = s.present ? " " : "!";
      const desc = s.description ? `  — ${s.description}` : "";
      console.log(` ${flag} ${s.name}${desc}`);
    }
    console.log("");
    console.log(`MCP servers (${tools.mcpServers.length}):`);
    if (tools.mcpServers.length === 0) console.log("  (none)");
    for (const m of tools.mcpServers) console.log(`  ${m.name}  (${m.source})`);
    console.log("");
    console.log("Add a NEW skill to this channel:      harbor skill-install <src> --room " + tools.room);
    console.log("Add an EXISTING skill to this channel: harbor skill-room-add <skill> --room " + tools.room);
    console.log("Add an MCP server to this channel:     harbor mcp-add --room " + tools.room + " --name <n> --command <cmd>");
  },
});

const roomPersonasCmd = defineCommand({
  meta: {
    name: "room-personas",
    description: "List the persona files a Harbor room offers (rooms/<room>/agents/*.md)",
  },
  args: {
    ...commonArgs,
    room: { type: "positional", required: true, description: "Room name" },
    json: { type: "boolean", description: "Emit JSON (the shape the Buzz GUI persona picker reads)" },
  },
  run({ args }) {
    const env = envFromArgs(args);
    const personas = listRoomPersonas(env, args.room as string);
    if (args.json) {
      printJson(personas);
      return;
    }
    if (personas.length === 0) {
      console.log(`(room '${args.room}' has no personas in rooms/${args.room}/agents/)`);
      return;
    }
    console.log(`Personas in room '${args.room}':`);
    for (const p of personas) console.log(`  ${p.name}${p.preview ? ` — ${p.preview}` : ""}`);
  },
});

const roomPersonaCmd = defineCommand({
  meta: {
    name: "room-persona",
    description: "Read or edit a single room persona file's full text (the canonical persona)",
  },
  args: {
    ...commonArgs,
    room: { type: "positional", required: true, description: "Room name" },
    name: { type: "positional", required: true, description: "Persona name (agents/<name>.md)" },
    json: { type: "boolean", description: "Emit JSON { room, name, path, body }" },
    "set-body": { type: "string", description: "Overwrite the persona file with this text (edits the canonical persona)" },
  },
  run({ args }) {
    const env = envFromArgs(args);
    const room = args.room as string;
    const name = args.name as string;

    if (args["set-body"] != null) {
      const path = writeRoomPersona(env, room, name, args["set-body"] as string);
      if (args.json) {
        printJson({ room, name, path, saved: true });
        return;
      }
      console.log(`✓ Saved persona '${name}' → ${path}`);
      return;
    }

    const path = join(env.rooms, room, "agents", `${name}.md`);
    let body = "";
    try {
      body = readFileSync(path, "utf8");
    } catch {
      console.error(`room-persona: '${name}' not found in room '${room}' (${path})`);
      process.exitCode = 1;
      return;
    }
    if (args.json) {
      printJson({ room, name, path, body });
      return;
    }
    console.log(body);
  },
});

const channelPersonaCmd = defineCommand({
  meta: {
    name: "channel-persona",
    description: "Show or manage the persona (system prompt) a Buzz channel runs under — auto-derived from its room, or overridden",
  },
  args: {
    ...commonArgs,
    channel: { type: "positional", required: true, description: "Channel name or UUID" },
    policy: { type: "string", description: "Path to channel-tools.toml (default ~/.buzz/channel-tools.toml)" },
    json: { type: "boolean", description: "Emit JSON (the shape the Buzz GUI panel reads)" },
    "set-file": { type: "string", description: "Override: point the persona at this file" },
    "set-inline": { type: "string", description: "Override: use this text as the persona (stored under ~/.buzz/personas/)" },
    sync: { type: "boolean", description: "Auto-apply the room persona if unambiguous (points persona_file at the live room file)" },
    remove: { type: "boolean", description: "Clear any override, reverting to the room-derived persona (or none)" },
  },
  run({ args }) {
    const env = envFromArgs(args);
    const policyPath = args.policy ?? defaultPolicyPath();
    const channel = args.channel as string;

    if (args.remove) {
      removeChannelPersona(policyPath, channel);
    } else if (args["set-inline"]) {
      const file = writeCustomPersona(channel, args["set-inline"] as string);
      setChannelPersonaFile(policyPath, channel, file);
    } else if (args["set-file"]) {
      setChannelPersonaFile(policyPath, channel, args["set-file"] as string);
    } else if (args.sync) {
      const res = syncChannelPersona(env, policyPath, channel);
      if (args.json) {
        printJson(res);
        return;
      }
      console.log(res.synced ? `✓ Applied room persona → ${res.path}` : `(not applied: ${res.reason})`);
      return;
    }

    const resolved = resolveChannelPersona(env, policyPath, channel);
    if (args.json) {
      printJson(resolved);
      return;
    }
    if (!resolved.effective) {
      console.log(
        resolved.ambiguous
          ? `'${channel}': room '${resolved.room}' has several personas — pick one: ${resolved.roomOptions.map((o) => o.name).join(", ")}`
          : `'${channel}': no persona (uses the agent's base prompt)`,
      );
      return;
    }
    const src = resolved.overridden ? "override" : "from room";
    console.log(`'${channel}' persona: ${resolved.effective.name} (${src})`);
    if (resolved.effective.preview) console.log(`  ${resolved.effective.preview}`);
    if (resolved.roomOptions.length > 1) {
      console.log(`  room offers: ${resolved.roomOptions.map((o) => o.name).join(", ")}`);
    }
  },
});

const approvalCmd = defineCommand({
  meta: {
    name: "approval",
    description: "Human-in-the-loop grants for a cross-room skill load (docs/SPEC_hardening.md step 2)",
  },
  subCommands: {
    grant: defineCommand({
      meta: {
        name: "grant",
        description: "Pre-approve a specific (session, room, resource) cross-room request",
      },
      args: {
        ...commonArgs,
        session: { type: "positional", required: true, description: "Session id making the request" },
        room: { type: "positional", required: true, description: "The room the session is scoped to" },
        resource: { type: "positional", required: true, description: "The skill/resource being requested" },
        minutes: { type: "string", description: `Grant lifetime in minutes (default 15, max ${MAX_GRANT_SECONDS / 60})` },
        approver: { type: "string", description: "Your name/identifier, recorded in the audit trail" },
      },
      run({ args }) {
        const env = envFromArgs(args);
        const minutes = args.minutes ? Number.parseInt(args.minutes, 10) : 15;
        if (!Number.isFinite(minutes) || minutes <= 0) {
          console.error("approval grant: --minutes must be a positive number");
          process.exitCode = 1;
          return;
        }
        const now = Date.now() / 1000;
        const grant = saveGrant(
          env,
          {
            sessionId: args.session,
            room: args.room,
            tool: "read_skill",
            resource: args.resource,
            targetRoom: "",
            reason: "manually approved via `harbor approval grant`",
          },
          { granted: true, expiresAt: now + minutes * 60, approver: args.approver ?? "" },
          now,
        );
        const actualMinutes = Math.round((grant.expiresAt - now) / 60);
        console.log(
          `✓ Granted '${grant.resource}' to session '${grant.sessionId}' in room '${grant.room}' ` +
            `for ${actualMinutes} minute(s)${grant.approver ? ` (approver: ${grant.approver})` : ""}.`,
        );
        if (actualMinutes < minutes) {
          console.log(`  (clamped from ${minutes}m — grants cannot exceed ${MAX_GRANT_SECONDS / 60}m)`);
        }
      },
    }),
    list: defineCommand({
      meta: { name: "list", description: "Show every live (unexpired) grant" },
      args: { ...commonArgs },
      run({ args }) {
        const env = envFromArgs(args);
        const grants = listGrants(env);
        if (grants.length === 0) {
          console.log("(no live grants)");
          return;
        }
        const now = Date.now() / 1000;
        for (const g of grants) {
          const remaining = Math.round((g.expiresAt - now) / 60);
          console.log(
            `  ${g.sessionId.padEnd(16)} ${g.room.padEnd(16)} ${g.resource.padEnd(24)} ` +
              `${remaining}m left${g.approver ? `  (${g.approver})` : ""}`,
          );
        }
      },
    }),
    purge: defineCommand({
      meta: { name: "purge", description: "Delete every expired grant row" },
      args: { ...commonArgs },
      run({ args }) {
        const n = purgeExpiredGrants(envFromArgs(args));
        console.log(`purged ${n} expired grant(s)`);
      },
    }),
  },
});

// ── Harbor Server: serve / tenant / token / service ───────────────────────────

const DEFAULT_SERVER_DATA_DIR = join(homedir(), ".harbor-server");

const serverArgs = {
  "data-dir": {
    type: "string",
    description: `Server data directory (env HARBOR_DATA_DIR; default ${DEFAULT_SERVER_DATA_DIR})`,
  },
} satisfies ArgsDef;

function serverDataDir(args: { "data-dir"?: string }): string {
  return args["data-dir"] || process.env.HARBOR_DATA_DIR || DEFAULT_SERVER_DATA_DIR;
}

/** Parse an integer option; on a bad value print `<cmd>: ...` and return undefined. */
function intOption(cmd: string, name: string, raw: string, min: number, max: number): number | undefined {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    console.error(`${cmd}: ${name} must be an integer between ${min} and ${max} (got '${raw}')`);
    process.exitCode = 1;
    return undefined;
  }
  return n;
}

/** Run `fn`, turning a TenantError into a one-line message and a non-zero exit. */
/**
 * A server session in a room with no configured skill list can read nothing (only
 * Core treats that as "unrestricted"), so a token or grant for such a room is
 * useless until skills are assigned. Say so rather than let it look broken.
 */
function warnIfRoomEmpty(cp: ControlPlane, tenantId: string, room: string): void {
  if (!room) return;
  try {
    const r = cp.tenantEnvironment(tenantId).config.roomSkills[room];
    if (r && (r.skills ?? []).length > 0) return;
    console.error(
      `note: room '${room}' has no skills configured for tenant '${tenantId}', so this can read nothing yet. ` +
        `Install one with: harbor skill-install <dir> --room ${room} --config ${cp.tenantConfigPath(tenantId)}`,
    );
  } catch {
    // the tenant environment is reported by the command itself
  }
}

function tenantAction<T>(cmd: string, fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    if (err instanceof TenantError) {
      console.error(`${cmd}: ${err.message}`);
      process.exitCode = 1;
      return undefined;
    }
    throw err;
  }
}

const serveCmd = defineCommand({
  meta: {
    name: "serve",
    description: "Run Harbor Server: authenticated HTTP MCP (POST /mcp) for many tenants",
  },
  args: {
    ...serverArgs,
    host: { type: "string", description: "Bind address (env HARBOR_HOST; default 127.0.0.1)" },
    port: { type: "string", description: "Port (env HARBOR_PORT; default 8787)" },
    "allowed-origins": {
      type: "string",
      description: "Comma-separated browser Origins allowed to call /mcp (env HARBOR_ALLOWED_ORIGINS; default none)",
    },
    "rate-limit": {
      type: "string",
      description: "Requests per minute per token (env HARBOR_RATE_LIMIT; default 120)",
    },
    "adapters-config": { type: "string", description: "Operator adapter config JSON (env HARBOR_ADAPTERS_CONFIG); secret names only" },
    "pack-roots": { type: "string", description: "Comma-separated governed pack roots (default <data-dir>/packs)" },
  },
  async run({ args }) {
    const dataDir = serverDataDir(args);
    const host = args.host || process.env.HARBOR_HOST || "127.0.0.1";
    const port = intOption("serve", "--port", args.port || process.env.HARBOR_PORT || "8787", 0, 65535);
    const rate = intOption("serve", "--rate-limit", args["rate-limit"] || process.env.HARBOR_RATE_LIMIT || "120", 1, 1_000_000);
    if (port === undefined || rate === undefined) return;
    const allowedOrigins = parseCommaList(args["allowed-origins"] || process.env.HARBOR_ALLOWED_ORIGINS);

    // Loaded lazily, like mcp-server: it pulls in the whole MCP integration.
    const { startServer } = await import("./http-server.ts");
    let server: ReturnType<typeof startServer>;
    try {
      const adaptersPath = args["adapters-config"] || process.env.HARBOR_ADAPTERS_CONFIG;
      const adapters = adaptersPath ? loadAdapterConfig(adaptersPath) : {};
      const packRoots = parseCommaList(args["pack-roots"] || process.env.HARBOR_PACK_ROOTS);
      server = startServer({ dataDir, host, port, allowedOrigins, rateLimitPerMinute: rate, ...adapters, ...(packRoots.length ? { packRoots } : {}) });
    } catch (err) {
      console.error(`serve: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
    // Human messages go to stderr; stdout carries only the JSON access log.
    const tenants = server.controlPlane.listTenants().length;
    console.error(`serve: listening on http://${host.includes(":") ? `[${host}]` : host}:${server.port} (data: ${dataDir}, ${tenants} tenant(s))`);
    if (tenants === 0) {
      console.error("serve: no tenants yet — `harbor tenant create <id>` then `harbor token create --tenant <id> --room <room>`");
    }
    if (!isLoopbackHost(host)) {
      console.error("serve: bound beyond loopback — put a TLS-terminating reverse proxy in front (tokens travel in the clear otherwise)");
    }
    await awaitInterrupt();
    console.error("serve: draining in-flight requests…");
    await server.stop();
    closeAllDbs();
  },
});

const tenantCmd = defineCommand({
  meta: { name: "tenant", description: "Manage Harbor Server tenants" },
  subCommands: {
    create: defineCommand({
      meta: { name: "create", description: "Create a tenant (its own skill pool, config, audit log and budgets)" },
      args: {
        ...serverArgs,
        id: { type: "positional", required: true, description: "Tenant id (3-40 chars: a-z, 0-9, '-')" },
        note: { type: "string", description: "Free-text note" },
      },
      run({ args }) {
        const cp = new ControlPlane(serverDataDir(args));
        const t = tenantAction("tenant create", () => cp.createTenant(args.id, args.note ? { note: args.note } : {}));
        if (!t) return;
        const cfg = cp.tenantConfigPath(t.id);
        console.log(`✓ tenant '${t.id}' created`);
        console.log(`  root:   ${cp.tenantRoot(t.id)}`);
        console.log(`  config: ${cfg}`);
        console.log("Next:");
        console.log(`  harbor tenant add-room ${t.id} --room <room>                     # create a room`);
        console.log(`  harbor skill-install <skill-dir> --room <room> --config ${cfg}   # add a skill to it`);
        console.log(`  harbor token create --tenant ${t.id} --room <room>              # mint an access token`);
      },
    }),
    list: defineCommand({
      meta: { name: "list", description: "List tenants" },
      args: { ...serverArgs, json: { type: "boolean", description: "Emit JSON" } },
      run({ args }) {
        const cp = new ControlPlane(serverDataDir(args));
        const rows = cp.listTenants().map((t) => ({
          ...t,
          root: cp.tenantRoot(t.id),
          tokens: cp.listTokens(t.id).filter((k) => k.revokedAt === null).length,
        }));
        if (args.json) return printJson(rows);
        if (rows.length === 0) return console.log("(no tenants)");
        for (const r of rows) {
          console.log(`  ${r.id.padEnd(24)} ${r.status.padEnd(10)} ${String(r.tokens).padStart(3)} token(s)  ${r.root}`);
        }
      },
    }),
    "add-room": defineCommand({
      meta: {
        name: "add-room",
        description: "Create a room for a tenant (what skill-install --room and token create --room require)",
      },
      args: {
        ...serverArgs,
        id: { type: "positional", required: true, description: "Tenant id" },
        room: { type: "string", description: "Room name (letters, digits, '-', '_')" },
        description: { type: "string", description: "One-line description for the room's rules file" },
      },
      run({ args }) {
        if (!args.room) {
          console.error("tenant add-room: --room is required");
          process.exitCode = 1;
          return;
        }
        const cp = new ControlPlane(serverDataDir(args));
        const r = tenantAction("tenant add-room", () =>
          cp.createRoom(args.id, args.room as string, args.description ? { description: args.description } : {}),
        );
        if (!r) return;
        console.log(r.created ? `✓ room '${args.room}' created for tenant '${args.id}'` : `room '${args.room}' already exists for tenant '${args.id}'`);
        console.log(`  It holds no skills yet: harbor skill-install <skill-dir> --room ${args.room} --config ${cp.tenantConfigPath(args.id)}`);
      },
    }),
    suspend: defineCommand({
      meta: { name: "suspend", description: "Suspend a tenant: all its tokens stop working immediately" },
      args: { ...serverArgs, id: { type: "positional", required: true, description: "Tenant id" } },
      run({ args }) {
        const t = tenantAction("tenant suspend", () => new ControlPlane(serverDataDir(args)).setTenantStatus(args.id, "suspended"));
        if (t) console.log(`✓ tenant '${t.id}' suspended`);
      },
    }),
    resume: defineCommand({
      meta: { name: "resume", description: "Resume a suspended tenant" },
      args: { ...serverArgs, id: { type: "positional", required: true, description: "Tenant id" } },
      run({ args }) {
        const t = tenantAction("tenant resume", () => new ControlPlane(serverDataDir(args)).setTenantStatus(args.id, "active"));
        if (t) console.log(`✓ tenant '${t.id}' resumed`);
      },
    }),
  },
});

const tokenCmd = defineCommand({
  meta: { name: "token", description: "Manage Harbor Server access tokens" },
  subCommands: {
    create: defineCommand({
      meta: {
        name: "create",
        description: "Mint a token bound to a tenant and a room. The secret is shown ONCE and cannot be recovered.",
      },
      args: {
        ...serverArgs,
        tenant: { type: "string", description: "Tenant id" },
        room: { type: "string", description: "Room the token is fixed to" },
        label: { type: "string", description: "Free-text label (who/what this token is for)" },
        "ttl-days": { type: "string", description: "Expire after N days (default: never)" },
        capabilities: { type: "string", description: "Comma-separated capability ceiling (default: the room's own)" },
        "allow-admin": { type: "boolean", description: "Permit the 'admin' capability (bypasses room gating!)" },
        "allow-unconfigured-room": { type: "boolean", description: "Allow a room the tenant has not configured yet" },
        principal: {
          type: "string",
          description: "The person this token is for (audit names them; suspend/revoke and quotas apply per person)",
        },
        "daily-token-quota": {
          type: "string",
          description: "Max skill-content tokens delivered per UTC day, counted per person across all their tokens and sessions",
        },
        "daily-read-quota": { type: "string", description: "Max skill loads (read_skill + activate_skill) per UTC day, same accounting" },
        "max-sensitivity": {
          type: "string",
          description:
            "Highest sensitivity a skill may carry to be delivered to this token (public | internal | restricted). Above it is hidden and refused; unlabeled skills are refused too. Omit for no ceiling.",
        },
        delegate: {
          type: "boolean",
          description:
            "A house-agent token: no room, person, quota or ceiling of its own; each request names the person it acts for (Harbor-On-Behalf-Of) and that person's grant decides the rest. See `principal grant`.",
        },
        json: { type: "boolean", description: "Emit JSON" },
      },
      run({ args }) {
        if (!args.tenant || (!args.room && !args.delegate)) {
          console.error("token create: --tenant and --room are required (a --delegate token takes no --room)");
          process.exitCode = 1;
          return;
        }
        let ttlSeconds: number | undefined;
        if (args["ttl-days"]) {
          const days = Number(args["ttl-days"]);
          if (!Number.isFinite(days) || days <= 0) {
            console.error("token create: --ttl-days must be a positive number");
            process.exitCode = 1;
            return;
          }
          ttlSeconds = Math.round(days * 86400);
        }
        const caps = parseCommaList(args.capabilities);
        let dailyTokenQuota: number | undefined;
        let dailyReadQuota: number | undefined;
        if (args["daily-token-quota"]) {
          dailyTokenQuota = intOption("token create", "--daily-token-quota", args["daily-token-quota"], 1, Number.MAX_SAFE_INTEGER);
          if (dailyTokenQuota === undefined) return;
        }
        if (args["daily-read-quota"]) {
          dailyReadQuota = intOption("token create", "--daily-read-quota", args["daily-read-quota"], 1, Number.MAX_SAFE_INTEGER);
          if (dailyReadQuota === undefined) return;
        }
        const cp = new ControlPlane(serverDataDir(args));
        const made = tenantAction("token create", () =>
          cp.createToken({
            tenantId: args.tenant as string,
            ...(args.room ? { room: args.room } : {}),
            ...(args.delegate ? { delegate: true } : {}),
            ...(args.principal ? { principal: args.principal } : {}),
            ...(dailyTokenQuota !== undefined ? { dailyTokenQuota } : {}),
            ...(dailyReadQuota !== undefined ? { dailyReadQuota } : {}),
            ...(args["max-sensitivity"] ? { maxSensitivity: args["max-sensitivity"] as Sensitivity } : {}),
            ...(args.label ? { label: args.label } : {}),
            ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
            ...(caps.length > 0 ? { capabilities: caps } : {}),
            ...(args["allow-admin"] ? { allowAdmin: true } : {}),
            ...(args["allow-unconfigured-room"] ? { allowUnconfiguredRoom: true } : {}),
          }),
        );
        if (!made) return;
        warnIfRoomEmpty(cp, made.record.tenantId, made.record.room);
        if (args.json) return printJson({ token: made.token, ...made.record });
        console.log(made.token);
        console.error(
          `token ${made.record.id} for tenant '${made.record.tenantId}', ` +
            (made.record.delegate
              ? `DELEGATE (acts only for a person named in Harbor-On-Behalf-Of, with their grant)`
              : `room '${made.record.room}'` +
                `${made.record.principal ? `, person '${made.record.principal}'` : ""}` +
                `, ceiling ${made.record.maxSensitivity ?? "none (every skill its room grants)"}`) +
            `${made.record.expiresAt ? `, expires ${new Date(made.record.expiresAt * 1000).toISOString()}` : ""}.`,
        );
        console.error("This is the only time the secret is shown. Store it now; revoke with `harbor token revoke " + made.record.id + "`.");
      },
    }),
    list: defineCommand({
      meta: { name: "list", description: "List tokens (never shows secrets)" },
      args: { ...serverArgs, tenant: { type: "string", description: "Only this tenant" }, json: { type: "boolean", description: "Emit JSON" } },
      run({ args }) {
        const rows = new ControlPlane(serverDataDir(args)).listTokens(args.tenant || undefined);
        if (args.json) return printJson(rows);
        if (rows.length === 0) return console.log("(no tokens)");
        const now = Date.now() / 1000;
        for (const r of rows) {
          const state = r.revokedAt !== null ? "revoked" : r.expiresAt !== null && r.expiresAt <= now ? "expired" : "active";
          const quota =
            r.dailyTokenQuota !== null || r.dailyReadQuota !== null
              ? ` [quota/day: ${r.dailyTokenQuota ?? "∞"} tok, ${r.dailyReadQuota ?? "∞"} loads]`
              : "";
          const ceiling = r.delegate ? " [delegate]" : r.maxSensitivity ? ` [ceiling: ${r.maxSensitivity}]` : "";
          console.log(
            `  ${tokenHandle(r.id).padEnd(20)} ${r.tenantId.padEnd(20)} ${(r.room || "-").padEnd(16)} ${state.padEnd(8)} ` +
              `${(r.principal || "-").padEnd(24)} ${r.label}${quota}${ceiling}`,
          );
        }
      },
    }),
    revoke: defineCommand({
      meta: { name: "revoke", description: "Revoke a token by id (takes effect on its next request)" },
      args: { ...serverArgs, id: { type: "positional", required: true, description: "Token id (the 12 hex chars after hbr_)" } },
      run({ args }) {
        const t = tenantAction("token revoke", () => new ControlPlane(serverDataDir(args)).revokeToken(args.id));
        if (t) console.log(`✓ token ${t.id} revoked`);
      },
    }),
  },
});

const principalCmd = defineCommand({
  meta: {
    name: "principal",
    description: "Manage the people tokens are issued to (suspend, resume, offboard, see today's usage)",
  },
  subCommands: {
    list: defineCommand({
      meta: { name: "list", description: "List people, their status, live tokens and today's delivery" },
      args: {
        ...serverArgs,
        tenant: { type: "string", description: "Only this tenant" },
        json: { type: "boolean", description: "Emit JSON" },
      },
      run({ args }) {
        const rows = new ControlPlane(serverDataDir(args)).listPrincipals(args.tenant || undefined);
        if (args.json) return printJson(rows);
        if (rows.length === 0) return console.log("(no people yet — issue a token with --principal)");
        for (const r of rows) {
          console.log(
            `  ${r.tenantId.padEnd(20)} ${r.id.padEnd(32)} ${r.status.padEnd(10)} ${String(r.activeTokens).padStart(2)} token(s)  ` +
              `today: ${r.usedTokensToday} tok, ${r.usedReadsToday} loads`,
          );
        }
      },
    }),
    suspend: defineCommand({
      meta: { name: "suspend", description: "Suspend a person: every token issued to them stops working on its next request" },
      args: {
        ...serverArgs,
        id: { type: "positional", required: true, description: "Person (the --principal used at token creation)" },
        tenant: { type: "string", description: "Tenant id" },
      },
      run({ args }) {
        if (!args.tenant) return void (console.error("principal suspend: --tenant is required"), (process.exitCode = 1));
        const p = tenantAction("principal suspend", () =>
          new ControlPlane(serverDataDir(args)).setPrincipalStatus(args.tenant as string, args.id, "suspended"),
        );
        if (p) console.log(`✓ '${p.id}' suspended in tenant '${p.tenantId}' (${p.activeTokens} token(s) now refused)`);
      },
    }),
    resume: defineCommand({
      meta: { name: "resume", description: "Resume a suspended person" },
      args: {
        ...serverArgs,
        id: { type: "positional", required: true, description: "Person" },
        tenant: { type: "string", description: "Tenant id" },
      },
      run({ args }) {
        if (!args.tenant) return void (console.error("principal resume: --tenant is required"), (process.exitCode = 1));
        const p = tenantAction("principal resume", () =>
          new ControlPlane(serverDataDir(args)).setPrincipalStatus(args.tenant as string, args.id, "active"),
        );
        if (p) console.log(`✓ '${p.id}' resumed in tenant '${p.tenantId}'`);
      },
    }),
    grant: defineCommand({
      meta: {
        name: "grant",
        description:
          "Set what a delegate (house-agent) token may do FOR this person: their room, the highest sensitivity they may be handed, and daily quotas. Replaces any earlier grant.",
      },
      args: {
        ...serverArgs,
        id: { type: "positional", required: true, description: "Person" },
        tenant: { type: "string", description: "Tenant id" },
        room: { type: "string", description: "The room the house agent works in for them" },
        clearance: { type: "string", description: "public | internal | restricted (required: there is no implicit 'everything')" },
        "daily-token-quota": { type: "string", description: "Max skill-content tokens delivered per UTC day (shared with their own tokens)" },
        "daily-read-quota": { type: "string", description: "Max skill loads per UTC day (shared with their own tokens)" },
      },
      run({ args }) {
        if (!args.tenant || !args.room || !args.clearance) {
          console.error("principal grant: --tenant, --room and --clearance are required");
          process.exitCode = 1;
          return;
        }
        let dailyTokenQuota: number | undefined;
        let dailyReadQuota: number | undefined;
        if (args["daily-token-quota"]) {
          dailyTokenQuota = intOption("principal grant", "--daily-token-quota", args["daily-token-quota"], 1, Number.MAX_SAFE_INTEGER);
          if (dailyTokenQuota === undefined) return;
        }
        if (args["daily-read-quota"]) {
          dailyReadQuota = intOption("principal grant", "--daily-read-quota", args["daily-read-quota"], 1, Number.MAX_SAFE_INTEGER);
          if (dailyReadQuota === undefined) return;
        }
        const g = tenantAction("principal grant", () =>
          new ControlPlane(serverDataDir(args)).setGrant(args.tenant as string, args.id, {
            room: args.room as string,
            clearance: args.clearance as Sensitivity,
            ...(dailyTokenQuota !== undefined ? { dailyTokenQuota } : {}),
            ...(dailyReadQuota !== undefined ? { dailyReadQuota } : {}),
          }),
        );
        if (g) {
          warnIfRoomEmpty(new ControlPlane(serverDataDir(args)), g.tenantId, g.room);
          console.log(`✓ a delegate token may act for '${g.principal}' in tenant '${g.tenantId}': room '${g.room}', up to ${g.clearance}`);
          console.log("  Takes effect on the person's next request. A session open under a different room or clearance is ended and must re-initialize.");
        }
      },
    }),
    ungrant: defineCommand({
      meta: { name: "ungrant", description: "Remove a person's grant: a delegate token can no longer act for them" },
      args: {
        ...serverArgs,
        id: { type: "positional", required: true, description: "Person" },
        tenant: { type: "string", description: "Tenant id" },
      },
      run({ args }) {
        if (!args.tenant) return void (console.error("principal ungrant: --tenant is required"), (process.exitCode = 1));
        const removed = tenantAction("principal ungrant", () =>
          new ControlPlane(serverDataDir(args)).removeGrant(args.tenant as string, args.id),
        );
        if (removed !== undefined) console.log(removed ? `✓ grant for '${args.id}' removed` : `'${args.id}' had no grant`);
      },
    }),
    grants: defineCommand({
      meta: { name: "grants", description: "List what delegate tokens may do for whom" },
      args: {
        ...serverArgs,
        tenant: { type: "string", description: "Only this tenant" },
        json: { type: "boolean", description: "Emit JSON" },
      },
      run({ args }) {
        const rows = new ControlPlane(serverDataDir(args)).listGrants(args.tenant || undefined);
        if (args.json) return printJson(rows);
        if (rows.length === 0) return console.log("(no grants — a delegate token can act for nobody)");
        for (const g of rows) {
          const quota =
            g.dailyTokenQuota !== null || g.dailyReadQuota !== null
              ? `  [quota/day: ${g.dailyTokenQuota ?? "∞"} tok, ${g.dailyReadQuota ?? "∞"} loads]`
              : "";
          console.log(`  ${g.tenantId.padEnd(20)} ${g.principal.padEnd(32)} ${g.room.padEnd(16)} up to ${g.clearance}${quota}`);
        }
      },
    }),
    revoke: defineCommand({
      meta: {
        name: "revoke",
        description: "Offboard: permanently revoke every token issued to a person and remove their grant (use suspend for a reversible stop)",
      },
      args: {
        ...serverArgs,
        id: { type: "positional", required: true, description: "Person" },
        tenant: { type: "string", description: "Tenant id" },
      },
      run({ args }) {
        if (!args.tenant) return void (console.error("principal revoke: --tenant is required"), (process.exitCode = 1));
        const n = tenantAction("principal revoke", () =>
          new ControlPlane(serverDataDir(args)).revokePrincipalTokens(args.tenant as string, args.id),
        );
        if (n !== undefined) console.log(`✓ revoked ${n} token(s) issued to '${args.id}' in tenant '${args.tenant}'`);
      },
    }),
  },
});

const labelCmd = defineCommand({
  meta: {
    name: "label",
    description:
      "Sensitivity labels: what a token with --max-sensitivity may be handed. A room has a default; a skill can override it.",
  },
  subCommands: {
    list: defineCommand({
      meta: { name: "list", description: "Show every skill's label, where it comes from, and what would be refused to a capped token" },
      args: { ...commonArgs, json: { type: "boolean", description: "Emit JSON" } },
      run({ args }) {
        const report = labelReport(envFromArgs(args));
        if (args.json) return printJson(report);
        if (report.rows.length === 0) return console.log("(no rooms with skills)");
        for (const r of report.rows) {
          const label = r.label ?? "UNLABELED";
          const src = r.source === "none" ? "" : ` (${r.source}${r.invalid ? ", INVALID value — treated as restricted" : ""})`;
          console.log(`  ${r.room.padEnd(20)} ${r.skill.padEnd(32)} ${label}${src}`);
        }
        if (report.unlabeled > 0) {
          console.log(`\n${report.unlabeled} skill listing(s) are unlabeled: a token with a ceiling is refused them.`);
          console.log("  Label a room:  harbor label set --room <room> --tier <public|internal|restricted>");
          console.log("  Label a skill: harbor label set --skill <skill> --tier <public|internal|restricted>");
        }
        for (const s of report.strayOverrides) console.log(`note: override for '${s}' matches no skill in the pool (typo or removed).`);
      },
    }),
    set: defineCommand({
      meta: { name: "set", description: "Label a room (its default) or one skill (overrides the room)" },
      args: {
        ...commonArgs,
        room: { type: "string", description: "Label this room's skills by default" },
        skill: { type: "string", description: "Label this one skill (beats the room default)" },
        tier: { type: "string", required: true, description: "public | internal | restricted" },
      },
      run({ args }) {
        applyLabel("label set", args, args.tier);
      },
    }),
    clear: defineCommand({
      meta: { name: "clear", description: "Remove a room's default or a skill's override" },
      args: {
        ...commonArgs,
        room: { type: "string", description: "Clear this room's default label" },
        skill: { type: "string", description: "Clear this skill's override" },
      },
      run({ args }) {
        applyLabel("label clear", args, null);
      },
    }),
  },
});

function applyLabel(cmd: string, args: CommonArgs & { room?: string; skill?: string }, tier: string | null): void {
  if (Boolean(args.room) === Boolean(args.skill)) {
    console.error(`${cmd}: pass exactly one of --room or --skill`);
    process.exitCode = 1;
    return;
  }
  try {
    const env = envFromArgs(args);
    const r = args.room ? setRoomLabel(env, args.room, tier) : setSkillLabel(env, args.skill as string, tier);
    const what = args.room ? `room '${args.room}'` : `skill '${args.skill}'`;
    console.log(
      r.changed
        ? `✓ ${what}: ${tier === null ? "label cleared" : `labeled ${tier}`} (${r.path})`
        : `${what}: already ${tier === null ? "unlabeled" : tier}`,
    );
  } catch (err) {
    if (err instanceof ConfigEditError) {
      console.error(`${cmd}: ${err.message}`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }
}

const proposalCmd = defineCommand({
  meta: {
    name: "proposal",
    description:
      "Owner approval for skills that arrive through a shared folder: review a candidate, then install it only if it is exactly what you reviewed. Nothing installs by itself.",
  },
  subCommands: {
    list: defineCommand({
      meta: { name: "list", description: "List candidate skills in a folder, their digests, and what would stop each being approved" },
      args: { inbox: { type: "string", required: true, description: "The folder holding candidate skill directories" }, json: { type: "boolean", description: "Emit JSON" } },
      run({ args }) {
        try {
          const rows = listProposals(args.inbox);
          if (args.json) return printJson(rows.map(({ dir: _dir, ...p }) => p));
          if (rows.length === 0) return console.log("(no candidate skills)");
          for (const p of rows) {
            console.log(`  ${p.name.padEnd(32)} ${p.problems.length === 0 ? "reviewable" : "NOT APPROVABLE"}  ${p.files.length} file(s), ${p.totalBytes} bytes`);
            console.log(`    digest ${p.digest}`);
            for (const why of p.problems) console.log(`    ! ${why}`);
          }
          console.log("\nRead a candidate with `harbor proposal show <name> --inbox <dir>` before approving it.");
        } catch (err) {
          proposalFailure("proposal list", err);
        }
      },
    }),
    show: defineCommand({
      meta: { name: "show", description: "Print a candidate in full — every file — with its digest, for review" },
      args: {
        name: { type: "positional", required: true, description: "Candidate directory name" },
        inbox: { type: "string", required: true, description: "The folder holding candidate skill directories" },
      },
      run({ args }) {
        try {
          const { proposal, contents } = showProposal(args.inbox, args.name);
          console.log(`# ${proposal.name}  —  ${proposal.files.length} file(s), ${proposal.totalBytes} bytes`);
          console.log(`# digest ${proposal.digest}`);
          for (const why of proposal.problems) console.log(`# NOT APPROVABLE: ${why}`);
          for (const [path, text] of contents) console.log(`\n===== ${path} =====\n${text}`);
          console.log(`\n# To install exactly this (pass the TENANT's --config, or it installs into your own Harbor home):\n#   harbor proposal approve ${proposal.name} --inbox ${args.inbox} --room <room> --digest ${proposal.digest} --config <config.toml>`);
        } catch (err) {
          proposalFailure("proposal show", err);
        }
      },
    }),
    approve: defineCommand({
      meta: {
        name: "approve",
        description: "Install one candidate into a room, only if its content matches --digest (what you reviewed). Refuses symlinks, binaries, credentials.",
      },
      args: {
        ...commonArgs,
        name: { type: "positional", required: true, description: "Candidate directory name" },
        inbox: { type: "string", required: true, description: "The folder holding candidate skill directories" },
        room: { type: "string", required: true, description: "Room to install it into" },
        digest: { type: "string", required: true, description: "The digest printed by `proposal show`" },
        "approved-by": { type: "string", description: "Recorded in the audit trail (default: operator)" },
      },
      run({ args }) {
        try {
          const r = approveProposal(envFromArgs(args), args.inbox, args.name, {
            room: args.room,
            digest: args.digest,
            ...(args["approved-by"] ? { approvedBy: args["approved-by"] } : {}),
          });
          console.log(`✓ '${r.name}' installed into room '${r.room}' (${r.installedPath})`);
        } catch (err) {
          proposalFailure("proposal approve", err);
        }
      },
    }),
  },
});

function proposalFailure(cmd: string, err: unknown): void {
  if (err instanceof ProposalError || err instanceof SkillInstallError || err instanceof ConfigEditError) {
    console.error(`${cmd}: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  throw err;
}

const guardCmd = defineCommand({
  meta: {
    name: "guard",
    description:
      "Scan a folder for credentials and never-sync files before it is shared. Prints paths and rule names, NEVER the secret.",
  },
  args: {
    dir: { type: "positional", required: true, description: "Folder to scan" },
    json: { type: "boolean", description: "Emit JSON" },
    strict: { type: "boolean", description: "Also fail when something could not be inspected (too large, binary, unreadable)" },
    allow: { type: "string", description: "Comma-separated globs (relative paths; * within a segment, ** across) exempt from findings" },
    exclude: {
      type: "string",
      description: `Comma-separated names never entered (default ${DEFAULT_EXCLUDE.join(",")}; pass 'none' to scan everything)`,
    },
    "max-bytes": { type: "string", description: `Skip files larger than this (default ${DEFAULT_MAX_BYTES})` },
    "files-from": {
      type: "string",
      description: "Scan only the paths listed in this file (relative to <dir>, one per line; '-' reads stdin). Paths leaving <dir> are refused.",
    },
  },
  run({ args }) {
    let maxBytes: number | undefined;
    if (args["max-bytes"]) {
      maxBytes = intOption("guard", "--max-bytes", args["max-bytes"], 1, Number.MAX_SAFE_INTEGER);
      if (maxBytes === undefined) {
        process.exitCode = 2;
        return;
      }
    }
    let files: string[] | undefined;
    if (args["files-from"]) {
      try {
        files = readFileSync(args["files-from"] === "-" ? 0 : args["files-from"], "utf8").split("\n");
      } catch (err) {
        console.error(`guard: cannot read --files-from: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 2;
        return;
      }
    }
    const exclude = args.exclude === undefined ? undefined : args.exclude === "none" ? [] : parseCommaList(args.exclude);
    let report;
    try {
      report = scanTree(args.dir, {
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(files ? { files } : {}),
        ...(exclude ? { exclude } : {}),
        allow: parseCommaList(args.allow),
      });
    } catch (err) {
      console.error(`guard: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 2;
      return;
    }
    const passed = guardPassed(report, Boolean(args.strict));
    if (!passed) process.exitCode = 1;
    if (args.json) return printJson({ ...report, passed });

    // Paths are chosen by whoever can write to the folder: never print one raw (a file
    // named with a terminal escape would otherwise run on every pre-sync check).
    console.log(`guard: scanned ${report.scanned} file(s) in ${visiblePath(report.root)}${report.excluded ? ` (${report.excluded} excluded, NOT scanned)` : ""}`);
    for (const f of report.findings) {
      console.log(`  BLOCK  ${visiblePath(f.path)}${f.line ? `:${f.line}` : ""}  ${f.kind}  ${f.rule}`);
    }
    for (const sk of report.skipped) console.log(`  skip   ${visiblePath(sk.path)}  (${sk.reason})`);
    for (const x of report.excludedPaths) console.log(`  excl   ${visiblePath(x)}  (not scanned; --exclude none scans it)`);
    if (report.findings.length > 0) {
      console.log(`guard: ${report.findings.length} finding(s) — do NOT share this folder as is.`);
      console.log("guard: if a real credential was pasted, ROTATE IT: everyone with access to the folder could already read it.");
    } else if (!passed) {
      console.log(`guard: ${report.skipped.length} item(s) could not be inspected and ${report.excluded} excluded, and --strict is set.`);
    } else {
      console.log(report.skipped.length ? `guard: no findings (${report.skipped.length} item(s) not inspected — see above; use --strict to fail on them)` : "guard: no findings.");
    }
  },
});

const serviceCmd = defineCommand({
  meta: { name: "service", description: "Render launchd / systemd definitions for Harbor's long-running parts" },
  subCommands: {
    print: defineCommand({
      meta: {
        name: "print",
        description: "Print (or --write) a service definition. Never installs or starts anything.",
      },
      args: {
        unit: { type: "string", description: `Which part: ${SERVICE_UNITS.join(" | ")}` },
        target: { type: "string", description: `Supervisor: ${SERVICE_TARGETS.join(" | ")} (default: launchd on macOS, systemd elsewhere)` },
        "harbor-bin": { type: "string", description: "Absolute path to the harbor executable (serve, watcher)" },
        "harbor-prefix": { type: "string", description: "Words placed before the subcommand, e.g. a CLI script for bun" },
        command: { type: "string", description: "Full command line of the System One daemon (required for system-one)" },
        label: { type: "string", description: "launchd Label / unit-name stem" },
        env: { type: "string", description: "Comma-separated KEY=VALUE environment for the service" },
        "working-dir": { type: "string", description: "Working directory (absolute)" },
        "data-dir": { type: "string", description: "serve: HARBOR_DATA_DIR (absolute)" },
        host: { type: "string", description: "serve: HARBOR_HOST" },
        port: { type: "string", description: "serve: HARBOR_PORT" },
        home: { type: "string", description: "Home directory for install/log paths (default: the current user's)" },
        write: { type: "boolean", description: "Write the file to the standard per-user location (no activation)" },
      },
      run({ args }) {
        const unit = args.unit as ServiceUnit | undefined;
        if (!unit || !SERVICE_UNITS.includes(unit)) {
          console.error(`service print: --unit is required (${SERVICE_UNITS.join(" | ")})`);
          process.exitCode = 1;
          return;
        }
        const target = (args.target as ServiceTarget | undefined) ?? (process.platform === "darwin" ? "launchd" : "systemd");
        if (!SERVICE_TARGETS.includes(target)) {
          console.error(`service print: --target must be ${SERVICE_TARGETS.join(" | ")}`);
          process.exitCode = 1;
          return;
        }
        let port: number | undefined;
        if (args.port) {
          port = intOption("service print", "--port", args.port, 0, 65535);
          if (port === undefined) return;
        }
        try {
          const r = renderService({
            unit,
            target,
            ...(args["harbor-bin"] ? { harborBin: args["harbor-bin"] } : {}),
            ...(args["harbor-prefix"] ? { harborPrefixArgs: splitCommand(args["harbor-prefix"]) } : {}),
            ...(args.command ? { command: splitCommand(args.command) } : {}),
            ...(args.label ? { label: args.label } : {}),
            ...(args.env ? { env: parseEnvPairs(args.env) } : {}),
            ...(args["working-dir"] ? { workingDir: args["working-dir"] } : {}),
            ...(args["data-dir"] ? { dataDir: args["data-dir"] } : {}),
            ...(args.host ? { host: args.host } : {}),
            ...(port !== undefined ? { port } : {}),
            ...(args.home ? { home: args.home } : {}),
          });
          if (args.write) {
            mkdirSync(join(r.installPath, ".."), { recursive: true });
            // Refuse to clobber a definition someone may have edited by hand.
            if (existsSync(r.installPath) && readFileSync(r.installPath, "utf8") !== r.content) {
              console.error(`service print: ${r.installPath} already exists with different content — not overwriting (remove it first)`);
              process.exitCode = 1;
              return;
            }
            writeFileSync(r.installPath, r.content);
            console.log(`wrote ${r.installPath}`);
          } else {
            process.stdout.write(r.content);
          }
          console.error("\nTo activate (Harbor does not run these for you):");
          for (const line of r.activate) console.error(`  ${line}`);
        } catch (err) {
          if (err instanceof ServiceError) {
            console.error(`service print: ${err.message}`);
            process.exitCode = 1;
            return;
          }
          throw err;
        }
      },
    }),
  },
});

const contractCmd = defineCommand({
  meta: { name: "contract", description: "Validate ICM CONTEXT.md contracts, walk tests, indexes and links" },
  subCommands: {
    check: defineCommand({
      meta: { name: "check", description: "Validate one CONTEXT.md contract (directory or file)" },
      args: {
        path: { type: "positional", required: true, description: "Skill/pack directory or CONTEXT.md file" },
        commercial: { type: "boolean", description: "Require commercial provenance/license" },
        json: { type: "boolean", description: "Emit JSON" },
      },
      run({ args }) {
        const parsed = readContract(args.path, { commercial: Boolean(args.commercial) });
        if (args.json) {
          printJson({ ok: !!parsed.contract, issues: parsed.issues, summary: parsed.contract ? contractSummary(parsed.contract) : null });
        } else if (parsed.contract) {
          console.log(`✓ contract ${parsed.contract.id}@${parsed.contract.version} (${parsed.contract.scope})`);
        } else {
          for (const i of parsed.issues) console.error(`! ${i.field}: ${i.message}`);
        }
        if (!parsed.contract) process.exitCode = 1;
      },
    }),
    walk: defineCommand({
      meta: { name: "walk", description: "Cold-agent walk test: entry file + CONTEXT.md contract" },
      args: {
        entry: { type: "positional", required: true, description: "Entry Markdown file" },
        contract: { type: "positional", required: true, description: "CONTEXT.md file" },
        commercial: { type: "boolean", description: "Require commercial provenance/license" },
        json: { type: "boolean", description: "Emit JSON" },
      },
      run({ args }) {
        const result = walkTest(readFileSync(args.entry, "utf8"), readFileSync(args.contract, "utf8"), {
          commercial: Boolean(args.commercial),
        });
        if (args.json) printJson(result);
        else {
          for (const q of result.questions) console.log(`${q.pass ? "✓" : "✗"} ${q.question} — ${q.evidence}`);
          console.log(result.pass ? "walk test: PASS" : "walk test: FAIL");
        }
        if (!result.pass) process.exitCode = 1;
      },
    }),
    index: defineCommand({
      meta: { name: "index", description: "Generate contract index Markdown and check local links under a root" },
      args: {
        root: { type: "positional", required: true, description: "Root containing CONTEXT.md contracts" },
        commercial: { type: "boolean", description: "Require commercial provenance/license" },
        json: { type: "boolean", description: "Emit JSON" },
      },
      run({ args }) {
        const index = buildContractIndex(args.root, { commercial: Boolean(args.commercial) });
        const broken = checkContractLinks(args.root);
        if (args.json) printJson({ entries: index.entries, issues: index.issues, brokenLinks: broken });
        else {
          console.log(index.markdown);
          for (const b of broken) console.error(`! broken link ${b.link} in ${b.file}`);
        }
        if (index.issues.length || broken.length) process.exitCode = 1;
      },
    }),
  },
});

const packCmd = defineCommand({
  meta: { name: "pack", description: "Governed workflow packs: validate, grant, pin, rollback, revoke" },
  subCommands: {
    validate: defineCommand({
      meta: { name: "validate", description: "Validate pack.json provenance and every skill contract" },
      args: {
        dir: { type: "positional", required: true, description: "Pack directory" },
        commercial: { type: "boolean", description: "Require commercial provenance/license" },
        json: { type: "boolean", description: "Emit JSON" },
      },
      run({ args }) {
        const result = validatePack(args.dir, { commercial: args.commercial !== false });
        if (args.json) printJson({ ok: !!result.manifest, manifest: result.manifest, contracts: result.contracts.map(contractSummary), issues: result.issues });
        else if (result.manifest) console.log(`✓ pack ${result.manifest.id}@${result.manifest.version} (${result.contracts.length} contract(s))`);
        else for (const i of result.issues) console.error(`! ${i.field}: ${i.message}`);
        if (!result.manifest) process.exitCode = 1;
      },
    }),
    install: defineCommand({
      meta: { name: "install", description: "Install a validated commercial pack into <data-dir>/packs/<id>/<version>" },
      args: {
        dir: { type: "positional", required: true, description: "Pack directory" },
        "data-dir": { type: "string", description: "Harbor Server data dir" },
        force: { type: "boolean", description: "Replace an existing installed version" },
      },
      run({ args }) {
        const result = validatePack(args.dir, { commercial: true });
        if (!result.manifest) {
          for (const i of result.issues) console.error(`! ${i.field}: ${i.message}`);
          process.exitCode = 1; return;
        }
        const cp = new ControlPlane(serverDataDir(args));
        const dest = join(cp.packsDir, result.manifest.id, result.manifest.version);
        if (existsSync(dest) && !args.force) { console.error(`pack install: already installed at ${dest} (use --force to replace)`); process.exitCode = 1; return; }
        const srcResolved = join(args.dir);
        if (srcResolved === dest || dest.startsWith(srcResolved + "/") || srcResolved.startsWith(dest + "/")) { console.error("pack install: source and destination overlap"); process.exitCode = 1; return; }
        mkdirSync(join(cp.packsDir, result.manifest.id), { recursive: true });
        const staging = `${dest}.staging-${process.pid}-${Date.now()}`;
        rmSync(staging, { recursive: true, force: true });
        cpSync(args.dir, staging, { recursive: true });
        const staged = validatePack(staging, { commercial: true });
        if (!staged.manifest) { rmSync(staging, { recursive: true, force: true }); console.error("pack install: staged pack failed validation"); process.exitCode = 1; return; }
        if (args.force && existsSync(dest)) rmSync(dest, { recursive: true, force: true });
        renameSync(staging, dest);
        console.log(`✓ installed ${result.manifest.id}@${result.manifest.version} to ${dest}`);
      },
    }),
    grant: defineCommand({
      meta: { name: "grant", description: "Entitle a tenant to a pack version pin (default deny otherwise)" },
      args: {
        tenant: { type: "string", required: true, description: "Tenant id" },
        pack: { type: "string", required: true, description: "Pack id" },
        version: { type: "string", required: true, description: "Pinned pack version" },
        room: { type: "string", description: "Restrict entitlement to one room (default all tenant rooms)" },
        "data-dir": { type: "string", description: "Harbor Server data dir" },
      },
      run({ args }) {
        const e = tenantAction("pack grant", () => new ControlPlane(serverDataDir(args)).grantPack(args.tenant, args.pack, args.version, args.room ? { room: args.room } : {}));
        if (e) console.log(`✓ tenant '${e.tenantId}' entitled to ${e.packId}@${e.version}${e.room ? ` in room ${e.room}` : ""}`);
      },
    }),
    list: defineCommand({
      meta: { name: "list", description: "List a tenant's pack entitlements and version pins" },
      args: {
        tenant: { type: "string", required: true, description: "Tenant id" },
        "data-dir": { type: "string", description: "Harbor Server data dir" },
        json: { type: "boolean", description: "Emit JSON" },
      },
      run({ args }) {
        const rows = tenantAction("pack list", () => new ControlPlane(serverDataDir(args)).listPackEntitlements(args.tenant));
        if (!rows) return;
        if (args.json) return printJson(rows);
        if (!rows.length) return console.log("(no pack entitlements — default deny)");
        for (const r of rows) console.log(`  ${r.packId}@${r.version}${r.previousVersion ? ` (previous ${r.previousVersion})` : ""}`);
      },
    }),
    rollback: defineCommand({
      meta: { name: "rollback", description: "Roll a tenant's pack pin back to its previous version" },
      args: {
        tenant: { type: "string", required: true, description: "Tenant id" },
        pack: { type: "string", required: true, description: "Pack id" },
        "data-dir": { type: "string", description: "Harbor Server data dir" },
      },
      run({ args }) {
        const e = tenantAction("pack rollback", () => new ControlPlane(serverDataDir(args)).rollbackPack(args.tenant, args.pack));
        if (e === null) {
          console.error("pack rollback: no previous version pin");
          process.exitCode = 1;
        } else if (e) console.log(`✓ tenant '${e.tenantId}' rolled back to ${e.packId}@${e.version}`);
      },
    }),
    revoke: defineCommand({
      meta: { name: "revoke", description: "Remove a tenant's pack entitlement" },
      args: {
        tenant: { type: "string", required: true, description: "Tenant id" },
        pack: { type: "string", required: true, description: "Pack id" },
        "data-dir": { type: "string", description: "Harbor Server data dir" },
      },
      run({ args }) {
        const ok = tenantAction("pack revoke", () => new ControlPlane(serverDataDir(args)).revokePack(args.tenant, args.pack));
        if (ok) console.log(`✓ tenant '${args.tenant}' pack '${args.pack}' revoked`);
      },
    }),
  },
});

const governedApprovalCmd = defineCommand({
  meta: { name: "governed-approval", description: "Single-use approvals for governed gateway/executor calls" },
  subCommands: {
    create: defineCommand({
      meta: { name: "create", description: "Create an approval bound to tenant/principal/pack/contract/tool/input hash" },
      args: {
        tenant: { type: "string", required: true }, principal: { type: "string", required: true },
        approver: { type: "string", required: true }, pack: { type: "string", required: true },
        contract: { type: "string", required: true }, version: { type: "string", required: true },
        tool: { type: "string", required: true }, "input-json": { type: "string", description: "Exact JSON input (default {})" },
        level: { type: "string", description: "human|reviewer|owner (default human)" }, room: { type: "string" },
        "ttl-seconds": { type: "string" }, "data-dir": { type: "string" },
      },
      run({ args }) {
        let input: unknown = {};
        try { input = JSON.parse(args["input-json"] || "{}"); } catch { console.error("governed-approval create: --input-json must be JSON"); process.exitCode = 1; return; }
        const approval = tenantAction("governed-approval create", () => new ControlPlane(serverDataDir(args)).createGovernedApproval({
          tenantId: args.tenant, principal: args.principal, approver: args.approver, packId: args.pack,
          contractId: args.contract, contractVersion: args.version, tool: args.tool, inputHash: inputHash(input),
          ...(args["ttl-seconds"] ? { ttlSeconds: Number(args["ttl-seconds"]) } : {}),
          ...(args.level ? { level: args.level } : {}), ...(args.room ? { room: args.room } : {}),
        }));
        if (approval) console.log(approval.id);
      },
    }),
  },
});

const backupCmd = defineCommand({
  meta: { name: "backup", description: "Harbor Server backup, verify and restore" },
  subCommands: {
    create: defineCommand({
      meta: { name: "create", description: "Back up control.db, tenants/ and packs/ with sha256 manifest" },
      args: { out: { type: "positional", required: true }, "data-dir": { type: "string" } },
      run({ args }) { const m = createBackup(serverDataDir(args), args.out); console.log(`✓ backup ${m.files.length} file(s) to ${args.out}`); },
    }),
    verify: defineCommand({
      meta: { name: "verify", description: "Verify backup manifest hashes" },
      args: { dir: { type: "positional", required: true } },
      run({ args }) { const r = verifyBackup(args.dir); console.log(r.ok ? `✓ backup verified (${r.manifest.files.length} files)` : `backup invalid: ${r.issues.join("; ")}`); if (!r.ok) process.exitCode = 1; },
    }),
    restore: defineCommand({
      meta: { name: "restore", description: "Restore a verified backup into the server data dir" },
      args: { dir: { type: "positional", required: true }, "data-dir": { type: "string" }, force: { type: "boolean" } },
      run({ args }) { const m = restoreBackup(args.dir, serverDataDir(args), { force: Boolean(args.force) }); console.log(`✓ restored ${m.files.length} file(s)`); },
    }),
    "verify-audit": defineCommand({
      meta: { name: "verify-audit", description: "Verify a tenant control-audit hash chain" },
      args: { tenant: { type: "string", required: true }, "data-dir": { type: "string" } },
      run({ args }) {
        const r = tenantAction("backup verify-audit", () => new ControlPlane(serverDataDir(args)).verifyControlAuditChain(args.tenant));
        if (r) { console.log(r.ok ? `✓ control audit chain verified (${r.checked} events)` : `control audit chain broken at id ${r.badId}`); if (!r.ok) process.exitCode = 1; }
      },
    }),
  },
});

// ── Root command ──────────────────────────────────────────────────────────────

const agyIndexCmd = defineCommand({
  meta: {
    name: "agy-index",
    description: "Antigravity cross-session TOC & Index engine (rebuild, search, show, stats)",
  },
  args: {
    action: {
      type: "positional",
      required: false,
      description: "Subcommand (rebuild | search | show | stats) or search query",
    },
    target: {
      type: "positional",
      required: false,
      description: "Query string (for search) or session UUID prefix (for show)",
    },
    incremental: { type: "boolean", description: "Incremental rebuild" },
    toc: { type: "boolean", description: "Show session TOC.md" },
    index: { type: "boolean", description: "Show session INDEX.md" },
    both: { type: "boolean", description: "Show both TOC.md and INDEX.md" },
    limit: { type: "string", description: "Max search results" },
    json: { type: "boolean", description: "Output structured JSON" },
  },
  run({ rawArgs }) {
    const bin = join(defaultHome(), ".local", "bin", "agy-index");
    const proc = Bun.spawnSync([bin, ...rawArgs], {
      stdout: "inherit",
      stderr: "inherit",
      stdin: "inherit",
    });
    if (proc.exitCode !== 0) {
      process.exitCode = proc.exitCode ?? 1;
    }
  },
});

export const main: CommandDef = defineCommand({
  meta: {
    name: "harbor",
    version: pkg.version,
    description: "Agent control plane — scheduler, compaction, isolation, sessions.",
  },
  subCommands: {
    sync: syncCmd,
    watch: watchCmd,
    start: startCmd,
    stop: stopCmd,
    dashboard: dashboardCmd,
    bench: benchCmd,
    scheduler: schedulerCmd,
    compaction: compactionCmd,
    isolation: isolationCmd,
    session: sessionCmd,
    spawn: spawnCmd,
    budget: budgetCmd,
    gate: gateCmd,
    audit: auditCmd,
    check: checkCmd,
    init: initCmd,
    setup: setupCmd,
    "skills-list": skillsListCmd,
    "mcp-check": mcpCheckCmd,
    "mcp-add": mcpAddCmd,
    "mcp-remove": mcpRemoveCmd,
    "mcp-gen": mcpGenCmd,
    "mcp-merge": mcpMergeCmd,
    "skill-create": skillCreateCmd,
    "skill-install": skillInstallCmd,
    "skill-assign": skillAssignCmd,
    "skill-room-add": skillRoomAddCmd,
    "skill-update": skillUpdateCmd,
    "skill-remove": skillRemoveCmd,
    "mcp-server": mcpServerCmd,
    install: installCmd,
    secrets: secretsCmd,
    "buzz-pack": buzzPackCmd,
    "channel-tools": channelToolsCmd,
    "channel-persona": channelPersonaCmd,
    "room-personas": roomPersonasCmd,
    "room-persona": roomPersonaCmd,
    approval: approvalCmd,
    serve: serveCmd,
    tenant: tenantCmd,
    token: tokenCmd,
    principal: principalCmd,
    guard: guardCmd,
    label: labelCmd,
    proposal: proposalCmd,
    service: serviceCmd,
    contract: contractCmd,
    pack: packCmd,
    "governed-approval": governedApprovalCmd,
    backup: backupCmd,
    "agy-index": agyIndexCmd,
  },
});

if (import.meta.main) {
  void runMain(main);
}
