import os from "node:os";

// macOS caps a Unix socket path at 104 bytes, and its per-user temp folder
// (/var/folders/xx/.../T) already uses about 50, so tests that make sockets start from /tmp there.
export const TEMP_ROOT = process.platform === "darwin" ? "/tmp" : os.tmpdir();
