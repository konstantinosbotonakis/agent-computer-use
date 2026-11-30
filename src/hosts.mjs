import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { addProfileNames } from "./profile-names.mjs";
import { BROKER_SOCKET, browserDataDirectories, HOSTS_DIR, hostSocketPath, STATE_DIR } from "./paths.mjs";

export const NOT_REACHABLE =
  "Agent Computer Use is not reachable. Check that Chrome is running with the Agent Computer Use extension enabled, then run `agent-computer-use doctor`.";

// Chrome starts one native host per browser profile, and each listens on its own socket. These
// functions find the sockets that are alive and choose the profile an agent should use.

// Asks the extension behind one socket who it is. An older extension answers with only a
// version, so the other fields default to empty.
export function pingSocket(socketPath, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffered = "";
    const finish = (error, host) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(host);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error(`no answer within ${timeoutMs} ms`), { code: "ETIMEDOUT" })), timeoutMs);
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(JSON.stringify({ id: 1, op: "ping" }) + "\n"));
    socket.on("data", (chunk) => {
      buffered += chunk;
      const newline = buffered.indexOf("\n");
      if (newline < 0) return;
      try {
        const message = JSON.parse(buffered.slice(0, newline));
        if (message.error) throw new Error(message.error);
        const { version = "", profile = "", emailShared = false, label = "", browser = "", lastFocusedAt = 0, profileToken = "", extensionId = "" } = message.result ?? {};
        finish(null, { socketPath, version, profile, emailShared: emailShared === true, label, browser, lastFocusedAt, profileToken, extensionId });
      } catch (error) {
        finish(error);
      }
    });
    socket.once("error", finish);
  });
}

// The process id in the name of a file a host makes: <pid>.sock, or <pid>.sock.tmp while the host
// is starting, or on Windows <pid>.pipe. null for any other name.
function pidOf(file) {
  const match = /^(\d+)\.(sock(\.tmp)?|pipe)$/.exec(path.basename(file));
  return match ? Number(match[1]) : null;
}

// Whether the process that a host's file is named after is gone. A name that is not a process id (the
// old broker.sock) has no process to ask about.
function ownerIsGone(file) {
  const pid = pidOf(file);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH"; // EPERM means the process exists, and is someone else's
  }
}

// Pings every host socket and returns the ones that answered. A socket that refuses the
// connection and belongs to a process that is gone is left by a host that died, so it is deleted.
// One that refuses while its process is alive is not touched. A host that is only slow is kept.
// The old single socket, broker.sock, is used only when no host has a socket of its own.
//
// On Windows a host's pipe is not a file, so the host leaves <pid>.pipe, and the pipe to connect to
// is the one pipePath makes from that process id. The marker is deleted like a socket would be.
// Only Windows hosts leave markers, so a file with that name anywhere else is not one and is left alone.
export async function discoverHosts({
  hostsDir = HOSTS_DIR,
  legacySocket = BROKER_SOCKET,
  timeoutMs = 1500,
  platform = process.platform,
  pipePath = (pid) => hostSocketPath(STATE_DIR, pid, platform),
  userDataDirs = browserDataDirectories(),
  profileCache = path.join(STATE_DIR, "profile-cache.json"),
} = {}) {
  const hostFilesIn = () => {
    try {
      return fs
        .readdirSync(hostsDir)
        .filter((name) => name.endsWith(".sock") || (platform === "win32" && name.endsWith(".pipe") && pidOf(name) !== null))
        .sort()
        .map((name) => path.join(hostsDir, name));
    } catch {
      return [];
    }
  };
  // A socket is connected to where it is. A marker stands for the pipe of the host it is named after.
  const probe = async (file) => {
    try {
      return await pingSocket(file.endsWith(".pipe") ? pipePath(pidOf(file)) : file, timeoutMs);
    } catch (error) {
      if ((error.code === "ECONNREFUSED" || error.code === "ENOENT") && ownerIsGone(file)) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          // Only a tidy-up. Whatever holds the file now is not for this call to deal with.
        }
      }
      return null;
    }
  };
  // A host makes <pid>.sock.tmp and renames it when it listens. One that died before that leaves the
  // temporary file. It goes when its process is gone, and a host that is still starting keeps its own.
  try {
    for (const name of fs.readdirSync(hostsDir)) {
      if (name.endsWith(".sock.tmp") && pidOf(name) !== null && ownerIsGone(name)) fs.rmSync(path.join(hostsDir, name), { force: true });
    }
  } catch {
    // No hosts folder yet.
  }
  const hosts = (await Promise.all(hostFilesIn().map(probe))).filter(Boolean);
  // The legacy socket is a file on macOS and Linux and a named pipe on Windows, where fs cannot say
  // whether it exists. Connecting says it, and a socket that is not there is nothing to delete. A
  // host from 0.2.2, the release with Windows support, listens on that pipe until Chrome starts a new
  // one, so it is still looked for there.
  if (hosts.length === 0 && hostFilesIn().length === 0) {
    const legacy = await probe(legacySocket);
    if (legacy) hosts.push(legacy);
  }
  return withIds(addProfileNames(hosts, { userDataDirs, cacheFile: profileCache }));
}

// Gives each host a name to pass to profile_use. It is the browser and the account email when
// that tells the hosts apart, such as "brave:me@example.com". When two hosts would get the same
// name (two browsers signed in to one account) or there is no email, it ends with a short code
// made from the socket, such as "chrome#3fa2b1", which lasts as long as that host does.
export function withIds(hosts) {
  const name = ({ label, profileName, profile }) => label || profileName || profile;
  const base = (host) => (name(host) ? `${host.browser || "browser"}:${name(host)}` : host.browser || "browser").toLowerCase().replace(/\s+/g, "-");
  const counts = new Map();
  for (const host of hosts) counts.set(base(host), (counts.get(base(host)) ?? 0) + 1);
  return hosts.map((host) => {
    const unique = name(host) && counts.get(base(host)) === 1;
    return { ...host, id: unique ? base(host) : `${base(host)}#${crypto.createHash("sha1").update(host.socketPath).digest("hex").slice(0, 6)}` };
  });
}

// What to call a host: the name the user gave the profile in the popup, else Chrome's name for the
// profile with its account, else the account email.
export function hostTitle({ label = "", profileName = "", profile = "" }) {
  if (label) return label;
  if (profileName && profile && profileName !== profile) return `${profileName} (${profile})`;
  return profileName || profile;
}

// What would say that two answers come from the same profile, though Chrome has restarted since and
// the host has a new socket. A token is the best of it. Two hosts can send the same token, though (a
// copied profile folder copies it), and an extension with no token is only told by its browser,
// account and name, which other profiles can share. So BrokerClient checks that nothing else sends
// the same key, and does not rely on it for a host that is gone.
export function hostKey(host) {
  if (host.profileToken) return `token:${host.profileToken}`;
  return `profile:${[host.browser, host.profile, host.label, host.extensionId].map((part) => part ?? "").join("|")}`;
}

export function describeHost(host) {
  return `${hostTitle(host) || "no signed-in account"} in ${host.browser || "an unknown browser"}${host.id ? ` (id ${host.id})` : ""}`;
}

// Chooses the host to use. With some text, an id that equals it wins. Otherwise only hosts whose
// id, label, Chrome's profile name, account email or browser name contain it qualify, whichever browser they belong to. Of the
// candidates, the profile the user used most recently wins; a tie goes to the first in the list.
// With list: false the error says only that the named profile is not connected. The other profiles
// (their emails and names) are not for an agent that cannot switch profiles to learn.
export function pickHost(hosts, profileText = "", { list = true } = {}) {
  const wanted = profileText.trim().toLowerCase();
  let candidates = hosts;
  if (wanted) {
    const exact = hosts.filter(({ id }) => id?.toLowerCase() === wanted);
    candidates = exact.length ? exact : hosts.filter(({ id = "", label = "", profileName = "", profile = "", browser = "" }) => `${id}\n${label}\n${profileName}\n${profile}\n${browser}`.toLowerCase().includes(wanted));
    if (candidates.length === 0 && !list) throw new Error("The profile AGENT_COMPUTER_USE_PROFILE names is not connected.");
    if (candidates.length === 0) {
      const available = hosts.map(describeHost).join("; ") || "none";
      throw new Error(`No connected browser profile matches "${profileText}". Connected profiles: ${available}. Use profile_use with one of them, or set AGENT_COMPUTER_USE_PROFILE.`);
    }
  }
  if (candidates.length === 0) throw new Error(NOT_REACHABLE);
  return candidates.reduce((best, host) => (host.lastFocusedAt > best.lastFocusedAt ? host : best));
}
