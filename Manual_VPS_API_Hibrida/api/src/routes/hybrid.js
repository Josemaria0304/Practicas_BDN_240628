// Operaciones integradas SQL + NoSQL, mantenimiento (reconciliación / consistencia) y salud.
import { route } from "../lib/registry.js";
import { z, idParam, out, assertSelfOr, isStaff, loadOrderFor } from "../lib/common.js";
import { one, many, coll, C, pingAll } from "../lib/db.js";
import { flushSpool, spoolSize } from "../lib/audit.js";
import { reconcileMissingTracking } from "../lib/tracking.js";
import { notFound } from "../lib/errors.js";
import { ADMINS, STAFF, config } from "../config.js";

/** Ejecuta la parte MongoDB sin tumbar la respuesta: si falla, se marca como parcial (no se simula éxito). */
async function partial(fn) {
  try { return { ok: true, value: await fn() }; }
  catch (e) { return { ok: false, error: `${e.name}: MongoDB no disponible o error en la consulta` }; }
}

route({
  method: "get", path: "/users/{id}/profile", tag: "Integración híbrida", params: idParam, roles: ["buyer", "common", "seller", ...STAFF],
  summary: "Perfil: usuario y persona (PostgreSQL) + domicilios (MongoDB)",
  owner: "El propio usuario; support/admin/superadmin cualquiera. Ajeno → 404.",
  description: "Si MongoDB no responde, devuelve los datos SQL con sections.addresses = PARTIAL (no se presenta como completo).",
  errors: [404],
  audit: { engine: "hybrid", resource: "tb_users+col_users_adress", operation: "READ" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.id, STAFF);
    const u = await one(`SELECT u.id, u.email, u.nickname, u.role, u.status, u.creation_date, u.last_login,
                                p.given_names, p.family_names, p.phone, p.country_code
                           FROM tb_users u LEFT JOIN tb_people p ON p.user_id = u.id WHERE u.id = $1 ORDER BY p.person_id LIMIT 1`, [ctx.params.id]);
    if (!u) throw notFound("Usuario no encontrado");
    const stats = await one(`SELECT count(*)::int AS orders, coalesce(sum(total_cost),0) AS spent FROM tbb_orders WHERE user_id = $1 AND status_string <> 'Canceled'`, [u.id]);
    ctx.readSql("tb_users", "Perfil híbrido (parte SQL)", u.id);
    const m = await partial(() => coll(C.addresses).find({ user_id: u.id }).sort({ is_default: -1, _id: 1 }).toArray());
    if (m.ok) ctx.logMongo({ operation: "READ", resource: C.addresses, record_id: u.id, description: `Perfil híbrido (parte NoSQL): ${m.value.length} domicilios` });
    return {
      user: u, orders_summary: stats,
      addresses: m.ok ? m.value.map(out) : [],
      sections: { sql: "OK", addresses: m.ok ? "OK" : "PARTIAL" },
      ...(m.ok ? {} : { warning: m.error }),
      request_id: ctx.requestId
    };
  }
});

route({
  method: "get", path: "/products/{id}/detail", tag: "Integración híbrida", params: idParam, auth: "optional",
  summary: "Producto (PostgreSQL) + reseñas, calificación promedio y conteo (MongoDB)",
  description: "La calificación usa la vista vw_product_rating_summary; las reseñas, el índice ix_reviews_product_rating. Público: las reseñas no incluyen user_id.",
  query: z.object({ reviews_limit: z.coerce.number().int().min(0).max(50).default(5) }).strict(),
  errors: [404],
  audit: { engine: "hybrid", resource: "tb_products+col_products_reviews", operation: "READ" },
  handler: async (ctx) => {
    const p = await one(`SELECT id, sku, name, description, current_price, current_stock, status, category_ids, owner_id FROM vw_api_catalog WHERE id = $1`, [ctx.params.id]);
    if (!p || (!p.status && !ADMINS.includes(ctx.role))) throw notFound("Producto no encontrado");
    p.categories = await many("SELECT id, name FROM tbc_categories WHERE id = ANY($1) ORDER BY id", [p.category_ids || []]);
    ctx.readSql("tb_products", "Detalle híbrido (parte SQL)", p.id);
    const m = await partial(async () => {
      const [summary] = await coll("vw_product_rating_summary").find({ product_id: p.id }).toArray();
      const reviews = await coll(C.reviews).find({ product_id: p.id }).sort({ created_at: -1, _id: -1 }).limit(ctx.query.reviews_limit).toArray();
      const dist = await coll(C.reviews).aggregate([{ $match: { product_id: p.id } }, { $group: { _id: "$rating", n: { $sum: 1 } } }]).toArray();
      return { summary, reviews, dist };
    });
    if (m.ok) ctx.logMongo({ operation: "READ", resource: C.reviews, record_id: p.id, description: `Detalle híbrido (parte NoSQL): ${m.value.reviews.length} reseñas` });
    const staff = isStaff(ctx);
    return {
      product: p,
      rating: m.ok ? {
        average: m.value.summary?.promedio ?? null, count: m.value.summary?.total ?? 0,
        distribution: Object.fromEntries([1, 2, 3, 4, 5].map((r) => [r, m.value.dist.find((d) => d._id === r)?.n || 0]))
      } : null,
      reviews: m.ok ? m.value.reviews.map((r) => { const o = out(r); if (!staff) delete o.user_id; delete o.request_id; delete o.job_id; return o; }) : [],
      sections: { sql: "OK", reviews: m.ok ? "OK" : "PARTIAL" },
      ...(m.ok ? {} : { warning: m.error }),
      request_id: ctx.requestId
    };
  }
});

route({
  method: "get", path: "/orders/{id}/detail", tag: "Integración híbrida", params: idParam, roles: ["buyer", "seller", ...STAFF],
  summary: "Pedido, partidas, pagos y envíos (PostgreSQL) + historial de seguimiento (MongoDB)",
  owner: "Dueño, seller involucrado o personal. Ajeno → 404.",
  errors: [404],
  audit: { engine: "hybrid", resource: "tbb_orders+col_shipment_tracking", operation: "READ" },
  handler: async (ctx) => {
    await loadOrderFor(ctx, ctx.params.id);
    const id = ctx.params.id;
    const order = await one("SELECT * FROM vw_api_order_summary WHERE id = $1", [id]);
    const [details, payments, shipments] = await Promise.all([
      many(`SELECT d.order_detail_id, d.product_id, p.name, d.quantity, d.unit_price, d.subtotal FROM tbd_order_details d
              JOIN tb_products p ON p.id = d.product_id WHERE d.order_id = $1 ORDER BY d.order_detail_id`, [id]),
      many(`SELECT p.payment_id, p.amount, p.payment_status, p.payment_date, m.method_name FROM tbd_payments p
              JOIN tbc_payment_methods m ON m.payment_method_id = p.payment_method_id WHERE p.order_id = $1 ORDER BY p.payment_id`, [id]),
      many(`SELECT s.id, s.shipping_company, s.tracking_number, s.shipping_status, s.estimated_delivery_date, s.actual_delivery_date
              FROM tb_shipments s JOIN tbd_payments p ON p.payment_id = s.payment_id WHERE p.order_id = $1 ORDER BY s.id`, [id])
    ]);
    ctx.readSql("tbb_orders", "Detalle híbrido del pedido (parte SQL)", id);
    const m = await partial(() => coll(C.tracking).find({ order_id: id }).sort({ package_no: 1, _id: 1 }).toArray());
    if (m.ok) ctx.logMongo({ operation: "READ", resource: C.tracking, record_id: id, description: `Detalle híbrido (parte NoSQL): ${m.value.length} paquete(s)` });
    return {
      order, details, payments, shipments,
      tracking: m.ok ? m.value.map((t) => ({ ...out(t), events: [...t.events].sort((a, b) => new Date(a.date) - new Date(b.date)) })) : [],
      consistency: { amounts_match: order.amounts_match, has_tracking: m.ok ? m.value.length > 0 : null },
      sections: { sql: "OK", tracking: m.ok ? "OK" : "PARTIAL" },
      ...(m.ok ? {} : { warning: m.error }),
      request_id: ctx.requestId
    };
  }
});

// ---------------- mantenimiento ----------------
route({
  method: "post", path: "/maintenance/reconcile", tag: "Integración híbrida", roles: ADMINS,
  summary: "Reconciliar: crear seguimientos pendientes y vaciar el spool de auditoría",
  description: "Recuperación después de una caída de MongoDB o PostgreSQL. Idempotente: si se ejecuta dos veces no duplica nada.",
  audit: { engine: "hybrid", resource: "col_shipment_tracking", operation: "CREATE" },
  handler: async (ctx) => {
    const spool = await flushSpool();
    const tracking = await reconcileMissingTracking({ ...ctx, source: "reconciliation" });
    return { tracking_created: tracking.created, orders_checked: tracking.checked, audit_spool: spool, request_id: ctx.requestId };
  }
});

route({
  method: "get", path: "/maintenance/consistency", tag: "Integración híbrida", roles: ADMINS,
  summary: "Verificar referencias SQL ↔ NoSQL (documentos huérfanos)",
  description: "Busca user_id, product_id y order_id usados en MongoDB que no existen en PostgreSQL, y pedidos activos sin seguimiento.",
  audit: { engine: "hybrid", resource: "consistency", operation: "READ" },
  handler: async (ctx) => {
    const exists = async (table, ids) => {
      if (!ids.length) return new Set();
      return new Set((await many(`SELECT id FROM ${table} WHERE id = ANY($1)`, [ids])).map((r) => r.id));
    };
    const missing = async (table, ids) => { const ok = await exists(table, ids); return ids.filter((i) => !ok.has(i)); };
    const [addrUsers, revUsers, revProducts, trkOrders] = await Promise.all([
      coll(C.addresses).distinct("user_id"), coll(C.reviews).distinct("user_id"),
      coll(C.reviews).distinct("product_id"), coll(C.tracking).distinct("order_id")
    ]);
    const orphans = {
      addresses_user_id: await missing("tb_users", addrUsers),
      reviews_user_id: await missing("tb_users", revUsers),
      reviews_product_id: await missing("tb_products", revProducts),
      tracking_order_id: await missing("tbb_orders", trkOrders)
    };
    const active = await many(`SELECT id FROM tbb_orders WHERE status AND status_string NOT IN ('Canceled','Wishlist')`);
    const have = new Set(trkOrders);
    const withoutTracking = active.map((r) => r.id).filter((id) => !have.has(id));
    const total = Object.values(orphans).reduce((s, a) => s + a.length, 0);
    return {
      checked: { addresses_users: addrUsers.length, review_users: revUsers.length, review_products: revProducts.length, tracking_orders: trkOrders.length, active_orders: active.length },
      orphans, orders_without_tracking: withoutTracking.slice(0, 200), orders_without_tracking_count: withoutTracking.length,
      consistent: total === 0 && withoutTracking.length === 0, audit_spool_pending: await spoolSize(), request_id: ctx.requestId
    };
  }
});

// ---------------- salud ----------------
export async function health() {
  const deps = await pingAll();
  const ok = deps.postgresql === "up" && deps.mongodb === "up";
  return { status: ok ? "ok" : "degraded", version: config.version, uptime_s: Math.round(process.uptime()), dependencies: deps,
    audit_spool_pending: await spoolSize(), time: new Date().toISOString() };
}
