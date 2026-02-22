import type { Application, Request, Response, NextFunction } from "express";
import promClient from "prom-client";

export type DiagnosticsProvider = {
  ping: (signal?: AbortSignal) => Promise<void>;
  query: (q: string, signal?: AbortSignal) => Promise<any>;
};

export type QueryableDB = {
  // query should return a shape compatible with pg Pool ({ rows, fields }) or any JSON-serializable object.
  query: (q: string) => Promise<any>;
  // ping should throw on failure.
  ping: () => Promise<void>;
};

export type Config = {
  serviceName: string;

  version?: string;
  commit?: string;
  buildTime?: string;

  // Mount base path (default "/aem")
  basePath?: string;

  // Built-in DBs (optional)
  postgres?: QueryableDB | null;
  clickhouse?: QueryableDB | null;

  // Additional systems
  providers?: Record<string, DiagnosticsProvider>;

  // Security guard
  allowDBQuery?: boolean;

  // Limits / timeouts
  maxRows?: number;        // default 200
  pingTimeoutMs?: number;  // default 1000
  queryTimeoutMs?: number; // default 5000
};

export type HTTPMetricsOptions = {
  serviceName: string;
  // Optional: function to derive route label
  routeLabel?: (req: Request) => string;
};

const DEFAULTS = {
  basePath: "/aem",
  maxRows: 200,
  pingTimeoutMs: 1000,
  queryTimeoutMs: 5000,
};

const AEM_PREFIX = "aem:";

// Metrics
const register = promClient.register;
const httpRequestDuration = new promClient.Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: ["service", "method", "route", "status"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
});
const httpRequestsTotal = new promClient.Counter({
  name: "http_requests_total",
  help: "HTTP requests total",
  labelNames: ["service", "method", "route", "status"] as const,
});

let defaultMetricsStarted = false;
function ensureDefaultMetrics() {
  if (!defaultMetricsStarted) {
    promClient.collectDefaultMetrics();
    defaultMetricsStarted = true;
  }
}

export function httpMetricsMiddleware(opts: HTTPMetricsOptions) {
  ensureDefaultMetrics();
  const routeLabel = opts.routeLabel ?? ((req) => (req.route && req.route.path ? String(req.route.path) : req.path || "unknown"));
  return function (req: Request, res: Response, next: NextFunction) {
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      const end = process.hrtime.bigint();
      const durSeconds = Number(end - start) / 1e9;
      const status = String(res.statusCode);
      const route = routeLabel(req);
      httpRequestDuration.labels(opts.serviceName, req.method, route, status).observe(durSeconds);
      httpRequestsTotal.labels(opts.serviceName, req.method, route, status).inc(1);
    });
    next();
  };
}

export function registerExpress(app: Application, cfg: Config) {
  ensureDefaultMetrics();
  const basePath = (cfg.basePath ?? DEFAULTS.basePath).replace(/\/+$/, "") || "/aem";
  const allowDBQuery = Boolean(cfg.allowDBQuery);
  const maxRows = cfg.maxRows ?? DEFAULTS.maxRows;
  const pingTimeoutMs = cfg.pingTimeoutMs ?? DEFAULTS.pingTimeoutMs;
  const queryTimeoutMs = cfg.queryTimeoutMs ?? DEFAULTS.queryTimeoutMs;

  // Build info gauge (exposed as metric too)
  const buildInfo = new promClient.Gauge({
    name: "build_info",
    help: "Build information",
    labelNames: ["service", "version", "commit", "build_time"] as const,
  });
  buildInfo.labels(
    cfg.serviceName,
    cfg.version ?? "",
    cfg.commit ?? "",
    cfg.buildTime ?? "",
  ).set(1);

  app.get(`${basePath}/`, (_req, res) => {
    res.json({
      ok: true,
      service: cfg.serviceName,
      routes: [
        `${basePath}/metrics`,
        `${basePath}/health`,
        `${basePath}/health/live`,
        `${basePath}/health/ready`,
        `${basePath}/buildinfo`,
        `${basePath}/db`,
      ],
    });
  });

  app.get(`${basePath}/metrics`, async (_req, res) => {
    res.set("Content-Type", register.contentType);
    res.send(await register.metrics());
  });

  app.get(`${basePath}/buildinfo`, (_req, res) => {
    res.json({
      ok: true,
      service: cfg.serviceName,
      version: cfg.version ?? "",
      commit: cfg.commit ?? "",
      build_time: cfg.buildTime ?? "",
      timestamp: new Date().toISOString(),
    });
  });

  app.get(`${basePath}/health/live`, (_req, res) => {
    res.json({ ok: true, live: true, timestamp: new Date().toISOString() });
  });

  app.get(`${basePath}/health/ready`, async (_req, res) => {
    const r = await readiness(cfg, pingTimeoutMs);
    res.status(r.ok ? 200 : 503).json(r);
  });

  app.get(`${basePath}/health`, async (_req, res) => {
    const ready = await readiness(cfg, pingTimeoutMs);
    res.status(ready.ok ? 200 : 503).json({
      ok: ready.ok,
      live: true,
      ready: ready,
      timestamp: new Date().toISOString(),
    });
  });

  // DB endpoint needs raw body access (supports raw sql string OR JSON)
  // Users can still register express.json() globally; this route reads raw bytes itself.
  app.post(`${basePath}/db`, rawBodyHandler(async (body, _req, res) => {
    const trimmed = body.trim();

    // Connectivity mode: empty body only
    if (!trimmed) {
      const r = await connectivity(cfg, pingTimeoutMs);
      res.status(r.ok ? 200 : 503).json(r);
      return;
    }

    // Payload supplied but query execution disabled -> 404
    if (!allowDBQuery) {
      res.status(404).json({ ok: false });
      return;
    }

    // Parse request
    const reqObj = parseDbRequest(trimmed);

    // Require aem: prefix for any query
    const stripped = stripAemPrefix(reqObj.query);
    if (!stripped) {
      res.status(404).json({ ok: false });
      return;
    }

    // Validate read-only
    if (isMutatingOrDangerousSQL(stripped)) {
      res.status(404).json({ ok: false });
      return;
    }

    const target = normalizeTarget(reqObj.target);
    try {
      const result = await withTimeout(queryTimeoutMs, async () => {
        if (target === "postgres") {
          if (!cfg.postgres) throw new Error("postgres not configured");
          return await cfg.postgres.query(stripped);
        }
        if (target === "clickhouse") {
          if (!cfg.clickhouse) throw new Error("clickhouse not configured");
          return await cfg.clickhouse.query(stripped);
        }
        const p = (cfg.providers ?? {})[target];
        if (!p) throw new Error("provider not configured");
        return await p.query(stripped);
      });

      // Normalize result & enforce non-empty
      const normalized = normalizeQueryResult(result, maxRows);
      if (!normalized || normalized.rowCount === 0) {
        res.status(404).json({ ok: false });
        return;
      }

      res.json({
        ok: true,
        target,
        query: stripped,
        columns: normalized.columns,
        row_count: normalized.rowCount,
        rows: normalized.rows,
        results_json: JSON.stringify(normalized.rows),
        timestamp: new Date().toISOString(),
      });
    } catch {
      // Security policy: do not leak errors here
      res.status(404).json({ ok: false });
    }
  }));
}

// --- Helpers ---

function rawBodyHandler(fn: (body: string, req: Request, res: Response) => Promise<void>) {
  return async function (req: Request, res: Response) {
    // Read up to 1MB
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > (1 << 20)) {
        res.status(413).end();
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      await fn(body, req, res);
    });
    req.on("error", () => res.status(400).end());
  };
}

function parseDbRequest(body: string): { target: string; query: string } {
  // Allow JSON {target, query} OR raw string query
  try {
    const obj = JSON.parse(body);
    if (obj && typeof obj === "object") {
      const target = typeof obj.target === "string" ? obj.target : "";
      const query = typeof obj.query === "string" ? obj.query : body;
      return { target, query: String(query ?? "").trim() };
    }
  } catch {
    // ignore
  }
  return { target: "", query: body.trim() };
}

function normalizeTarget(t: string): string {
  const s = (t ?? "").trim().toLowerCase();
  if (!s) return "postgres";
  if (s === "pg" || s === "postgres") return "postgres";
  if (s === "ch" || s === "clickhouse") return "clickhouse";
  return s;
}

function stripAemPrefix(q: string): string | null {
  const s = (q ?? "").trim();
  if (!s) return null;
  if (s.length < AEM_PREFIX.length) return null;
  if (s.slice(0, AEM_PREFIX.length).toLowerCase() !== AEM_PREFIX) return null;
  const rest = s.slice(AEM_PREFIX.length).trim();
  return rest ? rest : null;
}

const mutatingSQLWord = new RegExp(String.raw`(?i)\b(insert|update|delete|merge|upsert|replace|truncate|alter|drop|create|grant|revoke|comment|rename|attach|detach|optimize|vacuum|reindex|cluster|analyze|refresh|materialized|set|reset|copy|call|execute|prepare|deallocate|lock|unlock)\b`);

// JS RegExp doesn't support (?i) inline flag; rebuild properly:
const mutatingSQLWordI = /\b(insert|update|delete|merge|upsert|replace|truncate|alter|drop|create|grant|revoke|comment|rename|attach|detach|optimize|vacuum|reindex|cluster|analyze|refresh|materialized|set|reset|copy|call|execute|prepare|deallocate|lock|unlock)\b/i;

function isMutatingOrDangerousSQL(q: string): boolean {
  let qq = (q ?? "").trim();
  if (!qq) return true;

  // Disallow multi-statement queries.
  if (qq.includes(";")) {
    const trim = qq.trim();
    // Allow a single trailing semicolon
    const count = (trim.match(/;/g) || []).length;
    if (count !== 1 || !trim.endsWith(";")) return true;
    qq = trim.slice(0, -1).trim();
    if (!qq) return true;
  }

  const l = qq.toLowerCase();
  if (!(l.startsWith("select") || l.startsWith("with") || l.startsWith("show") || l.startsWith("describe") || l.startsWith("desc") || l.startsWith("explain"))) {
    return true;
  }

  // Strip simple '--' comments before keyword scan
  const lines = qq.split("\n").map((line) => {
    const idx = line.indexOf("--");
    return idx >= 0 ? line.slice(0, idx) : line;
  });
  qq = lines.join("\n");

  return mutatingSQLWordI.test(qq);
}

async function readiness(cfg: Config, pingTimeoutMs: number) {
  const out: any = {
    ok: true,
    service: cfg.serviceName,
    timestamp: new Date().toISOString(),
    postgres: await pingDb(cfg.postgres, pingTimeoutMs),
    clickhouse: await pingDb(cfg.clickhouse, pingTimeoutMs),
  };

  if (cfg.providers && Object.keys(cfg.providers).length > 0) {
    out.providers = {};
    for (const [name, p] of Object.entries(cfg.providers)) {
      out.providers[name] = await pingProvider(p, pingTimeoutMs);
    }
  }

  // Determine overall ok (only consider configured deps)
  let ok = true;
  if (out.postgres.configured && !out.postgres.ok) ok = false;
  if (out.clickhouse.configured && !out.clickhouse.ok) ok = false;
  if (out.providers) {
    for (const v of Object.values(out.providers)) {
      const m: any = v;
      if (m.configured && !m.ok) { ok = false; break; }
    }
  }
  out.ok = ok;
  return out;
}

async function connectivity(cfg: Config, pingTimeoutMs: number) {
  return readiness(cfg, pingTimeoutMs);
}

async function pingDb(db: QueryableDB | null | undefined, timeoutMs: number) {
  if (!db) return { configured: false };
  try {
    await withTimeout(timeoutMs, () => db.ping());
    return { configured: true, ok: true };
  } catch (e: any) {
    return { configured: true, ok: false, error: String(e?.message ?? e) };
  }
}

async function pingProvider(p: DiagnosticsProvider | null | undefined, timeoutMs: number) {
  if (!p) return { configured: false };
  try {
    await withTimeout(timeoutMs, () => p.ping());
    return { configured: true, ok: true };
  } catch (e: any) {
    return { configured: true, ok: false, error: String(e?.message ?? e) };
  }
}

async function withTimeout<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    // Note: fn doesn't receive signal in this minimal wrapper. Providers/DBs can implement their own timeouts.
    return await Promise.race([
      fn(),
      new Promise<T>((_, rej) => ac.signal.addEventListener("abort", () => rej(new Error("timeout")))),
    ]);
  } finally {
    clearTimeout(t);
  }
}

function normalizeQueryResult(result: any, maxRows: number): { columns: string[]; rows: any[]; rowCount: number } | null {
  if (result == null) return null;

  // pg Pool style: { rows: [], fields: [{name}] }
  if (Array.isArray(result.rows)) {
    const rows = result.rows.slice(0, maxRows);
    const cols = Array.isArray(result.fields) ? result.fields.map((f: any) => String(f?.name ?? "")).filter(Boolean) :
      (rows.length > 0 ? Object.keys(rows[0]) : []);
    return { columns: cols, rows, rowCount: rows.length };
  }

  // ClickHouse client might return { data: [...] }
  if (Array.isArray(result.data)) {
    const rows = result.data.slice(0, maxRows);
    const cols = rows.length > 0 ? Object.keys(rows[0]) : [];
    return { columns: cols, rows, rowCount: rows.length };
  }

  // If an array is returned directly
  if (Array.isArray(result)) {
    const rows = result.slice(0, maxRows);
    const cols = rows.length > 0 && typeof rows[0] === "object" && rows[0] != null ? Object.keys(rows[0]) : [];
    return { columns: cols, rows, rowCount: rows.length };
  }

  // Otherwise treat as single object
  if (typeof result === "object") {
    const rows = [result];
    const cols = Object.keys(result);
    return { columns: cols, rows, rowCount: 1 };
  }

  return null;
}
