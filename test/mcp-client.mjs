import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TEMP_ROOT } from "./temp-root.mjs";

const CLI = fileURLToPath(new URL("../bin/agent-computer-use.mjs", import.meta.url));

// Starts the MCP server with an empty state folder, so it finds no Chrome, and talks to it the
// way an agent does. env adds to the server's environment. Call t.after(client.stop).
export async function startMcpClient(env = {}, options = []) {
  const stateDir = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-"));
  const server = spawn(process.execPath, [CLI, "mcp", ...options], { env: { ...process.env, AGENT_COMPUTER_USE_HOME: stateDir, ...env } });
  const responses = new Map();
  let buffered = "";
  server.stdout.setEncoding("utf8");
  server.stdout.on("data", (chunk) => {
    buffered += chunk;
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const message = JSON.parse(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      responses.get(message.id)?.(message);
      newline = buffered.indexOf("\n");
    }
  });
  let nextId = 1;
  const call = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      responses.set(id, resolve);
      server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  return {
    call,
    async toolNames() {
      const { result } = await call("tools/list", {});
      return result.tools.map((tool) => tool.name).sort();
    },
    async tool(name) {
      const { result } = await call("tools/list", {});
      return result.tools.find((tool) => tool.name === name);
    },
    async callTool(name, args = {}) {
      return (await call("tools/call", { name, arguments: args })).result;
    },
    stop() {
      server.kill();
      fs.rmSync(stateDir, { recursive: true, force: true });
    },
  };
}
