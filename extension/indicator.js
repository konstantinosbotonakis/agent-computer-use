// The marks a page shows while an agent controls its tab, when the user gave the extension site
// access: a coloured edge around the page, a ring where the agent last pointed, and a Stop button
// that hands the tab back to the user. The background worker runs this file in the tab's top frame
// after each page load, in the extension's own script world, where page-scripts.js finds
// agentComputerUseIndicator to move the ring.
//
// The marks sit in a closed shadow root, so neither the page's scripts nor an agent's snapshot sees
// inside, and only the button takes clicks. It moves to the other end of the page when the agent is
// about to point at it. Its styles are a constructed style sheet, which a page's content security
// policy does not block.
(() => {
  if (globalThis.agentComputerUseIndicator?.shown()) return;
  const host = document.createElement("agent-computer-use-indicator");
  // Anywhere else in the page, the styles of what the marks sit in could clip or hide them.
  const inPlace = () => host.parentNode === document.documentElement;
  // Inline and important, so that the page's style sheets cannot hide the marks.
  const hostStyle = "display: block !important; visibility: visible !important; opacity: 1 !important";
  host.setAttribute("style", hostStyle);
  const root = host.attachShadow({ mode: "closed" });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    .edge, .ring, button { position: fixed; z-index: 2147483647; box-sizing: border-box; }
    .edge { inset: 0; border: 3px solid #e8890c; pointer-events: none; }
    .ring { left: 0; top: 0; width: 22px; height: 22px; margin: -11px 0 0 -11px; border: 2px solid #e8890c; border-radius: 50%;
      background: rgb(232 137 12 / 0.3); pointer-events: none; transition: transform 0.25s ease-out; display: none; }
    button { left: 50%; bottom: 16px; transform: translateX(-50%); padding: 8px 14px; border: 0; border-radius: 999px;
      font: 600 13px/1.2 system-ui, sans-serif; color: #fff; background: #1f2328; box-shadow: 0 2px 10px rgb(0 0 0 / 0.3); cursor: pointer; }
    button.top { bottom: auto; top: 16px; }
  `);
  root.adoptedStyleSheets = [sheet];
  const edge = document.createElement("div");
  edge.className = "edge";
  const ring = document.createElement("div");
  ring.className = "ring";
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Stop the agent";
  button.title = "An agent is using this tab through Agent Computer Use. Stop hands the tab back to you.";
  root.append(edge, ring, button);

  // A page can take the marks out of the document, or hide them, so that the user does not see that
  // an agent is at work. They are put back, at most 20 times, so that a page that keeps on doing it
  // does not keep both scripts busy forever.
  let restores = 0;
  const keeper = new MutationObserver(() => {
    if (inPlace() && host.attributes.length === 1 && host.getAttribute("style") === hostStyle) return;
    if (++restores > 20) return keeper.disconnect();
    for (const { name } of [...host.attributes]) host.removeAttribute(name);
    host.setAttribute("style", hostStyle);
    document.documentElement.append(host);
  });

  const indicator = {
    shown: inPlace,
    pointAt(x, y) {
      ring.style.display = "block";
      ring.style.transform = `translate(${x}px, ${y}px)`;
      const box = button.getBoundingClientRect();
      const margin = 40;
      if (x > box.left - margin && x < box.right + margin && y > box.top - margin && y < box.bottom + margin) button.classList.toggle("top");
    },
    remove() {
      keeper.disconnect();
      host.remove();
      if (globalThis.agentComputerUseIndicator === indicator) delete globalThis.agentComputerUseIndicator;
    },
  };
  // A page can send a click of its own to the button. Only the user's counts.
  button.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    indicator.remove();
    chrome.runtime.sendMessage({ type: "stop-tab" }).catch(() => {});
  });
  // The background worker asks with a message, which needs no site access, when the agent lets go of
  // the tab or the user takes site access back.
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === "hide-indicator") indicator.remove();
  });
  globalThis.agentComputerUseIndicator = indicator;
  document.documentElement.append(host);
  keeper.observe(document.documentElement, { childList: true });
  keeper.observe(host, { attributes: true });
})();
