// Consulta de bitácoras (solo lectura): tb_logs (SQL), col_logs (NoSQL), vista combinada,
// reconstrucción por request_id y estadísticas. No existen endpoints para editar o borrar auditoría.
// Acceso: superadmin todo; admin la auditoría operativa (sin los eventos de superadmin).
import { route } from "../lib/registry.js";
import { z } from "../lib/common.js";
import { many, one, coll, C } from "../lib/db.js";
import { unprocessable } from "../lib/errors.js";
import { ADMINS, ROLES, ANON, config } from "../config.js";

const OPS = ["CREATE", "READ", "UPDATE", "DELETE", "AUTH", "ADMIN", "SIMULATION"];
const OUTCOMES = ["SUCCESS", "DENIED", "ERROR", "PENDING"];
const LEGACY_OUTCOME = { SUCCESS: "exitoso", DENIED: "denegado", ERROR: "error" };

const filters = z.object({
  actor_id: z.coerce.number().int().positive().optional(),
  role: z.enum([...ROLES, ANON]).optional(),
  from: z.iso.datetime({ offset: true }).optional().describe("ISO 8601 UTC, inclusive"),
  to: z.iso.datetime({ offset: true }).optional().describe("ISO 8601 UTC, exclusivo"),
  operation: z.enum(OPS).optional(),
  outcome: z.enum(OUTCOMES).optional(),
  resource: z.string().min(2).max(100).optional().describe("Tabla o colección"),
  request_id: z.string().min(8).max(64).optional(),
  job_id: z.string().min(8).max(64).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(config.pageMax).default(20)
}).strict();

function checkRange(q) {
  if (q.from && q.to) {
    const a = new Date(q.from), b = new Date(q.to);
    if (a >= b) throw unprocessable("from debe ser anterior a to");
    if (b - a > 366 * 86400000) throw unprocessable("El rango máximo es de 366 días");
  }
}

// ---------- SQL ----------
function sqlWhere(ctx, q) {
  const w = [], v = [];
  const add = (expr, val) => { v.push(val); w.push(expr.replace("?", `$${v.length}`)); };
  if (ctx.role === "admin") w.push("actor_role IS DISTINCT FROM 'superadmin'");
  if (q.actor_id) add("actor_id = ?", q.actor_id);
  if (q.role) add("actor_role = ?", q.role);
  if (q.from) add("occurred_at >= (?::timestamptz AT TIME ZONE 'UTC')", q.from);
  if (q.to) add("occurred_at < (?::timestamptz AT TIME ZONE 'UTC')", q.to);
  if (q.operation) add("operation = ?", q.operation);
  if (q.outcome) add("outcome = ?", q.outcome);
  if (q.resource) add("resource = ?", q.resource);
  if (q.request_id) add("request_id = ?", q.request_id);
  if (q.job_id) add("job_id = ?", q.job_id);
  return { where: w.length ? "WHERE " + w.join(" AND ") : "", v };
}

const sqlRow = (r) => ({ ...r, engine: "postgresql", occurred_at: r.occurred_at ? new Date(r.occurred_at + "Z").toISOString() : null });

async function sqlLogs(ctx, q, take, skip = 0) {
  const { where, v } = sqlWhere(ctx, q);
  const total = (await one(`SELECT count(*)::int AS n FROM vw_logs_sql_api ${where}`, v)).n;
  const rows = await many(`SELECT event_id, request_id, job_id, event_type, actor_id, actor_role, db_user,
                                  to_char(occurred_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS occurred_at, ip, resource, record_id,
                                  operation, method, endpoint, before, after, outcome, http_status, description, source, duration_ms, seq
                             FROM vw_logs_sql_api ${where} ORDER BY occurred_at DESC, seq DESC LIMIT ${take} OFFSET ${skip}`, v);
  return { total, rows: rows.map(sqlRow) };
}

// ---------- MongoDB (formato Unidad 3 + formato Unidad 2 normalizado) ----------
function mongoMatch(ctx, q) {
  const and = [];
  const both = (a, b, val) => and.push({ $or: [{ [a]: val }, { [b]: val }] });
  if (ctx.role === "admin") and.push({ actor_role: { $ne: "superadmin" } }, { rol: { $ne: "superadmin" } });
  if (q.actor_id) and.push({ actor_id: q.actor_id });
  if (q.role) both("actor_role", "rol", q.role);
  if (q.from || q.to) {
    const r = {}; if (q.from) r.$gte = new Date(q.from); if (q.to) r.$lt = new Date(q.to);
    both("occurred_at", "fecha", r);
  }
  if (q.operation) both("operation", "operacion", q.operation);
  if (q.outcome) and.push({ $or: [{ outcome: q.outcome }, { estado: LEGACY_OUTCOME[q.outcome] ?? "__none__" }] });
  if (q.resource) both("resource", "coleccion", q.resource);
  if (q.request_id) and.push({ request_id: q.request_id });
  if (q.job_id) and.push({ job_id: q.job_id });
  return and.length ? { $and: and } : {};
}

const normalize = (d) => d.event_id ? {
  event_id: d.event_id, request_id: d.request_id ?? null, job_id: d.job_id ?? null, event_type: d.event_type, actor_id: d.actor_id ?? null,
  actor_role: d.actor_role ?? null, db_user: d.db_user ?? null, occurred_at: new Date(d.occurred_at).toISOString(), ip: d.ip ?? null,
  engine: d.engine, resource: d.resource ?? null, record_id: d.record_id ?? null, operation: d.operation, method: d.method ?? null,
  endpoint: d.endpoint ?? null, before: d.before ?? null, after: d.after ?? null, outcome: d.outcome, http_status: d.http_status ?? null,
  description: d.description, source: d.source, duration_ms: d.duration_ms ?? null
} : {
  event_id: String(d._id), request_id: null, job_id: null, event_type: "data", actor_id: null, actor_role: d.rol ?? null,
  db_user: d.usuario ?? null, occurred_at: d.fecha ? new Date(d.fecha).toISOString() : null, ip: d.ip ?? null, engine: "mongodb",
  resource: d.coleccion ?? null, record_id: d.documento_id ? String(d.documento_id) : null, operation: d.operacion,
  method: null, endpoint: null, before: d.datos_anteriores ?? null, after: d.datos_nuevos ?? null,
  outcome: { exitoso: "SUCCESS", denegado: "DENIED", error: "ERROR" }[d.estado] || d.estado, http_status: null,
  description: d.descripcion, source: `legacy:${d.origen || "unidad2"}`, duration_ms: null
};

async function mongoLogs(ctx, q, take, skip = 0) {
  const match = mongoMatch(ctx, q);
  const [total, rows] = await Promise.all([
    coll(C.logs).countDocuments(match),
    coll(C.logs).aggregate([
      { $match: match },
      { $addFields: { _ts: { $ifNull: ["$occurred_at", "$fecha"] } } },
      { $sort: { _ts: -1, _id: -1 } }, { $skip: skip }, { $limit: take }, { $project: { _ts: 0 } }
    ]).toArray()
  ]);
  return { total, rows: rows.map(normalize) };
}

const page = (q) => ({ take: q.limit, skip: (q.page - 1) * q.limit });

route({
  method: "get", path: "/logs/sql", tag: "Auditoría", roles: ADMINS, query: filters,
  summary: "Eventos de tb_logs con filtros y paginación",
  description: "Triggers (cambios de datos, source=trigger/database), lecturas y denegaciones de la API (source=api) y registros históricos de MySQL (source=legacy).",
  audit: { engine: "postgresql", resource: "tb_logs", operation: "READ" },
  handler: async (ctx) => {
    checkRange(ctx.query);
    const { take, skip } = page(ctx.query);
    const r = await sqlLogs(ctx, ctx.query, take, skip);
    return { engine: "postgresql", page: ctx.query.page, limit: ctx.query.limit, total: r.total, data: r.rows };
  }
});

route({
  method: "get", path: "/logs/nosql", tag: "Auditoría", roles: ADMINS, query: filters,
  summary: "Eventos de col_logs con filtros y paginación",
  description: "Incluye eventos de solicitud de la API (engine=api), cambios y lecturas de MongoDB, GraphQL y los registros de la Unidad 2 normalizados.",
  audit: { engine: "mongodb", resource: C.logs, operation: "READ" },
  handler: async (ctx) => {
    checkRange(ctx.query);
    const { take, skip } = page(ctx.query);
    const r = await mongoLogs(ctx, ctx.query, take, skip);
    return { engine: "mongodb", page: ctx.query.page, limit: ctx.query.limit, total: r.total, data: r.rows };
  }
});

route({
  method: "get", path: "/logs", tag: "Auditoría", roles: ADMINS, query: filters,
  summary: "Bitácora híbrida: formato común y orden cronológico estable",
  description: "Une tb_logs y col_logs ordenando por occurred_at desc y desempate por motor y event_id. Si un motor falla, partial=true e indica cuál (no se presenta como completo).",
  example: { page: 1, limit: 20, total: 240, partial: false, engines: { postgresql: "OK", mongodb: "OK" }, data: [{ engine: "postgresql", request_id: "…", actor_role: "buyer", operation: "UPDATE", outcome: "SUCCESS" }] },
  audit: { engine: "hybrid", resource: "tb_logs+col_logs", operation: "READ" },
  handler: async (ctx) => {
    const q = ctx.query;
    checkRange(q);
    const need = q.page * q.limit;
    const [s, m] = await Promise.allSettled([sqlLogs(ctx, q, need), mongoLogs(ctx, q, need)]);
    const rows = [...(s.status === "fulfilled" ? s.value.rows : []), ...(m.status === "fulfilled" ? m.value.rows : [])]
      .sort((a, b) => (b.occurred_at || "").localeCompare(a.occurred_at || "") || a.engine.localeCompare(b.engine) || String(b.event_id).localeCompare(String(a.event_id)));
    const engines = { postgresql: s.status === "fulfilled" ? "OK" : "UNAVAILABLE", mongodb: m.status === "fulfilled" ? "OK" : "UNAVAILABLE" };
    return {
      page: q.page, limit: q.limit,
      total: (s.value?.total || 0) + (m.value?.total || 0),
      partial: Object.values(engines).includes("UNAVAILABLE"), engines,
      data: rows.slice((q.page - 1) * q.limit, need)
    };
  }
});

route({
  method: "get", path: "/logs/requests/{requestId}", tag: "Auditoría", roles: ADMINS,
  params: z.object({ requestId: z.string().min(8).max(64) }).strict(),
  summary: "Reconstruir una solicitud: eventos SQL y NoSQL con el mismo request_id, en orden cronológico",
  example: { request_id: "…", events: 4, engines: ["api", "mongodb", "postgresql"], outcomes: { SUCCESS: 4 }, timeline: [] },
  audit: { engine: "hybrid", resource: "tb_logs+col_logs", operation: "READ" },
  handler: async (ctx) => {
    const q = { request_id: ctx.params.requestId };
    const [s, m] = await Promise.allSettled([sqlLogs(ctx, q, 500), mongoLogs(ctx, q, 500)]);
    const timeline = [...(s.value?.rows || []), ...(m.value?.rows || [])]
      .sort((a, b) => (a.occurred_at || "").localeCompare(b.occurred_at || "") || (a.event_type === "request") - (b.event_type === "request"));
    const outcomes = {};
    for (const e of timeline) outcomes[e.outcome] = (outcomes[e.outcome] || 0) + 1;
    return {
      request_id: ctx.params.requestId, events: timeline.length,
      engines: [...new Set(timeline.map((e) => e.engine))].sort(), outcomes,
      final_outcome: timeline.find((e) => e.event_type === "request")?.outcome ?? null,
      partial: s.status !== "fulfilled" || m.status !== "fulfilled",
      timeline
    };
  }
});

route({
  method: "get", path: "/logs/statistics", tag: "Auditoría", roles: ADMINS,
  query: filters.pick({ from: true, to: true }).extend({}).strict(),
  summary: "Resumen por rol, usuario, motor, día y resultado",
  description: "Por defecto los últimos 7 días.",
  audit: { engine: "hybrid", resource: "tb_logs+col_logs", operation: "READ" },
  handler: async (ctx) => {
    const to = ctx.query.to ? new Date(ctx.query.to) : new Date();
    const from = ctx.query.from ? new Date(ctx.query.from) : new Date(to - 7 * 86400000);
    checkRange({ from: from.toISOString(), to: to.toISOString() });
    const adminCut = ctx.role === "admin" ? "AND actor_role IS DISTINCT FROM 'superadmin'" : "";
    const range = "occurred_at >= ($1::timestamptz AT TIME ZONE 'UTC') AND occurred_at < ($2::timestamptz AT TIME ZONE 'UTC')";
    const sq = (col) => many(`SELECT ${col} AS k, count(*)::int AS n FROM vw_logs_sql_api WHERE ${range} ${adminCut} GROUP BY 1 ORDER BY 2 DESC LIMIT 20`, [from.toISOString(), to.toISOString()]);
    const mMatch = { occurred_at: { $gte: from, $lt: to }, ...(ctx.role === "admin" ? { actor_role: { $ne: "superadmin" } } : {}) };
    const mq = (field) => coll(C.logs).aggregate([{ $match: mMatch }, { $group: { _id: field, n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 20 }]).toArray()
      .then((r) => r.map((x) => ({ k: x._id, n: x.n })));
    const [sql, mongo] = await Promise.allSettled([
      Promise.all([sq("actor_role"), sq("actor_id"), sq("outcome"), sq("operation"), sq("to_char(occurred_at, 'YYYY-MM-DD')"), sq("source")]),
      Promise.all([mq("$actor_role"), mq("$actor_id"), mq("$outcome"), mq("$operation"), mq({ $dateToString: { format: "%Y-%m-%d", date: "$occurred_at" } }), mq("$engine")])
    ]);
    const shape = (r) => r.status === "fulfilled"
      ? Object.fromEntries(["by_role", "by_actor", "by_outcome", "by_operation", "by_day", "by_source_or_engine"].map((k, i) => [k, r.value[i]]))
      : { error: "Motor no disponible" };
    return { from: from.toISOString(), to: to.toISOString(), postgresql: shape(sql), mongodb: shape(mongo),
      partial: sql.status !== "fulfilled" || mongo.status !== "fulfilled" };
  }
});
