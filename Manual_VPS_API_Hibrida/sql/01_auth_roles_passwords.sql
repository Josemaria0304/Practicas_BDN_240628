-- 01_auth_roles_passwords.sql · Unidad 3
-- Identidad de negocio para la API REST:
--   1. Columna role en tb_users (6 roles autenticados; not_registered es el visitante anónimo, sin fila)
--   2. Asignación inicial de roles con base en los datos existentes
--   3. Contraseñas: de texto plano a bcrypt (pgcrypto, costo 10)
--   4. Identidades de prueba: una por rol y dos de buyer y de seller (para probar recursos ajenos)
--
-- Ejecutar (la contraseña de las cuentas de prueba NO va en el archivo):
--   docker exec -i pg_240628 psql -U "$PG_ADMIN_USER" -d db_test_u2 -v ON_ERROR_STOP=1 \
--     -v test_password="$TEST_USERS_PASSWORD" < sql/01_auth_roles_passwords.sql
-- Se puede ejecutar varias veces: no vuelve a cifrar contraseñas que ya son bcrypt.
-- La conversión de ~10,000 contraseñas tarda varios minutos (bcrypt es lento a propósito).

\set ON_ERROR_STOP on
\if :{?test_password}
\else
  \echo 'Falta -v test_password=...'
  \quit
\endif

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------
-- 1. Columna de rol de negocio
-- ---------------------------------------------------------------
ALTER TABLE tb_users ADD COLUMN IF NOT EXISTS role varchar(20) NOT NULL DEFAULT 'buyer';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_tb_users_role') THEN
    ALTER TABLE tb_users ADD CONSTRAINT chk_tb_users_role
      CHECK (role IN ('superadmin', 'admin', 'seller', 'buyer', 'support', 'common'));
  END IF;
END $$;

COMMENT ON COLUMN tb_users.role IS 'Rol de negocio para la API (JWT). not_registered es el visitante sin cuenta.';
COMMENT ON COLUMN tb_users.password IS 'Hash bcrypt ($2a$/$2b$). Nunca texto plano.';
CREATE INDEX IF NOT EXISTS ix_tb_users_role ON tb_users (role);

-- ---------------------------------------------------------------
-- 2. Roles iniciales con base en los datos (solo filas con el valor por defecto)
--    - quien ofrece productos (tbd_users_offer_products) es seller
--    - quien no tiene pedidos ni carrito queda como common
--    - el resto queda como buyer
-- ---------------------------------------------------------------
UPDATE tb_users u SET role = 'seller'
 WHERE role = 'buyer'
   AND EXISTS (SELECT 1 FROM tbd_users_offer_products o WHERE o.user_id = u.id);

UPDATE tb_users u SET role = 'common'
 WHERE role = 'buyer'
   AND NOT EXISTS (SELECT 1 FROM tbb_orders o WHERE o.user_id = u.id)
   AND NOT EXISTS (SELECT 1 FROM tb_carts c WHERE c.user_id = u.id);

-- Usuario 1 (cuenta institucional del equipo) es el superadmin de negocio
UPDATE tb_users SET role = 'superadmin' WHERE id = 1;

-- ---------------------------------------------------------------
-- 3. Contraseñas a bcrypt, por lotes de 1,000 con COMMIT para ver el avance
-- ---------------------------------------------------------------
CREATE OR REPLACE PROCEDURE sp_hash_plain_passwords(batch int DEFAULT 1000)
LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  LOOP
    UPDATE tb_users SET password = crypt(password, gen_salt('bf', 10))
     WHERE id IN (SELECT id FROM tb_users WHERE password !~ '^\$2[aby]\$' ORDER BY id LIMIT batch);
    GET DIAGNOSTICS n = ROW_COUNT;
    EXIT WHEN n = 0;
    RAISE NOTICE 'Contraseñas convertidas: % (faltan %)', n,
      (SELECT count(*) FROM tb_users WHERE password !~ '^\$2[aby]\$');
    COMMIT;
  END LOOP;
END $$;

CALL sp_hash_plain_passwords(1000);

-- Ninguna contraseña nueva podrá guardarse en texto plano
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_tb_users_password_hash') THEN
    ALTER TABLE tb_users ADD CONSTRAINT chk_tb_users_password_hash
      CHECK (password ~ '^\$2[aby]\$[0-9]{2}\$.{53}$');
  END IF;
END $$;

-- ---------------------------------------------------------------
-- 4. Identidades de prueba (correo @prueba.utxj; contraseña = test_password + '_' + rol)
-- ---------------------------------------------------------------
CREATE TEMP TABLE _test_ids (email text, nickname text, role text, given text, family text);
INSERT INTO _test_ids VALUES
  ('superadmin@prueba.utxj', 'prueba_superadmin', 'superadmin', 'Sara',    'Admin General'),
  ('admin@prueba.utxj',      'prueba_admin',      'admin',      'Andrés',  'Operaciones'),
  ('seller@prueba.utxj',     'prueba_seller',     'seller',     'Valeria', 'Ventas Uno'),
  ('seller2@prueba.utxj',    'prueba_seller2',    'seller',     'Víctor',  'Ventas Dos'),
  ('buyer@prueba.utxj',      'prueba_buyer',      'buyer',      'Brenda',  'Compras Uno'),
  ('buyer2@prueba.utxj',     'prueba_buyer2',     'buyer',      'Bruno',   'Compras Dos'),
  ('support@prueba.utxj',    'prueba_support',    'support',    'Sofía',   'Soporte'),
  ('common@prueba.utxj',     'prueba_common',     'common',     'Carmen',  'Usuario Común');

INSERT INTO tb_users (email, nickname, password, role)
SELECT t.email, t.nickname,
       crypt(:'test_password' || '_' || CASE WHEN t.nickname LIKE '%2' THEN t.role || '2' ELSE t.role END, gen_salt('bf', 10)),
       t.role
  FROM _test_ids t
ON CONFLICT (email) DO UPDATE
   SET role = EXCLUDED.role, password = EXCLUDED.password, status = true, last_update = now();

INSERT INTO tb_people (user_id, given_names, family_names, country_code)
SELECT u.id, t.given, t.family, 'MX'
  FROM _test_ids t JOIN tb_users u ON u.email = t.email
 WHERE NOT EXISTS (SELECT 1 FROM tb_people p WHERE p.user_id = u.id);

-- Cada seller de prueba es dueño de 3 productos para probar "producto propio" vs "ajeno"
INSERT INTO tbd_users_offer_products (user_id, product_id, type_ownership, available_stock, available_date)
SELECT u.id, p.id, 'Owner', 10, now()
  FROM tb_users u
  JOIN LATERAL (
        SELECT pr.id FROM tb_products pr
         WHERE pr.status
           AND NOT EXISTS (SELECT 1 FROM tbd_users_offer_products o WHERE o.product_id = pr.id)
         ORDER BY pr.id
         OFFSET CASE u.email WHEN 'seller@prueba.utxj' THEN 0 ELSE 3 END
         LIMIT 3) p ON true
 WHERE u.email IN ('seller@prueba.utxj', 'seller2@prueba.utxj')
   AND NOT EXISTS (SELECT 1 FROM tbd_users_offer_products o WHERE o.user_id = u.id);

SELECT u.id, u.email, u.role,
       (SELECT string_agg(o.product_id::text, ',') FROM tbd_users_offer_products o WHERE o.user_id = u.id) AS productos_propios
  FROM tb_users u WHERE u.email LIKE '%@prueba.utxj' ORDER BY u.id;

SELECT role, count(*) FROM tb_users GROUP BY role ORDER BY 2 DESC;
SELECT count(*) FILTER (WHERE password ~ '^\$2[aby]\$') AS con_hash,
       count(*) FILTER (WHERE password !~ '^\$2[aby]\$') AS texto_plano
  FROM tb_users;
