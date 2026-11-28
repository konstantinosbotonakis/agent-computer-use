// The few registry operations install, uninstall and doctor need on Windows, done with reg.exe
// so there are no dependencies. Every call goes through registry.run, which tests replace so
// they never touch the real registry.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const registry = {
  run: (args) => execFileAsync("reg", args, { windowsHide: true }),
};

export async function setDefaultValue(key, value) {
  await registry.run(["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"]);
}

// Returns the key's default value, or null when the key or the value does not exist.
export async function readDefaultValue(key) {
  try {
    const { stdout } = await registry.run(["query", key, "/ve"]);
    // The "(Default)" label is translated, so match the type column instead.
    return stdout.match(/\sREG_SZ\s+(.*?)\r?$/m)?.[1] ?? null;
  } catch {
    return null;
  }
}

// Deletes the key. A key that does not exist is not an error.
export async function deleteKey(key) {
  try {
    await registry.run(["delete", key, "/f"]);
  } catch (error) {
    try {
      await registry.run(["query", key]);
    } catch {
      return; // The key is not there.
    }
    throw error;
  }
}
