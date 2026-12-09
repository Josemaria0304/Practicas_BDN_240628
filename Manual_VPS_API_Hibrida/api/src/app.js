// Aplicación Express: contexto por petición, rutas registradas, Swagger UI y manejo de errores.
import express from "express";
import swaggerUi from "swagger-ui-express";
import { randomUUID } from "node:crypto";
import { config } from "./config.js";
import { routes, mount, contextHelpers, buildOpenApi } from "./lib/registry.js";
import { health } from "./routes/hybrid.js";
import "./routes/auth.js";
import "./routes/users.js";
import "./routes/customer.js";
import "./routes/catalog.js";
import "./routes/orders.js";
import "./routes/nosql.js";
import "./routes/simulation.js";
import "./routes/logs.js";

const TAGS = [
  ["Auth", "Login JWT, registro público y perfil del token"],
  ["Usuarios", "tb_users, tb_people, tb_user_addresses, tbd_address_components · Antes de probar: POST /auth/login → copia el token → Authorize"],
  ["Catálogo", "tb_products, tbc_categories, tbd_products_categories, tbd_users_offer_products"],
  ["Carrito y deseos", "tb_carts, tbd_carts_items, tbd_users_wishlist_proudcts"],
  ["Pedidos", "tbb_orders, tbd_order_details, tb_shipments (incluye operaciones híbridas)"],
  ["Pagos", "tbd_payments, tb_payment_transactions, tbc_payment_methods, tbc_payment_methods_types, tbd_user_payment_methods"],
  ["Postventa", "tb_cancellations, tb_returns, tb_refunds"],
  ["Vendedores", "tb_seller_orders, tbd_order_items"],
  ["NoSQL · Domicilios", "col_users_adress"],
  ["NoSQL · Reseñas", "col_products_reviews"],
  ["NoSQL · Seguimiento", "col_shipment_tracking"],
  ["Integración híbrida", "Operaciones PostgreSQL + MongoDB, reconciliación y consistencia"],
  ["Simulación", "Generación masiva de datos sintéticos (superadmin)"],
  ["Auditoría", "tb_logs y col_logs: consulta, correlación y estadísticas (solo lectura)"]
].map(([name, description]) => ({ name, description }));

export function openApiDoc() {
  return buildOpenApi({
    title: "API híbrida E-Commerce · UTXJ",
    version: config.version,
    description: [
      "API REST que integra **PostgreSQL** (db_test_u2, 25 tablas) y **MongoDB** (db_ecommerce_nosql, 3 colecciones funcionales) del E-Commerce.",
      "**Cómo probar:** 1) POST /auth/login con una identidad de prueba · 2) copia el token · 3) botón **Authorize** · 4) ejecuta los endpoints.",
      "**Roles:** superadmin, admin, seller, buyer, support, common (con JWT) y not_registered (sin token).",
      "**Auditoría:** cada respuesta trae el encabezado X-Request-Id; búscalo en GET /logs/requests/{requestId}.",
      "**Errores:** 400/422 datos inválidos · 401 sin JWT o JWT inválido · 403 rol sin permiso · 404 inexistente o ajeno · 409 conflicto · 503 motor no disponible."
    ].join("\n\n"),
    serverUrl: config.publicBaseUrl,
    tags: TAGS
  });
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);     // la IP real solo se toma de X-Forwarded-For del proxy configurado

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "200kb" }));

  // Contexto de la petición: request_id generado por el servidor, IP validada, hora de inicio
  app.use((req, res, next) => {
    req.ctx = contextHelpers({
      requestId: randomUUID(),
      ip: (req.ip || "").replace(/^::ffff:/, ""),
      method: req.method,
      endpoint: req.path,
      start: Date.now(),
      source: "api"
    });
    next();
  });

  // Salud sin secretos (no se audita para no llenar la bitácora con los healthchecks)
  app.get(["/health", "/api/v1/health"], async (req, res) => {
    const h = await health();
    res.status(h.status === "ok" ? 200 : 503).json(h);
  });

  const doc = openApiDoc();
  app.get(["/openapi.json", "/api/v1/openapi.json"], (req, res) => res.json(doc));
  app.use("/docs", swaggerUi.serve, swaggerUi.setup(doc, {
    customSiteTitle: "API híbrida E-Commerce · Swagger",
    swaggerOptions: { persistAuthorization: true, displayRequestDuration: true, docExpansion: "none", filter: true, tryItOutEnabled: true }
  }));
  app.get("/", (req, res) => res.redirect("/docs"));

  mount(app);

  app.use("/api", (req, res) => res.status(404).json({ error: "NOT_FOUND", message: `No existe ${req.method} ${req.originalUrl}. Consulta /docs`, request_id: req.ctx?.requestId }));
  // JSON mal formado u otros errores de Express: sin stack trace
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const bad = err?.type === "entity.parse.failed" || err?.type === "entity.too.large";
    if (!bad) console.error(err);
    res.status(bad ? (err.type === "entity.too.large" ? 413 : 400) : 500).json({
      error: bad ? "BAD_REQUEST" : "INTERNAL_ERROR",
      message: bad ? (err.type === "entity.too.large" ? "Cuerpo demasiado grande" : "El cuerpo no es un JSON válido") : "Error interno del servidor",
      request_id: req.ctx?.requestId
    });
  });
  return app;
}

export { routes };
