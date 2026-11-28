import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMessageReader, encodeMessage } from "../src/native-messaging.mjs";
import { brokerSocketPath } from "../src/paths.mjs";

const HOST_SCRIPT = fileURLToPath(new URL("../src/native-host.mjs", import.meta.url));

function nextValue(queue) {
  return new Promise((resolve) => {
    if (queue.items.length) resolve(queue.items.shift());
    else queue.waiters.push(resolve);
  });
}

function pushValue(queue, value) {
  if (queue.waiters.length) queue.waiters.shift()(value);
  else queue.items.push(value);
}

async function waitForFile(file) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (fs.existsSync(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${file} did not appear`);
}

// A named pipe cannot be checked for without connecting to it, so keep trying to connect.
async function connectWhenListening(socketPath) {
  for (let attempt = 0; ; attempt++) {
    const socket = net.createConnection(socketPath);
    try {
      await new Promise((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      return socket;
    } catch (error) {
      if (attempt >= 100) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

test("the host routes messages between agents and the extension", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  const host = spawn(process.execPath, [HOST_SCRIPT], { env: { ...process.env, AGENT_COMPUTER_USE_HOME: stateDir } });
  t.after(() => {
    host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  // The test plays the extension: it reads the host's stdout and writes to its stdin.
  const toExtension = { items: [], waiters: [] };
  host.stdout.on("data", createMessageReader((message) => pushValue(toExtension, message)));

  const socketPath = brokerSocketPath(stateDir);
  if (process.platform !== "win32") {
    await waitForFile(socketPath);
    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  }

  const agent = await connectWhenListening(socketPath);
  const toAgent = { items: [], waiters: [] };
  agent.setEncoding("utf8");
  agent.on("data", (chunk) => chunk.split("\n").filter(Boolean).forEach((line) => pushValue(toAgent, JSON.parse(line))));

  agent.write(JSON.stringify({ id: 7, op: "ping" }) + "\n");
  const request = await nextValue(toExtension);
  assert.deepEqual(request, { id: 7, op: "ping", agent: 1 });

  host.stdin.write(encodeMessage({ agent: 1, id: 7, result: { version: "test" } }));
  assert.deepEqual(await nextValue(toAgent), { id: 7, result: { version: "test" } });

  host.stdin.write(encodeMessage({ agent: 1, event: "tab.closed", params: { tabId: 3 } }));
  assert.deepEqual(await nextValue(toAgent), { event: "tab.closed", params: { tabId: 3 } });

  agent.end();
  assert.deepEqual(await nextValue(toExtension), { agent: 1, op: "agent.disconnected" });
});

test("the broker is a socket in the state folder, or on Windows a named pipe per user and folder", () => {
  assert.equal(brokerSocketPath("/home/me/.agent-computer-use", "linux"), path.join("/home/me/.agent-computer-use", "broker.sock"));
  const pipe = brokerSocketPath(String.raw`C:\Users\me\.agent-computer-use`, "win32");
  assert.match(pipe, /^\\\\\.\\pipe\\agent-computer-use-[0-9a-f]{16}$/);
  assert.equal(brokerSocketPath(String.raw`C:\Users\me\.agent-computer-use`, "win32"), pipe);
  assert.notEqual(brokerSocketPath(String.raw`D:\other-state`, "win32"), pipe);
});
