# PDF Sanitizer

A web page and an API in front of [complydoc](https://github.com/complydoc/complydoc):
upload a PDF, get back a copy that is safe to share or to hand to an AI. Nothing to
install on the user's side.

complydoc is the open source project created by [Duarte Cardoso](https://github.com/complydoc/complydoc).
All the sanitising is its work. This folder, by [Franco Dorrego](https://github.com/FranDorrego),
only adds the interface and the API around it, so the same result is one upload away.

## Run it

```bash
cd server
docker compose up -d --build
```

Open <http://localhost:8080>. That is the whole install: Docker is the only requirement.
The first build downloads the name model (about 305 MB) and takes a few minutes.

## What a sanitised PDF is

Each upload goes through complydoc's `clean_document(..., redact=True)`:

- every page is rendered to an image at 150 dpi,
- detected identifiers are painted over: names of people and organisations, IBANs,
  payment cards, tax and ID numbers, emails, phone numbers,
- the PDF is rebuilt from those images, with no text layer and no metadata. Hidden
  text, hidden instructions, attachments, scripts and form data are not carried over.

Two things to know. The text of the copy can no longer be selected or searched. And
detection is measured, not perfect: see complydoc's
[detection accuracy](https://complydoc.io/docs/explanation/accuracy/). The page says
both to its users.

## How it is built

One command starts seven containers that share one volume and publish one port:

| Service | Count | Does |
| --- | ---: | --- |
| `web` | 1 | nginx. Serves the page and passes `/api` to the API pool. The only published port. |
| `api` | 2 | FastAPI. Takes uploads, reports job status, serves downloads. |
| `worker` | 3 | Takes jobs off the queue and sanitises them, one PDF at a time each. |
| `cleaner` | 1 | Deletes every file 24 hours after upload. Requeues jobs whose worker died. Refreshes the GitHub activity shown in the credits. |

```text
browser ──► web (nginx :8080) ──► /            static page (web/)
                              └─► /api/*  ──►  api ×2 ──┐
                                                         ├── volume: files + queue (SQLite)
                                           worker ×3 ───┤
                                           cleaner ×1 ──┘
```

- **Same origin.** The page and the API live under one domain, so there is no CORS and
  nothing to configure when the domain changes.
- **The queue is a SQLite file** on the shared volume. Claiming a job is one atomic
  statement, so there is no broker to run.
- **Each job runs in a child process.** A PDF that exhausts memory or hangs is failed
  with a reason and the worker carries on. Long documents are sanitised ten pages
  at a time and joined, so memory stays bounded whatever the upload size.
- **It looks after itself.** Containers restart on failure, logs rotate, uploads are
  refused when the disk or the queue is full, uploads are rate limited per address,
  and the original upload is deleted as soon as its copy is ready.
- **Containers are locked down.** Non-root, read-only file system, no capabilities.

## The page's API

This is what the page talks to. It is not offered as a public API: complydoc is built to
run on the machine of whoever uses it, and its author keeps a hosted API for a separate,
paid product. The public site publishes no API reference and does not advertise these
routes. They are described here for whoever runs the stack on their own server.

A job id is random and unguessable, and it is the only credential. There is no way to
list jobs.

```bash
# 1. Upload: the PDF is the request body.
curl -X POST --data-binary @contract.pdf \
  "https://your-domain/api/jobs?filename=contract.pdf"
# {"id": "pfnax_NdmET08ytoFWVoFf3g", "status": "queued", "position": 1, ...}

# 2. Poll until "status" is "done" (or "failed", with an "error" code).
curl https://your-domain/api/jobs/pfnax_NdmET08ytoFWVoFf3g
# {"status": "done", "result": {"pages": 1, "masked": 7,
#   "categories": {"Person name": 2, "IBAN": 1, ...}, "unscanned": [],
#   "output_size": 65114}, "download_url": "/api/jobs/.../download", ...}

# 3. Download.
curl -o safe.pdf https://your-domain/api/jobs/pfnax_NdmET08ytoFWVoFf3g/download

# Optional: delete now instead of waiting 24 hours.
curl -X DELETE https://your-domain/api/jobs/pfnax_NdmET08ytoFWVoFf3g
```

| Method | Path | Returns |
| --- | --- | --- |
| `POST` | `/api/jobs?filename=&mode=` | `201` and the job. `413` too large, `415` wrong file type, `422` unknown mode, `429` too many uploads, `503` queue full, `507` disk full. |
| `GET` | `/api/jobs/{id}` | The job: `queued`, `processing`, `done` or `failed`. `404` once deleted. |
| `GET` | `/api/jobs/{id}/download` | The result. `409` until it is ready. |
| `DELETE` | `/api/jobs/{id}` | `204`. The job and its files are gone. |
| `GET` | `/api/config` | The limits of this instance and the file types each mode takes. |

### Modes

`mode` picks which of complydoc's functions the file goes through. The page at `/tools/`
has one box for each.

| `mode` | complydoc call | Takes | Gives back |
| --- | --- | --- | --- |
| `redact` (default) | `clean_document(redact=True)` | `.pdf` | A PDF rebuilt from page images with identifiers covered. |
| `text` | `load()` | `.pdf` `.docx` `.xlsx` `.pptx` `.html` `.md` `.txt` `.eml` | The text, identifiers masked and hidden text removed, as `.txt`. The job says whether hidden instructions were found and how many tokens the text is. |
| `copy` | `clean_document()` | `.docx` `.xlsx` `.pptx` `.html` `.md` `.txt` `.eml` | The same file, still editable, identifiers masked in place and metadata removed. |
| `audit` | `full_audit()` | the same as `text` | complydoc's report as JSON, with the readiness score in the job. |

Error codes on a failed job: `encrypted`, `invalid_pdf`, `too_many_pages`,
`page_too_large`, `out_of_memory`, `timeout`, `failed`.

## Settings

Copy `.env.example` to `.env`. Every line is optional.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SITE_URL` | `https://pdfsanitizer.arducloud.com` | Public address, for canonical links, the sitemap and `llms.txt`. |
| `WEB_PORT` | `8080` | Port published on the host. |
| `WEB_BIND` | `0.0.0.0` | Address it is published on. `127.0.0.1` behind a reverse proxy. |
| `API_REPLICAS` | `2` | API containers. |
| `WORKERS` | `3` | Processing containers. |
| `WORKER_MEMORY` | `2g` | Memory one worker may use. |
| `MAX_UPLOAD_MB` | `500` | Largest upload. |
| `MAX_PAGES` | `500` | Longest document. |
| `RETENTION_HOURS` | `24` | Hours a file is kept after upload. |
| `JOB_TIMEOUT_SECONDS` | `1800` | Longest one PDF may take. |
| `MIN_FREE_MB` | `1024` | Uploads are refused below this much free disk. |
| `MAX_QUEUE` | `200` | Uploads are refused above this many waiting jobs. |
| `NAME_MODEL` | `veil-mini` | Model that finds names. Empty builds without it. |

Sizing: a busy worker uses about 0.9 GB for a short PDF and 1.2 GB for a long one
(measured at 380 pages); the rest of the stack stays under 150 MB. A 4 GB machine runs
the defaults; on 2 GB set `WORKERS=1`. Leave disk for the uploads
you expect in a day: an upload is deleted once its copy is ready, the copy after 24 hours.

## Deploy on an ArduMaker VPS

1. **Docker.** In the VPS panel, install the **Docker** app from the app catalog.
2. **Code.** Clone the repository on the VPS and start it:

   ```bash
   git clone https://github.com/FranDorrego/complydoc.git
   cd complydoc/server
   printf 'WEB_BIND=127.0.0.1\nWEB_PORT=8080\n' > .env
   docker compose up -d --build
   ```

3. **Domain.** Add the domain to the VPS and point it at port `8080`. ArduMaker
   issues the certificate and proxies the domain to that port.
4. **Upload size.** The domain's nginx in front must let large uploads through. In
   the domain's nginx configuration, inside the `location /` that proxies to the port:

   ```nginx
   client_max_body_size 500m;
   proxy_request_buffering off;
   proxy_read_timeout 600s;
   proxy_send_timeout 600s;
   ```

   Without the first line, uploads over 1 MB fail with `413`.
5. **Cloudflare.** A subdomain of `arducloud.com` goes through Cloudflare's proxy, which
   refuses request bodies over 100 MB. Set `MAX_UPLOAD_MB=100` in `.env` there, so the
   page states the real limit. For the full 500 MB, use a domain of your own whose DNS
   record is not proxied.

`restart: unless-stopped` brings everything back after a reboot. Check it with:

```bash
docker compose ps
curl -s http://127.0.0.1:8080/api/health
```

The same four steps work on any Linux host with Docker and a reverse proxy.

## Operate

```bash
docker compose ps                                # what is running
docker compose logs -f worker cleaner            # what is happening
git pull && docker compose up -d --build         # update
docker compose up -d --scale worker=5            # more workers, for now
docker compose down                              # stop; files and queue are kept
docker compose down -v                           # stop and delete every file
```

## Files

```text
server/
├── compose.yaml          the stack
├── .env.example          every setting
├── Dockerfile            API, worker and cleaner image (complydoc from this checkout)
├── Dockerfile.web        builds the page with Vite, serves it with nginx
├── nginx/                reverse proxy configuration
├── app/
│   ├── api.py            HTTP API
│   ├── worker.py         processing loop
│   ├── sanitize.py       one PDF through complydoc
│   ├── cleaner.py        retention and recovery
│   ├── people.py         GitHub activity of the two authors, cached for the page
│   ├── db.py             the queue
│   └── config.py         settings
└── web/                  the pages: plain HTML, CSS and JS, bundled by Vite
    ├── index.html        the home page: the PDF sanitiser
    ├── tools.html        every tool, one box each
    ├── src/main.js       uploads, job status, downloads
    ├── src/i18n.js       every string, in English, Spanish and Portuguese
    ├── scripts/prerender.mjs   one HTML per language, sitemap, robots.txt, llms.txt
    ├── src/styles.css
    └── public/           logos, favicon, robots.txt
```

## Work on the page

The Docker build does this for you. To edit the page with hot reload, start the stack,
then:

```bash
cd server/web
npm install
npm run dev        # http://localhost:5173, with /api sent to the stack on :8080
```

The page uses system fonts, and the avatars and contribution calendars in the credits are
fetched by the server and cached, so a visitor's browser loads nothing from other sites.
The look (palette, grid, typed line, appear on scroll) follows ArduMaker's fronts. A
button in the header switches between the system's theme, light and dark.

## Search engines and AI crawlers

`npm run build` ends with `scripts/prerender.mjs`, which writes each page once per language
(Spanish at `/`, English at `/en/`, Portuguese at `/pt/`, and `tools/` under each) with every text already in the HTML, and adds what a crawler reads:

- a title, description, canonical address and `hreflang` alternates per language,
- Open Graph tags and a share image (`/og.png`),
- structured data: `WebApplication`, `FAQPage`, `HowTo`,
- `/sitemap.xml`, `/robots.txt` and `/llms.txt`.

Set `SITE_URL` in `.env` to the public address before building: it goes into all of them.

## Credits and licence

- **complydoc**, the engine: created by Duarte Cardoso. <https://complydoc.io/> ·
  <https://github.com/complydoc/complydoc>
- **This site**: Franco Dorrego. <https://github.com/FranDorrego>

PDF Sanitizer is an independent project, not a complydoc service. At the author's request
the site carries its own name, logo and domain, and credits the engine with a small
"Masked by complydoc" mark linking to <https://complydoc.io>. Keep it that way if you run
your own copy.

MIT, the same licence as complydoc. The name model, Veil 1 Mini, is Apache-2.0.
