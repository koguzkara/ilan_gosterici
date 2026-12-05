import type { IlanAd } from '../types';

const TOWN_COLORS: Record<string, string> = {
  Anamur: '#0d9488',
  Bozyazı: '#ea580c',
};

const PALETTE = [
  '#0d9488',
  '#ea580c',
  '#7c3aed',
  '#2563eb',
  '#db2777',
  '#ca8a04',
  '#059669',
  '#dc2626',
  '#0891b2',
  '#9333ea',
];

function hash(value: string): number {
  let result = 0;
  for (const char of value) {
    result = (result * 31 + (char.codePointAt(0) ?? 0)) % 1000003;
  }
  return result;
}

/** Stable colour per town, so the same ilçe keeps its colour across reloads. */
export function townColor(town: string): string {
  const known = TOWN_COLORS[town];
  if (known) return known;
  return PALETTE[hash(town) % PALETTE.length];
}

export function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '';
  return new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 2 }).format(value);
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('tr-TR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Europe/Istanbul',
  }).format(date);
}

export function townNames(ads: IlanAd[]): string[] {
  return [...new Set(ads.map((ad) => ad.town))].sort((a, b) => a.localeCompare(b, 'tr'));
}
