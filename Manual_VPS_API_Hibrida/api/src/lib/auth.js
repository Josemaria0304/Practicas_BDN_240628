// Autenticación JWT propia (HS256) contra tb_users, con hash bcrypt.
// El actor y el rol SIEMPRE salen del token verificado y de la base, nunca del cuerpo de la petición.
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { config, ANON } from "../config.js";
import { one } from "./db.js";
import { unauthorized } from "./errors.js";

export const hashPassword = (plain) => bcrypt.hash(plain, config.bcryptCost);
export const checkPassword = (plain, hash) => bcrypt.compare(plain, hash || "");

export function signToken(user) {
  return jwt.sign({ sub: String(user.id), role: user.role }, config.jwtSecret, {
    algorithm: "HS256",
    expiresIn: config.jwtExpires,
    issuer: config.jwtIssuer,
    jwtid: randomUUID()
  });
}

/**
 * Lee el encabezado Authorization. Devuelve { user, role } o lanza 401.
 * Se vuelve a consultar el usuario en cada petición: si se desactivó o le cambiaron el rol,
 * el token anterior deja de servir aunque no haya expirado.
 */
export async function authenticate(req, { optional }) {
  const h = req.headers.authorization || "";
  if (!h) {
    if (optional) return { user: null, role: ANON };
    throw unauthorized("Falta el encabezado Authorization: Bearer <token>");
  }
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) throw unauthorized("Formato de Authorization inválido; usa Bearer <token>");
  let claims;
  try {
    claims = jwt.verify(m[1], config.jwtSecret, { algorithms: ["HS256"], issuer: config.jwtIssuer });
  } catch (e) {
    throw unauthorized(e.name === "TokenExpiredError" ? "El JWT expiró; inicia sesión de nuevo" : "JWT inválido o alterado");
  }
  const id = Number(claims.sub);
  if (!Number.isInteger(id) || !claims.role) throw unauthorized("JWT sin claims sub/rol válidos");
  const u = await one("SELECT id, email, nickname, role, status FROM tb_users WHERE id = $1", [id]);
  if (!u) throw unauthorized("La cuenta del token ya no existe");
  if (!u.status) throw unauthorized("La cuenta está inactiva");
  if (u.role !== claims.role) throw unauthorized("Tu rol cambió; inicia sesión de nuevo para obtener un token actualizado");
  return { user: { id: u.id, email: u.email, nickname: u.nickname, role: u.role }, role: u.role, claims };
}
