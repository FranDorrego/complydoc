// Applied before the page paints, so a visitor who chose dark never sees a light flash.
try {
  if (localStorage.getItem("theme") === "dark") document.documentElement.dataset.theme = "dark";
} catch { /* no storage: stay light */ }
