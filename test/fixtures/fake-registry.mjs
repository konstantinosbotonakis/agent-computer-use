// Loaded with `node --import` so the CLI's reg.exe calls go to a JSON file named by
// ACU_TEST_REGISTRY instead of the real Windows registry.
//
// It patches the registry module of the script that node runs, which is not always this
// repository's: some tests install from a copy of the project in a temporary folder, and the copy
// imports its own src/windows-registry.mjs. The real path is used, as node's loader uses it for the
// script, so the fake and the script get the same module and not two copies of it.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const script = fs.realpathSync(process.argv[1]);
const { registry } = await import(pathToFileURL(path.join(path.dirname(path.dirname(script)), "src", "windows-registry.mjs")).href);

const file = process.env.ACU_TEST_REGISTRY;
const load = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {});
const fail = () => Promise.reject(Object.assign(new Error("ERROR: The system was unable to find the specified registry key or value."), { code: 1 }));

registry.run = async ([command, key, ...rest]) => {
  const keys = load();
  if (command === "add") {
    keys[key] = rest[rest.indexOf("/d") + 1];
    fs.writeFileSync(file, JSON.stringify(keys));
    return { stdout: "The operation completed successfully.\r\n", stderr: "" };
  }
  if (!(key in keys)) return fail();
  if (command === "query") return { stdout: `\r\n${key}\r\n    (Default)    REG_SZ    ${keys[key]}\r\n\r\n`, stderr: "" };
  if (command === "delete") {
    delete keys[key];
    fs.writeFileSync(file, JSON.stringify(keys));
    return { stdout: "The operation completed successfully.\r\n", stderr: "" };
  }
  throw new Error(`fake registry does not handle reg ${command}`);
};
