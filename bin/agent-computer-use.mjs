#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Desktop, ensureHelper, stopKeepAwake } from "../src/desktop.mjs";
import { describeHost, discoverHosts } from "../src/hosts.mjs";
import {
  EXTENSION_ID,
  HOST_LAUNCHER,
  INSTALLED_EXTENSION_DIR,
  INSTALLED_HOST_DIR,
  launcherScript,
  NATIVE_HOST_NAME,
  stableNodePath,
  STATE_DIR,
} from "../src/paths.mjs";
import { deleteKey, readDefaultValue, setDefaultValue } from "../src/windows-registry.mjs";

const IS_WINDOWS = process.platform === "win32";
const PROJECT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXTENSION_DIR = path.join(PROJECT_DIR, "extension");
const HOST_FILES = ["native-host.mjs", "native-messaging.mjs", "paths.mjs"];
const CLI_SCRIPT = fileURLToPath(import.meta.url);
const PACKAGE = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, "package.json"), "utf8"));
const RUNS_FROM_NPM = PROJECT_DIR.split(path.sep).includes("node_modules");

// Folders where Chromium-based browsers look for native messaging host manifests.
function nativeHostDirectories() {
  const home = os.homedir();
  const browserDirectories =
    process.platform === "darwin"
      ? [
          "Library/Application Support/Google/Chrome",
          "Library/Application Support/Google/Chrome Beta",
          "Library/Application Support/Google/Chrome Canary",
          "Library/Application Support/Chromium",
          "Library/Application Support/BraveSoftware/Brave-Browser",
          "Library/Application Support/Microsoft Edge",
        ]
      : [".config/google-chrome", ".config/google-chrome-beta", ".config/chromium", ".config/BraveSoftware/Brave-Browser", ".config/microsoft-edge"];
  return browserDirectories
    .map((directory) => path.join(home, directory))
    .filter((directory) => fs.existsSync(directory))
    .map((directory) => path.join(directory, "NativeMessagingHosts"));
}

// On Windows, browsers find native hosts through a registry key whose default value is the
// manifest path. One manifest in STATE_DIR serves every browser. A browser counts as installed
// when its user data folder exists.
const WINDOWS_MANIFEST = path.join(STATE_DIR, `${NATIVE_HOST_NAME}.json`);
const WINDOWS_BROWSERS = [
  { name: "Chrome", userData: "Google/Chrome/User Data", key: "Software\\Google\\Chrome" },
  { name: "Chromium", userData: "Chromium/User Data", key: "Software\\Chromium" },
  { name: "Edge", userData: "Microsoft/Edge/User Data", key: "Software\\Microsoft\\Edge" },
  { name: "Brave", userData: "BraveSoftware/Brave-Browser/User Data", key: "Software\\BraveSoftware\\Brave-Browser" },
].map((browser) => ({ ...browser, key: `HKCU\\${browser.key}\\NativeMessagingHosts\\${NATIVE_HOST_NAME}` }));

function installedWindowsBrowsers() {
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return WINDOWS_BROWSERS.filter((browser) => fs.existsSync(path.join(localAppData, browser.userData)));
}

function hostManifest(manifestPath, extraIds) {
  return {
    name: NATIVE_HOST_NAME,
    description: "Agent Computer Use bridge between local coding agents and the browser extension",
    path: HOST_LAUNCHER,
    type: "stdio",
    allowed_origins: allowedOrigins(manifestPath, extraIds),
  };
}

// The unpacked extension always has EXTENSION_ID. A Chrome Web Store install has the ID the
// store assigned, passed with --extension-id. IDs allowed by an earlier install are kept.
function allowedOrigins(manifestPath, extraIds) {
  const origins = new Set([`chrome-extension://${EXTENSION_ID}/`]);
  if (fs.existsSync(manifestPath)) {
    for (const origin of JSON.parse(fs.readFileSync(manifestPath, "utf8")).allowed_origins ?? []) origins.add(origin);
  }
  for (const id of extraIds) {
    if (!/^[a-p]{32}$/.test(id)) throw new Error(`"${id}" is not a Chrome extension ID.`);
    origins.add(`chrome-extension://${id}/`);
  }
  return [...origins];
}

async function install(extraIds) {
  if (process.platform !== "darwin" && process.platform !== "linux" && !IS_WINDOWS) {
    throw new Error("Agent Computer Use supports macOS, Linux and Windows.");
  }
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

  // The host only uses Node built-ins, so a copy of its three files runs anywhere.
  fs.rmSync(INSTALLED_HOST_DIR, { recursive: true, force: true });
  fs.mkdirSync(INSTALLED_HOST_DIR, { recursive: true });
  for (const file of HOST_FILES) fs.copyFileSync(path.join(PROJECT_DIR, "src", file), path.join(INSTALLED_HOST_DIR, file));
  fs.rmSync(INSTALLED_EXTENSION_DIR, { recursive: true, force: true });
  fs.cpSync(EXTENSION_DIR, INSTALLED_EXTENSION_DIR, { recursive: true, filter: (source) => !source.endsWith(".DS_Store") });

  // Chrome starts native hosts with a minimal environment, so the launcher names node by its full
  // path. Homebrew's own folder for the running version is gone after the next brew upgrade, so
  // the path is the stable one, such as /opt/homebrew/bin/node, when there is one.
  const nodePath = stableNodePath();
  const hostScript = path.join(INSTALLED_HOST_DIR, "native-host.mjs");
  // Chrome does not pass the install's environment on, so a folder chosen with AGENT_COMPUTER_USE_HOME
  // is written into the launcher, and the host uses the same folder as the agents do.
  fs.writeFileSync(HOST_LAUNCHER, launcherScript({ nodePath, hostScript, home: process.env.AGENT_COMPUTER_USE_HOME }), { mode: 0o755 });
  if (IS_WINDOWS) {
    const browsers = installedWindowsBrowsers();
    if (browsers.length === 0) throw new Error("No Chrome, Chromium, Brave or Edge profile folder was found.");
    fs.writeFileSync(WINDOWS_MANIFEST, JSON.stringify(hostManifest(WINDOWS_MANIFEST, extraIds), null, 2) + "\n");
    for (const browser of browsers) {
      await setDefaultValue(browser.key, WINDOWS_MANIFEST);
      console.log(`Registered the native host for ${browser.name} (${browser.key})`);
    }
  } else {
    const directories = nativeHostDirectories();
    if (directories.length === 0) throw new Error("No Chrome, Chromium, Brave or Edge profile folder was found.");
    for (const directory of directories) {
      const manifestPath = path.join(directory, `${NATIVE_HOST_NAME}.json`);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(manifestPath, JSON.stringify(hostManifest(manifestPath, extraIds), null, 2) + "\n");
      console.log(`Registered the native host for ${path.dirname(directory)}`);
    }
  }
  if (process.platform === "darwin") {
    try {
      await ensureHelper();
      console.log("Built the macOS desktop helper");
    } catch (error) {
      console.log(`Skipped the macOS desktop tools: ${error.message}`);
    }
  }
  // On Windows npx is a .cmd script, which agents can only start through cmd.
  const mcpCommand = RUNS_FROM_NPM
    ? IS_WINDOWS
      ? `command: cmd\n   args:    ["/c", "npx", "-y", "${PACKAGE.name}@${PACKAGE.version}", "mcp"]`
      : `command: npx\n   args:    ["-y", "${PACKAGE.name}@${PACKAGE.version}", "mcp"]`
    : IS_WINDOWS
      ? `command: ${nodePath}\n   args:    [${JSON.stringify(CLI_SCRIPT)}, "mcp"]`
      : `command: ${nodePath}\n   args:    ["${CLI_SCRIPT}", "mcp"]`;
  console.log(`
Next steps:
1. Open chrome://extensions, turn on Developer mode, click "Load unpacked" and choose:
   ${INSTALLED_EXTENSION_DIR}
   (If the extension was already loaded, click its reload button instead.)
2. Add this MCP server to your agent:
   ${mcpCommand}
3. Check the setup: ${RUNS_FROM_NPM ? `npx ${PACKAGE.name}@${PACKAGE.version} doctor` : `node ${CLI_SCRIPT} doctor`}`);
}

async function uninstall() {
  // Keep-awake is a launchd job that outlives the agent, so uninstalling has to stop it.
  if (process.platform === "darwin") await stopKeepAwake();
  if (IS_WINDOWS) {
    // Every browser's key, in case a browser was removed since install.
    for (const browser of WINDOWS_BROWSERS) await deleteKey(browser.key);
    fs.rmSync(WINDOWS_MANIFEST, { force: true });
  } else {
    for (const directory of nativeHostDirectories()) {
      fs.rmSync(path.join(directory, `${NATIVE_HOST_NAME}.json`), { force: true });
    }
  }
  fs.rmSync(HOST_LAUNCHER, { force: true });
  fs.rmSync(INSTALLED_HOST_DIR, { recursive: true, force: true });
  fs.rmSync(INSTALLED_EXTENSION_DIR, { recursive: true, force: true });
  fs.rmSync(path.join(STATE_DIR, "desktop"), { recursive: true, force: true });
  console.log("Removed the native host registration. Remove the extension at chrome://extensions.");
}

async function doctor() {
  let healthy = true;
  const report = (ok, message) => {
    healthy &&= ok;
    console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  };
  const note = (level, message) => console.log(`${level} ${message}`);
  if (IS_WINDOWS) {
    const registered = [];
    for (const browser of WINDOWS_BROWSERS) {
      if ((await readDefaultValue(browser.key)) === WINDOWS_MANIFEST) registered.push(browser.name);
    }
    const ok = registered.length > 0 && fs.existsSync(WINDOWS_MANIFEST);
    report(ok, ok ? `native host registered for ${registered.length} browser(s): ${registered.join(", ")}` : "native host not registered: run agent-computer-use install");
  } else {
    const manifests = nativeHostDirectories().filter((directory) => fs.existsSync(path.join(directory, `${NATIVE_HOST_NAME}.json`)));
    report(manifests.length > 0, manifests.length ? `native host registered for ${manifests.length} browser(s)` : "native host not registered: run agent-computer-use install");
  }
  report(fs.existsSync(HOST_LAUNCHER), fs.existsSync(HOST_LAUNCHER) ? `host launcher at ${HOST_LAUNCHER}` : "host launcher missing: run agent-computer-use install");
  // The extension in every connected profile answers, so each one is checked on its own.
  const hosts = await discoverHosts({ timeoutMs: 5000 });
  if (hosts.length === 0) {
    report(false, "extension not reachable. Check that Chrome is running and the extension is loaded and enabled.");
  }
  for (const host of hosts) {
    const lastUsed = host.lastFocusedAt ? `last used ${new Date(host.lastFocusedAt).toLocaleString()}` : "not used since the extension started";
    report(true, `extension ${host.version} answered for ${describeHost(host)} (${lastUsed})`);
    report(
      host.version === PACKAGE.version,
      host.version === PACKAGE.version
        ? `extension and package are both version ${host.version}`
        : `extension ${host.version} differs from package ${PACKAGE.version}: run install again, then reload the extension`,
    );
  }
  if (hosts.length > 1) {
    note("info", "several profiles are connected: agents use the one you used last, or the one named in AGENT_COMPUTER_USE_PROFILE");
  }
  // Desktop control is optional, so these lines never make doctor fail.
  if (process.platform === "darwin") {
    try {
      const status = JSON.parse(await new Desktop().status());
      note("info", "desktop helper built");
      // Permissions belong to the app that starts the process, so this checks the terminal running doctor.
      note(
        status.accessibility ? "info" : "warn",
        status.accessibility
          ? "Accessibility allowed for this terminal"
          : "Accessibility not allowed for this terminal: to use the Mac app tools, allow the app that runs your agent in System Settings > Privacy & Security > Accessibility",
      );
    } catch (error) {
      note("warn", `Mac app tools unavailable: ${error.message}`);
    }
  }
  process.exitCode = healthy ? 0 : 1;
}

const [command = "help", ...options] = process.argv.slice(2);
if (command === "install") {
  const extraIds = options.flatMap((option, index) => (option === "--extension-id" ? [options[index + 1]] : []));
  await install(extraIds);
}
else if (command === "uninstall") await uninstall();
else if (command === "doctor") await doctor();
else if (command === "mcp") await (await import("../src/mcp-server.mjs")).startMcpServer();
else console.log("Usage: agent-computer-use <install [--extension-id <id>] | uninstall | doctor | mcp>");
