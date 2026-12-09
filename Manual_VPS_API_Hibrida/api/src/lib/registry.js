// Registro de rutas: una sola definición por endpoint produce
//   1) el manejador de Express (JWT, RBAC, validación Zod, errores, auditoría) y
//   2) su documentación OpenAPI (parámetros, cuerpo, roles, códigos y ejemplos).
// Así Swagger no puede quedar desactualizado respecto al código.
import { z } from "zod/v4";
import { authenticate } from "./auth.js";
import { tx } from "./db.js";
import { auditSql, auditMongo } from "./audit.js";
import { HttpError, forbidden, toHttpError } from "./errors.js";
import { ANON } from "../config.js";

export const routes = [];

/**
 * def = {
 *   method, path ("/users/{id}"), tag, summary, description,
 *   auth: "public" | "optional" | "required" (default required),
 *   roles: [...]               roles permitidos (not_registered = visitante sin token)
 *   owner: "texto"             regla de propiedad (solo documentación; se aplica en el handler)
 *   params, query, body:       esquemas Zod
 *   success: 200|201|202|204, example: {...}   respuesta documentada
 *   errors: [404, 409, ...]    códigos extra documentados
 *   audit: { engine: "postgresql"|"mongodb"|"hybrid"|"api", resource, operation }
 *   handler: async (ctx) => body | { status, body, outcome }
 * }
 */
export function route(def) {
  routes.push({ auth: "required", success: 200, errors: [], ...def });
}

const METHOD_OP = { get: "READ", post: "CREATE", put: "UPDATE", patch: "UPDATE", delete: "DELETE" };

function zodIssues(err) {
  return err.issues.map((i) => ({ field: i.path.join(".") || "(raíz)", code: i.code, message: i.message }));
}

function parse(schema, data, where) {
  if (!schema) return {};
  const r = schema.safeParse(data ?? {});
  if (r.success) return r.data;
  const status = where === "params" ? 400 : 422;
  throw new HttpError(status, status === 400 ? "BAD_REQUEST" : "VALIDATION_ERROR",
    where === "params" ? "Parámetro de ruta inválido" : `Datos inválidos en ${where === "query" ? "la consulta" : "el cuerpo"}`,
    zodIssues(r.error));
}

export function mount(app) {
  for (const def of routes) {
    const expressPath = "/api/v1" + def.path.replace(/\{(\w+)\}/g, ":$1");
    app[def.method](expressPath, async (req, res) => {
      const ctx = req.ctx;
      ctx.def = def;
      ctx.endpoint = "/api/v1" + def.path;
      const auditCfg = def.audit || { engine: "api", resource: def.tag, operation: METHOD_OP[def.method] };
      let status = 500, outcome = "ERROR", message = "";
      try {
        if (def.auth === "public") Object.assign(ctx, { user: null, role: ANON });
        else Object.assign(ctx, await authenticate(req, { optional: def.auth === "optional" }));

        if (def.roles && !def.roles.includes(ctx.role))
          throw forbidden(`El rol ${ctx.role} no puede usar ${def.method.toUpperCase()} ${def.path}. Permitido para: ${def.roles.join(", ")}`);

        ctx.params = parse(def.params, req.params, "params");
        ctx.query = parse(def.query, req.query, "query");
        ctx.body = parse(def.body, req.body, "body");
        ctx.headers = def.headers
          ? parse(def.headers, Object.fromEntries(Object.keys(def.headers.shape).map((k) => [k, req.headers[k]]).filter(([, v]) => v !== undefined)), "params")
          : {};

        const out = await def.handler(ctx);
        const wrapped = out && typeof out === "object" && "body" in out && "status" in out;
        status = wrapped ? out.status : def.success;
        outcome = (wrapped && out.outcome) || (status === 202 ? "PENDING" : "SUCCESS");
        message = (wrapped && out.message) || "";
        res.setHeader("X-Request-Id", ctx.requestId);
        if (status === 204) res.status(204).end();
        else res.status(status).json(wrapped ? out.body : out);
      } catch (e) {
        const he = toHttpError(e);
        if (he.status >= 500 && !(e instanceof HttpError)) console.error(`[${ctx.requestId}]`, e);
        status = he.status;
        outcome = status === 401 || status === 403 ? "DENIED" : "ERROR";
        message = he.message;
        res.setHeader("X-Request-Id", ctx.requestId);
        res.status(status).json({ error: he.code, message: he.message, details: he.details ?? undefined, request_id: ctx.requestId });
        // Evento de acceso fallido en la bitácora del motor del recurso SQL
        if (["postgresql", "hybrid"].includes(auditCfg.engine) && status !== 503 && !ctx.accessAudited) {
          auditSql(ctx, { event_type: "access", resource: auditCfg.resource, operation: auditCfg.operation || METHOD_OP[def.method],
            record_id: req.params?.id, outcome, http_status: status, description: `${def.method.toUpperCase()} ${def.path}: ${he.message}` });
        }
      }
      // Evento de solicitud (siempre), en col_logs como bitácora de la API
      auditMongo(ctx, {
        event_type: "request", engine: "api", resource: auditCfg.resource, operation: auditCfg.operation || METHOD_OP[def.method],
        record_id: req.params?.id ?? req.params?.oid ?? req.params?.pid ?? req.params?.uid, outcome, http_status: status,
        duration_ms: Date.now() - ctx.start,
        description: `${def.method.toUpperCase()} ${ctx.endpoint} → ${status}${message ? ": " + message : ""}`
      });
    });
  }
}

/** Ayudas que reciben los handlers dentro de ctx. */
export function contextHelpers(ctx) {
  ctx.tx = (fn) => tx(ctx, fn);
  /** Evento de lectura en tb_logs (los triggers solo registran escrituras). */
  ctx.readSql = (resource, description, record_id) =>
    auditSql(ctx, { event_type: "access", operation: "READ", resource, record_id, outcome: "SUCCESS", http_status: 200, description });
  /** Evento de MongoDB (lecturas o cambios con before/after). */
  ctx.logMongo = (e) => auditMongo(ctx, { event_type: e.operation === "READ" ? "access" : "data", ...e });
  ctx.is = (...roles) => roles.includes(ctx.role);
  return ctx;
}

// ---------------- OpenAPI ----------------
const ERR_TEXT = {
  400: "Solicitud mal formada (JSON o parámetro de ruta inválido)",
  401: "Falta el JWT, es inválido, expiró o la cuenta está inactiva",
  403: "El rol autenticado no tiene permiso",
  404: "No existe o no pertenece al usuario (se oculta como 404)",
  409: "Conflicto: duplicado o estado incompatible",
  422: "Validación fallida (campos, tipos, rangos o campos no permitidos)",
  503: "PostgreSQL o MongoDB no disponible"
};

function jsonSchema(schema, io = "input") {
  const s = z.toJSONSchema(schema, { io, unrepresentable: "any" });
  delete s.$schema;
  return s;
}

function paramList(schema, location) {
  if (!schema) return [];
  const s = jsonSchema(schema);
  return Object.entries(s.properties || {}).map(([name, p]) => ({
    name, in: location, required: location === "path" || (s.required || []).includes(name),
    description: p.description, schema: { ...p, description: undefined }
  }));
}

export function buildOpenApi({ title, version, description, serverUrl, tags }) {
  const paths = {};
  for (const d of routes) {
    const roles = d.roles ? d.roles.join(", ") : (d.auth === "public" ? "público (incluye not_registered)" : "cualquier usuario autenticado");
    const op = {
      tags: [d.tag],
      summary: d.summary,
      description: [d.description, `**Roles:** ${roles}`, d.owner ? `**Propiedad:** ${d.owner}` : null,
        d.audit ? `**Auditoría:** ${d.audit.engine} · ${d.audit.resource}` : null,
        d.howto ? `**Cómo probar:**\n\n${d.howto}` : null].filter(Boolean).join("\n\n"),
      operationId: `${d.method}_${d.path.replace(/[{}]/g, "").replace(/[^a-zA-Z0-9]+/g, "_")}`,
      parameters: [...paramList(d.params, "path"), ...paramList(d.query, "query"), ...paramList(d.headers, "header").map((p) => ({ ...p, required: false }))]
        .map((p) => (d.paramExamples && d.paramExamples[p.name] !== undefined ? { ...p, example: d.paramExamples[p.name] } : p)),
      responses: {}
    };
    if (d.auth === "required") op.security = [{ bearerAuth: [] }];
    else if (d.auth === "optional") op.security = [{}, { bearerAuth: [] }];
    else op.security = [];
    if (d.body) {
      const bs = jsonSchema(d.body);
      op.requestBody = { required: true, content: { "application/json": { schema: bs, ...(bs.examples ? { example: bs.examples[0] } : {}) } } };
    }
    const okText = { 200: "Correcto", 201: "Creado", 202: "Aceptado con trabajo pendiente", 204: "Sin contenido" }[d.success] || "Correcto";
    op.responses[d.success] = d.success === 204 ? { description: okText }
      : { description: okText, content: { "application/json": { schema: { type: "object" }, ...(d.example ? { example: d.example } : {}) } } };
    if (d.alsoSuccess) for (const [code, text] of Object.entries(d.alsoSuccess)) op.responses[code] = { description: text };
    const errs = new Set([d.body || d.query ? 422 : null, d.params ? 400 : null, ...(d.errors || []), 503].filter(Boolean));
    if (d.auth === "required") { errs.add(401); if (d.roles) errs.add(403); }
    if (d.auth === "optional") errs.add(401);
    const ERR_EX = {
      400: ["BAD_REQUEST", "Parámetro de ruta inválido"], 401: ["UNAUTHORIZED", "Falta el token o es inválido"],
      403: ["FORBIDDEN", "El rol no tiene permiso para esta operación"], 404: ["NOT_FOUND", "El recurso no existe o no es tuyo"],
      409: ["CONFLICT", "Registro duplicado o transición de estado no permitida"], 422: ["VALIDATION_ERROR", "Datos inválidos en el cuerpo"],
      503: ["DEPENDENCY_UNAVAILABLE", "PostgreSQL o MongoDB no disponible"] };
    for (const c of [...errs].sort()) {
      const [code, msg] = ERR_EX[c] || ["INTERNAL_ERROR", "Error"];
      op.responses[c] = { description: ERR_TEXT[c] || "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" },
        example: { error: code, message: msg, request_id: "3fa85f64-5717-4562-b3fc-2c963f66afa6" } } } };
    }
    op["x-roles"] = d.roles || (d.auth === "public" ? ["public"] : ["authenticated"]);
    (paths[d.path] ||= {})[d.method] = op;
  }
  return {
    openapi: "3.1.0",
    info: { title, version, description },
    servers: [{ url: serverUrl + "/api/v1", description: "VPS (producción)" }],
    tags,
    paths,
    components: {
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "Obtén el token con POST /auth/login y pégalo en Authorize (sin la palabra Bearer)." } },
      schemas: {
        Error: {
          type: "object",
          properties: { error: { type: "string", enum: ["BAD_REQUEST", "UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "VALIDATION_ERROR", "DEPENDENCY_UNAVAILABLE", "INTERNAL_ERROR"] }, message: { type: "string" }, details: {}, request_id: { type: "string", format: "uuid" } },
          required: ["error", "message", "request_id"]
        }
      }
    }
  };
}
