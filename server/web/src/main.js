// Upload each PDF on its own, follow its job, offer the download.
// Job ids are kept in localStorage so a reload shows the same list until they expire.
import "@fontsource-variable/bricolage-grotesque";
import "@fontsource-variable/inter";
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

function pickLanguage() {
  const asked = new URLSearchParams(location.search).get("lang");
  const saved = localStorage.getItem("lang");
  const browser = (navigator.language || "en").slice(0, 2);
  return [asked, saved, browser].find((code) => code in I18N) || "en";
}

function apiSample() {
  const o = location.origin;
  const line = (cls, text) => { const s = document.createElement("span"); s.className = cls; s.textContent = text; return s; };
  const code = $("apiSample");
  code.textContent = "";
  code.append(
    line("c", "# 1. upload\n"),
    "curl -X POST --data-binary @contract.pdf \\\n  ", line("s", `"${o}/api/jobs?filename=contract.pdf"`), "\n",
    line("c", '# → {"id": "…", "status": "queued", …}\n\n'),
    line("c", '# 2. poll until "status" is "done"\n'),
    "curl ", line("s", `${o}/api/jobs/ID`), "\n\n",
    line("c", "# 3. download\n"),
    "curl -o safe.pdf ", line("s", `${o}/api/jobs/ID/download`),
  );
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
  apiSample();
  items.forEach(render);
}

// ---- formatting ---------------------------------------------------------------
function bytes(n) {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
function remaining(expiresAt) {
  const minutes = Math.max(0, Math.round((expiresAt * 1000 - Date.now()) / 60000));
  return minutes >= 60 ? `${Math.round(minutes / 60)} h` : `${minutes} min`;
}

// ---- list -----------------------------------------------------------------------
function statusText(item) {
  if (item.state === "uploading") return t("uploading", { p: item.progress });
  if (item.state === "queued") return t("queued", { n: item.job?.position ?? 1 });
  if (item.state === "processing") return t("processing");
  if (item.state === "failed") return terr(item.error);
  const r = item.job.result || {};
  const text = t("doneShort", { masked: r.masked ?? 0, pages: r.pages ?? "?", size: bytes(r.output_size ?? 0) });
  return `${text} · ${t("expires", { t: remaining(item.job.expires_at) })}`;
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
  li.className = `file ${item.state}`;
  li.textContent = "";

  const done = item.state === "done";
  li.append(el("span", "badge", done ? "✓" : item.state === "failed" ? "!" : "PDF"));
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

  // Three steps: upload, sanitise, ready.
  const stage = { uploading: 0, queued: 1, processing: 1, done: 3 }[item.state] ?? 0;
  const steps = el("div", "steps");
  ["stepUpload", "stepClean", "stepReady"].forEach((key, index) => {
    const live = index === stage && item.state !== "uploading";
    const step = el("span", `step${index < stage ? " full" : ""}${live ? " live" : ""}`);
    const track = el("i");
    const barFill = el("b");
    if (index === 0 && item.state === "uploading") barFill.style.width = `${item.progress}%`;
    track.append(barFill);
    step.append(track, t(key));
    steps.append(step);
  });
  li.append(steps);

  if (done) {
    const r = item.job.result || {};
    const chips = el("div", "chips");
    for (const [label, count] of Object.entries(r.categories || {}).slice(0, 8)) {
      const chip = el("span", "chip", I18N[lang].cats[label] ?? label);
      chip.append(" ", el("b", "", `×${count}`));
      chips.append(chip);
    }
    if (!r.masked) chips.append(el("span", "chip warn", t("nothing")));
    if ((r.unscanned || []).includes("person_name")) chips.append(el("span", "chip warn", t("doneNoNames")));
    li.append(chips);
  }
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
    item.el.querySelector(".step b").style.width = `${item.progress}%`;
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

// ---- the hero animation ---------------------------------------------------------------
function runDemo() {
  const demo = $("demo");
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return demo.classList.add("on");
  const cycle = () => {
    demo.classList.remove("off");
    demo.classList.add("on");
    setTimeout(() => {
      demo.classList.add("off");
      demo.classList.remove("on");
      setTimeout(cycle, 1100);
    }, 6500);
  };
  setTimeout(cycle, 600);
}

// ---- wiring -----------------------------------------------------------------------------
const drop = $("drop");
const picker = $("picker");
picker.onchange = () => { add(picker.files); picker.value = ""; };
drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); picker.click(); } };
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

document.querySelectorAll(".langs button").forEach((b) => {
  b.onclick = () => { localStorage.setItem("lang", b.dataset.lang); applyLanguage(b.dataset.lang); };
});
$("copy").onclick = async () => {
  await navigator.clipboard.writeText($("apiSample").textContent).catch(() => {});
  $("copy").textContent = t("copied");
  setTimeout(() => ($("copy").textContent = t("copy")), 1500);
};
setInterval(() => items.filter((i) => i.state === "done").forEach(render), 60000);

applyLanguage(pickLanguage());
runDemo();
fetch("/api/config")
  .then((res) => (res.ok ? res.json() : limits))
  .then((data) => { limits = data; applyLanguage(lang); })
  .catch(() => {});
restore();
