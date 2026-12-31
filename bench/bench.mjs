#!/usr/bin/env node
/**
 * bench/bench.mjs — CodSpeed benchmarks for the tteop-mcp server.
 *
 * Each benchmark sends real JSON-RPC requests to a server built by
 * createServer(), over the SDK's in-memory transport. This measures the full
 * request path a client pays for: JSON-RPC dispatch, zod argument validation,
 * the tteop-spec builder/validator, and result serialization. Process spawn
 * and stdio I/O are left out so the results stay stable.
 *
 * Run locally:  npm run bench
 * Run in CI:    CodSpeedHQ/action runs the same command (.github/workflows/codspeed.yml)
 *
 * License: Apache-2.0
 */

import { Bench } from "tinybench";
import { withCodSpeed } from "@codspeed/tinybench-plugin";
import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/server";
import { buildEnvelope } from "tteop-spec/builder";

import { createServer } from "../src/server.mjs";

// ─── Minimal JSON-RPC client over the in-memory transport ───────────────────

async function connect() {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const pending = new Map();
  let nextId = 1;

  clientTransport.onmessage = (message) => {
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  };

  const server = createServer();
  await server.connect(serverTransport);
  await clientTransport.start();

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      clientTransport.send({ jsonrpc: "2.0", id, method, params }).catch(reject);
    });

  await request("initialize", {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "tteop-mcp-bench", version: "0.0.0" },
  });
  await clientTransport.send({ jsonrpc: "2.0", method: "notifications/initialized" });

  const close = () => clientTransport.close();
  return { request, close };
}

function callTool(client, name, args = {}) {
  return client.request("tools/call", { name, arguments: args });
}

// ─── Inputs ─────────────────────────────────────────────────────────────────

// MOSES canonical seed vector, the same one the conformance suite uses.
const BUILD_ARGS = {
  input: 1251211,
  output: 11296121,
  cache_write: 128196310,
  cache_read: 2555179769,
  tool: "claude-code",
  provider: "anthropic",
  model: "claude-sonnet-4",
  privacy_mode: "public-pseudonymous",
  provenance_level: "self-reported",
  operator_key: "op_bench_01",
};

const VALID_ENVELOPE = buildEnvelope(
  {
    input: BUILD_ARGS.input,
    output: BUILD_ARGS.output,
    cache_write: BUILD_ARGS.cache_write,
    cache_read: BUILD_ARGS.cache_read,
  },
  { tool: BUILD_ARGS.tool, provider: BUILD_ARGS.provider, model: BUILD_ARGS.model },
);

const FORBIDDEN_ENVELOPE = { ...VALID_ENVELOPE, prompt: "must be rejected" };

// ─── Sanity checks: fail loudly instead of benchmarking an error path ───────

const client = await connect();

async function expectOk(name, args) {
  const result = await callTool(client, name, args);
  if (result.isError) {
    throw new Error(`${name} returned an error: ${JSON.stringify(result.content)}`);
  }
  return JSON.parse(result.content[0].text);
}

if (!(await expectOk("tteop_validate_envelope", { envelope: VALID_ENVELOPE })).valid) {
  throw new Error("benchmark envelope must be valid");
}
if ((await expectOk("tteop_validate_envelope", { envelope: FORBIDDEN_ENVELOPE })).valid) {
  throw new Error("envelope with a forbidden field must be invalid");
}
if ((await expectOk("tteop_run_conformance")).failed !== 0) {
  throw new Error("conformance suite must pass");
}
const invalidBuild = await callTool(client, "tteop_build_envelope", { input: -1, output: 10 });
if (!invalidBuild.isError) {
  throw new Error("negative token count must return a structured MCP error");
}

// ─── Benchmarks ─────────────────────────────────────────────────────────────

const bench = withCodSpeed(new Bench());

bench
  .add("tools/call tteop_build_envelope", async () => {
    await callTool(client, "tteop_build_envelope", BUILD_ARGS);
  })
  .add("tools/call tteop_build_envelope invalid args", async () => {
    await callTool(client, "tteop_build_envelope", { input: -1, output: 10 });
  })
  .add("tools/call tteop_validate_envelope valid", async () => {
    await callTool(client, "tteop_validate_envelope", { envelope: VALID_ENVELOPE });
  })
  .add("tools/call tteop_validate_envelope forbidden field", async () => {
    await callTool(client, "tteop_validate_envelope", { envelope: FORBIDDEN_ENVELOPE });
  })
  .add("tools/call tteop_describe_protocol", async () => {
    await callTool(client, "tteop_describe_protocol");
  })
  .add("tools/call tteop_run_conformance", async () => {
    await callTool(client, "tteop_run_conformance");
  })
  .add("tools/list", async () => {
    await client.request("tools/list");
  })
  .add("session: createServer + initialize + tools/list", async () => {
    // serveStdio builds a fresh server for every connection, so this is the
    // per-connection startup cost a client sees.
    const session = await connect();
    await session.request("tools/list");
    await session.close();
  });

await bench.run();
console.table(bench.table());

await client.close();
