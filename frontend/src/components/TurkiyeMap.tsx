import { useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import {
  CircleMarker,
  MapContainer,
  Polygon,
  Polyline,
  Popup,
  Rectangle,
  TileLayer,
  useMap,
  useMapEvents,
} from 'react-leaflet';
import L from 'leaflet';
import type { LeafletMouseEvent } from 'leaflet';
import type { Area, DrawMode, IlanAd, LatLngTuple } from '../types';
import { formatNumber, townColor } from '../lib/ilans';

interface FocusTarget {
  id: string;
  nonce: number;
}

interface TurkiyeMapProps {
  areas: Area[];
  mode: DrawMode;
  draft: LatLngTuple[];
  selectedId: string | null;
  focus: FocusTarget | null;
  ilans: IlanAd[];
  /** Changes when the city/county selection changes, to re-frame the map. */
  fitKey: string;
  selectedIlanId: string | null;
  ilanFocus: FocusTarget | null;
  onMapClick: (point: LatLngTuple) => void;
  onFinish: () => void;
  onSelect: (id: string) => void;
  onSelectIlan: (id: string) => void;
}

function readCursor(event: LeafletMouseEvent): LatLngTuple {
  return [event.latlng.lat, event.latlng.lng];
}

function MapEvents({
  mode,
  onMapClick,
  onFinish,
  onCursor,
}: {
  mode: DrawMode;
  onMapClick: (point: LatLngTuple) => void;
  onFinish: () => void;
  onCursor: (point: LatLngTuple) => void;
}) {
  useMapEvents({
    click(event) {
      onMapClick(readCursor(event));
    },
    mousemove(event) {
      onCursor(readCursor(event));
    },
    dblclick(event) {
      if (mode === 'polygon') {
        L.DomEvent.preventDefault(event.originalEvent);
        onFinish();
      }
    },
  });
  return null;
}

function MapBehavior({
  mode,
  focus,
  areas,
  ilans,
  fitKey,
  ilanFocus,
  markerRefs,
}: {
  mode: DrawMode;
  focus: FocusTarget | null;
  areas: Area[];
  ilans: IlanAd[];
  fitKey: string;
  ilanFocus: FocusTarget | null;
  markerRefs: MutableRefObject<Map<string, L.CircleMarker>>;
}) {
  const map = useMap();
  const focusId = focus?.id;
  const focusNonce = focus?.nonce ?? 0;
  const ilanFocusId = ilanFocus?.id;
  const ilanFocusNonce = ilanFocus?.nonce ?? 0;
  const didFit = useRef<string | null>(null);

  useEffect(() => {
    if (mode === 'idle') {
      map.doubleClickZoom.enable();
    } else {
      map.doubleClickZoom.disable();
    }
    return () => {
      map.doubleClickZoom.enable();
    };
  }, [map, mode]);

  // Frame the notices whenever the city/county selection changes.
  useEffect(() => {
    if (didFit.current === fitKey || ilans.length === 0) return;
    didFit.current = fitKey;
    const bounds = L.latLngBounds(ilans.map((ad) => [ad.lat, ad.lon] as LatLngTuple));
    if (bounds.isValid()) {
      map.fitBounds(bounds.pad(0.28), { maxZoom: 11, animate: false });
    }
  }, [ilans, fitKey, map]);

  useEffect(() => {
    if (!focusId) return;
    const area = areas.find((candidate) => candidate.id === focusId);
    if (!area) return;
    const ring = area.geometry.coordinates[0] ?? [];
    const bounds = L.latLngBounds(ring.map(([lng, lat]) => [lat, lng] as LatLngTuple));
    if (bounds.isValid()) {
      map.flyToBounds(bounds.pad(0.25), { maxZoom: 13, duration: 0.7 });
    }
  }, [areas, focusId, focusNonce, map]);

  useEffect(() => {
    if (!ilanFocusId) return;
    const ad = ilans.find((candidate) => candidate.id === ilanFocusId);
    if (!ad) return;
    markerRefs.current.get(ilanFocusId)?.openPopup();
    map.flyTo([ad.lat, ad.lon], 14, { duration: 0.7 });
  }, [ilans, ilanFocusId, ilanFocusNonce, map, markerRefs]);

  return null;
}

function areaPositions(area: Area): LatLngTuple[] {
  return (area.geometry.coordinates[0] ?? []).map(([lng, lat]) => [lat, lng]);
}

export function TurkiyeMap({
  areas,
  mode,
  draft,
  selectedId,
  focus,
  ilans,
  fitKey,
  selectedIlanId,
  ilanFocus,
  onMapClick,
  onFinish,
  onSelect,
  onSelectIlan,
}: TurkiyeMapProps) {
  const [cursor, setCursor] = useState<LatLngTuple | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const markerRefs = useRef<Map<string, L.CircleMarker>>(new Map());

  useEffect(() => {
    if (mode === 'idle') setCursor(null);
  }, [mode]);

  const polygonPreview = mode === 'polygon' && draft.length >= 3;

  return (
    <MapContainer
      center={[39, 35]}
      zoom={6}
      minZoom={4}
      maxZoom={18}
      scrollWheelZoom
      className="map"
    >
      <TileLayer
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> katkıcıları'
        maxZoom={19}
        noWrap
      />

      <MapBehavior
        mode={mode}
        focus={focus}
        areas={areas}
        ilans={ilans}
        fitKey={fitKey}
        ilanFocus={ilanFocus}
        markerRefs={markerRefs}
      />
      <MapEvents
        mode={mode}
        onMapClick={onMapClick}
        onFinish={onFinish}
        onCursor={setCursor}
      />

      {areas.map((area) => {
        const selected = area.id === selectedId;
        const hovered = area.id === hoveredId;
        return (
          <Polygon
            key={area.id}
            positions={areaPositions(area)}
            pathOptions={{
              color: area.color,
              weight: selected ? 3.5 : hovered ? 3 : 2,
              fillColor: area.color,
              fillOpacity: selected ? 0.42 : hovered ? 0.34 : 0.2,
              bubblingMouseEvents: false,
            }}
            eventHandlers={{
              click: (event) => {
                // While drawing, a click on an existing area still means
                // "add a point" (or pick the rectangle corner).
                if (mode !== 'idle') {
                  onMapClick([event.latlng.lat, event.latlng.lng]);
                  return;
                }
                L.DomEvent.stopPropagation(event.originalEvent);
                onSelect(area.id);
              },
              dblclick: (event) => {
                if (mode === 'polygon') {
                  L.DomEvent.preventDefault(event.originalEvent);
                  onFinish();
                }
              },
              mouseover: () => setHoveredId(area.id),
              mouseout: () => setHoveredId(null),
            }}
          />
        );
      })}

      {ilans.map((ad) => {
        const selected = ad.id === selectedIlanId;
        return (
          <CircleMarker
            key={ad.id}
            center={[ad.lat, ad.lon]}
            radius={selected ? 12 : 9}
            ref={(marker) => {
              if (marker) markerRefs.current.set(ad.id, marker);
              else markerRefs.current.delete(ad.id);
            }}
            pathOptions={{
              color: selected ? '#0f172a' : '#ffffff',
              weight: selected ? 3 : 2,
              fillColor: townColor(ad.town),
              fillOpacity: 0.92,
              bubblingMouseEvents: false,
            }}
            interactive={mode === 'idle'}
            eventHandlers={{
              click: () => onSelectIlan(ad.id),
            }}
          >
            <Popup minWidth={250} maxWidth={320} autoPan>
              <div className="ilan-popup">
                <div className="ilan-popup-kicker">
                  <span className="town-chip" style={{ background: townColor(ad.town) }}>
                    {ad.town}
                  </span>
                  <span>{ad.property_type}</span>
                </div>
                <strong>{ad.title}</strong>
                <p className="ilan-popup-address">{ad.address}</p>
                <p className="ilan-popup-meta">
                  {ad.price ? <b>{ad.price}</b> : null}
                  {ad.price && ad.area_m2 ? ' · ' : ''}
                  {ad.area_m2 ? `${formatNumber(ad.area_m2)} m²` : ''}
                </p>
                <a href={ad.url} target="_blank" rel="noreferrer">
                  İlanı ilan.gov.tr&apos;de aç
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="M14 4h6v6M20 4 10 14M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6" />
                  </svg>
                </a>
              </div>
            </Popup>
          </CircleMarker>
        );
      })}

      {mode === 'rectangle' && draft.length === 1 && cursor ? (
        <Rectangle
          bounds={[draft[0], cursor]}
          pathOptions={{
            color: '#0d9488',
            weight: 2,
            dashArray: '6 6',
            fillColor: '#0d9488',
            fillOpacity: 0.16,
            interactive: false,
          }}
        />
      ) : null}

      {mode === 'polygon' && draft.length > 0 ? (
        <>
          {polygonPreview ? (
            <Polygon
              positions={draft}
              pathOptions={{
                color: '#0d9488',
                weight: 2,
                dashArray: '6 6',
                fillColor: '#0d9488',
                fillOpacity: 0.14,
                interactive: false,
              }}
            />
          ) : null}
          <Polyline
            positions={cursor ? [...draft, cursor] : draft}
            pathOptions={{
              color: '#0d9488',
              weight: 2,
              dashArray: '6 6',
              interactive: false,
            }}
          />
          {draft.map((point, index) => (
            <CircleMarker
              key={`${point[0]}-${point[1]}-${index}`}
              center={point}
              radius={index === 0 ? 7 : 5}
              pathOptions={{
                color: '#0d9488',
                weight: 2,
                fillColor: index === 0 ? '#0d9488' : '#ffffff',
                fillOpacity: 1,
                interactive: false,
              }}
            />
          ))}
        </>
      ) : null}
    </MapContainer>
  );
}
