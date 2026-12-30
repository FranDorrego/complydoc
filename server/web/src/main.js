// Upload each PDF on its own, follow its job, offer the download.
// Job ids are kept in localStorage so a reload shows the same list until they expire.
import "./styles.css";
import { I18N } from "./i18n.js";

const $ = (id) => document.getElementById(id);
const STORE = "pdf-sanitizer-jobs";
const MAX_PARALLEL_UPLOADS = 2;

let lang = "en";
let limits = { max_upload_mb: 500, retention_hours: 24, max_pages: 500 };
const items = []; // { name, size, state, progress, job, error, file, xhr, el }
let uploading = 0;

// ---- language ---------------------------------------------------------------
const fill = (text, vars = {}) => text.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : `{${k}}`));
const common = () => ({ mb: limits.max_upload_mb, h: limits.retention_hours, pages: limits.max_pages });
const t = (key, vars) => fill(I18N[lang][key] ?? I18N.en[key] ?? key, { ...common(), ...vars });
const terr = (code) => fill(I18N[lang].errors[code] ?? I18N[lang].errors.failed, common());

// The address decides the language: / is English, /es/ and /pt/ are the others.
function pickLanguage() {
  const fromPath = location.pathname.split("/")[1];
  if (fromPath in I18N) return fromPath;
  // On the root only, send a returning or Spanish/Portuguese visitor to their page.
  const saved = localStorage.getItem("lang");
  const wanted = saved || (navigator.language || "en").slice(0, 2);
  if (location.pathname === "/" && wanted !== "en" && wanted in I18N) location.replace(`/${wanted}/`);
  return "en";
}

function drawFaq() {
  $("faq").replaceChildren(...I18N[lang].faq.map(([q, a]) => {
    const item = el("details");
    item.append(el("summary", "", q), el("p", "", fill(a, common())));
    return item;
  }));
}

function applyLanguage(code) {
  lang = code;
  document.documentElement.lang = code;
  document.title = t("pageTitle");
  document.querySelector('meta[name="description"]').content = t("pageDesc");
  document.querySelectorAll("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
  document.querySelectorAll(".langs a").forEach((a) =>
    a.setAttribute("aria-current", String(a.dataset.lang === code)));
  drawFaq();
  $("limits").textContent = t("limits");
  $("tags").replaceChildren(...I18N[lang].tags.map((tag) => el("li", "", tag)));
  $("apiSample").textContent =
    `curl -X POST --data-binary @contract.pdf \\\n  "${location.origin}/api/jobs?filename=contract.pdf"\n\n` +
    `curl ${location.origin}/api/jobs/ID\n\ncurl -o safe.pdf ${location.origin}/api/jobs/ID/download`;
  drawPeople();
  items.forEach(render);
}

// ---- formatting ---------------------------------------------------------------
function bytes(n) {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

// ---- list -----------------------------------------------------------------------
function statusText(item) {
  if (item.state === "uploading") return t("uploading", { p: item.progress });
  if (item.state === "queued") return t("queued", { n: item.job?.position ?? 1 });
  if (item.state === "processing") return t("processing");
  if (item.state === "failed") return terr(item.error);
  const r = item.job.result || {};
  return t("doneShort", { masked: r.masked ?? 0, pages: r.pages ?? "?", size: bytes(r.output_size ?? 0) });
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function render(item) {
  if (!item.el) {
    item.el = el("li");
    $("files").prepend(item.el);
  }
  const li = item.el;
  const working = item.state === "queued" || item.state === "processing";
  li.className = `file ${item.state}${working ? " working" : ""}`;
  li.textContent = "";

  const done = item.state === "done";
  const name = el("span", "name", item.name);
  name.title = item.name;
  li.append(name, el("span", "status", statusText(item)));

  const actions = el("span", "actions");
  if (done) {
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
  $("box").classList.toggle("has-files", items.length > 0);
}

function save() {
  localStorage.setItem(STORE, JSON.stringify(items.filter((i) => i.job).map((i) => i.job.id)));
}

function remove(item) {
  item.xhr?.abort();
  item.removed = true;
  if (item.job) fetch(`/api/jobs/${item.job.id}`, { method: "DELETE" }).catch(() => {});
  item.el?.remove();
  items.splice(items.indexOf(item), 1);
  $("box").classList.toggle("has-files", items.length > 0);
  save();
}

function fail(item, code) {
  item.state = "failed";
  item.error = code;
  render(item);
}

// ---- upload -----------------------------------------------------------------------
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
        const byStatus = { 413: "too_large", 415: "not_pdf", 429: "rate", 503: "busy", 507: "busy" };
        fail(item, byStatus[xhr.status] || "network");
      }
    }
    pump();
  };
  xhr.send(item.file);
}

// ---- status -------------------------------------------------------------------------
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
  let index = 0;
  let text = I18N[lang].tags[0];
  out.textContent = text;
  if (still) return;
  const tick = () => {
    const target = I18N[lang].tags[index % I18N[lang].tags.length];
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
  const targets = document.querySelectorAll(".block > *, .cards > *, .steps3 > *, .person, .flow .gate");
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

// ---- wiring -----------------------------------------------------------------------------
const drop = $("box");
const picker = $("picker");
picker.onchange = () => { add(picker.files); picker.value = ""; };
$("drop").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); picker.click(); } };
// The whole page is a drop target; the box lights up wherever the file is held.
let depth = 0;
window.addEventListener("dragenter", (e) => { e.preventDefault(); depth += 1; drop.classList.add("over"); });
window.addEventListener("dragleave", () => { depth -= 1; if (depth <= 0) { depth = 0; drop.classList.remove("over"); } });
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  depth = 0;
  drop.classList.remove("over");
  if (e.dataTransfer?.files.length) add(e.dataTransfer.files);
});

document.querySelectorAll(".langs a").forEach((a) => {
  a.addEventListener("click", () => localStorage.setItem("lang", a.dataset.lang));
});
applyLanguage(pickLanguage());
typewriter();
appearOnScroll();
fetch("/api/config")
  .then((res) => (res.ok ? res.json() : limits))
  .then((data) => { limits = data; applyLanguage(lang); })
  .catch(() => {});
fetch("/api/project")
  .then((res) => (res.ok ? res.json() : {}))
  .then((repo) => {
    if (repo.stars) $("repo").textContent = `complydoc/complydoc · ★ ${repo.stars} · v${repo.version} · MIT`;
  })
  .catch(() => {});
fetch("/api/people")
  .then((res) => (res.ok ? res.json() : []))
  .then((data) => { people = data; drawPeople(); })
  .catch(() => {});
restore();
