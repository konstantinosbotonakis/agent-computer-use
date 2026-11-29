import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Fixed by the public key in extension/manifest.json.
export const EXTENSION_ID = "ihapafjdgdhggebaglklkgenffidmejp";
export const NATIVE_HOST_NAME = "com.agentcomputeruse.host";

export const STATE_DIR = process.env.AGENT_COMPUTER_USE_HOME ?? path.join(os.homedir(), ".agent-computer-use");
export const BROKER_SOCKET = path.join(STATE_DIR, "broker.sock");
export const HOST_LAUNCHER = path.join(STATE_DIR, "native-host.sh");
// install copies the host and the extension here, so they keep working after npx clears its
// cache or the package moves.
export const INSTALLED_HOST_DIR = path.join(STATE_DIR, "host");
export const INSTALLED_EXTENSION_DIR = path.join(STATE_DIR, "extension");

// Version managers keep each Node version in a folder named after it, and that folder goes away
// when the version is upgraded or removed. Homebrew's Cellar, nvm's versions and fnm's
// node-versions are examples. Their shims and symlinks, such as /opt/homebrew/bin/node, survive.
const VERSIONED_NODE_FOLDERS = [
  /[\\/]Cellar[\\/]/,
  /[\\/]\.nvm[\\/]versions[\\/]/,
  /[\\/]node-versions[\\/]/,
  /[\\/]fnm_multishells[\\/]/,
  /[\\/]\.nodenv[\\/]versions[\\/]/,
  /[\\/]\.asdf[\\/]installs[\\/]/,
  /[\\/]mise[\\/]installs[\\/]/,
  /[\\/]\.volta[\\/]tools[\\/]/,
];

function realPath(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

// The path to write into files that must keep working after the Node that runs install is
// upgraded. It is the first node on PATH that is the same program as the running one but is not
// in a versioned folder. When there is none, it is the running node's own path.
export function stableNodePath({ pathEnv = process.env.PATH ?? "", execPath = process.execPath } = {}) {
  const running = realPath(execPath);
  for (const directory of pathEnv.split(path.delimiter)) {
    const candidate = path.join(directory, "node");
    if (!running || !path.isAbsolute(directory) || VERSIONED_NODE_FOLDERS.some((folder) => folder.test(candidate))) continue;
    if (realPath(candidate) !== running) continue;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not runnable, so look further.
    }
  }
  return execPath;
}
