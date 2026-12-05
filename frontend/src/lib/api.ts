import type { City, County, IlanFeed } from '../types';

/**
 * The API runs next to the app in production and on :8787 during `vite dev`.
 * Override with `VITE_API_BASE` when it lives somewhere else.
 */
const API_BASE =
  import.meta.env.VITE_API_BASE ??
  (import.meta.env.DEV ? 'http://127.0.0.1:8787' : '');

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, { cache: 'no-store' });
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // Keep the status line when the body is not JSON.
    }
    throw new Error(message);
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
