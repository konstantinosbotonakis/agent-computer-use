import crypto from "node:crypto";
import fs from "node:fs";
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

// Each native host listens on its own socket, named after its process id, because Chrome starts
// one host per profile. Agents find the hosts by listing HOSTS_DIR. BROKER_SOCKET is where earlier
// versions of the host listened.
export const HOSTS_DIR = path.join(STATE_DIR, "hosts");
export const BROKER_SOCKET = brokerSocketPath(STATE_DIR);
export const HOST_LAUNCHER = path.join(STATE_DIR, process.platform === "win32" ? "native-host.cmd" : "native-host.sh");

// Where the host with this process id listens: hosts/<pid>.sock, or on Windows a named pipe made
// from the broker's pipe name and the process id. A pipe is not a file, so on Windows the host
// also leaves hosts/<pid>.pipe, an empty marker that tells agents the pipe exists. They derive the
// pipe's name from the marker's name, so what the file holds is never used to choose where to connect.
export function hostSocketPath(stateDir, pid, platform = process.platform) {
  if (platform !== "win32") return path.join(stateDir, "hosts", `${pid}.sock`);
  return `${brokerSocketPath(stateDir, platform)}-${pid}`;
}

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

// The folder each Chromium-based browser keeps its profiles in, for the browsers that are installed.
// On macOS and Linux install registers the native host in each, and the profile names are read from
// them. On Windows install registers the host in the registry, and only the profile names come from
// these folders, which are under %LOCALAPPDATA%.
export function browserDataDirectories({
  home = os.homedir(),
  platform = process.platform,
  localAppData = process.env.LOCALAPPDATA,
} = {}) {
  const [root, directories] =
    platform === "win32"
      ? [
          localAppData ?? path.join(home, "AppData", "Local"),
          [
            "Google/Chrome/User Data",
            "Google/Chrome Beta/User Data",
            "Google/Chrome SxS/User Data",
            "Chromium/User Data",
            "BraveSoftware/Brave-Browser/User Data",
            "Microsoft/Edge/User Data",
          ],
        ]
      : platform === "darwin"
        ? [
            home,
            [
              "Library/Application Support/Google/Chrome",
              "Library/Application Support/Google/Chrome Beta",
              "Library/Application Support/Google/Chrome Canary",
              "Library/Application Support/Chromium",
              "Library/Application Support/BraveSoftware/Brave-Browser",
              "Library/Application Support/Microsoft Edge",
            ],
          ]
        : [home, [".config/google-chrome", ".config/google-chrome-beta", ".config/chromium", ".config/BraveSoftware/Brave-Browser", ".config/microsoft-edge"]];
  return directories.map((directory) => path.join(root, directory)).filter((directory) => fs.existsSync(directory));
}

// Quotes text for /bin/sh. Inside single quotes nothing is special except the quote itself.
export function shellQuote(text) {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

// The script Chrome runs to start the host. Chrome does not pass the environment install ran in
// on, so a folder chosen with AGENT_COMPUTER_USE_HOME is written into the launcher, and the host
// then uses the same folder as the agents do.
export function launcherScript({ nodePath, hostScript, home = "", platform = process.platform }) {
  if (platform === "win32") {
    // A batch file reads %...% as a variable, so a percent sign in a path is doubled. Quoting the
    // whole assignment keeps & and ^ in the folder name from meaning anything to cmd.
    const cmdText = (text) => text.replaceAll("%", "%%");
    const set = home ? `set "AGENT_COMPUTER_USE_HOME=${cmdText(home)}"\r\n` : "";
    return `@echo off\r\n${set}"${cmdText(nodePath)}" "${cmdText(hostScript)}" %*\r\n`;
  }
  const exported = home ? `export AGENT_COMPUTER_USE_HOME=${shellQuote(home)}\n` : "";
  return `#!/bin/sh\n${exported}exec ${shellQuote(nodePath)} ${shellQuote(hostScript)}\n`;
}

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
