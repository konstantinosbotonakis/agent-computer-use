// Loaded with `node --import` so the CLI's reg.exe calls go to a JSON file named by
// ACU_TEST_REGISTRY instead of the real Windows registry.
import fs from "node:fs";
import { registry } from "../../src/windows-registry.mjs";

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
