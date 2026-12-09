// Pedidos y postventa: tbb_orders, tbd_order_details, tbd_payments, tb_payment_transactions,
// tb_shipments, tb_cancellations, tb_returns, tb_refunds, tb_seller_orders, tbd_order_items.
// POST /orders y PATCH /orders/{id}/status son operaciones HÍBRIDAS (PostgreSQL + MongoDB).
import { randomUUID } from "node:crypto";
import { route } from "../lib/registry.js";
import { z, idParam, oidParam, pageQuery, pageOf, paged, setClause, isStaff, isAdmin, loadOrderFor, loadPaymentFor } from "../lib/common.js";
import { one, many } from "../lib/db.js";
import { auditSql } from "../lib/audit.js";
import { ensureInitialTracking, pushStatusEvent, SQL_TO_TRACKING } from "../lib/tracking.js";
import { conflict, notFound, unprocessable, forbidden } from "../lib/errors.js";
import { ADMINS, STAFF } from "../config.js";

const ORDER_STATUS = ["Registered", "Payed", "Attended", "Sended", "Delivered", "Canceled", "Devolved"];

/** Transiciones permitidas y quién las puede hacer. */
const TRANSITIONS = {
  "Registered>Payed": ADMINS,
  "Registered>Canceled": ["buyer", ...STAFF],
  "Payed>Canceled": STAFF,
  "Payed>Attended": [...STAFF, "seller"],
  "Attended>Sended": [...STAFF, "seller"],
  "Sended>Delivered": STAFF,
  "Delivered>Devolved": STAFF
};

const orderItem = z.object({ product_id: z.number().int().positive(), quantity: z.number().int().min(1).max(50) }).strict();

async function orderWithDetails(id) {
  const o = await one("SELECT * FROM vw_api_order_summary WHERE id = $1", [id]);
  if (!o) return null;
  o.details = await many(`SELECT d.order_detail_id, d.product_id, p.name, d.quantity, d.unit_price, d.subtotal
                            FROM tbd_order_details d JOIN tb_products p ON p.id = d.product_id
                           WHERE d.order_id = $1 ORDER BY d.order_detail_id`, [id]);
  return o;
}

// ---------------- crear pedido (híbrido) ----------------
route({
  method: "post", path: "/orders", tag: "Pedidos", roles: ["buyer"], success: 201,
  summary: "Crear pedido (SQL) e inicializar su seguimiento (MongoDB) — operación híbrida",
  description: [
    "1. Transacción PostgreSQL: bloquea productos (FOR UPDATE), valida existencia y stock, crea tbb_orders + tbd_order_details con precios del catálogo, descuenta stock y vacía el carrito si from_cart.",
    "2. MongoDB: upsert del seguimiento con número de guía determinista (no se duplica al reintentar).",
    "3. Si MongoDB falla después del COMMIT: **202** con tracking.status = PENDING; la reconciliación automática (cada 30 s) o POST /maintenance/reconcile lo crea después.",
    "**Idempotencia:** el encabezado Idempotency-Key se guarda como tbb_orders.key (único). Repetir la petición con la misma llave devuelve el mismo pedido (200) sin duplicarlo.",
    "Todos los eventos (trigger SQL, seguimiento MongoDB y solicitud API) comparten el mismo request_id."
  ].join("\n\n"),
  headers: z.object({ "idempotency-key": z.string().min(8).max(40).regex(/^[A-Za-z0-9\-_]+$/).optional().describe("Llave de idempotencia (8–40 caracteres)") }),
  body: z.object({
    items: z.array(orderItem).min(1).max(20).optional(),
    from_cart: z.boolean().default(false).describe("Usar los artículos del carrito del usuario")
  }).strict().refine((b) => b.from_cart || b.items?.length, "Envía items o from_cart = true")
    .meta({ examples: [{ items: [{ product_id: 1, quantity: 2 }, { product_id: 4, quantity: 1 }] }] }),
  errors: [409],
  alsoSuccess: { 200: "Reintento con la misma Idempotency-Key: se devuelve el pedido existente", 202: "Pedido creado; seguimiento PENDING (MongoDB no disponible)" },
  example: { order: { id: 6, key: "ORD-2f1c...", user_id: 10237, total_cost: 1949.7, status_string: "Registered", amounts_match: true },
    tracking: { status: "CREATED", tracking_number: "UTX000000006P1" }, request_id: "c0a8..." },
  audit: { engine: "hybrid", resource: "tbb_orders", operation: "CREATE" },
  handler: async (ctx) => {
    const key = ctx.headers["idempotency-key"] || `ORD-${randomUUID()}`.slice(0, 40);
    const existing = await one("SELECT id, user_id FROM tbb_orders WHERE key = $1", [key]);
    if (existing) {
      if (existing.user_id !== ctx.user.id) throw conflict("Esa Idempotency-Key ya fue usada");
      const order = await orderWithDetails(existing.id);
      let tracking;
      try { tracking = { status: "CREATED", ...(await ensureInitialTracking(ctx, order, order.details.map((d) => d.product_id))) }; }
      catch { tracking = { status: "PENDING" }; }
      return { status: 200, body: { idempotent_replay: true, order, tracking, request_id: ctx.requestId } };
    }

    // ---- 1. PostgreSQL (atómico) ----
    const order = await ctx.tx(async (c) => {
      let items = ctx.body.items || [];
      let cartId = null;
      if (ctx.body.from_cart) {
        const cart = (await c.query("SELECT id FROM tb_carts WHERE user_id = $1", [ctx.user.id])).rows[0];
        if (!cart) throw unprocessable("No tienes carrito");
        cartId = cart.id;
        items = (await c.query("SELECT product_id, sum(quantity)::int AS quantity FROM tbd_carts_items WHERE cart_id = $1 GROUP BY product_id", [cart.id])).rows;
        if (!items.length) throw unprocessable("El carrito está vacío");
      }
      const merged = new Map();
      for (const it of items) merged.set(it.product_id, (merged.get(it.product_id) || 0) + it.quantity);
      const ids = [...merged.keys()].sort((a, b) => a - b);
      const prods = (await c.query("SELECT id, name, current_price, current_stock, status FROM tb_products WHERE id = ANY($1) ORDER BY id FOR UPDATE", [ids])).rows;
      const byId = new Map(prods.map((p) => [p.id, p]));
      const missing = ids.filter((id) => !byId.get(id)?.status);
      if (missing.length) throw unprocessable("Productos inexistentes o inactivos", { product_ids: missing });
      const short = ids.filter((id) => byId.get(id).current_stock < merged.get(id))
        .map((id) => ({ product_id: id, requested: merged.get(id), available: byId.get(id).current_stock }));
      if (short.length) throw conflict("Existencia insuficiente", short);
      const total = ids.reduce((s, id) => s + byId.get(id).current_price * merged.get(id), 0);
      const units = ids.reduce((s, id) => s + merged.get(id), 0);
      const o = (await c.query(
        `INSERT INTO tbb_orders (key, user_id, cart_id, total_products, total_cost, status_string)
         VALUES ($1,$2,$3,$4,$5,'Registered') RETURNING id`, [key, ctx.user.id, cartId, units, total.toFixed(2)])).rows[0];
      for (const id of ids) {
        await c.query("INSERT INTO tbd_order_details (order_id, product_id, quantity, unit_price) VALUES ($1,$2,$3,$4)",
          [o.id, id, merged.get(id), byId.get(id).current_price]);
        await c.query("UPDATE tb_products SET current_stock = current_stock - $1, last_update = now() WHERE id = $2", [merged.get(id), id]);
      }
      if (cartId) await c.query("DELETE FROM tbd_carts_items WHERE cart_id = $1", [cartId]);
      return { id: o.id, user_id: ctx.user.id, products: ids };
    });

    // ---- 2. MongoDB (después del COMMIT) ----
    const full = await orderWithDetails(order.id);
    try {
      const t = await ensureInitialTracking(ctx, order, order.products);
      return { status: 201, body: { order: full, tracking: { status: "CREATED", tracking_number: t.tracking_number }, request_id: ctx.requestId } };
    } catch (e) {
      await auditSql(ctx, { event_type: "data", operation: "CREATE", resource: "col_shipment_tracking", record_id: order.id,
        outcome: "PENDING", http_status: 202, description: `Pedido ${order.id} creado en SQL; seguimiento MongoDB pendiente (${e.name}: ${e.message})`.slice(0, 1000) });
      return { status: 202, outcome: "PENDING", message: "Seguimiento pendiente",
        body: { order: full, tracking: { status: "PENDING", reason: "MongoDB no disponible", retry: "Automático cada 30 s o POST /api/v1/maintenance/reconcile" }, request_id: ctx.requestId } };
    }
  }
});

// ---------------- consultar pedidos ----------------
route({
  method: "get", path: "/orders", tag: "Pedidos", roles: ["buyer", "seller", ...STAFF],
  summary: "Listar pedidos autorizados",
  description: "buyer: los suyos. seller: pedidos que contienen productos de los que es Owner. support/admin/superadmin: todos (filtro user_id).",
  query: pageQuery(["id", "creation_date", "total_cost"], {
    status: z.enum(ORDER_STATUS).optional(), user_id: z.coerce.number().int().positive().optional(),
    from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional()
  }),
  audit: { engine: "postgresql", resource: "tbb_orders", operation: "READ" },
  handler: async (ctx) => {
    const q = ctx.query, w = [], v = [];
    if (ctx.role === "buyer") { v.push(ctx.user.id); w.push(`o.user_id = $${v.length}`); }
    else if (ctx.role === "seller") {
      v.push(ctx.user.id);
      w.push(`EXISTS (SELECT 1 FROM tbd_order_details d JOIN tbd_users_offer_products op ON op.product_id = d.product_id AND op.type_ownership = 'Owner'
                      WHERE d.order_id = o.id AND op.user_id = $${v.length})`);
    } else if (q.user_id) { v.push(q.user_id); w.push(`o.user_id = $${v.length}`); }
    if (q.status) { v.push(q.status); w.push(`o.status_string = $${v.length}`); }
    if (q.from) { v.push(q.from); w.push(`o.creation_date >= $${v.length}::timestamptz`); }
    if (q.to) { v.push(q.to); w.push(`o.creation_date < $${v.length}::timestamptz`); }
    const where = w.length ? "WHERE " + w.join(" AND ") : "";
    const { limit, offset } = pageOf(q);
    const total = (await one(`SELECT count(*)::int AS n FROM vw_api_order_summary o ${where}`, v)).n;
    const rows = await many(`SELECT * FROM vw_api_order_summary o ${where} ORDER BY o."${q.sort}" ${q.order}, o.id ${q.order} LIMIT ${limit} OFFSET ${offset}`, v);
    ctx.readSql("tbb_orders", `Consulta de pedidos ${JSON.stringify({ status: q.status, user_id: q.user_id })}: ${rows.length} de ${total}`);
    return paged(q, total, rows);
  }
});

route({
  method: "get", path: "/orders/{id}", tag: "Pedidos", params: idParam, roles: ["buyer", "seller", ...STAFF],
  summary: "Consultar pedido con su detalle (recurso compuesto)", owner: "Dueño, seller con productos en el pedido o personal. Ajeno → 404.",
  errors: [404],
  audit: { engine: "postgresql", resource: "tbb_orders", operation: "READ" },
  handler: async (ctx) => {
    await loadOrderFor(ctx, ctx.params.id);
    const o = await orderWithDetails(ctx.params.id);
    ctx.readSql("tbb_orders", `Consulta de pedido con ${o.details.length} partidas`, o.id);
    return o;
  }
});

// ---------------- transición de estado (híbrida) ----------------
route({
  method: "patch", path: "/orders/{id}/status", tag: "Pedidos", params: idParam, roles: ["buyer", "seller", ...STAFF],
  summary: "Cambiar estado del pedido (SQL) y registrar el evento en el seguimiento (MongoDB)",
  description: "Transiciones: Registered→Payed (admin) · Registered→Canceled (buyer dueño, personal) · Payed→Canceled (personal) · Payed→Attended→Sended (personal, seller involucrado) · Sended→Delivered y Delivered→Devolved (personal). Cancelar devuelve el stock. Sended/Delivered/Canceled/Devolved agregan un evento al seguimiento.",
  body: z.object({ status: z.enum(ORDER_STATUS), location: z.string().min(2).max(120).default("Centro de distribución Xicotepec, Puebla") }).strict()
    .meta({ examples: [{ status: "Sended", location: "Puebla, Pue." }] }),
  errors: [404, 409],
  alsoSuccess: { 202: "Estado SQL cambiado; evento de seguimiento PENDING" },
  audit: { engine: "hybrid", resource: "tbb_orders", operation: "UPDATE" },
  handler: async (ctx) => {
    const o = await loadOrderFor(ctx, ctx.params.id);
    const to = ctx.body.status, rule = `${o.status_string}>${to}`;
    if (!TRANSITIONS[rule]) throw conflict(`Transición no permitida: ${o.status_string} → ${to}`);
    if (!TRANSITIONS[rule].includes(ctx.role)) throw forbidden(`El rol ${ctx.role} no puede hacer ${o.status_string} → ${to}`);
    if (ctx.role === "buyer" && o.user_id !== ctx.user.id) throw notFound("Pedido no encontrado");
    await ctx.tx(async (c) => {
      const r = await c.query("UPDATE tbb_orders SET status_string = $1, last_update = now() WHERE id = $2 AND status_string = $3",
        [to, o.id, o.status_string]);
      if (!r.rowCount) throw conflict("El pedido cambió de estado mientras se procesaba; vuelve a consultarlo");
      if (to === "Canceled")
        await c.query(`UPDATE tb_products p SET current_stock = p.current_stock + d.quantity, last_update = now()
                         FROM tbd_order_details d WHERE d.order_id = $1 AND d.product_id = p.id`, [o.id]);
    });
    const order = await orderWithDetails(o.id);
    const tStatus = SQL_TO_TRACKING[to];
    if (!tStatus) return { order, tracking: { status: "NO_CHANGE" }, request_id: ctx.requestId };
    try {
      const n = await pushStatusEvent(ctx, o.id, tStatus, ctx.body.location);
      return { order, tracking: { status: "UPDATED", documents: n, tracking_status: tStatus }, request_id: ctx.requestId };
    } catch (e) {
      await auditSql(ctx, { event_type: "data", operation: "UPDATE", resource: "col_shipment_tracking", record_id: o.id, outcome: "PENDING",
        http_status: 202, description: `Pedido ${o.id} → ${to} en SQL; evento ${tStatus} pendiente en MongoDB (${e.name})` });
      return { status: 202, outcome: "PENDING", body: { order, tracking: { status: "PENDING", tracking_status: tStatus }, request_id: ctx.requestId } };
    }
  }
});

// ---------------- pagos ----------------
route({
  method: "get", path: "/orders/{oid}/payments", tag: "Pagos", params: oidParam, roles: ["buyer", ...STAFF],
  summary: "Pagos del pedido", errors: [404],
  audit: { engine: "postgresql", resource: "tbd_payments", operation: "READ" },
  handler: async (ctx) => {
    await loadOrderFor(ctx, ctx.params.oid);
    const rows = await many(`SELECT p.*, m.method_name FROM tbd_payments p JOIN tbc_payment_methods m ON m.payment_method_id = p.payment_method_id
                              WHERE p.order_id = $1 ORDER BY p.payment_id`, [ctx.params.oid]);
    ctx.readSql("tbd_payments", `Pagos del pedido: ${rows.length}`, ctx.params.oid);
    return { order_id: ctx.params.oid, data: rows };
  }
});

route({
  method: "post", path: "/orders/{oid}/payments", tag: "Pagos", params: oidParam, roles: ["buyer"], success: 201,
  summary: "Pagar un pedido (pasarela simulada)",
  description: "Registra tbd_payments (Pagado) + tb_payment_transactions (Charge/Completed). Si queda liquidado, el pedido pasa a Payed. amount por defecto = saldo pendiente.",
  body: z.object({ payment_method_id: z.number().int().positive(), amount: z.number().positive().multipleOf(0.01).optional() }).strict()
    .meta({ examples: [{ payment_method_id: 1 }] }),
  errors: [404, 409],
  audit: { engine: "postgresql", resource: "tbd_payments", operation: "CREATE" },
  handler: async (ctx) => {
    const o = await loadOrderFor(ctx, ctx.params.oid);
    if (o.user_id !== ctx.user.id) throw notFound("Pedido no encontrado");
    if (o.status_string !== "Registered") throw conflict(`El pedido está ${o.status_string}; solo se pagan pedidos Registered`);
    if (!(await one("SELECT 1 FROM tbc_payment_methods WHERE payment_method_id = $1 AND status", [ctx.body.payment_method_id])))
      throw unprocessable("Método de pago inexistente o inactivo");
    return ctx.tx(async (c) => {
      const paid = Number((await c.query(`SELECT coalesce(sum(amount),0) AS s FROM tbd_payments WHERE order_id = $1 AND payment_status = 'Pagado'`, [o.id])).rows[0].s);
      const due = Number((Number(o.total_cost) - paid).toFixed(2));
      const amount = ctx.body.amount ?? due;
      if (due <= 0) throw conflict("El pedido ya está pagado");
      if (amount > due) throw unprocessable(`El monto excede el saldo pendiente (${due})`);
      const ref = `TX-${randomUUID().slice(0, 18).toUpperCase()}`;
      const p = (await c.query(
        `INSERT INTO tbd_payments (order_id, payment_method_id, amount, payment_status, transaction_reference, payment_date)
         VALUES ($1,$2,$3,'Pagado',$4, now()) RETURNING *`, [o.id, ctx.body.payment_method_id, amount, ref])).rows[0];
      await c.query(`INSERT INTO tb_payment_transactions (payment_id, transaction_type, amount, gateway_transaction_id, operation_status)
                     VALUES ($1,'Charge',$2,$3,'Completed')`, [p.payment_id, amount, ref]);
      const settled = amount >= due;
      if (settled) await c.query("UPDATE tbb_orders SET status_string = 'Payed', last_update = now() WHERE id = $1", [o.id]);
      return { payment: p, order_status: settled ? "Payed" : "Registered", pending_balance: Number((due - amount).toFixed(2)) };
    });
  }
});

const paymentParam = z.object({ id: z.coerce.number().int().positive().describe("tbd_payments.payment_id") }).strict();

route({
  method: "get", path: "/payments/{id}/transactions", tag: "Pagos", params: paymentParam, roles: ["buyer", ...STAFF],
  summary: "Transacciones de pasarela del pago (sin respuesta cruda del gateway)", errors: [404],
  audit: { engine: "postgresql", resource: "tb_payment_transactions", operation: "READ" },
  handler: async (ctx) => {
    await loadPaymentFor(ctx, ctx.params.id);
    const rows = await many(`SELECT id, payment_id, transaction_type, amount, currency, gateway_transaction_id, operation_status, status, creation_date
                               FROM tb_payment_transactions WHERE payment_id = $1 ORDER BY id`, [ctx.params.id]);
    ctx.readSql("tb_payment_transactions", `Transacciones: ${rows.length}`, ctx.params.id);
    return { payment_id: ctx.params.id, data: rows };
  }
});

route({
  method: "post", path: "/payments/{id}/transactions", tag: "Pagos", params: paymentParam, roles: ADMINS, success: 201,
  summary: "Registrar transacción de pasarela (autorización, reembolso, anulación)",
  body: z.object({ transaction_type: z.enum(["Charge", "Refund", "Authorization", "Void"]), amount: z.number().min(0).multipleOf(0.01),
    operation_status: z.enum(["Pending", "Completed", "Failed", "Cancelled"]).default("Completed") }).strict(),
  errors: [404],
  audit: { engine: "postgresql", resource: "tb_payment_transactions", operation: "CREATE" },
  handler: async (ctx) => {
    const { payment } = await loadPaymentFor(ctx, ctx.params.id);
    if (ctx.body.amount > Number(payment.amount)) throw unprocessable("El monto excede el del pago");
    return ctx.tx(async (c) => (await c.query(
      `INSERT INTO tb_payment_transactions (payment_id, transaction_type, amount, gateway_transaction_id, operation_status)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, payment_id, transaction_type, amount, currency, gateway_transaction_id, operation_status, creation_date`,
      [payment.payment_id, ctx.body.transaction_type, ctx.body.amount, `TX-${randomUUID().slice(0, 18).toUpperCase()}`, ctx.body.operation_status])).rows[0]);
  }
});

// ---------------- envíos SQL (tb_shipments) ----------------
const SHIP_STATUS = ["Pending", "Preparing", "Shipped", "In_Transit", "Delivered", "Failed"];

route({
  method: "get", path: "/orders/{oid}/shipments", tag: "Pedidos", params: oidParam, roles: ["buyer", "seller", ...STAFF],
  summary: "Envíos logísticos SQL del pedido (tb_shipments)", errors: [404],
  audit: { engine: "postgresql", resource: "tb_shipments", operation: "READ" },
  handler: async (ctx) => {
    await loadOrderFor(ctx, ctx.params.oid);
    const rows = await many(`SELECT s.* FROM tb_shipments s JOIN tbd_payments p ON p.payment_id = s.payment_id WHERE p.order_id = $1 ORDER BY s.id`, [ctx.params.oid]);
    ctx.readSql("tb_shipments", `Envíos SQL: ${rows.length}`, ctx.params.oid);
    return { order_id: ctx.params.oid, data: rows };
  }
});

route({
  method: "post", path: "/payments/{id}/shipments", tag: "Pedidos", params: paymentParam, roles: STAFF, success: 201,
  summary: "Registrar envío logístico de un pago",
  body: z.object({ shipping_company: z.string().min(2).max(100), tracking_number: z.string().min(6).max(100).optional(),
    shipping_cost: z.number().min(0).multipleOf(0.01).default(0), estimated_delivery_date: z.iso.date() }).strict()
    .meta({ examples: [{ shipping_company: "Estafeta", tracking_number: "EST123456789", shipping_cost: 99, estimated_delivery_date: "2026-12-12" }] }),
  errors: [404, 409],
  audit: { engine: "postgresql", resource: "tb_shipments", operation: "CREATE" },
  handler: async (ctx) => {
    const { payment } = await loadPaymentFor(ctx, ctx.params.id);
    if (payment.payment_status !== "Pagado") throw conflict("Solo se envían pagos en estado Pagado");
    const b = ctx.body;
    return ctx.tx(async (c) => (await c.query(
      `INSERT INTO tb_shipments (payment_id, shipping_company, tracking_number, shipping_cost, estimated_delivery_date, shipping_status)
       VALUES ($1,$2,$3,$4,$5,'Preparing') RETURNING *`,
      [payment.payment_id, b.shipping_company, b.tracking_number ?? null, b.shipping_cost, b.estimated_delivery_date])).rows[0]);
  }
});

route({
  method: "patch", path: "/shipments/{id}", tag: "Pedidos", params: idParam, roles: STAFF,
  summary: "Actualizar envío logístico SQL",
  body: z.object({ shipping_status: z.enum(SHIP_STATUS).optional(), tracking_number: z.string().min(6).max(100).optional(),
    estimated_delivery_date: z.iso.date().optional() }).strict(),
  errors: [404, 409],
  audit: { engine: "postgresql", resource: "tb_shipments", operation: "UPDATE" },
  handler: async (ctx) => {
    const s0 = await one("SELECT * FROM tb_shipments WHERE id = $1", [ctx.params.id]);
    if (!s0) throw notFound("Envío no encontrado");
    if (["Delivered", "Failed"].includes(s0.shipping_status)) throw conflict(`El envío ya está ${s0.shipping_status}`);
    const b = { ...ctx.body };
    if (b.shipping_status === "Shipped" && !s0.shipped_date) b.shipped_date = new Date();
    if (b.shipping_status === "Delivered") b.actual_delivery_date = new Date();
    const s = setClause(b, ["shipping_status", "tracking_number", "estimated_delivery_date", "shipped_date", "actual_delivery_date"]);
    if (!s.cols.length) throw unprocessable("No enviaste campos para actualizar");
    return ctx.tx(async (c) => (await c.query(
      `UPDATE tb_shipments SET ${s.sql}, last_update = now() WHERE id = $${s.cols.length + 1} RETURNING *`, [...s.values, ctx.params.id])).rows[0]);
  }
});

// ---------------- cancelaciones, devoluciones y reembolsos ----------------
function postSaleList(path, table, ownerExpr, resource, statusCol, statuses) {
  route({
    method: "get", path, tag: "Postventa", roles: ["buyer", ...STAFF],
    summary: `Listar ${resource}`, description: "buyer ve las suyas; personal todas.",
    query: pageQuery(["id", "creation_date"], { status: z.enum(statuses).optional() }),
    audit: { engine: "postgresql", resource: table, operation: "READ" },
    handler: async (ctx) => {
      const q = ctx.query, w = [], v = [];
      if (ctx.role === "buyer") { v.push(ctx.user.id); w.push(`${ownerExpr} = $${v.length}`); }
      if (q.status) { v.push(q.status); w.push(`t.${statusCol} = $${v.length}`); }
      const base = `FROM ${table} t JOIN tbd_payments p ON p.payment_id = t.payment_id JOIN tbb_orders o ON o.id = p.order_id`;
      const where = w.length ? "WHERE " + w.join(" AND ") : "";
      const { limit, offset } = pageOf(q);
      const total = (await one(`SELECT count(*)::int AS n ${base} ${where}`, v)).n;
      const rows = await many(`SELECT t.*, p.order_id ${base} ${where} ORDER BY t."${q.sort}" ${q.order}, t.id LIMIT ${limit} OFFSET ${offset}`, v);
      ctx.readSql(table, `Consulta de ${resource}: ${rows.length} de ${total}`);
      return paged(q, total, rows);
    }
  });
}

const CANCEL_ST = ["Pending", "Approved", "Rejected", "Completed"];
const RETURN_ST = ["Requested", "Received", "Inspected", "Accepted", "Rejected"];
const REFUND_ST = ["Pending", "Processing", "Completed", "Failed"];
postSaleList("/cancellations", "tb_cancellations", "t.requested_by_user_id", "cancelaciones", "cancellation_status", CANCEL_ST);
postSaleList("/returns", "tb_returns", "t.user_id", "devoluciones", "return_status", RETURN_ST);
postSaleList("/refunds", "tb_refunds", "o.user_id", "reembolsos", "refund_status", REFUND_ST);

route({
  method: "post", path: "/payments/{id}/cancellations", tag: "Postventa", params: paymentParam, roles: ["buyer"], success: 201,
  summary: "Solicitar cancelación de un pago", owner: "Solo el dueño del pedido.",
  body: z.object({ reason: z.string().min(10).max(1000) }).strict().meta({ examples: [{ reason: "Me equivoqué de talla y ya no lo necesito" }] }),
  errors: [404, 409],
  audit: { engine: "postgresql", resource: "tb_cancellations", operation: "CREATE" },
  handler: async (ctx) => {
    const { payment, order } = await loadPaymentFor(ctx, ctx.params.id);
    if (order.user_id !== ctx.user.id) throw notFound("Pago no encontrado");
    if (!["Pagado", "Pendiente", "Procesando"].includes(payment.payment_status)) throw conflict(`No se cancela un pago ${payment.payment_status}`);
    if (["Sended", "Delivered", "Devolved"].includes(order.status_string)) throw conflict("El pedido ya fue enviado: solicita una devolución");
    if (await one("SELECT 1 FROM tb_cancellations WHERE payment_id = $1 AND cancellation_status IN ('Pending','Approved')", [payment.payment_id]))
      throw conflict("Ya hay una cancelación en curso para ese pago");
    return ctx.tx(async (c) => (await c.query(
      "INSERT INTO tb_cancellations (payment_id, requested_by_user_id, reason) VALUES ($1,$2,$3) RETURNING *",
      [payment.payment_id, ctx.user.id, ctx.body.reason])).rows[0]);
  }
});

route({
  method: "post", path: "/payments/{id}/returns", tag: "Postventa", params: paymentParam, roles: ["buyer"], success: 201,
  summary: "Solicitar devolución de un producto entregado",
  body: z.object({ product_id: z.number().int().positive(), quantity: z.number().int().min(1).max(50), return_reason: z.string().min(10).max(1000) }).strict(),
  errors: [404, 409],
  audit: { engine: "postgresql", resource: "tb_returns", operation: "CREATE" },
  handler: async (ctx) => {
    const { payment, order } = await loadPaymentFor(ctx, ctx.params.id);
    if (order.user_id !== ctx.user.id) throw notFound("Pago no encontrado");
    if (order.status_string !== "Delivered") throw conflict("Solo se devuelven pedidos entregados (Delivered)");
    const d = await one(`SELECT sum(quantity)::int AS q FROM tbd_order_details WHERE order_id = $1 AND product_id = $2`, [order.id, ctx.body.product_id]);
    if (!d?.q) throw unprocessable("El producto no está en el pedido");
    const done = (await one(`SELECT coalesce(sum(quantity),0)::int AS q FROM tb_returns WHERE payment_id = $1 AND product_id = $2 AND return_status <> 'Rejected'`,
      [payment.payment_id, ctx.body.product_id])).q;
    if (done + ctx.body.quantity > d.q) throw unprocessable(`Solo puedes devolver ${d.q - done} unidad(es)`);
    return ctx.tx(async (c) => (await c.query(
      "INSERT INTO tb_returns (payment_id, product_id, user_id, quantity, return_reason) VALUES ($1,$2,$3,$4,$5) RETURNING *",
      [payment.payment_id, ctx.body.product_id, ctx.user.id, ctx.body.quantity, ctx.body.return_reason])).rows[0]);
  }
});

const FLOW = {
  tb_cancellations: { col: "cancellation_status", next: { Pending: ["Approved", "Rejected"], Approved: ["Completed"] } },
  tb_returns: { col: "return_status", next: { Requested: ["Received", "Rejected"], Received: ["Inspected"], Inspected: ["Accepted", "Rejected"] } },
  tb_refunds: { col: "refund_status", next: { Pending: ["Processing", "Failed"], Processing: ["Completed", "Failed"] } }
};
for (const [path, table, statuses, roles] of [
  ["/cancellations/{id}", "tb_cancellations", CANCEL_ST, STAFF],
  ["/returns/{id}", "tb_returns", RETURN_ST, STAFF],
  ["/refunds/{id}", "tb_refunds", REFUND_ST, ADMINS]
]) {
  const f = FLOW[table];
  route({
    method: "patch", path, tag: "Postventa", params: idParam, roles,
    summary: `Avanzar estado en ${table}`,
    description: "Flujo: " + Object.entries(f.next).map(([a, b]) => `${a} → ${b.join("/")}`).join(" · "),
    body: z.object({ status: z.enum(statuses) }).strict(),
    errors: [404, 409],
    audit: { engine: "postgresql", resource: table, operation: "UPDATE" },
    handler: async (ctx) => {
      const r0 = await one(`SELECT * FROM ${table} WHERE id = $1`, [ctx.params.id]);
      if (!r0) throw notFound();
      if (!(f.next[r0[f.col]] || []).includes(ctx.body.status)) throw conflict(`Transición no permitida: ${r0[f.col]} → ${ctx.body.status}`);
      return ctx.tx(async (c) => {
        const r = (await c.query(`UPDATE ${table} SET ${f.col} = $1, last_update = now() WHERE id = $2 RETURNING *`, [ctx.body.status, ctx.params.id])).rows[0];
        if (table === "tb_refunds" && ctx.body.status === "Completed") {
          const tot = (await c.query(`SELECT p.amount, coalesce(sum(rf.refund_amount) FILTER (WHERE rf.refund_status = 'Completed'),0) AS refunded
                                        FROM tbd_payments p LEFT JOIN tb_refunds rf ON rf.payment_id = p.payment_id
                                       WHERE p.payment_id = $1 GROUP BY p.amount`, [r.payment_id])).rows[0];
          await c.query(`INSERT INTO tb_payment_transactions (payment_id, transaction_type, amount, gateway_transaction_id, operation_status)
                         VALUES ($1,'Refund',$2,$3,'Completed')`, [r.payment_id, r.refund_amount, `RF-${randomUUID().slice(0, 18).toUpperCase()}`]);
          if (Number(tot.refunded) >= Number(tot.amount))
            await c.query("UPDATE tbd_payments SET payment_status = 'Reembolsado', last_update = now() WHERE payment_id = $1", [r.payment_id]);
        }
        return r;
      });
    }
  });
}

route({
  method: "post", path: "/refunds", tag: "Postventa", roles: ADMINS, success: 201,
  summary: "Crear reembolso ligado a una cancelación aprobada o a una devolución aceptada",
  body: z.object({ payment_id: z.number().int().positive(), cancellation_id: z.number().int().positive().optional(),
    return_id: z.number().int().positive().optional(), refund_amount: z.number().positive().multipleOf(0.01), refund_reason: z.string().min(5).max(1000) })
    .strict().refine((b) => !!b.cancellation_id !== !!b.return_id, "Indica cancellation_id o return_id (solo uno)"),
  errors: [404, 409],
  audit: { engine: "postgresql", resource: "tb_refunds", operation: "CREATE" },
  handler: async (ctx) => {
    const b = ctx.body;
    const { payment } = await loadPaymentFor(ctx, b.payment_id);
    if (b.cancellation_id && !(await one("SELECT 1 FROM tb_cancellations WHERE id = $1 AND payment_id = $2 AND cancellation_status IN ('Approved','Completed')", [b.cancellation_id, b.payment_id])))
      throw unprocessable("La cancelación no existe, no es de ese pago o no está aprobada");
    if (b.return_id && !(await one("SELECT 1 FROM tb_returns WHERE id = $1 AND payment_id = $2 AND return_status = 'Accepted'", [b.return_id, b.payment_id])))
      throw unprocessable("La devolución no existe, no es de ese pago o no está aceptada");
    const refunded = Number((await one("SELECT coalesce(sum(refund_amount),0) AS s FROM tb_refunds WHERE payment_id = $1 AND refund_status <> 'Failed'", [b.payment_id])).s);
    if (refunded + b.refund_amount > Number(payment.amount)) throw unprocessable(`El reembolso excede lo pagado (disponible ${(Number(payment.amount) - refunded).toFixed(2)})`);
    return ctx.tx(async (c) => (await c.query(
      `INSERT INTO tb_refunds (payment_id, cancellation_id, return_id, refund_amount, refund_reason) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [b.payment_id, b.cancellation_id ?? null, b.return_id ?? null, b.refund_amount, b.refund_reason])).rows[0]);
  }
});

// ---------------- órdenes de vendedor (tb_seller_orders + tbd_order_items) ----------------
const FULFILL = ["Pending", "Accepted", "Preparing", "Sent", "Delivered", "Canceled", "Returned"];
const FULFILL_NEXT = { Pending: ["Accepted", "Canceled"], Accepted: ["Preparing", "Canceled"], Preparing: ["Sent"], Sent: ["Delivered", "Returned"], Delivered: ["Returned"] };

async function sellerOrderFor(ctx, id) {
  const so = await one("SELECT * FROM tb_seller_orders WHERE id = $1", [id]);
  if (!so || (ctx.role === "seller" && so.seller_id !== ctx.user.id)) throw notFound("Orden de vendedor no encontrada");
  so.items = await many("SELECT * FROM tbd_order_items WHERE seller_order_id = $1 ORDER BY id", [id]);
  return so;
}

route({
  method: "get", path: "/seller-orders", tag: "Vendedores", roles: ["seller", ...STAFF],
  summary: "Órdenes de surtido del vendedor", description: "seller ve las suyas; personal todas.",
  query: pageQuery(["id", "creation_date"], { status: z.enum(FULFILL).optional() }),
  audit: { engine: "postgresql", resource: "tb_seller_orders", operation: "READ" },
  handler: async (ctx) => {
    const q = ctx.query, w = [], v = [];
    if (ctx.role === "seller") { v.push(ctx.user.id); w.push(`seller_id = $${v.length}`); }
    if (q.status) { v.push(q.status); w.push(`fulfillment_status = $${v.length}`); }
    const where = w.length ? "WHERE " + w.join(" AND ") : "";
    const { limit, offset } = pageOf(q);
    const total = (await one(`SELECT count(*)::int AS n FROM tb_seller_orders ${where}`, v)).n;
    const rows = await many(`SELECT * FROM tb_seller_orders ${where} ORDER BY "${q.sort}" ${q.order}, id LIMIT ${limit} OFFSET ${offset}`, v);
    ctx.readSql("tb_seller_orders", `Órdenes de vendedor: ${rows.length} de ${total}`);
    return paged(q, total, rows);
  }
});

route({
  method: "get", path: "/seller-orders/{id}", tag: "Vendedores", params: idParam, roles: ["seller", ...STAFF],
  summary: "Orden de vendedor con sus artículos", errors: [404],
  audit: { engine: "postgresql", resource: "tb_seller_orders", operation: "READ" },
  handler: async (ctx) => {
    const so = await sellerOrderFor(ctx, ctx.params.id);
    ctx.readSql("tb_seller_orders", `Orden de vendedor con ${so.items.length} artículos`, so.id);
    return so;
  }
});

route({
  method: "post", path: "/seller-orders", tag: "Vendedores", roles: ["seller"], success: 201,
  summary: "Crear orden de surtido con productos propios",
  description: "Cada artículo debe estar en una oferta del vendedor (FK provider_id+product_id). Precio tomado del catálogo.",
  body: z.object({ items: z.array(orderItem).min(1).max(30), shipping_cost: z.number().min(0).multipleOf(0.01).default(0) }).strict()
    .meta({ examples: [{ items: [{ product_id: 1, quantity: 3 }], shipping_cost: 80 }] }),
  audit: { engine: "postgresql", resource: "tb_seller_orders", operation: "CREATE" },
  handler: async (ctx) => {
    const ids = ctx.body.items.map((i) => i.product_id);
    const offers = await many(`SELECT o.product_id, p.name, p.current_price FROM tbd_users_offer_products o JOIN tb_products p ON p.id = o.product_id
                                WHERE o.user_id = $1 AND o.product_id = ANY($2) AND o.status AND p.status`, [ctx.user.id, ids]);
    const byId = new Map(offers.map((o) => [o.product_id, o]));
    const foreign = ids.filter((id) => !byId.has(id));
    if (foreign.length) throw forbidden(`Productos que no ofreces: ${foreign.join(", ")}`);
    const subtotal = ctx.body.items.reduce((s, i) => s + byId.get(i.product_id).current_price * i.quantity, 0);
    const id = await ctx.tx(async (c) => {
      const so = (await c.query("INSERT INTO tb_seller_orders (seller_id, subtotal, shipping_cost) VALUES ($1,$2,$3) RETURNING id",
        [ctx.user.id, subtotal.toFixed(2), ctx.body.shipping_cost])).rows[0];
      for (const it of ctx.body.items) {
        const p = byId.get(it.product_id);
        await c.query(`INSERT INTO tbd_order_items (seller_order_id, product_id, provider_id, product_name, quantity, unit_price)
                       VALUES ($1,$2,$3,$4,$5,$6)`, [so.id, it.product_id, ctx.user.id, p.name, it.quantity, p.current_price]);
      }
      return so.id;
    });
    return sellerOrderFor(ctx, id);
  }
});

route({
  method: "patch", path: "/seller-orders/{id}/status", tag: "Vendedores", params: idParam, roles: ["seller", ...ADMINS],
  summary: "Avanzar el surtido", description: "Flujo: " + Object.entries(FULFILL_NEXT).map(([a, b]) => `${a} → ${b.join("/")}`).join(" · "),
  body: z.object({ status: z.enum(FULFILL) }).strict(),
  errors: [404, 409],
  audit: { engine: "postgresql", resource: "tb_seller_orders", operation: "UPDATE" },
  handler: async (ctx) => {
    const so = await sellerOrderFor(ctx, ctx.params.id);
    if (!(FULFILL_NEXT[so.fulfillment_status] || []).includes(ctx.body.status))
      throw conflict(`Transición no permitida: ${so.fulfillment_status} → ${ctx.body.status}`);
    await ctx.tx((c) => c.query("UPDATE tb_seller_orders SET fulfillment_status = $1, last_update = now() WHERE id = $2", [ctx.body.status, so.id]));
    return sellerOrderFor(ctx, so.id);
  }
});
