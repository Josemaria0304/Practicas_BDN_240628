# Despliegue en el VPS paso a paso · Unidad 3

Todo se agrega al proyecto que ya corre en `~/Manual_VPS_BDs_NoSQL` (Compose `nosql_240628`). No se borra ningún volumen.

**Antes de empezar:**

- **Usuario:** trabaja como `user240628`. Solo los pasos marcados **(root)** necesitan root.
- **Duración:** unos 40 minutos. El paso 4 tarda unos 8 minutos por las contraseñas.

---

## 0. Respaldo previo (obligatorio)

```bash
cd ~/Manual_VPS_BDs_NoSQL && source .env && mkdir -p backups/u3_previo
docker exec pg_240628 pg_dump -U "$PG_ADMIN_USER" -Fc "$PG_DB" > backups/u3_previo/db_test_u2.dump
docker exec u2_mongo_240628 mongodump -u "$MONGO_ROOT_USER" -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin \
  -d "$MONGO_DB" --dumpDbUsersAndRoles --archive --gzip > backups/u3_previo/mongo.archive.gz
cp docker-compose.yml .env backups/u3_previo/
docker compose ps > backups/u3_previo/estado_inicial.txt
ls -lh backups/u3_previo
```

Los dos archivos de respaldo deben pesar más de 0 bytes.

## 1. Subir los archivos

En tu PC, descomprime `Manual_VPS_API_Hibrida.zip`. Luego, en PowerShell:

```powershell
cd C:\Users\casti\Downloads\Manual_VPS_API_Hibrida
scp -r api sql caddy scripts docs tests docker-compose.u3.yml .env.example user240628@srv2060502.hstgr.cloud:~/Manual_VPS_BDs_NoSQL/
scp mongodb/07_unidad3_api.js user240628@srv2060502.hstgr.cloud:~/Manual_VPS_BDs_NoSQL/mongodb/
scp -r graphql user240628@srv2060502.hstgr.cloud:~/Manual_VPS_BDs_NoSQL/graphql_u3
```

En el VPS, reemplaza el código de GraphQL guardando una copia del anterior:

```bash
cd ~/Manual_VPS_BDs_NoSQL
mv graphql backups/u3_previo/graphql_unidad2 && mv graphql_u3 graphql
ls api sql caddy graphql mongodb
```

## 2. Variables nuevas en el `.env`

```bash
cd ~/Manual_VPS_BDs_NoSQL
cat >> .env <<EOF

# ===== Unidad 3 =====
COMPOSE_FILE=docker-compose.yml:docker-compose.u3.yml
COMPOSE_PROFILES=https
API_DOMAIN=srv2060502.hstgr.cloud
PUBLIC_BASE_URL=https://srv2060502.hstgr.cloud
API_PORT_LOCAL=40636
JWT_SECRET=$(openssl rand -hex 32)
JWT_EXPIRES=2h
API_PG_PASSWORD=$(openssl rand -hex 16)
API_MONGO_PASSWORD=$(openssl rand -hex 16)
GRAPHQL_PG_PASSWORD=$(openssl rand -hex 16)
SIM_MAX_PER_ENTITY=5000
SIM_MAX_BATCH=1000
EOF
grep -E "^(TEST_USERS_PASSWORD|PG_DB|MONGO_DB)=" .env
```

Debe mostrar `TEST_USERS_PASSWORD`, `PG_DB=db_test_u2` y `MONGO_DB=db_ecommerce_nosql`. Si falta `TEST_USERS_PASSWORD`, agrégalo con `echo "TEST_USERS_PASSWORD=TuClave2026" >> .env`.

## 3. Comprobar que el Compose de la Unidad 2 encaja

```bash
docker compose -f docker-compose.yml config --services   # debe incluir "graphql"
docker network ls | grep nosql_240628_net                 # la red existe
docker ps --format '{{.Names}}' | grep -E 'pg_240628|u2_mongo_240628|u2_graphql_240628'
docker compose config --quiet && echo "compose OK"
```

Si tu servicio de GraphQL no se llama `graphql`, cambia esa clave en `docker-compose.u3.yml`.

## 4. Migraciones de PostgreSQL (en orden)

```bash
cd ~/Manual_VPS_BDs_NoSQL && source .env
P="docker exec -i pg_240628 psql -U $PG_ADMIN_USER -d $PG_DB -v ON_ERROR_STOP=1"
$P -v test_password="$TEST_USERS_PASSWORD" < sql/01_auth_roles_passwords.sql   # ~8 min: contraseñas a bcrypt
$P < sql/02_tb_logs_auditoria.sql
$P < sql/03_triggers_auditoria.sql                                               # 72 triggers
$P -v api_password="$API_PG_PASSWORD" -v graphql_password="$GRAPHQL_PG_PASSWORD" < sql/04_cuenta_tecnica_api.sql
$P < sql/05_vistas.sql
```

Todos se pueden volver a ejecutar. Si repites el 04, vuelve a correr el 05 después.

## 5. Ajustes de MongoDB

```bash
docker exec -e API_MONGO_PASSWORD="$API_MONGO_PASSWORD" u2_mongo_240628 mongosh \
  -u "$MONGO_ROOT_USER" -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin "$MONGO_DB" \
  --quiet --file /docker-entrypoint-initdb.d/07_unidad3_api.js
```

## 6. Puertos 80 y 443 (root)

```bash
sudo ss -ltnp | grep -E ':(80|443)\s' || echo "80 y 443 libres"
```

- **Si están libres:** deja `COMPOSE_PROFILES=https`. Caddy obtiene el certificado de Let's Encrypt.
- **Si están ocupados por otro servicio del VPS:**
  1. Cambia a `COMPOSE_PROFILES=tunnel`.
  2. Después del paso 7, toma la URL `https://….trycloudflare.com` de `docker logs u3_tunnel_240628`.
  3. Pon esa URL en `PUBLIC_BASE_URL` y recrea la API con `docker compose up -d api`.

## 7. Construir y levantar

```bash
docker compose config --quiet && docker compose up -d --build api graphql
docker compose up -d                      # levanta caddy (o cloudflared) según el perfil
docker compose ps
docker compose logs --tail=50 api
```

En los logs debe aparecer:

- `[init] PostgreSQL conectado`
- `[init] MongoDB conectado`
- `[api] 100 endpoints en :3000`

## 8. Verificación remota

Desde tu PC (PowerShell):

```powershell
curl.exe https://srv2060502.hstgr.cloud/health
start https://srv2060502.hstgr.cloud/docs
```

En Swagger:

1. Ejecuta `POST /auth/login` con `buyer@prueba.utxj` y la contraseña `<TEST_USERS_PASSWORD>_buyer`.
2. Copia el token.
3. Presiona **Authorize** y pega el token.
4. Ya puedes probar los endpoints.

## 9. Firewall de los puertos administrativos (root)

Averigua tu IP en https://ifconfig.me y pide la de la escuela.

```bash
cd ~/Manual_VPS_BDs_NoSQL
sudo ALLOWED="TU_IP IP_ESCUELA" ./scripts/firewall_puertos.sh aplicar
sudo ./scripts/firewall_puertos.sh ver
sudo apt install -y iptables-persistent && sudo sh -c 'iptables-save > /etc/iptables/rules.v4'
```

Prueba desde otra red (datos del celular): el puerto 40633 ya no debe responder, y `https://…/docs` sí.

## 10. Pruebas remotas automáticas (evidencias)

Desde tu PC, con Node 22 y sin instalar nada:

```powershell
cd C:\Users\casti\Downloads\Manual_VPS_API_Hibrida
$env:BASE="https://srv2060502.hstgr.cloud"; $env:TEST_USERS_PASSWORD="<tu valor>"
node tests/pruebas_remotas.mjs
```

Genera `tests/resultados_<fecha>.md` con 63 casos (AU, SQL, NS, INT, VAL, SIM y LOG). Cada caso trae su `request_id` para localizarlo en `GET /logs/requests/{id}`.

## 11. Simulación masiva (desde Swagger, como superadmin)

`POST /simulation/full` con este cuerpo:

```json
{ "users": 1000, "products": 600, "orders": 1500, "addresses": 1200, "reviews": 1200, "tracking": 1500, "seed": 42, "batchSize": 200 }
```

- **Seguimiento:** el resultado se consulta con `GET /simulation/jobs/{id}`.
- **Evidencia:** `GET /simulation/statistics` muestra conteos, distribución y referencias inválidas, que deben ser 0.
- **Por qué este volumen:** en pruebas locales se insertaron unas 300 filas por segundo en SQL. Este volumen tarda menos de 1 minuto y no satura un VPS compartido. El límite está en `SIM_MAX_PER_ENTITY`.

## 12. Fallo parcial y recuperación (INT-05)

```bash
docker compose stop mongodb          # usa la clave real del servicio de MongoDB
```

1. En Swagger, ejecuta `POST /orders` como buyer. Responde **202** con `tracking.status = PENDING`.
2. `GET /health` responde **503** y muestra `mongodb: down`.
3. Vuelve a levantar MongoDB:

   ```bash
   docker compose start mongodb
   ```

4. Espera 30 segundos o ejecuta `POST /maintenance/reconcile` como admin.
5. `GET /orders/{id}/detail` ya muestra el seguimiento, y `GET /maintenance/consistency` responde `consistent: true`.

## 13. Persistencia (sin `-v`)

```bash
docker compose up -d --force-recreate
docker compose ps
```

Repite en Swagger los conteos de `GET /simulation/statistics`: deben ser iguales a los de antes.

## 14. Exportar OpenAPI

```bash
curl -s https://srv2060502.hstgr.cloud/openapi.json > docs/openapi.json
```
