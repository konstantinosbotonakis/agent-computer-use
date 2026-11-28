import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

// Fixed by the public key in extension/manifest.json.
export const EXTENSION_ID = "ihapafjdgdhggebaglklkgenffidmejp";
export const NATIVE_HOST_NAME = "com.agentcomputeruse.host";

export const STATE_DIR = process.env.AGENT_COMPUTER_USE_HOME ?? path.join(os.homedir(), ".agent-computer-use");

// On Windows, Node listens on named pipes rather than socket files. Pipe names are shared by
// the whole machine, so the name carries a hash of the user and the state folder.
export function brokerSocketPath(stateDir, platform = process.platform) {
  if (platform !== "win32") return path.join(stateDir, "broker.sock");
  const hash = crypto.createHash("sha256").update(`${os.userInfo().username}\0${stateDir}`).digest("hex").slice(0, 16);
  return String.raw`\\.\pipe\agent-computer-use-` + hash;
}

export const BROKER_SOCKET = brokerSocketPath(STATE_DIR);
export const HOST_LAUNCHER = path.join(STATE_DIR, process.platform === "win32" ? "native-host.cmd" : "native-host.sh");
// install copies the host and the extension here, so they keep working after npx clears its
// cache or the package moves.
export const INSTALLED_HOST_DIR = path.join(STATE_DIR, "host");
export const INSTALLED_EXTENSION_DIR = path.join(STATE_DIR, "extension");
