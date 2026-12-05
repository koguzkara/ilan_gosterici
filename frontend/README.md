# ilangovtr/frontend — Türkiye Alan Haritası

React app that shows a map of Türkiye and lets you draw areas, highlight them,
name them and keep them in the browser. Everything runs client-side; the map
tiles and the app are free and need no API key.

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

---

## Features

- **Polygon drawing** — click to add vertices, double-click / Enter / *Bitir*
  to close, Backspace or *Geri al* to remove the last vertex, Esc to cancel.
  Live vertex count and approximate area while drawing.
- **Rectangle drawing** — click one corner, then the opposite corner.
- **Highlighting** — every area keeps a colour; the selected area gets a
  stronger stroke and fill, hovering raises it as well. Clicking an area in the
  sidebar or on the map selects it.
- **Manage areas** — rename, cycle the colour, zoom to the area, delete.
- **Persistence** — areas are saved to `localStorage` on every change and
  reloaded on start. No account, no backend.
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
  App.tsx                  state, drawing flow, import/export, sidebar
  types.ts                 Area, DrawMode, LatLngTuple
  lib/geo.ts               GeoJSON conversion, spherical area, normalisation
  components/TurkiyeMap.tsx map, tile layer, draw preview, area rendering
  components/Icon.tsx      inline SVG icons
  styles.css               layout and theme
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

- **Tiles** come from `tile.openstreetmap.org` under the
  [OSM tile usage policy](https://operations.osmfoundation.org/policies/tiles/).
  It is fine for development and light use; a production deployment should use
  a dedicated tile provider or self-hosted tiles.
- **No backend.** Areas live in one browser profile. Export/import is the way
  to move them between machines. Clearing site data removes them.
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
