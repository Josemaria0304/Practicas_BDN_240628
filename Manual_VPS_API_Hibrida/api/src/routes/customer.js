// Recursos del cliente: carrito (tb_carts + tbd_carts_items), lista de deseos, métodos de pago del usuario,
// libreta de direcciones SQL (tb_user_addresses + tbd_address_components) y catálogos de pago.
import { route } from "../lib/registry.js";
import { z, uidParam, setClause, assertSelfOr, productOwnerId } from "../lib/common.js";
import { one, many } from "../lib/db.js";
import { notFound, unprocessable } from "../lib/errors.js";
import { ADMINS } from "../config.js";

const BUYERS = ["buyer", ...ADMINS];
const uidPid = z.object({ uid: z.coerce.number().int().positive(), productId: z.coerce.number().int().positive() }).strict();
const uidId = z.object({ uid: z.coerce.number().int().positive(), id: z.coerce.number().int().positive() }).strict();

// ---------------- carrito ----------------
async function cartOf(uid) {
  const cart = await one("SELECT * FROM tb_carts WHERE user_id = $1", [uid]);
  if (!cart) return { user_id: uid, cart: null, items: [], total: 0 };
  const items = await many(`SELECT ci.product_id, ci.provider_id, ci.quantity, p.name, p.current_price,
                                   (ci.quantity * p.current_price)::numeric(12,2) AS subtotal, ci.creation_date
                              FROM tbd_carts_items ci JOIN tb_products p ON p.id = ci.product_id
                             WHERE ci.cart_id = $1 ORDER BY ci.creation_date, ci.product_id`, [cart.id]);
  return { user_id: uid, cart, items, total: Number(items.reduce((s, i) => s + Number(i.subtotal), 0).toFixed(2)) };
}

route({
  method: "get", path: "/users/{uid}/cart", tag: "Carrito y deseos", params: uidParam, roles: [...BUYERS, "support"],
  summary: "Ver el carrito del usuario", owner: "buyer propio; support/admin/superadmin cualquiera. Ajeno → 404.",
  audit: { engine: "postgresql", resource: "tb_carts", operation: "READ" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid, [...ADMINS, "support"]);
    const r = await cartOf(ctx.params.uid);
    ctx.readSql("tb_carts", `Carrito con ${r.items.length} artículos`, r.cart?.id);
    return r;
  }
});

route({
  method: "put", path: "/users/{uid}/cart/items/{productId}", tag: "Carrito y deseos", params: uidPid, roles: ["buyer"],
  summary: "Agregar o cambiar la cantidad de un producto en el carrito",
  description: "Crea el carrito si no existe (uno por usuario). provider_id es el vendedor Owner si no se indica. Valida existencia.",
  owner: "Solo el propio buyer.",
  body: z.object({ quantity: z.number().int().min(1).max(99), provider_id: z.number().int().positive().optional() }).strict()
    .meta({ examples: [{ quantity: 2 }] }),
  errors: [404],
  audit: { engine: "postgresql", resource: "tbd_carts_items", operation: "UPDATE" },
  handler: async (ctx) => {
    const { uid, productId } = ctx.params;
    assertSelfOr(ctx, uid, []);
    const p = await one("SELECT id, current_stock FROM tb_products WHERE id = $1 AND status", [productId]);
    if (!p) throw notFound("Producto no encontrado o inactivo");
    if (ctx.body.quantity > p.current_stock) throw unprocessable(`Existencia insuficiente (disponible: ${p.current_stock})`);
    const provider = ctx.body.provider_id ?? (await productOwnerId(productId));
    if (!provider || !(await one("SELECT 1 FROM tbd_users_offer_products WHERE user_id=$1 AND product_id=$2 AND status", [provider, productId])))
      throw unprocessable("Ese vendedor no ofrece el producto");
    await ctx.tx(async (c) => {
      const cart = (await c.query(
        `INSERT INTO tb_carts (user_id) VALUES ($1) ON CONFLICT (user_id) DO UPDATE SET last_update = now(), status = true RETURNING id`, [uid])).rows[0];
      await c.query(`INSERT INTO tbd_carts_items (cart_id, provider_id, product_id, quantity) VALUES ($1,$2,$3,$4)
                     ON CONFLICT (cart_id, provider_id, product_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
        [cart.id, provider, productId, ctx.body.quantity]);
    });
    return cartOf(uid);
  }
});

route({
  method: "delete", path: "/users/{uid}/cart/items/{productId}", tag: "Carrito y deseos", params: uidPid, roles: ["buyer"],
  summary: "Quitar un producto del carrito", success: 204, errors: [404],
  audit: { engine: "postgresql", resource: "tbd_carts_items", operation: "DELETE" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid, []);
    const n = await ctx.tx(async (c) => (await c.query(
      `DELETE FROM tbd_carts_items ci USING tb_carts c WHERE ci.cart_id = c.id AND c.user_id = $1 AND ci.product_id = $2`,
      [ctx.params.uid, ctx.params.productId])).rowCount);
    if (!n) throw notFound("El producto no está en el carrito");
    return { status: 204, body: null };
  }
});

// ---------------- lista de deseos ----------------
route({
  method: "get", path: "/users/{uid}/wishlist", tag: "Carrito y deseos", params: uidParam, roles: ["buyer", "common", ...ADMINS],
  summary: "Ver lista de deseos", owner: "Propio; admin/superadmin cualquiera.",
  audit: { engine: "postgresql", resource: "tbd_users_wishlist_proudcts", operation: "READ" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid);
    const rows = await many(`SELECT w.product_id, p.name, p.current_price, p.current_stock, w.creation_date
                               FROM tbd_users_wishlist_proudcts w JOIN tb_products p ON p.id = w.product_id
                              WHERE w.user_id = $1 AND w.status ORDER BY w.creation_date DESC, w.product_id`, [ctx.params.uid]);
    ctx.readSql("tbd_users_wishlist_proudcts", `Lista de deseos: ${rows.length}`, ctx.params.uid);
    return { user_id: ctx.params.uid, data: rows };
  }
});

route({
  method: "put", path: "/users/{uid}/wishlist/{productId}", tag: "Carrito y deseos", params: uidPid, roles: ["buyer", "common"],
  summary: "Agregar producto a la lista de deseos", errors: [404],
  audit: { engine: "postgresql", resource: "tbd_users_wishlist_proudcts", operation: "CREATE" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid, []);
    if (!(await one("SELECT 1 FROM tb_products WHERE id = $1 AND status", [ctx.params.productId]))) throw notFound("Producto no encontrado");
    return ctx.tx(async (c) => (await c.query(
      `INSERT INTO tbd_users_wishlist_proudcts (user_id, product_id, last_update) VALUES ($1,$2, now())
       ON CONFLICT (user_id, product_id) DO UPDATE SET status = true, last_update = now() RETURNING *`,
      [ctx.params.uid, ctx.params.productId])).rows[0]);
  }
});

route({
  method: "delete", path: "/users/{uid}/wishlist/{productId}", tag: "Carrito y deseos", params: uidPid, roles: ["buyer", "common"],
  summary: "Quitar de la lista de deseos (tabla puente: borrado físico)", success: 204, errors: [404],
  audit: { engine: "postgresql", resource: "tbd_users_wishlist_proudcts", operation: "DELETE" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid, []);
    const n = await ctx.tx(async (c) => (await c.query(
      "DELETE FROM tbd_users_wishlist_proudcts WHERE user_id = $1 AND product_id = $2", [ctx.params.uid, ctx.params.productId])).rowCount);
    if (!n) throw notFound("El producto no está en la lista de deseos");
    return { status: 204, body: null };
  }
});

// ---------------- métodos de pago del usuario (tbd_user_payment_methods) ----------------
// Nunca se guarda ni se devuelve el número completo: solo proveedor, referencia tokenizada (oculta) y últimos 4.
const UPM_COLS = "id, user_id, payment_method_type_id, provider, label, last_four, is_default, status, creation_date, last_update";

route({
  method: "get", path: "/users/{uid}/payment-methods", tag: "Pagos", params: uidParam, roles: BUYERS,
  summary: "Métodos de pago guardados (sin datos sensibles)",
  audit: { engine: "postgresql", resource: "tbd_user_payment_methods", operation: "READ" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid);
    const rows = await many(`SELECT ${UPM_COLS} FROM tbd_user_payment_methods WHERE user_id = $1 AND status ORDER BY is_default DESC, id`, [ctx.params.uid]);
    ctx.readSql("tbd_user_payment_methods", `Métodos de pago: ${rows.length}`, ctx.params.uid);
    return { user_id: ctx.params.uid, data: rows };
  }
});

route({
  method: "post", path: "/users/{uid}/payment-methods", tag: "Pagos", params: uidParam, roles: ["buyer"], success: 201,
  summary: "Guardar método de pago tokenizado",
  description: "provider_method_ref es el token del proveedor (nunca el número de tarjeta). Rechaza números de 13–19 dígitos.",
  body: z.object({
    payment_method_type_id: z.number().int().positive(),
    provider: z.string().min(2).max(60),
    provider_method_ref: z.string().min(6).max(255).refine((s) => !/^\d{13,19}$/.test(s.replace(/[\s-]/g, "")), "No envíes el número de tarjeta: usa el token del proveedor"),
    label: z.string().max(100).optional(),
    last_four: z.string().regex(/^\d{4}$/).optional(),
    is_default: z.boolean().default(false)
  }).strict().meta({ examples: [{ payment_method_type_id: 1, provider: "Stripe", provider_method_ref: "pm_1QxTokenDemo", label: "Visa personal", last_four: "4242", is_default: true }] }),
  errors: [409],
  audit: { engine: "postgresql", resource: "tbd_user_payment_methods", operation: "CREATE" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid, []);
    const b = ctx.body;
    if (!(await one("SELECT 1 FROM tbc_payment_methods_types WHERE id = $1 AND status", [b.payment_method_type_id])))
      throw unprocessable("El tipo de método de pago no existe");
    return ctx.tx(async (c) => {
      if (b.is_default) await c.query("UPDATE tbd_user_payment_methods SET is_default = 0, last_update = now() WHERE user_id = $1 AND is_default = 1", [ctx.params.uid]);
      return (await c.query(
        `INSERT INTO tbd_user_payment_methods (user_id, payment_method_type_id, provider, provider_method_ref, label, last_four, is_default)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${UPM_COLS}`,
        [ctx.params.uid, b.payment_method_type_id, b.provider, b.provider_method_ref, b.label ?? null, b.last_four ?? null, b.is_default ? 1 : 0])).rows[0];
    });
  }
});

route({
  method: "delete", path: "/users/{uid}/payment-methods/{id}", tag: "Pagos", params: uidId, roles: BUYERS,
  summary: "Baja lógica de un método de pago", errors: [404],
  audit: { engine: "postgresql", resource: "tbd_user_payment_methods", operation: "DELETE" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid);
    const r = await ctx.tx(async (c) => (await c.query(
      `UPDATE tbd_user_payment_methods SET status = false, is_default = 0, last_update = now() WHERE id = $1 AND user_id = $2 AND status RETURNING ${UPM_COLS}`,
      [ctx.params.id, ctx.params.uid])).rows[0]);
    if (!r) throw notFound("Método de pago no encontrado");
    return r;
  }
});

// ---------------- catálogos de pago ----------------
for (const [path, table, pk, nameCol] of [
  ["/payment-methods", "tbc_payment_methods", "payment_method_id", "method_name"],
  ["/payment-method-types", "tbc_payment_methods_types", "id", "code"]
]) {
  route({
    method: "get", path, tag: "Pagos", auth: "optional",
    summary: `Catálogo ${table}`,
    audit: { engine: "postgresql", resource: table, operation: "READ" },
    handler: async (ctx) => {
      const rows = await many(`SELECT * FROM ${table} WHERE status OR $1 ORDER BY ${pk}`, [ADMINS.includes(ctx.role)]);
      ctx.readSql(table, `Catálogo: ${rows.length}`);
      return { data: rows };
    }
  });
  const body = z.object({ [nameCol]: z.string().min(2).max(nameCol === "code" ? 30 : 60), description: z.string().min(nameCol === "code" ? 3 : 0).max(255) }).strict();
  route({
    method: "post", path, tag: "Pagos", roles: ADMINS, success: 201,
    summary: `Agregar a ${table}`, body, errors: [409],
    audit: { engine: "postgresql", resource: table, operation: "CREATE" },
    handler: async (ctx) => ctx.tx(async (c) => (await c.query(
      `INSERT INTO ${table} (${nameCol}, description) VALUES ($1,$2) RETURNING *`, [ctx.body[nameCol], ctx.body.description])).rows[0])
  });
  route({
    method: "patch", path: `${path}/{id}`, tag: "Pagos", roles: ADMINS,
    params: z.object({ id: z.coerce.number().int().positive() }).strict(),
    summary: `Actualizar o desactivar en ${table}`,
    body: z.object({ description: z.string().max(255).optional(), status: z.boolean().optional() }).strict(),
    errors: [404],
    audit: { engine: "postgresql", resource: table, operation: "UPDATE" },
    handler: async (ctx) => {
      const s = setClause(ctx.body, ["description", "status"]);
      if (!s.cols.length) throw unprocessable("No enviaste campos para actualizar");
      const r = await ctx.tx(async (c) => (await c.query(
        `UPDATE ${table} SET ${s.sql}, last_update = now() WHERE ${pk} = $${s.cols.length + 1} RETURNING *`, [...s.values, ctx.params.id])).rows[0]);
      if (!r) throw notFound();
      return r;
    }
  });
}

// ---------------- libreta de direcciones SQL (tb_user_addresses + tbd_address_components) ----------------
// Direcciones de entrega estructuradas en componentes (calle, colonia, ciudad...). Los domicilios
// de MongoDB (col_users_adress) están en /users/{uid}/addresses.
const component = z.object({ component_type: z.enum(["street", "ext_number", "int_number", "neighborhood", "city", "state", "zip_code", "country", "reference"]), value: z.string().min(1).max(255) }).strict();
const addrBody = {
  address_label: z.string().min(2).max(100),
  recipient_name: z.string().max(150).optional(),
  recipient_phone: z.string().regex(/^\+?[0-9]{10,15}$/).optional(),
  delivery_instructions: z.string().max(500).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  is_default: z.boolean().optional()
};

async function addressWithComponents(id) {
  const a = await one("SELECT * FROM tb_user_addresses WHERE id = $1", [id]);
  if (!a) return null;
  a.components = await many("SELECT id, component_type, value, address_sup_id FROM tbd_address_components WHERE address_id = $1 AND status ORDER BY id", [id]);
  return a;
}

route({
  howto: "1. Ejecuta **POST /auth/login** con una cuenta **buyer** o **common** y copia el valor de `token` (sin comillas).\n2. Pulsa **Authorize** (arriba), pega el token y pulsa *Authorize* → *Close*.\n3. En `uid` pon **tu propio id** → *Execute* → **200** con tus direcciones y sus componentes.\n4. Con el `uid` de otro usuario → **404**. admin, superadmin y support pueden consultar cualquiera.", method: "get", path: "/users/{uid}/address-book", tag: "Usuarios", params: uidParam, roles: ["buyer", "common", ...ADMINS, "support"],
  summary: "Libreta de direcciones SQL con sus componentes",
  audit: { engine: "postgresql", resource: "tb_user_addresses", operation: "READ" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid, [...ADMINS, "support"]);
    const ids = await many("SELECT id FROM tb_user_addresses WHERE user_id = $1 AND status ORDER BY is_default DESC, id", [ctx.params.uid]);
    const data = [];
    for (const { id } of ids) data.push(await addressWithComponents(id));
    ctx.readSql("tb_user_addresses", `Libreta: ${data.length} direcciones`, ctx.params.uid);
    return { user_id: ctx.params.uid, data };
  }
});

route({
  howto: "1. Ejecuta **POST /auth/login** con una cuenta **buyer** o **common** y copia el valor de `token` (sin comillas).\n2. Pulsa **Authorize** (arriba), pega el token y pulsa *Authorize* → *Close*.\n3. En `uid` pon **tu propio id** y deja el cuerpo de ejemplo (mínimo 3 componentes) → *Execute* → **201**.\n4. Guarda el `id` de la dirección para PATCH y DELETE.", method: "post", path: "/users/{uid}/address-book", tag: "Usuarios", params: uidParam, roles: ["buyer", "common"], success: 201,
  summary: "Agregar dirección con componentes (una transacción)",
  body: z.object({ ...addrBody, components: z.array(component).min(3).max(12) }).strict()
    .refine((b) => (b.latitude == null) === (b.longitude == null), "latitude y longitude van juntas")
    .meta({ examples: [{ address_label: "Casa", recipient_name: "Brenda Compras", recipient_phone: "7641234567", is_default: true,
      components: [{ component_type: "street", value: "Av. Universidad" }, { component_type: "ext_number", value: "100" },
        { component_type: "city", value: "Xicotepec" }, { component_type: "state", value: "Puebla" }, { component_type: "zip_code", value: "73080" }] }] }),
  audit: { engine: "postgresql", resource: "tb_user_addresses", operation: "CREATE" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid, []);
    const b = ctx.body;
    const id = await ctx.tx(async (c) => {
      if (b.is_default) await c.query("UPDATE tb_user_addresses SET is_default = 0, last_update = now() WHERE user_id = $1 AND is_default = 1", [ctx.params.uid]);
      const a = (await c.query(
        `INSERT INTO tb_user_addresses (user_id, address_label, recipient_name, recipient_phone, delivery_instructions, latitude, longitude, is_default)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [ctx.params.uid, b.address_label, b.recipient_name ?? null, b.recipient_phone ?? null, b.delivery_instructions ?? null,
         b.latitude ?? null, b.longitude ?? null, b.is_default ? 1 : 0])).rows[0];
      for (const comp of b.components)
        await c.query("INSERT INTO tbd_address_components (address_id, value, component_type) VALUES ($1,$2,$3)", [a.id, comp.value, comp.component_type]);
      return a.id;
    });
    return addressWithComponents(id);
  }
});

route({
  howto: "1. Ejecuta **POST /auth/login** con una cuenta **buyer** o **common** y copia el valor de `token` (sin comillas).\n2. Pulsa **Authorize** (arriba), pega el token y pulsa *Authorize* → *Close*.\n3. `uid` = tu id, `id` = la dirección creada con POST, cuerpo `{ \"address_label\": \"Trabajo\" }` → *Execute* → **200**.", method: "patch", path: "/users/{uid}/address-book/{id}", tag: "Usuarios", params: uidId, roles: ["buyer", "common"],
  summary: "Actualizar dirección SQL", body: z.object(addrBody).strict(), errors: [404],
  audit: { engine: "postgresql", resource: "tb_user_addresses", operation: "UPDATE" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid, []);
    const b = { ...ctx.body, is_default: ctx.body.is_default === undefined ? undefined : ctx.body.is_default ? 1 : 0 };
    const s = setClause(b, ["address_label", "recipient_name", "recipient_phone", "delivery_instructions", "latitude", "longitude", "is_default"]);
    if (!s.cols.length) throw unprocessable("No enviaste campos para actualizar");
    const r = await ctx.tx(async (c) => {
      if (b.is_default === 1) await c.query("UPDATE tb_user_addresses SET is_default = 0 WHERE user_id = $1 AND is_default = 1 AND id <> $2", [ctx.params.uid, ctx.params.id]);
      return (await c.query(`UPDATE tb_user_addresses SET ${s.sql}, last_update = now()
                              WHERE id = $${s.cols.length + 1} AND user_id = $${s.cols.length + 2} AND status RETURNING id`,
        [...s.values, ctx.params.id, ctx.params.uid])).rows[0];
    });
    if (!r) throw notFound("Dirección no encontrada");
    return addressWithComponents(r.id);
  }
});

route({
  howto: "1. Ejecuta **POST /auth/login** con una cuenta **buyer**, **common**, **admin** o **superadmin** y copia el valor de `token` (sin comillas).\n2. Pulsa **Authorize** (arriba), pega el token y pulsa *Authorize* → *Close*.\n3. `uid` = tu id, `id` = la dirección creada con POST → *Execute* → **200** (baja lógica de la dirección y sus componentes).", method: "delete", path: "/users/{uid}/address-book/{id}", tag: "Usuarios", params: uidId, roles: ["buyer", "common", ...ADMINS],
  summary: "Baja lógica de dirección SQL (y sus componentes)", errors: [404],
  audit: { engine: "postgresql", resource: "tb_user_addresses", operation: "DELETE" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.uid);
    const r = await ctx.tx(async (c) => {
      const a = (await c.query(`UPDATE tb_user_addresses SET status = false, is_default = 0, last_update = now()
                                 WHERE id = $1 AND user_id = $2 AND status RETURNING id, address_label, status`, [ctx.params.id, ctx.params.uid])).rows[0];
      if (a) await c.query("UPDATE tbd_address_components SET status = false, last_update = now() WHERE address_id = $1 AND status", [a.id]);
      return a;
    });
    if (!r) throw notFound("Dirección no encontrada");
    return r;
  }
});
