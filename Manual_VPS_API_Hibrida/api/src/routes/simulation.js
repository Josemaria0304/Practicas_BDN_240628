// Simulación masiva de datos sintéticos (solo superadmin).
// - Se ejecuta como TRABAJO en segundo plano: POST responde 202 con job_id; GET /simulation/jobs/{id} da el avance.
// - Semilla reproducible (mismo seed = mismos datos), lotes configurables, límites por entidad.
// - Respeta dependencias: usuarios → productos → pedidos (con detalle y pagos) → domicilios, reseñas y seguimientos.
// - Cada fila SQL queda en tb_logs vía triggers con job_id; cada documento MongoDB lleva job_id y cada lote
//   deja un evento en col_logs. Solo se usan dominios de prueba (@ejemplo.test): ningún dato personal real.
import { randomUUID, randomBytes } from "node:crypto";
import { route } from "../lib/registry.js";
import { z } from "../lib/common.js";
import { tx, one, many, coll, C } from "../lib/db.js";
import { auditMongo, auditSql } from "../lib/audit.js";
import { hashPassword } from "../lib/auth.js";
import { trackingNumber } from "../lib/tracking.js";
import { conflict, notFound } from "../lib/errors.js";
import { config } from "../config.js";

// ---------- generador reproducible ----------
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function makeRng(seed) {
  const r = mulberry32(seed);
  const int = (a, b) => a + Math.floor(r() * (b - a + 1));
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const weighted = (pairs) => { const t = pairs.reduce((s, [, w]) => s + w, 0); let x = r() * t; for (const [v, w] of pairs) { if ((x -= w) < 0) return v; } return pairs.at(-1)[0]; };
  const sample = (arr, k) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a.slice(0, k); };
  return { r, int, pick, weighted, sample };
}

const NOMBRES = ["Ana", "Luis", "María", "José", "Fernanda", "Carlos", "Sofía", "Diego", "Valeria", "Jorge", "Daniela", "Miguel", "Paola", "Ricardo", "Andrea", "Héctor", "Lucía", "Emilio", "Regina", "Óscar", "Camila", "Iván", "Ximena", "Raúl"];
const APELLIDOS = ["García", "Hernández", "Martínez", "López", "González", "Pérez", "Rodríguez", "Sánchez", "Ramírez", "Cruz", "Flores", "Gómez", "Morales", "Vázquez", "Reyes", "Jiménez", "Torres", "Díaz", "Castillo", "Mendoza", "Ortiz", "Aguilar"];
const PRODUCTOS = ["Termo", "Mochila", "Audífonos", "Lámpara", "Sartén", "Teclado", "Mouse", "Cafetera", "Libreta", "Playera", "Sudadera", "Cargador", "Bocina", "Reloj", "Botella", "Silla", "Cojín", "Cuaderno", "Tenis", "Gorra"];
const ADJ = ["ergonómico", "inalámbrico", "de acero", "recargable", "compacto", "premium", "ecológico", "plegable", "de algodón", "antiderrapante", "portátil", "clásico"];
const COLORES = ["negro", "blanco", "azul", "rojo", "verde", "gris", "rosa", "café"];
const LUGARES = [["Xicotepec de Juárez", "Puebla", "730"], ["Puebla", "Puebla", "720"], ["Huauchinango", "Puebla", "731"], ["Pachuca de Soto", "Hidalgo", "420"],
  ["Tulancingo", "Hidalgo", "436"], ["Poza Rica", "Veracruz", "932"], ["Xalapa", "Veracruz", "910"], ["Ciudad de México", "Ciudad de México", "060"],
  ["Querétaro", "Querétaro", "760"], ["Guadalajara", "Jalisco", "441"], ["Monterrey", "Nuevo León", "640"], ["Toluca", "Estado de México", "500"]];
const CALLES = ["Av. Juárez", "Calle Hidalgo", "Av. Reforma", "Calle Morelos", "Av. Universidad", "Calle 5 de Mayo", "Calle Allende", "Av. Independencia", "Calle Zaragoza", "Blvd. Las Torres"];
const COLONIAS = ["Centro", "San Juan", "La Loma", "Las Flores", "El Carmen", "Jardines", "Santa Cruz", "Del Valle", "Los Pinos", "Guadalupe"];
const COMENTARIOS = {
  5: ["Excelente calidad, superó lo que esperaba", "Llegó antes de tiempo y funciona perfecto", "Muy recomendable, lo volvería a comprar"],
  4: ["Buen producto, cumple lo prometido", "Buena relación calidad-precio", "Me gustó, aunque el empaque llegó golpeado"],
  3: ["Cumple, pero esperaba más", "Regular, la descripción exagera un poco", "Está bien por el precio"],
  2: ["La calidad es baja para el precio", "Tardó mucho en llegar", "No es como en las fotos"],
  1: ["Llegó dañado y no funcionó", "Muy mala experiencia, no lo recomiendo", "No corresponde a lo que pedí"]
};
const CARRIERS = ["Estafeta", "DHL", "FedEx", "Paquetexpress", "Redpack"];

// ---------- trabajos ----------
const memJobs = new Map();
let running = null;

async function saveJob(job) {
  memJobs.set(job.job_id, job);
  try { await coll(C.jobs).updateOne({ job_id: job.job_id }, { $set: job }, { upsert: true }); }
  catch (e) { job.persist_warning = "Estado solo en memoria (MongoDB no disponible)"; }
}

const ENTITIES = ["users", "products", "orders", "addresses", "reviews", "tracking"];

async function runStep(job, ctx, rng, entity, n, batch) {
  const step = { entity, requested: n, inserted: 0, skipped: 0, errors: [], started_at: new Date() };
  job.steps.push(step);
  await saveJob(job);
  const t0 = Date.now();
  try {
    for (let done = 0; done < n; done += batch) {
      const size = Math.min(batch, n - done);
      const r = await GEN[entity](job, ctx, rng, size, done);
      step.inserted += r.inserted; step.skipped += r.skipped || 0;
      if (r.stop) { step.errors.push(r.stop); break; }
      job.progress = `${entity}: ${step.inserted}/${n}`;
      await saveJob(job);
    }
  } catch (e) {
    step.errors.push(`${e.code || e.name}: ${e.message}`.slice(0, 300));
  }
  step.duration_ms = Date.now() - t0;
  step.rows_per_second = step.duration_ms ? Math.round((step.inserted / step.duration_ms) * 1000) : null;
  return step;
}

const short = (job) => job.job_id.slice(0, 8);
const daysAgo = (rng, max) => new Date(Date.now() - rng.int(1, max * 24 * 60) * 60000);

const GEN = {
  async users(job, ctx, rng, size, offset) {
    job._hash ||= await hashPassword(randomBytes(18).toString("base64url"));   // cuentas sintéticas sin acceso real
    const rows = Array.from({ length: size }, (_, k) => {
      const i = offset + k + 1, g = rng.pick(NOMBRES), f = `${rng.pick(APELLIDOS)} ${rng.pick(APELLIDOS)}`;
      return { email: `sim.${short(job)}.${i}@ejemplo.test`, nickname: `sim_${short(job)}_${i}`, role: rng.weighted([["buyer", 65], ["common", 25], ["seller", 10]]),
        status: rng.r() > 0.05, given: g, family: f, phone: `764${String(rng.int(0, 9999999)).padStart(7, "0")}`,
        gender: rng.weighted([["Femenino", 48], ["Masculino", 48], ["Prefiero no decirlo", 4]]), birth: `${rng.int(1960, 2006)}-${String(rng.int(1, 12)).padStart(2, "0")}-${String(rng.int(1, 28)).padStart(2, "0")}` };
    });
    return tx(ctx, async (c) => {
      const ids = (await c.query(
        `INSERT INTO tb_users (email, nickname, password, role, status)
         SELECT e, n, $3, r, s FROM unnest($1::text[], $2::text[], $4::text[], $5::bool[]) AS t(e, n, r, s) RETURNING id`,
        [rows.map((r) => r.email), rows.map((r) => r.nickname), job._hash, rows.map((r) => r.role), rows.map((r) => r.status)])).rows.map((r) => r.id);
      await c.query(
        `INSERT INTO tb_people (user_id, given_names, family_names, phone, gender, birth_date, country_code)
         SELECT * , 'MX' FROM unnest($1::int[], $2::text[], $3::text[], $4::text[], $5::text[], $6::date[])`,
        [ids, rows.map((r) => r.given), rows.map((r) => r.family), rows.map((r) => r.phone), rows.map((r) => r.gender), rows.map((r) => r.birth)]);
      return { inserted: ids.length };
    });
  },

  async products(job, ctx, rng, size, offset) {
    job._sellers ||= (await many("SELECT id FROM tb_users WHERE role = 'seller' AND status")).map((r) => r.id);
    job._cats ||= (await many("SELECT id FROM tbc_categories WHERE status")).map((r) => r.id);
    if (!job._sellers.length) return { inserted: 0, stop: "No hay vendedores activos: simula users primero" };
    if (!job._cats.length) return { inserted: 0, stop: "No hay categorías activas" };
    const rows = Array.from({ length: size }, (_, k) => {
      const i = offset + k + 1, base = rng.pick(PRODUCTOS);
      return { sku: `SIM-${short(job)}-${i}`, name: `${base} ${rng.pick(ADJ)} ${rng.pick(COLORES)}`,
        desc: `${base} sintético generado por simulación (${short(job)})`, price: Number((rng.int(49, 4999) + rng.pick([0, 0.5, 0.9, 0.99])).toFixed(2)),
        stock: rng.weighted([[0, 5], [rng.int(1, 20), 35], [rng.int(21, 200), 60]]), seller: rng.pick(job._sellers),
        cats: rng.sample(job._cats, rng.int(1, 2)) };
    });
    return tx(ctx, async (c) => {
      const ids = (await c.query(
        `INSERT INTO tb_products (sku, name, description, current_price, current_stock)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::numeric[], $5::int[]) RETURNING id`,
        [rows.map((r) => r.sku), rows.map((r) => r.name), rows.map((r) => r.desc), rows.map((r) => r.price), rows.map((r) => r.stock)])).rows.map((r) => r.id);
      await c.query(`INSERT INTO tbd_users_offer_products (user_id, product_id, type_ownership, available_stock, available_date)
                     SELECT u, p, 'Owner', s, now() FROM unnest($1::int[], $2::int[], $3::int[]) AS t(u, p, s)`,
        [rows.map((r) => r.seller), ids, rows.map((r) => r.stock)]);
      const pc = rows.flatMap((r, k) => r.cats.map((cid) => [cid, ids[k]]));
      await c.query(`INSERT INTO tbd_products_categories (category_id, product_id) SELECT * FROM unnest($1::int[], $2::int[]) ON CONFLICT DO NOTHING`,
        [pc.map((x) => x[0]), pc.map((x) => x[1])]);
      return { inserted: ids.length };
    });
  },

  async orders(job, ctx, rng, size, offset) {
    job._buyers ||= (await many("SELECT id FROM tb_users WHERE role = 'buyer' AND status ORDER BY id DESC LIMIT 20000")).map((r) => r.id);
    if (!job._prods) {
      job._prods = await many("SELECT id, current_price::float AS price, current_stock AS stock FROM tb_products WHERE status AND current_stock > 0 ORDER BY id DESC LIMIT 5000");
      job._methods = (await many("SELECT payment_method_id AS id FROM tbc_payment_methods WHERE status")).map((r) => r.id);
    }
    if (!job._buyers.length || !job._prods.length) return { inserted: 0, stop: "Faltan compradores activos o productos con existencia" };
    const orders = [];
    for (let k = 0; k < size; k++) {
      const avail = job._prods.filter((p) => p.stock > 0);
      if (!avail.length) return { inserted: 0, stop: "Se agotó la existencia de productos" };
      const status = rng.weighted([["Registered", 15], ["Payed", 15], ["Attended", 10], ["Sended", 20], ["Delivered", 35], ["Canceled", 5]]);
      const items = rng.sample(avail, rng.int(1, Math.min(4, avail.length))).map((p) => ({ p, q: Math.min(p.stock, rng.int(1, 3)) }));
      if (status !== "Canceled") items.forEach((it) => { it.p.stock -= it.q; });
      const total = items.reduce((s, it) => s + it.p.price * it.q, 0);
      orders.push({ key: `SIM-${short(job)}-${offset + k + 1}`, user: rng.pick(job._buyers), status, items, total: Number(total.toFixed(2)),
        units: items.reduce((s, it) => s + it.q, 0), created: daysAgo(rng, 60), method: rng.pick(job._methods) });
    }
    return tx(ctx, async (c) => {
      const ids = (await c.query(
        `INSERT INTO tbb_orders (key, user_id, total_products, total_cost, status_string, creation_date, last_update)
         SELECT k, u, n, t, s, d, d FROM unnest($1::text[], $2::int[], $3::int[], $4::numeric[], $5::text[], $6::timestamptz[]) AS x(k, u, n, t, s, d) RETURNING id`,
        [orders.map((o) => o.key), orders.map((o) => o.user), orders.map((o) => o.units), orders.map((o) => o.total), orders.map((o) => o.status), orders.map((o) => o.created)])).rows.map((r) => r.id);
      const det = orders.flatMap((o, k) => o.items.map((it) => [ids[k], it.p.id, it.q, it.p.price]));
      await c.query(`INSERT INTO tbd_order_details (order_id, product_id, quantity, unit_price) SELECT * FROM unnest($1::int[], $2::int[], $3::int[], $4::numeric[])`,
        [det.map((d) => d[0]), det.map((d) => d[1]), det.map((d) => d[2]), det.map((d) => d[3])]);
      const sold = new Map();
      orders.forEach((o) => o.status !== "Canceled" && o.items.forEach((it) => sold.set(it.p.id, (sold.get(it.p.id) || 0) + it.q)));
      await c.query(`UPDATE tb_products p SET current_stock = p.current_stock - s.q, last_update = now()
                       FROM unnest($1::int[], $2::int[]) AS s(id, q) WHERE p.id = s.id`, [[...sold.keys()], [...sold.values()]]);
      const paid = orders.map((o, k) => ({ ...o, id: ids[k] })).filter((o) => !["Registered", "Canceled"].includes(o.status) && o.total > 0 && o.method);
      if (paid.length)
        await c.query(`INSERT INTO tbd_payments (order_id, payment_method_id, amount, payment_status, transaction_reference, payment_date)
                       SELECT o, m, a, 'Pagado', r, d FROM unnest($1::int[], $2::int[], $3::numeric[], $4::text[], $5::timestamptz[]) AS x(o, m, a, r, d)`,
          [paid.map((o) => o.id), paid.map((o) => o.method), paid.map((o) => o.total), paid.map((o) => `SIM-TX-${short(job)}-${o.id}`),
           paid.map((o) => new Date(o.created.getTime() + 3600000))]);
      job._orderIds = [...(job._orderIds || []), ...ids];
      return { inserted: ids.length };
    });
  },

  async addresses(job, ctx, rng, size) {
    job._addrUsers ||= (await many("SELECT id FROM tb_users WHERE role IN ('buyer','common') AND status ORDER BY id DESC LIMIT 20000")).map((r) => r.id);
    if (!job._addrUsers.length) return { inserted: 0, stop: "No hay usuarios buyer/common activos" };
    const users = Array.from({ length: size }, () => rng.pick(job._addrUsers));
    const withDefault = new Set(await coll(C.addresses).distinct("user_id", { user_id: { $in: [...new Set(users)] }, is_default: true }));
    const now = new Date();
    const docs = users.map((u) => {
      const [city, state, zp] = rng.pick(LUGARES);
      const d = { user_id: u, alias: rng.pick(["Casa", "Trabajo", "Casa de mis papás", "Oficina", "Escuela"]), street: rng.pick(CALLES),
        ext_number: String(rng.int(1, 999)), int_number: rng.r() < 0.2 ? String(rng.int(1, 20)) : null, neighborhood: rng.pick(COLONIAS),
        city, state, zip_code: zp + String(rng.int(0, 99)).padStart(2, "0"), country: "México", phone: `${rng.int(222, 999)}${String(rng.int(0, 9999999)).padStart(7, "0")}`,
        is_default: !withDefault.has(u), created_at: now, updated_at: now, job_id: job.job_id };
      withDefault.add(u);
      return d;
    });
    const r = await coll(C.addresses).insertMany(docs, { ordered: false });
    await auditMongo(ctx, { event_type: "data", operation: "SIMULATION", resource: C.addresses, job_id: job.job_id, outcome: "SUCCESS",
      description: `Lote de ${r.insertedCount} domicilios sintéticos (job ${job.job_id})` });
    return { inserted: r.insertedCount };
  },

  async reviews(job, ctx, rng, size) {
    const pairs = await many(
      `SELECT DISTINCT ON (o.user_id, d.product_id) o.user_id, d.product_id, o.id AS order_id, o.status_string, o.creation_date
         FROM tbb_orders o JOIN tbd_order_details d ON d.order_id = o.id
        WHERE o.status_string IN ('Delivered', 'Sended', 'Devolved') ORDER BY o.user_id, d.product_id, (o.status_string = 'Delivered') DESC, o.id
        LIMIT $1`, [Math.min(size * 6, 50000)]);
    const reviewed = new Set((await coll(C.reviews).find({ user_id: { $in: [...new Set(pairs.map((p) => p.user_id))] } }, { projection: { user_id: 1, product_id: 1 } }).toArray())
      .map((d) => `${d.user_id}:${d.product_id}`));
    const free = rng.sample(pairs.filter((p) => !reviewed.has(`${p.user_id}:${p.product_id}`)), size);
    if (!free.length) return { inserted: 0, stop: "No quedan compras sin reseña: simula orders primero" };
    const docs = free.map((p) => {
      const rating = rng.weighted([[5, 40], [4, 30], [3, 15], [2, 8], [1, 7]]);
      const created = new Date(new Date(p.creation_date).getTime() + rng.int(3, 20) * 86400000);
      return { product_id: p.product_id, user_id: p.user_id, rating, title: rng.pick(["Opinión de compra", "Mi experiencia", "Reseña", "Comentario"]),
        comment: rng.pick(COMENTARIOS[rating]), verified_purchase: p.status_string === "Delivered", order_id: p.order_id,
        helpful_votes: rng.int(0, 25), created_at: created > new Date() ? new Date() : created, updated_at: new Date(), job_id: job.job_id };
    });
    let inserted = 0, skipped = 0;
    try { inserted = (await coll(C.reviews).insertMany(docs, { ordered: false })).insertedCount; }
    catch (e) { if (e.code === 11000 || e.writeErrors) { inserted = e.result?.insertedCount ?? e.insertedCount ?? 0; skipped = docs.length - inserted; } else throw e; }
    await auditMongo(ctx, { event_type: "data", operation: "SIMULATION", resource: C.reviews, job_id: job.job_id, outcome: "SUCCESS",
      description: `Lote de ${inserted} reseñas sintéticas (${skipped} duplicadas omitidas, job ${job.job_id})` });
    return { inserted, skipped, stop: free.length < size ? `Solo había ${free.length} compras sin reseña` : null };
  },

  async tracking(job, ctx, rng, size) {
    const cand = await many(
      `SELECT o.id, o.user_id, o.status_string, o.creation_date, array_agg(d.product_id ORDER BY d.product_id) AS products
         FROM tbb_orders o JOIN tbd_order_details d ON d.order_id = o.id
        WHERE o.status AND o.status_string NOT IN ('Canceled', 'Wishlist') GROUP BY o.id ORDER BY o.id DESC LIMIT $1`, [Math.min(size * 10, 50000)]);
    const have = new Set(await coll(C.tracking).distinct("order_id", { order_id: { $in: cand.map((o) => o.id) } }));
    const todo = cand.filter((o) => !have.has(o.id)).slice(0, size);
    if (!todo.length) return { inserted: 0, stop: "Todos los pedidos activos ya tienen seguimiento" };
    const flow = { Registered: 1, Payed: 1, Attended: 1, Sended: 2, Delivered: 4, Devolved: 4 };
    const states = ["creado", "en_transito", "en_reparto", "entregado"];
    const ops = todo.map((o) => {
      const steps = flow[o.status_string] || 1;
      let t = new Date(o.creation_date).getTime() + 3600000;
      const events = states.slice(0, steps).map((s) => { const e = { status: s, location: rng.pick(LUGARES)[0], date: new Date(Math.min(t, Date.now())) }; t += rng.int(6, 48) * 3600000; return e; });
      if (o.status_string === "Devolved") events.push({ status: "devuelto", location: "Centro de devoluciones", date: new Date(Math.min(t, Date.now())) });
      const status = events.at(-1).status;
      const doc = { order_id: o.id, user_id: o.user_id, carrier: rng.pick(CARRIERS), tracking_number: trackingNumber(o.id, 1), package_no: 1,
        products: o.products, status, events, estimated_delivery: new Date(new Date(o.creation_date).getTime() + rng.int(3, 8) * 86400000),
        ...(status === "entregado" ? { delivered_at: events.at(-1).date } : {}), created_at: new Date(o.creation_date), updated_at: new Date(), job_id: job.job_id };
      return { updateOne: { filter: { tracking_number: doc.tracking_number }, update: { $setOnInsert: doc }, upsert: true } };
    });
    const r = await coll(C.tracking).bulkWrite(ops, { ordered: false });
    await auditMongo(ctx, { event_type: "data", operation: "SIMULATION", resource: C.tracking, job_id: job.job_id, outcome: "SUCCESS",
      description: `Lote de ${r.upsertedCount} seguimientos sintéticos (job ${job.job_id})` });
    return { inserted: r.upsertedCount, skipped: ops.length - r.upsertedCount };
  }
};
GEN["shipment-tracking"] = GEN.tracking;

async function runJob(job, ctx, plan) {
  running = job.job_id;
  job.status = "running"; job.started_at = new Date();
  await saveJob(job);
  const rng = makeRng(job.params.seed);
  const t0 = Date.now();
  for (const [entity, n] of plan) if (n > 0) await runStep(job, ctx, rng, entity, n, job.params.batchSize);
  job.duration_ms = Date.now() - t0;
  job.finished_at = new Date();
  job.status = job.steps.some((s) => s.errors.length && s.inserted === 0) ? "failed" : "completed";
  job.totals = Object.fromEntries(job.steps.map((s) => [s.entity, s.inserted]));
  delete job.progress;
  for (const k of Object.keys(job)) if (k.startsWith("_")) delete job[k];
  await saveJob(job);
  await auditSql(ctx, { event_type: "data", operation: "SIMULATION", resource: "simulation", record_id: job.job_id, outcome: job.status === "completed" ? "SUCCESS" : "ERROR",
    duration_ms: job.duration_ms, description: `Simulación ${job.kind} ${job.status}: ${JSON.stringify(job.totals)}` });
  running = null;
}

const count = (name) => z.number().int().min(0).max(config.simMaxPerEntity).default(0).describe(`${name} (0–${config.simMaxPerEntity})`);
const common = { seed: z.number().int().min(0).max(2147483647).default(42), batchSize: z.number().int().min(10).max(config.simMaxBatch).default(200) };

function startJob(ctx, kind, plan, params) {
  if (running) throw conflict(`Ya hay una simulación en curso (${running}); espera a que termine`);
  const job = { job_id: randomUUID(), kind, status: "queued", params, requested_by: { id: ctx.user.id, role: ctx.role, ip: ctx.ip },
    request_id: ctx.requestId, created_at: new Date(), steps: [] };
  const jctx = { requestId: ctx.requestId, user: ctx.user, role: ctx.role, ip: ctx.ip, method: ctx.method, endpoint: ctx.endpoint, source: "simulation", jobId: job.job_id };
  memJobs.set(job.job_id, job);
  setImmediate(() => runJob(job, jctx, plan).catch((e) => { job.status = "failed"; job.error = e.message; running = null; saveJob(job); }));
  return { status: 202, body: { job_id: job.job_id, status: "queued", plan: Object.fromEntries(plan), params,
    check: `/api/v1/simulation/jobs/${job.job_id}`, request_id: ctx.requestId } };
}

route({
  method: "post", path: "/simulation/full", tag: "Simulación", roles: ["superadmin"], success: 202,
  summary: "Simulación coordinada respetando dependencias",
  description: "Orden: users → products → orders (detalle, stock y pagos) → addresses → reviews → tracking. Responde 202 con job_id.",
  body: z.object({ users: count("Usuarios"), products: count("Productos"), orders: count("Pedidos"), addresses: count("Domicilios MongoDB"),
    reviews: count("Reseñas MongoDB"), tracking: count("Seguimientos MongoDB"), ...common }).strict()
    .refine((b) => ENTITIES.some((e) => b[e] > 0), "Indica al menos una cantidad mayor que 0")
    .meta({ examples: [{ users: 500, products: 300, orders: 800, addresses: 600, reviews: 700, tracking: 700, seed: 42, batchSize: 200 }] }),
  errors: [409],
  audit: { engine: "hybrid", resource: "simulation", operation: "SIMULATION" },
  handler: async (ctx) => startJob(ctx, "full", ENTITIES.map((e) => [e, ctx.body[e]]), ctx.body)
});

for (const [path, entity, label] of [["users", "users", "Usuarios (tb_users + tb_people) con roles y estados válidos"],
  ["products", "products", "Productos con vendedor Owner y categorías existentes"], ["orders", "orders", "Pedidos con detalle, stock y pagos congruentes"],
  ["addresses", "addresses", "Domicilios MongoDB de usuarios existentes"], ["reviews", "reviews", "Reseñas MongoDB de compras reales"],
  ["shipment-tracking", "tracking", "Seguimientos MongoDB cronológicos de pedidos existentes"]]) {
  route({
    method: "post", path: `/simulation/${path}`, tag: "Simulación", roles: ["superadmin"], success: 202,
    summary: label,
    body: z.object({ count: z.number().int().min(1).max(config.simMaxPerEntity), ...common }).strict().meta({ examples: [{ count: 200, seed: 7, batchSize: 100 }] }),
    errors: [409],
    audit: { engine: ["addresses", "reviews", "tracking"].includes(entity) ? "mongodb" : "postgresql", resource: "simulation", operation: "SIMULATION" },
    handler: async (ctx) => startJob(ctx, path, [[entity, ctx.body.count]], ctx.body)
  });
}

route({
  method: "get", path: "/simulation/jobs/{id}", tag: "Simulación", roles: ["superadmin", "admin"],
  params: z.object({ id: z.uuid() }).strict(),
  summary: "Avance o resultado de un trabajo: conteos, tiempos y errores", errors: [404],
  audit: { engine: "api", resource: "simulation", operation: "READ" },
  handler: async (ctx) => {
    let job = memJobs.get(ctx.params.id);
    if (!job) { try { job = await coll(C.jobs).findOne({ job_id: ctx.params.id }, { projection: { _id: 0 } }); } catch { /* sin Mongo */ } }
    if (!job) throw notFound("Trabajo no encontrado");
    const { _hash, _sellers, _cats, _buyers, _prods, _methods, _addrUsers, _orderIds, ...pub } = job;
    return pub;
  }
});

route({
  method: "get", path: "/simulation/statistics", tag: "Simulación", roles: ["superadmin", "admin"],
  summary: "Totales, distribución, datos simulados por trabajo y referencias inválidas",
  audit: { engine: "hybrid", resource: "simulation", operation: "READ" },
  handler: async (ctx) => {
    const sql = await one(`SELECT
        (SELECT count(*) FROM tb_users)::int AS users, (SELECT count(*) FROM tb_users WHERE nickname LIKE 'sim\\_%')::int AS users_simulated,
        (SELECT count(*) FROM tb_products)::int AS products, (SELECT count(*) FROM tb_products WHERE sku LIKE 'SIM-%')::int AS products_simulated,
        (SELECT count(*) FROM tbb_orders)::int AS orders, (SELECT count(*) FROM tbb_orders WHERE key LIKE 'SIM-%')::int AS orders_simulated,
        (SELECT count(*) FROM tbd_order_details)::int AS order_details, (SELECT count(*) FROM tbd_payments)::int AS payments,
        (SELECT count(*) FROM vw_api_order_summary WHERE NOT amounts_match)::int AS orders_amount_mismatch,
        (SELECT count(*) FROM tb_products WHERE current_stock < 0)::int AS products_negative_stock`);
    const dist = {
      users_by_role: await many("SELECT role AS k, count(*)::int AS n FROM tb_users GROUP BY 1 ORDER BY 2 DESC"),
      orders_by_status: await many("SELECT status_string AS k, count(*)::int AS n FROM tbb_orders GROUP BY 1 ORDER BY 2 DESC")
    };
    let mongo = null, invalid = null;
    try {
      const [addresses, reviews, tracking, ratings, trkStatus, jobs] = await Promise.all([
        coll(C.addresses).countDocuments(), coll(C.reviews).countDocuments(), coll(C.tracking).countDocuments(),
        coll(C.reviews).aggregate([{ $group: { _id: "$rating", n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
        coll(C.tracking).aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray(),
        coll(C.jobs).find({}, { projection: { _id: 0, job_id: 1, kind: 1, status: 1, totals: 1, duration_ms: 1, created_at: 1 } }).sort({ created_at: -1 }).limit(10).toArray()
      ]);
      mongo = { addresses, reviews, tracking, reviews_by_rating: ratings.map((x) => ({ k: x._id, n: x.n })), tracking_by_status: trkStatus.map((x) => ({ k: x._id, n: x.n })), recent_jobs: jobs };
      const check = async (table, ids) => {
        if (!ids.length) return 0;
        const ok = (await many(`SELECT id FROM ${table} WHERE id = ANY($1)`, [ids])).length;
        return ids.length - ok;
      };
      invalid = {
        addresses_user_id: await check("tb_users", await coll(C.addresses).distinct("user_id")),
        reviews_user_id: await check("tb_users", await coll(C.reviews).distinct("user_id")),
        reviews_product_id: await check("tb_products", await coll(C.reviews).distinct("product_id")),
        tracking_order_id: await check("tbb_orders", await coll(C.tracking).distinct("order_id"))
      };
    } catch { mongo = { error: "MongoDB no disponible" }; }
    return { postgresql: sql, distribution: dist, mongodb: mongo, invalid_references: invalid, running_job: running, request_id: ctx.requestId };
  }
});
