// Usuarios: tb_users + tb_people (persona embebida en el recurso usuario)
import { route } from "../lib/registry.js";
import { z, idParam, pageQuery, pageOf, paged, setClause, assertSelfOr, isAdmin } from "../lib/common.js";
import { one, many } from "../lib/db.js";
import { hashPassword, checkPassword } from "../lib/auth.js";
import { conflict, forbidden, notFound, unprocessable } from "../lib/errors.js";
import { ROLES, ADMINS } from "../config.js";

// Campos públicos de usuario: nunca se devuelve el hash de la contraseña
const USER_COLS = `u.id, u.email, u.nickname, u.role, u.status, u.creation_date, u.last_update, u.last_login,
  p.given_names, p.family_names, p.phone, p.birth_date, p.gender, p.country_code`;
const FROM = `FROM tb_users u LEFT JOIN LATERAL (SELECT * FROM tb_people pp WHERE pp.user_id = u.id ORDER BY person_id LIMIT 1) p ON true`;

const personFields = {
  given_names: z.string().min(2).max(150).optional(),
  family_names: z.string().min(2).max(150).optional(),
  phone: z.string().regex(/^\+?[0-9]{10,15}$/).optional(),
  birth_date: z.iso.date().optional(),
  gender: z.enum(["Masculino", "Femenino", "Prefiero no decirlo"]).optional(),
  country_code: z.string().length(2).toUpperCase().optional()
};
const PERSON_COLS = Object.keys(personFields);

/** Qué roles puede otorgar cada rol administrativo (sin escalamiento). */
const GRANTABLE = { superadmin: ROLES, admin: ["seller", "buyer", "support", "common"] };

function assertCanManage(ctx, target) {
  if (ctx.role === "superadmin") return;
  if (ctx.role === "admin" && ADMINS.includes(target.role))
    throw forbidden("admin no puede modificar cuentas admin ni superadmin");
}

route({
  howto: "1. Ejecuta **POST /auth/login** con una cuenta **admin** o **superadmin** y copia el valor de `token` (sin comillas).\n2. Pulsa **Authorize** (arriba), pega el token y pulsa *Authorize* → *Close*.\n3. *Try it out* → cambia `email` y `nickname` por unos nuevos (si ya existen responde **409**) → *Execute* → **201**.\n4. Guarda el `id` de la respuesta: sirve para probar PATCH, cambio de rol y DELETE.\n\nSin token → **401**. Con buyer, seller o common → **403**.", method: "post", path: "/users", tag: "Usuarios", success: 201, roles: ADMINS,
  summary: "Crear usuario (flujo administrativo)",
  description: "admin puede crear seller, buyer, support y common; solo superadmin crea admin o superadmin.",
  body: z.object({
    email: z.email().max(80), nickname: z.string().min(3).max(100),
    password: z.string().min(8).max(72), role: z.enum(ROLES),
    given_names: z.string().min(2).max(150), family_names: z.string().min(2).max(150),
    phone: personFields.phone, country_code: personFields.country_code
  }).strict().meta({ examples: [{ email: "vendedor.nuevo@correo.test", nickname: "vendedor_nuevo", password: "Vende2026x", role: "seller", given_names: "Luis", family_names: "Pérez" }] }),
  errors: [409],
  example: { id: 10242, email: "vendedor.nuevo@correo.test", role: "seller", status: true },
  audit: { engine: "postgresql", resource: "tb_users", operation: "CREATE" },
  handler: async (ctx) => {
    const b = ctx.body;
    if (!GRANTABLE[ctx.role].includes(b.role)) throw forbidden(`${ctx.role} no puede crear cuentas con rol ${b.role}`);
    const hash = await hashPassword(b.password);
    return ctx.tx(async (c) => {
      if ((await c.query("SELECT 1 FROM tb_users WHERE lower(email)=lower($1) OR nickname=$2", [b.email, b.nickname])).rowCount)
        throw conflict("El correo o el nickname ya están registrados");
      const u = (await c.query(`INSERT INTO tb_users (email, nickname, password, role) VALUES ($1,$2,$3,$4)
                                RETURNING id, email, nickname, role, status, creation_date`, [b.email, b.nickname, hash, b.role])).rows[0];
      await c.query(`INSERT INTO tb_people (user_id, given_names, family_names, phone, country_code) VALUES ($1,$2,$3,$4,$5)`,
        [u.id, b.given_names, b.family_names, b.phone ?? null, b.country_code ?? "MX"]);
      return u;
    });
  }
});

route({
  howto: "1. Ejecuta **POST /auth/login** con una cuenta **admin**, **superadmin** o **support** y copia el valor de `token` (sin comillas).\n2. Pulsa **Authorize** (arriba), pega el token y pulsa *Authorize* → *Close*.\n3. *Try it out* → por ejemplo `role` = `seller`, `limit` = `5`, `sort` = `email`, `order` = `desc` → *Execute* → **200** con `page`, `total` y `data`.\n\nCon buyer, seller o common → **403**.", paramExamples: { role: "seller", limit: 5 }, method: "get", path: "/users", tag: "Usuarios", roles: ["superadmin", "admin", "support"],
  summary: "Listar usuarios con filtros y paginación",
  description: "support solo ve usuarios activos y sin datos personales (teléfono, fecha de nacimiento).",
  query: pageQuery(["id", "email", "nickname", "creation_date"], {
    role: z.enum(ROLES).optional(), status: z.enum(["true", "false"]).optional(),
    q: z.string().min(2).max(80).optional().describe("Busca en correo o nickname")
  }),
  example: { page: 1, limit: 20, total: 10239, pages: 512, data: [{ id: 1, email: "240628@utxicotepec.edu.mx", role: "superadmin" }] },
  audit: { engine: "postgresql", resource: "tb_users", operation: "READ" },
  handler: async (ctx) => {
    const q = ctx.query, w = [], v = [];
    if (q.role) { v.push(q.role); w.push(`u.role = $${v.length}`); }
    if (ctx.role === "support") w.push("u.status");
    else if (q.status) { v.push(q.status === "true"); w.push(`u.status = $${v.length}`); }
    if (q.q) { v.push(`%${q.q}%`); w.push(`(u.email ILIKE $${v.length} OR u.nickname ILIKE $${v.length})`); }
    const where = w.length ? "WHERE " + w.join(" AND ") : "";
    const { limit, offset } = pageOf(q);
    const total = (await one(`SELECT count(*)::int AS n FROM tb_users u ${where}`, v)).n;
    let rows = await many(`SELECT ${USER_COLS} ${FROM} ${where} ORDER BY u."${q.sort}" ${q.order}, u.id ${q.order}
                           LIMIT ${limit} OFFSET ${offset}`, v);
    if (ctx.role === "support") rows = rows.map(({ phone, birth_date, ...r }) => r);
    ctx.readSql("tb_users", `Consulta de usuarios ${JSON.stringify({ role: q.role, status: q.status, q: q.q })}: ${rows.length} de ${total}`);
    return paged(q, total, rows);
  }
});

route({
  howto: "1. Ejecuta **POST /auth/login** con una cuenta **de cualquier rol** y copia el valor de `token` (sin comillas).\n2. Pulsa **Authorize** (arriba), pega el token y pulsa *Authorize* → *Close*.\n3. En `id` pon **tu propio id** (aparece en `user.id` del login o en GET /auth/me) → *Execute* → **200**.\n4. Con buyer, pon el id de otro usuario → **404** (no se revela que existe). Con admin, superadmin o support puedes consultar cualquier id.", paramExamples: { id: 3 }, method: "get", path: "/users/{id}", tag: "Usuarios", params: idParam,
  summary: "Consultar un usuario", owner: "El propio usuario, o superadmin/admin/support. Usuario ajeno → 404.",
  errors: [404],
  audit: { engine: "postgresql", resource: "tb_users", operation: "READ" },
  handler: async (ctx) => {
    assertSelfOr(ctx, ctx.params.id, ["superadmin", "admin", "support"]);
    const u = await one(`SELECT ${USER_COLS} ${FROM} WHERE u.id = $1`, [ctx.params.id]);
    if (!u) throw notFound("Usuario no encontrado");
    ctx.readSql("tb_users", "Consulta de usuario", u.id);
    return u;
  }
});

route({
  howto: "1. Ejecuta **POST /auth/login** con una cuenta **de cualquier rol** y copia el valor de `token` (sin comillas).\n2. Pulsa **Authorize** (arriba), pega el token y pulsa *Authorize* → *Close*.\n3. En `id` pon **tu propio id** y en el cuerpo los campos a cambiar, por ejemplo `{ \"phone\": \"7641112233\" }` → *Execute* → **200**.\n4. Si agregas `\"role\"` al cuerpo → **422** (el rol no se cambia aquí). Con el id de otro usuario (sin ser admin) → **404**.", method: "patch", path: "/users/{id}", tag: "Usuarios", params: idParam,
  summary: "Actualizar perfil (campos permitidos)",
  description: "El propio usuario cambia nickname, datos personales y contraseña (con current_password). admin/superadmin además cambian status. El rol NO se cambia aquí (ver PATCH /users/{id}/role): si se envía role → 422.",
  owner: "El propio usuario o admin/superadmin (admin no toca cuentas admin/superadmin).",
  body: z.object({
    nickname: z.string().min(3).max(100).optional(),
    email: z.email().max(80).optional(),
    password: z.string().min(8).max(72).optional(),
    current_password: z.string().max(72).optional(),
    status: z.boolean().optional(),
    ...personFields
  }).strict().meta({ examples: [{ nickname: "brenda_compras", phone: "7641112233" }] }),
  errors: [404, 409],
  audit: { engine: "postgresql", resource: "tb_users", operation: "UPDATE" },
  handler: async (ctx) => {
    const id = ctx.params.id, b = ctx.body;
    assertSelfOr(ctx, id, ADMINS);
    const target = await one("SELECT id, role, password FROM tb_users WHERE id = $1", [id]);
    if (!target) throw notFound("Usuario no encontrado");
    const self = ctx.user.id === id;
    if (!self) assertCanManage(ctx, target);
    if (b.status !== undefined && !isAdmin(ctx)) throw forbidden("Solo admin/superadmin cambian el estado de una cuenta");
    if (b.status === false && self) throw unprocessable("No puedes desactivar tu propia cuenta");
    if (b.password) {
      if (self && !(await checkPassword(b.current_password || "", target.password)))
        throw unprocessable("current_password es obligatoria y debe ser correcta para cambiar la contraseña");
      b.password = await hashPassword(b.password);
    }
    const userSet = setClause(b, ["nickname", "email", "password", "status"]);
    const personSet = setClause(b, PERSON_COLS);
    if (!userSet.cols.length && !personSet.cols.length) throw unprocessable("No enviaste campos para actualizar");
    await ctx.tx(async (c) => {
      if (userSet.cols.length)
        await c.query(`UPDATE tb_users SET ${userSet.sql}, last_update = now() WHERE id = $${userSet.cols.length + 1}`, [...userSet.values, id]);
      if (personSet.cols.length) {
        const r = await c.query(`UPDATE tb_people SET ${personSet.sql}, last_update = now() WHERE user_id = $${personSet.cols.length + 1}`, [...personSet.values, id]);
        if (!r.rowCount) throw unprocessable("El usuario no tiene registro en tb_people; envía given_names y family_names al crearlo");
      }
    });
    return one(`SELECT ${USER_COLS} ${FROM} WHERE u.id = $1`, [id]);
  }
});

route({
  howto: "1. Ejecuta **POST /auth/login** con una cuenta **admin** o **superadmin** y copia el valor de `token` (sin comillas).\n2. Pulsa **Authorize** (arriba), pega el token y pulsa *Authorize* → *Close*.\n3. En `id` pon el id del usuario que creaste con POST /users y en el cuerpo `{ \"role\": \"buyer\" }` → *Execute* → **200**.\n4. admin no puede asignar admin/superadmin ni modificar a un superadmin → **403**. Con common o buyer → **403**.", method: "patch", path: "/users/{id}/role", tag: "Usuarios", params: idParam, roles: ADMINS,
  summary: "Cambiar el rol de un usuario (gestión de roles)",
  description: "superadmin asigna cualquier rol. admin solo seller/buyer/support/common y no modifica admin/superadmin. Nadie cambia su propio rol. El JWT anterior del usuario deja de servir.",
  body: z.object({ role: z.enum(ROLES) }).strict().meta({ examples: [{ role: "seller" }] }),
  errors: [404],
  audit: { engine: "postgresql", resource: "tb_users", operation: "UPDATE" },
  handler: async (ctx) => {
    const id = ctx.params.id;
    if (ctx.user.id === id) throw forbidden("No puedes cambiar tu propio rol");
    const target = await one("SELECT id, role FROM tb_users WHERE id = $1", [id]);
    if (!target) throw notFound("Usuario no encontrado");
    assertCanManage(ctx, target);
    if (!GRANTABLE[ctx.role].includes(ctx.body.role)) throw forbidden(`${ctx.role} no puede asignar el rol ${ctx.body.role}`);
    return ctx.tx(async (c) => (await c.query(
      "UPDATE tb_users SET role = $1, last_update = now() WHERE id = $2 RETURNING id, email, role, status", [ctx.body.role, id])).rows[0]);
  }
});

route({
  howto: "1. Ejecuta **POST /auth/login** con una cuenta **admin** o **superadmin** y copia el valor de `token` (sin comillas).\n2. Pulsa **Authorize** (arriba), pega el token y pulsa *Authorize* → *Close*.\n3. En `id` pon el id del usuario de prueba que creaste con POST /users → *Execute* → **200** con `status: false` (baja lógica).\n4. No des de baja las cuentas `@prueba.utxj`: las usan las demás pruebas. Con support → **403**.", method: "delete", path: "/users/{id}", tag: "Usuarios", params: idParam, roles: ADMINS,
  summary: "Baja lógica de usuario (status = false)",
  description: "No se borra la fila: pedidos, pagos y bitácoras conservan la referencia. admin no da de baja admin/superadmin.",
  errors: [404],
  audit: { engine: "postgresql", resource: "tb_users", operation: "DELETE" },
  handler: async (ctx) => {
    const id = ctx.params.id;
    if (ctx.user.id === id) throw forbidden("No puedes darte de baja a ti mismo");
    const target = await one("SELECT id, role, status FROM tb_users WHERE id = $1", [id]);
    if (!target) throw notFound("Usuario no encontrado");
    assertCanManage(ctx, target);
    const r = await ctx.tx(async (c) => (await c.query(
      "UPDATE tb_users SET status = false, last_update = now() WHERE id = $1 RETURNING id, email, role, status", [id])).rows[0]);
    return { ...r, message: "Usuario desactivado (baja lógica)" };
  }
});
