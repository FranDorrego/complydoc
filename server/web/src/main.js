// Each box on the page is one tool: drop files in, each uploads on its own, its job is
// followed, and the result is offered in the same box. Job ids are kept in localStorage
// so a reload shows the same lists until the files expire.
import "./styles.css";
import "./phone.css";
import { I18N } from "./i18n.js";

const $ = (id) => document.getElementById(id);
const STORE = "pdf-sanitizer-jobs";
const MAX_PARALLEL_UPLOADS = 2;
const PATHS = { es: "/", en: "/en/", pt: "/pt/" };

let lang = "es";
let limits = { max_upload_mb: 500, retention_hours: 24, max_pages: 500, modes: { redact: [".pdf"] } };
const items = []; // { box, name, size, state, progress, job, error, file, xhr, el }
let uploading = 0;

// ---- language -----------------------------------------------------------------
const fill = (text, vars = {}) => text.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : `{${k}}`));
const common = () => ({ mb: limits.max_upload_mb, h: limits.retention_hours, pages: limits.max_pages });
const t = (key, vars) => fill(I18N[lang][key] ?? I18N.es[key] ?? key, { ...common(), ...vars });
const terr = (code) => fill(I18N[lang].errors[code] ?? I18N[lang].errors.failed, common());

// The address decides the language: Spanish at the root, /en/ and /pt/ beside it.
function pickLanguage() {
  const first = location.pathname.split("/")[1];
  return first in I18N && first !== "es" ? first : "es";
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function applyLanguage() {
  document.querySelectorAll("[data-i18n]").forEach((node) => (node.textContent = t(node.dataset.i18n)));
  document.querySelectorAll(".box").forEach((box) => {
    const formats = (limits.modes[box.dataset.mode] || []).join(" ");
    box.querySelector(".limits").textContent = `${formats} · ${t("limits")}`;
    box.querySelector(".picker").accept = (limits.modes[box.dataset.mode] || []).join(",");
  });
  if ($("faq")) {
    $("faq").replaceChildren(...I18N[lang].faq.map(([q, a]) => {
      const item = el("details");
      item.append(el("summary", "", q), el("p", "", fill(a, common())));
      return item;
    }));
  }
  if ($("apiSample")) {
    const o = location.origin;
    $("apiSample").textContent =
      `curl -X POST --data-binary @contract.pdf \\\n  "${o}/api/jobs?filename=contract.pdf&mode=redact"\n\n` +
      `curl ${o}/api/jobs/ID\n\ncurl -OJ ${o}/api/jobs/ID/download`;
  }
  items.forEach(render);
  drawPeople();
}

// ---- theme: system, light or dark ------------------------------------------------
function setUpTheme() {
  const button = $("theme");
  const order = ["system", "light", "dark"];
  const current = () => document.documentElement.dataset.theme || "system";
  const label = () => {
    button.dataset.now = current();
    button.title = `${t("theme")}: ${t(`theme_${current()}`)}`;
    button.setAttribute("aria-label", button.title);
  };
  button.onclick = () => {
    const next = order[(order.indexOf(current()) + 1) % order.length];
    if (next === "system") {
      delete document.documentElement.dataset.theme;
      localStorage.removeItem("theme");
    } else {
      document.documentElement.dataset.theme = next;
      localStorage.setItem("theme", next);
    }
    label();
  };
  label();
}

// ---- formatting ---------------------------------------------------------------
function bytes(n) {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function statusText(item) {
  if (item.state === "uploading") return t("uploading", { p: item.progress });
  if (item.state === "queued") return t("queued", { n: item.job?.position ?? 1 });
  if (item.state === "processing") return t("processing");
  if (item.state === "failed") return terr(item.error);
  const r = item.job.result || {};
  const size = bytes(r.output_size ?? 0);
  const mode = item.job.mode || "redact";
  if (mode === "text") {
    const verdict = t(r.instruction ? "verdictStop" : "verdictOk");
    return t("doneText", { masked: r.masked ?? 0, hidden: r.hidden ?? 0, tokens: (r.tokens ?? 0).toLocaleString(lang), verdict });
  }
  if (mode === "copy") return t("doneCopy", { masked: r.masked ?? 0, meta: r.metadata_removed ?? 0, size });
  if (mode === "audit") return t(r.score == null ? "doneAuditNoScore" : "doneAudit", { score: r.score, masked: r.masked ?? 0, label: r.label ?? "" });
  return t("doneShort", { masked: r.masked ?? 0, pages: r.pages ?? "?", size });
}

// ---- one file's row ---------------------------------------------------------------
function render(item) {
  const list = item.box.querySelector(".files");
  if (!item.el) {
    item.el = el("li");
    list.prepend(item.el);
  }
  const li = item.el;
  const working = item.state === "queued" || item.state === "processing";
  li.className = `file ${item.state}${working ? " working" : ""}`;
  li.textContent = "";

  const name = el("span", "name", item.name);
  name.title = item.name;
  li.append(name, el("span", "status", statusText(item)));

  const actions = el("span", "actions");
  if (item.state === "done") {
    const link = el("a", "btn", t("download"));
    link.href = item.job.download_url;
    actions.append(link);
  }
  const x = el("button", "x", "×");
  x.type = "button";
  x.title = t("remove");
  x.setAttribute("aria-label", `${t("remove")}: ${item.name}`);
  x.onclick = () => remove(item);
  actions.append(x);
  li.append(actions);

  const bar = el("span", "bar");
  const barFill = el("b");
  if (item.state === "uploading") barFill.style.width = `${item.progress}%`;
  bar.append(barFill);
  li.append(bar);
  refreshBox(item.box);
}

const refreshBox = (box) => box.classList.toggle("has-files", items.some((i) => i.box === box));
const save = () => localStorage.setItem(STORE, JSON.stringify(items.filter((i) => i.job).map((i) => i.job.id)));

function remove(item) {
  item.xhr?.abort();
  item.removed = true;
  if (item.job) fetch(`/api/jobs/${item.job.id}`, { method: "DELETE" }).catch(() => {});
  item.el?.remove();
  items.splice(items.indexOf(item), 1);
  refreshBox(item.box);
  save();
}

function fail(item, code) {
  item.state = "failed";
  item.error = code;
  render(item);
}

// ---- upload ---------------------------------------------------------------------
function add(box, files) {
  const accepted = limits.modes[box.dataset.mode] || [];
  for (const file of files) {
    const item = { box, name: file.name, size: file.size, state: "uploading", progress: 0, file };
    items.push(item);
    const extension = `.${file.name.split(".").pop().toLowerCase()}`;
    if (!accepted.includes(extension)) fail(item, box.dataset.mode === "redact" ? "not_pdf" : "bad_type");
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
  xhr.open("POST", `/api/jobs?mode=${item.box.dataset.mode}&filename=${encodeURIComponent(item.name)}`);
  xhr.setRequestHeader("Content-Type", "application/octet-stream");
  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable || item.removed) return;
    item.progress = Math.round((e.loaded / e.total) * 100);
    item.el.querySelector(".status").textContent = statusText(item);
    item.el.querySelector(".bar b").style.width = `${item.progress}%`;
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
        const byStatus = { 413: "too_large", 415: "bad_type", 429: "rate", 503: "busy", 507: "busy" };
        fail(item, byStatus[xhr.status] || "network");
      }
    }
    pump();
  };
  xhr.send(item.file);
}

// ---- status -----------------------------------------------------------------------
async function follow(item) {
  let wait = 1000;
  while (!item.removed && (item.state === "queued" || item.state === "processing")) {
    await new Promise((r) => setTimeout(r, wait));
    wait = Math.min(wait * 1.3, 5000);
    try {
      const res = await fetch(`/api/jobs/${item.job.id}`, { cache: "no-store" });
      if (res.status === 404) return fail(item, "expired");
      if (!res.ok) continue;
      const before = `${item.state}/${item.job.position}`;
      item.job = await res.json();
      item.state = item.job.status;
      item.error = item.job.error;
      if (!item.removed && before !== `${item.state}/${item.job.position}`) render(item);
    } catch { /* offline for a moment: keep trying */ }
  }
}

// Jobs from an earlier visit go back to the box of their tool, if this page has it.
async function restore() {
  let ids = [];
  try { ids = JSON.parse(localStorage.getItem(STORE)) || []; } catch { /* nothing saved */ }
  const kept = [];
  for (const id of ids) {
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`, { cache: "no-store" });
      if (res.status === 404) continue;
      kept.push(id);
      if (!res.ok) continue;
      const job = await res.json();
      const box = document.querySelector(`.box[data-mode="${job.mode}"]`);
      if (!box) continue;
      const item = { box, name: job.filename, size: job.size, state: job.status, error: job.error, job };
      items.push(item);
      render(item);
      follow(item);
    } catch { kept.push(id); }
  }
  // Keep the ids this page has no box for: the other page shows them.
  const shown = new Set(items.filter((i) => i.job).map((i) => i.job.id));
  localStorage.setItem(STORE, JSON.stringify([...new Set([...kept, ...shown])]));
}

function setUpBoxes() {
  let depth = 0;
  const boxes = [...document.querySelectorAll(".box")];
  for (const box of boxes) {
    const picker = box.querySelector(".picker");
    picker.onchange = () => { add(box, picker.files); picker.value = ""; };
    box.querySelector(".drop").onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); picker.click(); }
    };
    const paste = box.querySelector(".paste");
    if (paste) {
      paste.querySelector("button").onclick = () => {
        const area = paste.querySelector("textarea");
        if (!area.value.trim()) return;
        add(box, [new File([area.value], `${t("pastedName")}.txt`, { type: "text/plain" })]);
        area.value = "";
      };
    }
    if (boxes.length > 1) {
      // Several tools on the page: a file lands in the box it is dropped on.
      box.addEventListener("dragenter", () => box.classList.add("over"));
      box.addEventListener("dragleave", (e) => { if (!box.contains(e.relatedTarget)) box.classList.remove("over"); });
      box.addEventListener("drop", (e) => {
        box.classList.remove("over");
        if (e.dataTransfer?.files.length) add(box, e.dataTransfer.files);
      });
    }
  }
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());
  if (boxes.length === 1) {
    // One tool: the whole page is its drop target, and the box grows to say so.
    const [box] = boxes;
    window.addEventListener("dragenter", (e) => { e.preventDefault(); depth += 1; box.classList.add("over"); });
    window.addEventListener("dragleave", () => { depth -= 1; if (depth <= 0) { depth = 0; box.classList.remove("over"); } });
    window.addEventListener("drop", (e) => {
      depth = 0;
      box.classList.remove("over");
      if (e.dataTransfer?.files.length) add(box, e.dataTransfer.files);
    });
  }
}

// ---- people: a year of GitHub activity under each card -------------------------------
let people = [];
function drawPeople() {
  for (const card of document.querySelectorAll(".person")) {
    const data = people.find((p) => p.login.toLowerCase() === card.dataset.login.toLowerCase());
    card.classList.toggle("has-graph", Boolean(data));
    if (!data) continue;
    card.querySelector(".total").textContent = t("contribs", { n: data.total.toLocaleString(lang) });
    const cal = card.querySelector(".cal");
    cal.textContent = "";
    // Columns are weeks, Sunday first: pad the first week down to the right row.
    const offset = new Date(`${data.days[0][0]}T00:00:00Z`).getUTCDay();
    for (let i = 0; i < offset; i += 1) cal.append(el("i", "pad"));
    for (const [date, level] of data.days) {
      const cell = el("i", `l${level}`);
      cell.title = date;
      cal.append(cell);
    }
  }
}

// ---- motion: the typed line under the title, and sections that appear on scroll ---------
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
function typewriter() {
  const out = $("typed");
  if (!out) return;
  const lines = I18N[lang].tags;
  let index = 0;
  let text = lines[0];
  out.textContent = text;
  if (still) return;
  const tick = () => {
    const target = lines[index % lines.length];
    let wait = 60;
    if (text === target) {
      index += 1;
      wait = 1600;
    } else if (target.startsWith(text)) {
      text = target.slice(0, text.length + 1);
    } else {
      text = text.slice(0, -1);
      wait = 30;
    }
    out.textContent = text;
    setTimeout(tick, wait);
  };
  setTimeout(tick, 1600);
}

function appearOnScroll() {
  const targets = document.querySelectorAll(".block > *, .cards > *, .steps3 > *, .person, .tool");
  if (still || typeof IntersectionObserver === "undefined") return;
  const seen = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.replace("por-aparecer", "ya-aparecio");
      seen.unobserve(entry.target);
    }
  }, { rootMargin: "0px 0px -10% 0px" });
  targets.forEach((node, i) => {
    node.classList.add("por-aparecer");
    node.style.transitionDelay = `${(i % 3) * 60}ms`;
    seen.observe(node);
  });
}

// ---- start ------------------------------------------------------------------------
lang = pickLanguage();
// A visitor who chose another language before goes back to it from the Spanish root.
const chosen = localStorage.getItem("lang");
if (lang === "es" && chosen && chosen !== "es" && chosen in PATHS && !sessionStorage.getItem("stay")) {
  location.replace(PATHS[chosen] + location.pathname.replace(/^\//, ""));
}
document.querySelectorAll(".langs a").forEach((a) => {
  a.setAttribute("aria-current", String(a.dataset.lang === lang));
  a.addEventListener("click", () => { localStorage.setItem("lang", a.dataset.lang); sessionStorage.setItem("stay", "1"); });
});

setUpTheme();
setUpBoxes();
applyLanguage();
typewriter();
appearOnScroll();

fetch("/api/config")
  .then((res) => (res.ok ? res.json() : limits))
  .then((data) => { limits = data; applyLanguage(); })
  .catch(() => {});
if ($("repo")) {
  fetch("/api/project")
    .then((res) => (res.ok ? res.json() : {}))
    .then((repo) => {
      if (repo.stars) $("repo").textContent = `complydoc/complydoc · ★ ${repo.stars} · v${repo.version} · MIT`;
    })
    .catch(() => {});
}
if (document.querySelector(".person")) {
  fetch("/api/people")
    .then((res) => (res.ok ? res.json() : []))
    .then((data) => { people = data; drawPeople(); })
    .catch(() => {});
}
restore();
