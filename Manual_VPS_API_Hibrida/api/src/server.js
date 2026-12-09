// Arranque con reintentos de conexión (los contenedores de BD pueden tardar en estar listos)
// y tareas de fondo: reconciliación de seguimientos pendientes y vaciado del spool de auditoría.
import { config } from "./config.js";
import { createApp, routes } from "./app.js";
import { pool, connectMongo, mongoClient } from "./lib/db.js";
import { flushSpool } from "./lib/audit.js";
import { reconcileMissingTracking } from "./lib/tracking.js";

async function retry(name, fn, tries = 20) {
  for (let i = 1; ; i++) {
    try { await fn(); console.log(`[init] ${name} conectado`); return true; }
    catch (e) {
      if (i >= tries) { console.error(`[init] ${name} no disponible tras ${tries} intentos: ${e.message}. La API arranca en modo degradado.`); return false; }
      console.log(`[init] esperando ${name} (${i}/${tries}): ${e.message}`);
      await new Promise((r) => setTimeout(r, Math.min(1000 * i, 5000)));
    }
  }
}

await retry("PostgreSQL", () => pool.query("SELECT 1"));
await retry("MongoDB", () => connectMongo());

const app = createApp();
const server = app.listen(config.port, "0.0.0.0", () =>
  console.log(`[api] ${routes.length} endpoints en :${config.port} · Swagger ${config.publicBaseUrl}/docs`));

// Tareas de fondo (silenciosas si un motor sigue caído)
const sysCtx = { requestId: null, user: null, role: "system", ip: null, source: "reconciliation", method: null, endpoint: "background:reconcile" };
setInterval(async () => {
  try { const s = await flushSpool(); if (s.flushed) console.log(`[audit] spool: ${s.flushed} eventos reconciliados, ${s.pending} pendientes`); } catch { /* siguiente vuelta */ }
  try {
    const r = await reconcileMissingTracking({ ...sysCtx, requestId: `reconcile-${Date.now()}` }, { limit: 300 });
    if (r.created.length) console.log(`[reconcile] seguimientos creados: ${r.created.map((c) => c.order_id).join(", ")}`);
  } catch { /* MongoDB o PostgreSQL aún no disponible */ }
}, config.reconcileEveryMs).unref();

function shutdown(sig) {
  console.log(`[api] ${sig}: cerrando`);
  server.close(() => Promise.allSettled([pool.end(), mongoClient.close()]).then(() => process.exit(0)));
  setTimeout(() => process.exit(1), 8000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
