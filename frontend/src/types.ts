import type { Polygon } from 'geojson';

/** A saved, highlighted area on the map. */
export interface Area {
  id: string;
  name: string;
  color: string;
  geometry: Polygon;
  createdAt: string;
}

export type DrawMode = 'idle' | 'polygon' | 'rectangle';

export type LatLngTuple = [number, number];

/** A province (il) from the portal's reference list. */
export interface City {
  id: number;
  name: string;
  plate: number | null;
}

/** A district (ilçe) of a city. */
export interface County {
  id: number;
  name: string;
}

/** One property notice collected from ilan.gov.tr. */
export interface IlanAd {
  id: string;
  ad_no: string | null;
  title: string;
  advertiser: string | null;
  city: string;
  town: string;
  neighbourhood: string;
  mevkii: string;
  ada: string;
  parsel: string;
  address: string;
  lat: number;
  lon: number;
  location_label: string;
  /** `mahalle`, `mevkii`, `ilçe` or `il`: how precise the pin is. */
  location_precision: string;
  published_at: string | null;
  url: string;
  price: string;
  area_m2: number | null;
  property_type: string;
  summary: string;
}

/** `GET /api/ilans` — notices of the selected counties of one city. */
export interface IlanFeed {
  generated_at: string;
  source: string;
  city: City;
  counties: County[];
  counts: {
    found: number;
    kept: number;
    skipped: number;
  };
  ads: IlanAd[];
}

/** State of one county request in the sidebar. */
export interface CountyResult {
  status: 'loading' | 'ready' | 'error';
  ads: IlanAd[];
  generatedAt?: string;
  error?: string;
}

export type SidebarView = 'ilans' | 'alanlar';
