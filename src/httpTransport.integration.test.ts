import { type ChildProcess, spawn } from "child_process"
import * as path from "path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

// Spawns the real HTTP entry point (src/index.ts) exactly as production
// runs it, and exercises it over the wire - this is the integration-level
// check for issue #43 (see protocolDowngrade.test.ts for the unit-level
// coverage of the pure downgrade logic). GRPC_HOST points at an address
// nothing is listening on: gRPC client construction doesn't connect eagerly,
// and tools/list is served entirely from the static toolDefinitions map, so
// no gRPC call is ever made for these requests.
const PORT = 34117
const BASE_URL = `http://localhost:${PORT}/mcp`

let server: ChildProcess
let serverStdout = ""

function toolsListRequest(id: number, protocolVersion?: string) {
  const params = protocolVersion === undefined
    ? undefined
    : {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": protocolVersion,
        "io.modelcontextprotocol/clientCapabilities": {}
      }
    }
  return { jsonrpc: "2.0", id, method: "tools/list", ...(params !== undefined && { params }) }
}

async function postMcp(body: unknown, headers: Record<string, string>) {
  return fetch(BASE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
      ...headers
    },
    body: JSON.stringify(body)
  })
}

// Modern (2026-07-28) responses are only-JSON; legacy (2025-and-earlier)
// responses come back as a single SSE `event: message` frame. Both carry a
// JSON-RPC body either way, so parse whichever shape came back.
async function readJsonRpcBody(res: Response): Promise<any> {
  const text = await res.text()
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const dataLine = text.split("\n").find((line) => line.startsWith("data: "))
    if (!dataLine) throw new Error(`no SSE data frame in response body: ${text}`)
    return JSON.parse(dataLine.slice("data: ".length))
  }
  return JSON.parse(text)
}

beforeAll(async () => {
  server = spawn("npx", ["tsx", "src/index.ts"], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env,
      TRANSPORT: "http",
      PORT: String(PORT),
      GRPC_HOST: "127.0.0.1:1"
    },
    stdio: ["ignore", "pipe", "pipe"],
    // Own process group, so afterAll can stop tsx's node child too, not just
    // the npx wrapper (killing only npx leaves the server holding PORT).
    detached: true
  })

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("server did not start in time")), 15000)
    server.stdout?.on("data", (chunk: Buffer) => {
      serverStdout += chunk.toString()
      if (chunk.toString().includes("HTTP server listening")) {
        clearTimeout(timeout)
        resolve()
      }
    })
    server.on("error", reject)
    server.on("exit", (code) => reject(new Error(`server exited early with code ${code}`)))
  })
}, 20000)

afterAll(() => {
  if (server?.pid) process.kill(-server.pid, "SIGTERM")
})

describe("HTTP transport: legacy version inside a modern _meta envelope (issue #43)", () => {
  it("serves a request naming 2025-06-18 inside the envelope instead of rejecting it", async () => {
    const res = await postMcp(toolsListRequest(1, "2025-06-18"), { "MCP-Protocol-Version": "2025-06-18" })

    expect(res.status).toBe(200)
    const json = await readJsonRpcBody(res)
    expect(json.error).toBeUndefined()
    expect(json.result.tools).toBeInstanceOf(Array)
    expect(json.result.tools.length).toBeGreaterThan(0)
  })

  it("serves a request naming 2025-11-25 inside the envelope instead of rejecting it", async () => {
    const res = await postMcp(toolsListRequest(2, "2025-11-25"), { "MCP-Protocol-Version": "2025-11-25" })

    expect(res.status).toBe(200)
    const json = await readJsonRpcBody(res)
    expect(json.error).toBeUndefined()
    expect(json.result.tools).toBeInstanceOf(Array)
  })

  it("still serves a genuine modern (2026-07-28) request via the modern path", async () => {
    const res = await postMcp(toolsListRequest(3, "2026-07-28"), {
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list"
    })

    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("application/json")
    const json = await readJsonRpcBody(res)
    expect(json.error).toBeUndefined()
    expect(json.result.tools).toBeInstanceOf(Array)
  })

  it("still serves a plain legacy request with no envelope at all", async () => {
    const res = await postMcp(toolsListRequest(4), { "MCP-Protocol-Version": "2025-06-18" })

    expect(res.status).toBe(200)
    const json = await readJsonRpcBody(res)
    expect(json.error).toBeUndefined()
    expect(json.result.tools).toBeInstanceOf(Array)
  })

  it("still rejects malformed JSON with a clean parse error, not a 500", async () => {
    const res = await fetch(BASE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
      body: "{not valid json"
    })

    expect(res.status).toBe(400)
    const json = await readJsonRpcBody(res)
    expect(json.error.code).toBe(-32700)
  })
})

describe("HTTP transport: report_missing_data", () => {
  it("is listed with category and description required", async () => {
    const res = await postMcp(toolsListRequest(10), { "MCP-Protocol-Version": "2025-06-18" })
    const json = await readJsonRpcBody(res)
    const tool = json.result.tools.find((t: any) => t.name === "report_missing_data")
    expect(tool).toBeDefined()
    expect(tool.inputSchema.required).toEqual(["category", "description"])
    expect(tool.annotations.readOnlyHint).toBe(false)
  })

  it("logs the report as one structured line and returns a reference", async () => {
    const res = await postMcp({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "report_missing_data",
        arguments: { category: "missing_hospital", description: "Expected Example General in list_hospitals", state: "TX" }
      }
    }, { "MCP-Protocol-Version": "2025-06-18" })

    const json = await readJsonRpcBody(res)
    expect(json.error).toBeUndefined()
    expect(json.result.isError).toBeFalsy()
    const reference = /reference ([0-9a-f-]{36})/.exec(json.result.content[0].text)?.[1]
    expect(reference).toBeDefined()

    await new Promise((resolve) => setTimeout(resolve, 100))
    const entry = serverStdout.split("\n").filter(Boolean).map((line) => JSON.parse(line))
      .find((e) => e.message === "user feedback" && e.feedback_id === reference)
    expect(entry).toMatchObject({ category: "missing_hospital", state: "TX", description: "Expected Example General in list_hospitals" })
  })

  it("rejects a report with an unknown category", async () => {
    const res = await postMcp({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "report_missing_data", arguments: { category: "bogus", description: "x" } }
    }, { "MCP-Protocol-Version": "2025-06-18" })

    const json = await readJsonRpcBody(res)
    expect(json.error).toBeUndefined()
    expect(json.result.isError).toBe(true)
    expect(json.result.content[0].text).toMatch(/^Invalid arguments: category: /)
  })
})

describe("HTTP transport: request_feature", () => {
  it("logs the request with its proposed tool and returns a reference", async () => {
    const res = await postMcp({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "request_feature",
        arguments: {
          use_case: "Compare a code's price at hospitals near a ZIP code",
          missing_capability: "No tool filters hospitals by distance",
          tools_tried: ["list_hospitals", "list_code_provider_hospitals"],
          workaround: "Paged through list_hospitals and computed distances client-side",
          proposed_tool: { name: "list_hospitals_near", inputs: "latitude, longitude, radius_miles", outputs: "hospitals by distance" },
          priority: "workaround"
        }
      }
    }, { "MCP-Protocol-Version": "2025-06-18" })

    const json = await readJsonRpcBody(res)
    expect(json.error).toBeUndefined()
    expect(json.result.isError).toBeFalsy()
    const reference = /reference ([0-9a-f-]{36})/.exec(json.result.content[0].text)?.[1]
    expect(reference).toBeDefined()

    await new Promise((resolve) => setTimeout(resolve, 100))
    const entry = serverStdout.split("\n").filter(Boolean).map((line) => JSON.parse(line))
      .find((e) => e.message === "feature request" && e.feedback_id === reference)
    expect(entry).toMatchObject({
      priority: "workaround",
      tools_tried: ["list_hospitals", "list_code_provider_hospitals"],
      proposed_tool: { name: "list_hospitals_near" }
    })
  })

  it("rejects a request missing missing_capability", async () => {
    const res = await postMcp({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "request_feature", arguments: { use_case: "x" } }
    }, { "MCP-Protocol-Version": "2025-06-18" })

    const json = await readJsonRpcBody(res)
    expect(json.error).toBeUndefined()
    expect(json.result.isError).toBe(true)
    expect(json.result.content[0].text).toContain("missing_capability")
  })
})

describe("HTTP transport: list_codes argument check", () => {
  it("rejects a call with neither code_type nor query, saying what to pass, without calling the backend", async () => {
    const res = await postMcp({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "list_codes", arguments: { query: "  " } }
    }, { "MCP-Protocol-Version": "2025-06-18" })

    const json = await readJsonRpcBody(res)
    expect(json.error).toBeUndefined()
    expect(json.result.isError).toBe(true)
    expect(json.result.content[0].text).toContain("list_codes needs code_type or query")
  })
})

// Failed tool calls come back as results with isError: true, not JSON-RPC
// errors: the model can read and act on them, and Claude's connector directory
// counts JSON-RPC errors against the server's health.
describe("HTTP transport: tool errors", () => {
  it("returns a backend failure as an isError result with the gRPC status", async () => {
    // GRPC_HOST points at 127.0.0.1:1, so every backend call fails UNAVAILABLE.
    const res = await postMcp({
      jsonrpc: "2.0",
      id: 40,
      method: "tools/call",
      params: { name: "list_code_types", arguments: {} }
    }, { "MCP-Protocol-Version": "2025-06-18" })

    const json = await readJsonRpcBody(res)
    expect(json.error).toBeUndefined()
    expect(json.result.isError).toBe(true)
    expect(json.result.content[0].text).toMatch(/^14 UNAVAILABLE/)
  }, 15000)

  it("keeps an unknown tool a JSON-RPC protocol error", async () => {
    const res = await postMcp({
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "no_such_tool", arguments: {} }
    }, { "MCP-Protocol-Version": "2025-06-18" })

    const json = await readJsonRpcBody(res)
    expect(json.result).toBeUndefined()
    expect(json.error.message).toContain("unknown tool: no_such_tool")
  })
})
