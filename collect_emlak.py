#!/usr/bin/env python3
"""Collect ilan.gov.tr property notices for a city and a set of counties.

This module is both a library (used by ``serve.py``) and a CLI. A "collection"
is: search each county by name, fetch the detail page of every hit, parse the
address printed in the body, geocode it and return one record per notice.

The portal's own county filter (``cty``) is ignored by the backend, so the
search is done with the county name as free text and the result is verified
against the parsed address.

CLI examples::

    python3 collect_emlak.py --city Mersin --towns Anamur Bozyazı
    python3 collect_emlak.py --city 67 --all-towns --days 30 --out /tmp/feed.json
    python3 collect_emlak.py --city Antalya --towns Kaş --no-geocode
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Iterable

from ilan_client import IlanClient, IlanError

EMLAK_CATEGORY_ID = 1

DEFAULT_DAYS = 60
DEFAULT_MAX_PER_COUNTY = 60
DEFAULT_CACHE = Path(".cache")

NOMINATIM = "https://nominatim.openstreetmap.org/search"
NOMINATIM_AGENT = "ilangovtr-map/0.2 (local development; contact: workspace owner)"
NOMINATIM_GAP = 1.1  # seconds; usage policy asks for at most one request per second

TURKIYE_CENTER = (39.0, 35.0)

# Location phrases seen in the notices:
#   "Mersin ili, Bozyazı İlçesi, Beyreli Mahallesi, Karabucak Mevkii, 473 ada, 12 parsel"
#   "Mersin İl, Bozyazı İlçe, KALEDİBİ Mahalle/Köy, Maraş Mevkii, 561 Ada, 1939 Parsel"
#   "Anamur İlçesi, İskele Mahallesi, İskele Civarı Mevkii 942 ada, 3 numaralı parsel"
TOWN_RE = re.compile(
    r"(?:^|,\s*)(?P<town>[^,]+?)\s+İlçe(?:si)?\b", re.IGNORECASE
)
NEIGHBOURHOOD_RE = re.compile(
    r"(?:^|,\s*|İlçe(?:si)?\s+)(?P<name>[^,]+?)\s+Mahalle(?:si|/Köy)?\b",
    re.IGNORECASE,
)
MEVKII_RE = re.compile(r"(?:^|,\s*)(?P<name>[^,]+?)\s+Mevkii\b", re.IGNORECASE)
ADA_RE = re.compile(r"(?P<no>\d+)\s*[Aa]da\b")
PARSEL_RE = re.compile(r"(?P<no>\d+)\s*(?:numaralı\s+)?[Pp]arsel\b")
AREA_RE = re.compile(
    r"(?P<no>\d{1,3}(?:\.\d{3})*(?:,\d+)?|\d+(?:,\d+)?)\s*m(?:²|2)\b", re.IGNORECASE
)
PRICE_RE = re.compile(
    r"(?:Muhammen\s+(?:Bedeli|Kıymeti)|Muh\.?\s*Bedeli)\s*[:\-]?\s*"
    r"(?P<amount>[\d.]+(?:,\d{2})?)\s*(?:TL|₺)",
    re.IGNORECASE,
)

PROPERTY_TYPES = (
    ("dubleks", "Dubleks"),
    ("daire", "Daire"),
    ("mesken", "Mesken"),
    ("arsa", "Arsa"),
    ("tarla", "Tarla"),
    ("bahçe", "Bahçe"),
    ("bag", "Bağ"),
    ("zeytin", "Zeytinlik"),
    ("sera", "Sera"),
    ("iş yeri", "İş yeri"),
    ("dükk", "Dükkân"),
    ("depo", "Depo"),
    ("fabrika", "Fabrika"),
    ("otel", "Otel"),
)


def fold(value: str) -> str:
    """Lower-case and strip Turkish diacritics for comparisons."""
    mapping = str.maketrans("çğıöşüÇĞİÖŞÜ", "cgiosuCGIOSU")
    return (
        unicodedata.normalize("NFKD", value.translate(mapping))
        .encode("ascii", "ignore")
        .decode()
        .lower()
        .strip()
    )


def display_name(value: str) -> str:
    """Turn the portal's UPPERCASE city names into Turkish title case."""
    value = (value or "").strip()
    if not value:
        return ""
    return value[0] + value[1:].replace("İ", "i").replace("I", "ı").lower()


def parse_number(text: str) -> float | None:
    """Parse a Turkish-formatted number: 1.145 -> 1145, 9.184,85 -> 9184.85."""
    text = text.strip()
    if not text:
        return None
    if "," in text:
        text = text.replace(".", "").replace(",", ".")
    else:
        text = text.replace(".", "")
    try:
        return float(text)
    except ValueError:
        return None


def clean_phrase(value: str) -> str:
    """Trim a parsed address part, drop labels, and normalise case."""
    value = " ".join(value.replace("Mahalle/Köy", "").split())
    value = value.split(":")[-1]
    value = re.sub(
        r"^(Özellikleri|Adresi|Taşınmazın cinsi|Mersin|İl|İli)\b[:\s]*",
        "",
        value,
        flags=re.IGNORECASE,
    )
    value = re.sub(r"^(Mersin|İl|İli)\s+", "", value, flags=re.IGNORECASE)
    value = re.sub(r"\bM$", "", value).strip(" .,;:-")
    value = unicodedata.normalize("NFC", value)
    if value.isupper():
        # Turkish-safe title case: ASCII I is dotless ı, İ is dotted i.
        value = value.replace("I", "ı").replace("İ", "i").lower()
        value = value[:1].upper() + value[1:]
    return value.replace("\u0307", "")


def parse_location(text: str, fallback_county: str = "") -> dict[str, Any]:
    """Extract the address pieces printed in a notice body."""
    town = ""
    for match in TOWN_RE.finditer(text):
        candidate = clean_phrase(match.group("town"))
        words = [word for word in candidate.split() if word.lower() not in {"il", "ili", "mersin"}]
        if words:
            town = " ".join(words[-2:])
            break

    neighbourhood = ""
    for match in NEIGHBOURHOOD_RE.finditer(text):
        candidate = clean_phrase(match.group("name"))
        candidate = re.sub(r".*İlçe(?:si)?\s+", "", candidate, flags=re.IGNORECASE).strip()
        if candidate and fold(candidate) not in {"mahalle", "köy"}:
            neighbourhood = candidate
            break

    mevkii = ""
    for match in MEVKII_RE.finditer(text):
        candidate = clean_phrase(match.group("name"))
        if candidate and fold(candidate) not in {"mahalle", "köy"}:
            mevkii = candidate
            break

    ada = next((m.group("no") for m in ADA_RE.finditer(text)), "")
    parsel = next((m.group("no") for m in PARSEL_RE.finditer(text)), "")
    area = next((parse_number(m.group("no")) for m in AREA_RE.finditer(text)), None)

    return {
        "town": town or fallback_county,
        "neighbourhood": neighbourhood,
        "mevkii": mevkii,
        "ada": ada,
        "parsel": parsel,
        "area_m2": area,
    }


def property_type(title: str, text: str) -> str:
    haystack = f"{title}\n{text}".lower()
    for needle, label in PROPERTY_TYPES:
        if needle in haystack:
            return label
    return "Taşınmaz"


def first_summary(text: str) -> str:
    """Return the descriptive paragraph that follows the notice heading."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    for index, line in enumerate(lines):
        match = re.search(r"Özellikleri\s*:\s*(.+)$", line, re.IGNORECASE)
        if not match:
            continue
        body = match.group(1).strip()
        if len(body) < 40 and index + 1 < len(lines):
            body = f"{body} {lines[index + 1]}".strip()
        return body[:420]
    return next((line[:420] for line in lines if len(line) >= 60), "")


def price_of(ad: dict[str, Any], text: str) -> str:
    attributes = ad.get("attributes") or {}
    for key in ("Muhammen Bedeli", "Muhammen Kıymeti", "Fiyat"):
        value = attributes.get(key)
        if value:
            return str(value)
    match = PRICE_RE.search(text)
    if match:
        return f"{match.group('amount')} TL"
    return ""


class Geocoder:
    """Nominatim lookup with an on-disk cache and a polite request gap."""

    def __init__(self, cache_path: Path, *, enabled: bool = True) -> None:
        self.cache_path = cache_path
        self.enabled = enabled
        self.cache: dict[str, dict[str, Any]] = {}
        self._last_request = 0.0
        if cache_path.exists():
            try:
                self.cache = json.loads(cache_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                self.cache = {}

    def _save(self) -> None:
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        self.cache_path.write_text(
            json.dumps(self.cache, ensure_ascii=False, indent=1), encoding="utf-8"
        )

    def lookup(self, query: str) -> dict[str, Any] | None:
        key = fold(query)
        if key in self.cache:
            return self.cache[key] or None
        if not self.enabled:
            return None
        wait = NOMINATIM_GAP - (time.monotonic() - self._last_request)
        if wait > 0:
            time.sleep(wait)
        self._last_request = time.monotonic()

        params = urllib.parse.urlencode(
            {
                "q": query,
                "format": "jsonv2",
                "limit": 1,
                "countrycodes": "tr",
                "addressdetails": 1,
            }
        )
        request = urllib.request.Request(
            f"{NOMINATIM}?{params}",
            headers={"User-Agent": NOMINATIM_AGENT, "Accept": "application/json"},
        )
        result: dict[str, Any] | None = None
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                data = json.load(response)
            if data:
                top = data[0]
                result = {
                    "lat": float(top["lat"]),
                    "lon": float(top["lon"]),
                    "label": top.get("display_name", query),
                }
        except (urllib.error.URLError, TimeoutError, KeyError, ValueError) as exc:
            print(f"  geocode error for {query!r}: {exc}", file=sys.stderr)

        self.cache[key] = result or {}
        self._save()
        return result

    def locate(
        self,
        city: str,
        town: str,
        neighbourhood: str,
        mevkii: str,
    ) -> dict[str, Any]:
        """Find the most precise point we can for one notice."""
        city = display_name(city)
        queries: list[tuple[str, str]] = []
        if neighbourhood:
            queries.append((f"{neighbourhood}, {town}, {city}", "mahalle"))
        if mevkii and fold(mevkii) != fold(neighbourhood):
            queries.append((f"{mevkii}, {town}, {city}", "mevkii"))
        queries.append((f"{town}, {city}", "ilçe"))
        queries.append((f"{city}, Türkiye", "il"))

        for query, precision in queries:
            hit = self.lookup(query)
            if hit:
                return {**hit, "precision": precision}

        return {
            "lat": TURKIYE_CENTER[0],
            "lon": TURKIYE_CENTER[1],
            "label": f"{city}, Türkiye (yaklaşık)",
            "precision": "il",
        }


def normalise_city(raw: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": int(raw["id"]),
        "name": display_name(str(raw.get("name") or "")),
        "plate": raw.get("plateNumber"),
    }


def normalise_county(raw: dict[str, Any]) -> dict[str, Any]:
    return {"id": int(raw["id"]), "name": str(raw.get("name") or "").strip()}


def collect_county(
    client: IlanClient,
    geocoder: Geocoder,
    city: dict[str, Any],
    county: dict[str, Any],
    *,
    days: int = DEFAULT_DAYS,
    max_ads: int = DEFAULT_MAX_PER_COUNTY,
    log: bool = True,
) -> dict[str, Any]:
    """Collect the notices of one county and return a county feed."""
    start = dt.date.today() - dt.timedelta(days=days)
    wanted = fold(county["name"])
    summaries: dict[str, dict[str, Any]] = {}

    for ad in client.iter_ads(
        text=county["name"],
        city_id=city["id"],
        category_id=EMLAK_CATEGORY_ID,
        published_after=start,
        page_size=20,
        max_results=max(40, max_ads * 4),
    ):
        summaries.setdefault(ad["id"], ad)

    ads: list[dict[str, Any]] = []
    skipped = 0
    for summary in summaries.values():
        if len(ads) >= max_ads:
            break
        try:
            detail = client.get_ad(summary["id"])
        except IlanError as exc:
            if log:
                print(f"  skip {summary['id']}: {exc}", file=sys.stderr)
            continue

        text = detail.get("content_text") or ""
        location = parse_location(text, fallback_county=summary.get("county") or "")
        if fold(location["town"]) != wanted:
            skipped += 1
            continue

        pin = geocoder.locate(city["name"], location["town"], location["neighbourhood"], location["mevkii"])
        title_area = next(
            (parse_number(m.group("no")) for m in AREA_RE.finditer(detail.get("title") or "")),
            None,
        )
        address_parts = [city["name"], location["town"]]
        if location["neighbourhood"]:
            address_parts.append(f"{location['neighbourhood']} Mahallesi")
        if location["mevkii"]:
            address_parts.append(f"{location['mevkii']} Mevkii")
        if location["ada"]:
            address_parts.append(f"{location['ada']} ada")
        if location["parsel"]:
            address_parts.append(f"{location['parsel']} parsel")

        ads.append(
            {
                "id": detail["id"],
                "ad_no": detail.get("ad_no"),
                "title": detail.get("title"),
                "advertiser": detail.get("advertiser"),
                "city": city["name"],
                "town": location["town"],
                "neighbourhood": location["neighbourhood"],
                "mevkii": location["mevkii"],
                "ada": location["ada"],
                "parsel": location["parsel"],
                "address": ", ".join(address_parts),
                "lat": pin["lat"],
                "lon": pin["lon"],
                "location_label": pin["label"],
                "location_precision": pin["precision"],
                "published_at": detail.get("published_at"),
                "url": detail.get("url"),
                "price": price_of(summary, text),
                "area_m2": title_area if title_area is not None else location["area_m2"],
                "property_type": property_type(detail.get("title") or "", text),
                "summary": first_summary(text),
            }
        )

    ads.sort(key=lambda item: item.get("published_at") or "", reverse=True)
    if log:
        print(
            f"  {county['name']}: {len(ads)} kept / {len(summaries)} found"
            f" ({skipped} other town)",
            file=sys.stderr,
        )
    return {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "city": city,
        "county": county,
        "counts": {"found": len(summaries), "kept": len(ads), "skipped": skipped},
        "ads": ads,
    }


def merge_feeds(feeds: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """Merge county feeds into one deduplicated feed."""
    feeds = list(feeds)
    if not feeds:
        raise ValueError("nothing to merge")
    city = feeds[0]["city"]
    counties = [feed["county"] for feed in feeds]
    seen: dict[str, dict[str, Any]] = {}
    generated = ""
    for feed in feeds:
        generated = max(generated, feed.get("generated_at") or "")
        for ad in feed["ads"]:
            seen.setdefault(ad["id"], ad)
    ads = sorted(seen.values(), key=lambda item: item.get("published_at") or "", reverse=True)
    return {
        "generated_at": generated,
        "source": "https://www.ilan.gov.tr",
        "city": city,
        "counties": counties,
        "counts": {
            "found": sum(feed["counts"]["found"] for feed in feeds),
            "kept": len(ads),
            "skipped": sum(feed["counts"]["skipped"] for feed in feeds),
        },
        "ads": ads,
    }


def resolve_city(client: IlanClient, *, name: str | None, city_id: int | None) -> dict[str, Any]:
    """Find one city in the portal's reference list."""
    cities = [normalise_city(raw) for raw in client.list_cities()]
    if city_id is not None:
        for city in cities:
            if city["id"] == city_id:
                return city
        raise SystemExit(f"city id {city_id} not found")
    assert name is not None
    needle = fold(name)
    for city in cities:
        if fold(city["name"]) == needle or fold(city["name"]).startswith(needle):
            return city
    raise SystemExit(f"city {name!r} not found (try --city-id)")


def resolve_counties(
    client: IlanClient,
    city: dict[str, Any],
    *,
    names: Iterable[str],
    all_towns: bool,
) -> list[dict[str, Any]]:
    counties = [normalise_county(raw) for raw in client.list_counties(city["id"])]
    if all_towns:
        return counties
    by_name = {fold(county["name"]): county for county in counties}
    picked: list[dict[str, Any]] = []
    for name in names:
        county = by_name.get(fold(name))
        if not county:
            available = ", ".join(c["name"] for c in counties)
            raise SystemExit(f"county {name!r} not found in {city['name']}. Available: {available}")
        if county not in picked:
            picked.append(county)
    if not picked:
        raise SystemExit("no counties selected (use --towns or --all-towns)")
    return picked


def collect(
    *,
    city: dict[str, Any],
    counties: list[dict[str, Any]],
    days: int = DEFAULT_DAYS,
    max_ads: int = DEFAULT_MAX_PER_COUNTY,
    geocode: bool = True,
    cache_path: Path = DEFAULT_CACHE,
) -> dict[str, Any]:
    """Collect several counties of one city and merge them into a feed."""
    client = IlanClient()
    geocoder = Geocoder(cache_path / "geocode.json", enabled=geocode)
    feeds = [
        collect_county(client, geocoder, city, county, days=days, max_ads=max_ads)
        for county in counties
    ]
    return merge_feeds(feeds)


def main() -> int:
    parser = argparse.ArgumentParser(description="collect ilan.gov.tr property notices")
    city_group = parser.add_mutually_exclusive_group(required=True)
    city_group.add_argument("--city", help="city (il) name, e.g. Mersin")
    city_group.add_argument("--city-id", type=int, help="portal city id, e.g. 67")
    parser.add_argument("--towns", nargs="+", default=[], help="county (ilçe) names")
    parser.add_argument("--all-towns", action="store_true", help="every county of the city")
    parser.add_argument("--days", type=int, default=DEFAULT_DAYS)
    parser.add_argument("--max", type=int, default=DEFAULT_MAX_PER_COUNTY, help="cap per county")
    parser.add_argument("--out", type=Path, help="write the feed here (default: stdout)")
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--no-geocode", action="store_true")
    args = parser.parse_args()

    client = IlanClient()
    city = resolve_city(client, name=args.city, city_id=args.city_id)
    counties = resolve_counties(client, city, names=args.towns, all_towns=args.all_towns)

    feed = collect(
        city=city,
        counties=counties,
        days=args.days,
        max_ads=args.max,
        geocode=not args.no_geocode,
        cache_path=args.cache,
    )

    payload = json.dumps(feed, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(payload, encoding="utf-8")
        print(
            f"wrote {args.out} — {feed['counts']['kept']} notices "
            f"from {len(counties)} counties",
            file=sys.stderr,
        )
    else:
        sys.stdout.write(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
