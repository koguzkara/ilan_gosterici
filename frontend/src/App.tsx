import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { FeatureCollection, Polygon as GeoPolygon } from 'geojson';
import { Icon } from './components/Icon';
import { TurkiyeMap } from './components/TurkiyeMap';
import {
  formatArea,
  normalisePolygon,
  polygonAreaKm2,
  polygonFromPoints,
  polygonPoints,
  removeNearDuplicates,
} from './lib/geo';
import { fetchCities, fetchCounties, fetchCountyIlans, fetchParselSorgu } from './lib/api';
import { formatDate, formatNumber, townColor } from './lib/ilans';
import type {
  Area,
  City,
  County,
  CountyResult,
  DrawMode,
  IlanAd,
  LatLngTuple,
  SidebarView,
} from './types';

const STORAGE_KEY = 'turkiye-alan-haritasi:v1';
const SELECTION_KEY = 'ilangovtr:secim:v1';
const DEFAULT_CITY = 'Mersin';
const DEFAULT_TOWNS = ['Anamur', 'Bozyazı'];
const PALETTE = [
  '#e11d48',
  '#f59e0b',
  '#10b981',
  '#3b82f6',
  '#8b5cf6',
  '#06b6d4',
  '#84cc16',
  '#f97316',
];

interface Toast {
  key: number;
  message: string;
  tone: 'ok' | 'error';
}

interface GeoEntry {
  polygon: GeoPolygon;
  name?: string;
  color?: string;
}

function makeId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function isArea(value: unknown): value is Area {
  if (!value || typeof value !== 'object') return false;
  const area = value as Partial<Area>;
  return (
    typeof area.id === 'string' &&
    typeof area.name === 'string' &&
    typeof area.color === 'string' &&
    typeof area.createdAt === 'string' &&
    !!area.geometry &&
    area.geometry.type === 'Polygon' &&
    Array.isArray(area.geometry.coordinates?.[0]) &&
    area.geometry.coordinates[0].length >= 4
  );
}

function loadAreas(): Area[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isArea) : [];
  } catch {
    return [];
  }
}

function nextName(areas: Area[]): string {
  let max = 0;
  for (const area of areas) {
    const match = /^Alan (\d+)$/.exec(area.name);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `Alan ${max + 1}`;
}

function nextColor(areas: Area[]): string {
  return PALETTE[areas.length % PALETTE.length];
}

interface SavedSelection {
  cityId: number | null;
  countyIds: number[];
}


function loadSelection(): SavedSelection {
  try {
    const raw = localStorage.getItem(SELECTION_KEY);
    if (!raw) return { cityId: null, countyIds: [] };
    const parsed = JSON.parse(raw) as Partial<SavedSelection>;
    return {
      cityId: typeof parsed.cityId === 'number' ? parsed.cityId : null,
      countyIds: Array.isArray(parsed.countyIds)
        ? parsed.countyIds.filter((id): id is number => typeof id === 'number')
        : [],
    };
  } catch {
    return { cityId: null, countyIds: [] };
  }
}

function saveSelection(selection: SavedSelection): void {
  try {
    localStorage.setItem(SELECTION_KEY, JSON.stringify(selection));
  } catch {
    // Storage full or disabled: the selection still works for this session.
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Bilinmeyen hata';
}

function collectEntries(input: unknown, acc: GeoEntry[] = []): GeoEntry[] {
  if (!input || typeof input !== 'object') return acc;
  const node = input as Record<string, unknown>;
  const type = node.type;

  if (type === 'FeatureCollection') {
    if (Array.isArray(node.features)) {
      for (const feature of node.features) collectEntries(feature, acc);
    }
    return acc;
  }

  if (type === 'Feature') {
    const properties = (node.properties ?? {}) as Record<string, unknown>;
    const rawName = properties.name ?? properties.NAME ?? properties.Name;
    const rawColor = properties.color ?? properties.COLOR;
    const name = typeof rawName === 'string' ? rawName : undefined;
    const color =
      typeof rawColor === 'string' && /^#[0-9a-f]{6}$/i.test(rawColor) ? rawColor : undefined;
    collectGeometry(node.geometry, acc, name, color);
    return acc;
  }

  collectGeometry(node, acc);
  return acc;
}

function collectGeometry(
  input: unknown,
  acc: GeoEntry[],
  name?: string,
  color?: string,
): void {
  if (!input || typeof input !== 'object') return;
  const node = input as Record<string, unknown>;
  if (node.type === 'Polygon') {
    acc.push({ polygon: node as unknown as GeoPolygon, name, color });
  } else if (node.type === 'MultiPolygon' && Array.isArray(node.coordinates)) {
    for (const coordinates of node.coordinates) {
      acc.push({
        polygon: { type: 'Polygon', coordinates } as GeoPolygon,
        name,
        color,
      });
    }
  } else if (node.type === 'GeometryCollection' && Array.isArray(node.geometries)) {
    for (const geometry of node.geometries) collectGeometry(geometry, acc, name, color);
  }
}

export default function App() {
  const [areas, setAreas] = useState<Area[]>(loadAreas);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<DrawMode>('idle');
  const [draft, setDraft] = useState<LatLngTuple[]>([]);
  const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const importInput = useRef<HTMLInputElement>(null);

  const [view, setView] = useState<SidebarView>('ilans');
  const [parselWidth, setParselWidth] = useState(420);
  const [isResizing, setIsResizing] = useState(false);
  const resizeDrag = useRef<{ startX: number; startWidth: number } | null>(null);
  const [selectedIlanId, setSelectedIlanId] = useState<string | null>(null);
  const [parselUrl, setParselUrl] = useState<string | null>(null);
  const [parselLoading, setParselLoading] = useState(false);
  const [parselError, setParselError] = useState<string | null>(null);
  const [ilanFocus, setIlanFocus] = useState<{ id: string; nonce: number } | null>(null);

  const savedSelection = useRef(loadSelection()).current;
  const [cities, setCities] = useState<City[]>([]);
  const [citiesLoading, setCitiesLoading] = useState(true);
  const [citiesError, setCitiesError] = useState<string | null>(null);
  const [cityId, setCityId] = useState<number | null>(savedSelection.cityId);
  const [counties, setCounties] = useState<County[]>([]);
  const [countiesLoading, setCountiesLoading] = useState(false);
  const [countiesError, setCountiesError] = useState<string | null>(null);
  const [selectedCountyIds, setSelectedCountyIds] = useState<number[]>(
    savedSelection.countyIds,
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [countyQuery, setCountyQuery] = useState('');
  const [results, setResults] = useState<Record<number, CountyResult>>({});
  const [refreshNonce, setRefreshNonce] = useState(0);

  const resultsRef = useRef<Record<number, CountyResult>>({});
  const requestSeq = useRef(0);
  const pendingRefresh = useRef(false);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(areas));
    } catch {
      // Storage full or disabled: the map still works for this session.
    }
  }, [areas]);

  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  useEffect(() => {
    if (!isResizing) return;
    const onMove = (event: PointerEvent) => {
      const drag = resizeDrag.current;
      if (!drag) return;
      const next = Math.min(900, Math.max(280, drag.startWidth + (drag.startX - event.clientX)));
      setParselWidth(next);
    };
    const onUp = () => {
      resizeDrag.current = null;
      setIsResizing(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [isResizing]);

  useEffect(() => {
    saveSelection({ cityId, countyIds: selectedCountyIds });
  }, [cityId, selectedCountyIds]);

  const loadCities = useCallback(async () => {
    setCitiesLoading(true);
    setCitiesError(null);
    try {
      const list = await fetchCities();
      setCities(list);
      setCityId((current) => {
        if (current !== null && list.some((city) => city.id === current)) return current;
        const preferred =
          list.find((city) => city.name === DEFAULT_CITY) ?? list[0] ?? null;
        return preferred?.id ?? null;
      });
    } catch (error) {
      setCitiesError(errorText(error));
    } finally {
      setCitiesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCities();
  }, [loadCities]);

  useEffect(() => {
    if (cityId === null) {
      setCounties([]);
      setSelectedCountyIds([]);
      setResults({});
      return;
    }
    let cancelled = false;
    setCountiesLoading(true);
    setCountiesError(null);
    setResults({});
    setSelectedIlanId(null);
    void (async () => {
      try {
        const list = await fetchCounties(cityId);
        if (cancelled) return;
        setCounties(list);
        setSelectedCountyIds((current) => {
          const kept = current.filter((id) => list.some((county) => county.id === id));
          if (kept.length > 0) return kept;
          return list
            .filter((county) => DEFAULT_TOWNS.includes(county.name))
            .map((county) => county.id);
        });
      } catch (error) {
        if (!cancelled) setCountiesError(errorText(error));
      } finally {
        if (!cancelled) setCountiesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cityId]);

  useEffect(() => {
    resultsRef.current = results;
  }, [results]);

  useEffect(() => {
    const seq = ++requestSeq.current;
    const refresh = pendingRefresh.current;
    pendingRefresh.current = false;
    if (cityId === null || selectedCountyIds.length === 0) return;
    let cancelled = false;

    void (async () => {
      for (const countyId of selectedCountyIds) {
        if (cancelled || seq !== requestSeq.current) return;
        const existing = resultsRef.current[countyId];
        if (!refresh && existing?.status === 'ready') continue;
        const force = refresh && existing?.status === 'ready';
        setResults((prev) => ({
          ...prev,
          [countyId]: { status: 'loading', ads: prev[countyId]?.ads ?? [] },
        }));
        try {
          const feed = await fetchCountyIlans(cityId, countyId, force);
          if (cancelled || seq !== requestSeq.current) return;
          setResults((prev) => ({
            ...prev,
            [countyId]: {
              status: 'ready',
              ads: feed.ads,
              generatedAt: feed.generated_at,
            },
          }));
        } catch (error) {
          if (cancelled || seq !== requestSeq.current) return;
          setResults((prev) => ({
            ...prev,
            [countyId]: {
              status: 'error',
              ads: prev[countyId]?.ads ?? [],
              error: errorText(error),
            },
          }));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [cityId, selectedCountyIds, refreshNonce]);

  const ads = useMemo(() => {
    const seen = new Map<string, IlanAd>();
    for (const countyId of selectedCountyIds) {
      for (const ad of results[countyId]?.ads ?? []) seen.set(ad.id, ad);
    }
    return [...seen.values()].sort((a, b) =>
      (b.published_at ?? '').localeCompare(a.published_at ?? ''),
    );
  }, [results, selectedCountyIds]);

  const selectedCounties = useMemo(
    () => counties.filter((county) => selectedCountyIds.includes(county.id)),
    [counties, selectedCountyIds],
  );
  const generatedAt = useMemo(() => {
    let latest = '';
    for (const countyId of selectedCountyIds) {
      const stamp = results[countyId]?.generatedAt ?? '';
      if (stamp > latest) latest = stamp;
    }
    return latest;
  }, [results, selectedCountyIds]);
  const loadingCount = selectedCountyIds.filter(
    (id) => results[id]?.status === 'loading',
  ).length;
  const loadingCountyName =
    counties.find((county) => results[county.id]?.status === 'loading')?.name ?? '';
  const firstError = selectedCountyIds
    .map((id) => results[id])
    .find((result) => result?.status === 'error');
  const cityName = cities.find((city) => city.id === cityId)?.name ?? '';
  const countyNeedle = countyQuery.trim().toLocaleLowerCase('tr-TR');
  const filteredCounties = countyNeedle
    ? counties.filter((county) =>
        county.name.toLocaleLowerCase('tr-TR').includes(countyNeedle),
      )
    : counties;

  useEffect(() => {
    if (selectedIlanId && !ads.some((ad) => ad.id === selectedIlanId)) {
      setSelectedIlanId(null);
    }
  }, [ads, selectedIlanId]);

  const totalArea = useMemo(
    () => areas.reduce((sum, area) => sum + polygonAreaKm2(area.geometry), 0),
    [areas],
  );

  const selectedAd = useMemo(
    () => ads.find((ad) => ad.id === selectedIlanId) ?? null,
    [ads, selectedIlanId],
  );

  useEffect(() => {
    // Clear previous iframe immediately when selection changes.
    setParselUrl(null);
    setParselError(null);
    setParselLoading(false);

    if (!selectedAd) {
      return;
    }
    const il = (selectedAd.city || '').trim();
    const ilce = (selectedAd.town || '').trim();
    const mahalle = (selectedAd.neighbourhood || selectedAd.mevkii || '').trim();
    const ada = (selectedAd.ada || '').trim();
    const parsel = (selectedAd.parsel || '').trim();
    const hasCoords = Number.isFinite(selectedAd.lat) && Number.isFinite(selectedAd.lon);
    const cografiUrl = hasCoords
      ? `https://parselsorgu.tkgm.gov.tr/#ara/cografi/${selectedAd.lat}/${selectedAd.lon}`
      : null;

    // Missing parcel fields: fall back to coordinate (cografi) query.
    if (!il || !ilce || !mahalle || !ada || !parsel) {
      if (cografiUrl) {
        setParselLoading(false);
        setParselError(null);
        setParselUrl(cografiUrl);
        return;
      }
      const missing = [
        !il && 'il',
        !ilce && 'ilçe',
        !mahalle && 'mahalle/köy',
        !ada && 'ada',
        !parsel && 'parsel',
      ].filter(Boolean).join(', ');
      setParselUrl(null);
      setParselLoading(false);
      setParselError(`Parsel sorgusu için eksik bilgi: ${missing}.`);
      return;
    }

    let cancelled = false;
    setParselLoading(true);
    setParselError(null);
    setParselUrl(null);
    fetchParselSorgu({ il, ilce, mahalle, ada, parsel })
      .then((result) => {
        if (cancelled) return;
        if (result.ok && result.tkgm_url) {
          setParselUrl(result.tkgm_url);
          setParselError(null);
        } else if (cografiUrl) {
          // Couldn't resolve idari route; fall back to coordinates.
          setParselUrl(cografiUrl);
          setParselError(null);
        } else {
          setParselUrl(null);
          setParselError(result.error || 'Parsel sorgu URL’si oluşturulamadı.');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        if (cografiUrl) {
          setParselUrl(cografiUrl);
          setParselError(null);
        } else {
          setParselUrl(null);
          setParselError(err instanceof Error ? err.message : 'Parsel sorgusu başarısız.');
        }
      })
      .finally(() => {
        if (!cancelled) setParselLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedAd]);
  const draftArea = useMemo(
    () => (draft.length >= 3 ? polygonAreaKm2(polygonFromPoints(draft)) : 0),
    [draft],
  );

  function showToast(message: string, tone: Toast['tone'] = 'ok') {
    setToast({ key: Date.now(), message, tone });
  }

  function commitArea(points: LatLngTuple[], meta?: { name?: string; color?: string }) {
    const cleaned = removeNearDuplicates(points);
    if (cleaned.length < 3) {
      showToast('Bir alan için en az 3 farklı nokta gerekiyor.', 'error');
      return;
    }
    const area: Area = {
      id: makeId(),
      name: meta?.name ?? nextName(areas),
      color: meta?.color ?? nextColor(areas),
      geometry: polygonFromPoints(cleaned),
      createdAt: new Date().toISOString(),
    };
    setAreas([...areas, area]);
    setSelectedId(area.id);
    setSelectedIlanId(null);
    setMode('idle');
    setDraft([]);
  }

  function startMode(next: Exclude<DrawMode, 'idle'>) {
    if (mode === next) {
      cancelDrawing();
      return;
    }
    setMode(next);
    setDraft([]);
  }

  function cancelDrawing() {
    setMode('idle');
    setDraft([]);
  }

  function handleMapClick(point: LatLngTuple) {
    if (mode === 'polygon') {
      setDraft([...draft, point]);
      return;
    }
    if (mode === 'rectangle') {
      if (draft.length === 0) {
        setDraft([point]);
        return;
      }
      const [first] = draft;
      if (Math.abs(point[0] - first[0]) < 1e-6 || Math.abs(point[1] - first[1]) < 1e-6) {
        showToast('Dikdörtgen için iki farklı köşe seç.', 'error');
        return;
      }
      commitArea([
        [first[0], first[1]],
        [first[0], point[1]],
        [point[0], point[1]],
        [point[0], first[1]],
      ]);
      return;
    }
    setSelectedId(null);
    setSelectedIlanId(null);
  }

  function finishPolygon() {
    if (mode !== 'polygon') return;
    const cleaned = removeNearDuplicates(draft);
    if (cleaned.length < 3) {
      showToast('Poligon için en az 3 nokta gerekiyor.', 'error');
      return;
    }
    commitArea(cleaned);
  }

  function undoPoint() {
    setDraft(draft.slice(0, -1));
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === 'Escape' && mode !== 'idle') {
        cancelDrawing();
      } else if (event.key === 'Enter' && mode === 'polygon') {
        finishPolygon();
      } else if (event.key === 'Backspace' && mode === 'polygon' && draft.length > 0) {
        event.preventDefault();
        undoPoint();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  function selectArea(id: string) {
    setSelectedId(id);
    setSelectedIlanId(null);
  }

  function zoomToArea(id: string) {
    setSelectedId(id);
    setSelectedIlanId(null);
    setFocus((current) => ({ id, nonce: (current?.nonce ?? 0) + 1 }));
  }

  function focusIlan(id: string) {
    if (!ads.some((ad) => ad.id === id)) return;
    setSelectedIlanId(id);
    setSelectedId(null);
    setIlanFocus((current) => ({ id, nonce: (current?.nonce ?? 0) + 1 }));
  }

  function toggleCounty(id: number) {
    setSelectedCountyIds((current) =>
      current.includes(id) ? current.filter((countyId) => countyId !== id) : [...current, id],
    );
    setSelectedIlanId(null);
  }

  function selectAllCounties() {
    setSelectedCountyIds((current) => {
      const next = [...current];
      for (const county of filteredCounties) {
        if (!next.includes(county.id)) next.push(county.id);
      }
      return next;
    });
  }

  function clearCounties() {
    setSelectedCountyIds([]);
    setSelectedIlanId(null);
  }

  function refreshIlans() {
    pendingRefresh.current = true;
    setRefreshNonce((current) => current + 1);
  }

  function deleteArea(id: string) {
    setAreas(areas.filter((area) => area.id !== id));
    if (selectedId === id) setSelectedId(null);
    if (renamingId === id) setRenamingId(null);
  }

  function cycleColor(id: string) {
    setAreas(
      areas.map((area) => {
        if (area.id !== id) return area;
        const index = PALETTE.indexOf(area.color);
        return { ...area, color: PALETTE[(index + 1) % PALETTE.length] };
      }),
    );
  }

  function startRename(area: Area) {
    setRenamingId(area.id);
    setRenameValue(area.name);
  }

  function commitRename(id: string) {
    const name = renameValue.trim();
    if (name) {
      setAreas(areas.map((area) => (area.id === id ? { ...area, name } : area)));
    }
    setRenamingId(null);
  }

  function exportGeoJson() {
    if (areas.length === 0) return;
    const collection: FeatureCollection = {
      type: 'FeatureCollection',
      features: areas.map((area) => ({
        type: 'Feature',
        properties: { name: area.name, color: area.color, createdAt: area.createdAt },
        geometry: area.geometry,
      })),
    };
    const blob = new Blob([JSON.stringify(collection, null, 2)], {
      type: 'application/geo+json',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `turkiye-alanlar-${new Date().toISOString().slice(0, 10)}.geojson`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    showToast(`${areas.length} alan dışa aktarıldı.`);
  }

  function handleImportFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed: unknown = JSON.parse(String(reader.result));
        const entries = collectEntries(parsed);
        const imported: Area[] = [];
        for (const entry of entries) {
          const geometry = normalisePolygon(entry.polygon);
          if (!geometry) continue;
          imported.push({
            id: makeId(),
            name: entry.name?.trim() || `İçe aktarılan ${imported.length + 1}`,
            color: entry.color ?? PALETTE[(areas.length + imported.length) % PALETTE.length],
            geometry,
            createdAt: new Date().toISOString(),
          });
        }
        if (imported.length === 0) {
          showToast('Dosyada geçerli bir alan bulunamadı.', 'error');
          return;
        }
        setAreas([...areas, ...imported]);
        setSelectedId(imported[0].id);
        showToast(`${imported.length} alan içe aktarıldı.`);
      } catch {
        showToast('GeoJSON dosyası okunamadı.', 'error');
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  function clearAll() {
    if (areas.length === 0) return;
    if (!window.confirm('Tüm alanlar silinsin mi? Bu işlem geri alınamaz.')) return;
    setAreas([]);
    setSelectedId(null);
    cancelDrawing();
  }

  const hint =
    mode === 'polygon'
      ? draft.length === 0
        ? 'Haritaya tıklayarak köşe ekle.'
        : 'Devam etmek için tıkla. Bitirmek için çift tıkla veya Enter’a bas.'
      : draft.length === 0
        ? 'Alanın ilk köşesine tıkla.'
        : 'Şimdi karşı köşeye tıkla; alan otomatik oluşur.';

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <span className="brand-mark">
            <Icon name="pin" size={20} />
          </span>
          <div>
            <h1>Emlak İlan Haritası</h1>
            <p>İl ve ilçe seç — ilan.gov.tr emlak ilanları haritada.</p>
          </div>
        </div>
        <div className="header-actions">
          {view === 'alanlar' ? (
            <>
              <button className="btn ghost" onClick={() => importInput.current?.click()}>
                <Icon name="upload" size={16} />
                İçe aktar
              </button>
              <button className="btn ghost" onClick={exportGeoJson} disabled={areas.length === 0}>
                <Icon name="download" size={16} />
                Dışa aktar
              </button>
              <button
                className="btn ghost danger-text"
                onClick={clearAll}
                disabled={areas.length === 0}
              >
                <Icon name="trash" size={16} />
                Temizle
              </button>
            </>
          ) : (
            <>
              <button
                className="btn ghost"
                onClick={refreshIlans}
                disabled={cityId === null || selectedCountyIds.length === 0 || loadingCount > 0}
              >
                <Icon name="refresh" size={16} />
                {loadingCount > 0 ? 'Yükleniyor' : 'Yenile'}
              </button>
              <a
                className="btn ghost"
                href="https://www.ilan.gov.tr"
                target="_blank"
                rel="noreferrer"
              >
                <Icon name="external" size={16} />
                Kaynak
              </a>
            </>
          )}
          <input
            ref={importInput}
            type="file"
            accept=".geojson,.json,application/geo+json,application/json"
            hidden
            onChange={handleImportFile}
          />
        </div>
      </header>

      <main className="app-main">
        <aside className="sidebar">
          <div className="sidebar-tabs" role="tablist" aria-label="Görünüm">
            <button
              role="tab"
              aria-selected={view === 'ilans'}
              className={`sidebar-tab ${view === 'ilans' ? 'is-active' : ''}`}
              onClick={() => {
                cancelDrawing();
                setView('ilans');
              }}
            >
              <Icon name="list" size={16} />
              İlanlar
              <span className="count">{ads.length}</span>
            </button>
            <button
              role="tab"
              aria-selected={view === 'alanlar'}
              className={`sidebar-tab ${view === 'alanlar' ? 'is-active' : ''}`}
              onClick={() => setView('alanlar')}
            >
              <Icon name="polygon" size={16} />
              Alanlar
              <span className="count">{areas.length}</span>
            </button>
          </div>

          {view === 'ilans' ? (
            <section className="panel ilans-panel">
              <div className="panel-head">
                <h2 className="panel-title">
                  Emlak ilanları <span className="count">{ads.length}</span>
                </h2>
                {generatedAt ? (
                  <span className="total-area">Güncelleme: {formatDate(generatedAt)}</span>
                ) : null}
              </div>

              <div className="selection">
                <div className="field-row">
                  <label className="field-label" htmlFor="city-select">
                    İl
                  </label>
                  <select
                    id="city-select"
                    className="select"
                    value={cityId ?? ''}
                    onChange={(event) =>
                      setCityId(event.target.value ? Number(event.target.value) : null)
                    }
                    disabled={citiesLoading || cities.length === 0}
                  >
                    {cities.length === 0 ? (
                      <option value="">
                        {citiesLoading ? 'İller yükleniyor…' : 'İl bulunamadı'}
                      </option>
                    ) : null}
                    {cities.map((city) => (
                      <option key={city.id} value={city.id}>
                        {city.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-row">
                  <span className="field-label">
                    İlçeler <span className="count">{selectedCountyIds.length}</span>
                  </span>
                  <button
                    className="link-btn"
                    onClick={() => setPickerOpen((open) => !open)}
                    disabled={counties.length === 0}
                  >
                    {pickerOpen ? 'Kapat' : 'Seç'}
                  </button>
                </div>

                <div className="chip-row">
                  {selectedCounties.length === 0 ? (
                    <span className="selection-hint">
                      {countiesLoading
                        ? 'İlçeler yükleniyor…'
                        : 'Bir veya birden fazla ilçe seç.'}
                    </span>
                  ) : (
                    selectedCounties.map((county) => (
                      <button
                        key={county.id}
                        className="chip is-active"
                        onClick={() => toggleCounty(county.id)}
                        title={`${county.name} seçimini kaldır`}
                      >
                        <span
                          className="town-dot"
                          style={{ background: townColor(county.name) }}
                        />
                        {county.name}
                        <Icon name="x" size={12} />
                      </button>
                    ))
                  )}
                </div>

                {pickerOpen ? (
                  <div className="county-picker">
                    <input
                      className="county-search"
                      type="search"
                      placeholder="İlçe ara…"
                      value={countyQuery}
                      onChange={(event) => setCountyQuery(event.target.value)}
                    />
                    <div className="county-picker-actions">
                      <button
                        className="link-btn"
                        onClick={selectAllCounties}
                        disabled={filteredCounties.length === 0}
                      >
                        Tümünü seç
                      </button>
                      <button
                        className="link-btn"
                        onClick={clearCounties}
                        disabled={selectedCountyIds.length === 0}
                      >
                        Temizle
                      </button>
                    </div>
                    <div className="county-options">
                      {filteredCounties.length === 0 ? (
                        <span className="selection-hint">Eşleşen ilçe yok.</span>
                      ) : (
                        filteredCounties.map((county) => {
                          const checked = selectedCountyIds.includes(county.id);
                          const result = results[county.id];
                          return (
                            <label
                              key={county.id}
                              className={`county-option ${checked ? 'is-checked' : ''}`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleCounty(county.id)}
                              />
                              <span
                                className="town-dot"
                                style={{ background: townColor(county.name) }}
                              />
                              <span className="county-name">{county.name}</span>
                              {result?.status === 'loading' ? (
                                <span className="county-status">…</span>
                              ) : null}
                              {result?.status === 'ready' ? (
                                <span className="county-status">{result.ads.length}</span>
                              ) : null}
                              {result?.status === 'error' ? (
                                <span className="county-status is-error">!</span>
                              ) : null}
                            </label>
                          );
                        })
                      )}
                    </div>
                  </div>
                ) : null}

                {citiesError ? <p className="api-error">{citiesError}</p> : null}
                {countiesError ? (
                  <p className="api-error">İlçeler yüklenemedi: {countiesError}</p>
                ) : null}
              </div>

              <div className="ilan-scroll">
                {cityId === null ? (
                  <div className="empty-state">
                    <Icon name="pin" size={28} />
                    <p>İl seçilmedi.</p>
                    <span>Başlamak için yukarıdan bir il seç.</span>
                  </div>
                ) : selectedCountyIds.length === 0 ? (
                  <div className="empty-state">
                    <Icon name="list" size={28} />
                    <p>İlçe seçilmedi.</p>
                    <span>{cityName} için bir veya birden fazla ilçe seç.</span>
                  </div>
                ) : loadingCount > 0 && ads.length === 0 ? (
                  <div className="empty-state">
                    <Icon name="refresh" size={28} />
                    <p>{loadingCountyName || 'İlanlar'} yükleniyor…</p>
                    <span>ilan.gov.tr&apos;den toplanıyor; ilk yükleme biraz sürebilir.</span>
                  </div>
                ) : firstError && ads.length === 0 ? (
                  <div className="empty-state">
                    <Icon name="pin" size={28} />
                    <p>İlanlar yüklenemedi.</p>
                    <span>{firstError.error}</span>
                  </div>
                ) : ads.length === 0 ? (
                  <div className="empty-state">
                    <Icon name="list" size={28} />
                    <p>Seçili ilçelerde ilan yok.</p>
                    <span>Başka bir ilçe seç veya veriyi yenile.</span>
                  </div>
                ) : (
                  <ul className="ilan-list">
                    {ads.map((ad) => {
                      const selected = ad.id === selectedIlanId;
                      return (
                        <li key={ad.id} className={`ilan-card ${selected ? 'is-selected' : ''}`}>
                          <button className="ilan-main" onClick={() => focusIlan(ad.id)}>
                            <span className="ilan-top">
                              <span
                                className="town-chip"
                                style={{ background: townColor(ad.town) }}
                              >
                                {ad.town}
                              </span>
                              <span className="ilan-type">{ad.property_type}</span>
                              <span className="ilan-date">{formatDate(ad.published_at)}</span>
                            </span>
                            <span className="ilan-title">{ad.title}</span>
                            <span className="ilan-address">{ad.address}</span>
                            <span className="ilan-meta">
                              {ad.price ? <b>{ad.price}</b> : <em>Fiyat belirtilmemiş</em>}
                              {ad.area_m2 ? <span> · {formatNumber(ad.area_m2)} m²</span> : null}
                              {ad.location_precision === 'ilçe' ||
                              ad.location_precision === 'il' ? (
                                <span
                                  className="approx"
                                  title="İlan metninde mahalle bulunamadı; pin ilçe/il merkezinde."
                                >
                                  {' '}
                                  · yaklaşık konum
                                </span>
                              ) : null}
                            </span>
                          </button>
                          <a
                            className="icon-btn"
                            href={ad.url}
                            target="_blank"
                            rel="noreferrer"
                            title="İlanı ilan.gov.tr'de aç"
                            aria-label={`${ad.title} ilanını ilan.gov.tr'de aç`}
                          >
                            <Icon name="external" size={16} />
                          </a>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              <p className="data-note">
                Pinler, ilan metnindeki mahalle/mevkii adresine göre yaklaşık yerleştirilir.
                Seçili ilçelerin ilk yüklemesi ilan.gov.tr&apos;den toplandığı için sürebilir.
              </p>
            </section>
          ) : (
            <div className="sidebar-body">
              <section className="panel draw-panel">
                <h2 className="panel-title">Çizim araçları</h2>
                <div className="tool-row">
                  <button
                    className={`tool ${mode === 'polygon' ? 'is-active' : ''}`}
                    aria-pressed={mode === 'polygon'}
                    onClick={() => startMode('polygon')}
                  >
                    <Icon name="polygon" />
                    <span>Poligon</span>
                  </button>
                  <button
                    className={`tool ${mode === 'rectangle' ? 'is-active' : ''}`}
                    aria-pressed={mode === 'rectangle'}
                    onClick={() => startMode('rectangle')}
                  >
                    <Icon name="rectangle" />
                    <span>Dikdörtgen</span>
                  </button>
                </div>

                {mode === 'idle' ? (
                  <p className="hint">
                    Bir araç seç, sonra haritada tıklayarak alanı çiz. Alanlar renkli olarak
                    haritada kalır.
                  </p>
                ) : (
                  <div className={`draw-status ${mode}`}>
                    <p>{hint}</p>
                    <div className="draft-meta">
                      {mode === 'polygon'
                        ? `${draft.length} nokta`
                        : draft.length === 1
                          ? '1 köşe'
                          : '0 köşe'}
                      {draftArea > 0 ? ` · ≈ ${formatArea(draftArea)}` : ''}
                    </div>
                    <div className="draw-actions">
                      {mode === 'polygon' ? (
                        <>
                          <button
                            className="btn small"
                            onClick={undoPoint}
                            disabled={draft.length === 0}
                            title="Son noktayı geri al"
                          >
                            <Icon name="undo" size={15} />
                            Geri al
                          </button>
                          <button
                            className="btn primary small"
                            onClick={finishPolygon}
                            disabled={draft.length < 3}
                          >
                            <Icon name="check" size={15} />
                            Bitir
                          </button>
                        </>
                      ) : null}
                      <button className="btn ghost small" onClick={cancelDrawing}>
                        <Icon name="x" size={15} />
                        İptal
                      </button>
                    </div>
                    <p className="key-hints">Esc iptal · Enter bitir · Backspace son nokta</p>
                  </div>
                )}
              </section>

              <section className="panel areas-panel">
                <div className="panel-head">
                  <h2 className="panel-title">
                    Alanlar <span className="count">{areas.length}</span>
                  </h2>
                  {areas.length > 0 ? (
                    <span className="total-area">Toplam {formatArea(totalArea)}</span>
                  ) : null}
                </div>

                <div className="area-scroll">
                  {areas.length === 0 ? (
                    <div className="empty-state">
                      <Icon name="polygon" size={28} />
                      <p>Henüz alan yok.</p>
                      <span>Poligon veya dikdörtgen çizerek başla.</span>
                    </div>
                  ) : (
                    <ul className="area-list">
                      {areas.map((area) => {
                        const selected = area.id === selectedId;
                        return (
                          <li
                            key={area.id}
                            className={`area-card ${selected ? 'is-selected' : ''}`}
                          >
                            <button
                              className="swatch"
                              style={{ background: area.color }}
                              onClick={() => cycleColor(area.id)}
                              title="Rengi değiştir"
                              aria-label={`${area.name} rengini değiştir`}
                            />
                            {renamingId === area.id ? (
                              <input
                                className="rename-input"
                                value={renameValue}
                                autoFocus
                                onChange={(event) => setRenameValue(event.target.value)}
                                onBlur={() => commitRename(area.id)}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') commitRename(area.id);
                                  if (event.key === 'Escape') setRenamingId(null);
                                }}
                              />
                            ) : (
                              <button className="area-main" onClick={() => selectArea(area.id)}>
                                <span className="area-name">{area.name}</span>
                                <span className="area-meta">
                                  {formatArea(polygonAreaKm2(area.geometry))} ·{' '}
                                  {polygonPoints(area.geometry).length} nokta
                                </span>
                              </button>
                            )}
                            <div className="area-actions">
                              <button
                                className="icon-btn"
                                onClick={() => zoomToArea(area.id)}
                                title="Alanı göster"
                                aria-label={`${area.name} alanına yakınlaş`}
                              >
                                <Icon name="crosshair" size={16} />
                              </button>
                              <button
                                className="icon-btn"
                                onClick={() => startRename(area)}
                                title="Adı değiştir"
                                aria-label={`${area.name} adını değiştir`}
                              >
                                <Icon name="pencil" size={16} />
                              </button>
                              <button
                                className="icon-btn danger"
                                onClick={() => deleteArea(area.id)}
                                title="Sil"
                                aria-label={`${area.name} alanını sil`}
                              >
                                <Icon name="trash" size={16} />
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </section>
            </div>
          )}
        </aside>

        <div className="map-wrap">
          <TurkiyeMap
            areas={areas}
            mode={mode}
            draft={draft}
            selectedId={selectedId}
            focus={focus}
            ilans={ads}
            fitKey={`${cityId ?? ''}:${selectedCountyIds.join(',')}`}
            selectedIlanId={selectedIlanId}
            ilanFocus={ilanFocus}
            onMapClick={handleMapClick}
            onFinish={finishPolygon}
            onSelect={selectArea}
            onSelectIlan={setSelectedIlanId}
          />
          {mode !== 'idle' ? (
            <div className="map-badge">
              <span className="dot" />
              {mode === 'polygon' ? 'Poligon çizimi' : 'Dikdörtgen çizimi'}
              <span className="badge-sep">·</span>
              {mode === 'polygon'
                ? `${draft.length} nokta`
                : draft.length === 1
                  ? 'köşe seçildi'
                  : 'ilk köşe'}
            </div>
          ) : null}
        </div>

        <div
          className={`splitter ${isResizing ? 'is-dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="Panel genişliğini ayarla"
          title="Genişliği sürükleyerek ayarla"
          onPointerDown={(event) => {
            resizeDrag.current = { startX: event.clientX, startWidth: parselWidth };
            setIsResizing(true);
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
          }}
        />

        <aside className="parsel-panel" aria-label="TKGM parsel sorgu" style={{ width: parselWidth }}>
          <div className="panel-head">
            <h2 className="panel-title">Parsel sorgu</h2>
            {parselUrl ? (
              <a className="link-btn" href={parselUrl} target="_blank" rel="noreferrer">
                Yeni sekmede aç
              </a>
            ) : null}
          </div>

          {!selectedAd ? (
            <div className="empty-state parsel-empty">
              <Icon name="pin" size={28} />
              <p>Bir ilan seçin.</p>
              <span>Seçilen ilanın il/ilçe/mahalle (veya köy), ada ve parsel bilgisi TKGM’de açılır.</span>
            </div>
          ) : (
            <>
              <div className="parsel-meta">
                <div className="parsel-meta-title">{selectedAd.title}</div>
                <div className="parsel-meta-line">
                  {[selectedAd.city, selectedAd.town, selectedAd.neighbourhood || selectedAd.mevkii].filter(Boolean).join(' / ') || 'Konum bilgisi yok'}
                </div>
                <div className="parsel-meta-line">
                  Ada: <b>{selectedAd.ada || '-'}</b> · Parsel: <b>{selectedAd.parsel || '-'}</b>
                </div>
                {parselUrl?.includes('/#ara/cografi/') ? (
                  <div className="parsel-meta-line">
                    Koordinatla sorgu: {selectedAd.lat.toFixed(6)}, {selectedAd.lon.toFixed(6)}
                  </div>
                ) : null}
              </div>

              {parselLoading ? <p className="hint" style={{ padding: '0 12px' }}>TKGM parsel linki hazırlanıyor…</p> : null}
              {parselError ? <p className="api-error" style={{ margin: '0 12px 10px' }}>{parselError}</p> : null}

              {parselUrl ? (
                <div className="parsel-frame-wrap">
                  <iframe
                    key={selectedAd.id}
                    className="parsel-frame"
                    src={parselUrl}
                    title="TKGM Parsel Sorgu"
                    loading="lazy"
                    referrerPolicy="no-referrer"
                  />
                </div>
              ) : null}
            </>
          )}

          <p className="data-note">
            Ada/parsel bilgisi eksikse haritadaki enlem-boylama göre TKGM “Coğrafi” sorgu bağlantısı açılır. Gömülü görünüm engellenirse &quot;Yeni sekmede aç&quot; kullanın.
          </p>
        </aside>
      </main>

      {toast ? (
        <div className={`toast ${toast.tone}`} role="status">
          {toast.message}
        </div>
      ) : null}
    </div>
  );
}
