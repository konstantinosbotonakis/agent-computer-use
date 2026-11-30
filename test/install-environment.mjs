// What a test needs to run `install` in a folder of its own, with one browser installed, on any
// system. On Windows the registry is replaced by a fake kept in a file (fixtures/fake-registry.mjs),
// so a test never writes to the real one.
import fs from "node:fs";
import path from "node:path";

const FAKE_REGISTRY = new URL("./fixtures/fake-registry.mjs", import.meta.url).href;

export function installEnvironment(home, extraEnv = {}) {
  const windows = process.platform === "win32";
  const localAppData = path.join(home, "AppData", "Local");
  fs.mkdirSync(
    windows ? path.join(localAppData, "Google", "Chrome", "User Data") : path.join(home, process.platform === "darwin" ? "Library/Application Support/Google/Chrome" : ".config/google-chrome"),
    { recursive: true },
  );
  return {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: localAppData,
      AGENT_COMPUTER_USE_HOME: path.join(home, ".agent-computer-use"),
      ACU_TEST_REGISTRY: path.join(home, "registry.json"),
      ...extraEnv,
    },
    // The arguments for node: the script and its own arguments, with the fake registry loaded first on Windows.
    nodeArgs: (...args) => (windows ? ["--import", FAKE_REGISTRY, ...args] : args),
  };
}
