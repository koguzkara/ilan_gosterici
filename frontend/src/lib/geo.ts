import type { Polygon } from 'geojson';
import type { LatLngTuple } from '../types';

const EARTH_RADIUS_KM = 6371.0088;
const DEG = Math.PI / 180;

/** Build a closed GeoJSON polygon from map points. The last point is repeated. */
export function polygonFromPoints(points: LatLngTuple[]): Polygon {
  const ring = points.map(([lat, lng]) => [lng, lat]);
  ring.push(ring[0]);
  return { type: 'Polygon', coordinates: [ring] };
}

/** Outer ring back as Leaflet-style [lat, lng] pairs, closing point removed. */
export function polygonPoints(polygon: Polygon): LatLngTuple[] {
  const ring = polygon.coordinates[0] ?? [];
  const open = ring.slice(0, -1);
  return open.map(([lng, lat]) => [lat, lng]);
}

/** Spherical ring area in km² (same approximation as Turf's area). */
export function polygonAreaKm2(polygon: Polygon): number {
  const ring = polygon.coordinates[0] ?? [];
  if (ring.length < 4) return 0;
  let total = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    const [lng1, lat1] = ring[i];
    const [lng2, lat2] = ring[i + 1];
    total += (lng2 - lng1) * DEG * (2 + Math.sin(lat1 * DEG) + Math.sin(lat2 * DEG));
  }
  return Math.abs((total * EARTH_RADIUS_KM * EARTH_RADIUS_KM) / 2);
}

export function formatArea(km2: number): string {
  if (!Number.isFinite(km2) || km2 <= 0) return '0 m²';
  if (km2 < 1) {
    return `${Math.round(km2 * 1_000_000).toLocaleString('tr-TR')} m²`;
  }
  if (km2 < 100) {
    return `${km2.toLocaleString('tr-TR', { maximumFractionDigits: 2 })} km²`;
  }
  return `${Math.round(km2).toLocaleString('tr-TR')} km²`;
}

export function removeNearDuplicates(points: LatLngTuple[]): LatLngTuple[] {
  const kept: LatLngTuple[] = [];
  for (const point of points) {
    const last = kept[kept.length - 1];
    if (last) {
      const dy = point[0] - last[0];
      const dx = point[1] - last[1];
      // ~1 metre at Turkish latitudes; also drops the duplicate click pairs
      // that a double-click fires before `dblclick`.
      if (Math.abs(dy) < 1e-5 && Math.abs(dx) < 1e-5) continue;
    }
    kept.push(point);
  }
  // A closing click on the first vertex should not be stored twice.
  if (kept.length > 3) {
    const [first] = kept;
    const last = kept[kept.length - 1];
    if (Math.abs(first[0] - last[0]) < 1e-5 && Math.abs(first[1] - last[1]) < 1e-5) {
      kept.pop();
    }
  }
  return kept;
}

/** Normalise one GeoJSON polygon: close the ring and drop invalid rings. */
export function normalisePolygon(polygon: Polygon): Polygon | null {
  const ring = polygon.coordinates?.[0];
  if (!Array.isArray(ring)) return null;
  const valid = ring.filter(
    (coord): coord is [number, number] =>
      Array.isArray(coord) &&
      coord.length >= 2 &&
      Number.isFinite(coord[0]) &&
      Number.isFinite(coord[1]),
  );
  if (valid.length < 3) return null;
  const closed = [...valid];
  const [firstLng, firstLat] = closed[0];
  const [lastLng, lastLat] = closed[closed.length - 1];
  if (firstLng !== lastLng || firstLat !== lastLat) closed.push([firstLng, firstLat]);
  return { type: 'Polygon', coordinates: [closed] };
}
