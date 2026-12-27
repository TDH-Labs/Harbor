/**
 * mcp-server.test.ts — MCP stdio server tool + protocol tests.
 *
 * Soak-safe (BUILD_BRIEF §7): every test threads an explicit Environment rooted
 * in a fresh mkdtemp dir and a procEnv object — no test reads the live machine's
 * $HOME, ~/.agent-env, or process env. All skill files are written under the
 * temp root.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Config, DEFAULTS, deepMerge } from "../src/config.ts";
import { closeAllDbs } from "../src/db.ts";
import { Environment } from "../src/env.ts";
import { auditRead } from "../src/isolation.ts";
import {
  MCP_PROTOCOL_VERSION,
  TOOL_DEFINITIONS,
  createMcpServer,
  runStdioServer,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./mcp-server.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harbor-mcp-server-"));
});
afterEach(() => {
  closeAllDbs();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Build an Environment with a skill pool on disk. `rooms` configures room → skill
 * allowlist + budget; `skills` are written into the pool (flat layout).
 */
function makeEnv(opts: {
  rooms?: Record<string, unknown>;
  skills?: Record<string, string>;
}): Environment {
  const stateDir = join(dir, ".agent-env");
  const skillsDir = join(dir, ".agents", "skills");
  const cfg = new Config(
    deepMerge(DEFAULTS, {
      paths: { state_dir: stateDir, skills_dir: skillsDir },
      skills: { rooms: opts.rooms ?? {}, default_room: "general" },
    }),
  );
  const env = new Environment(dir, cfg);
  for (const [name, body] of Object.entries(opts.skills ?? {})) {
    const sdir = join(skillsDir, name);
    mkdirSync(sdir, { recursive: true });
    writeFileSync(join(sdir, "SKILL.md"), body);
  }
  return env;
}

function skillMd(name: string, description: string, body = "Step 1. Do the thing."): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`;
}

const READ_CAPS = ["read_skill", "list_skills", "search_skills", "activate_skill", "deactivate_skill"];

/** A server whose context always resolves to the given room/session. */
function serverFor(env: Environment, room: string, sessionId: string) {
  return createMcpServer({ env, procEnv: { AGENT_ENV_ROOM: room, AGENT_ENV_SESSION: sessionId } });
}

async function call(
  server: { handle: (r: JsonRpcRequest) => Promise<JsonRpcResponse | null> },
  name: string,
  args: Record<string, unknown> = {},
  id: number = 1,
): Promise<JsonRpcResponse> {
  const res = await server.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  if (!res) throw new Error("expected a response");
  return res;
}

function toolText(res: JsonRpcResponse): string {
  const result = res.result as { content: Array<{ text: string }>; isError?: boolean };
  return result.content.map((c) => c.text).join("\n");
}
function isError(res: JsonRpcResponse): boolean {
  return Boolean((res.result as { isError?: boolean }).isError);
}

// ── Protocol handshake ─────────────────────────────────────────────────────--

describe("MCP protocol", () => {
  test("initialize returns the pinned protocol version + server info", async () => {
    const server = serverFor(makeEnv({}), "general", "s1");
    const res = await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const result = res!.result as { protocolVersion: string; serverInfo: { name: string }; capabilities: unknown };
    expect(result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(result.serverInfo.name).toBe("harbor");
    expect(result.capabilities).toHaveProperty("tools");
  });

  test("notifications/initialized yields no response", async () => {
    const server = serverFor(makeEnv({}), "general", "s1");
    const res = await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res).toBeNull();
  });

  test("tools/list advertises the tools with input schemas", async () => {
    const server = serverFor(makeEnv({}), "general", "s1");
    const res = await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const result = res!.result as { tools: Array<{ name: string; inputSchema: unknown }> };
    const names = result.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "activate_skill",
      "agy_session_rebuild",
      "agy_session_search",
      "agy_session_toc",
      "audit_recent",
      "budget_status",
      "contract_summary",
      "deactivate_skill",
      "list_rooms",
      "list_skills",
      "read_skill",
      "route_skills",
      "search_skills",
    ]);
    for (const t of result.tools) expect(t.inputSchema).toHaveProperty("type", "object");
    expect(result.tools.length).toBe(TOOL_DEFINITIONS.length - 2); // gateway/execute hidden without gateway+capability
  });

  test("unknown method → JSON-RPC method-not-found error (server does not crash)", async () => {
    const server = serverFor(makeEnv({}), "general", "s1");
    const res = await server.handle({ jsonrpc: "2.0", id: 9, method: "no/such/method" });
    expect(res!.error?.code).toBe(-32601);
  });

  test("bad jsonrpc version is rejected as invalid request", async () => {
    const server = serverFor(makeEnv({}), "general", "s1");
    const res = await server.handle({ jsonrpc: "1.0", id: 3, method: "tools/list" });
    expect(res!.error?.code).toBe(-32600);
  });

  test("ping replies with an empty result", async () => {
    const server = serverFor(makeEnv({}), "general", "s1");
    const res = await server.handle({ jsonrpc: "2.0", id: 4, method: "ping" });
    expect(res!.result).toEqual({});
  });

  // Item 3 — a known method sent WITHOUT an id is a notification; per JSON-RPC it
  // must not draw a response. The bug suppressed replies only for unknown methods.
  test("a known method as a notification (no id) gets no response", async () => {
    const server = serverFor(makeEnv({}), "general", "s1");
    expect(await server.handle({ jsonrpc: "2.0", method: "ping" })).toBeNull();
    expect(await server.handle({ jsonrpc: "2.0", method: "tools/list" })).toBeNull();
  });

  // B2 (direct) — a non-object frame is an invalid request, never a crash.
  test("a null frame is an invalid-request error, not a thrown deref", async () => {
    const server = serverFor(makeEnv({}), "general", "s1");
    const res = await server.handle(null as unknown as JsonRpcRequest);
    expect(res!.error?.code).toBe(-32600);
    expect(res!.id).toBeNull();
  });
});

// ── read_skill gating ──────────────────────────────────────────────────────--

describe("read_skill", () => {
  test("returns skill content for an allowed room", async () => {
    const env = makeEnv({
      rooms: { legal: { skills: ["nda-review"], capabilities: READ_CAPS, budget: 100000 } },
      skills: { "nda-review": skillMd("nda-review", "Review an NDA", "Check the indemnity clause.") },
    });
    const server = serverFor(env, "legal", "sess-legal");
    const res = await call(server, "read_skill", { skill_name: "nda-review" });
    expect(isError(res)).toBe(false);
    expect(toolText(res)).toContain("indemnity clause");
  });

  test("denies a skill that is not in the session's room", async () => {
    const env = makeEnv({
      rooms: {
        legal: { skills: ["nda-review"], capabilities: READ_CAPS, budget: 100000 },
        marketing: { skills: ["campaign"], capabilities: READ_CAPS, budget: 100000 },
      },
      skills: {
        "nda-review": skillMd("nda-review", "Review an NDA"),
        campaign: skillMd("campaign", "Plan a campaign"),
      },
    });
    const server = serverFor(env, "marketing", "sess-mkt");
    const res = await call(server, "read_skill", { skill_name: "nda-review" });
    expect(isError(res)).toBe(true);
    expect(toolText(res).toLowerCase()).toContain("denied");
    // The denial is persisted to the audit log.
    const denials = auditRead(env, { room: "marketing" }).filter((e) => e.decision === "denied");
    expect(denials.some((e) => e.resource === "nda-review")).toBe(true);
  });

  test("denies when the room lacks the read_skill capability", async () => {
    const env = makeEnv({
      rooms: { readonly: { skills: ["doc"], capabilities: ["list_skills"], budget: 100000 } },
      skills: { doc: skillMd("doc", "A doc") },
    });
    const server = serverFor(env, "readonly", "sess-ro");
    const res = await call(server, "read_skill", { skill_name: "doc" });
    expect(isError(res)).toBe(true);
    expect(toolText(res).toLowerCase()).toContain("denied");
  });

  test("missing skill_name is a tool error, not a crash", async () => {
    const env = makeEnv({ rooms: { general: { skills: [], capabilities: READ_CAPS } } });
    const server = serverFor(env, "general", "s1");
    const res = await call(server, "read_skill", {});
    expect(isError(res)).toBe(true);
    expect(toolText(res)).toContain("skill_name is required");
  });

  test("unknown skill name reports not found", async () => {
    const env = makeEnv({ rooms: { general: { skills: [], capabilities: READ_CAPS } } });
    const server = serverFor(env, "general", "s1");
    const res = await call(server, "read_skill", { skill_name: "does-not-exist" });
    expect(isError(res)).toBe(true);
    expect(toolText(res)).toContain("not found");
  });

  test("debits the session budget and denies once exhausted", async () => {
    const big = "x".repeat(4000); // ~1000 tokens (chars/4)
    const env = makeEnv({
      rooms: { tiny: { skills: ["a", "b"], capabilities: READ_CAPS, budget: 1200 } },
      skills: { a: skillMd("a", "skill a", big), b: skillMd("b", "skill b", big) },
    });
    const server = serverFor(env, "tiny", "sess-tiny");
    const first = await call(server, "read_skill", { skill_name: "a" });
    expect(isError(first)).toBe(false);
    // Second load pushes past the 1200-token budget → budget-exceeded tool error.
    const second = await call(server, "read_skill", { skill_name: "b" });
    expect(isError(second)).toBe(true);
    expect(toolText(second).toLowerCase()).toContain("budget");
  });
});

// ── list_skills / budget_status / audit_recent ─────────────────────────────--

describe("list_skills", () => {
  test("lists the skills in the session's room", async () => {
    const env = makeEnv({
      rooms: { legal: { skills: ["nda-review", "case-brief"], capabilities: READ_CAPS } },
      skills: {
        "nda-review": skillMd("nda-review", "Review an NDA"),
        "case-brief": skillMd("case-brief", "Brief a case"),
      },
    });
    const server = serverFor(env, "legal", "s1");
    const res = await call(server, "list_skills");
    const txt = toolText(res);
    expect(txt).toContain("nda-review");
    expect(txt).toContain("case-brief");
    expect(txt).toContain("Review an NDA");
  });

  // B1 — a restricted session must not enumerate another room's skills, whether by
  // the default scope (no override) or by passing room=<other>. Two-room pool with
  // DISTINCT skills so "list everything" and "list the other room" are both
  // detectable. Seeding the marketing session in a room that owns `campaign` only.
  test("does not reveal another room's skills (default scope or explicit override)", async () => {
    const env = makeEnv({
      rooms: {
        marketing: { skills: ["campaign"], capabilities: READ_CAPS, budget: 100000 },
        legal: { skills: ["nda-review", "case-brief"], capabilities: READ_CAPS, budget: 100000 },
      },
      skills: {
        campaign: skillMd("campaign", "Plan a campaign"),
        "nda-review": skillMd("nda-review", "Review an NDA"),
        "case-brief": skillMd("case-brief", "Brief a case"),
      },
    });
    const server = serverFor(env, "marketing", "sess-mkt");

    // Default scope sees only marketing's own skill, never legal's.
    const own = await call(server, "list_skills");
    expect(toolText(own)).toContain("campaign");
    expect(toolText(own)).not.toContain("nda-review");
    expect(toolText(own)).not.toContain("case-brief");

    // The cross-room override is denied — legal's pool stays hidden.
    const cross = await call(server, "list_skills", { room: "legal" });
    expect(isError(cross)).toBe(true);
    expect(toolText(cross).toLowerCase()).toContain("denied");
    expect(toolText(cross)).not.toContain("nda-review");
    expect(toolText(cross)).not.toContain("case-brief");

    // The denial is persisted to the audit log under the caller's room.
    const denials = auditRead(env, { room: "marketing" }).filter((e) => e.decision === "denied");
    expect(denials.some((e) => e.capability === "list_skills" && e.resource === "legal")).toBe(true);
  });
});

describe("list_rooms", () => {
  test("lists every configured room's name and description", async () => {
    const env = makeEnv({
      rooms: {
        legal: { description: "Legal work", skills: [], capabilities: READ_CAPS },
        devops: { description: "Infra and CI", skills: [], capabilities: READ_CAPS },
      },
    });
    const server = serverFor(env, "legal", "s1");
    const txt = toolText(await call(server, "list_rooms"));
    expect(txt).toContain("legal: Legal work");
    expect(txt).toContain("devops: Infra and CI");
  });

  // Deliberately unrestricted, unlike list_skills — a marketing session must
  // still see EVERY room's name/description, since room metadata isn't
  // sensitive (skill CONTENT within a room stays gated by list_skills/
  // read_skill's normal room check). This is the intended design, not a gap:
  // it's what lets an orchestrator discover which room to delegate a task to
  // without needing ADMIN just to see the room list.
  test("a non-admin session sees every room, not just its own (by design)", async () => {
    const env = makeEnv({
      rooms: {
        marketing: { description: "Marketing", skills: ["campaign"], capabilities: READ_CAPS },
        legal: { description: "Legal work", skills: ["nda-review"], capabilities: READ_CAPS },
      },
    });
    const server = serverFor(env, "marketing", "sess-mkt");
    const txt = toolText(await call(server, "list_rooms"));
    expect(txt).toContain("marketing: Marketing");
    expect(txt).toContain("legal: Legal work");
  });

  test("reports no skill content, only names and descriptions", async () => {
    const env = makeEnv({
      rooms: { legal: { description: "Legal work", skills: ["nda-review"], capabilities: READ_CAPS } },
      skills: { "nda-review": skillMd("nda-review", "Review an NDA", "SECRET_STEP_CONTENT") },
    });
    const server = serverFor(env, "legal", "s1");
    const txt = toolText(await call(server, "list_rooms"));
    expect(txt).not.toContain("nda-review");
    expect(txt).not.toContain("SECRET_STEP_CONTENT");
  });

  test("reports a clean message when no rooms are configured", async () => {
    const server = serverFor(makeEnv({}), "general", "s1");
    const txt = toolText(await call(server, "list_rooms"));
    expect(txt).toContain("No rooms configured");
  });
});

describe("budget_status", () => {
  test("reports the room budget and spent tokens", async () => {
    const env = makeEnv({
      rooms: { legal: { skills: ["nda-review"], capabilities: READ_CAPS, budget: 50000 } },
      skills: { "nda-review": skillMd("nda-review", "Review an NDA", "y".repeat(400)) },
    });
    const server = serverFor(env, "legal", "sess-b");
    const before = await call(server, "budget_status");
    expect(toolText(before)).toContain("0/50000");
    await call(server, "read_skill", { skill_name: "nda-review" });
    const after = await call(server, "budget_status");
    expect(toolText(after)).not.toContain("0/50000");
    expect(toolText(after)).toContain("/50000");
  });
});

describe("audit_recent", () => {
  test("surfaces a prior denial for the room", async () => {
    const env = makeEnv({
      rooms: {
        legal: { skills: ["nda-review"], capabilities: READ_CAPS, budget: 100000 },
        marketing: { skills: ["campaign"], capabilities: READ_CAPS, budget: 100000 },
      },
      skills: {
        "nda-review": skillMd("nda-review", "Review an NDA"),
        campaign: skillMd("campaign", "Plan a campaign"),
      },
    });
    const server = serverFor(env, "marketing", "sess-mkt");
    await call(server, "read_skill", { skill_name: "nda-review" }); // denied → audited
    const res = await call(server, "audit_recent", { limit: 5 });
    expect(toolText(res).toLowerCase()).toContain("denied");
  });
});

// ── stdio transport ────────────────────────────────────────────────────────--

describe("runStdioServer", () => {
  test("line-delimited JSON-RPC over a stream returns the tool list", async () => {
    const env = makeEnv({ rooms: { general: { skills: [], capabilities: READ_CAPS } } });
    const server = serverFor(env, "general", "s1");
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'));
        controller.close();
      },
    });
    const out: string[] = [];
    await runStdioServer(server, input, (line) => out.push(line));
    expect(out.length).toBe(1);
    const parsed = JSON.parse(out[0]!) as JsonRpcResponse;
    const result = parsed.result as { tools: Array<{ name: string }> };
    expect(result.tools.map((t) => t.name)).toContain("read_skill");
  });

  test("a malformed line yields a parse error and the loop continues", async () => {
    const env = makeEnv({ rooms: { general: { skills: [], capabilities: READ_CAPS } } });
    const server = serverFor(env, "general", "s1");
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("not json\n"));
        controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":2,"method":"ping"}\n'));
        controller.close();
      },
    });
    const out: string[] = [];
    await runStdioServer(server, input, (line) => out.push(line));
    expect(out.length).toBe(2);
    expect((JSON.parse(out[0]!) as JsonRpcResponse).error?.code).toBe(-32700);
    expect((JSON.parse(out[1]!) as JsonRpcResponse).result).toEqual({});
  });

  // B2 — `null\n` is valid JSON that parses to `null`, so it slips past the parse
  // guard. The old handler dereferenced `request.id` on it and threw, killing the
  // read loop so every later frame was dropped. The loop must survive: the null
  // frame draws an invalid-request error and the following `ping` still responds.
  test("a null frame is rejected without killing the loop; the next request still responds", async () => {
    const env = makeEnv({ rooms: { general: { skills: [], capabilities: READ_CAPS } } });
    const server = serverFor(env, "general", "s1");
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("null\n"));
        controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":7,"method":"ping"}\n'));
        controller.close();
      },
    });
    const out: string[] = [];
    await runStdioServer(server, input, (line) => out.push(line));
    expect(out.length).toBe(2);
    expect((JSON.parse(out[0]!) as JsonRpcResponse).error?.code).toBe(-32600);
    expect((JSON.parse(out[1]!) as JsonRpcResponse).result).toEqual({});
  });
});

// ── Blank AGENT_ENV_ROOM normalization ───────────────────────────────────────

/**
 * A stdio MCP client that substitutes an UNSET variable with an empty string
 * (verified: Gemini CLI, 2026-07-23) handed this server `AGENT_ENV_ROOM=""`.
 * `??` treats "" as present, so the empty string became the session's room —
 * and an unconfigured room used to read as "unrestricted", so that session
 * enumerated and read every skill in every room. Blank must normalize to
 * absent and land on the configured default room, exactly like a genuinely
 * unset variable.
 */
describe("a blank AGENT_ENV_ROOM falls back to the configured default room", () => {
  // `general` is the configured default room AND carries its own skill list —
  // an unrestricted default (skills: []) would allow everything and prove
  // nothing about where a blank room actually landed.
  const rooms = {
    general: { skills: ["open-tool"], capabilities: READ_CAPS },
    legal: { skills: ["nda-review"], capabilities: READ_CAPS },
  };

  for (const [label, value] of [
    ["empty string", ""],
    ["whitespace only", "   "],
  ] as const) {
    test(`${label} → default room, and cannot read another room's skill`, async () => {
      const env = makeEnv({
        rooms,
        skills: {
          "nda-review": skillMd("nda-review", "NDA triage"),
          "open-tool": skillMd("open-tool", "Default-room tool"),
        },
      });
      const server = createMcpServer({ env, procEnv: { AGENT_ENV_ROOM: value, AGENT_ENV_SESSION: "s1" } });
      const denied = await call(server, "read_skill", { skill_name: "nda-review" });
      expect(isError(denied)).toBe(true);
      expect(toolText(denied)).toContain("access denied");
      // Named by the default room, never by the blank value it arrived as.
      expect(toolText(denied)).toContain("'general'");
      // ...and it really is the default room, not a denied-everything state.
      const allowed = await call(server, "read_skill", { skill_name: "open-tool" }, 2);
      expect(isError(allowed)).toBe(false);
    });
  }

  test("list_skills from a blank room lists the default room, not the whole pool", async () => {
    const env = makeEnv({
      rooms,
      skills: {
        "nda-review": skillMd("nda-review", "NDA triage"),
        "open-tool": skillMd("open-tool", "Unrestricted"),
      },
    });
    const server = createMcpServer({ env, procEnv: { AGENT_ENV_ROOM: "", AGENT_ENV_SESSION: "s1" } });
    const text = toolText(await call(server, "list_skills"));
    expect(text).not.toContain("nda-review");
  });

  test("an unconfigured, non-default room is denied rather than treated as unrestricted", async () => {
    const env = makeEnv({ rooms, skills: { "nda-review": skillMd("nda-review", "NDA triage") } });
    // What a client that does not expand placeholders actually passes through.
    const server = createMcpServer({
      env,
      procEnv: { AGENT_ENV_ROOM: "${AGENT_ENV_ROOM}", AGENT_ENV_SESSION: "s1" },
    });
    const res = await call(server, "read_skill", { skill_name: "nda-review" });
    expect(isError(res)).toBe(true);
    expect(toolText(res)).toContain("access denied");
  });
});

describe("sequential skill execution tools (search_skills, activate_skill, deactivate_skill)", () => {
  const rooms = {
    legal: { skills: ["nda-review", "saas-msa"], capabilities: ["read_skill", "list_skills", "search_skills", "activate_skill", "deactivate_skill"] },
    marketing: { skills: ["copywriting"], capabilities: ["read_skill", "list_skills", "search_skills", "activate_skill", "deactivate_skill"] },
  };

  test("search_skills returns matching skills for current room", async () => {
    const env = makeEnv({
      rooms,
      skills: {
        "nda-review": skillMd("nda-review", "Review NDA contracts"),
        "saas-msa": skillMd("saas-msa", "Review SaaS MSA agreements"),
        "copywriting": skillMd("copywriting", "Write marketing copy"),
      },
    });
    const server = serverFor(env, "legal", "s1");
    const res = await call(server, "search_skills", { query: "nda" });
    expect(isError(res)).toBe(false);
    expect(toolText(res)).toContain("nda-review");
    expect(toolText(res)).not.toContain("copywriting");
  });

  test("activate_skill activates a room skill and returns instructions + sequential banner", async () => {
    const env = makeEnv({
      rooms,
      skills: {
        "nda-review": skillMd("nda-review", "Review NDA contracts", "Step 1: Check parties."),
      },
    });
    const server = serverFor(env, "legal", "s1");
    const res = await call(server, "activate_skill", { skill_name: "nda-review" });
    expect(isError(res)).toBe(false);
    expect(toolText(res)).toContain("[HARBOR: SKILL 'nda-review' IS NOW ACTIVE]");
    expect(toolText(res)).toContain("Step 1: Check parties.");
  });

  test("activate_skill denies cross-room activation", async () => {
    const env = makeEnv({
      rooms,
      skills: {
        "nda-review": skillMd("nda-review", "Review NDA contracts"),
      },
    });
    const server = serverFor(env, "marketing", "s1");
    const res = await call(server, "activate_skill", { skill_name: "nda-review" });
    expect(isError(res)).toBe(true);
    expect(toolText(res)).toContain("access denied");
  });

  test("deactivate_skill resets active skill state", async () => {
    const env = makeEnv({
      rooms,
      skills: {
        "nda-review": skillMd("nda-review", "Review NDA contracts"),
      },
    });
    const server = serverFor(env, "legal", "s1");
    await call(server, "activate_skill", { skill_name: "nda-review" });
    const res = await call(server, "deactivate_skill", {}, 2);
    expect(isError(res)).toBe(false);
    expect(toolText(res)).toContain("deactivated");
  });
});

// ── route_skills (Turn-Sieve) ─────────────────────────────────────────────────

describe("route_skills (Turn-Sieve tool)", () => {
  // The suite must never depend on a router the developer happens to be running.
  let savedUrl: string | undefined;
  beforeEach(() => {
    savedUrl = process.env.HARBOR_SYSTEM_ONE_URL;
    process.env.HARBOR_SYSTEM_ONE_URL = "http://127.0.0.1:59994"; // nothing listens here
  });
  afterEach(() => {
    if (savedUrl === undefined) delete process.env.HARBOR_SYSTEM_ONE_URL;
    else process.env.HARBOR_SYSTEM_ONE_URL = savedUrl;
  });

  const rooms = {
    legal: { skills: ["nda-review", "case-brief"], capabilities: READ_CAPS, budget: 50000 },
    finance: { skills: ["payroll-secrets"], capabilities: READ_CAPS, budget: 50000 },
    locked: { skills: ["nda-review"], capabilities: ["read_skill"], budget: 50000 },
  };
  const skills = {
    "nda-review": skillMd("nda-review", "Review NDA agreements"),
    "case-brief": skillMd("case-brief", "Summarize a court case"),
    "payroll-secrets": skillMd("payroll-secrets", "Run payroll and read salary data"),
  };

  test("is advertised with a required prompt", async () => {
    const server = serverFor(makeEnv({ rooms, skills }), "legal", "s1");
    const res = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tool = (res!.result as { tools: Array<{ name: string; inputSchema: { required?: string[] } }> }).tools.find(
      (t) => t.name === "route_skills",
    );
    expect(tool?.inputSchema.required).toEqual(["prompt"]);
  });

  test("routes to the room's skills and names its source; another room's skill never appears", async () => {
    const server = serverFor(makeEnv({ rooms, skills }), "legal", "s1");
    const res = await call(server, "route_skills", { prompt: "please run nda-review on this contract" });
    expect(isError(res)).toBe(false);
    const out = toolText(res);
    expect(out).toContain("nda-review: Review NDA agreements");
    expect(out).toContain("keyword match");
    expect(out).toContain("activate_skill");
    expect(out).not.toContain("payroll-secrets");
  });

  test("requires a prompt", async () => {
    const server = serverFor(makeEnv({ rooms, skills }), "legal", "s1");
    const res = await call(server, "route_skills", { prompt: "   " });
    expect(isError(res)).toBe(true);
    expect(toolText(res)).toContain("prompt is required");
  });

  test("rides the search_skills capability: a room without it is denied", async () => {
    const server = serverFor(makeEnv({ rooms, skills }), "locked", "s1");
    const res = await call(server, "route_skills", { prompt: "nda-review" });
    expect(isError(res)).toBe(true);
    expect(toolText(res)).toContain("access denied");
  });

  test("a cross-room override is denied and audited", async () => {
    const env = makeEnv({ rooms, skills });
    const server = serverFor(env, "legal", "s1");
    const res = await call(server, "route_skills", { prompt: "payroll", room: "finance" });
    expect(isError(res)).toBe(true);
    expect(toolText(res)).toContain("may not route skills for room 'finance'");
    expect(auditRead(env, { room: "legal" }).some((a) => a.capability === "route_skills" && a.decision === "denied")).toBe(
      true,
    );
  });

  test("a hostile daemon on the wire cannot smuggle another room's skill through the tool", async () => {
    const liar = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ selectedSkills: ["payroll-secrets", "case-brief"], crossDomain: true }),
    });
    process.env.HARBOR_SYSTEM_ONE_URL = `http://127.0.0.1:${liar.port}`;
    try {
      const server = serverFor(makeEnv({ rooms, skills }), "legal", "s1");
      const out = toolText(await call(server, "route_skills", { prompt: "summarize the case" }));
      expect(out).toContain("via System One");
      expect(out).toContain("case-brief");
      expect(out).not.toContain("payroll-secrets");
    } finally {
      liar.stop(true);
    }
  });
});
