#!/usr/bin/env python3
"""Local API server for the ilan.gov.tr map (FastAPI).

Serves the city/county reference lists and the collected notices so the
frontend can let the user pick a province and any number of its counties. Every
county result is cached on disk, so the second visit is instant; the first one
takes as long as the portal detail fetches and geocoding need.

    python3 backend/serve.py                        # convenience wrapper (uvicorn)
    python3 backend/serve.py --static frontend/dist # also serve the built app

Endpoints:

    GET /api/health
    GET /api/cities
    GET /api/counties?cityId=67
    GET /api/ilans?cityId=67&countyIds=9781,9783[&refresh=1][&days=30]

The API is read-only and unauthenticated. Default bind is 0.0.0.0 (all
interfaces); do not expose it to the public internet.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import logging
import threading
import time
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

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
from tkgm import get_client as get_tkgm_client

REF_TTL = 7 * 24 * 3600

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("ilangovtr")


def _ms(seconds: float) -> int:
    return int(seconds * 1000)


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


def _parse_county_ids(raw: str | None) -> list[int]:
    if not raw:
        return []
    ids: list[int] = []
    for part in raw.split(","):
        part = part.strip()
        if not part:
            continue
        try:
            ids.append(int(part))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=f"invalid county id {part!r}") from exc
    return ids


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
        raise HTTPException(status_code=400, detail=f"unknown cityId {city_id}")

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
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        path = self.collect_dir / f"{city['id']}-{county['id']}.json"
        label = f"{city['name']}/{county['name']}"

        if not refresh:
            cached = _read_json(path, max_age=self.ttl)
            if cached is not None:
                log.info("county cache hit city=%s county=%s", city["id"], county["id"])
                return cached["feed"], {
                    "countyId": county["id"],
                    "county": county["name"],
                    "source": "cache",
                    "ms": 0,
                    "ads": len((cached.get("feed") or {}).get("ads") or []),
                }

        # Serialise collection: the portal rate-limits, and one lock also keeps
        # the shared client, geocoder and cache files consistent.
        wait_started = time.perf_counter()
        with self.collect_lock:
            lock_wait_ms = _ms(time.perf_counter() - wait_started)
            if not refresh:
                cached = _read_json(path, max_age=self.ttl)
                if cached is not None:
                    log.info(
                        "county cache hit-after-wait city=%s county=%s wait_ms=%s",
                        city["id"], county["id"], lock_wait_ms,
                    )
                    return cached["feed"], {
                        "countyId": county["id"],
                        "county": county["name"],
                        "source": "cache",
                        "lock_wait_ms": lock_wait_ms,
                        "ms": 0,
                        "ads": len((cached.get("feed") or {}).get("ads") or []),
                    }

            started = time.perf_counter()
            log.info(
                "collect start city=%s county=%s refresh=%s lock_wait_ms=%s",
                city["id"], county["id"], refresh, lock_wait_ms,
            )
            try:
                feed = collect_county(
                    self.client,
                    self.geocoder,
                    city,
                    county,
                    days=self.days,
                    max_ads=self.max_ads,
                )
            except Exception:
                log.exception(
                    "collect failed city=%s county=%s elapsed_ms=%s",
                    city["id"], county["id"], _ms(time.perf_counter() - started),
                )
                raise
            elapsed_ms = _ms(time.perf_counter() - started)
            _write_json(
                path,
                {"fetched_at": _now().isoformat(timespec="seconds"), "feed": feed},
            )
            counts = feed.get("counts") or {}
            log.info(
                "collect done city=%s county=%s elapsed_ms=%s found=%s kept=%s skipped=%s",
                city["id"], county["id"], elapsed_ms,
                counts.get("found"), counts.get("kept"), counts.get("skipped"),
            )
            return feed, {
                "countyId": county["id"],
                "county": county["name"],
                "source": "refresh" if refresh else "collect",
                "lock_wait_ms": lock_wait_ms,
                "collect_ms": elapsed_ms,
                "ms": lock_wait_ms + elapsed_ms,
                "found": counts.get("found"),
                "kept": counts.get("kept"),
                "skipped": counts.get("skipped"),
            }

    def ilans(
        self,
        *,
        city_id: int,
        county_ids: list[int],
        refresh: bool,
        days: int | None,
    ) -> dict[str, Any]:
        started = time.perf_counter()
        city = self.city(city_id)
        available = {county["id"]: county for county in self.counties(city_id)}
        unknown = [county_id for county_id in county_ids if county_id not in available]
        if unknown:
            raise HTTPException(status_code=400, detail=f"counties not in city {city_id}: {unknown}")
        if not county_ids:
            raise HTTPException(status_code=400, detail="countyIds is required")

        if days is not None:
            self.days = max(1, min(days, 365))

        log.info(
            "ilans start city=%s city_name=%s counties=%s refresh=%s days=%s",
            city_id, city.get("name"), county_ids, refresh, self.days,
        )

        feeds: list[dict[str, Any]] = []
        county_metrics: list[dict[str, Any]] = []
        for county_id in county_ids:
            feed, metric = self.county_feed(city, available[county_id], refresh=refresh)
            feeds.append(feed)
            county_metrics.append(metric)

        merged = merge_feeds(feeds)
        total_ms = _ms(time.perf_counter() - started)
        metrics = {
            "refresh": refresh,
            "days": self.days,
            "total_ms": total_ms,
            "counties": county_metrics,
        }
        merged["metrics"] = metrics
        log.info(
            "ilans done city=%s counties=%s refresh=%s total_ms=%s ads=%s metrics=%s",
            city_id, county_ids, refresh, total_ms,
            (merged.get("counts") or {}).get("kept"),
            json.dumps(metrics, ensure_ascii=False),
        )
        return merged


def create_app(portal: Portal, static_dir: Path | None = None) -> FastAPI:
    app = FastAPI(title="ilangovtr API", docs_url=None, redoc_url=None)
    app.state.portal = portal
    # Allow any origin to call the read-only API (no credentials).
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["X-Response-Time-Ms"],
    )

    @app.middleware("http")
    async def add_metrics(request: Request, call_next):
        started = time.perf_counter()
        response = await call_next(request)
        elapsed_ms = _ms(time.perf_counter() - started)
        response.headers["X-Response-Time-Ms"] = str(elapsed_ms)
        if request.url.path.startswith("/api/"):
            log.info(
                "request %s %s status=%s response_ms=%s",
                request.method, request.url.path, response.status_code, elapsed_ms,
            )
        return response

    @app.get("/api/health")
    def health(request: Request) -> dict[str, Any]:
        started = time.perf_counter()
        payload = {
            "ok": True,
            "cache": str(portal.cache_dir),
            "ttl_seconds": int(portal.ttl),
            "days": portal.days,
            "max_per_county": portal.max_ads,
        }
        payload["metrics"] = {"total_ms": _ms(time.perf_counter() - started)}
        return payload

    @app.get("/api/cities")
    def cities() -> list[dict[str, Any]]:
        try:
            return portal.cities()
        except (IlanError, OSError, ValueError, json.JSONDecodeError) as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.get("/api/counties")
    def counties(cityId: int = Query(...)) -> list[dict[str, Any]]:  # noqa: N803
        try:
            return portal.counties(cityId)
        except HTTPException:
            raise
        except (IlanError, OSError, ValueError, json.JSONDecodeError) as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.get("/api/parsel-sorgu")
    def parsel_sorgu(
        il: str = Query(default=""),
        ilce: str = Query(default=""),
        mahalle: str = Query(default=""),
        ada: str = Query(default=""),
        parsel: str = Query(default=""),
    ) -> dict[str, Any]:
        started = time.perf_counter()
        try:
            result = get_tkgm_client().resolve(
                il=il.strip(),
                ilce=ilce.strip(),
                mahalle=mahalle.strip(),
                ada=ada.strip(),
                parsel=parsel.strip(),
            )
        except Exception as exc:
            result = {
                "ok": False,
                "tkgm_url": None,
                "error": str(exc),
                "query": {"il": il, "ilce": ilce, "mahalle": mahalle, "ada": ada, "parsel": parsel},
                "matched": {},
            }
        result["metrics"] = {"total_ms": round((time.perf_counter() - started) * 1000, 1)}
        return result

    @app.get("/api/ilans")
    def ilans(
        request: Request,
        cityId: int = Query(...),  # noqa: N803
        countyIds: str | None = Query(None),  # noqa: N803
        refresh: bool = Query(False),
        days: int | None = Query(None),
    ) -> dict[str, Any]:
        started = time.perf_counter()
        ids = _parse_county_ids(countyIds)
        log.info(
            "request start %s %s cityId=%s countyIds=%s refresh=%s days=%s",
            request.method, request.url.path, cityId, ids, refresh, days,
        )
        try:
            result = portal.ilans(city_id=cityId, county_ids=ids, refresh=refresh, days=days)
            log.info(
                "request done %s %s status=200 total_ms=%s",
                request.method, request.url.path, _ms(time.perf_counter() - started),
            )
            return result
        except HTTPException as exc:
            log.warning(
                "request error %s %s status=%s total_ms=%s detail=%s",
                request.method, request.url.path, exc.status_code,
                _ms(time.perf_counter() - started), exc.detail,
            )
            raise
        except (IlanError, OSError, ValueError, json.JSONDecodeError) as exc:
            log.exception(
                "request failed %s %s total_ms=%s",
                request.method, request.url.path, _ms(time.perf_counter() - started),
            )
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    if static_dir is not None:
        # Mount last so /api/* stays handled by the routes above.
        app.mount("/", StaticFiles(directory=str(static_dir), html=True), name="static")

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="serve the ilangovtr map API")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--static", type=Path, help="also serve this built frontend directory")
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--ttl", type=int, default=6 * 3600, help="seconds to keep a county cache")
    parser.add_argument("--days", type=int, default=DEFAULT_DAYS, help="look-back window in days")
    parser.add_argument("--max", type=int, default=DEFAULT_MAX_PER_COUNTY, help="max notices per county")
    parser.add_argument("--no-geocode", action="store_true", help="skip Nominatim, use centres")
    args = parser.parse_args()

    static_dir = args.static.resolve() if args.static else None
    if static_dir is not None and not static_dir.is_dir():
        parser.error(f"not a directory: {static_dir}")

    portal = Portal(
        args.cache,
        ttl=float(max(0, args.ttl)),
        days=args.days,
        max_ads=args.max,
        geocode=not args.no_geocode,
    )
    app = create_app(portal, static_dir=static_dir)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
