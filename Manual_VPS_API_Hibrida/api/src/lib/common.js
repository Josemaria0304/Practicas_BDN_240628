// Esquemas y utilidades compartidas por las rutas
import { z } from "zod/v4";
import { ObjectId } from "mongodb";
import { config, ADMINS, STAFF } from "../config.js";
import { badRequest, notFound, forbidden } from "./errors.js";
import { one } from "./db.js";

export { z };

export const idParam = z.object({ id: z.coerce.number().int().positive().describe("Identificador numérico (PostgreSQL)") }).strict();
export const uidParam = z.object({ uid: z.coerce.number().int().positive().describe("tb_users.id") }).strict();
export const oidParam = z.object({ oid: z.coerce.number().int().positive().describe("tbb_orders.id") }).strict();
export const pidParam = z.object({ pid: z.coerce.number().int().positive().describe("tb_products.id") }).strict();
export const mongoId = z.string().regex(/^[a-f0-9]{24}$/i, "Debe ser un ObjectId de 24 caracteres hexadecimales").describe("_id de MongoDB");

/** Paginación con límite máximo y orden estable. */
export function pageQuery(sortFields, extra = {}) {
  return z.object({
    page: z.coerce.number().int().min(1).default(1).describe("Página (desde 1)"),
    limit: z.coerce.number().int().min(1).max(config.pageMax).default(20).describe(`Registros por página (máximo ${config.pageMax})`),
    sort: z.enum(sortFields).default(sortFields[0]).describe("Campo de orden (siempre se desempata por id)"),
    order: z.enum(["asc", "desc"]).default("asc"),
    ...extra
  }).strict();
}

export const pageOf = (q) => ({ limit: q.limit, offset: (q.page - 1) * q.limit });
export const paged = (q, total, data) => ({ page: q.page, limit: q.limit, total, pages: Math.ceil(total / q.limit), data });

export const toObjectId = (s) => {
  if (!ObjectId.isValid(s) || String(s).length !== 24) throw badRequest("El id no es un ObjectId válido");
  return new ObjectId(s);
};

/** Mongo -> JSON de la API (id como texto). */
export const out = (d) => (d ? { id: String(d._id), ...Object.fromEntries(Object.entries(d).filter(([k]) => k !== "_id")) } : d);

/** UPDATE dinámico con lista blanca de columnas (evita asignación masiva de campos sensibles). */
export function setClause(fields, allowed, startAt = 1) {
  const cols = Object.keys(fields).filter((k) => allowed.includes(k) && fields[k] !== undefined);
  return {
    cols,
    sql: cols.map((c, i) => `"${c}" = $${i + startAt}`).join(", "),
    values: cols.map((c) => fields[c])
  };
}

// ---------- reglas de propiedad ----------
export const isAdmin = (ctx) => ADMINS.includes(ctx.role);
export const isStaff = (ctx) => STAFF.includes(ctx.role);

/** El usuario de la ruta debe ser el autenticado, salvo personal autorizado. Ajeno -> 404 (no revela existencia). */
export function assertSelfOr(ctx, uid, roles = ADMINS) {
  if (ctx.user?.id === uid || roles.includes(ctx.role)) return;
  throw notFound("Usuario no encontrado");
}

export async function assertUserExists(uid, { active = true } = {}) {
  const u = await one("SELECT id, role, status FROM tb_users WHERE id = $1", [uid]);
  if (!u || (active && !u.status)) throw notFound(`El usuario ${uid} no existe o está inactivo en PostgreSQL`);
  return u;
}

export async function productOwnerId(pid) {
  const r = await one(
    `SELECT user_id FROM tbd_users_offer_products WHERE product_id = $1 AND type_ownership = 'Owner'
      ORDER BY product_offer_id LIMIT 1`, [pid]);
  return r?.user_id ?? null;
}

/** Seller solo puede tocar productos de los que es Owner; admin/superadmin cualquiera. */
export async function assertProductManager(ctx, pid) {
  const p = await one("SELECT id, status FROM tb_products WHERE id = $1", [pid]);
  if (!p) throw notFound("Producto no encontrado");
  if (isAdmin(ctx)) return p;
  const owner = await productOwnerId(pid);
  if (owner !== ctx.user.id) throw forbidden("El producto pertenece a otro vendedor");
  return p;
}

/** Pedido visible para el actor: dueño, vendedor con productos en el pedido, o personal. Si no, 404. */
export async function loadOrderFor(ctx, oid) {
  const o = await one("SELECT * FROM tbb_orders WHERE id = $1", [oid]);
  if (!o) throw notFound("Pedido no encontrado");
  if (isStaff(ctx) || o.user_id === ctx.user?.id) return o;
  if (ctx.role === "seller") {
    const s = await one(
      `SELECT 1 FROM tbd_order_details d JOIN tbd_users_offer_products op ON op.product_id = d.product_id
        WHERE d.order_id = $1 AND op.user_id = $2 LIMIT 1`, [oid, ctx.user.id]);
    if (s) return o;
  }
  throw notFound("Pedido no encontrado");
}

export async function loadPaymentFor(ctx, paymentId) {
  const p = await one("SELECT * FROM tbd_payments WHERE payment_id = $1", [paymentId]);
  if (!p) throw notFound("Pago no encontrado");
  const order = await loadOrderFor(ctx, p.order_id);
  return { payment: p, order };
}

export const statusFilter = (ctx, q) => (isAdmin(ctx) || ctx.role === "support" ? q.status : true);
