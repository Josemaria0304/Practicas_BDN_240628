// Auditoría correlacionada.
//   - Evento de SOLICITUD (event_type "request"): uno por petición HTTP, en col_logs (engine "api").
//   - Evento de ACCESO (event_type "access"): lecturas, denegaciones y errores sobre un recurso,
//     en la bitácora del motor del recurso (tb_logs para SQL, col_logs para MongoDB).
//   - Evento de DATOS (event_type "data"): cambios. En PostgreSQL los generan los triggers;
//     en MongoDB los escribe la capa de servicios con before/after.
// Todos comparten request_id. Si la bitácora destino no está disponible, el evento se guarda en un
// archivo local (spool, en un volumen) y se reconcilia después: nunca se pierde un evento de fallo.
import { randomUUID } from "node:crypto";
import { appendFile, readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { pool, coll, C } from "./db.js";
import { config } from "../config.js";

const SENSITIVE = /^(password|current_password|new_password|token|jwt|authorization|provider_method_ref|gateway_response|card_number|cvv)$/i;

/** Quita campos sensibles (también en objetos anidados) antes de guardar en bitácora. */
export function redact(v, depth = 0) {
  if (v == null || depth > 5) return v ?? null;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => redact(x, depth + 1));
  if (v instanceof Date) return v;
  if (typeof v === "object") {
    if (v._bsontype === "ObjectId" || v.constructor?.name === "ObjectId") return String(v);
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = SENSITIVE.test(k) ? "***" : redact(x, depth + 1);
    return out;
  }
  return v;
}

const SQL_OP = { CREATE: "Create", READ: "Read", UPDATE: "Update", DELETE: "Delete", AUTH: "Auth", ADMIN: "Admin", SIMULATION: "Simulation" };

function baseEvent(ctx, e) {
  return {
    event_id: randomUUID(),
    request_id: ctx?.requestId ?? null,
    job_id: e.job_id ?? ctx?.jobId ?? null,
    event_type: e.event_type || "access",
    actor_id: e.actor_id !== undefined ? e.actor_id : (ctx?.user?.id ?? null),
    actor_role: e.actor_role || ctx?.role || "not_registered",
    occurred_at: new Date(),
    ip: ctx?.ip ?? null,
    resource: e.resource ?? null,
    record_id: e.record_id != null ? String(e.record_id) : null,
    operation: e.operation || "READ",
    method: ctx?.method ?? null,
    endpoint: ctx?.endpoint ?? null,
    before: e.before ? redact(e.before) : null,
    after: e.after ? redact(e.after) : null,
    outcome: e.outcome || "SUCCESS",
    http_status: e.http_status ?? null,
    description: String(e.description || "").slice(0, 1000),
    source: e.source || ctx?.source || "api",
    duration_ms: e.duration_ms ?? null
  };
}

async function insertSql(ev) {
  await pool.query(
    `INSERT INTO tb_logs (table_name, operation, db_user, description, operation_status, event_id, request_id, job_id,
       event_type, actor_id, actor_role, ip, engine, record_id, method, endpoint, before_data, after_data, outcome,
       http_status, source, duration_ms, operation_date)
     VALUES ($1,$2,current_user,$3,$4,$5,$6,$7,$8,$9,$10,$11,'postgresql',$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::timestamptz AT TIME ZONE 'UTC')`,
    [ev.resource || "api", SQL_OP[ev.operation] || "Read", ev.description, ev.outcome === "SUCCESS", ev.event_id,
     ev.request_id, ev.job_id, ev.event_type, ev.actor_id, ev.actor_role, ev.ip, ev.record_id, ev.method,
     ev.endpoint?.slice(0, 255), ev.before ? JSON.stringify(ev.before) : null, ev.after ? JSON.stringify(ev.after) : null,
     ev.outcome, ev.http_status, ev.source === "reconciliation" ? "api" : ev.source, ev.duration_ms,
     new Date(ev.occurred_at).toISOString()]
  );
}

async function insertMongo(ev) {
  await coll(C.logs).insertOne({ ...ev, occurred_at: new Date(ev.occurred_at), engine: ev.engine || "mongodb" });
}

// ---------- spool (respaldo duradero) ----------
async function spool(target, ev, err) {
  try {
    await mkdir(dirname(config.auditSpoolFile), { recursive: true });
    await appendFile(config.auditSpoolFile, JSON.stringify({ target, ev, error: String(err?.message || err) }) + "\n");
  } catch (e2) {
    console.error("[audit] no se pudo escribir ni la bitácora ni el spool:", e2.message, JSON.stringify(ev));
  }
}

async function write(target, ev) {
  try {
    if (target === "sql") await insertSql(ev);
    else await insertMongo(ev);
  } catch (e) {
    await spool(target, ev, e);
  }
}

/** Evento en tb_logs (recurso SQL). */
export const auditSql = (ctx, e) => write("sql", { ...baseEvent(ctx, e), engine: "postgresql" });
/** Evento en col_logs (recurso MongoDB o evento de la API). */
export const auditMongo = (ctx, e) => write("mongo", { ...baseEvent(ctx, e), engine: e.engine || "mongodb" });

/** Reintenta los eventos pendientes del spool. Devuelve { flushed, pending }. */
let flushing = false;
export async function flushSpool() {
  if (flushing) return { flushed: 0, pending: await spoolSize() };
  flushing = true;
  try {
    let text;
    try { text = await readFile(config.auditSpoolFile, "utf8"); } catch { return { flushed: 0, pending: 0 }; }
    const lines = text.split("\n").filter(Boolean);
    if (!lines.length) return { flushed: 0, pending: 0 };
    const tmp = config.auditSpoolFile + ".processing";
    await rename(config.auditSpoolFile, tmp);
    const keep = [];
    let flushed = 0;
    for (const line of lines) {
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      try {
        const ev = { ...item.ev, description: item.ev.description + " (reconciliado desde spool)" };
        if (item.target === "sql") await insertSql(ev); else await insertMongo(ev);
        flushed++;
      } catch (e) {
        if (e?.code === 11000 || e?.code === "23505") { flushed++; continue; }   // ya estaba
        keep.push(line);
      }
    }
    if (keep.length) await appendFile(config.auditSpoolFile, keep.join("\n") + "\n");
    await writeFile(tmp, "");
    return { flushed, pending: keep.length };
  } finally {
    flushing = false;
  }
}

export async function spoolSize() {
  try { return (await readFile(config.auditSpoolFile, "utf8")).split("\n").filter(Boolean).length; } catch { return 0; }
}
