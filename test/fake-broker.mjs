// A stand-in for BrokerClient, to run Browser without Chrome. It answers requests from tables
// that a test can override, writes down every call, and lets a test send events as the
// extension would.
const DEFAULT_OPS = {
  "tabs.open": { tabId: 7 },
  "tabs.claim": ({ tabId }) => ({ tabId }),
  "tabs.attach": { fresh: false },
  "tabs.close": {},
};

const DEFAULT_CDP = {
  "Page.getFrameTree": { frameTree: { frame: { id: "main-frame" } } },
  "Page.createIsolatedWorld": { executionContextId: 11 },
  "Runtime.evaluate": { result: { value: { title: "Title", url: "https://example.com/" } } },
};

export function createFakeBroker({ ops = {}, cdp = {} } = {}) {
  const listeners = [];
  const calls = [];
  const answer = (table, defaults, key, argument) => {
    const handler = key in table ? table[key] : defaults[key];
    return typeof handler === "function" ? handler(argument) : (handler ?? {});
  };
  return {
    calls,
    onEvent: (listener) => listeners.push(listener),
    async request(op, params = {}) {
      calls.push([op, params]);
      if (op === "cdp.send") return answer(cdp, DEFAULT_CDP, params.method, params.params ?? {});
      return answer(ops, DEFAULT_OPS, op, params);
    },
    // Events from the extension: emit("tab.released", { tabId, reason }).
    emit: (event, params) => listeners.forEach((listener) => listener({ event, params })),
    cdpEvent(tabId, method, params) {
      this.emit("cdp.event", { tabId, method, params });
    },
    // The DevTools commands sent so far, as [method, params].
    commands: (method) => calls.filter(([op, p]) => op === "cdp.send" && (!method || p.method === method)).map(([, p]) => [p.method, p.params]),
    operations: (op) => calls.filter(([name]) => name === op).map(([, params]) => params),
  };
}

// What a Runtime.evaluate expression from Browser asks of extension/page-scripts.js, which it reaches
// through runOnSite: { name, args, sites }, or null for an expression of the agent's own.
export const pageCall = (expression) => JSON.parse(expression.match(/runOnSite\((\{.*\})\)$/)?.[1] ?? "null");
