---
name: oracle-query
description: >-
  Use this skill when querying Oracle data sources through the bigdata-portal database
  query API, or when diagnosing Oracle query API authentication and permissions.
---

# Oracle query through bigdata-portal

Use the portal's database query API for Oracle. Oracle credentials stay in db-proxy's datasource configuration; this skill only sends SQL and the shared portal API token.

## Shared token

- The portal has one global `dbQueryApiToken` (`DB_QUERY_API_TOKEN`) for Impala and Oracle; there are no engine-specific query tokens.
- `scripts/query_oracle.py` uses `DB_QUERY_API_TOKEN` and `BIGDATA_PORTAL_URL` environment variables when set. Otherwise it reads both values from `~/.Codex/skills/impala-sql-query/config.local.json`, the same owner-only (`0600`) config used by the Impala query skill. It does not copy or persist credentials elsewhere.
- Never put the token in this file, SQL, command-line arguments, logs, or chat, and never print it. Do not use browser cookies or the data-sync token.
- The portal server must be configured with the matching `dbQueryApiToken` / `DB_QUERY_API_TOKEN`. A missing or mismatched token falls through to normal session authentication and returns `401 未登录或会话已过期`; stop after that response rather than trying another credential.

## Query procedure

1. Confirm the stable datasource name from the portal ACL or the user. If it is unknown, request `GET /api/db/acl` with the shared `X-API-Token` and use an authorized returned datasource name. The request `db` is the datasource ID/name (for example, `credzy`); it is not the Oracle Service Name or owner/schema.
2. Submit one read-only Oracle SQL statement to `POST /api/dbquery/query`. Use `scripts/query_oracle.py`, which reads SQL from stdin, loads the shared token without exposing it, and uses the synchronous Oracle endpoint.
3. Preserve Oracle owner qualification in SQL when needed, such as `OWNER.TABLE`. Do not rewrite the owner as the datasource name.
4. Return the API result and its database error details without exposing the token. Do not retry failed requests with a different token or route.

Example:

```sh
cat <<'SQL' | python3 <skill-dir>/scripts/query_oracle.py --db credzy
SELECT * FROM predit.Crs_p_Bz_Inacctinf t
WHERE acctcode = 'MSY241210501000017-9'
SQL
```

## Permission and error handling

- The `db-query-api` virtual role must include an Oracle `engineRules` entry for the datasource with `read: true` and `write: false`. `tables: null` allows all tables in that datasource; an array limits access to listed tables.
- `401 未登录或会话已过期` means the configured shared API token was not recognized by the portal. Stop and report that the local Impala token and production portal token need to be aligned; creating this skill does not configure the production server token.
- `403` after authentication usually means the virtual role does not authorize that datasource/table or the request is outside the token's read-only API scope.
- The synchronous endpoint accepts only MySQL/Oracle and a single read-only SQL statement. Impala uses the asynchronous database jobs API; do not change Oracle requests to that route.
- Do not retry a failed query by changing credentials, switching datasources, removing owner qualification, or broadening permissions without user direction. Report the specific error and the configuration needed.
