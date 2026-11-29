import net from "node:net";
import { describeHost, discoverHosts, hostKey, NOT_REACHABLE, pickHost } from "./hosts.mjs";

// Talks to one native host over its Unix socket. On first use it picks the browser profile to
// work in (see pickHost) and stays with it, because the tabs an agent controls belong to that
// profile's extension. It never picks again on its own. After the host goes away, for example when
// Chrome restarts, the next request finds the same profile again (see hostKey), and fails if that
// profile is not connected, instead of working in another one. switchTo moves the client to
// another host on purpose.
//
// A host whose extension sends no token cannot be recognised after it goes away: its key is made
// of things other profiles can share, and its socket is named after a process id, which can be
// used again. Nor can a host whose token another connected host sends too, which is what a copied
// profile folder gives (it copies the extension's storage, and the token with it). So a client that
// was working in one of those never reconnects to a host by key or by socket. It stops with an
// error that says to ask the user which profile to use. The socket only matters until the client
// has connected: it is how switchTo reaches the host it was told to.
//
// What cannot be seen cannot be refused: a copy that starts after the client has picked its
// profile, when the original goes away before the two have ever been connected at the same time.
export class BrokerClient {
  #options;
  #switching;
  #pinned = null; // { key, socketPath, name, recognised, sharedToken, socket, gone } of the profile this client works in, once it has one
  #host = null; // the host this client is connected to
  #socket = null;
  #connecting = null;
  #nextId = 1;
  #pending = new Map(); // request id -> { resolve, reject }
  #eventListeners = new Set();

  // options: { profile } to prefer a profile, and { hostsDir, legacySocket, timeoutMs } to look
  // for hosts somewhere else. profile defaults to AGENT_COMPUTER_USE_PROFILE. With switching: false
  // (the agent cannot change profile) errors do not list the other profiles.
  constructor(options = {}) {
    this.#options = options;
    this.#switching = options.switching ?? true;
  }

  #profile() {
    return this.#options.profile ?? process.env.AGENT_COMPUTER_USE_PROFILE ?? "";
  }

  // socket is the connection the client has to the host, if it has one yet. hosts is every host that
  // is connected now, to see whether another sends the same token.
  #pin(host, socket = null, hosts = [host]) {
    const sharedToken = Boolean(host.profileToken) && hosts.filter((other) => other.profileToken === host.profileToken).length > 1;
    this.#pinned = { key: hostKey(host), socketPath: host.socketPath, name: describeHost(host), recognised: Boolean(host.profileToken) && !sharedToken, sharedToken, socket, gone: false };
  }

  // The host to connect to: the profile this client works in, or on the first time, the one that
  // the profile option names, or failing that the one the user used last. A profile that sends a
  // token of its own is found again by it, wherever its host is now. One that does not (no token, or
  // a token that another host sends too) is only ever the host that the client was told to switch to
  // and has not connected to yet, and never one that it has lost. The agent is not told to switch
  // profiles by itself: it is told to ask the user.
  #pick(hosts) {
    if (!this.#pinned) return pickHost(hosts, this.#profile(), { list: this.#switching });
    const { key, socketPath, name, recognised, sharedToken, gone, socket } = this.#pinned;
    const next = " Ask the user which profile to use, or to open this one again.";
    if (!recognised) {
      if (gone && sharedToken) {
        throw new Error(`${NOT_REACHABLE} The profile this agent was working in (${name}) went away, and another connected profile sends the same token, which is likely a copied Chrome profile folder, so the agent will not guess which of them it is. Ask the user which profile to use.`);
      }
      if (gone) {
        throw new Error(`${NOT_REACHABLE} The profile this agent was working in (${name}) went away, and its extension does not send what is needed to recognise it after that, so the agent will not guess which profile it is. Reload the extension in that profile (at chrome://extensions) so that a current version of it identifies itself. Ask the user which profile to use.`);
      }
      const chosen = hosts.find((host) => host.socketPath === socketPath && hostKey(host) === key);
      if (chosen) return chosen;
      throw new Error(`${NOT_REACHABLE} The profile this agent chose (${name}) is not connected.${next}`);
    }
    const same = hosts.filter((host) => hostKey(host) === key);
    if (same.length === 0) throw new Error(`${NOT_REACHABLE} The profile this agent was working in (${name}) is not connected, and the agent stays with it.${next}`);
    if (same.length === 1) return same[0];
    // Several hosts send this token. Only a host that was just switched to, and not yet connected, is known.
    const chosen = !socket && same.find((host) => host.socketPath === socketPath);
    if (chosen) return chosen;
    throw new Error(`${NOT_REACHABLE} More than one connected profile sends the token of the one this agent was working in (${name}), which is likely a copied Chrome profile folder, so the agent will not guess which it is. Ask the user which profile to use.`);
  }

  // The host this client is connected to, or null when it is not connected.
  get host() {
    return this.#host;
  }

  onEvent(listener) {
    this.#eventListeners.add(listener);
  }

  async request(op, params = {}, timeoutMs = 30_000) {
    const socket = await this.#connect();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Chrome did not answer ${op} within ${timeoutMs / 1000} seconds.`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      socket.write(JSON.stringify({ id, op, params }) + "\n");
    });
  }

  // The connected host that text names, as pickHost reads it. It throws when none does.
  async resolveHost(text) {
    return pickHost(await discoverHosts(this.#options), text);
  }

  // Moves this client to host. The old connection is closed, which makes the old extension let go
  // of the tabs this client controlled there (they stay open). The next request connects to host.
  async switchTo(host) {
    // A connection that is still being made would otherwise finish on the old host after the switch.
    await this.#connecting?.catch(() => {});
    this.#pin(host);
    const socket = this.#socket;
    if (!socket) return;
    const closed = new Promise((resolve) => socket.once("close", resolve));
    socket.destroy();
    await closed;
  }

  // Every connected profile, marking the one this client uses, or would use if it has not
  // connected yet.
  async listProfiles() {
    const hosts = await discoverHosts(this.#options);
    if (hosts.length === 0) throw new Error(NOT_REACHABLE);
    let chosen = this.#host;
    if (!chosen) {
      try {
        chosen = this.#pick(hosts);
      } catch {
        chosen = null; // The profile it works in, or AGENT_COMPUTER_USE_PROFILE, is not among them.
      }
    }
    return hosts.map((host) => ({ ...host, inUse: host.socketPath === chosen?.socketPath }));
  }

  close() {
    this.#socket?.end();
  }

  #connect() {
    if (this.#socket) return Promise.resolve(this.#socket);
    this.#connecting ??= this.#open().finally(() => {
      this.#connecting = null;
    });
    return this.#connecting;
  }

  async #open() {
    const hosts = await discoverHosts(this.#options);
    const host = this.#pick(hosts);
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(host.socketPath);
      let buffered = "";
      socket.setEncoding("utf8");
      socket.once("connect", () => {
        this.#socket = socket;
        this.#host = host;
        this.#pin(host, socket, hosts);
        resolve(socket);
      });
      socket.on("data", (chunk) => {
        buffered += chunk;
        let newline = buffered.indexOf("\n");
        while (newline >= 0) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (line.trim()) this.#handleMessage(JSON.parse(line));
          newline = buffered.indexOf("\n");
        }
      });
      socket.on("error", (error) => reject(new Error(`${NOT_REACHABLE} (${error.code ?? error.message})`)));
      socket.on("close", () => this.#handleClose(socket));
    });
  }

  #handleMessage(message) {
    if (message.event) {
      for (const listener of this.#eventListeners) listener(message);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.result);
  }

  #handleClose(socket) {
    // A connection that ends is a profile that is lost, if it cannot be recognised again. (A close
    // that switchTo causes is of a connection that is no longer the pinned one.)
    if (this.#pinned?.socket === socket && !this.#pinned.recognised) this.#pinned.gone = true;
    this.#socket = null;
    this.#host = null;
    for (const { reject } of this.#pending.values()) reject(new Error("The connection to Chrome closed. Retry the call."));
    this.#pending.clear();
    for (const listener of this.#eventListeners) listener({ event: "bridge.closed", params: {} });
  }
}
