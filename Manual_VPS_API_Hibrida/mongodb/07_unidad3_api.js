// 07_unidad3_api.js · Unidad 3
// Ajustes de MongoDB para la API REST híbrida (se puede repetir):
//   1. col_logs: acepta el formato nuevo de auditoría correlacionada (request_id, actor_id, engine,
//      outcome, before/after...) sin invalidar los registros de la Unidad 2.
//   2. Campos opcionales de correlación (job_id, request_id) en las 3 colecciones funcionales.
//   3. Índices de la bitácora para los filtros de GET /api/v1/logs/nosql.
//   4. col_simulation_jobs: estado de los trabajos de simulación masiva.
//   5. Rol api_service y cuenta técnica api_rest de mínimo privilegio (no borra ni edita col_logs).
//   6. Corrige el permiso pendiente de la Unidad 2: buyer puede leer las vistas públicas.
//   7. vw_logs_denied reconoce los dos formatos de bitácora.
//
// Ejecutar (la contraseña viene del .env):
//   docker exec -e API_MONGO_PASSWORD="$API_MONGO_PASSWORD" u2_mongo_240628 mongosh \
//     -u "$MONGO_ROOT_USER" -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin "$MONGO_DB" \
//     --quiet --file /docker-entrypoint-initdb.d/07_unidad3_api.js

const DB = db.getName();
const A = "col_users_adress", R = "col_products_reviews", S = "col_shipment_tracking", L = "col_logs", J = "col_simulation_jobs";

// ---------- 1. col_logs con dos formatos ----------
const legacyLog = {
  bsonType: "object",
  required: ["fecha", "operacion", "usuario", "rol", "ip", "coleccion", "descripcion", "estado"],
  properties: {
    fecha: { bsonType: "date" },
    operacion: { enum: ["CREATE", "READ", "UPDATE", "DELETE", "ADMIN"] },
    estado: { enum: ["exitoso", "denegado", "error"] }
  }
};
const newLog = {
  bsonType: "object",
  required: ["event_id", "occurred_at", "event_type", "engine", "operation", "outcome", "source", "description"],
  properties: {
    event_id: { bsonType: "string", minLength: 8 },
    request_id: { bsonType: ["string", "null"] },
    job_id: { bsonType: ["string", "null"] },
    event_type: { enum: ["request", "data", "access"] },
    actor_id: { bsonType: ["number", "null"] },
    actor_role: { bsonType: ["string", "null"] },
    db_user: { bsonType: ["string", "null"] },
    occurred_at: { bsonType: "date" },
    ip: { bsonType: ["string", "null"] },
    engine: { enum: ["mongodb", "api", "graphql", "postgresql"] },
    resource: { bsonType: ["string", "null"] },
    record_id: { bsonType: ["string", "null"] },
    operation: { enum: ["CREATE", "READ", "UPDATE", "DELETE", "AUTH", "ADMIN", "SIMULATION"] },
    method: { bsonType: ["string", "null"] },
    endpoint: { bsonType: ["string", "null"] },
    before: { bsonType: ["object", "null"] },
    after: { bsonType: ["object", "null"] },
    outcome: { enum: ["SUCCESS", "DENIED", "ERROR", "PENDING"] },
    http_status: { bsonType: ["number", "null"] },
    description: { bsonType: "string", maxLength: 1000 },
    source: { enum: ["api", "graphql", "simulation", "mongosh", "reconciliation"] },
    duration_ms: { bsonType: ["number", "null"] }
  }
};
db.runCommand({
  collMod: L,
  validator: { $jsonSchema: { title: "Bitácora (Unidad 2 y Unidad 3)", anyOf: [legacyLog, newLog] } },
  validationLevel: "strict", validationAction: "error"
});
print("col_logs: schema con formato Unidad 2 + formato Unidad 3");

// ---------- 2. Campos de correlación en las colecciones funcionales ----------
function addProps(coll, props) {
  const info = db.getCollectionInfos({ name: coll })[0];
  const schema = info.options.validator.$jsonSchema;
  Object.assign(schema.properties, props);
  db.runCommand({ collMod: coll, validator: { $jsonSchema: schema }, validationLevel: "strict", validationAction: "error" });
  print(coll + ": campos agregados " + Object.keys(props).join(", "));
}
const corr = {
  job_id: { bsonType: ["string", "null"], description: "Lote de simulación que creó el documento" },
  request_id: { bsonType: ["string", "null"], description: "Solicitud de la API que creó o modificó el documento" },
  updated_at: { bsonType: ["date", "null"] }
};
addProps(A, corr);
addProps(R, Object.assign({}, corr, { order_id: { bsonType: ["number", "null"], description: "tbb_orders.id que respalda la compra verificada" } }));
addProps(S, Object.assign({}, corr, {
  package_no: { bsonType: ["number", "null"], minimum: 1 },
  products: { bsonType: ["array", "null"], items: { bsonType: "number" } }
}));

// ---------- 3. Índices ----------
const idx = (c, keys, opts) => { db.getCollection(c).createIndex(keys, opts); print(c + " -> " + opts.name); };
idx(L, { occurred_at: -1, event_id: -1 }, { name: "ix_logs_occurred", partialFilterExpression: { occurred_at: { $exists: true } } });
idx(L, { request_id: 1 }, { name: "ix_logs_request", partialFilterExpression: { request_id: { $type: "string" } } });
idx(L, { job_id: 1 }, { name: "ix_logs_job", partialFilterExpression: { job_id: { $type: "string" } } });
idx(L, { actor_id: 1, occurred_at: -1 }, { name: "ix_logs_actor_occurred", partialFilterExpression: { occurred_at: { $exists: true } } });
idx(L, { actor_role: 1, operation: 1, occurred_at: -1 }, { name: "ix_logs_role_op_occurred", partialFilterExpression: { occurred_at: { $exists: true } } });
idx(L, { outcome: 1, occurred_at: -1 }, { name: "ix_logs_outcome_occurred", partialFilterExpression: { occurred_at: { $exists: true } } });
idx(L, { event_id: 1 }, { name: "ux_logs_event_id", unique: true, partialFilterExpression: { event_id: { $type: "string" } } });
idx(A, { job_id: 1 }, { name: "ix_address_job", sparse: true });
idx(R, { job_id: 1 }, { name: "ix_reviews_job", sparse: true });
idx(S, { job_id: 1 }, { name: "ix_shipment_job", sparse: true });
idx(S, { order_id: 1, package_no: 1 }, { name: "ix_shipment_order_package" });

// ---------- 4. Trabajos de simulación ----------
if (!db.getCollectionNames().includes(J)) {
  db.createCollection(J, { validator: { $jsonSchema: {
    bsonType: "object", required: ["job_id", "status", "requested_by", "created_at"],
    properties: {
      job_id: { bsonType: "string" },
      status: { enum: ["queued", "running", "completed", "failed"] },
      requested_by: { bsonType: "object" },
      params: { bsonType: "object" },
      created_at: { bsonType: "date" }
    } } } });
  print("Colección creada: " + J);
}
idx(J, { job_id: 1 }, { name: "ux_jobs_job_id", unique: true });
idx(J, { created_at: -1 }, { name: "ix_jobs_created" });

// ---------- 5. Cuenta técnica de la API REST ----------
const on = (c) => ({ db: DB, collection: c });
const apiRole = {
  privileges: [
    { resource: on(A), actions: ["find", "insert", "update", "remove"] },
    { resource: on(R), actions: ["find", "insert", "update", "remove"] },
    { resource: on(S), actions: ["find", "insert", "update", "remove"] },
    { resource: on(L), actions: ["find", "insert"] },              // bitácora: sin update ni remove
    { resource: on(J), actions: ["find", "insert", "update"] },
    { resource: on("vw_public_reviews"), actions: ["find"] },
    { resource: on("vw_product_rating_summary"), actions: ["find"] },
    { resource: on("vw_shipments_active"), actions: ["find"] },
    { resource: on("vw_shipments_delayed"), actions: ["find"] },
    { resource: on("vw_users_default_address"), actions: ["find"] },
    { resource: on("vw_logs_denied"), actions: ["find"] }
  ],
  roles: []
};
if (db.getRole("api_service")) db.updateRole("api_service", apiRole);
else db.createRole(Object.assign({ role: "api_service" }, apiRole));
print("Rol api_service listo (mínimo privilegio)");

const PWD = process.env.API_MONGO_PASSWORD;
if (!PWD) print("API_MONGO_PASSWORD no definida: no se crea la cuenta api_rest");
else {
  const roles = [{ role: "api_service", db: DB }];
  if (db.getUser("api_rest")) db.updateUser("api_rest", { pwd: PWD, roles });
  else db.createUser({ user: "api_rest", pwd: PWD, roles });
  print("Cuenta técnica api_rest -> api_service");
}

// ---------- 6. Permiso pendiente de la Unidad 2: buyer lee las vistas públicas ----------
const buyer = db.getRole("buyer", { showPrivileges: true });
if (buyer) {
  db.grantPrivilegesToRole("buyer", [
    { resource: on("vw_public_reviews"), actions: ["find"] },
    { resource: on("vw_product_rating_summary"), actions: ["find"] }
  ]);
  print("buyer: acceso a vw_public_reviews y vw_product_rating_summary");
}

// ---------- 7. vw_logs_denied con los dos formatos ----------
db.vw_logs_denied.drop();
db.createView("vw_logs_denied", L, [
  { $match: { $or: [{ estado: "denegado" }, { outcome: "DENIED" }] } },
  { $project: { _id: 0,
      fecha: { $ifNull: ["$occurred_at", "$fecha"] },
      usuario: { $ifNull: ["$usuario", { $toString: "$actor_id" }] },
      rol: { $ifNull: ["$actor_role", "$rol"] },
      ip: 1,
      operacion: { $ifNull: ["$operation", "$operacion"] },
      coleccion: { $ifNull: ["$resource", "$coleccion"] },
      descripcion: { $ifNull: ["$description", "$descripcion"] },
      request_id: 1, endpoint: 1, http_status: 1 } },
  { $sort: { fecha: -1 } }
]);
print("Vista actualizada: vw_logs_denied (" + db.vw_logs_denied.countDocuments() + " documentos)");

// Resumen
[A, R, S, L, J].forEach((c) => print(c + ": " + db.getCollection(c).countDocuments() + " documentos"));
