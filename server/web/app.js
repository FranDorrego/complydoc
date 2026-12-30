// Upload each PDF on its own, follow its job, offer the download.
// Job ids are kept in localStorage so a reload shows the same list until they expire.
(() => {
  const $ = (id) => document.getElementById(id);
  const STORE = "pdf-sanitizer-jobs";
  const MAX_PARALLEL_UPLOADS = 2;

  let lang = "en";
  let limits = { max_upload_mb: 500, retention_hours: 24, max_pages: 500 };
  const items = []; // { key, name, size, state, progress, job, error, file, xhr, el }
  let uploading = 0;

  // ---- language -----------------------------------------------------------
  const fill = (text, vars = {}) =>
    text.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : `{${k}}`));
  const common = () => ({ mb: limits.max_upload_mb, h: limits.retention_hours, pages: limits.max_pages });
  const t = (key, vars) => fill(I18N[lang][key] ?? I18N.en[key] ?? key, { ...common(), ...vars });
  const terr = (code) => fill(I18N[lang].errors[code] ?? I18N[lang].errors.failed, common());

  function pickLanguage() {
    const asked = new URLSearchParams(location.search).get("lang");
    const saved = localStorage.getItem("lang");
    const browser = (navigator.language || "en").slice(0, 2);
    return [asked, saved, browser].find((code) => code in I18N) || "en";
  }

  function applyLanguage(code) {
    lang = code;
    document.documentElement.lang = code;
    document.title = t("pageTitle");
    document.querySelector('meta[name="description"]').content = t("pageDesc");
    document.querySelectorAll("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
    document.querySelectorAll(".langs button").forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.lang === code)));
    $("limits").textContent = t("limits");
    $("apiSample").textContent = [
      `# 1. upload`,
      `curl -X POST --data-binary @contract.pdf \\`,
      `  "${location.origin}/api/jobs?filename=contract.pdf"`,
      `# → {"id": "…", "status": "queued", …}`,
      ``,
      `# 2. poll until "status" is "done"`,
      `curl ${location.origin}/api/jobs/ID`,
      ``,
      `# 3. download`,
      `curl -o safe.pdf ${location.origin}/api/jobs/ID/download`,
    ].join("\n");
    items.forEach(render);
  }

  // ---- formatting -----------------------------------------------------------
  function bytes(n) {
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  }
  function remaining(expiresAt) {
    const minutes = Math.max(0, Math.round((expiresAt * 1000 - Date.now()) / 60000));
    return minutes >= 60 ? `${Math.round(minutes / 60)} h` : `${minutes} min`;
  }

  // ---- list -----------------------------------------------------------------
  function statusText(item) {
    if (item.state === "uploading") return t("uploading", { p: item.progress });
    if (item.state === "queued") return t("queued", { n: item.job?.position ?? 1 });
    if (item.state === "processing") return t("processing");
    if (item.state === "failed") return terr(item.error);
    const r = item.job.result || {};
    let text = t("done", { masked: r.masked ?? 0, pages: r.pages ?? "?", size: bytes(r.output_size ?? 0) });
    if ((r.unscanned || []).includes("person_name")) text += ` · ${t("doneNoNames")}`;
    return `${text} · ${t("expires", { t: remaining(item.job.expires_at) })}`;
  }

  function render(item) {
    if (!item.el) {
      item.el = document.createElement("li");
      item.el.innerHTML =
        '<span class="name"></span><span class="status"></span>' +
        '<span class="actions"></span><span class="bar"><i></i></span>';
      $("files").prepend(item.el);
    }
    const el = item.el;
    const working = item.state === "queued" || item.state === "processing";
    el.className = `file ${item.state}${working ? " working" : ""}`;
    el.querySelector(".name").textContent = item.name;
    el.querySelector(".name").title = item.name;
    el.querySelector(".status").textContent = statusText(item);
    el.querySelector(".bar i").style.width = item.state === "uploading" ? `${item.progress}%` : "";

    const actions = el.querySelector(".actions");
    actions.textContent = "";
    if (item.state === "done") {
      const link = document.createElement("a");
      link.className = "btn";
      link.href = item.job.download_url;
      link.textContent = t("download");
      actions.append(link);
    }
    const x = document.createElement("button");
    x.type = "button";
    x.className = "x";
    x.textContent = "×";
    x.title = t("remove");
    x.setAttribute("aria-label", `${t("remove")}: ${item.name}`);
    x.onclick = () => remove(item);
    actions.append(x);
  }

  function save() {
    const ids = items.filter((i) => i.job).map((i) => i.job.id);
    localStorage.setItem(STORE, JSON.stringify(ids));
  }

  function remove(item) {
    item.xhr?.abort();
    item.removed = true;
    if (item.job) fetch(`/api/jobs/${item.job.id}`, { method: "DELETE" }).catch(() => {});
    item.el?.remove();
    items.splice(items.indexOf(item), 1);
    save();
  }

  function fail(item, code) {
    item.state = "failed";
    item.error = code;
    render(item);
  }

  // ---- upload ---------------------------------------------------------------
  function add(files) {
    for (const file of files) {
      const item = { name: file.name, size: file.size, state: "uploading", progress: 0, file };
      items.push(item);
      const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
      if (!isPdf) fail(item, "not_pdf");
      else if (file.size > limits.max_upload_mb * 1024 * 1024) fail(item, "too_large");
      else render(item);
    }
    pump();
  }

  function pump() {
    while (uploading < MAX_PARALLEL_UPLOADS) {
      const item = items.find((i) => i.state === "uploading" && !i.xhr);
      if (!item) return;
      upload(item);
    }
  }

  function upload(item) {
    uploading += 1;
    const xhr = (item.xhr = new XMLHttpRequest());
    xhr.open("POST", `/api/jobs?filename=${encodeURIComponent(item.name)}`);
    xhr.setRequestHeader("Content-Type", "application/pdf");
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      item.progress = Math.round((e.loaded / e.total) * 100);
      render(item);
    };
    xhr.onloadend = () => {
      uploading -= 1;
      item.file = null;
      if (!item.removed) {
        if (xhr.status === 201) {
          item.job = JSON.parse(xhr.responseText);
          item.state = item.job.status;
          save();
          render(item);
          follow(item);
        } else {
          const byStatus = { 413: "too_large", 415: "not_pdf", 429: "rate", 503: "busy", 507: "busy" };
          fail(item, byStatus[xhr.status] || "network");
        }
      }
      pump();
    };
    xhr.send(item.file);
  }

  // ---- status ---------------------------------------------------------------
  async function follow(item) {
    let wait = 1000;
    while (!item.removed && (item.state === "queued" || item.state === "processing")) {
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 1.3, 5000);
      try {
        const res = await fetch(`/api/jobs/${item.job.id}`, { cache: "no-store" });
        if (res.status === 404) return fail(item, "expired");
        if (!res.ok) continue;
        item.job = await res.json();
        item.state = item.job.status;
        item.error = item.job.error;
        if (!item.removed) render(item);
      } catch { /* offline for a moment: keep trying */ }
    }
  }

  async function restore() {
    let ids = [];
    try { ids = JSON.parse(localStorage.getItem(STORE)) || []; } catch { /* nothing saved */ }
    for (const id of ids) {
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`, { cache: "no-store" });
        if (!res.ok) continue;
        const job = await res.json();
        const item = { name: job.filename, size: job.size, state: job.status, error: job.error, job };
        items.push(item);
        render(item);
        follow(item);
      } catch { /* skip */ }
    }
    save();
  }

  // ---- wiring ---------------------------------------------------------------
  const drop = $("drop");
  const picker = $("picker");
  picker.onchange = () => { add(picker.files); picker.value = ""; };
  drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); picker.click(); } };
  ["dragenter", "dragover"].forEach((name) =>
    drop.addEventListener(name, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((name) =>
    drop.addEventListener(name, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => add(e.dataTransfer.files));
  // A file dropped beside the box should not replace the page.
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());

  document.querySelectorAll(".langs button").forEach((b) => {
    b.onclick = () => { localStorage.setItem("lang", b.dataset.lang); applyLanguage(b.dataset.lang); };
  });
  setInterval(() => items.filter((i) => i.state === "done").forEach(render), 60000);

  applyLanguage(pickLanguage());
  fetch("/api/config")
    .then((res) => (res.ok ? res.json() : limits))
    .then((data) => { limits = data; applyLanguage(lang); })
    .catch(() => {});
  restore();
})();
