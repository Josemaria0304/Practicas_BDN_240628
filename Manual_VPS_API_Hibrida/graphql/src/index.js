// Servicio GraphQL conservado de la Unidad 2, actualizado en la Unidad 3:
//   - Autenticación con el MISMO JWT de la API REST (Authorization: Bearer ...)
//   - Autorización por rol y propiedad en cada resolver (sin encabezados de cuentas de MongoDB)
//   - Auditoría en col_logs con request_id, actor y rol (engine = graphql)
import { ApolloServer } from "@apollo/server";
import { startStandaloneServer } from "@apollo/server/standalone";
import { GraphQLError } from "graphql";
import { MongoClient } from "mongodb";
import pg from "pg";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { typeDefs, makeResolvers } from "./resolvers.js";

const { MONGO_URI, MONGO_DB = "db_ecommerce_nosql", PG_URL, JWT_SECRET, JWT_ISSUER = "utxj-ecommerce-api", PORT = 4000 } = process.env;
if (!MONGO_URI || !PG_URL || !JWT_SECRET) { console.error("Faltan MONGO_URI, PG_URL o JWT_SECRET"); process.exit(1); }

const mongo = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 5000 });
for (let i = 1; ; i++) {
  try { await mongo.connect(); break; }
  catch (e) { if (i >= 20) throw e; console.log(`Esperando MongoDB (${i}/20)`); await new Promise((r) => setTimeout(r, 3000)); }
}
const db = mongo.db(MONGO_DB);
const pool = new pg.Pool({ connectionString: PG_URL, max: 5, application_name: "graphql" });
console.log("Conectado a MongoDB y PostgreSQL");

async function identify(req) {
  const h = req.headers.authorization || "";
  if (!h) return { user: null, role: "not_registered" };
  const m = /^Bearer\s+(.+)$/i.exec(h);
  const fail = (msg) => { throw new GraphQLError(msg, { extensions: { code: "UNAUTHENTICATED", http: { status: 401 } } }); };
  if (!m) fail("Usa Authorization: Bearer <JWT>");
  let c;
  try { c = jwt.verify(m[1], JWT_SECRET, { algorithms: ["HS256"], issuer: JWT_ISSUER }); }
  catch (e) { fail(e.name === "TokenExpiredError" ? "El JWT expiró" : "JWT inválido o alterado"); }
  const u = (await pool.query("SELECT id, email, role, status FROM tb_users WHERE id = $1", [Number(c.sub)])).rows[0];
  if (!u || !u.status) fail("La cuenta no existe o está inactiva");
  if (u.role !== c.role) fail("Tu rol cambió; vuelve a iniciar sesión");
  return { user: { id: u.id, email: u.email }, role: u.role };
}

const server = new ApolloServer({ typeDefs, resolvers: makeResolvers({ db, pg: pool }), introspection: true });
const { url } = await startStandaloneServer(server, {
  listen: { port: Number(PORT), host: "0.0.0.0" },
  context: async ({ req }) => {
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim().replace("::ffff:", "");
    const who = await identify(req);
    return { ...who, ip, requestId: randomUUID(), start: Date.now(), operationName: req.body?.operationName || null };
  }
});
console.log("GraphQL listo en " + url);
