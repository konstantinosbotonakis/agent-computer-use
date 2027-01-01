import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function sessionName(command, options) {
  if (options.some((arg) => arg.startsWith("--session=") || arg.startsWith("--server="))) {
    throw new Error("Use --server or --session <name> with a space before the name.");
  }
  const index = options.indexOf("--session");
  if (index < 0) return command === "browser" || options.includes("--server") ? "default" : null;
  const name = options[index + 1];
  if (!name || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(name) || options.lastIndexOf("--session") !== index) {
    throw new Error("Give one --session name (1-32 lowercase letters, digits or hyphens, starting with a letter or digit).");
  }
  return name;
}

export function serverUnit(name, browser) {
  const home = `%h/.agent-computer-use/servers/${name}`;
  const runtime = `%t/acu-${name}`;
  // Start clean before D-Bus itself launches. Otherwise services it activates and
  // desktop apps can inherit the login session's AT_SPI_BUS_ADDRESS or display.
  const environment = [
    "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8", "USER=%u", "LOGNAME=%u",
    "QT_ACCESSIBILITY=1",
    `HOME=${home}`, `XDG_CONFIG_HOME=${home}/config`, `XDG_RUNTIME_DIR=${runtime}`, `RUNTIME_DIRECTORY=${runtime}`,
  ].join(" ");
  return `[Unit]
Description=Agent Computer Use desktop (${name})
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
WorkingDirectory=${home}
RuntimeDirectory=acu-${name}
RuntimeDirectoryMode=0700
UMask=0077
ExecStart=/usr/bin/env -i ${environment} /usr/bin/dbus-run-session -- /usr/bin/python3 -I server.py ${browser}
Restart=always
RestartSec=3
TimeoutStopSec=15

[Install]
WantedBy=default.target
`;
}

const packages = "tigervnc-standalone-server x11-xserver-utils x11-utils openbox xdotool at-spi2-core python3-pyatspi python3-gi gir1.2-gtk-3.0 python3-pil novnc fonts-liberation fonts-noto-color-emoji dbus-x11 xdg-utils python3-aiohttp";
function installedBrowser() {
  return ["/usr/bin/brave-browser", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((bin) => {
    if (!fs.existsSync(bin)) return false;
    const fd = fs.openSync(bin, "r");
    try {
      const header = Buffer.alloc(4096);
      fs.readSync(fd, header);
      return !header.includes("/snap/");
    } finally {
      fs.closeSync(fd);
    }
  });
}

export function serverSession(name) {
  if (process.platform !== "linux" || process.getuid() === 0) throw new Error("Run server sessions as a regular Linux user.");
  const home = os.homedir();
  const state = path.join(home, ".agent-computer-use", "servers", name);
  const runtime = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "acu-" + name);
  const unit = `agent-computer-use-${name}.service`;
  const file = path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "systemd/user", unit);
  const systemctl = (...args) => execFileSync("systemctl", ["--user", ...args], { stdio: "inherit" });
  process.env.AGENT_COMPUTER_USE_HOME = state;

  return {
    runtime,
    profile: path.join(state, "profile"),
    prepare(deps) {
      if (deps) {
        const needed = packages.split(" ");
        if (!installedBrowser()) {
          const debian = /^ID=debian$/m.test(fs.readFileSync("/etc/os-release", "utf8"));
          needed.push(debian ? "chromium" : "brave-browser");
        }
        execFileSync("sudo", ["apt-get", "install", "-y", "--no-install-recommends", ...needed], { stdio: "inherit" });
      }
      const browser = installedBrowser();
      if (!browser) throw new Error("Install a native Chromium or Brave .deb with unpacked extension support.");
      for (const bin of ["Xtigervnc", "openbox", "xdotool", "xset", "dbus-run-session", "xdpyinfo", "xdg-open"]) {
        if (!fs.existsSync("/usr/bin/" + bin)) throw new Error(`Missing ${bin}. On Debian or Ubuntu use install --server --deps.`);
      }
      fs.accessSync("/usr/share/novnc/vnc.html");
      execFileSync("/usr/bin/python3", ["-I", "-c", "import aiohttp, pyatspi, PIL.ImageGrab"]);
      if (fs.existsSync(file)) systemctl("stop", unit);
      return browser;
    },
    async install(browser) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(new URL("./linux-server.py", import.meta.url), path.join(state, "server.py"));
      fs.writeFileSync(file, serverUnit(name, browser));
      systemctl("daemon-reload");
      systemctl("enable", "--now", unit);
      await this.ready();
    },
    async ready() {
      const { discoverHosts } = await import("./hosts.mjs");
      for (let attempt = 0; attempt < 40; attempt++) {
        if (fs.existsSync(path.join(runtime, "viewer.sock")) && (await discoverHosts({ timeoutMs: 800 })).length) {
          console.log(`Session ${name} ready. Private viewer: ${runtime}/viewer.sock`);
          return;
        }
        await delay(500);
      }
      throw new Error(`Session ${name} did not connect. Check journalctl --user -u ${unit}.`);
    },
    async control(action) {
      if (!["start", "stop", "restart", "status"].includes(action)) throw new Error("Use browser start, stop, restart or status.");
      if (action === "status") return systemctl("show", "--property=ActiveState", "--value", unit);
      systemctl(action, unit);
      if (action === "start" || action === "restart") await this.ready();
    },
    remove() {
      if (!fs.existsSync(file)) return;
      systemctl("disable", "--now", unit);
      fs.unlinkSync(file);
      systemctl("daemon-reload");
      fs.rmSync(path.join(state, "server.py"), { force: true });
    },
  };
}
