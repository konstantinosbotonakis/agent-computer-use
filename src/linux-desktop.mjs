import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export function linuxDesktopEnabled(session, env = process.env) {
  return session ? !["0", "false"].includes(env.AGENT_COMPUTER_USE_DESKTOP) : env.AGENT_COMPUTER_USE_DESKTOP === "1";
}

// A desktop app may outlive the agent. Pass only the settings used by the desktop session.
const desktopKeys = [
  "HOME", "USER", "LOGNAME", "DISPLAY", "XAUTHORITY", "XAUTHLOCALHOSTNAME", "DBUS_SESSION_BUS_ADDRESS",
  "AT_SPI_BUS_ADDRESS", "GTK_MODULES", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_DATA_DIRS",
  "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES",
  "LC_TIME", "LC_NUMERIC", "LC_MONETARY", "LC_COLLATE",
];

export function desktopEnvironment(source) {
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" };
  for (const key of desktopKeys) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

export async function linuxDesktop(session, op, args = {}) {
  // Read the active display on every call. After recovery the X server may get a new number.
  let source = process.env;
  if (session) {
    const file = path.join(session.runtime, "display.json");
    if (!fs.existsSync(file)) throw new Error("Linux display unavailable. Check browser status for this session.");
    source = JSON.parse(fs.readFileSync(file, "utf8"));
  }
  if (!source.DISPLAY || source.XDG_SESSION_TYPE === "wayland" || source.WAYLAND_DISPLAY) {
    throw new Error("Desktop tools need an X11 session. Use --server for a private virtual display.");
  }
  const env = desktopEnvironment(source);
  const helper = fileURLToPath(new URL("./linux-desktop.py", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = execFile("/usr/bin/python3", ["-I", helper, op], { env, timeout: 30000, maxBuffer: 24 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout.trim());
    });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify(args));
  });
}

export function registerLinuxDesktop(tool, session) {
  const app = z.string().trim().min(1).describe("Exact app name or PID from desktop_apps.");
  const ref = z.string().describe("Reference from the latest desktop_snapshot.");
  const run = (op) => (args) => linuxDesktop(session, op, args);
  tool("desktop_status", "Check the Linux X11 display, accessibility bus and screen saver.", {}, run("status"));
  tool("desktop_apps", "List accessible Linux applications and their window titles and PIDs.", {}, run("apps"));
  tool("desktop_open", "Launch an installed desktop app by name or desktop ID, or open a file or HTTP(S) URL.", {
    app: app.optional(), url: z.string().optional(),
  }, run("open"));
  tool("desktop_focus", "Activate the Linux application's visible X11 window. Changes keyboard focus.", { app }, run("focus"));
  tool("desktop_snapshot", "Read accessible controls, labels, text and action names. Refresh after changes.", {
    app, menus: z.boolean().optional(),
  }, run("snapshot"));
  tool("desktop_action", "Invoke an AT-SPI action by name. Defaults to the control's first action.", {
    app, ref, action: z.string().optional(),
  }, run("action"));
  tool("desktop_set_value", "Replace the contents of an editable AT-SPI text control.", { app, ref, value: z.string() }, run("set_value"));
  tool("desktop_menu", "Choose a Linux application menu item by its exact label path.", { app, path: z.array(z.string()).min(1) }, run("menu"));
  tool("desktop_type", "Type text in the focused Linux window. Use desktop_focus first.", { app, text: z.string().max(4000) }, run("type"));
  tool("desktop_press_key", "Send a shortcut such as Control+s or Enter to the focused Linux window.", { app, key: z.string() }, run("press_key"));
  tool("desktop_click", "Click at pixel coordinates relative to the focused app window. Moves the X11 pointer.", {
    app, x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
  }, run("click"));
  tool("desktop_keep_awake", "Disable X11 screen blanking or restore the display's default timer. Does not inhibit system suspend.", {
    on: z.boolean(),
  }, run("keep_awake"));
  tool("desktop_screenshot", "Capture the visible X11 screen or the app window's screen area, including any overlapping windows.", {
    app: app.optional(),
  }, async (args) => ({ content: [{ type: "image", mimeType: "image/png", data: await linuxDesktop(session, "screenshot", args) }] }));
}
