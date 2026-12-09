-- 04_cuenta_tecnica_api.sql · Unidad 3
-- Cuenta técnica de mínimo privilegio para la API REST (api_rest). Los 7 roles de base de datos y
-- las cuentas del equipo de la Unidad 2 NO se tocan.
--
--   - SELECT/INSERT/UPDATE en las tablas de negocio (las bajas son lógicas: status = false)
--   - DELETE solo en tablas puente donde quitar una fila es la operación de negocio
--     (artículos del carrito, lista de deseos, producto-categoría)
--   - tb_logs: solo SELECT e INSERT (además el trigger append-only bloquea UPDATE/DELETE)
--   - Sin CREATE, sin TRUNCATE, sin acceso a otros esquemas
--
-- Ejecutar (la contraseña viene del .env, no del archivo):
--   docker exec -i pg_240628 psql -U "$PG_ADMIN_USER" -d db_test_u2 -v ON_ERROR_STOP=1 \
--     -v api_password="$API_PG_PASSWORD" < sql/04_cuenta_tecnica_api.sql

\set ON_ERROR_STOP on
\if :{?api_password}
\else
  \echo 'Falta -v api_password=...'
  \quit
\endif

SELECT format('CREATE ROLE api_rest LOGIN PASSWORD %L', :'api_password')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'api_rest') \gexec
SELECT format('ALTER ROLE api_rest WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 30', :'api_password') \gexec

SELECT format('GRANT CONNECT ON DATABASE %I TO api_rest', current_database()) \gexec
GRANT USAGE ON SCHEMA public TO api_rest;
REVOKE CREATE ON SCHEMA public FROM api_rest;

-- Tablas de negocio
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM api_rest;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'tb_cancellations', 'tb_carts', 'tb_payment_transactions', 'tb_people', 'tb_products', 'tb_refunds',
    'tb_returns', 'tb_seller_orders', 'tb_shipments', 'tb_user_addresses', 'tb_users', 'tbb_orders',
    'tbc_categories', 'tbc_payment_methods', 'tbc_payment_methods_types', 'tbd_address_components',
    'tbd_carts_items', 'tbd_order_details', 'tbd_order_items', 'tbd_payments', 'tbd_products_categories',
    'tbd_user_payment_methods', 'tbd_users_offer_products', 'tbd_users_wishlist_proudcts'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO api_rest', t);
  END LOOP;
END $$;

GRANT DELETE ON tbd_carts_items, tbd_users_wishlist_proudcts, tbd_products_categories TO api_rest;
GRANT SELECT, INSERT ON tb_logs TO api_rest;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO api_rest;
GRANT EXECUTE ON FUNCTION crypt(text, text), gen_salt(text, integer), gen_random_uuid() TO api_rest;

-- Vistas de la API (si 05_vistas.sql ya se ejecutó; ese script también las otorga)
DO $$
DECLARE v text;
BEGIN
  FOREACH v IN ARRAY ARRAY['vw_api_catalog', 'vw_api_order_summary', 'vw_logs_sql_api', 'vw_total_products_by_category'] LOOP
    IF EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = v) THEN
      EXECUTE format('GRANT SELECT ON %I TO api_rest', v);
    END IF;
  END LOOP;
END $$;

-- Comprobación
SELECT table_name,
       string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privilegios
  FROM information_schema.role_table_grants
 WHERE grantee = 'api_rest'
 GROUP BY table_name ORDER BY table_name;

-- ---------------------------------------------------------------
-- Cuenta de solo lectura para GraphQL (valida JWT y referencias SQL)
--   ... -v graphql_password="$GRAPHQL_PG_PASSWORD"   (opcional)
-- ---------------------------------------------------------------
\if :{?graphql_password}
SELECT format('CREATE ROLE graphql_ro LOGIN PASSWORD %L', :'graphql_password')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'graphql_ro') \gexec
SELECT format('ALTER ROLE graphql_ro WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 10', :'graphql_password') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO graphql_ro', current_database()) \gexec
GRANT USAGE ON SCHEMA public TO graphql_ro;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM graphql_ro;
GRANT SELECT ON tb_users, tb_products, tbb_orders, tbd_order_details, tbd_users_offer_products TO graphql_ro;
\echo 'Cuenta graphql_ro lista (solo SELECT en 5 tablas)'
\endif
