import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TEMP_ROOT } from "./temp-root.mjs";

// These tests put fake swiftc, open and launchctl programs first on PATH, and a fake desktop
// helper that swiftc "compiles", so they run anywhere and never touch the real Mac or its apps.
const root = fs.mkdtempSync(path.join(TEMP_ROOT, "acu-desktop-"));
const shims = path.join(root, "shims");
fs.mkdirSync(shims);
process.env.AGENT_COMPUTER_USE_HOME = path.join(root, "state");
process.env.SHIM_DIR = shims;
process.env.PATH = `${shims}:${process.env.PATH}`;
process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));

function shim(name, body) {
  fs.writeFileSync(path.join(shims, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

const log = (name) => {
  const file = path.join(shims, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
};
const reset = () => {
  for (const name of fs.readdirSync(shims)) if (name.endsWith(".log") || ["awake", "compile-fails", "open-rejects-bundle-ids"].includes(name)) fs.rmSync(path.join(shims, name));
};

// swiftc: writes the file named after -o. The file is a fake helper that logs what it is given,
// and answers like the real one. A slow compile lets several callers overlap.
shim(
  "swiftc",
  `while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done
if [ -e "$SHIM_DIR/compile-fails" ]; then echo "swiftc exploded" >&2; exit 1; fi
echo "$out" >> "$SHIM_DIR/swiftc.log"
sleep 0.3
cat > "$out" <<'FAKE'
#!/bin/sh
command="$1"
input=$(cat)
printf '%s\\t%s\\n' "$command" "$input" >> "$SHIM_DIR/helper.log"
case "$command" in
  find_app) echo '{"result":{"path":"/Applications/Fake.app","pid":123}}' ;;
  status) echo '{"result":{"screenLocked":false,"screenRecording":false,"accessibility":true}}' ;;
  *) case "$input" in *explode*) echo "boom" >&2; exit 1 ;; esac; echo '{"result":"ok"}' ;;
esac
FAKE
chmod +x "$out"`,
);

// open: logs its arguments. It fails for -b when asked to, as it does for an unknown bundle id.
shim(
  "open",
  `echo "$*" >> "$SHIM_DIR/open.log"
if [ -e "$SHIM_DIR/open-rejects-bundle-ids" ]; then case " $* " in *" -b "*) echo "Unable to find application with identifier" >&2; exit 1 ;; esac; fi
exit 0`,
);

// launchctl: a job that is removed a moment after remove returns, as launchd does, and that
// cannot be submitted again while it is still listed.
shim(
  "launchctl",
  `echo "$*" >> "$SHIM_DIR/launchctl.log"
state="$SHIM_DIR/awake"
case "$1" in
  list) [ -e "$state" ] ;;
  remove) ( sleep 0.4; rm -f "$state" ) >/dev/null 2>&1 & ;;
  submit) if [ -e "$state" ]; then echo "Job already exists" >&2; exit 1; fi; touch "$state" ;;
esac`,
);

// The desktop tools are macOS only, and these tests fake swiftc, open and launchctl with shell
// scripts, which Windows cannot run.
const unixOnly = { skip: process.platform === "win32" };

const desktop = await import("../src/desktop.mjs");
const { Desktop } = desktop;

test("the helper source is found when the checkout path has a space in it", unixOnly, async (t) => {
  const copy = fs.mkdtempSync(path.join(TEMP_ROOT, "acu path with spaces "));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  fs.cpSync(fileURLToPath(new URL("../src", import.meta.url)), path.join(copy, "src"), { recursive: true });
  const moved = await import(pathToFileURL(path.join(copy, "src", "desktop.mjs")).href);
  assert.equal(moved.HELPER_SOURCE, path.join(fs.realpathSync(copy), "src", "desktop-helper.swift"));
  assert.equal(fs.existsSync(moved.HELPER_SOURCE), true);
  assert.equal(fs.existsSync(desktop.HELPER_SOURCE), true);
});

test("agents starting at once compile the helper once, into a folder of their own", unixOnly, async () => {
  reset();
  const paths = await Promise.all([desktop.ensureHelper(), desktop.ensureHelper(), desktop.ensureHelper()]);
  assert.equal(new Set(paths).size, 1);
  assert.equal(fs.existsSync(paths[0]), true);
  const compiled = log("swiftc.log");
  assert.equal(compiled.length, 1, "one compile");
  assert.notEqual(compiled[0], paths[0], "built somewhere else, then renamed into place");
  assert.match(path.basename(path.dirname(compiled[0])), /^\.build-/);
  assert.deepEqual(
    fs.readdirSync(path.dirname(paths[0])).filter((name) => name.startsWith(".build-")),
    [],
    "the build folder is removed",
  );
  await desktop.ensureHelper();
  assert.equal(log("swiftc.log").length, 1, "an existing helper is not compiled again");
});

test("a failed compile is reported, cleaned up, and tried again on the next call", unixOnly, async () => {
  reset();
  const helper = await desktop.ensureHelper();
  fs.rmSync(helper);
  fs.writeFileSync(path.join(shims, "compile-fails"), "");
  await assert.rejects(desktop.ensureHelper(), /Could not compile the desktop helper.*swiftc exploded/s);
  assert.deepEqual(
    fs.readdirSync(path.dirname(helper)).filter((name) => name.startsWith(".build-")),
    [],
  );
  fs.rmSync(path.join(shims, "compile-fails"));
  assert.equal(await desktop.ensureHelper(), helper);
});

test("desktop_open and desktop_focus refuse values that start with a dash, without running open", unixOnly, async () => {
  reset();
  const mac = new Desktop();
  await assert.rejects(mac.open({ app: "-a" }), /cannot start with "-"/);
  await assert.rejects(mac.open({ app: "--args", url: "https://example.com" }), /cannot start with "-"/);
  await assert.rejects(mac.open({ url: "-W" }), /cannot start with "-"/);
  await assert.rejects(mac.open({ app: "Finder", url: "--reveal" }), /cannot start with "-"/);
  await assert.rejects(mac.focus({ app: "-n" }), /cannot start with "-"/);
  assert.deepEqual(log("open.log"), []);
});

test("desktop_open ends open's options before the address, so an address is never an option", unixOnly, async () => {
  reset();
  const mac = new Desktop();
  await mac.open({ app: "Finder", url: "/tmp/notes.txt" });
  await mac.open({ url: "https://example.com" });
  await mac.open({ app: "Safari" });
  assert.deepEqual(log("open.log"), ["-g -a Finder -- /tmp/notes.txt", "-g -- https://example.com", "-g -a Safari"]);
});

test("a name with one dot is an app name, and a reverse-DNS name is a bundle id that falls back to a name", unixOnly, async () => {
  reset();
  const mac = new Desktop();
  await mac.open({ app: "Node.js" });
  await mac.open({ app: "com.apple.TextEdit" });
  fs.writeFileSync(path.join(shims, "open-rejects-bundle-ids"), "");
  await mac.open({ app: "com.example.Odd.Name" });
  await mac.focus({ app: "Visual-Studio.Code.Beta" });
  assert.deepEqual(log("open.log"), [
    "-g -a Node.js",
    "-g -b com.apple.TextEdit",
    "-g -b com.example.Odd.Name",
    "-g -a com.example.Odd.Name",
    "-b Visual-Studio.Code.Beta",
    "-a Visual-Studio.Code.Beta",
  ]);
});

test("a process id is turned into the app's path by the helper", unixOnly, async () => {
  reset();
  await new Desktop().open({ app: "123" });
  assert.deepEqual(log("open.log"), ["-g -a /Applications/Fake.app"]);
  assert.match(log("helper.log")[0], /^find_app\t\{"app":"123"\}$/);
});

test("typed text goes to the helper on stdin, never on its command line, and never comes back in an error", unixOnly, async () => {
  reset();
  const mac = new Desktop();
  const secret = "correct-horse-battery-staple";
  await mac.type({ app: "TextEdit", text: secret });
  await mac.setValue({ app: "TextEdit", ref: "w0.1", value: secret });
  const [typed, set] = log("helper.log");
  assert.equal(typed, `type\t${JSON.stringify({ app: "TextEdit", text: secret })}`, "the command is the only thing on the command line");
  assert.match(set, /^set_value\t/);

  // Node quotes the command line in its own errors, so check the text cannot get there.
  await assert.rejects(
    mac.type({ app: "explode", text: secret }),
    (error) => {
      assert.match(error.message, /The desktop helper failed: boom/);
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
});

test("the time allowed for typing grows with the length of the text", unixOnly, () => {
  assert.equal(desktop.typeTimeoutMs(""), 60_000);
  assert.ok(desktop.typeTimeoutMs("x".repeat(1000)) > desktop.typeTimeoutMs("x".repeat(10)));
  assert.ok(desktop.typeTimeoutMs("x".repeat(10_000)) >= 60_000 + 10_000 * 10, "at least ten milliseconds a character");
});

test("desktop_screenshot says so when Screen Recording has not been allowed", unixOnly, async () => {
  reset();
  await assert.rejects(new Desktop().screenshot({}), /Screen Recording.*System Settings/s);
});

test("turning keep-awake on twice waits for launchd to forget the job before submitting it again", unixOnly, async () => {
  reset();
  const mac = new Desktop();
  assert.match(await mac.keepAwake({ on: true }), /Keep-awake is on/);
  assert.match(await mac.keepAwake({ on: true }), /Keep-awake is on/, "submit would fail with 'already exists' if it did not wait");
  const calls = log("launchctl.log").map((line) => line.split(" ")[0]);
  assert.deepEqual(calls.filter((call) => call !== "list"), ["submit", "remove", "submit"]);
  assert.match(await mac.keepAwake({ on: false }), /Keep-awake is off/);
  assert.equal(fs.existsSync(path.join(shims, "awake")), false);
});

test("stopKeepAwake removes the job, and does not mind when there is none", unixOnly, async () => {
  reset();
  await desktop.stopKeepAwake();
  assert.deepEqual(log("launchctl.log"), [`remove ${desktop.KEEP_AWAKE_LABEL}`]);
});
