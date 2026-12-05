#!/usr/bin/env python3
"""Local API server for the ilan.gov.tr map.

Serves the city/county reference lists and the collected notices so the
frontend can let the user pick a province and any number of its counties. Every
county result is cached on disk, so the second visit is instant; the first one
takes as long as the portal detail fetches and geocoding need.

    python3 serve.py                        # API on http://127.0.0.1:8787
    python3 serve.py --static frontend/dist # also serve the built app
    python3 serve.py --ttl 3600             # rebuild county caches after an hour

Endpoints:

    GET /api/health
    GET /api/cities
    GET /api/counties?cityId=67
    GET /api/ilans?cityId=67&countyIds=9781,9783[&refresh=1][&days=30]

The API is read-only and unauthenticated. It is meant for local development on
127.0.0.1; do not expose it to the internet.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import mimetypes
import socketserver
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from collect_emlak import (
    DEFAULT_CACHE,
    DEFAULT_DAYS,
    DEFAULT_MAX_PER_COUNTY,
    Geocoder,
    collect_county,
    merge_feeds,
    normalise_city,
    normalise_county,
)
from ilan_client import IlanClient, IlanError

REF_TTL = 7 * 24 * 3600


class ApiError(RuntimeError):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def _now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def _read_json(path: Path, *, max_age: float | None = None) -> Any | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if max_age is not None:
        try:
            fetched = dt.datetime.fromisoformat(str(data.get("fetched_at")))
        except ValueError:
            return None
        if (_now() - fetched).total_seconds() > max_age:
            return None
    return data


def _write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(path)


class Portal:
    """Cached access to the portal: reference lists and county collections."""

    def __init__(
        self,
        cache_dir: Path,
        *,
        ttl: float,
        days: int,
        max_ads: int,
        geocode: bool,
    ) -> None:
        self.cache_dir = cache_dir
        self.ref_dir = cache_dir / "ref"
        self.collect_dir = cache_dir / "collect"
        self.ttl = ttl
        self.days = days
        self.max_ads = max_ads
        self.client = IlanClient()
        self.geocoder = Geocoder(cache_dir / "geocode.json", enabled=geocode)
        self.collect_lock = threading.Lock()
        self._ref_lock = threading.Lock()

    # -- reference lists ---------------------------------------------------

    def cities(self) -> list[dict[str, Any]]:
        with self._ref_lock:
            path = self.ref_dir / "cities.json"
            cached = _read_json(path, max_age=REF_TTL)
            if cached is None:
                items = [normalise_city(raw) for raw in self.client.list_cities()]
                items.sort(key=lambda item: item["name"])
                _write_json(path, {"fetched_at": _now().isoformat(), "items": items})
                return items
            return cached["items"]

    def city(self, city_id: int) -> dict[str, Any]:
        for city in self.cities():
            if city["id"] == city_id:
                return city
        raise ApiError(400, f"unknown cityId {city_id}")

    def counties(self, city_id: int) -> list[dict[str, Any]]:
        self.city(city_id)
        with self._ref_lock:
            path = self.ref_dir / f"counties-{city_id}.json"
            cached = _read_json(path, max_age=REF_TTL)
            if cached is None:
                items = [normalise_county(raw) for raw in self.client.list_counties(city_id)]
                items.sort(key=lambda item: item["name"])
                _write_json(path, {"fetched_at": _now().isoformat(), "items": items})
                return items
            return cached["items"]

    # -- collections -------------------------------------------------------

    def county_feed(
        self,
        city: dict[str, Any],
        county: dict[str, Any],
        *,
        refresh: bool,
    ) -> dict[str, Any]:
        path = self.collect_dir / f"{city['id']}-{county['id']}.json"
        if not refresh:
            cached = _read_json(path, max_age=self.ttl)
            if cached is not None:
                return cached["feed"]

        # Serialise collection: the portal rate-limits, and one lock also keeps
        # the shared client, geocoder and cache files consistent.
        with self.collect_lock:
            if not refresh:
                cached = _read_json(path, max_age=self.ttl)
                if cached is not None:
                    return cached["feed"]
            print(f"[collect] {city['name']} / {county['name']}", flush=True)
            feed = collect_county(
                self.client,
                self.geocoder,
                city,
                county,
                days=self.days,
                max_ads=self.max_ads,
            )
            _write_json(
                path,
                {"fetched_at": _now().isoformat(timespec="seconds"), "feed": feed},
            )
            return feed

    def ilans(
        self,
        *,
        city_id: int,
        county_ids: list[int],
        refresh: bool,
        days: int | None,
    ) -> dict[str, Any]:
        city = self.city(city_id)
        available = {county["id"]: county for county in self.counties(city_id)}
        unknown = [county_id for county_id in county_ids if county_id not in available]
        if unknown:
            raise ApiError(400, f"counties not in city {city_id}: {unknown}")
        if not county_ids:
            raise ApiError(400, "countyIds is required")

        if days is not None:
            self.days = max(1, min(days, 365))

        feeds = [
            self.county_feed(city, available[county_id], refresh=refresh)
            for county_id in county_ids
        ]
        return merge_feeds(feeds)


class Handler(BaseHTTPRequestHandler):
    server_version = "ilangovtr/0.2"
    protocol_version = "HTTP/1.1"

    portal: Portal
    static_dir: Path | None = None

    # -- plumbing ----------------------------------------------------------

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        print(f"{self.address_string()} {format % args}", flush=True)

    def _cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _json(self, payload: Any, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    # -- routes ------------------------------------------------------------

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if not parsed.path.startswith("/api/"):
            self._static(parsed.path)
            return
        try:
            payload = self._api(parsed.path, parse_qs(parsed.query))
        except ApiError as exc:
            self._json({"error": str(exc)}, exc.status)
            return
        except IlanError as exc:
            self._json({"error": f"ilan.gov.tr: {exc}"}, 502)
            return
        except Exception as exc:  # keep the server alive on unexpected input
            self.log_message("unhandled error: %s", exc)
            self._json({"error": "internal error"}, 500)
            return
        self._json(payload)

    def _api(self, path: str, query: dict[str, list[str]]) -> Any:
        if path == "/api/health":
            return {
                "ok": True,
                "cache": str(self.portal.cache_dir),
                "ttl_seconds": self.portal.ttl,
                "days": self.portal.days,
                "max_per_county": self.portal.max_ads,
            }
        if path == "/api/cities":
            return self.portal.cities()
        if path == "/api/counties":
            return self.portal.counties(_int_param(query, "cityId"))
        if path == "/api/ilans":
            county_ids = _int_list(query, "countyIds")
            if not county_ids:
                raise ApiError(400, "countyIds is required, e.g. ?countyIds=9781,9783")
            days = query.get("days", [None])[0]
            return self.portal.ilans(
                city_id=_int_param(query, "cityId"),
                county_ids=county_ids,
                refresh=_bool_param(query, "refresh"),
                days=int(days) if days else None,
            )
        raise ApiError(404, f"unknown endpoint {path}")

    def _static(self, path: str) -> None:
        if self.static_dir is None:
            self._json({"error": "static files are not served (use --static)"}, 404)
            return
        root = self.static_dir.resolve()
        relative = path.lstrip("/") or "index.html"
        target = (root / relative).resolve()
        if root not in target.parents and target != root:
            self.send_error(403)
            return
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            target = root / "index.html"  # single-page app fallback
        if not target.is_file():
            self.send_error(404)
            return

        body = target.read_bytes()
        content_type, _ = mimetypes.guess_type(target.name)
        self.send_response(200)
        self.send_header("Content-Type", content_type or "application/octet-stream")
        self.send_header("Content-Length", str(len(body)))
        # Hashed assets can be cached; index.html must not be.
        if target.name == "index.html":
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)


class Server(ThreadingHTTPServer):
    """Threaded HTTP server that skips the slow reverse-DNS lookup on bind."""

    daemon_threads = True

    def server_bind(self) -> None:
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


def _int_param(query: dict[str, list[str]], name: str) -> int:
    raw = query.get(name, [""])[0]
    try:
        return int(raw)
    except (TypeError, ValueError):
        raise ApiError(400, f"{name} must be an integer") from None


def _int_list(query: dict[str, list[str]], name: str) -> list[int]:
    ids: list[int] = []
    for raw in query.get(name, []):
        for part in raw.split(","):
            part = part.strip()
            if not part:
                continue
            try:
                value = int(part)
            except ValueError:
                raise ApiError(400, f"{name} must be comma-separated integers") from None
            if value not in ids:
                ids.append(value)
    return ids


def _bool_param(query: dict[str, list[str]], name: str) -> bool:
    return query.get(name, ["0"])[0].lower() in {"1", "true", "yes"}


def main() -> int:
    parser = argparse.ArgumentParser(description="local API for the ilan.gov.tr map")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--ttl", type=float, default=6 * 3600, help="county cache age in seconds")
    parser.add_argument("--days", type=int, default=DEFAULT_DAYS)
    parser.add_argument("--max", type=int, default=DEFAULT_MAX_PER_COUNTY, help="cap per county")
    parser.add_argument("--static", type=Path, help="serve this directory too (e.g. frontend/dist)")
    parser.add_argument("--no-geocode", action="store_true")
    args = parser.parse_args()

    Handler.portal = Portal(
        args.cache,
        ttl=args.ttl,
        days=args.days,
        max_ads=args.max,
        geocode=not args.no_geocode,
    )
    Handler.static_dir = args.static

    server = Server((args.host, args.port), Handler)
    print(f"ilan API on http://{args.host}:{args.port}", flush=True)
    print(f"cache: {args.cache.resolve()}  ttl: {args.ttl:.0f}s", flush=True)
    if args.static:
        print(f"static: {args.static.resolve()}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstopping", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
