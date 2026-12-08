# ilangovtr

Collector for **[ilan.gov.tr](https://www.ilan.gov.tr)** — the official Turkish
announcements portal run by Basın İlan Kurumu. It publishes public tenders
(`İhale`), enforcement/court sales (`İcra`, `UYAP E-Satış`), legal notices
(`Tebligat`) and public-sector job postings (`Personel`) from authorities across
the country.

**Status: working prototype.** The client, an Emlak collector, a small FastAPI
server and the Leaflet app that shows the notices on a map are built and verified
against the live portal (2026-12-01). Storage is JSON files under `.cache/`, not
Postgres yet.

---

## What passes through it

| Notice type | `ats` id | Example payload |
|---|---|---|
| İcra (enforcement sales) | `2` | vehicles, real estate, machinery |
| İhale (public tenders) | `3` | goods/services/works procurement |
| Tebligat (legal notices) | `4` | court summons, bankruptcy notices |
| Personel (staff) | `5` | public-sector recruitment |

Notice *category* is a separate filter (`txv`); the collector uses `Emlak = 1`.

---

## Layout

| File | What it is |
|---|---|
| `backend/ilan_client.py` | Standard-library client: `IlanClient.search()`, `iter_ads()`, `get_ad()`, `list_cities()`, `list_counties()`, `html_to_text()`. Also usable as a CLI. |
| `backend/collect_emlak.py` | Collection library + CLI: per-county search, detail parsing, geocoding. `collect_county()` / `merge_feeds()` are what the server calls. |
| `backend/serve.py` | FastAPI (uvicorn) read-only API (`0.0.0.0:8787` by default) for cities, counties and county notices, with a disk cache and request/collect timing logs. Can also serve the built app. |
| `backend/tkgm.py` | Resolves il/ilçe/mahalle+ada+parsel to a TKGM Parsel Sorgu URL (and falls back use-case: coordinate URL). |
| `backend/requirements.txt` | Python deps for the API server (`fastapi`, `uvicorn`). |
| [`frontend/`](frontend/README.md) | React 19 + TypeScript + Leaflet app: city/county selection, notices on a Türkiye map, plus drawing/highlighting areas. |
| `.cache/geocode.json` | Nominatim results cache (created on first run, safe to delete). |
| `.cache/collect/` | One cached feed per `<cityId>-<countyId>.json`. |
| `.cache/ref/` | Cached city/county reference lists. |

---

## Usage

### The client

```bash
# free-text search in Mersin (city id 67)
python3 backend/ilan_client.py --search arsa --city-id 67 --page-size 10

# only Emlak (category 1)
python3 backend/ilan_client.py --search "Bozyazı" --city-id 67 --category-id 1

# one notice with HTML and extracted text
python3 backend/ilan_client.py --detail 2305119

# add --json for raw JSON instead of pretty output
```

From Python:

```python
from ilan_client import IlanClient

client = IlanClient()
page = client.search(text="arsa", city_id=67, category_id=1, page_size=20)
print(page.total, [ad["title"] for ad in page.ads])

detail = client.get_ad(page.ads[0]["id"])
print(detail["content_text"])
```

`iter_ads()` pages through results. The portal caps a page at 50 and, for deep
`skipCount`, starts repeating pages; prefer a `q` text search over paging an
entire province.

### The Emlak collector

```bash
cd ilangovtr
python3 backend/collect_emlak.py --city Mersin --towns Anamur Bozyazı   # to stdout
python3 backend/collect_emlak.py --city 67 --all-towns --days 30 --out /tmp/feed.json
python3 backend/collect_emlak.py --city Antalya --towns Kaş --no-geocode
```

It searches each county by name (`q=Anamur`, `aci=67`, `txv=1`), merges the
results by portal id, fetches each detail once and keeps only notices whose body
actually names the target county. Output goes to stdout unless `--out` is given.
The app does not read these files: it goes through `backend/serve.py`.

A single-county feed looks like:

```json
{
  "generated_at": "2026-12-01T18:07:05+00:00",
  "city": { "id": 67, "name": "Mersin", "plate": 33 },
  "county": { "id": 9781, "name": "Anamur" },
  "counts": { "found": 8, "kept": 3, "skipped": 5 },
  "ads": [
    {
      "id": "2284463",
      "ad_no": "ILN02591083",
      "title": "Mersin Anamur'da 2+1 daire icradan satılıktır",
      "advertiser": "ANAMUR İCRA DAİRESİ MÜDÜRLÜĞÜ",
      "city": "Mersin",
      "town": "Anamur",
      "neighbourhood": "İskele",
      "mevkii": "İskele Civarı",
      "ada": "942",
      "parsel": "",
      "address": "Mersin, Anamur, İskele Mahallesi, İskele Civarı Mevkii, 942 ada",
      "lat": 36.0734929,
      "lon": 32.8693379,
      "location_label": "İskele, Anamur, Mersin, ...",
      "location_precision": "mahalle",
      "published_at": null,
      "url": "https://www.ilan.gov.tr/ilan/2284463/...",
      "price": "3.750.000 ₺",
      "area_m2": 857.16,
      "property_type": "Daire",
      "summary": "Anamur İlçesi, İskele Mahallesi, ..."
    }
  ]
}
```

### The API server

```bash
cd ilangovtr
pip install -r backend/requirements.txt           # fastapi + uvicorn
python3 backend/serve.py                          # API on http://0.0.0.0:8787
python3 backend/serve.py --static frontend/dist   # API + built app on one port
python3 backend/serve.py --ttl 3600               # rebuild county caches after an hour
```

| Endpoint | Returns |
|---|---|
| `GET /api/health` | `{ ok, cache, ttl_seconds, days, max_per_county, metrics }` |
| `GET /api/cities` | `[{ id, name, plate }]` (84 entries, including Northern Cyprus) |
| `GET /api/counties?cityId=67` | `[{ id, name }]` for that city |
| `GET /api/ilans?cityId=67&countyIds=9781,9783` | merged feed `{ generated_at, source, city, counties, counts, ads, metrics }` |
| `GET /api/parsel-sorgu?il=...&ilce=...&mahalle=...&ada=...&parsel=...` | `{ ok, tkgm_url, matched, error, metrics }` for the TKGM panel |

Each county is collected and cached separately
(`.cache/collect/<cityId>-<countyId>.json`, 6 h TTL). `refresh=1` re-collects the
requested counties; `days=` overrides the 60-day window (max 365). Collection is
serialised and the API is unauthenticated; it binds to `0.0.0.0` by default, so
only expose it on trusted networks.

API responses include timing: `X-Response-Time-Ms` header on all responses, plus
`metrics` in `/api/health` and `/api/ilans` (per-county cache/collect/refresh
durations and counts). CORS is open (`*`) for the read-only API.

### The app

```bash
cd frontend
npm install
npm run dev      # http://localhost:5173, talks to the API on :8787
npm run build    # tsc -b && vite build — the check
```

Set `VITE_API_BASE` when the API is not on `http://127.0.0.1:8787`. See
[`frontend/README.md`](frontend/README.md) for the UI and map details.

When an ilan is selected, the right panel opens the TKGM Parsel Sorgu page next
to the map (resizable splitter). The frontend asks
`/api/parsel-sorgu` to resolve `il/ilçe/mahalle(köy)/ada/parsel` into a TKGM
idari URL (`#ara/idari/...`). If parcel info is missing or cannot be resolved, it
falls back to the ilan's map coordinates (`#ara/cografi/<lat>/<lon>`). The iframe
is cleared on every new selection; "Yeni sekmede aç" opens the same URL.


---

## How a location is derived

1. **Search** — the portal's `cty` (county) filter is ignored by the backend, so
   the collector searches by town *name* and then verifies the result in the
   detail text.
2. **Parse** — Turkish court-sale notices print the address in the body, e.g.
   `Mersin ili, Bozyazı İlçesi, Beyreli Mahallesi, Karabucak Mevkii, 473 ada, 12 parsel`.
   `parse_location()` extracts town, mahalle, mevkii, ada, parsel and area.
   `addressCountyName` from the search result is *not* used: it is often the
   courthouse's county (an Anamur property sold by a Bozyazı court, or the other
   way round).
3. **Geocode** — Nominatim (OSM) is asked for `"{mahalle}, {town}, {city}"`,
   then `"{mevkii}, {town}, {city}"`, then `"{town}, {city}"`, then
   `"{city}, Türkiye"`. The first hit wins and sets `location_precision`
   (`mahalle` / `mevkii` / `ilçe` / `il`). Results are cached in
   `.cache/geocode.json`, one request per 1.1 s with a real `User-Agent`, as the
   usage policy asks.
4. **Fallback** — when nothing matches, the pin goes to the Türkiye centre
   (`39.0, 35.0`) with precision `il`, and the app marks it as approximate.

There are no parcel-level coordinates in the notices, so pins are
neighbourhood-level, not per-parcel.

---

## Endpoints

Both are internal endpoints of the portal's Angular UI, not a documented API.
`backend/ilan_client.py` sends the browser-ish headers the site expects
(`x-request-origin: IGT-UI`, an `origin`/`referer`, a desktop user agent).

### Search — `POST /api/api/services/app/Ad/AdsByFilter`

```json
{
  "keys": { "q": ["arsa"], "aci": [67], "txv": [1], "ppdmin": ["01.11.2026"] },
  "skipCount": 0,
  "maxResultCount": 20
}
```

| Search key | Meaning |
|---|---|
| `q` / `t` / `c` | free text / title / content |
| `ats` | notice type id (see table above) |
| `aci` | city (province) id — Mersin `67` |
| `cty` | county id — accepted but not applied by the backend |
| `txv` | category id — Emlak `1` |
| `ppdmin` / `ppdmax` | publish date range, `DD.MM.YYYY` |
| `prmin` / `prmax` | price range, for priced ads |

Response `result` holds `numFound`, `ads[]`, `categories[]` and `cityCounts[]`.
`maxResultCount` is capped at 50; deeper pages repeat themselves.

### Detail — `GET /api/api/services/app/AdDetail/GetAdDetail?id=<id>`

Returns `result.content` as the original HTML (no plain-text field) plus
`advertiserName`, `advertiserCode`, `adSourceName`, `urlStr`, `hitCount`,
`isArchived` and `categories`. `html_to_text()` turns the HTML into one block
per line.

### Reference — `GET /api/api/services/app/AddressCity/GetAll` and
`AddressCounty/GetAll?AddressCityId=<id>`

ABP-style paged lists (`SkipCount`, `MaxResultCount`, `totalCount`, `items`).
Mersin counties: Anamur `9781`, Bozyazı `9783`.

---

## Limits and caveats

- **Not an official API.** Endpoints can change or start rejecting requests
  without notice.
- **Short retention.** The portal keeps roughly the last month of notices; it is
  not an archive, so a useful dataset needs scheduled collection.
- **Rate limiting.** The client keeps at least 0.5 s between requests and retries
  429/5xx with backoff (3 attempts). Do not add parallel crawling.
- **Pins are approximate.** Geocoding resolves a mahalle/mevkii, not the parcel;
  OSM data is thinner in rural Mersin, and sometimes only the district centre
  matches.
- **Small sample.** On 2026-12-01 Anamur had 8 Emlak hits in a 60-day window
  (3 kept) and Bozyazı 6 (5 kept); the rest were addressed to other counties.
- **Personal data.** `Tebligat` notices contain names and national IDs; treat any
  copy as sensitive.

## Proposed Postgres storage (not implemented)

Following the workspace convention: Postgres `pricecrawler` on **5433**, one
table per grain, provenance kept, upserts on natural keys.

```
ilan_notice
  id (portal id, PK), ad_no UNIQUE, title, advertiser, advertiser_code,
  city, county, ad_type, source (BIK | UYAP), publish_date,
  url, first_seen_at, last_seen_at, is_archived

ilan_detail
  notice_id FK, fetched_at, content_html, content_text, hit_count

ilan_ingest_runs
  id, run_id, run_date, status, pages, rows_new, rows_seen, message
```

`ad_no` is the dedupe key: the portal keeps roughly the last month of notices,
so a daily sweep + `ad_no` upsert is enough to build a continuous archive.
Details are fetched once per new notice, not on every sweep.

---

## Roadmap

1. Store results in Postgres instead of `frontend/public/ilans.json`.
2. Schedule `backend/collect_emlak.py` (launchd, like the price pipeline) and keep a
   history instead of only the current feed.
3. Add the other notice types and categories to the same table.
4. Better locations: district/mahalle boundary overlays, and parcel lookup from
   the TKGM open data when an ada/parsel is known.
5. Wire into `scripts/daily_ingest.sh` with an `ingest_runs` row
   (source `ilan.gov.tr`), like the other collectors.
