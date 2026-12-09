// Seguimiento de envíos en MongoDB ligado a pedidos de PostgreSQL.
// El número de guía es DETERMINISTA (pedido + paquete), así un reintento nunca duplica el documento:
// se usa upsert con $setOnInsert sobre el índice único ux_shipment_tracking_number.
import { coll, C, many } from "./db.js";
import { auditMongo } from "./audit.js";

export const trackingNumber = (orderId, pkg = 1) => `UTX${String(orderId).padStart(9, "0")}P${pkg}`;

/** Estado SQL del pedido → estado del seguimiento (null = sin cambio en MongoDB). */
export const SQL_TO_TRACKING = { Sended: "en_transito", Delivered: "entregado", Canceled: "cancelado", Devolved: "devuelto" };
export const TRACKING_FLOW = ["creado", "en_transito", "en_reparto", "entregado"];
export const TRACKING_FINAL = ["entregado", "devuelto", "cancelado"];

/** Crea (si no existe) el paquete 1 del pedido. Devuelve { created, tracking_number }. */
export async function ensureInitialTracking(ctx, order, products = [], { source } = {}) {
  const now = new Date();
  const tn = trackingNumber(order.id, 1);
  const doc = {
    order_id: order.id, user_id: order.user_id, carrier: "Estafeta", tracking_number: tn, package_no: 1,
    products, status: "creado",
    events: [{ status: "creado", location: "Centro de distribución Xicotepec, Puebla", date: now }],
    estimated_delivery: new Date(now.getTime() + 5 * 86400000), created_at: now, updated_at: now,
    request_id: ctx.requestId ?? null, job_id: ctx.jobId ?? null
  };
  const r = await coll(C.tracking).updateOne({ tracking_number: tn }, { $setOnInsert: doc }, { upsert: true });
  if (r.upsertedCount) {
    await auditMongo(ctx, {
      event_type: "data", operation: "CREATE", resource: C.tracking, record_id: String(r.upsertedId),
      after: doc, source: source || ctx.source,
      description: `Seguimiento inicial ${tn} del pedido ${order.id}`
    });
  }
  return { created: r.upsertedCount === 1, tracking_number: tn };
}

/** Agrega un evento a los seguimientos activos del pedido cuando cambia su estado en SQL. */
export async function pushStatusEvent(ctx, orderId, status, location) {
  const docs = await coll(C.tracking).find({ order_id: orderId, status: { $nin: TRACKING_FINAL } }).toArray();
  const now = new Date();
  for (const d of docs) {
    await coll(C.tracking).updateOne({ _id: d._id }, {
      $set: { status, updated_at: now, request_id: ctx.requestId, ...(status === "entregado" ? { delivered_at: now } : {}) },
      $push: { events: { status, location, date: now } }
    });
    await auditMongo(ctx, {
      event_type: "data", operation: "UPDATE", resource: C.tracking, record_id: String(d._id),
      before: { status: d.status, events: d.events.length }, after: { status, events: d.events.length + 1, location },
      description: `Pedido ${orderId}: seguimiento ${d.tracking_number} ${d.status} → ${status}`
    });
  }
  return docs.length;
}

/**
 * Reconciliación: pedidos activos de PostgreSQL sin seguimiento en MongoDB.
 * Se usa después de una caída de MongoDB (respuesta 202 PENDING). Es idempotente.
 */
export async function reconcileMissingTracking(ctx, { limit = 2000 } = {}) {
  const orders = await many(
    `SELECT o.id, o.user_id, array_agg(d.product_id ORDER BY d.product_id) FILTER (WHERE d.product_id IS NOT NULL) AS products
       FROM tbb_orders o LEFT JOIN tbd_order_details d ON d.order_id = o.id
      WHERE o.status AND o.status_string NOT IN ('Canceled', 'Wishlist')
      GROUP BY o.id ORDER BY o.id DESC LIMIT $1`, [limit]);
  if (!orders.length) return { checked: 0, created: [] };
  const have = new Set(await coll(C.tracking).distinct("order_id", { order_id: { $in: orders.map((o) => o.id) } }));
  const created = [];
  for (const o of orders.filter((x) => !have.has(x.id))) {
    const r = await ensureInitialTracking(ctx, o, o.products || [], { source: "reconciliation" });
    if (r.created) created.push({ order_id: o.id, tracking_number: r.tracking_number });
  }
  return { checked: orders.length, created };
}
