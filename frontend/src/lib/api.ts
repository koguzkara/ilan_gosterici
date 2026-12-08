import type { City, County, IlanFeed } from '../types';

export interface ParselSorguResult {
  ok: boolean;
  tkgm_url: string | null;
  error: string | null;
  query: { il: string; ilce: string; mahalle: string; ada: string; parsel: string };
  matched: {
    il?: { id: number; name: string };
    ilce?: { id: number; name: string };
    mahalle?: { id: number; name: string };
  };
}

/**
 * API base URL. Set `VITE_API_BASE` in the environment (or a `.env` file) to
 * point at the backend, e.g. `VITE_API_BASE=http://127.0.0.1:8787`.
 * Defaults to :8787 in dev and same-origin in production.
 */
const rawBase =
  import.meta.env.VITE_API_BASE ??
  (import.meta.env.DEV ? 'http://127.0.0.1:8787' : '');
const API_BASE = rawBase.replace(/\/+$/, '');

async function getJson<T>(path: string): Promise<T> {
  const url = `${API_BASE}${path}`;
  let response: Response;
  try {
    response = await fetch(url, { cache: 'no-store' });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Bilinmeyen hata';
    throw new Error(`${url} adresine ulaşılamadı (${detail})`);
  }
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // Keep the status line when the body is not JSON.
    }
    throw new Error(`${url} isteği başarısız: ${message}`);
  }
  return (await response.json()) as T;
}

export function fetchCities(): Promise<City[]> {
  return getJson<City[]>('/api/cities');
}

export function fetchCounties(cityId: number): Promise<County[]> {
  return getJson<County[]>(`/api/counties?cityId=${cityId}`);
}

export function fetchCountyIlans(
  cityId: number,
  countyId: number,
  refresh: boolean,
): Promise<IlanFeed> {
  const suffix = refresh ? '&refresh=1' : '';
  return getJson<IlanFeed>(`/api/ilans?cityId=${cityId}&countyIds=${countyId}${suffix}`);
}

export function fetchParselSorgu(params: {
  il: string;
  ilce: string;
  mahalle: string;
  ada: string;
  parsel: string;
}): Promise<ParselSorguResult> {
  const q = new URLSearchParams(params).toString();
  return getJson<ParselSorguResult>(`/api/parsel-sorgu?${q}`);
}
