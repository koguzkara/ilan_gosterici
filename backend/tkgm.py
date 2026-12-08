"""Resolve il/ilçe/mahalle(or köy)/ada/parsel to a TKGM Parsel Sorgu URL.

Uses TKGM's public CBS idari/parsel endpoints (no browser automation).
"""

from __future__ import annotations

import json
import re
import unicodedata
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any

CBS = "https://cbsapi.tkgm.gov.tr/megsiswebapi.v3.1/api"
PARSEL_SORGU = "https://parselsorgu.tkgm.gov.tr/"
UA = "ilangovtr/0.1 (+local development)"


def fold(value: str) -> str:
    mapping = str.maketrans("çğıöşüÇĞİÖŞÜ", "cgiosuCGIOSU")
    value = unicodedata.normalize("NFKD", (value or "").translate(mapping))
    value = value.encode("ascii", "ignore").decode().lower()
    value = re.sub(r"[^a-z0-9]+", " ", value).strip()
    return re.sub(r"\s+", " ", value)


def _norm_mahalle(name: str) -> str:
    name = fold(name)
    for suffix in (" mahallesi", " mah", " koyu", " koy"):
        if name.endswith(suffix):
            name = name[: -len(suffix)].strip()
    return name


def _get_json(url: str, timeout: float = 20.0) -> Any:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "ignore")[:300]
        raise RuntimeError(f"HTTP {exc.code} for {url}: {body}") from exc


@dataclass
class Ref:
    id: int
    name: str


class TkgmClient:
    def __init__(self) -> None:
        self._ils: list[Ref] | None = None
        self._ilces: dict[int, list[Ref]] = {}
        self._mahalleler: dict[int, list[Ref]] = {}

    def ils(self) -> list[Ref]:
        if self._ils is None:
            data = _get_json(f"{CBS}/idariYapi/ilListe")
            self._ils = [Ref(int(f["properties"]["id"]), str(f["properties"]["text"])) for f in data.get("features", [])]
        return self._ils

    def ilces(self, il_id: int) -> list[Ref]:
        if il_id not in self._ilces:
            data = _get_json(f"{CBS}/idariYapi/ilceListe/{il_id}")
            self._ilces[il_id] = [Ref(int(f["properties"]["id"]), str(f["properties"]["text"])) for f in data.get("features", [])]
        return self._ilces[il_id]

    def mahalleler(self, ilce_id: int) -> list[Ref]:
        if ilce_id not in self._mahalleler:
            data = _get_json(f"{CBS}/idariYapi/mahalleListe/{ilce_id}")
            features = data.get("features", []) if isinstance(data, dict) else []
            self._mahalleler[ilce_id] = [Ref(int(f["properties"]["id"]), str(f["properties"]["text"])) for f in features]
        return self._mahalleler[ilce_id]

    def _find(self, items: list[Ref], name: str, normalizer=fold) -> Ref | None:
        needle = normalizer(name)
        if not needle:
            return None
        for item in items:
            if normalizer(item.name) == needle:
                return item
        for item in items:
            n = normalizer(item.name)
            if n.startswith(needle) or needle.startswith(n):
                return item
        for item in items:
            n = normalizer(item.name)
            if needle in n or n in needle:
                return item
        return None

    def resolve(self, *, il: str, ilce: str, mahalle: str = "", ada: str = "", parsel: str = "") -> dict[str, Any]:
        result: dict[str, Any] = {
            "query": {"il": il, "ilce": ilce, "mahalle": mahalle, "ada": ada, "parsel": parsel},
            "ok": False,
            "tkgm_url": None,
            "error": None,
            "matched": {},
        }
        il_ref = self._find(self.ils(), il)
        if not il_ref:
            result["error"] = f"İl bulunamadı: {il}"
            return result
        result["matched"]["il"] = {"id": il_ref.id, "name": il_ref.name}

        ilce_ref = self._find(self.ilces(il_ref.id), ilce)
        if not ilce_ref:
            result["error"] = f"İlçe bulunamadı: {ilce}"
            return result
        result["matched"]["ilce"] = {"id": ilce_ref.id, "name": ilce_ref.name}

        mahalle_ref = self._find(self.mahalleler(ilce_ref.id), mahalle, _norm_mahalle) if mahalle else None
        if mahalle_ref:
            result["matched"]["mahalle"] = {"id": mahalle_ref.id, "name": mahalle_ref.name}

        ada_s = str(ada).strip()
        parsel_s = str(parsel).strip()
        if not mahalle:
            result["error"] = "Mahalle/köy eksik"
        elif not mahalle_ref:
            result["error"] = f"Mahalle/köy bulunamadı: {mahalle}"
        elif not ada_s or not parsel_s:
            result["error"] = "Ada/parsel eksik"
        else:
            result["ok"] = True
            result["tkgm_url"] = f"{PARSEL_SORGU}#ara/idari/{mahalle_ref.id}/{ada_s}/{parsel_s}/"
        return result


_client: TkgmClient | None = None


def get_client() -> TkgmClient:
    global _client
    if _client is None:
        _client = TkgmClient()
    return _client
