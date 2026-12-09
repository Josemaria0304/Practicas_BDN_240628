// Configuración desde variables de entorno (nunca se suben valores reales a Git: ver .env.example)
const env = process.env;

function required(name) {
  const v = env[name];
  if (!v) throw new Error(`Falta la variable de entorno ${name}`);
  return v;
}

const int = (name, def) => {
  const v = Number(env[name] ?? def);
  if (!Number.isInteger(v) || v < 0) throw new Error(`${name} debe ser un entero positivo`);
  return v;
};

export const config = {
  port: int("PORT", 3000),
  publicBaseUrl: env.PUBLIC_BASE_URL || "http://localhost:3000",
  pgUrl: required("PG_URL"),                 // postgres://api_rest:...@postgres:5432/db_test_u2
  mongoUrl: required("MONGO_URL"),           // mongodb://api_rest:...@mongodb:27017/db_ecommerce_nosql?authSource=db_ecommerce_nosql
  mongoDb: env.MONGO_DB || "db_ecommerce_nosql",
  jwtSecret: required("JWT_SECRET"),
  jwtExpires: env.JWT_EXPIRES || "2h",
  jwtIssuer: env.JWT_ISSUER || "utxj-ecommerce-api",
  bcryptCost: int("BCRYPT_COST", 10),
  trustProxy: env.TRUST_PROXY || "loopback, uniquelocal",   // solo el proxy inverso (Caddy) de la red interna
  pageMax: int("PAGE_MAX", 100),
  simMaxPerEntity: int("SIM_MAX_PER_ENTITY", 5000),
  simMaxBatch: int("SIM_MAX_BATCH", 1000),
  auditSpoolFile: env.AUDIT_SPOOL_FILE || "/app/data/audit-spool.jsonl",
  reconcileEveryMs: int("RECONCILE_EVERY_MS", 30000),
  version: "1.0.0"
};

export const ROLES = ["superadmin", "admin", "seller", "buyer", "support", "common"];
export const ANON = "not_registered";
export const STAFF = ["superadmin", "admin", "support"];
export const ADMINS = ["superadmin", "admin"];
