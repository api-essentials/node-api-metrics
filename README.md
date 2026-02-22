# node-api-metrics

A small, importable Node.js library that registers **Prometheus metrics**, **health/readiness**, **build info**, and a secure **DB diagnostics** endpoint under:

`/aem/...`

Designed to be embedded into **Express**-based APIs while remaining lightweight and extensible across services.

## Endpoints (mounted under `/aem`)

- `GET  /aem/metrics` — Prometheus scrape endpoint (text format)
- `GET  /aem/health` — summarized health (live + ready)
- `GET  /aem/health/live` — liveness (process is running)
- `GET  /aem/health/ready` — readiness (DB pings + provider pings)
- `GET  /aem/buildinfo` — version/commit/build time + service name
- `POST /aem/db` — connectivity check (empty body) OR secure query execution (guarded)

## Install

```bash
npm i node-api-metrics
# or
yarn add node-api-metrics
```

> Publish this repo under your org and install from that package name, or consume via workspace/git dependency.

## Quick start (Express)

```js
const express = require("express");
const { registerExpress, httpMetricsMiddleware } = require("node-api-metrics");

// Example: pg Pool and ClickHouse client wrappers (you provide these)
const pg =
  /* { query(sql): Promise<{rows, fields?}> , ping(): Promise<void> } */ null;
const ch = /* { query(sql): Promise<any>, ping(): Promise<void> } */ null;

const app = express();

// Optional: instrument all routes (recommended)
app.use(httpMetricsMiddleware({ serviceName: "service-name" }));

registerExpress(app, {
  serviceName: "service-name",
  version: process.env.APP_VERSION || "dev",
  commit: process.env.GIT_SHA || "",
  buildTime: process.env.BUILD_TIME || "",
  allowDBQuery: false, // SAFE DEFAULT
  postgres: pg,
  clickhouse: ch,
  providers: {
    // redis: { ping: async () => ..., query: async (q) => ... }
  },
});

app.listen(8080);
```

## DB endpoint behaviour

### Connectivity check (empty body)

`POST /aem/db` with empty body returns connectivity for postgres/clickhouse/providers.

### Query execution (requires allowDBQuery=true AND `aem:` prefix)

All queries must start with `aem:` (case-insensitive). The prefix is stripped before execution.

If `allowDBQuery=false` and a payload is supplied, the endpoint returns **404**.

### Read-only enforcement

Only read-only statements are allowed (SELECT/WITH/SHOW/DESCRIBE/DESC/EXPLAIN). Mutating or multi-statement queries return **404**.

### 404 on empty or error

If a query errors, returns empty rows, or a provider returns empty result, the endpoint returns **404**.

## Provider interface

A provider is any object with:

```ts
type DiagnosticsProvider = {
  ping: (ctx?: any) => Promise<void>;
  query: (q: string, ctx?: any) => Promise<any>;
};
```

Providers are addressed via `{ "target": "<providerName>" }`.

## Security notes

- `POST /aem/db` is powerful and intended for internal operational use.
- Protect via internal network, auth middleware, or admin JWT.
- Do not expose query execution publicly.
