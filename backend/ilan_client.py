#!/usr/bin/env python3
"""Client for the unofficial ilan.gov.tr search API.

The portal is an Angular single-page app; this module calls the same JSON
endpoints the app calls, using only the Python standard library.

Nothing here is an official API. Keep request volume low (the module enforces a
minimum gap between calls) and expect the portal to change without notice.

Example:
    >>> from ilan_client import IlanClient
    >>> client = IlanClient()
    >>> page = client.search(text="arsa", city_id=67, page_size=10)
    >>> page.total, page.ads[0]["title"]
    (524, 'Mersin Tarsus'ta 3.805 m² mahalle...')
"""

from __future__ import annotations

import datetime as _dt
import html as _html
import html.parser as _html_parser
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Iterator

PORTAL = "https://www.ilan.gov.tr"
_API = "/api/api/services/app"
SEARCH_PATH = f"{_API}/Ad/AdsByFilter"
DETAIL_PATH = f"{_API}/AdDetail/GetAdDetail"
CITY_PATH = f"{_API}/AddressCity/GetAll"
COUNTY_PATH = f"{_API}/AddressCounty/GetAll"

PAGE_SIZE_LIMIT = 50
DEFAULT_TIMEOUT = 30
DEFAULT_RETRIES = 3
MIN_REQUEST_GAP = 0.5  # seconds; ~2 requests/second at most

# The UI sends browser-like headers; the endpoint rejects some bare clients.
_HEADERS = {
    "accept": "text/plain",
    "accept-language": "tr-TR,tr;q=0.9,en;q=0.8",
    "content-type": "application/json-patch+json",
    "origin": PORTAL,
    "referer": f"{PORTAL}/ilan/tum-ilanlar",
    "user-agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
    ),
    "x-request-origin": "IGT-UI",
    "x-requested-with": "XMLHttpRequest",
}


class IlanError(RuntimeError):
    """Base error for portal requests."""


class IlanHttpError(IlanError):
    """Non-retryable HTTP response."""

    def __init__(self, status: int, url: str, body: str = "") -> None:
        super().__init__(f"HTTP {status} for {url}")
        self.status = status
        self.url = url
        self.body = body


@dataclass(slots=True)
class SearchPage:
    """One page of search results."""

    total: int
    ads: list[dict[str, Any]] = field(default_factory=list)

    def __iter__(self) -> Iterator[dict[str, Any]]:
        return iter(self.ads)


class _TextExtractor(_html_parser.HTMLParser):
    """Collect visible text and turn block tags into newlines."""

    _BLOCKS = {
        "p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6",
        "table", "section", "article",
    }

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in self._BLOCKS:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in self._BLOCKS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        self.parts.append(data)


def html_to_text(content: str) -> str:
    """Return the readable text of an HTML fragment, one block per line."""
    if not content:
        return ""
    parser = _TextExtractor()
    parser.feed(content)
    parser.close()
    raw = _html.unescape("".join(parser.parts))
    lines = [" ".join(line.split()) for line in raw.splitlines()]
    return "\n".join(line for line in lines if line).strip()


def _to_date(value: str | _dt.date | None, *, end_of_day: bool = False) -> str | None:
    """Format a date as DD.MM.YYYY, the format the portal expects."""
    if value is None:
        return None
    if isinstance(value, _dt.datetime):
        value = value.date()
    if isinstance(value, _dt.date):
        return value.strftime("%d.%m.%Y")
    text = str(value).strip()
    for fmt in ("%d.%m.%Y", "%Y-%m-%d"):
        try:
            return _dt.datetime.strptime(text, fmt).strftime("%d.%m.%Y")
        except ValueError:
            continue
    raise ValueError(f"unsupported date: {value!r}")


class IlanClient:
    """Small, polite client for the portal's search and detail endpoints."""

    def __init__(
        self,
        *,
        timeout: int = DEFAULT_TIMEOUT,
        retries: int = DEFAULT_RETRIES,
        min_gap: float = MIN_REQUEST_GAP,
    ) -> None:
        self.timeout = timeout
        self.retries = max(1, retries)
        self.min_gap = max(0.0, min_gap)
        self._last_request = 0.0

    # -- transport ---------------------------------------------------------

    def _throttle(self) -> None:
        remaining = self.min_gap - (time.monotonic() - self._last_request)
        if remaining > 0:
            time.sleep(remaining)
        self._last_request = time.monotonic()

    def _request(
        self,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        payload: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        url = PORTAL + path
        if params:
            url += "?" + urllib.parse.urlencode(
                {k: v for k, v in params.items() if v is not None}
            )
        data = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")

        last_error: Exception | None = None
        for attempt in range(self.retries):
            self._throttle()
            request = urllib.request.Request(
                url,
                data=data,
                headers=_HEADERS,
                method="POST" if data is not None else "GET",
            )
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    return json.load(response)
            except urllib.error.HTTPError as exc:
                body = exc.read().decode("utf-8", "replace")
                if exc.code == 429 or exc.code >= 500:
                    last_error = exc
                    time.sleep(2 ** attempt)
                    continue
                raise IlanHttpError(exc.code, url, body) from exc
            except (urllib.error.URLError, TimeoutError) as exc:
                last_error = exc
                time.sleep(2 ** attempt)

        raise IlanError(f"giving up on {url}: {last_error}")

    # -- search ------------------------------------------------------------

    def search(
        self,
        *,
        text: str | None = None,
        city_id: int | None = None,
        county_id: int | None = None,
        category_id: int | None = None,
        ad_type: int | None = None,
        published_after: str | _dt.date | None = None,
        published_before: str | _dt.date | None = None,
        page: int = 1,
        page_size: int = 20,
    ) -> SearchPage:
        """Search notices. ``page`` is 1-based, ``page_size`` at most 50."""
        if page < 1:
            raise ValueError("page must be >= 1")
        if not 1 <= page_size <= PAGE_SIZE_LIMIT:
            raise ValueError(f"page_size must be 1..{PAGE_SIZE_LIMIT}")

        keys: dict[str, list[Any]] = {}
        if text:
            keys["q"] = [text]
        if city_id is not None:
            keys["aci"] = [int(city_id)]
        if county_id is not None:
            keys["cty"] = [int(county_id)]
        if category_id is not None:
            keys["txv"] = [int(category_id)]
        if ad_type is not None:
            keys["ats"] = [int(ad_type)]

        after = _to_date(published_after)
        before = _to_date(published_before)
        if after:
            keys["ppdmin"] = [after]
        if before:
            keys["ppdmax"] = [before]

        result = self._request(
            SEARCH_PATH,
            payload={
                "keys": keys,
                "skipCount": (page - 1) * page_size,
                "maxResultCount": page_size,
            },
        ).get("result") or {}

        raw_ads = result.get("ads") or []
        return SearchPage(
            total=int(result.get("numFound") or 0),
            ads=[_summarise_ad(ad) for ad in raw_ads],
        )

    def iter_ads(self, *, max_results: int | None = None, **search_kwargs: Any) -> Iterator[dict[str, Any]]:
        """Yield every result, paging through the search endpoint."""
        page_size = int(search_kwargs.pop("page_size", PAGE_SIZE_LIMIT))
        page = int(search_kwargs.pop("page", 1))
        seen = 0
        while True:
            batch = self.search(page=page, page_size=page_size, **search_kwargs)
            if not batch.ads:
                return
            for ad in batch.ads:
                yield ad
                seen += 1
                if max_results is not None and seen >= max_results:
                    return
            if seen >= batch.total:
                return
            page += 1

    # -- detail ------------------------------------------------------------

    def get_ad(self, ad_id: str | int) -> dict[str, Any]:
        """Fetch one notice with its full text and HTML body."""
        result = self._request(DETAIL_PATH, params={"id": ad_id}).get("result")
        if not result:
            raise IlanError(f"notice {ad_id!r} not found")
        content_html = result.get("content") or ""
        ad = _summarise_ad(result)
        ad.update(
            {
                "content_html": content_html,
                "content_text": html_to_text(content_html),
            }
        )
        return ad

    # -- address reference -------------------------------------------------

    def list_cities(self) -> list[dict[str, Any]]:
        return self._list_all(CITY_PATH)

    def list_counties(self, city_id: int | None = None) -> list[dict[str, Any]]:
        params = {"AddressCityId": city_id} if city_id is not None else None
        return self._list_all(COUNTY_PATH, params=params)

    def _list_all(self, path: str, *, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        """Read an ABP-style paged `GetAll` endpoint to the end."""
        items: list[dict[str, Any]] = []
        skip = 0
        batch_size = 1000
        while True:
            query = dict(params or {})
            query.update({"SkipCount": skip, "MaxResultCount": batch_size})
            result = self._request(path, params=query).get("result") or {}
            batch = result.get("items") or []
            items.extend(batch)
            skip += len(batch)
            total = int(result.get("totalCount") or 0)
            if not batch or skip >= total:
                return items


def _summarise_ad(raw: dict[str, Any]) -> dict[str, Any]:
    attributes = {
        str(item.get("key")): item.get("value")
        for item in (raw.get("adTypeFilters") or [])
        if item.get("key")
    }
    return {
        "id": str(raw.get("id") or ""),
        "ad_no": raw.get("adNo"),
        "title": raw.get("title"),
        "advertiser": raw.get("advertiserName"),
        "city": raw.get("addressCityName"),
        "county": raw.get("addressCountyName"),
        "published_at": raw.get("publishStartDate"),
        "source": raw.get("adSourceName"),
        "archived": bool(raw.get("isArchived")),
        "url": PORTAL + (raw.get("urlStr") or ""),
        "attributes": attributes,
    }


def main() -> int:
    """Tiny command-line smoke test: search by city id or fetch one notice."""
    import argparse

    parser = argparse.ArgumentParser(description="query ilan.gov.tr")
    parser.add_argument("--search", "-s", help="free-text query")
    parser.add_argument("--city-id", type=int, help="portal city id (Mersin = 67)")
    parser.add_argument("--county-id", type=int, help="portal county id")
    parser.add_argument("--category-id", type=int, help="portal category id (Emlak = 1)")
    parser.add_argument("--page", type=int, default=1)
    parser.add_argument("--page-size", type=int, default=20)
    parser.add_argument("--detail", help="fetch one notice by portal id")
    parser.add_argument("--json", action="store_true", help="print raw JSON")
    args = parser.parse_args()

    client = IlanClient()
    if args.detail:
        data: Any = client.get_ad(args.detail)
    else:
        page = client.search(
            text=args.search,
            city_id=args.city_id,
            county_id=args.county_id,
            category_id=args.category_id,
            page=args.page,
            page_size=args.page_size,
        )
        data = {"total": page.total, "ads": page.ads}

    print(json.dumps(data, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
