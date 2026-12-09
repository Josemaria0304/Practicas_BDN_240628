// Conexiones: PostgreSQL (pg, consultas parametrizadas) y MongoDB (driver oficial).
// Cada motor usa su cuenta técnica de mínimo privilegio (api_rest).
import pg from "pg";
import { MongoClient } from "mongodb";
import { config } from "../config.js";

// numeric -> number (precios e importes), bigint -> number (ids)
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export const pool = new pg.Pool({
  connectionString: config.pgUrl,
  max: 15,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  application_name: "api_rest",
  options: "-c timezone=UTC"
});
pool.on("error", (e) => console.error("[pg] error en conexión inactiva:", e.message));

/** Consulta simple (sin contexto de auditoría: solo lecturas). */
export const q = (text, params = []) => pool.query(text, params);
export const one = async (text, params) => (await pool.query(text, params)).rows[0] || null;
export const many = async (text, params) => (await pool.query(text, params)).rows;

/**
 * Transacción con el contexto del actor para los triggers de tb_logs.
 * set_config(..., true) solo vive en ESTA transacción: el siguiente uso de la conexión
 * del pool no hereda el actor anterior.
 */
export async function tx(ctx, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT set_config('app.request_id', $1, true), set_config('app.actor_id', $2, true),
              set_config('app.actor_role', $3, true), set_config('app.ip', $4, true),
              set_config('app.source', $5, true), set_config('app.method', $6, true),
              set_config('app.endpoint', $7, true), set_config('app.job_id', $8, true)`,
      [ctx.requestId || "", ctx.user?.id != null ? String(ctx.user.id) : "", ctx.role || "",
       ctx.ip || "", ctx.source || "api", ctx.method || "", ctx.endpoint || "", ctx.jobId || ""]
    );
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ---------- MongoDB ----------
export const mongoClient = new MongoClient(config.mongoUrl, {
  serverSelectionTimeoutMS: 3000,
  connectTimeoutMS: 3000,
  maxPoolSize: 20,
  retryWrites: true
});
let connected = false;
export async function connectMongo() {
  if (!connected) { await mongoClient.connect(); connected = true; }
  return mongoClient.db(config.mongoDb);
}
export const mdb = () => mongoClient.db(config.mongoDb);
export const coll = (name) => mdb().collection(name);

export const C = {
  addresses: "col_users_adress",
  reviews: "col_products_reviews",
  tracking: "col_shipment_tracking",
  logs: "col_logs",
  jobs: "col_simulation_jobs"
};

export async function pingAll() {
  const out = { postgresql: "down", mongodb: "down" };
  await Promise.all([
    pool.query("SELECT 1").then(() => { out.postgresql = "up"; }).catch(() => {}),
    mdb().command({ ping: 1 }).then(() => { out.mongodb = "up"; }).catch(() => {})
  ]);
  return out;
}
