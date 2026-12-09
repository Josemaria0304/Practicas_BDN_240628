// Catálogo: tb_products, tbc_categories, tbd_products_categories, tbd_users_offer_products
import { route } from "../lib/registry.js";
import { z, idParam, pageQuery, pageOf, paged, setClause, assertProductManager, isAdmin } from "../lib/common.js";
import { one, many } from "../lib/db.js";
import { conflict, notFound, unprocessable, forbidden } from "../lib/errors.js";
import { ADMINS } from "../config.js";

const PUBLIC_COLS = "id, sku, name, description, current_price, current_stock, status, category_ids, owner_id, creation_date, last_update";
const SELLERS = ["seller", ...ADMINS];

// ---------------- productos ----------------
route({
  method: "get", path: "/products", tag: "Catálogo", auth: "optional",
  summary: "Listar catálogo con filtros, orden y paginación",
  description: "Público (not_registered incluido): solo productos activos. admin/superadmin pueden incluir inactivos con status=all. Usa la vista vw_api_catalog.",
  query: pageQuery(["id", "name", "current_price", "creation_date"], {
    q: z.string().min(2).max(80).optional().describe("Texto en nombre o SKU"),
    category_id: z.coerce.number().int().positive().optional(),
    min_price: z.coerce.number().min(0).optional(),
    max_price: z.coerce.number().min(0).optional(),
    in_stock: z.enum(["true", "false"]).optional(),
    owner_id: z.coerce.number().int().positive().optional().describe("Productos de un vendedor"),
    status: z.enum(["active", "all", "inactive"]).default("active")
  }),
  example: { page: 1, limit: 20, total: 15007, pages: 751, data: [{ id: 583, sku: "SKU-583", name: "Audífonos inalámbricos", current_price: 899, current_stock: 25, category_ids: [38] }] },
  audit: { engine: "postgresql", resource: "tb_products", operation: "READ" },
  handler: async (ctx) => {
    const q = ctx.query, w = [], v = [];
    const status = isAdmin(ctx) ? q.status : "active";
    if (status === "active") w.push("status"); else if (status === "inactive") w.push("NOT status");
    if (q.q) { v.push(`%${q.q}%`); w.push(`(name ILIKE $${v.length} OR sku ILIKE $${v.length})`); }
    if (q.category_id) { v.push(q.category_id); w.push(`$${v.length} = ANY(category_ids)`); }
    if (q.min_price != null) { v.push(q.min_price); w.push(`current_price >= $${v.length}`); }
    if (q.max_price != null) { v.push(q.max_price); w.push(`current_price <= $${v.length}`); }
    if (q.in_stock) w.push(q.in_stock === "true" ? "current_stock > 0" : "current_stock = 0");
    if (q.owner_id) { v.push(q.owner_id); w.push(`owner_id = $${v.length}`); }
    if (q.min_price != null && q.max_price != null && q.min_price > q.max_price) throw unprocessable("min_price no puede ser mayor que max_price");
    const where = w.length ? "WHERE " + w.join(" AND ") : "";
    const { limit, offset } = pageOf(q);
    const total = (await one(`SELECT count(*)::int AS n FROM vw_api_catalog ${where}`, v)).n;
    const rows = await many(`SELECT ${PUBLIC_COLS} FROM vw_api_catalog ${where}
                             ORDER BY "${q.sort}" ${q.order}, id ${q.order} LIMIT ${limit} OFFSET ${offset}`, v);
    ctx.readSql("tb_products", `Catálogo ${JSON.stringify({ q: q.q, category_id: q.category_id, min_price: q.min_price, max_price: q.max_price })}: ${rows.length} de ${total}`);
    return paged(q, total, rows);
  }
});

route({
  method: "get", path: "/products/{id}", tag: "Catálogo", auth: "optional", params: idParam,
  summary: "Consultar un producto", errors: [404],
  audit: { engine: "postgresql", resource: "tb_products", operation: "READ" },
  handler: async (ctx) => {
    const p = await one(`SELECT ${PUBLIC_COLS} FROM vw_api_catalog WHERE id = $1`, [ctx.params.id]);
    if (!p || (!p.status && !isAdmin(ctx))) throw notFound("Producto no encontrado");
    ctx.readSql("tb_products", "Consulta de producto", p.id);
    return p;
  }
});

const productBody = {
  sku: z.string().min(3).max(50).regex(/^[A-Za-z0-9\-_.]+$/, "SKU alfanumérico"),
  name: z.string().min(3).max(250),
  description: z.string().max(5000).optional(),
  current_price: z.number().positive("El precio debe ser mayor que 0").max(9999999.99).multipleOf(0.01, "Máximo 2 decimales"),
  current_stock: z.number().int().min(0).max(1000000)
};

route({
  method: "post", path: "/products", tag: "Catálogo", success: 201, roles: SELLERS,
  summary: "Crear producto asociado a su vendedor y categorías válidas",
  description: "seller queda como Owner (tbd_users_offer_products). admin/superadmin deben indicar seller_id de un usuario con rol seller. Todo en una transacción.",
  body: z.object({
    ...productBody,
    category_ids: z.array(z.number().int().positive()).min(1).max(10),
    seller_id: z.number().int().positive().optional().describe("Solo admin/superadmin")
  }).strict().meta({ examples: [{ sku: "UTXJ-TERMO-001", name: "Termo de acero 750 ml", description: "Mantiene frío 24 h", current_price: 349.9, current_stock: 40, category_ids: [38] }] }),
  errors: [409],
  audit: { engine: "postgresql", resource: "tb_products", operation: "CREATE" },
  handler: async (ctx) => {
    const b = ctx.body;
    let sellerId = ctx.user.id;
    if (isAdmin(ctx)) {
      if (!b.seller_id) throw unprocessable("admin/superadmin deben indicar seller_id");
      const s = await one("SELECT role, status FROM tb_users WHERE id = $1", [b.seller_id]);
      if (!s || !s.status || s.role !== "seller") throw unprocessable("seller_id no corresponde a un vendedor activo");
      sellerId = b.seller_id;
    } else if (b.seller_id && b.seller_id !== ctx.user.id) throw forbidden("Un seller no puede crear productos a nombre de otro");
    const cats = await many("SELECT id FROM tbc_categories WHERE id = ANY($1) AND status", [b.category_ids]);
    if (cats.length !== new Set(b.category_ids).size) throw unprocessable("Alguna categoría no existe o está inactiva", { category_ids: b.category_ids });
    return ctx.tx(async (c) => {
      const p = (await c.query(
        `INSERT INTO tb_products (sku, name, description, current_price, current_stock) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [b.sku, b.name, b.description ?? null, b.current_price, b.current_stock])).rows[0];
      await c.query(`INSERT INTO tbd_users_offer_products (user_id, product_id, type_ownership, available_stock, available_date)
                     VALUES ($1,$2,'Owner',$3, now())`, [sellerId, p.id, b.current_stock]);
      for (const cid of new Set(b.category_ids))
        await c.query("INSERT INTO tbd_products_categories (category_id, product_id) VALUES ($1,$2)", [cid, p.id]);
      return { ...p, owner_id: sellerId, category_ids: [...new Set(b.category_ids)] };
    });
  }
});

route({
  method: "patch", path: "/products/{id}", tag: "Catálogo", params: idParam, roles: SELLERS,
  summary: "Actualizar precio, existencia u otros campos permitidos",
  owner: "seller solo productos donde es Owner (ajeno → 403); admin/superadmin cualquiera.",
  body: z.object({
    name: productBody.name.optional(), description: productBody.description,
    current_price: productBody.current_price.optional(), current_stock: productBody.current_stock.optional(),
    status: z.boolean().optional()
  }).strict().meta({ examples: [{ current_price: 329.9, current_stock: 55 }] }),
  errors: [404],
  audit: { engine: "postgresql", resource: "tb_products", operation: "UPDATE" },
  handler: async (ctx) => {
    await assertProductManager(ctx, ctx.params.id);
    const s = setClause(ctx.body, ["name", "description", "current_price", "current_stock", "status"]);
    if (!s.cols.length) throw unprocessable("No enviaste campos para actualizar");
    return ctx.tx(async (c) => (await c.query(
      `UPDATE tb_products SET ${s.sql}, last_update = now() WHERE id = $${s.cols.length + 1} RETURNING *`, [...s.values, ctx.params.id])).rows[0]);
  }
});

route({
  method: "delete", path: "/products/{id}", tag: "Catálogo", params: idParam, roles: SELLERS,
  summary: "Baja lógica de producto (preserva integridad referencial)",
  description: "status = false en el producto y en sus ofertas. No se borra porque pedidos, devoluciones y reseñas lo referencian.",
  owner: "seller Owner del producto, o admin/superadmin.",
  errors: [404],
  audit: { engine: "postgresql", resource: "tb_products", operation: "DELETE" },
  handler: async (ctx) => {
    await assertProductManager(ctx, ctx.params.id);
    return ctx.tx(async (c) => {
      const p = (await c.query("UPDATE tb_products SET status = false, last_update = now() WHERE id = $1 RETURNING id, sku, name, status", [ctx.params.id])).rows[0];
      await c.query("UPDATE tbd_users_offer_products SET status = false, last_update = now() WHERE product_id = $1 AND status", [ctx.params.id]);
      return { ...p, message: "Producto desactivado (baja lógica)" };
    });
  }
});

// ---------------- ofertas (tbd_users_offer_products) ----------------
route({
  method: "get", path: "/products/{id}/offers", tag: "Catálogo", auth: "optional", params: idParam,
  summary: "Vendedores que ofrecen el producto",
  audit: { engine: "postgresql", resource: "tbd_users_offer_products", operation: "READ" },
  handler: async (ctx) => {
    const rows = await many(`SELECT o.product_offer_id, o.user_id AS seller_id, u.nickname AS seller, o.type_ownership,
                                    o.available_stock, o.available_date, o.status
                               FROM tbd_users_offer_products o JOIN tb_users u ON u.id = o.user_id
                              WHERE o.product_id = $1 AND (o.status OR $2) ORDER BY o.product_offer_id`, [ctx.params.id, isAdmin(ctx)]);
    ctx.readSql("tbd_users_offer_products", `Ofertas del producto: ${rows.length}`, ctx.params.id);
    return { product_id: ctx.params.id, data: rows };
  }
});

route({
  method: "post", path: "/products/{id}/offers", tag: "Catálogo", params: idParam, roles: ["seller"], success: 201,
  summary: "Ofrecer un producto existente como Reseller o Distributor",
  body: z.object({ type_ownership: z.enum(["Reseller", "Distributor"]), available_stock: z.number().int().min(1).max(100000) }).strict()
    .meta({ examples: [{ type_ownership: "Reseller", available_stock: 15 }] }),
  errors: [404, 409],
  audit: { engine: "postgresql", resource: "tbd_users_offer_products", operation: "CREATE" },
  handler: async (ctx) => {
    const p = await one("SELECT id FROM tb_products WHERE id = $1 AND status", [ctx.params.id]);
    if (!p) throw notFound("Producto no encontrado o inactivo");
    return ctx.tx(async (c) => (await c.query(
      `INSERT INTO tbd_users_offer_products (user_id, product_id, type_ownership, available_stock, available_date)
       VALUES ($1,$2,$3,$4, now()) RETURNING *`, [ctx.user.id, p.id, ctx.body.type_ownership, ctx.body.available_stock])).rows[0]);
  }
});

// ---------------- producto ↔ categoría (tbd_products_categories) ----------------
const pcParams = z.object({ id: z.coerce.number().int().positive(), categoryId: z.coerce.number().int().positive() }).strict();

route({
  method: "put", path: "/products/{id}/categories/{categoryId}", tag: "Catálogo", params: pcParams, roles: [...SELLERS, "support"],
  summary: "Asignar una categoría al producto", owner: "seller Owner; support/admin/superadmin cualquiera.",
  errors: [404],
  audit: { engine: "postgresql", resource: "tbd_products_categories", operation: "CREATE" },
  handler: async (ctx) => {
    if (ctx.role !== "support") await assertProductManager(ctx, ctx.params.id);
    const cat = await one("SELECT id FROM tbc_categories WHERE id = $1 AND status", [ctx.params.categoryId]);
    if (!cat) throw notFound("Categoría no encontrada o inactiva");
    return ctx.tx(async (c) => (await c.query(
      `INSERT INTO tbd_products_categories (category_id, product_id) VALUES ($1,$2)
       ON CONFLICT (category_id, product_id) DO UPDATE SET status = true, last_update = now() RETURNING *`,
      [ctx.params.categoryId, ctx.params.id])).rows[0]);
  }
});

route({
  method: "delete", path: "/products/{id}/categories/{categoryId}", tag: "Catálogo", params: pcParams, roles: [...SELLERS, "support"],
  summary: "Quitar una categoría del producto (tabla puente: borrado físico)", success: 204,
  errors: [404],
  audit: { engine: "postgresql", resource: "tbd_products_categories", operation: "DELETE" },
  handler: async (ctx) => {
    if (ctx.role !== "support") await assertProductManager(ctx, ctx.params.id);
    const n = await ctx.tx(async (c) => {
      const left = await c.query("SELECT count(*)::int AS n FROM tbd_products_categories WHERE product_id = $1 AND status", [ctx.params.id]);
      if (left.rows[0].n <= 1) throw unprocessable("El producto debe conservar al menos una categoría activa");
      return (await c.query("DELETE FROM tbd_products_categories WHERE category_id = $1 AND product_id = $2", [ctx.params.categoryId, ctx.params.id])).rowCount;
    });
    if (!n) throw notFound("El producto no tiene esa categoría");
    return { status: 204, body: null };
  }
});

// ---------------- categorías ----------------
route({
  method: "get", path: "/categories", tag: "Catálogo", auth: "optional",
  summary: "Listar categorías con ruta jerárquica y conteo de productos",
  description: "Usa la vista vw_total_products_by_category (convertida de MySQL).",
  query: pageQuery(["category_id", "category_path", "total_products"], { level: z.coerce.number().int().min(1).max(10).optional() }),
  audit: { engine: "postgresql", resource: "tbc_categories", operation: "READ" },
  handler: async (ctx) => {
    const q = ctx.query, v = [];
    let where = "WHERE v.category_id IS NOT NULL AND c.status";
    if (q.level) { v.push(q.level); where += ` AND v.category_level = $${v.length}`; }
    const { limit, offset } = pageOf(q);
    const total = (await one(`SELECT count(*)::int AS n FROM vw_total_products_by_category v JOIN tbc_categories c ON c.id = v.category_id ${where}`, v)).n;
    const rows = await many(`SELECT v.category_id AS id, c.name, c.sup_id_category, v.category_path, v.category_level,
                                    v.total_products, v.total_active_products
                               FROM vw_total_products_by_category v JOIN tbc_categories c ON c.id = v.category_id ${where}
                              ORDER BY v."${q.sort}" ${q.order}, v.category_id LIMIT ${limit} OFFSET ${offset}`, v);
    ctx.readSql("tbc_categories", `Consulta de categorías: ${rows.length} de ${total}`);
    return paged(q, total, rows);
  }
});

route({
  method: "get", path: "/categories/{id}", tag: "Catálogo", auth: "optional", params: idParam,
  summary: "Consultar una categoría", errors: [404],
  audit: { engine: "postgresql", resource: "tbc_categories", operation: "READ" },
  handler: async (ctx) => {
    const c = await one(`SELECT c.*, (SELECT count(*)::int FROM tbc_categories h WHERE h.sup_id_category = c.id) AS subcategories
                           FROM tbc_categories c WHERE c.id = $1`, [ctx.params.id]);
    if (!c || (!c.status && !isAdmin(ctx))) throw notFound("Categoría no encontrada");
    ctx.readSql("tbc_categories", "Consulta de categoría", c.id);
    return c;
  }
});

const catBody = { name: z.string().min(2).max(120), description: z.string().max(2000).optional(), sup_id_category: z.number().int().positive().nullable().optional() };

route({
  method: "post", path: "/categories", tag: "Catálogo", success: 201, roles: [...ADMINS, "support"],
  summary: "Crear categoría", body: z.object(catBody).strict().meta({ examples: [{ name: "Termos y botellas", sup_id_category: null }] }),
  errors: [409],
  audit: { engine: "postgresql", resource: "tbc_categories", operation: "CREATE" },
  handler: async (ctx) => {
    const b = ctx.body;
    if (b.sup_id_category && !(await one("SELECT 1 FROM tbc_categories WHERE id = $1 AND status", [b.sup_id_category])))
      throw unprocessable("La categoría superior no existe o está inactiva");
    return ctx.tx(async (c) => (await c.query(
      "INSERT INTO tbc_categories (name, description, sup_id_category) VALUES ($1,$2,$3) RETURNING *",
      [b.name, b.description ?? null, b.sup_id_category ?? null])).rows[0]);
  }
});

route({
  method: "patch", path: "/categories/{id}", tag: "Catálogo", params: idParam, roles: [...ADMINS, "support"],
  summary: "Actualizar categoría",
  body: z.object({ name: catBody.name.optional(), description: catBody.description, sup_id_category: catBody.sup_id_category }).strict(),
  errors: [404, 409],
  audit: { engine: "postgresql", resource: "tbc_categories", operation: "UPDATE" },
  handler: async (ctx) => {
    if (ctx.body.sup_id_category === ctx.params.id) throw unprocessable("Una categoría no puede ser su propia superior");
    const s = setClause(ctx.body, ["name", "description", "sup_id_category"]);
    if (!s.cols.length) throw unprocessable("No enviaste campos para actualizar");
    const r = await ctx.tx(async (c) => (await c.query(
      `UPDATE tbc_categories SET ${s.sql}, last_update = now() WHERE id = $${s.cols.length + 1} RETURNING *`, [...s.values, ctx.params.id])).rows[0]);
    if (!r) throw notFound("Categoría no encontrada");
    return r;
  }
});

route({
  method: "delete", path: "/categories/{id}", tag: "Catálogo", params: idParam, roles: ADMINS,
  summary: "Baja lógica de categoría", description: "Rechaza (409) si tiene subcategorías activas.",
  errors: [404, 409],
  audit: { engine: "postgresql", resource: "tbc_categories", operation: "DELETE" },
  handler: async (ctx) => {
    if (await one("SELECT 1 FROM tbc_categories WHERE sup_id_category = $1 AND status LIMIT 1", [ctx.params.id]))
      throw conflict("La categoría tiene subcategorías activas");
    const r = await ctx.tx(async (c) => (await c.query(
      "UPDATE tbc_categories SET status = false, last_update = now() WHERE id = $1 RETURNING id, name, status", [ctx.params.id])).rows[0]);
    if (!r) throw notFound("Categoría no encontrada");
    return r;
  }
});
