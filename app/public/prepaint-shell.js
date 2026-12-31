// Paint the cached workspace shell immediately while the main JS bundle loads
// and hydrates underneath.
try {
  if (orchidMain) {
    var snap = JSON.parse(localStorage.getItem("orchid:startup-snapshot") || "null");
    if (snap && typeof snap.html === "string" && snap.html) {
      var host = document.createElement("div");
      host.id = "startup-snapshot";
      host.setAttribute("aria-hidden", "true");
      host.style.cssText = "position:fixed;inset:0;z-index:9999;pointer-events:none;background:var(--bg);";
      host.innerHTML = snap.html;
      document.body.appendChild(host);
      var scrolled = host.querySelectorAll("[data-snap-scroll]");
      for (var i = 0; i < scrolled.length; i++) {
        var parts = scrolled[i].getAttribute("data-snap-scroll").split(",");
        scrolled[i].scrollTop = Number(parts[0]) || 0;
        scrolled[i].scrollLeft = Number(parts[1]) || 0;
        var line = scrolled[i].querySelector("[data-snap-top]");
        if (line) {
          scrolled[i].scrollTop +=
            line.getBoundingClientRect().top - scrolled[i].getBoundingClientRect().top - Number(line.getAttribute("data-snap-top"));
        }
      }
      setTimeout(function () {
        host.remove();
      }, 3000);
    }
  }
} catch {}
