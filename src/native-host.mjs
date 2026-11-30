// Chrome starts this process when the Agent Computer Use extension connects to it, one per
// browser profile. It bridges the extension, which speaks native messaging on stdin and stdout,
// and local agents, which send JSON lines over a Unix socket that only the current user can open
// (a named pipe on Windows). Each host has its own socket, hosts/<process id>.sock, so profiles do
// not overwrite each other. On Windows a host's pipe is named for its process id too, and the host
// leaves hosts/<process id>.pipe beside it, because agents find hosts by listing that folder.
//
// Agent to extension: { id, op, params } gains an "agent" field naming the socket it came from.
// Extension to agent: responses { agent, id, result | error } and events { agent, event, params }
// go back to that socket without the "agent" field.
//
// The extension can also send { op: "host.ping" }, which the host answers itself with
// { op: "host.pong", buildId }, so the extension's popup can say whether the host is there, and the
// extension can tell when an install has replaced its files.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLineReader, createMessageReader, encodeMessage } from "./native-messaging.mjs";
import { HOSTS_DIR, hostSocketPath, STATE_DIR } from "./paths.mjs";

// Chrome closes its connection to a native host that sends it a message of more than 1 MB, which
// would end every agent's session at once. A request that would not fit is refused instead.
const MAX_MESSAGE_BYTES = 1_000_000;
// A line that has not ended after this much is not a request, so the connection is dropped.
const MAX_LINE_LENGTH = 8 * 1024 * 1024;

function readBuildId() {
  try {
    return fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "build-id.txt"), "utf8").trim();
  } catch {
    return ""; // Not run from an install, or an install is in the middle of writing it.
  }
}

const agentSockets = new Map(); // agent id -> socket
let nextAgentId = 1;

function sendToExtension(message) {
  process.stdout.write(encodeMessage(message));
}

function sendToAgent(agentId, message) {
  const socket = agentSockets.get(agentId);
  if (socket && !socket.destroyed) socket.write(JSON.stringify(message) + "\n");
}

process.stdin.on(
  "data",
  createMessageReader((message) => {
    // The extension asks whether the host is there, so its popup can say it is connected. The
    // answer carries the build id that install left next to this file, read each time so that it
    // is the latest install's even when this process started earlier. The extension reloads itself
    // when it is not the same as its own.
    if (message.op === "host.ping") {
      sendToExtension({ op: "host.pong", buildId: readBuildId() });
      return;
    }
    const { agent, ...rest } = message;
    sendToAgent(agent, rest);
  }),
);
// Chrome closes stdin when the extension disconnects or Chrome quits.
process.stdin.on("end", () => process.exit(0));

function handleAgentLine(agentId, line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    sendToAgent(agentId, { error: "The message is not valid JSON." });
    return;
  }
  // Operations in these namespaces are the host's and the extension's own: an agent that sent
  // host.pong, say, would be pretending to be the host.
  if (/^(host|agent)\./.test(String(message?.op))) {
    sendToAgent(agentId, { id: message.id, error: `The operation ${message.op} is not one that agents can use.` });
    return;
  }
  const forwarded = { ...message, agent: agentId };
  const size = Buffer.byteLength(JSON.stringify(forwarded));
  if (size > MAX_MESSAGE_BYTES) {
    sendToAgent(agentId, { id: message?.id, error: `request too large (${size} bytes, and the limit is ${MAX_MESSAGE_BYTES})` });
    return;
  }
  sendToExtension(forwarded);
}

function acceptAgent(socket) {
  const agentId = nextAgentId++;
  agentSockets.set(agentId, socket);
  socket.setEncoding("utf8");
  socket.on(
    "data",
    createLineReader(
      (line) => {
        if (line.trim()) handleAgentLine(agentId, line.trim());
      },
      { maxLength: MAX_LINE_LENGTH, onOverflow: () => socket.destroy() },
    ),
  );
  socket.on("close", () => {
    agentSockets.delete(agentId);
    sendToExtension({ agent: agentId, op: "agent.disconnected" });
  });
  socket.on("error", () => socket.destroy());
}

fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
const WINDOWS = process.platform === "win32";
// Windows ignores file modes, so there is nothing to restrict there.
for (const directory of [STATE_DIR, HOSTS_DIR]) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!WINDOWS) fs.chmodSync(directory, 0o700);
}
// macOS limits a socket path to 104 bytes, so the name is only the process id.
const socketPath = hostSocketPath(STATE_DIR, process.pid);
// What agents look for in HOSTS_DIR: the socket itself, or on Windows a marker for the pipe, which
// is not a file.
const hostFile = WINDOWS ? path.join(HOSTS_DIR, `${process.pid}.pipe`) : socketPath;
// The socket is made under another name and renamed when the server is listening. A socket file
// exists from the moment it is bound, a little before connections are accepted, and an agent that
// found the file in that gap would be refused. A pipe appears only when it is listening, and its
// marker is written after that.
const buildPath = WINDOWS ? socketPath : `${socketPath}.tmp`;
// A file with this name is left over from a host that died and whose process id was reused.
fs.rmSync(hostFile, { force: true });
if (!WINDOWS) fs.rmSync(buildPath, { force: true });
const server = net.createServer(acceptAgent);
server.on("error", (error) => {
  process.stderr.write(`Agent Computer Use host cannot listen on ${buildPath}: ${error.message}\n`);
  process.exit(1);
});
// Agents find a host by its file in HOSTS_DIR, so remove it when the host stops. This is set up
// before the socket exists, so a host that is told to stop the moment its socket appears still
// removes it. A pipe goes away with the process, so there is only the marker to remove.
process.on("exit", () => {
  try {
    fs.rmSync(hostFile, { force: true });
    if (!WINDOWS) fs.rmSync(buildPath, { force: true });
  } catch {
    // The host is stopping, and a file it cannot remove is left for an agent to find stale and delete.
  }
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => process.exit(0));

if (WINDOWS) {
  // The pipe's name carries this process id, so another host cannot hold it, and nothing needs
  // retrying.
  server.listen(buildPath, () => fs.writeFileSync(hostFile, ""));
} else {
  // The socket is made owner-only from the start (a umask that clears group and other), so there is no
  // moment between creating it and the chmod when it could be opened by someone else.
  const previousMask = process.umask(0o177);
  server.listen(buildPath, () => {
    fs.chmodSync(buildPath, 0o600);
    fs.renameSync(buildPath, socketPath);
  });
  process.umask(previousMask);
}
