// Resolvers GraphQL (Unidad 3): mismo JWT y mismas reglas de rol/propiedad que la API REST.
// Ya no se aceptan cuentas de MongoDB en encabezados (x-db-user/x-db-pass): así GraphQL no puede
// usarse para saltarse las restricciones de REST. Cada operación queda en col_logs con actor y rol.
import { GraphQLError } from "graphql";
import { ObjectId } from "mongodb";
import { randomUUID } from "node:crypto";

const R = "col_products_reviews", S = "col_shipment_tracking", L = "col_logs";
const ADMINS = ["superadmin", "admin"], STAFF = ["superadmin", "admin", "support"];
const FLOW = ["creado", "en_transito", "en_reparto", "entregado"];

const gqlError = (code, message) => new GraphQLError(message, { extensions: { code } });
const iso = (d) => (d instanceof Date ? d.toISOString() : d ?? null);
const page = (n) => Math.min(Math.max(n ?? 10, 1), 50);
const SENSITIVE = /^(password|token|authorization)$/i;
const redact = (o) => (o && typeof o === "object" ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, SENSITIVE.test(k) ? "***" : v instanceof ObjectId ? String(v) : v])) : o ?? null);

export function makeResolvers({ db, pg }) {
  const coll = (n) => db.collection(n);

  async function log(ctx, e) {
    try {
      await coll(L).insertOne({
        event_id: randomUUID(), request_id: ctx.requestId, job_id: null, event_type: e.event_type || (e.operation === "READ" ? "access" : "data"),
        actor_id: ctx.user?.id ?? null, actor_role: ctx.role, occurred_at: new Date(), ip: ctx.ip, engine: "graphql",
        resource: e.resource, record_id: e.record_id != null ? String(e.record_id) : null, operation: e.operation,
        method: "POST", endpoint: `/graphql#${ctx.operationName || e.field}`, before: redact(e.before), after: redact(e.after),
        outcome: e.outcome || "SUCCESS", http_status: e.http_status ?? 200, description: String(e.description || "").slice(0, 1000),
        source: "graphql", duration_ms: Date.now() - ctx.start
      });
    } catch (err) { console.error("[graphql] no se pudo escribir col_logs:", err.message); }
  }

  /** Ejecuta un resolver con control de rol y bitácora (éxito, denegado o error). */
  const guarded = (field, { roles, resource, operation }, fn) => async (parent, args, ctx) => {
    try {
      if (roles) {
        if (!ctx.user) throw gqlError("UNAUTHENTICATED", "Se requiere Authorization: Bearer <JWT> (obtenlo en POST /api/v1/auth/login)");
        if (!roles.includes(ctx.role)) throw gqlError("FORBIDDEN", `El rol ${ctx.role} no puede ejecutar ${field}`);
      }
      const { result, ...extra } = await fn(args, ctx);
      await log(ctx, { field, resource, operation, ...extra });
      return result;
    } catch (e) {
      const code = e.extensions?.code || (e.code === 11000 ? "CONFLICT" : e.code === 121 ? "BAD_USER_INPUT" : "INTERNAL_SERVER_ERROR");
      await log(ctx, { field, resource, operation, outcome: ["UNAUTHENTICATED", "FORBIDDEN"].includes(code) ? "DENIED" : "ERROR",
        http_status: 200, event_type: "access", description: `${field}: ${e.message}` });
      if (e instanceof GraphQLError) throw e;
      if (e.code === 11000) throw gqlError("CONFLICT", "Ya existe una reseña tuya para ese producto");
      if (e.code === 121) throw gqlError("BAD_USER_INPUT", "El documento no cumple el JSON Schema");
      console.error(e);
      throw gqlError("INTERNAL_SERVER_ERROR", "Error interno");
    }
  };

  const oid = (id) => { if (!ObjectId.isValid(id) || String(id).length !== 24) throw gqlError("BAD_USER_INPUT", "ID inválido"); return new ObjectId(id); };
  const review = (d, ctx) => d && { ...d, id: String(d._id), created_at: iso(d.created_at),
    user_id: STAFF.includes(ctx.role) || d.user_id === ctx.user?.id ? d.user_id : null };
  const shipment = (d) => d && { ...d, id: String(d._id), estimated_delivery: iso(d.estimated_delivery), events: (d.events || []).map((e) => ({ ...e, date: iso(e.date) })) };

  return {
    Query: {
      whoami: (_, __, ctx) => (ctx.user ? `${ctx.user.email} (${ctx.role}) desde ${ctx.ip}` : `visitante (not_registered) desde ${ctx.ip}`),

      reviews: guarded("reviews", { resource: R, operation: "READ" }, async ({ product_id, minRating, limit, offset }, ctx) => {
        const f = {};
        if (product_id != null) f.product_id = product_id;
        if (minRating != null) f.rating = { $gte: minRating };
        const docs = await coll(R).find(f).sort({ rating: -1, _id: -1 }).skip(Math.max(offset ?? 0, 0)).limit(page(limit)).toArray();
        return { result: docs.map((d) => review(d, ctx)), description: `Reseñas ${JSON.stringify(f)}: ${docs.length}` };
      }),

      // Consulta optimizada: vista agregada + filtro + paginación
      productRatings: guarded("productRatings", { resource: "vw_product_rating_summary", operation: "READ" }, async ({ minPromedio, limit, offset }) => {
        const f = minPromedio != null ? { promedio: { $gte: minPromedio } } : {};
        const docs = await coll("vw_product_rating_summary").find(f).skip(Math.max(offset ?? 0, 0)).limit(page(limit)).toArray();
        return { result: docs, description: `Ranking por calificación: ${docs.length}` };
      }),

      shipments: guarded("shipments", { roles: ["buyer", "seller", ...STAFF], resource: S, operation: "READ" }, async ({ status, order_id, limit, offset }, ctx) => {
        const f = {};
        if (status) f.status = status;
        if (order_id) f.order_id = order_id;
        if (ctx.role === "buyer") f.user_id = ctx.user.id;          // solo sus envíos
        if (ctx.role === "seller") {
          const own = (await pg.query(`SELECT DISTINCT d.order_id FROM tbd_order_details d JOIN tbd_users_offer_products o ON o.product_id = d.product_id
                                        WHERE o.user_id = $1 AND o.type_ownership = 'Owner'`, [ctx.user.id])).rows.map((r) => r.order_id);
          f.order_id = order_id ? (own.includes(order_id) ? order_id : -1) : { $in: own };
        }
        const docs = await coll(S).find(f).sort({ estimated_delivery: 1, _id: 1 }).skip(Math.max(offset ?? 0, 0)).limit(page(limit)).toArray();
        return { result: docs.map(shipment), description: `Envíos ${JSON.stringify({ status, order_id })}: ${docs.length}` };
      }),

      logs: guarded("logs", { roles: ADMINS, resource: L, operation: "READ" }, async ({ outcome, actor_role, request_id, limit }, ctx) => {
        const f = { event_id: { $exists: true } };
        if (outcome) f.outcome = outcome;
        if (actor_role) f.actor_role = actor_role;
        if (request_id) f.request_id = request_id;
        if (ctx.role === "admin") f.actor_role = actor_role && actor_role !== "superadmin" ? actor_role : { $ne: "superadmin" };
        const docs = await coll(L).find(f).sort({ occurred_at: -1, _id: -1 }).limit(page(limit)).toArray();
        return { result: docs.map((d) => ({ ...d, occurred_at: iso(d.occurred_at) })), description: `Bitácora: ${docs.length}` };
      })
    },

    Mutation: {
      createReview: guarded("createReview", { roles: ["buyer"], resource: R, operation: "CREATE" }, async ({ product_id, rating, title, comment }, ctx) => {
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw gqlError("BAD_USER_INPUT", "rating debe ser entero de 1 a 5");
        if (!comment || comment.length < 5) throw gqlError("BAD_USER_INPUT", "comment debe tener al menos 5 caracteres");
        const p = await pg.query("SELECT 1 FROM tb_products WHERE id = $1 AND status", [product_id]);
        if (!p.rowCount) throw gqlError("NOT_FOUND", `El producto ${product_id} no existe en PostgreSQL`);
        const bought = await pg.query(`SELECT o.id FROM tbb_orders o JOIN tbd_order_details d ON d.order_id = o.id
                                        WHERE o.user_id = $1 AND d.product_id = $2 AND o.status_string = 'Delivered' LIMIT 1`, [ctx.user.id, product_id]);
        const doc = { product_id, user_id: ctx.user.id, rating, ...(title ? { title } : {}), comment, verified_purchase: !!bought.rowCount,
          order_id: bought.rows[0]?.id ?? null, helpful_votes: 0, created_at: new Date(), updated_at: new Date(), request_id: ctx.requestId };
        const { insertedId } = await coll(R).insertOne(doc);
        return { result: review({ _id: insertedId, ...doc }, ctx), record_id: insertedId, after: doc, description: `Reseña GraphQL del producto ${product_id}` };
      }),

      updateReview: guarded("updateReview", { roles: ["buyer", ...ADMINS], resource: R, operation: "UPDATE" }, async ({ id, ...changes }, ctx) => {
        const _id = oid(id);
        const before = await coll(R).findOne({ _id });
        if (!before) throw gqlError("NOT_FOUND", "La reseña no existe");
        if (!ADMINS.includes(ctx.role) && before.user_id !== ctx.user.id) throw gqlError("FORBIDDEN", "Solo puedes editar tus reseñas");
        const set = Object.fromEntries(Object.entries(changes).filter(([, v]) => v != null));
        if (set.rating != null && (!Number.isInteger(set.rating) || set.rating < 1 || set.rating > 5)) throw gqlError("BAD_USER_INPUT", "rating debe ser entero de 1 a 5");
        await coll(R).updateOne({ _id }, { $set: { ...set, updated_at: new Date(), request_id: ctx.requestId } });
        const after = await coll(R).findOne({ _id });
        return { result: review(after, ctx), record_id: _id, before, after, description: `Edición de reseña: ${Object.keys(set).join(", ")}` };
      }),

      deleteReview: guarded("deleteReview", { roles: ["buyer", ...ADMINS], resource: R, operation: "DELETE" }, async ({ id }, ctx) => {
        const _id = oid(id);
        const before = await coll(R).findOne({ _id });
        if (!before) return { result: false, description: "La reseña no existía" };
        if (!ADMINS.includes(ctx.role) && before.user_id !== ctx.user.id) throw gqlError("FORBIDDEN", "Solo puedes eliminar tus reseñas");
        await coll(R).deleteOne({ _id });
        return { result: true, record_id: _id, before, description: "Reseña eliminada" };
      }),

      updateShipmentStatus: guarded("updateShipmentStatus", { roles: STAFF, resource: S, operation: "UPDATE" }, async ({ id, status, location }, ctx) => {
        const _id = oid(id);
        const before = await coll(S).findOne({ _id });
        if (!before) throw gqlError("NOT_FOUND", "El envío no existe");
        if (["entregado", "devuelto", "cancelado"].includes(before.status)) throw gqlError("CONFLICT", `El envío ya está ${before.status}`);
        if (FLOW.includes(status) && FLOW.indexOf(status) <= FLOW.indexOf(before.status)) throw gqlError("CONFLICT", `No se puede pasar de ${before.status} a ${status}`);
        const now = new Date();
        await coll(S).updateOne({ _id }, { $set: { status, updated_at: now, request_id: ctx.requestId, ...(status === "entregado" ? { delivered_at: now } : {}) },
          $push: { events: { status, location, date: now } } });
        const after = await coll(S).findOne({ _id });
        return { result: shipment(after), record_id: _id, before: { status: before.status }, after: { status, location }, description: `Envío ${before.tracking_number}: ${before.status} → ${status}` };
      })
    }
  };
}

export const typeDefs = `#graphql
  type Review { id: ID!, product_id: Int!, user_id: Int, rating: Int!, title: String, comment: String, verified_purchase: Boolean, created_at: String }
  type ProductRating { product_id: Int!, promedio: Float!, total: Int! }
  type Event { status: String, location: String, date: String }
  type Shipment { id: ID!, order_id: Int!, user_id: Int!, carrier: String, tracking_number: String, status: String, estimated_delivery: String, events: [Event] }
  type Log { event_id: String, request_id: String, occurred_at: String, actor_id: Int, actor_role: String, ip: String, engine: String,
             resource: String, record_id: String, operation: String, outcome: String, description: String, source: String }

  type Query {
    "Identidad del JWT (o visitante)"
    whoami: String
    "Público. user_id solo visible para el autor y el personal"
    reviews(product_id: Int, minRating: Int, limit: Int = 10, offset: Int = 0): [Review]
    "Público. Consulta optimizada sobre la vista vw_product_rating_summary"
    productRatings(minPromedio: Float, limit: Int = 10, offset: Int = 0): [ProductRating]
    "buyer: los suyos; seller: pedidos con sus productos; support/admin/superadmin: todos"
    shipments(status: String, order_id: Int, limit: Int = 10, offset: Int = 0): [Shipment]
    "superadmin/admin"
    logs(outcome: String, actor_role: String, request_id: String, limit: Int = 20): [Log]
  }

  type Mutation {
    "buyer. El autor sale del JWT"
    createReview(product_id: Int!, rating: Int!, title: String, comment: String!): Review
    "autor o admin/superadmin"
    updateReview(id: ID!, rating: Int, title: String, comment: String): Review
    "autor o admin/superadmin"
    deleteReview(id: ID!): Boolean
    "support/admin/superadmin"
    updateShipmentStatus(id: ID!, status: String!, location: String!): Shipment
  }
`;
