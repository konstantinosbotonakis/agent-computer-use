import fs from "node:fs";
import path from "node:path";

// The extension cannot say which Chrome profile it is in, and a profile that is not signed in to
// Chrome has no email. Chrome does keep a name for every profile, in the browser's own Local State
// file, so this finds the profile folder the extension runs in and reads its name from there.
//
// The extension makes a random token once and keeps it in its storage (chrome.storage.local), which
// Chrome writes to <profile folder>/Local Extension Settings/<extension id>/. Looking for the token
// in those files says which profile folder belongs to which host. All of this is best effort: when
// anything is missing or unreadable, the host simply goes without a name.

const MAX_FILE_BYTES = 8 * 1024 * 1024;

function storageFolder({ userDataDir, profileDir }, extensionId) {
  return path.join(userDataDir, profileDir, "Local Extension Settings", extensionId);
}

// An extension id is 32 letters from a to p. Anything else is not used to make a path.
const EXTENSION_ID = /^[a-p]{32}$/;

// The profile folder (in one of the browsers' data folders) whose extension storage holds token.
export function findProfileDirectory({ userDataDirs, extensionId, token }) {
  if (!EXTENSION_ID.test(extensionId) || !token) return null;
  for (const userDataDir of userDataDirs) {
    let profileDirs = [];
    try {
      profileDirs = fs.readdirSync(userDataDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const profileDir of profileDirs) {
      const folder = storageFolder({ userDataDir, profileDir }, extensionId);
      let files = [];
      try {
        files = fs.readdirSync(folder).filter((name) => /\.(log|ldb)$/.test(name));
      } catch {
        continue;
      }
      for (const file of files) {
        try {
          const location = path.join(folder, file);
          if (fs.statSync(location).size <= MAX_FILE_BYTES && fs.readFileSync(location).includes(token)) return { userDataDir, profileDir };
        } catch {
          // A file that cannot be read cannot hold the token.
        }
      }
    }
  }
  return null;
}

// The name Chrome shows for the profile, and the account it is signed in to, if any.
export function profileInfo({ userDataDir, profileDir }, localStates = new Map()) {
  if (!localStates.has(userDataDir)) {
    try {
      localStates.set(userDataDir, JSON.parse(fs.readFileSync(path.join(userDataDir, "Local State"), "utf8")));
    } catch {
      localStates.set(userDataDir, null);
    }
  }
  const entry = localStates.get(userDataDir)?.profile?.info_cache?.[profileDir];
  const text = (value) => (typeof value === "string" ? value.trim() : "");
  return { profileName: text(entry?.name), userName: text(entry?.user_name) };
}

// An object with no prototype, so that a token called __proto__ or constructor is only a key.
function readCache(cacheFile) {
  const cache = Object.create(null);
  try {
    const kept = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (kept && typeof kept === "object" && !Array.isArray(kept)) Object.assign(cache, kept);
  } catch {
    // No cache, or one that cannot be read: start again.
  }
  return cache;
}

// A place from the cache is used only if it has the shape this program writes: one of the browsers'
// data folders, and the name (not a path) of a folder in it. Anything else, from a hand edit or
// another version, is looked for again.
function isPlace(where, userDataDirs) {
  return (
    typeof where?.userDataDir === "string" &&
    typeof where?.profileDir === "string" &&
    userDataDirs.includes(where.userDataDir) &&
    where.profileDir !== "" &&
    where.profileDir !== "." &&
    where.profileDir !== ".." &&
    !/[\\/]/.test(where.profileDir)
  );
}

// Adds profileName, and the account email when the profile has no other and the user shared it in
// the extension's popup (emailShared), to each host that sent a token. Where a token was found is
// kept in cacheFile, so later runs read one file, not every profile.
export function addProfileNames(hosts, { userDataDirs, cacheFile }) {
  if (!hosts.some((host) => host.profileToken && EXTENSION_ID.test(host.extensionId))) return hosts;
  const cache = readCache(cacheFile);
  const localStates = new Map();
  let changed = false;
  const named = hosts.map((host) => {
    if (!host.profileToken || !EXTENSION_ID.test(host.extensionId)) return host;
    let where = isPlace(cache[host.profileToken], userDataDirs) ? cache[host.profileToken] : null;
    if (where && !fs.existsSync(storageFolder(where, host.extensionId))) where = null;
    if (!where) {
      where = findProfileDirectory({ userDataDirs, extensionId: host.extensionId, token: host.profileToken });
      if (where) {
        cache[host.profileToken] = where;
        changed = true;
      }
    }
    if (!where) return host;
    const { profileName, userName } = profileInfo(where, localStates);
    return { ...host, profileName, profile: host.profile || (host.emailShared ? userName : "") };
  });
  if (changed) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(cacheFile, JSON.stringify(cache), { mode: 0o600 });
    } catch {
      // Without the cache the next run looks again.
    }
  }
  return named;
}
