import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { TEMP_ROOT } from "./temp-root.mjs";

// A host that answers pings, and any other op with its own name, so a test can tell hosts apart.
export function fakeHost(socketPath, info, { silent = false } = {}) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      for (const line of chunk.split("\n").filter(Boolean)) {
        if (silent) return;
        const { id, op } = JSON.parse(line);
        socket.write(JSON.stringify({ id, result: op === "ping" ? info : { answeredBy: info.answeredBy ?? info.profile } }) + "\n");
      }
    });
    socket.on("error", () => {});
  });
  // Connections that are still open, to see that a client let go. Pings come and go.
  server.openConnections = () => [...sockets].filter((socket) => !socket.destroyed).length;
  // Ends the connections too, which server.close() alone would wait for.
  server.stop = () => {
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  return new Promise((resolve) => server.listen(socketPath, () => resolve(server)));
}

// Windows has no socket files, so a fake host there can only listen on a named pipe. Tests that put
// a fake host at a path in hostsDir, or look at the files there, need socket files, and are skipped on
// Windows. native-host.test.mjs runs real hosts on every system, and the tests of hosts' marker files
// in hosts.test.mjs put their fake hosts on fakeEndpoint, which works everywhere.
export const unixSockets = { skip: process.platform === "win32" };

// Where a fake host listens when the test reaches it some other way than by a file in hostsDir: a
// file in the state folder, or on Windows a named pipe.
export function fakeEndpoint(state, name) {
  return process.platform === "win32" ? String.raw`\\.\pipe\acu-test-${path.basename(state.dir)}-${name}` : path.join(state.dir, name);
}

export function tempState(t) {
  const dir = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-"));
  const hostsDir = path.join(dir, "hosts");
  fs.mkdirSync(hostsDir);
  const servers = [];
  t.after(() => {
    for (const server of servers) server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    hostsDir,
    legacySocket: path.join(dir, "broker.sock"),
    // Not the real browsers' folders or the real cache, which would make a test depend on the machine.
    userDataDirs: [],
    profileCache: path.join(dir, "profile-cache.json"),
    listen: async (...args) => {
      const server = await fakeHost(...args);
      servers.push(server);
      return server;
    },
  };
}

// Leaves a socket file behind with nothing listening, like a host that was killed. The file is named
// after the process that made it, as a host's is, and that process is gone. Returns the path.
export async function leaveStaleSocket(hostsDir) {
  const child = spawn(process.execPath, ["-e", "const path = require('path'); const file = path.join(process.argv[1], process.pid + '.sock'); require('net').createServer().listen(file, () => console.log(file))", hostsDir], { stdio: ["ignore", "pipe", "inherit"] });
  const socketPath = await new Promise((resolve) => child.stdout.once("data", (data) => resolve(String(data).trim())));
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(fs.existsSync(socketPath), true, "the killed process left its socket file");
  return socketPath;
}

// Waits until check() is true, for things that happen a moment after the call that causes them.
export async function eventually(check, message = "the condition") {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`${message} did not happen`);
}
