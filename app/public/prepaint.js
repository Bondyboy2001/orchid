// Apply the saved theme and root typography variables before the main JS
// bundle evaluates so frame 0 uses the right palette and metrics.
// The shell gives every window but the main one `__ORCHID_WINDOW__`
// (`windows.rs`); `bigVault` is the tests' generated vault, with nothing saved.
// `prepaint-shell.js` reads this too.
var orchidMain = !window.__ORCHID_WINDOW__ && !/[?&]bigVault=/.test(location.search || "");
try {
  var theme = localStorage.getItem("orchid:theme");
  if (theme) document.documentElement.dataset.theme = theme;
  // `src/lib/startup.ts` keeps the tabs read here.
  var startup = orchidMain ? JSON.parse(localStorage.getItem("orchid:startup-tabs") || "null") : null;
  var tabs = (startup && startup.tabs) || [];
  if (orchidMain) {
    var scriptEl = document.currentScript;
    var preloadAttr = function (attr) {
      var list = scriptEl?.dataset?.[attr];
      if (!list) return;
      for (var src of list.split(" ")) {
        if (!src) continue;
        var hint = document.createElement("link");
        hint.rel = "modulepreload";
        hint.crossOrigin = "";
        hint.href = src;
        document.head.appendChild(hint);
      }
    };
    var shows = function (viewer) {
      return tabs.some(function (tab) { return tab.viewer === viewer; });
    };
    if (shows("editor") || shows("notebook")) preloadAttr("editor");
    if (shows("notebook")) preloadAttr("notebook");
    var vars = JSON.parse(localStorage.getItem("orchid:startup-vars") || "null");
    if (vars && typeof vars === "object") {
      var root = document.documentElement.style;
      for (var k in vars) {
        if (k.indexOf("--") === 0 && typeof vars[k] === "string") {
          root.setProperty(k, vars[k]);
        }
      }
    }
  }
  // Kick off the initial vault IPC calls while the main JS bundle is still
  // downloading and parsing so `app.start()` finds them already in flight.
  var tauri = window.__TAURI_INTERNALS__;
  if (tauri && typeof tauri.invoke === "function") {
    var ask = function (command, args) {
      var answer = tauri.invoke(command, args);
      answer.catch(function () {});
      return answer;
    };
    var pf = {
      root: (startup && startup.root) || "",
      vault: ask("current_vault", {}),
      state: ask("vault_state", {}),
      tree: ask("tree", {}),
      ready: ask("is_ready", {}),
      notes: Object.create(null),
      outputs: Object.create(null),
    };
    window.__orchidPrefetch = pf;
    tabs.forEach(function (tab) {
      if (tab.text) pf.notes[tab.path] = ask("read_note", { path: tab.path });
      if (tab.viewer === "notebook") pf.outputs[tab.path] = ask("load_outputs", { note: tab.path });
    });
    // Another vault opened than the one the tabs were saved for.
    pf.vault.then(function (info) {
      if (!info || !pf.root || pf.root === info.root) return;
      pf.root = info.root;
      pf.notes = Object.create(null);
      pf.outputs = Object.create(null);
    }, function () {});
  }
} catch {}
