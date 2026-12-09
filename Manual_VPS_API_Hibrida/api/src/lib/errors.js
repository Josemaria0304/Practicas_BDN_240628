// Errores HTTP y traducción de errores de PostgreSQL / MongoDB a códigos de la API.
// Nunca se envía el stack trace al cliente.

export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (msg, d) => new HttpError(400, "BAD_REQUEST", msg, d);
export const unauthorized = (msg = "Se requiere un JWT válido") => new HttpError(401, "UNAUTHORIZED", msg);
export const forbidden = (msg = "Tu rol no tiene permiso para esta operación") => new HttpError(403, "FORBIDDEN", msg);
export const notFound = (msg = "Recurso no encontrado") => new HttpError(404, "NOT_FOUND", msg);
export const conflict = (msg, d) => new HttpError(409, "CONFLICT", msg, d);
export const unprocessable = (msg, d) => new HttpError(422, "VALIDATION_ERROR", msg, d);
export const unavailable = (msg) => new HttpError(503, "DEPENDENCY_UNAVAILABLE", msg);

const PG_DOWN = new Set(["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "57P01", "57P03", "08001", "08006", "53300"]);

export function toHttpError(e) {
  if (e instanceof HttpError) return e;
  const code = e?.code;
  const isMongo = String(e?.name || "").startsWith("Mongo");
  // MongoDB
  if (isMongo) {
    if (code === 121) return unprocessable("El documento no cumple el JSON Schema de la colección", e.errInfo?.details);
    if (code === 11000) return conflict("Documento duplicado", e.keyValue);
    if (code === 13) return forbidden("La cuenta técnica de MongoDB no tiene privilegio para esta operación");
    if (/ServerSelection|Network|NotConnected|Topology|PoolCleared/.test(e.name)) return unavailable("MongoDB no está disponible");
    return new HttpError(500, "INTERNAL_ERROR", "Error interno del servidor");
  }
  // PostgreSQL
  if (code === "23505") return conflict("Ya existe un registro con esos datos", { constraint: e.constraint });
  if (code === "23503") return unprocessable("La referencia no existe o el registro está en uso", { constraint: e.constraint });
  if (code === "23514") return unprocessable("El dato no cumple una regla de la tabla", { constraint: e.constraint });
  if (code === "23502") return unprocessable("Falta un campo obligatorio", { column: e.column });
  if (code === "22P02" || code === "22003" || code === "22001") return unprocessable("Tipo o longitud de dato inválida");
  if (code === "42501") return forbidden("La cuenta técnica no tiene privilegio para esta operación");
  if (PG_DOWN.has(code) || /Connection terminated|connect ECONNREFUSED|timeout exceeded when trying to connect/i.test(e?.message || ""))
    return unavailable("PostgreSQL no está disponible");
  return new HttpError(500, "INTERNAL_ERROR", "Error interno del servidor");
}
