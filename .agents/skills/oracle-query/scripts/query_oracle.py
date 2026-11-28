#!/usr/bin/env python3
"""Run one Oracle SQL statement through the Bigdata Portal query API."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

DEFAULT_PORTAL_URL = "https://bigdata-portal.corp.shiqiao.com"
SHARED_CONFIG = Path.home() / ".Codex" / "skills" / "impala-sql-query" / "config.local.json"
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}


def emit(value: dict[str, Any], status: int = 0) -> int:
    print(json.dumps(value, ensure_ascii=False, default=str))
    return status


def load_config() -> dict[str, Any]:
    try:
        with SHARED_CONFIG.open("r", encoding="utf-8") as config_file:
            config = json.load(config_file)
    except FileNotFoundError:
        return {}
    except Exception:
        raise ValueError("Unable to read the shared Impala skill config file.") from None
    if not isinstance(config, dict):
        raise ValueError("The shared Impala skill config must be a JSON object.")
    return config


def response_json(response_bytes: bytes) -> dict[str, Any]:
    try:
        value = json.loads(response_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return {"error": "Portal returned a non-JSON response."}
    return value if isinstance(value, dict) else {"error": "Portal returned a non-object JSON response."}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, help="Stable Oracle datasource name, for example credzy")
    args = parser.parse_args()

    try:
        config = load_config()
    except ValueError as exc:
        return emit({"state": "configuration_error", "error": str(exc)}, 2)

    base_url = (os.environ.get("BIGDATA_PORTAL_URL") or config.get("BIGDATA_PORTAL_URL") or DEFAULT_PORTAL_URL).strip().rstrip("/")
    token = os.environ.get("DB_QUERY_API_TOKEN") or config.get("DB_QUERY_API_TOKEN") or ""
    if not token:
        return emit({"state": "configuration_error", "error": "Set DB_QUERY_API_TOKEN or configure it in the shared Impala skill config."}, 2)

    parsed_url = urlsplit(base_url)
    if not parsed_url.hostname or parsed_url.path not in ("", "/") or parsed_url.query or parsed_url.fragment:
        return emit({"state": "configuration_error", "error": "BIGDATA_PORTAL_URL must be an origin URL without a path, query, or fragment."}, 2)
    if parsed_url.scheme != "https" and not (parsed_url.scheme == "http" and parsed_url.hostname.lower() in LOCAL_HOSTS):
        return emit({"state": "configuration_error", "error": "Use HTTPS for non-local portal URLs."}, 2)

    sql = sys.stdin.read().strip()
    if not sql:
        return emit({"state": "input_error", "error": "SQL must be provided on stdin."}, 2)

    payload = json.dumps({"db": args.db, "sql": sql}).encode("utf-8")
    request = Request(
        f"{base_url}/api/dbquery/query",
        data=payload,
        headers={
            "X-API-Token": token,
            "Accept": "application/json",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urlopen(request, timeout=150) as response:
            body = response_json(response.read())
            if body.get("code", 0) != 0:
                return emit({"state": "query_failed", "httpStatus": response.status, "response": body}, 1)
            return emit(body)
    except HTTPError as exc:
        body = response_json(exc.read())
        return emit({"state": "query_failed", "httpStatus": exc.code, "response": body}, 1)
    except (URLError, TimeoutError, OSError) as exc:
        return emit({"state": "request_failed", "error": str(exc)}, 1)


if __name__ == "__main__":
    raise SystemExit(main())
