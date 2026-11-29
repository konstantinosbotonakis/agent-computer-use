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

  const socketPath = path.join(stateDir, "hosts", `${host.pid}.sock`);
  await waitForFile(socketPath);
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(socketPath)).mode & 0o777, 0o700);

  const agent = net.createConnection(socketPath);
  const toAgent = { items: [], waiters: [] };
  agent.setEncoding("utf8");
  agent.on("data", (chunk) => chunk.split("\n").filter(Boolean).forEach((line) => pushValue(toAgent, JSON.parse(line))));
  await new Promise((resolve) => agent.once("connect", resolve));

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

function startHost(stateDir) {
  return spawn(process.execPath, [HOST_SCRIPT], { env: { ...process.env, AGENT_COMPUTER_USE_HOME: stateDir } });
}

function exited(host) {
  return new Promise((resolve) => host.once("exit", resolve));
}

test("each host has its own socket and leaves the old broker socket alone", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  const legacy = path.join(stateDir, "broker.sock");
  fs.writeFileSync(legacy, "");
  const first = startHost(stateDir);
  const second = startHost(stateDir);
  t.after(() => {
    first.kill();
    second.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const sockets = [first, second].map((host) => path.join(stateDir, "hosts", `${host.pid}.sock`));
  await Promise.all(sockets.map(waitForFile));
  assert.notEqual(sockets[0], sockets[1]);
  assert.equal(fs.existsSync(legacy), true);
});

test("the host removes its socket when Chrome closes its input", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  const host = startHost(stateDir);
  t.after(() => {
    host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const socketPath = path.join(stateDir, "hosts", `${host.pid}.sock`);
  await waitForFile(socketPath);
  const done = exited(host);
  host.stdin.end();
  await done;
  assert.equal(fs.existsSync(socketPath), false);
});

test("the host removes its socket when it is told to stop", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  const host = startHost(stateDir);
  t.after(() => {
    host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const socketPath = path.join(stateDir, "hosts", `${host.pid}.sock`);
  await waitForFile(socketPath);
  const done = exited(host);
  host.kill("SIGTERM");
  await done;
  assert.equal(fs.existsSync(socketPath), false);
});

test("a host's socket can be connected to the moment its file appears, and no temporary file is left", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  for (let round = 0; round < 12; round++) {
    const host = startHost(stateDir);
    t.after(() => host.kill());
    const socketPath = path.join(stateDir, "hosts", `${host.pid}.sock`);
    // Looks as often as it can, and connects the moment the file is there.
    let outcome = null;
    for (let attempt = 0; attempt < 200_000 && outcome === null; attempt++) {
      if (!fs.existsSync(socketPath)) {
        await new Promise((resolve) => setImmediate(resolve));
        continue;
      }
      outcome = await new Promise((resolve) => {
        const probe = net.createConnection(socketPath);
        probe.once("connect", () => {
          probe.destroy();
          resolve("connected");
        });
        probe.once("error", (error) => resolve(error.code));
      });
    }
    assert.equal(outcome, "connected", `round ${round}`);
    const done = exited(host);
    host.kill("SIGTERM");
    await done;
  }
  assert.deepEqual(fs.readdirSync(path.join(stateDir, "hosts")), [], "neither the socket nor its temporary name is left");
});

test("the host answers the extension's ping itself, and does not pass it to agents", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  const host = startHost(stateDir);
  t.after(() => {
    host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const toExtension = { items: [], waiters: [] };
  host.stdout.on("data", createMessageReader((message) => pushValue(toExtension, message)));
  const socketPath = path.join(stateDir, "hosts", `${host.pid}.sock`);
  await waitForFile(socketPath);
  const agent = net.createConnection(socketPath);
  const received = [];
  agent.setEncoding("utf8");
  agent.on("data", (chunk) => received.push(chunk));
  await new Promise((resolve) => agent.once("connect", resolve));

  host.stdin.write(encodeMessage({ op: "host.ping" }));
  assert.deepEqual(await nextValue(toExtension), { op: "host.pong", buildId: "" }, "run from a checkout, there is no build id file");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(received, [], "the agent heard nothing");
  agent.destroy();
});

async function connectedAgent(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  const host = startHost(stateDir);
  t.after(() => {
    host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const toExtension = { items: [], waiters: [] };
  host.stdout.on("data", createMessageReader((message) => pushValue(toExtension, message)));
  const socketPath = path.join(stateDir, "hosts", `${host.pid}.sock`);
  await waitForFile(socketPath);
  const agent = net.createConnection(socketPath);
  const toAgent = { items: [], waiters: [] };
  let closed = false;
  agent.setEncoding("utf8");
  agent.on("data", (chunk) => chunk.split("\n").filter(Boolean).forEach((line) => pushValue(toAgent, JSON.parse(line))));
  agent.on("close", () => (closed = true));
  agent.on("error", () => {});
  await new Promise((resolve) => agent.once("connect", resolve));
  return { agent, toAgent, toExtension, isClosed: () => closed };
}

test("a request too big for Chrome's 1 MB limit is refused, and the agent can carry on", async (t) => {
  const { agent, toAgent, toExtension } = await connectedAgent(t);

  agent.write(JSON.stringify({ id: 9, op: "cdp.send", params: { text: "x".repeat(1_500_000) } }) + "\n");
  const refusal = await nextValue(toAgent);
  assert.equal(refusal.id, 9);
  assert.match(refusal.error, /request too large/);

  // Just under the limit still goes through, and nothing of the big one reached the extension.
  agent.write(JSON.stringify({ id: 10, op: "cdp.send", params: { text: "x".repeat(900_000) } }) + "\n");
  agent.write(JSON.stringify({ id: 11, op: "ping" }) + "\n");
  const first = await nextValue(toExtension);
  assert.equal(first.id, 10);
  assert.equal(first.params.text.length, 900_000);
  assert.deepEqual(await nextValue(toExtension), { id: 11, op: "ping", agent: 1 });
});

test("the host drops a connection that sends an endless line", async (t) => {
  const { agent, isClosed } = await connectedAgent(t);
  const piece = "x".repeat(1_000_000);
  for (let sent = 0; sent < 12 && !isClosed(); sent++) {
    agent.write(piece);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  for (let attempt = 0; attempt < 100 && !isClosed(); attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(isClosed(), true);
});

test("an agent cannot send the host's or the extension's own operations", async (t) => {
  const { agent, toAgent, toExtension } = await connectedAgent(t);
  for (const op of ["host.pong", "host.ping", "host.anything", "agent.disconnected"]) {
    agent.write(JSON.stringify({ id: 4, op, buildId: "forged" }) + "\n");
    const answer = await nextValue(toAgent);
    assert.equal(answer.id, 4, op);
    assert.match(answer.error, new RegExp(`${op.replace(".", "\\.")} is not one that agents can use`));
  }
  agent.write(JSON.stringify({ id: 5, op: "ping" }) + "\n");
  assert.deepEqual(await nextValue(toExtension), { id: 5, op: "ping", agent: 1 }, "nothing before it reached the extension");
});

test("the host's answer to a ping carries the build id from its folder, read fresh each time", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // An installed host is a copy of these files, with the build id install wrote beside them.
  const hostDir = path.join(root, "host");
  fs.mkdirSync(hostDir);
  for (const file of ["native-host.mjs", "native-messaging.mjs", "paths.mjs"]) fs.copyFileSync(path.join(path.dirname(HOST_SCRIPT), file), path.join(hostDir, file));
  fs.writeFileSync(path.join(hostDir, "build-id.txt"), "0123456789abcdef\n");
  const stateDir = path.join(root, "state");
  const host = spawn(process.execPath, [path.join(hostDir, "native-host.mjs")], { env: { ...process.env, AGENT_COMPUTER_USE_HOME: stateDir } });
  t.after(() => host.kill());
  const toExtension = { items: [], waiters: [] };
  host.stdout.on("data", createMessageReader((message) => pushValue(toExtension, message)));

  host.stdin.write(encodeMessage({ op: "host.ping" }));
  assert.deepEqual(await nextValue(toExtension), { op: "host.pong", buildId: "0123456789abcdef" });
  fs.writeFileSync(path.join(hostDir, "build-id.txt"), "fedcba9876543210\n"); // a newer install
  host.stdin.write(encodeMessage({ op: "host.ping" }));
  assert.deepEqual(await nextValue(toExtension), { op: "host.pong", buildId: "fedcba9876543210" });
  fs.rmSync(path.join(hostDir, "build-id.txt")); // an install is in the middle of replacing the folder
  host.stdin.write(encodeMessage({ op: "host.ping" }));
  assert.deepEqual(await nextValue(toExtension), { op: "host.pong", buildId: "" });
});

test("the broker is a socket in the state folder, or on Windows a named pipe per user and folder", () => {
  assert.equal(brokerSocketPath("/home/me/.agent-computer-use", "linux"), path.join("/home/me/.agent-computer-use", "broker.sock"));
  const pipe = brokerSocketPath(String.raw`C:\Users\me\.agent-computer-use`, "win32");
  assert.match(pipe, /^\\\\\.\\pipe\\agent-computer-use-[0-9a-f]{16}$/);
  assert.equal(brokerSocketPath(String.raw`C:\Users\me\.agent-computer-use`, "win32"), pipe);
  assert.notEqual(brokerSocketPath(String.raw`D:\other-state`, "win32"), pipe);
});
