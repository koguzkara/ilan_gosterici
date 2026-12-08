# ilangovtr/frontend — Emlak İlan Haritası

React app that shows ilan.gov.tr Emlak notices on a Türkiye map. Pick a city and
one or more counties; the app fetches the collected notices from the local API
and places them on the map (approximate, from the address text). It also keeps
the original drawing tools for highlighting your own areas.

The map UI runs in the browser; ilan data comes from the local FastAPI backend
(`../backend/serve.py`). Map tiles are OpenStreetMap.

**Stack:** React 19 + TypeScript + Vite, [Leaflet](https://leafletjs.com) via
`react-leaflet`, OpenStreetMap raster tiles.

---

## Run

```bash
cd ilangovtr/frontend
npm install
npm run dev      # http://localhost:5173
npm run build    # type-check + production bundle in dist/
npm run preview
```

### Backend API URL

The app reads the backend base URL from the `VITE_API_BASE` environment variable
(no trailing slash). Default: `http://127.0.0.1:8787` in dev, same-origin in
production.

```bash
cp .env.example .env          # then edit VITE_API_BASE
# or inline:
VITE_API_BASE=https://api.example.com npm run dev
VITE_API_BASE=https://api.example.com npm run build
```

Vite exposes only variables prefixed with `VITE_`. The value is baked in at
build time, so rebuild after changing it.

---

## Features

- **İlanlar** — pick a city and one or more counties; notices are fetched from
  the local backend (`/api/ilans`), cached per county, and shown as pins with a
  detail panel. "Yenile" forces a refresh.
- **TKGM Parsel Sorgu paneli** — selecting an ilan opens TKGM Parsel Sorgu next
  to the map (resizable splitter). It resolves il/ilçe/mahalle(köy)+ada+parsel
  via `/api/parsel-sorgu` to a TKGM idari URL; if info is missing/unresolved it
  falls back to the ilan's map coordinates (`#ara/cografi/<lat>/<lon>`). The
  iframe is cleared on each new selection; "Yeni sekmede aç" is available.
- **Polygon drawing** — click to add vertices, double-click / Enter / *Bitir*
  to close, Backspace or *Geri al* to remove the last vertex, Esc to cancel.
  Live vertex count and approximate area while drawing.
- **Rectangle drawing** — click one corner, then the opposite corner.
- **Highlighting** — every area keeps a colour; the selected area gets a
  stronger stroke and fill, hovering raises it as well. Clicking an area in the
  sidebar or on the map selects it.
- **Manage areas** — rename, cycle the colour, zoom to the area, delete.
- **Persistence** — drawn areas and the city/county selection are saved to
  `localStorage` and restored on start.
- **GeoJSON in/out** — import `FeatureCollection`, `Feature`, `Polygon`,
  `MultiPolygon` or `GeometryCollection`; export everything with names and
  colours as a `FeatureCollection`.
- **Area measurement** — spherical polygon area (Turf's ring formula), shown in
  m² / km² and totalled in the sidebar.
- **Responsive** — desktop sidebar next to the map; on narrow screens the map
  stays on top and the panel moves below.

Keyboard: `Esc` cancel · `Enter` finish polygon · `Backspace` undo last vertex.
Shortcuts are ignored while typing in an input.

---

## Structure

```
src/
  App.tsx                  state, ilan selection/fetch, drawing, import/export
  types.ts                 Area/ilan/city/county types
  lib/api.ts               backend API client (VITE_API_BASE)
  lib/geo.ts               GeoJSON conversion, spherical area, normalisation
  lib/ilans.ts             town colors and formatting helpers
  components/TurkiyeMap.tsx map, tile layer, ilan markers, draw preview, areas
  components/Icon.tsx      inline SVG icons
  styles.css               layout and theme
  vite-env.d.ts            Vite env typing (VITE_API_BASE)
```

### Data shape

```ts
interface Area {
  id: string;             // crypto.randomUUID()
  name: string;           // "Alan 1", editable
  color: string;          // hex, from an 8-colour palette
  geometry: GeoJSON.Polygon;
  createdAt: string;      // ISO timestamp
}
```

Storage key: `turkiye-alan-haritasi:v1`. GeoJSON coordinates are `[lng, lat]`,
as the spec requires; the UI converts to Leaflet's `[lat, lng]`.

---

## Notes and limits

- **Backend required for ilanlar.** The ilans view reads from the local API
  (`VITE_API_BASE`, default `http://127.0.0.1:8787`). If the API is unreachable,
  the UI shows the failing request URL.
- **Tiles** come from `tile.openstreetmap.org` under the
  [OSM tile usage policy](https://operations.osmfoundation.org/policies/tiles/).
  It is fine for development and light use; a production deployment should use
  a dedicated tile provider or self-hosted tiles.
- **Drawn areas are local only.** Areas live in one browser profile. Export/import
  is the way to move them between machines. Clearing site data removes them.
- **Geometry is simple polygons.** Holes in imported polygons are dropped, and
  a `MultiPolygon` becomes one area per part. Area editing after creation is
  limited to moving/deleting the whole area — vertex editing is not built yet.
- **No province borders yet.** Adding the 81-province GeoJSON as a reference
  layer is the natural next step for area selection by province.

---

## Possible next steps

1. Province/district boundary overlay from a free GeoJSON source.
2. Vertex editing (drag handles) for saved areas.
3. Backend storage for `ilangovtr` (notices linked to drawn areas).
4. Search box (Nominatim) and coordinate display.
5. Share/permalink that encodes the areas in the URL.
