// Auth: login, registro público y perfil del token
import { route } from "../lib/registry.js";
import { z } from "../lib/common.js";
import { one } from "../lib/db.js";
import { signToken, checkPassword, hashPassword } from "../lib/auth.js";
import { auditSql } from "../lib/audit.js";
import { HttpError, conflict } from "../lib/errors.js";
import { ANON } from "../config.js";

const password = z.string().min(8, "Mínimo 8 caracteres").max(72, "Máximo 72 caracteres (límite de bcrypt)")
  .regex(/[A-Za-z]/, "Debe incluir letras").regex(/[0-9]/, "Debe incluir números");

route({
  method: "post", path: "/auth/login", tag: "Auth", auth: "public",
  summary: "Iniciar sesión y obtener un JWT",
  description: "Verifica correo y contraseña (bcrypt) contra tb_users. El JWT incluye sub, role, iat, exp, iss y jti.",
  body: z.object({
    email: z.email().max(80),
    password: z.string().min(1).max(72)
  }).strict().meta({ examples: [{ email: "buyer@prueba.utxj", password: "********" }] }),
  example: { token: "eyJhbGciOi...", token_type: "Bearer", expires_in: "2h", user: { id: 10237, email: "buyer@prueba.utxj", role: "buyer" } },
  audit: { engine: "postgresql", resource: "tb_users", operation: "AUTH" },
  handler: async (ctx) => {
    const { email, password: pwd } = ctx.body;
    const u = await one("SELECT id, email, nickname, password, role, status FROM tb_users WHERE lower(email) = lower($1)", [email]);
    const ok = u && u.status && (await checkPassword(pwd, u.password));
    if (!ok) {
      // Evento AUTH DENIED sin secretos (no se guarda la contraseña ni si el correo existe)
      await auditSql(ctx, { event_type: "access", operation: "AUTH", resource: "tb_users", record_id: u?.id, actor_id: null,
        actor_role: ANON, outcome: "DENIED", http_status: 401,
        description: `Login fallido para ${email.replace(/(.{2}).*(@.*)/, "$1***$2")}${u && !u.status ? " (cuenta inactiva)" : ""}` });
      ctx.accessAudited = true;
      throw new HttpError(401, "INVALID_CREDENTIALS", "Correo o contraseña incorrectos");
    }
    await ctx.tx((c) => c.query("UPDATE tb_users SET last_login = now() WHERE id = $1", [u.id]));
    ctx.user = { id: u.id, role: u.role };
    ctx.role = u.role;
    await auditSql(ctx, { event_type: "access", operation: "AUTH", resource: "tb_users", record_id: u.id, outcome: "SUCCESS",
      http_status: 200, description: `Login correcto (${u.role})` });
    return { token: signToken(u), token_type: "Bearer", expires_in: process.env.JWT_EXPIRES || "2h",
      user: { id: u.id, email: u.email, nickname: u.nickname, role: u.role } };
  }
});

route({
  method: "post", path: "/auth/register", tag: "Auth", auth: "public", success: 201,
  summary: "Registro público de cuenta (siempre rol buyer)",
  description: "El rol NO se acepta en el cuerpo: cualquier campo extra (como role) se rechaza con 422. Crea tb_users + tb_people.",
  body: z.object({
    email: z.email().max(80),
    nickname: z.string().min(3).max(100).regex(/^[\w.\-]+$/, "Solo letras, números, punto, guion y guion bajo"),
    password,
    given_names: z.string().min(2).max(150),
    family_names: z.string().min(2).max(150),
    phone: z.string().regex(/^\+?[0-9]{10,15}$/).optional(),
    birth_date: z.iso.date().optional()
  }).strict().meta({ examples: [{ email: "nuevo.cliente@correo.test", nickname: "nuevo_cliente", password: "Cliente2026", given_names: "Ana", family_names: "López Ruiz", phone: "7641234567" }] }),
  errors: [409],
  example: { id: 10241, email: "nuevo.cliente@correo.test", nickname: "nuevo_cliente", role: "buyer" },
  audit: { engine: "postgresql", resource: "tb_users", operation: "CREATE" },
  handler: async (ctx) => {
    const b = ctx.body;
    const hash = await hashPassword(b.password);
    const user = await ctx.tx(async (c) => {
      const dup = await c.query("SELECT 1 FROM tb_users WHERE lower(email) = lower($1) OR nickname = $2", [b.email, b.nickname]);
      if (dup.rowCount) throw conflict("El correo o el nickname ya están registrados");
      const u = (await c.query(
        `INSERT INTO tb_users (email, nickname, password, role) VALUES ($1, $2, $3, 'buyer')
         RETURNING id, email, nickname, role, creation_date`, [b.email, b.nickname, hash])).rows[0];
      await c.query(
        `INSERT INTO tb_people (user_id, given_names, family_names, phone, birth_date, country_code) VALUES ($1,$2,$3,$4,$5,'MX')`,
        [u.id, b.given_names, b.family_names, b.phone ?? null, b.birth_date ?? null]);
      return u;
    });
    return user;
  }
});

route({
  method: "get", path: "/auth/me", tag: "Auth",
  summary: "Datos del usuario del token",
  example: { id: 10237, email: "buyer@prueba.utxj", nickname: "prueba_buyer", role: "buyer", token_expires_at: "2026-12-05T22:00:00.000Z" },
  audit: { engine: "postgresql", resource: "tb_users", operation: "READ" },
  handler: async (ctx) => ({ ...ctx.user, token_issued_at: new Date(ctx.claims.iat * 1000).toISOString(),
    token_expires_at: new Date(ctx.claims.exp * 1000).toISOString() })
});
