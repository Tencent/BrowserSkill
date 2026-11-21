// Injected into the page's MAIN world. Mirrors what the CDP shim will do for dialogs and console
// in pure-extension mode, and records whether it was in place before the page fired.
(() => {
  if (window.__bskHook) return;
  const state = {
    installedAt: performance.now(),
    readyState: document.readyState,
    dialogs: [],
    console: [],
  };
  window.__bskHook = state;
  for (const kind of ["alert", "confirm", "prompt"]) {
    window[kind] = (message) => {
      state.dialogs.push({ kind, message: String(message), at: performance.now() });
      if (kind === "confirm") return true;
      if (kind === "prompt") return "";
      return undefined;
    };
  }
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const original = console[level];
    console[level] = function (...args) {
      state.console.push({ level, text: args.map(String).join(" "), at: performance.now() });
      return original.apply(this, args);
    };
  }
})();
