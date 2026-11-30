import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMessageReader, encodeMessage } from "../src/native-messaging.mjs";
import { BrokerClient } from "../src/broker-client.mjs";
import { discoverHosts } from "../src/hosts.mjs";
import { brokerSocketPath, hostSocketPath } from "../src/paths.mjs";

const HOST_SCRIPT = fileURLToPath(new URL("../src/native-host.mjs", import.meta.url));
const WINDOWS = process.platform === "win32";

// Where a host started in stateDir is found and reached. file is what it leaves in hosts/ for agents to
// find, and socketPath is what they connect to. On macOS and Linux they are the same socket. On Windows
// the host listens on a named pipe and leaves an empty marker beside it, once the pipe is listening.
function hostAt(stateDir, host) {
  return { file: path.join(stateDir, "hosts", `${host.pid}.${WINDOWS ? "pipe" : "sock"}`), socketPath: hostSocketPath(stateDir, host.pid) };
}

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

  const { file, socketPath } = hostAt(stateDir, host);
  await waitForFile(file);
  // Windows has no file modes. A pipe there keeps Windows' own access rules.
  if (!WINDOWS) {
    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(socketPath)).mode & 0o777, 0o700);
  }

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
  const hosts = [first, second].map((host) => hostAt(stateDir, host));
  await Promise.all(hosts.map(({ file }) => waitForFile(file)));
  assert.notEqual(hosts[0].file, hosts[1].file);
  assert.notEqual(hosts[0].socketPath, hosts[1].socketPath);
  assert.equal(fs.existsSync(legacy), true);
});

test("the host removes its socket when Chrome closes its input", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  const host = startHost(stateDir);
  t.after(() => {
    host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const { file } = hostAt(stateDir, host);
  await waitForFile(file);
  const done = exited(host);
  host.stdin.end();
  await done;
  assert.equal(fs.existsSync(file), false);
});

// Windows ends a process that is sent a signal at once, without running its handlers.
test("the host removes its socket when it is told to stop", { skip: WINDOWS }, async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  const host = startHost(stateDir);
  t.after(() => {
    host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const { file } = hostAt(stateDir, host);
  await waitForFile(file);
  const done = exited(host);
  host.kill("SIGTERM");
  await done;
  assert.equal(fs.existsSync(file), false);
});

test("a host's socket can be connected to the moment its file appears, and no temporary file is left", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  for (let round = 0; round < 12; round++) {
    const host = startHost(stateDir);
    t.after(() => host.kill());
    const { file, socketPath } = hostAt(stateDir, host);
    // Looks as often as it can, and connects the moment the file is there.
    let outcome = null;
    for (let attempt = 0; attempt < 200_000 && outcome === null; attempt++) {
      if (!fs.existsSync(file)) {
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
    if (WINDOWS) host.stdin.end();
    else host.kill("SIGTERM");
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
  const { file, socketPath } = hostAt(stateDir, host);
  await waitForFile(file);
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
  const { file, socketPath } = hostAt(stateDir, host);
  await waitForFile(file);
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

test("a host listens on a socket of its own in hosts/, or on Windows on a named pipe of its own, one for each process id", () => {
  assert.equal(hostSocketPath("/home/me/.agent-computer-use", 4242, "linux"), path.join("/home/me/.agent-computer-use", "hosts", "4242.sock"));
  assert.equal(hostSocketPath("/Users/me/.agent-computer-use", 4242, "darwin"), path.join("/Users/me/.agent-computer-use", "hosts", "4242.sock"));
  const state = String.raw`C:\Users\me\.agent-computer-use`;
  const pipe = hostSocketPath(state, 4242, "win32");
  assert.match(pipe, /^\\\\\.\\pipe\\agent-computer-use-[0-9a-f]{16}-4242$/);
  assert.equal(pipe, `${brokerSocketPath(state, "win32")}-4242`, "the broker's pipe name for this user and folder, then the process id");
  assert.equal(hostSocketPath(state, 4242, "win32"), pipe);
  assert.notEqual(hostSocketPath(state, 4243, "win32"), pipe);
  assert.notEqual(hostSocketPath(String.raw`D:\other-state`, 4242, "win32"), pipe);
});

test("an agent finds a running host from what it leaves in hosts/ and reaches the extension through it, on every system", async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  const host = startHost(stateDir);
  let client;
  t.after(() => {
    client?.close();
    host.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  // The test plays the extension behind the host.
  host.stdout.on(
    "data",
    createMessageReader(({ agent, id, op }) => {
      const result = op === "ping" ? { version: "test", profile: "me@example.com", browser: "Chrome", lastFocusedAt: 7 } : { answeredTo: op };
      host.stdin.write(encodeMessage({ agent, id, result }));
    }),
  );
  const { file, socketPath } = hostAt(stateDir, host);
  await waitForFile(file);

  // Not the user's own folders: the default for a pipe's name, the legacy socket and the browsers' folders all depend on the machine.
  const options = {
    hostsDir: path.join(stateDir, "hosts"),
    legacySocket: brokerSocketPath(stateDir),
    pipePath: (pid) => hostSocketPath(stateDir, pid, "win32"),
    userDataDirs: [],
    profileCache: path.join(stateDir, "profile-cache.json"),
  };
  const hosts = await discoverHosts(options);
  assert.deepEqual(
    hosts.map(({ socketPath: found, profile, browser }) => [found, profile, browser]),
    [[socketPath, "me@example.com", "Chrome"]],
  );
  client = new BrokerClient(options);
  assert.deepEqual(await client.request("tabs.list"), { answeredTo: "tabs.list" });
});

// Real Windows runs the tests above with a real pipe. This one makes the other systems take the same
// branches of the host, so a change to them shows up before it reaches the Windows job. The host
// believes it is on Windows (test/fixtures/pretend-windows.mjs), so it leaves a marker and no socket
// file, and its pipe, which here is a file in the folder it was started in, is only found through the marker.
test("a host that takes the Windows branches leaves a marker for its pipe and no socket file, and removes the marker when it stops", { skip: WINDOWS }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acu-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "state");
  const pipes = path.join(root, "pipes");
  fs.mkdirSync(pipes);
  const pretend = fileURLToPath(new URL("./fixtures/pretend-windows.mjs", import.meta.url));
  const host = spawn(process.execPath, ["--import", pretend, HOST_SCRIPT], { cwd: pipes, env: { ...process.env, AGENT_COMPUTER_USE_HOME: stateDir } });
  t.after(() => host.kill());
  host.stdout.on(
    "data",
    createMessageReader(({ agent, id, op }) => host.stdin.write(encodeMessage({ agent, id, result: op === "ping" ? { version: "test", profile: "me@example.com", browser: "Chrome" } : { answeredTo: op } }))),
  );
  const marker = path.join(stateDir, "hosts", `${host.pid}.pipe`);
  await waitForFile(marker);

  assert.deepEqual(fs.readdirSync(path.join(stateDir, "hosts")), [`${host.pid}.pipe`], "a marker, and no socket file or temporary name");
  assert.equal(fs.readFileSync(marker, "utf8"), "", "the marker holds nothing for an agent to follow");
  const pipe = hostSocketPath(stateDir, host.pid, "win32");
  assert.deepEqual(fs.readdirSync(pipes), [pipe], "the host listens on the pipe's name, not on a file in its folder");

  const options = {
    hostsDir: path.join(stateDir, "hosts"),
    legacySocket: brokerSocketPath(stateDir),
    platform: "win32",
    pipePath: (pid) => path.join(pipes, hostSocketPath(stateDir, pid, "win32")),
    userDataDirs: [],
    profileCache: path.join(stateDir, "profile-cache.json"),
  };
  const hosts = await discoverHosts(options);
  assert.deepEqual(
    hosts.map(({ profile, socketPath }) => [profile, socketPath]),
    [["me@example.com", path.join(pipes, pipe)]],
  );

  const done = exited(host);
  host.stdin.end();
  await done;
  assert.deepEqual(fs.readdirSync(path.join(stateDir, "hosts")), [], "the marker goes with the host");
});
