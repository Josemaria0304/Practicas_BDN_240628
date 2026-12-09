// CRUD de las 3 colecciones funcionales de MongoDB, anidadas bajo su recurso SQL:
//   col_users_adress      → /users/{uid}/addresses
//   col_products_reviews  → /products/{pid}/reviews
//   col_shipment_tracking → /orders/{oid}/tracking
// Antes de escribir se valida que el ID SQL exista (MongoDB no tiene FK hacia PostgreSQL):
// un ID inexistente nunca produce un documento huérfano. Cada cambio queda en col_logs con before/after.
import { route } from "../lib/registry.js";
import { z, mongoId, uidParam, pidParam, oidParam, toObjectId, out, assertSelfOr, assertUserExists, isAdmin, isStaff, loadOrderFor } from "../lib/common.js";
import { coll, C, one, many } from "../lib/db.js";
import { notFound, unprocessable, forbidden, conflict } from "../lib/errors.js";
import { TRACKING_FLOW, TRACKING_FINAL } from "../lib/tracking.js";
import { ADMINS, STAFF } from "../config.js";

const ESTADOS_MX = ["Aguascalientes", "Baja California", "Baja California Sur", "Campeche", "Chiapas", "Chihuahua", "Ciudad de México",
  "Coahuila", "Colima", "Durango", "Estado de México", "Guanajuato", "Guerrero", "Hidalgo", "Jalisco", "Michoacán", "Morelos", "Nayarit",
  "Nuevo León", "Oaxaca", "Puebla", "Querétaro", "Quintana Roo", "San Luis Potosí", "Sinaloa", "Sonora", "Tabasco", "Tamaulipas",
  "Tlaxcala", "Veracruz", "Yucatán", "Zacatecas"];

const pageQ = (extra = {}) => z.object({
  page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20), ...extra
}).strict();

// =============== domicilios: col_users_adress ===============
const addrParams = z.object({ uid: z.coerce.number().int().positive(), id: mongoId }).strict();
const addrFields = {
  alias: z.string().min(2).max(30), street: z.string().min(3).max(120), ext_number: z.string().min(1).max(10),
  int_number: z.string().max(10).nullable().optional(), neighborhood: z.string().min(2).max(80), city: z.string().min(2).max(80),
  state: z.enum(ESTADOS_MX), zip_code: z.string().regex(/^[0-9]{5}$/, "Código postal de 5 dígitos"),
  phone: z.string().regex(/^[0-9]{10}$/, "Teléfono de 10 dígitos").optional(), references: z.string().max(200).optional(),
  is_default: z.boolean()
};

route({
  method: "get", path: "/users/{uid}/addresses", tag: "NoSQL · Domicilios", params: uidParam, roles: ["buyer", "common", ...STAFF],
  summary: "Listar domicilios (MongoDB) del usuario", owner: "Propios; support/admin/superadmin cualquiera. Ajeno → 404.",
  query: pageQ({ city: z.string().max(80).optional(), is_default: z.enum(["true", "false"]).optional() }),
  audit: { engine: "mongodb", resource: C.addresses, operation: "READ" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid, STAFF);
    const f = { user_id: ctx.params.uid };
    if (ctx.query.city) f.city = ctx.query.city;
    if (ctx.query.is_default) f.is_default = ctx.query.is_default === "true";
    const [total, data] = await Promise.all([
      coll(C.addresses).countDocuments(f),
      coll(C.addresses).find(f).sort({ is_default: -1, _id: 1 }).skip((ctx.query.page - 1) * ctx.query.limit).limit(ctx.query.limit).toArray()
    ]);
    ctx.logMongo({ operation: "READ", resource: C.addresses, description: `Domicilios ${JSON.stringify(f)}: ${data.length} de ${total}` });
    return { page: ctx.query.page, limit: ctx.query.limit, total, data: data.map(out) };
  }
});

route({
  method: "get", path: "/users/{uid}/addresses/{id}", tag: "NoSQL · Domicilios", params: addrParams, roles: ["buyer", "common", ...STAFF],
  summary: "Consultar un domicilio", errors: [404],
  audit: { engine: "mongodb", resource: C.addresses, operation: "READ" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid, STAFF);
    const d = await coll(C.addresses).findOne({ _id: toObjectId(ctx.params.id), user_id: ctx.params.uid });
    if (!d) throw notFound("Domicilio no encontrado para ese usuario");
    ctx.logMongo({ operation: "READ", resource: C.addresses, record_id: d._id, description: "Consulta de domicilio" });
    return out(d);
  }
});

route({
  method: "post", path: "/users/{uid}/addresses", tag: "NoSQL · Domicilios", params: uidParam, roles: ["buyer", "common", ...ADMINS], success: 201,
  summary: "Crear domicilio de un usuario existente en PostgreSQL",
  description: "Valida que tb_users.id exista y esté activo antes de insertar (sin documentos huérfanos). Si is_default=true, desmarca los demás.",
  body: z.object({ ...addrFields, is_default: z.boolean().default(false) }).strict().meta({ examples: [{ alias: "Casa", street: "Av. Juárez", ext_number: "120", neighborhood: "Centro", city: "Xicotepec de Juárez", state: "Puebla", zip_code: "73080", phone: "7641234567", is_default: true }] }),
  errors: [404],
  audit: { engine: "mongodb", resource: C.addresses, operation: "CREATE" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid);
    await assertUserExists(ctx.params.uid);
    const doc = { user_id: ctx.params.uid, ...ctx.body, int_number: ctx.body.int_number ?? null, country: "México",
      created_at: new Date(), updated_at: new Date(), request_id: ctx.requestId };
    if (doc.is_default) await coll(C.addresses).updateMany({ user_id: ctx.params.uid, is_default: true }, { $set: { is_default: false, updated_at: new Date() } });
    const r = await coll(C.addresses).insertOne(doc);
    await ctx.logMongo({ operation: "CREATE", resource: C.addresses, record_id: r.insertedId, after: doc, description: `Domicilio creado para usuario ${ctx.params.uid}` });
    return out({ _id: r.insertedId, ...doc });
  }
});

route({
  method: "patch", path: "/users/{uid}/addresses/{id}", tag: "NoSQL · Domicilios", params: addrParams, roles: ["buyer", "common", ...ADMINS],
  summary: "Editar domicilio (verifica que pertenece al usuario de la ruta)",
  body: z.object(Object.fromEntries(Object.entries(addrFields).map(([k, v]) => [k, v.optional()]))).strict()
    .refine((b) => Object.keys(b).length > 0, "Envía al menos un campo").meta({ examples: [{ references: "Portón negro, junto a la farmacia" }] }),
  errors: [404],
  audit: { engine: "mongodb", resource: C.addresses, operation: "UPDATE" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid);
    const _id = toObjectId(ctx.params.id);
    const before = await coll(C.addresses).findOne({ _id, user_id: ctx.params.uid });
    if (!before) throw notFound("Domicilio no encontrado para ese usuario");
    if (ctx.body.is_default) await coll(C.addresses).updateMany({ user_id: ctx.params.uid, _id: { $ne: _id }, is_default: true }, { $set: { is_default: false } });
    await coll(C.addresses).updateOne({ _id }, { $set: { ...ctx.body, updated_at: new Date(), request_id: ctx.requestId } });
    const after = await coll(C.addresses).findOne({ _id });
    await ctx.logMongo({ operation: "UPDATE", resource: C.addresses, record_id: _id, before, after, description: `Domicilio editado: ${Object.keys(ctx.body).join(", ")}` });
    return out(after);
  }
});

route({
  method: "delete", path: "/users/{uid}/addresses/{id}", tag: "NoSQL · Domicilios", params: addrParams, roles: ["buyer", "common", ...ADMINS],
  summary: "Eliminar domicilio",
  description: "Borrado físico: los pedidos históricos no referencian este documento (usan la libreta SQL), así que no se afectan. El estado anterior queda en col_logs.",
  success: 204, errors: [404],
  audit: { engine: "mongodb", resource: C.addresses, operation: "DELETE" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid);
    const _id = toObjectId(ctx.params.id);
    const before = await coll(C.addresses).findOneAndDelete({ _id, user_id: ctx.params.uid });
    if (!before) throw notFound("Domicilio no encontrado para ese usuario");
    await ctx.logMongo({ operation: "DELETE", resource: C.addresses, record_id: _id, before, description: "Domicilio eliminado" });
    return { status: 204, body: null };
  }
});

// =============== reseñas: col_products_reviews ===============
const revParams = z.object({ pid: z.coerce.number().int().positive(), id: mongoId }).strict();
const publicReview = (d, ctx) => {
  const o = out(d);
  const mine = ctx.user && d.user_id === ctx.user.id;
  if (!isStaff(ctx) && !mine) delete o.user_id;     // el autor es dato protegido para el público
  delete o.request_id; delete o.job_id;
  return o;
};

route({
  method: "get", path: "/products/{pid}/reviews", tag: "NoSQL · Reseñas", params: pidParam, auth: "optional",
  summary: "Reseñas del producto (público) con filtros, orden y paginación",
  description: "Visitantes y clientes no ven user_id (igual que vw_public_reviews). Índice usado: ix_reviews_product_rating.",
  query: pageQ({ minRating: z.coerce.number().int().min(1).max(5).optional(), verified: z.enum(["true", "false"]).optional(),
    sort: z.enum(["recent", "rating"]).default("recent") }),
  audit: { engine: "mongodb", resource: C.reviews, operation: "READ" },
  handler: async (ctx) => {
    const q = ctx.query, f = { product_id: ctx.params.pid };
    if (q.minRating) f.rating = { $gte: q.minRating };
    if (q.verified) f.verified_purchase = q.verified === "true";
    const sort = q.sort === "rating" ? { rating: -1, _id: -1 } : { created_at: -1, _id: -1 };
    const [total, data] = await Promise.all([
      coll(C.reviews).countDocuments(f),
      coll(C.reviews).find(f).sort(sort).skip((q.page - 1) * q.limit).limit(q.limit).toArray()
    ]);
    ctx.logMongo({ operation: "READ", resource: C.reviews, description: `Reseñas ${JSON.stringify(f)}: ${data.length} de ${total}` });
    return { product_id: ctx.params.pid, page: q.page, limit: q.limit, total, data: data.map((d) => publicReview(d, ctx)) };
  }
});

route({
  method: "get", path: "/products/{pid}/reviews/{id}", tag: "NoSQL · Reseñas", params: revParams, auth: "optional",
  summary: "Consultar una reseña", errors: [404],
  audit: { engine: "mongodb", resource: C.reviews, operation: "READ" },
  handler: async (ctx) => {
    const d = await coll(C.reviews).findOne({ _id: toObjectId(ctx.params.id), product_id: ctx.params.pid });
    if (!d) throw notFound("Reseña no encontrada para ese producto");
    ctx.logMongo({ operation: "READ", resource: C.reviews, record_id: d._id, description: "Consulta de reseña" });
    return publicReview(d, ctx);
  }
});

route({
  method: "post", path: "/products/{pid}/reviews", tag: "NoSQL · Reseñas", params: pidParam, roles: ["buyer"], success: 201,
  summary: "Publicar reseña (autor = usuario del token)",
  description: "El autor NO se envía: sale del JWT. Valida que el producto exista y esté activo en PostgreSQL. verified_purchase = true si el usuario tiene un pedido Delivered con ese producto. Una reseña por usuario y producto (409).",
  body: z.object({ rating: z.number().int().min(1).max(5), title: z.string().min(3).max(100).optional(), comment: z.string().min(5).max(1000) }).strict()
    .meta({ examples: [{ rating: 5, title: "Excelente", comment: "Llegó rápido y funciona perfecto" }] }),
  errors: [404, 409],
  audit: { engine: "mongodb", resource: C.reviews, operation: "CREATE" },
  handler: async (ctx) => {
    const pid = ctx.params.pid;
    if (!(await one("SELECT 1 FROM tb_products WHERE id = $1 AND status", [pid]))) throw notFound(`El producto ${pid} no existe o está inactivo en PostgreSQL`);
    const bought = await one(`SELECT o.id FROM tbb_orders o JOIN tbd_order_details d ON d.order_id = o.id
                               WHERE o.user_id = $1 AND d.product_id = $2 AND o.status_string = 'Delivered' ORDER BY o.id LIMIT 1`, [ctx.user.id, pid]);
    const doc = { product_id: pid, user_id: ctx.user.id, rating: ctx.body.rating, ...(ctx.body.title ? { title: ctx.body.title } : {}),
      comment: ctx.body.comment, verified_purchase: !!bought, order_id: bought?.id ?? null, helpful_votes: 0,
      created_at: new Date(), updated_at: new Date(), request_id: ctx.requestId };
    let r;
    try { r = await coll(C.reviews).insertOne(doc); }
    catch (e) { if (e.code === 11000) throw conflict("Ya publicaste una reseña de este producto; edítala con PATCH"); throw e; }
    await ctx.logMongo({ operation: "CREATE", resource: C.reviews, record_id: r.insertedId, after: doc, description: `Reseña de producto ${pid} (${doc.rating}★)` });
    return out({ _id: r.insertedId, ...doc });
  }
});

route({
  method: "patch", path: "/products/{pid}/reviews/{id}", tag: "NoSQL · Reseñas", params: revParams, roles: ["buyer", ...ADMINS],
  summary: "Editar reseña propia (o moderar si eres admin/superadmin)", owner: "Autor de la reseña; admin/superadmin moderan. Ajena → 403.",
  body: z.object({ rating: z.number().int().min(1).max(5).optional(), title: z.string().min(3).max(100).optional(), comment: z.string().min(5).max(1000).optional() }).strict()
    .refine((b) => Object.keys(b).length > 0, "Envía al menos un campo"),
  errors: [404],
  audit: { engine: "mongodb", resource: C.reviews, operation: "UPDATE" },
  handler: async (ctx) => {
    const _id = toObjectId(ctx.params.id);
    const before = await coll(C.reviews).findOne({ _id, product_id: ctx.params.pid });
    if (!before) throw notFound("Reseña no encontrada para ese producto");
    if (!isAdmin(ctx) && before.user_id !== ctx.user.id) throw forbidden("Solo puedes editar tus propias reseñas");
    await coll(C.reviews).updateOne({ _id }, { $set: { ...ctx.body, updated_at: new Date(), request_id: ctx.requestId } });
    const after = await coll(C.reviews).findOne({ _id });
    await ctx.logMongo({ operation: "UPDATE", resource: C.reviews, record_id: _id, before, after,
      description: `${before.user_id === ctx.user.id ? "Edición" : "Moderación"} de reseña: ${Object.keys(ctx.body).join(", ")}` });
    return out(after);
  }
});

route({
  method: "delete", path: "/products/{pid}/reviews/{id}", tag: "NoSQL · Reseñas", params: revParams, roles: ["buyer", ...ADMINS],
  summary: "Eliminar reseña (autor o moderación)", description: "Política: borrado físico; el contenido eliminado queda en col_logs (before) para auditoría.",
  success: 204, errors: [404],
  audit: { engine: "mongodb", resource: C.reviews, operation: "DELETE" },
  handler: async (ctx) => {
    const _id = toObjectId(ctx.params.id);
    const before = await coll(C.reviews).findOne({ _id, product_id: ctx.params.pid });
    if (!before) throw notFound("Reseña no encontrada para ese producto");
    if (!isAdmin(ctx) && before.user_id !== ctx.user.id) throw forbidden("Solo puedes eliminar tus propias reseñas");
    await coll(C.reviews).deleteOne({ _id });
    await ctx.logMongo({ operation: "DELETE", resource: C.reviews, record_id: _id, before, description: "Reseña eliminada" });
    return { status: 204, body: null };
  }
});

// =============== seguimiento: col_shipment_tracking ===============
const trkParams = z.object({ oid: z.coerce.number().int().positive(), id: mongoId }).strict();
const CARRIERS = ["Estafeta", "DHL", "FedEx", "Paquetexpress", "Redpack"];

route({
  method: "get", path: "/orders/{oid}/tracking", tag: "NoSQL · Seguimiento", params: oidParam, roles: ["buyer", "seller", ...STAFF],
  summary: "Historial de seguimiento del pedido (eventos en orden cronológico)", owner: "Dueño, seller involucrado o personal. Ajeno → 404.",
  errors: [404],
  audit: { engine: "mongodb", resource: C.tracking, operation: "READ" },
  handler: async (ctx) => {
    await loadOrderFor(ctx, ctx.params.oid);
    const docs = await coll(C.tracking).find({ order_id: ctx.params.oid }).sort({ package_no: 1, _id: 1 }).toArray();
    for (const d of docs) d.events?.sort((a, b) => new Date(a.date) - new Date(b.date));
    ctx.logMongo({ operation: "READ", resource: C.tracking, record_id: ctx.params.oid, description: `Seguimiento del pedido: ${docs.length} paquete(s)` });
    return { order_id: ctx.params.oid, data: docs.map(out) };
  }
});

route({
  method: "get", path: "/orders/{oid}/tracking/{id}", tag: "NoSQL · Seguimiento", params: trkParams, roles: ["buyer", "seller", ...STAFF],
  summary: "Un paquete del seguimiento", errors: [404],
  audit: { engine: "mongodb", resource: C.tracking, operation: "READ" },
  handler: async (ctx) => {
    await loadOrderFor(ctx, ctx.params.oid);
    const d = await coll(C.tracking).findOne({ _id: toObjectId(ctx.params.id), order_id: ctx.params.oid });
    if (!d) throw notFound("Seguimiento no encontrado para ese pedido");
    ctx.logMongo({ operation: "READ", resource: C.tracking, record_id: d._id, description: "Consulta de seguimiento" });
    return out(d);
  }
});

route({
  method: "post", path: "/orders/{oid}/tracking", tag: "NoSQL · Seguimiento", params: oidParam, roles: ["seller", ...STAFF], success: 201,
  summary: "Crear seguimiento (paquete adicional) de un pedido existente",
  description: "El pedido debe existir en PostgreSQL y no estar cancelado. products debe ser subconjunto de tbd_order_details. seller solo si el pedido tiene productos suyos.",
  body: z.object({
    carrier: z.enum(CARRIERS), tracking_number: z.string().regex(/^[A-Z0-9]{10,20}$/, "10–20 letras mayúsculas o números"),
    estimated_delivery: z.iso.datetime({ offset: true }), location: z.string().min(2).max(120),
    products: z.array(z.number().int().positive()).min(1).max(50)
  }).strict().meta({ examples: [{ carrier: "DHL", tracking_number: "DHL7788990011", estimated_delivery: "2026-12-12T18:00:00Z", location: "CDMX", products: [1] }] }),
  errors: [404, 409],
  audit: { engine: "mongodb", resource: C.tracking, operation: "CREATE" },
  handler: async (ctx) => {
    const o = await loadOrderFor(ctx, ctx.params.oid);
    if (["Canceled", "Wishlist"].includes(o.status_string)) throw conflict(`El pedido está ${o.status_string}`);
    const inOrder = new Set((await many("SELECT product_id FROM tbd_order_details WHERE order_id = $1", [o.id])).map((r) => r.product_id));
    const extra = ctx.body.products.filter((p) => !inOrder.has(p));
    if (extra.length) throw unprocessable("Productos que no están en el pedido", { product_ids: extra });
    const eta = new Date(ctx.body.estimated_delivery);
    if (eta < new Date(o.creation_date)) throw unprocessable("La fecha estimada no puede ser anterior a la creación del pedido");
    const last = await coll(C.tracking).find({ order_id: o.id }).sort({ package_no: -1 }).limit(1).toArray();
    const now = new Date();
    const doc = { order_id: o.id, user_id: o.user_id, carrier: ctx.body.carrier, tracking_number: ctx.body.tracking_number,
      package_no: (last[0]?.package_no || last.length) + 1, products: ctx.body.products, status: "creado",
      events: [{ status: "creado", location: ctx.body.location, date: now }], estimated_delivery: eta,
      created_at: now, updated_at: now, request_id: ctx.requestId };
    let r;
    try { r = await coll(C.tracking).insertOne(doc); }
    catch (e) { if (e.code === 11000) throw conflict("Ese número de guía ya existe"); throw e; }
    await ctx.logMongo({ operation: "CREATE", resource: C.tracking, record_id: r.insertedId, after: doc, description: `Paquete ${doc.package_no} del pedido ${o.id}` });
    return out({ _id: r.insertedId, ...doc });
  }
});

route({
  method: "patch", path: "/orders/{oid}/tracking/{id}", tag: "NoSQL · Seguimiento", params: trkParams, roles: ["seller", ...STAFF],
  summary: "Agregar evento al seguimiento (conserva el historial)",
  description: `Estados hacia adelante: ${TRACKING_FLOW.join(" → ")}; además devuelto/cancelado. Los eventos nunca se borran; la fecha del nuevo evento debe ser posterior a la del último (cronología).`,
  body: z.object({ status: z.enum([...TRACKING_FLOW, "devuelto", "cancelado"]), location: z.string().min(2).max(120),
    date: z.iso.datetime({ offset: true }).optional().describe("Por defecto: ahora") }).strict()
    .meta({ examples: [{ status: "en_transito", location: "Puebla, Pue." }] }),
  errors: [404, 409],
  audit: { engine: "mongodb", resource: C.tracking, operation: "UPDATE" },
  handler: async (ctx) => {
    await loadOrderFor(ctx, ctx.params.oid);
    const _id = toObjectId(ctx.params.id);
    const before = await coll(C.tracking).findOne({ _id, order_id: ctx.params.oid });
    if (!before) throw notFound("Seguimiento no encontrado para ese pedido");
    if (TRACKING_FINAL.includes(before.status)) throw conflict(`El seguimiento ya está ${before.status}`);
    const to = ctx.body.status;
    if (TRACKING_FLOW.includes(to) && TRACKING_FLOW.indexOf(to) <= TRACKING_FLOW.indexOf(before.status))
      throw conflict(`No se puede regresar de ${before.status} a ${to}`);
    const date = ctx.body.date ? new Date(ctx.body.date) : new Date();
    const lastDate = new Date(Math.max(...before.events.map((e) => new Date(e.date).getTime())));
    if (date < lastDate) throw unprocessable(`La fecha del evento debe ser posterior a ${lastDate.toISOString()}`);
    if (date > new Date(Date.now() + 60000)) throw unprocessable("La fecha del evento no puede estar en el futuro");
    await coll(C.tracking).updateOne({ _id }, {
      $set: { status: to, updated_at: new Date(), request_id: ctx.requestId, ...(to === "entregado" ? { delivered_at: date } : {}) },
      $push: { events: { status: to, location: ctx.body.location, date } }
    });
    const after = await coll(C.tracking).findOne({ _id });
    await ctx.logMongo({ operation: "UPDATE", resource: C.tracking, record_id: _id,
      before: { status: before.status, events: before.events.length }, after: { status: after.status, events: after.events.length, last: after.events.at(-1) },
      description: `Seguimiento ${before.tracking_number}: ${before.status} → ${to}` });
    return out(after);
  }
});

route({
  method: "delete", path: "/orders/{oid}/tracking/{id}", tag: "NoSQL · Seguimiento", params: trkParams, roles: ["superadmin"],
  summary: "Eliminar seguimiento (solo corrección autorizada por superadmin)",
  description: "Restringido para preservar la trazabilidad: cualquier otro rol recibe 403. Exige motivo y el documento completo queda en col_logs.",
  query: z.object({ reason: z.string().min(10).max(300).describe("Motivo de la corrección") }).strict(),
  success: 204, errors: [404],
  audit: { engine: "mongodb", resource: C.tracking, operation: "DELETE" },
  handler: async (ctx) => {
    const _id = toObjectId(ctx.params.id);
    const before = await coll(C.tracking).findOneAndDelete({ _id, order_id: ctx.params.oid });
    if (!before) throw notFound("Seguimiento no encontrado para ese pedido");
    await ctx.logMongo({ operation: "DELETE", resource: C.tracking, record_id: _id, before, description: `Corrección autorizada: ${ctx.query.reason}` });
    return { status: 204, body: null };
  }
});
