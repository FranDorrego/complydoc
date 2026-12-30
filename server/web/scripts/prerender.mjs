// After `vite build`: write the page once per language, with every text in the HTML.
//
// The page fills its texts with JavaScript, which a search engine or an AI crawler may
// not run. This writes dist/index.html (English), dist/es/ and dist/pt/ with the texts
// already in place, plus what a crawler looks for: canonical and alternate addresses,
// Open Graph tags, structured data, a sitemap, robots.txt and llms.txt.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { I18N } from "../src/i18n.js";

const SITE = (process.env.SITE_URL || "https://complydoc.arducloud.com").replace(/\/$/, "");
const DIST = new URL("../dist/", import.meta.url);
const LIMITS = { mb: 500, h: 24, pages: 500 };
const PATHS = { en: "/", es: "/es/", pt: "/pt/" };
const LOCALES = { en: "en_US", es: "es_ES", pt: "pt_PT" };

const fill = (text) => text.replace(/\{(\w+)\}/g, (_, key) => LIMITS[key] ?? `{${key}}`);
const esc = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

function structuredData(lang, t) {
  const url = SITE + PATHS[lang];
  const duarte = { "@type": "Person", name: "Duarte Cardoso", url: "https://github.com/duartecaldascardoso" };
  const franco = { "@type": "Person", name: "Franco Dorrego", url: "https://francodorrego.com/" };
  return [
    {
      "@context": "https://schema.org",
      "@type": "WebApplication",
      name: "complydoc PDF Sanitizer",
      alternateName: ["PDF Sanitizer", "complydoc online"],
      url,
      inLanguage: lang,
      description: fill(t.pageDesc),
      applicationCategory: "SecurityApplication",
      operatingSystem: "Any",
      browserRequirements: "Requires JavaScript",
      isAccessibleForFree: true,
      offers: { "@type": "Offer", price: "0", priceCurrency: "EUR" },
      featureList: t.tags,
      license: "https://opensource.org/licenses/MIT",
      creator: franco,
      isBasedOn: {
        "@type": "SoftwareSourceCode",
        name: "complydoc",
        description: "Open source secure document loader for Python.",
        codeRepository: "https://github.com/complydoc/complydoc",
        url: "https://complydoc.io/",
        programmingLanguage: "Python",
        license: "https://opensource.org/licenses/MIT",
        author: duarte,
      },
    },
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      inLanguage: lang,
      mainEntity: t.faq.map(([question, answer]) => ({
        "@type": "Question",
        name: question,
        acceptedAnswer: { "@type": "Answer", text: fill(answer) },
      })),
    },
    {
      "@context": "https://schema.org",
      "@type": "HowTo",
      name: t.howTitle,
      inLanguage: lang,
      step: [1, 2, 3].map((n) => ({ "@type": "HowToStep", name: t[`how${n}t`], text: fill(t[`how${n}`]) })),
    },
  ];
}

function head(lang, t) {
  const url = SITE + PATHS[lang];
  const alternates = Object.entries(PATHS)
    .map(([code, path]) => `<link rel="alternate" hreflang="${code}" href="${SITE}${path}">`)
    .concat(`<link rel="alternate" hreflang="x-default" href="${SITE}/">`);
  return [
    `<link rel="canonical" href="${url}">`,
    ...alternates,
    `<meta name="robots" content="index, follow, max-image-preview:large">`,
    `<meta name="author" content="Franco Dorrego">`,
    `<meta name="keywords" content="complydoc, PDF sanitizer, sanitize PDF, redact PDF, remove metadata, PII, hidden text, prompt injection">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="complydoc PDF Sanitizer">`,
    `<meta property="og:title" content="${esc(t.pageTitle)}">`,
    `<meta property="og:description" content="${esc(fill(t.pageDesc))}">`,
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:image" content="${SITE}/og.png">`,
    `<meta property="og:image:width" content="1200">`,
    `<meta property="og:image:height" content="630">`,
    `<meta property="og:locale" content="${LOCALES[lang]}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<script type="application/ld+json">${JSON.stringify(structuredData(lang, t)).replace(/</g, "\\u003c")}</script>`,
  ].join("\n  ");
}

function page(template, lang) {
  const t = { ...I18N.en, ...I18N[lang] };
  let html = template
    .replace('<html lang="en">', `<html lang="${lang}">`)
    .replace(/<title>[^<]*<\/title>/, `<title>${esc(t.pageTitle)}</title>`)
    .replace(/(<meta name="description" content=")[^"]*"/, `$1${esc(fill(t.pageDesc))}"`)
    .replace("<!--seo-->", head(lang, t))
    // Every element marked data-i18n gets its text.
    .replace(/(<([a-z0-9]+)\b[^>]*\bdata-i18n="(\w+)"[^>]*>)[^<]*(<\/\2>)/g, (all, open, _tag, key, close) =>
      typeof t[key] === "string" ? open + esc(fill(t[key])) + close : all)
    .replace('<ul class="tags" id="tags"></ul>',
      `<ul class="tags" id="tags">${t.tags.map((tag) => `<li>${esc(tag)}</li>`).join("")}</ul>`)
    .replace('<div id="faq"></div>',
      `<div id="faq">${t.faq.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(fill(a))}</p></details>`).join("")}</div>`)
    .replace('<small id="limits"></small>', `<small id="limits">${esc(fill(t.limits))}</small>`);
  // The header's home link stays in the visitor's language.
  html = html.replace('<a class="brand" href="/"', `<a class="brand" href="${PATHS[lang]}"`);
  return html;
}

const template = readFileSync(new URL("index.html", DIST), "utf8");
for (const lang of Object.keys(PATHS)) {
  const folder = new URL(`.${PATHS[lang]}`, DIST);
  mkdirSync(folder, { recursive: true });
  writeFileSync(new URL("index.html", folder), page(template, lang));
}

const today = new Date().toISOString().slice(0, 10);
writeFileSync(new URL("sitemap.xml", DIST),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n` +
  Object.values(PATHS).map((path) =>
    `  <url><loc>${SITE}${path}</loc><lastmod>${today}</lastmod>` +
    Object.entries(PATHS).map(([code, alt]) => `<xhtml:link rel="alternate" hreflang="${code}" href="${SITE}${alt}"/>`).join("") +
    `</url>`).join("\n") + `\n</urlset>\n`);

writeFileSync(new URL("robots.txt", DIST),
  `User-agent: *\nAllow: /\nAllow: /api/docs\nDisallow: /api/\n\nSitemap: ${SITE}/sitemap.xml\n`);

const en = I18N.en;
writeFileSync(new URL("llms.txt", DIST), `# complydoc PDF Sanitizer

> ${fill(en.pageDesc)}

This site is a hosted web interface and API for complydoc, the open source (MIT) secure
document loader for Python created by Duarte Cardoso. The interface and API were built by
Franco Dorrego with the author's agreement. It is not the official complydoc site, which
is https://complydoc.io/.

## What it does

${fill(en.faq[0][1])}

It covers: ${en.tags.join(", ")}.

Limits: PDF only, up to ${LIMITS.mb} MB and ${LIMITS.pages} pages per file. Files are deleted after ${LIMITS.h} hours.
The result is image-only: its text cannot be selected. No detector finds everything.

## How to use it

1. ${en.how1t}: ${fill(en.how1)}
2. ${en.how2t}: ${fill(en.how2)}
3. ${en.how3t}: ${fill(en.how3)}

## API (no key)

- POST ${SITE}/api/jobs?filename=NAME.pdf with the PDF as the request body: returns a job with an "id".
- GET ${SITE}/api/jobs/ID: "status" is queued, processing, done or failed.
- GET ${SITE}/api/jobs/ID/download: the sanitized PDF.
- DELETE ${SITE}/api/jobs/ID: delete it now.
- Reference: ${SITE}/api/docs

## Questions

${en.faq.map(([q, a]) => `### ${q}\n\n${fill(a)}`).join("\n\n")}

## Links

- [complydoc, the engine](https://github.com/complydoc/complydoc): source code, MIT
- [complydoc documentation](https://complydoc.io/docs/)
- [complydoc benchmarks](https://complydoc.io/models/)
- [Source of this site](https://github.com/FranDorrego/complydoc/tree/main/server)
- Pages: [English](${SITE}/) · [Español](${SITE}/es/) · [Português](${SITE}/pt/)
`);

console.log(`prerender: / /es/ /pt/, sitemap.xml, robots.txt, llms.txt for ${SITE}`);
