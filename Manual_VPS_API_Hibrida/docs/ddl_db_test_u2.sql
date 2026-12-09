--
-- PostgreSQL database dump
--

\restrict gKdUUr5y7wKSHew0KrtwbSk3y5P3DVLTTfBpT5OnqGLZ5GRTDPeFCa8X9Y72sRb

-- Dumped from database version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)
-- Dumped by pg_dump version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: pgcrypto; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;


--
-- Name: EXTENSION pgcrypto; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';


--
-- Name: fn_audit_row(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_audit_row() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_old jsonb := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  v_new jsonb := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
  v_row jsonb := coalesce(v_new, v_old);
  v_id text;
  v_changed text;
  v_op text := CASE TG_OP WHEN 'INSERT' THEN 'Create' WHEN 'UPDATE' THEN 'Update' ELSE 'Delete' END;
  v_source text := coalesce(fn_ctx('source'), 'database');
BEGIN
  SELECT string_agg(k || '=' || coalesce(v_row ->> k, 'null'), ',') INTO v_id
    FROM unnest(TG_ARGV) AS k;

  IF TG_OP = 'UPDATE' THEN
    SELECT string_agg(n.key, ', ' ORDER BY n.key) INTO v_changed
      FROM jsonb_each(v_new) n
     WHERE n.value IS DISTINCT FROM v_old -> n.key AND n.key NOT IN ('last_update');
    IF v_changed IS NULL THEN
      RETURN NULL;              -- UPDATE sin cambios reales: no se registra
    END IF;
  END IF;

  INSERT INTO tb_logs (table_name, operation, db_user, description, operation_status,
                       request_id, job_id, event_type, actor_id, actor_role, ip, engine, record_id,
                       method, endpoint, before_data, after_data, outcome, source)
  VALUES (TG_TABLE_NAME, v_op, current_user,
          left(format('%s %s %s%s', TG_TABLE_NAME, upper(TG_OP), v_id,
                      CASE WHEN v_changed IS NOT NULL THEN ': ' || v_changed ELSE '' END), 1000),
          true,
          fn_ctx('request_id'), fn_ctx('job_id'), 'data',
          fn_ctx('actor_id')::int, fn_ctx('actor_role'),
          fn_ctx('ip'), 'postgresql', left(v_id, 100),
          fn_ctx('method'), fn_ctx('endpoint'),
          fn_redact(v_old), fn_redact(v_new),
          -- 'trigger': cambio hecho dentro de una petición de la API/GraphQL/simulación (con actor)
          -- 'database': cambio directo en el motor (pgAdmin, psql) sin actor de negocio
          'SUCCESS', CASE WHEN v_source = 'database' THEN 'database' ELSE 'trigger' END);
  RETURN NULL;
END $$;


--
-- Name: fn_ctx(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_ctx(name text) RETURNS text
    LANGUAGE sql STABLE
    AS $$
  SELECT nullif(current_setting('app.' || name, true), '')
$$;


--
-- Name: fn_pg_roles_of(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_pg_roles_of(u text) RETURNS text
    LANGUAGE sql STABLE
    AS $$
  SELECT coalesce(string_agg(r.rolname, ', ' ORDER BY r.rolname), 'Sin rol asignado')
    FROM pg_auth_members m
    JOIN pg_roles r ON r.oid = m.roleid
    JOIN pg_roles u2 ON u2.oid = m.member
   WHERE u2.rolname = split_part(u, '@', 1)
$$;


--
-- Name: fn_redact(jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_redact(doc jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT CASE WHEN doc IS NULL THEN NULL ELSE
    doc - 'password'
        || CASE WHEN doc ? 'provider_method_ref' THEN jsonb_build_object('provider_method_ref', '***') ELSE '{}'::jsonb END
        || CASE WHEN doc ? 'gateway_response' THEN jsonb_build_object('gateway_response', '***') ELSE '{}'::jsonb END
  END
$$;


--
-- Name: fn_tb_logs_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_tb_logs_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'tb_logs es de solo inserción: % no permitido', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;


--
-- Name: sp_hash_plain_passwords(integer); Type: PROCEDURE; Schema: public; Owner: -
--

CREATE PROCEDURE public.sp_hash_plain_passwords(IN batch integer DEFAULT 1000)
    LANGUAGE plpgsql
    AS $_$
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
END $_$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: tb_cancellations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_cancellations (
    id integer NOT NULL,
    payment_id integer NOT NULL,
    requested_by_user_id integer NOT NULL,
    reason text NOT NULL,
    cancellation_status character varying(9) DEFAULT 'Pending'::character varying NOT NULL,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT chk_tb_cancellations_cancellation_status CHECK (((cancellation_status)::text = ANY ((ARRAY['Pending'::character varying, 'Approved'::character varying, 'Rejected'::character varying, 'Completed'::character varying])::text[])))
);


--
-- Name: tb_cancellations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_cancellations ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_cancellations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tb_carts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_carts (
    id integer NOT NULL,
    user_id integer NOT NULL,
    status boolean DEFAULT true,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone
);


--
-- Name: tb_carts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_carts ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_carts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tb_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_logs (
    id integer NOT NULL,
    table_name character varying(100) NOT NULL,
    operation character varying(10) NOT NULL,
    db_user character varying(80) NOT NULL,
    description text NOT NULL,
    operation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    operation_status boolean DEFAULT true,
    event_id uuid DEFAULT gen_random_uuid() NOT NULL,
    request_id character varying(64),
    job_id character varying(64),
    event_type character varying(10) DEFAULT 'data'::character varying NOT NULL,
    actor_id integer,
    actor_role character varying(20),
    ip character varying(45),
    engine character varying(12) DEFAULT 'postgresql'::character varying NOT NULL,
    record_id character varying(100),
    method character varying(10),
    endpoint character varying(255),
    before_data jsonb,
    after_data jsonb,
    outcome character varying(8) DEFAULT 'SUCCESS'::character varying NOT NULL,
    http_status smallint,
    source character varying(12) DEFAULT 'database'::character varying NOT NULL,
    duration_ms integer,
    CONSTRAINT chk_tb_logs_event_type CHECK (((event_type)::text = ANY ((ARRAY['data'::character varying, 'access'::character varying, 'request'::character varying])::text[]))),
    CONSTRAINT chk_tb_logs_operation CHECK (((operation)::text = ANY ((ARRAY['Create'::character varying, 'Read'::character varying, 'Update'::character varying, 'Delete'::character varying, 'Auth'::character varying, 'Admin'::character varying, 'Simulation'::character varying])::text[]))),
    CONSTRAINT chk_tb_logs_outcome CHECK (((outcome)::text = ANY ((ARRAY['SUCCESS'::character varying, 'DENIED'::character varying, 'ERROR'::character varying, 'PENDING'::character varying])::text[]))),
    CONSTRAINT chk_tb_logs_source CHECK (((source)::text = ANY ((ARRAY['trigger'::character varying, 'api'::character varying, 'graphql'::character varying, 'simulation'::character varying, 'database'::character varying, 'legacy'::character varying])::text[])))
);


--
-- Name: TABLE tb_logs; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.tb_logs IS 'Bitácora SQL de solo inserción: triggers (cambios de datos) y API (lecturas, accesos denegados, errores).';


--
-- Name: tb_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_logs ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tb_payment_transactions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_payment_transactions (
    id integer NOT NULL,
    payment_id integer NOT NULL,
    transaction_type character varying(13) DEFAULT 'Charge'::character varying NOT NULL,
    amount numeric(10,2) DEFAULT 0.00 NOT NULL,
    currency character varying(3) DEFAULT 'MXN'::character varying NOT NULL,
    gateway_transaction_id character varying(255),
    gateway_response text,
    operation_status character varying(9) DEFAULT 'Pending'::character varying NOT NULL,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT chk_tb_payment_transactions_operation_status CHECK (((operation_status)::text = ANY ((ARRAY['Pending'::character varying, 'Completed'::character varying, 'Failed'::character varying, 'Cancelled'::character varying])::text[]))),
    CONSTRAINT chk_tb_payment_transactions_transaction_type CHECK (((transaction_type)::text = ANY ((ARRAY['Charge'::character varying, 'Refund'::character varying, 'Authorization'::character varying, 'Void'::character varying])::text[]))),
    CONSTRAINT chk_transaction_amount CHECK ((amount >= (0)::numeric))
);


--
-- Name: tb_payment_transactions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_payment_transactions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_payment_transactions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tb_people; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_people (
    person_id bigint NOT NULL,
    user_id integer NOT NULL,
    courtesy_title_id character(3),
    given_names character varying(150) NOT NULL,
    family_names character varying(150) NOT NULL,
    birth_date date,
    gender character varying(19) DEFAULT 'Prefiero no decirlo'::character varying NOT NULL,
    country_code character(2),
    phone character varying(25),
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT chk_tb_people_gender CHECK (((gender)::text = ANY ((ARRAY['Masculino'::character varying, 'Femenino'::character varying, 'Prefiero no decirlo'::character varying])::text[])))
);


--
-- Name: tb_people_person_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_people ALTER COLUMN person_id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_people_person_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tb_products; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_products (
    id integer NOT NULL,
    sku character varying(50) NOT NULL,
    name character varying(250) NOT NULL,
    description text,
    current_price numeric(10,2) DEFAULT 0.00 NOT NULL,
    current_stock integer DEFAULT 0 NOT NULL,
    status boolean DEFAULT true,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: tb_products_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_products ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_products_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tb_refunds; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_refunds (
    id integer NOT NULL,
    payment_id integer NOT NULL,
    cancellation_id integer,
    return_id integer,
    refund_amount numeric(10,2) DEFAULT 0.00 NOT NULL,
    refund_reason text NOT NULL,
    refund_status character varying(10) DEFAULT 'Pending'::character varying NOT NULL,
    gateway_refund_id character varying(255),
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT chk_refund_amount CHECK ((refund_amount >= (0)::numeric)),
    CONSTRAINT chk_tb_refunds_refund_status CHECK (((refund_status)::text = ANY ((ARRAY['Pending'::character varying, 'Processing'::character varying, 'Completed'::character varying, 'Failed'::character varying])::text[])))
);


--
-- Name: tb_refunds_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_refunds ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_refunds_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tb_returns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_returns (
    id integer NOT NULL,
    payment_id integer NOT NULL,
    product_id integer NOT NULL,
    user_id integer NOT NULL,
    quantity integer DEFAULT 1 NOT NULL,
    return_reason text NOT NULL,
    return_status character varying(9) DEFAULT 'Requested'::character varying NOT NULL,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT chk_returns_quantity CHECK ((quantity > 0)),
    CONSTRAINT chk_tb_returns_return_status CHECK (((return_status)::text = ANY ((ARRAY['Requested'::character varying, 'Received'::character varying, 'Inspected'::character varying, 'Accepted'::character varying, 'Rejected'::character varying])::text[])))
);


--
-- Name: tb_returns_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_returns ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_returns_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tb_seller_orders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_seller_orders (
    id integer NOT NULL,
    seller_id integer NOT NULL,
    subtotal numeric(12,2) DEFAULT 0.00 NOT NULL,
    shipping_cost numeric(12,2) DEFAULT 0.00 NOT NULL,
    fulfillment_status character varying(9) DEFAULT 'Pending'::character varying NOT NULL,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone,
    CONSTRAINT chk_tb_seller_orders_fulfillment_status CHECK (((fulfillment_status)::text = ANY ((ARRAY['Pending'::character varying, 'Accepted'::character varying, 'Preparing'::character varying, 'Sent'::character varying, 'Delivered'::character varying, 'Canceled'::character varying, 'Returned'::character varying])::text[]))),
    CONSTRAINT tb_seller_orders_chk_1 CHECK ((subtotal >= (0)::numeric)),
    CONSTRAINT tb_seller_orders_chk_2 CHECK ((shipping_cost >= (0)::numeric))
);


--
-- Name: tb_seller_orders_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_seller_orders ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_seller_orders_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tb_shipments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_shipments (
    id integer NOT NULL,
    payment_id integer NOT NULL,
    shipping_company character varying(100) DEFAULT 'E-commerce Logistics'::character varying NOT NULL,
    tracking_number character varying(100),
    shipping_cost numeric(10,2) DEFAULT 0.00 NOT NULL,
    shipping_status character varying(10) DEFAULT 'Pending'::character varying NOT NULL,
    shipped_date timestamp without time zone,
    estimated_delivery_date timestamp without time zone,
    actual_delivery_date timestamp without time zone,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT chk_shipping_cost CHECK ((shipping_cost >= (0)::numeric)),
    CONSTRAINT chk_tb_shipments_shipping_status CHECK (((shipping_status)::text = ANY ((ARRAY['Pending'::character varying, 'Preparing'::character varying, 'Shipped'::character varying, 'In_Transit'::character varying, 'Delivered'::character varying, 'Failed'::character varying])::text[])))
);


--
-- Name: tb_shipments_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_shipments ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_shipments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tb_user_addresses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_user_addresses (
    id bigint NOT NULL,
    user_id integer NOT NULL,
    address_label character varying(100) NOT NULL,
    recipient_name character varying(150),
    recipient_phone character varying(25),
    delivery_instructions character varying(500),
    latitude numeric(10,7),
    longitude numeric(10,7),
    is_default smallint DEFAULT '0'::smallint NOT NULL,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone,
    CONSTRAINT chk_coordinates CHECK ((((latitude IS NULL) AND (longitude IS NULL)) OR ((latitude IS NOT NULL) AND (longitude IS NOT NULL)))),
    CONSTRAINT chk_latitude CHECK (((latitude >= ('-90'::integer)::numeric) AND (latitude <= (90)::numeric))),
    CONSTRAINT chk_longitude CHECK (((longitude >= ('-180'::integer)::numeric) AND (longitude <= (180)::numeric)))
);


--
-- Name: tb_user_addresses_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_user_addresses ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_user_addresses_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tb_users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tb_users (
    id integer NOT NULL,
    email character varying(80) NOT NULL,
    nickname character varying(100) NOT NULL,
    password character varying(255) NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    last_login timestamp without time zone,
    status boolean DEFAULT true NOT NULL,
    role character varying(20) DEFAULT 'buyer'::character varying NOT NULL,
    CONSTRAINT chk_tb_users_password_hash CHECK (((password)::text ~ '^\$2[aby]\$[0-9]{2}\$.{53}$'::text)),
    CONSTRAINT chk_tb_users_role CHECK (((role)::text = ANY ((ARRAY['superadmin'::character varying, 'admin'::character varying, 'seller'::character varying, 'buyer'::character varying, 'support'::character varying, 'common'::character varying])::text[])))
);


--
-- Name: COLUMN tb_users.password; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tb_users.password IS 'Hash bcrypt ($2a$/$2b$). Nunca texto plano.';


--
-- Name: COLUMN tb_users.role; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tb_users.role IS 'Rol de negocio para la API (JWT). not_registered es el visitante sin cuenta.';


--
-- Name: tb_users_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tb_users ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tb_users_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tbb_orders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbb_orders (
    id integer NOT NULL,
    key character varying(40) NOT NULL,
    user_id integer NOT NULL,
    cart_id integer,
    total_products integer NOT NULL,
    total_cost numeric(10,3) DEFAULT 0.000 NOT NULL,
    status_string character varying(10) DEFAULT 'Registered'::character varying NOT NULL,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone,
    CONSTRAINT chk_tbb_orders_status_string CHECK (((status_string)::text = ANY ((ARRAY['Registered'::character varying, 'Wishlist'::character varying, 'Payed'::character varying, 'Canceled'::character varying, 'Delivered'::character varying, 'Devolved'::character varying, 'Attended'::character varying, 'Sended'::character varying])::text[])))
);


--
-- Name: tbb_orders_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tbb_orders ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tbb_orders_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tbc_categories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbc_categories (
    id integer NOT NULL,
    name character varying(120) NOT NULL,
    description text,
    sup_id_category integer,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: tbc_categories_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tbc_categories ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tbc_categories_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tbc_payment_methods; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbc_payment_methods (
    payment_method_id integer NOT NULL,
    method_name character varying(60) NOT NULL,
    description character varying(255),
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: tbc_payment_methods_payment_method_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tbc_payment_methods ALTER COLUMN payment_method_id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tbc_payment_methods_payment_method_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tbc_payment_methods_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbc_payment_methods_types (
    id integer NOT NULL,
    code character varying(30) NOT NULL,
    description text NOT NULL,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone
);


--
-- Name: tbc_payment_methods_types_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tbc_payment_methods_types ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tbc_payment_methods_types_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tbd_address_components; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbd_address_components (
    id bigint NOT NULL,
    address_id bigint NOT NULL,
    value character varying(255) NOT NULL,
    component_type character varying(50) NOT NULL,
    status boolean DEFAULT true NOT NULL,
    address_sup_id bigint,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone
);


--
-- Name: tbd_address_components_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tbd_address_components ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tbd_address_components_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tbd_carts_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbd_carts_items (
    cart_id integer NOT NULL,
    provider_id integer NOT NULL,
    product_id integer NOT NULL,
    quantity integer DEFAULT 1 NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: tbd_order_details; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbd_order_details (
    order_detail_id integer NOT NULL,
    order_id integer NOT NULL,
    product_id integer NOT NULL,
    quantity integer DEFAULT 1 NOT NULL,
    unit_price numeric(10,2) NOT NULL,
    subtotal numeric(12,2) GENERATED ALWAYS AS (((quantity)::numeric * unit_price)) STORED,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_order_details_price CHECK ((unit_price >= (0)::numeric)),
    CONSTRAINT chk_order_details_quantity CHECK ((quantity > 0))
);


--
-- Name: tbd_order_details_order_detail_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tbd_order_details ALTER COLUMN order_detail_id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tbd_order_details_order_detail_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tbd_order_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbd_order_items (
    id integer NOT NULL,
    seller_order_id integer NOT NULL,
    product_id integer NOT NULL,
    provider_id integer NOT NULL,
    product_name character varying(255) NOT NULL,
    quantity integer NOT NULL,
    unit_price numeric(12,2) NOT NULL,
    subtotal numeric(12,2) GENERATED ALWAYS AS (((quantity)::numeric * unit_price)) STORED,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT tbd_order_items_chk_1 CHECK ((quantity > 0)),
    CONSTRAINT tbd_order_items_chk_2 CHECK ((unit_price >= (0)::numeric))
);


--
-- Name: tbd_order_items_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tbd_order_items ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tbd_order_items_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tbd_payments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbd_payments (
    payment_id integer NOT NULL,
    order_id integer NOT NULL,
    payment_method_id integer NOT NULL,
    amount numeric(12,2) NOT NULL,
    payment_status character varying(11) DEFAULT 'Pendiente'::character varying NOT NULL,
    transaction_reference character varying(100),
    payment_date timestamp without time zone,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_payment_amount CHECK ((amount > (0)::numeric)),
    CONSTRAINT chk_tbd_payments_payment_status CHECK (((payment_status)::text = ANY ((ARRAY['Pendiente'::character varying, 'Procesando'::character varying, 'Pagado'::character varying, 'Rechazado'::character varying, 'Reembolsado'::character varying, 'Cancelado'::character varying])::text[])))
);


--
-- Name: tbd_payments_payment_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tbd_payments ALTER COLUMN payment_id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tbd_payments_payment_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tbd_products_categories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbd_products_categories (
    category_id integer NOT NULL,
    product_id integer NOT NULL,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: tbd_user_payment_methods; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbd_user_payment_methods (
    id bigint NOT NULL,
    user_id integer NOT NULL,
    payment_method_type_id integer NOT NULL,
    provider character varying(60) NOT NULL,
    provider_method_ref character varying(255) NOT NULL,
    label character varying(100),
    last_four character(4),
    is_default smallint DEFAULT '0'::smallint NOT NULL,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone
);


--
-- Name: tbd_user_payment_methods_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tbd_user_payment_methods ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tbd_user_payment_methods_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tbd_users_offer_products; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbd_users_offer_products (
    product_offer_id integer NOT NULL,
    user_id integer,
    product_id integer NOT NULL,
    type_ownership character varying(11),
    available_stock integer DEFAULT 1 NOT NULL,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    available_date timestamp without time zone,
    last_update timestamp without time zone,
    CONSTRAINT chk_tbd_users_offer_products_type_ownership CHECK (((type_ownership)::text = ANY ((ARRAY['Owner'::character varying, 'Reseller'::character varying, 'Distributor'::character varying])::text[])))
);


--
-- Name: tbd_users_offer_products_product_offer_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tbd_users_offer_products ALTER COLUMN product_offer_id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.tbd_users_offer_products_product_offer_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tbd_users_wishlist_proudcts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tbd_users_wishlist_proudcts (
    user_id integer NOT NULL,
    product_id integer NOT NULL,
    status boolean DEFAULT true NOT NULL,
    creation_date timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_update timestamp without time zone NOT NULL
);


--
-- Name: vw_api_catalog; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_api_catalog AS
 SELECT id,
    sku,
    name,
    description,
    current_price,
    current_stock,
    status,
    creation_date,
    last_update,
    COALESCE(( SELECT array_agg(pc.category_id ORDER BY pc.category_id) AS array_agg
           FROM public.tbd_products_categories pc
          WHERE ((pc.product_id = p.id) AND pc.status)), '{}'::integer[]) AS category_ids,
    ( SELECT o.user_id
           FROM public.tbd_users_offer_products o
          WHERE ((o.product_id = p.id) AND ((o.type_ownership)::text = 'Owner'::text))
          ORDER BY o.product_offer_id
         LIMIT 1) AS owner_id
   FROM public.tb_products p;


--
-- Name: vw_api_order_summary; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_api_order_summary AS
 SELECT o.id,
    o.key,
    o.user_id,
    o.status_string,
    o.status,
    o.total_products,
    o.total_cost,
    COALESCE(d.items, (0)::bigint) AS detail_items,
    COALESCE(d.units, (0)::bigint) AS detail_units,
    COALESCE(d.amount, (0)::numeric) AS detail_amount,
    (round(o.total_cost, 2) = round(COALESCE(d.amount, (0)::numeric), 2)) AS amounts_match,
    o.creation_date,
    o.last_update
   FROM (public.tbb_orders o
     LEFT JOIN ( SELECT tbd_order_details.order_id,
            count(*) AS items,
            sum(tbd_order_details.quantity) AS units,
            sum(tbd_order_details.subtotal) AS amount
           FROM public.tbd_order_details
          GROUP BY tbd_order_details.order_id) d ON ((d.order_id = o.id)));


--
-- Name: vw_logs_sql_api; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_logs_sql_api AS
 SELECT (event_id)::text AS event_id,
    request_id,
    job_id,
    event_type,
    actor_id,
    COALESCE(actor_role, (
        CASE
            WHEN ((source)::text = ANY ((ARRAY['database'::character varying, 'legacy'::character varying])::text[])) THEN ('db:'::text || (db_user)::text)
            ELSE NULL::text
        END)::character varying) AS actor_role,
    db_user,
    operation_date AS occurred_at,
    ip,
    engine,
    table_name AS resource,
    record_id,
    upper((operation)::text) AS operation,
    method,
    endpoint,
    before_data AS before,
    after_data AS after,
    outcome,
    http_status,
    description,
    source,
    duration_ms,
    id AS seq
   FROM public.tb_logs l;


--
-- Name: vw_total_products_by_category; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_total_products_by_category AS
 WITH RECURSIVE categoryhierarchy AS (
         SELECT c.id AS category_id,
            (c.name)::character varying(500) AS category_path,
            1 AS category_level
           FROM public.tbc_categories c
          WHERE (c.sup_id_category IS NULL)
        UNION ALL
         SELECT c.id,
            ((((h.category_path)::text || ' -> '::text) || (c.name)::text))::character varying(500) AS "varchar",
            (h.category_level + 1)
           FROM (public.tbc_categories c
             JOIN categoryhierarchy h ON ((c.sup_id_category = h.category_id)))
        )
 SELECT ch.category_id,
    ch.category_path,
    ch.category_level,
    count(pc.product_id) AS total_products,
    count(*) FILTER (WHERE pc.status) AS total_active_products,
    count(*) FILTER (WHERE (pc.status IS FALSE)) AS total_inactive_products,
    (0)::bigint AS total_uncategorized_products
   FROM (categoryhierarchy ch
     LEFT JOIN public.tbd_products_categories pc ON ((pc.category_id = ch.category_id)))
  GROUP BY ch.category_id, ch.category_path, ch.category_level
UNION ALL
 SELECT NULL::integer AS category_id,
    'Sin categoría'::character varying AS category_path,
    0 AS category_level,
    count(p.id) AS total_products,
    count(*) FILTER (WHERE p.status) AS total_active_products,
    count(*) FILTER (WHERE (p.status IS FALSE)) AS total_inactive_products,
    count(p.id) AS total_uncategorized_products
   FROM public.tb_products p
  WHERE (NOT (EXISTS ( SELECT 1
           FROM public.tbd_products_categories pc
          WHERE (pc.product_id = p.id))));


--
-- Name: vw_trazabilidad_cancelaciones; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_cancelaciones AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tb_cancellations'::text);


--
-- Name: vw_trazabilidad_carrito_compras; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_carrito_compras AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbd_carts_items'::text);


--
-- Name: vw_trazabilidad_carritos; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_carritos AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tb_carts'::text);


--
-- Name: vw_trazabilidad_categorias; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_categorias AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbc_categories'::text);


--
-- Name: vw_trazabilidad_componentes_direccion; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_componentes_direccion AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbd_address_components'::text);


--
-- Name: vw_trazabilidad_detalle_ordenes; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_detalle_ordenes AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbd_order_details'::text);


--
-- Name: vw_trazabilidad_devoluciones; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_devoluciones AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tb_returns'::text);


--
-- Name: vw_trazabilidad_direcciones_usuario; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_direcciones_usuario AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tb_user_addresses'::text);


--
-- Name: vw_trazabilidad_envios; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_envios AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tb_shipments'::text);


--
-- Name: vw_trazabilidad_items_orden_vendedor; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_items_orden_vendedor AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbd_order_items'::text);


--
-- Name: vw_trazabilidad_lista_deseos; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_lista_deseos AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbd_users_wishlist_proudcts'::text);


--
-- Name: vw_trazabilidad_metodos_pago; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_metodos_pago AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbc_payment_methods'::text);


--
-- Name: vw_trazabilidad_metodos_pago_usuario; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_metodos_pago_usuario AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbd_user_payment_methods'::text);


--
-- Name: vw_trazabilidad_ordenes; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_ordenes AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbb_orders'::text);


--
-- Name: vw_trazabilidad_ordenes_vendedor; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_ordenes_vendedor AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tb_seller_orders'::text);


--
-- Name: vw_trazabilidad_pagos; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_pagos AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbd_payments'::text);


--
-- Name: vw_trazabilidad_personas; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_personas AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tb_people'::text);


--
-- Name: vw_trazabilidad_productos; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_productos AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tb_products'::text);


--
-- Name: vw_trazabilidad_productos_categorias; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_productos_categorias AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbd_products_categories'::text);


--
-- Name: vw_trazabilidad_reembolsos; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_reembolsos AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tb_refunds'::text);


--
-- Name: vw_trazabilidad_tipos_metodos_pago; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_tipos_metodos_pago AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbc_payment_methods_types'::text);


--
-- Name: vw_trazabilidad_transacciones_pago; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_transacciones_pago AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tb_payment_transactions'::text);


--
-- Name: vw_trazabilidad_users_offer_products; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_users_offer_products AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tbd_users_offer_products'::text);


--
-- Name: vw_trazabilidad_usuarios; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.vw_trazabilidad_usuarios AS
 SELECT id AS log_id,
    table_name,
    operation AS operacion,
    db_user AS usuario_bd,
    COALESCE(actor_role, (public.fn_pg_roles_of((db_user)::text))::character varying) AS roles,
    description AS detalle,
    operation_date,
    operation_status AS estado_operacion,
    request_id,
    actor_id,
    actor_role,
    outcome,
    source
   FROM public.tb_logs b
  WHERE ((table_name)::text = 'tb_users'::text);


--
-- Name: tb_cancellations pk_tb_cancellations; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_cancellations
    ADD CONSTRAINT pk_tb_cancellations PRIMARY KEY (id);


--
-- Name: tb_carts pk_tb_carts; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_carts
    ADD CONSTRAINT pk_tb_carts PRIMARY KEY (id);


--
-- Name: tb_logs pk_tb_logs; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_logs
    ADD CONSTRAINT pk_tb_logs PRIMARY KEY (id);


--
-- Name: tb_payment_transactions pk_tb_payment_transactions; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_payment_transactions
    ADD CONSTRAINT pk_tb_payment_transactions PRIMARY KEY (id);


--
-- Name: tb_people pk_tb_people; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_people
    ADD CONSTRAINT pk_tb_people PRIMARY KEY (person_id);


--
-- Name: tb_products pk_tb_products; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_products
    ADD CONSTRAINT pk_tb_products PRIMARY KEY (id);


--
-- Name: tb_refunds pk_tb_refunds; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_refunds
    ADD CONSTRAINT pk_tb_refunds PRIMARY KEY (id);


--
-- Name: tb_returns pk_tb_returns; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_returns
    ADD CONSTRAINT pk_tb_returns PRIMARY KEY (id);


--
-- Name: tb_seller_orders pk_tb_seller_orders; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_seller_orders
    ADD CONSTRAINT pk_tb_seller_orders PRIMARY KEY (id);


--
-- Name: tb_shipments pk_tb_shipments; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_shipments
    ADD CONSTRAINT pk_tb_shipments PRIMARY KEY (id);


--
-- Name: tb_user_addresses pk_tb_user_addresses; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_user_addresses
    ADD CONSTRAINT pk_tb_user_addresses PRIMARY KEY (id);


--
-- Name: tb_users pk_tb_users; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_users
    ADD CONSTRAINT pk_tb_users PRIMARY KEY (id);


--
-- Name: tbb_orders pk_tbb_orders; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbb_orders
    ADD CONSTRAINT pk_tbb_orders PRIMARY KEY (id);


--
-- Name: tbc_categories pk_tbc_categories; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbc_categories
    ADD CONSTRAINT pk_tbc_categories PRIMARY KEY (id);


--
-- Name: tbc_payment_methods pk_tbc_payment_methods; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbc_payment_methods
    ADD CONSTRAINT pk_tbc_payment_methods PRIMARY KEY (payment_method_id);


--
-- Name: tbc_payment_methods_types pk_tbc_payment_methods_types; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbc_payment_methods_types
    ADD CONSTRAINT pk_tbc_payment_methods_types PRIMARY KEY (id);


--
-- Name: tbd_address_components pk_tbd_address_components; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_address_components
    ADD CONSTRAINT pk_tbd_address_components PRIMARY KEY (id);


--
-- Name: tbd_carts_items pk_tbd_carts_items; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_carts_items
    ADD CONSTRAINT pk_tbd_carts_items PRIMARY KEY (cart_id, provider_id, product_id);


--
-- Name: tbd_order_details pk_tbd_order_details; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_order_details
    ADD CONSTRAINT pk_tbd_order_details PRIMARY KEY (order_detail_id);


--
-- Name: tbd_order_items pk_tbd_order_items; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_order_items
    ADD CONSTRAINT pk_tbd_order_items PRIMARY KEY (id);


--
-- Name: tbd_payments pk_tbd_payments; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_payments
    ADD CONSTRAINT pk_tbd_payments PRIMARY KEY (payment_id);


--
-- Name: tbd_products_categories pk_tbd_products_categories; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_products_categories
    ADD CONSTRAINT pk_tbd_products_categories PRIMARY KEY (category_id, product_id);


--
-- Name: tbd_user_payment_methods pk_tbd_user_payment_methods; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_user_payment_methods
    ADD CONSTRAINT pk_tbd_user_payment_methods PRIMARY KEY (id);


--
-- Name: tbd_users_offer_products pk_tbd_users_offer_products; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_users_offer_products
    ADD CONSTRAINT pk_tbd_users_offer_products PRIMARY KEY (product_offer_id);


--
-- Name: tbd_users_wishlist_proudcts pk_tbd_users_wishlist_proudcts; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_users_wishlist_proudcts
    ADD CONSTRAINT pk_tbd_users_wishlist_proudcts PRIMARY KEY (user_id, product_id);


--
-- Name: tb_carts uq_tb_carts_uk_cart_user; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_carts
    ADD CONSTRAINT uq_tb_carts_uk_cart_user UNIQUE (user_id);


--
-- Name: tb_logs uq_tb_logs_event_id; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_logs
    ADD CONSTRAINT uq_tb_logs_event_id UNIQUE (event_id);


--
-- Name: tb_products uq_tb_products_sku; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_products
    ADD CONSTRAINT uq_tb_products_sku UNIQUE (sku);


--
-- Name: tb_users uq_tb_users_email; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_users
    ADD CONSTRAINT uq_tb_users_email UNIQUE (email);


--
-- Name: tb_users uq_tb_users_nickname; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_users
    ADD CONSTRAINT uq_tb_users_nickname UNIQUE (nickname);


--
-- Name: tbb_orders uq_tbb_orders_uq_orders_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbb_orders
    ADD CONSTRAINT uq_tbb_orders_uq_orders_key UNIQUE (key);


--
-- Name: tbc_categories uq_tbc_categories_name; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbc_categories
    ADD CONSTRAINT uq_tbc_categories_name UNIQUE (name);


--
-- Name: tbc_payment_methods_types uq_tbc_payment_methods_types_code_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbc_payment_methods_types
    ADD CONSTRAINT uq_tbc_payment_methods_types_code_unique UNIQUE (code);


--
-- Name: tbc_payment_methods uq_tbc_payment_methods_uq_payment_method_name; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbc_payment_methods
    ADD CONSTRAINT uq_tbc_payment_methods_uq_payment_method_name UNIQUE (method_name);


--
-- Name: tbd_address_components uq_tbd_address_components_uk_address_component; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_address_components
    ADD CONSTRAINT uq_tbd_address_components_uk_address_component UNIQUE (address_id, id);


--
-- Name: tbd_payments uq_tbd_payments_uq_payment_transaction; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_payments
    ADD CONSTRAINT uq_tbd_payments_uq_payment_transaction UNIQUE (transaction_reference);


--
-- Name: tbd_user_payment_methods uq_tbd_user_payment_methods_uk_provider_method; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_user_payment_methods
    ADD CONSTRAINT uq_tbd_user_payment_methods_uk_provider_method UNIQUE (provider, provider_method_ref);


--
-- Name: tbd_users_offer_products uq_tbd_users_offer_products_uq_offer_user_product; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_users_offer_products
    ADD CONSTRAINT uq_tbd_users_offer_products_uq_offer_user_product UNIQUE (user_id, product_id);


--
-- Name: ix_tb_cancellations_idx_cancellations_payment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_cancellations_idx_cancellations_payment ON public.tb_cancellations USING btree (payment_id);


--
-- Name: ix_tb_cancellations_idx_cancellations_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_cancellations_idx_cancellations_user ON public.tb_cancellations USING btree (requested_by_user_id);


--
-- Name: ix_tb_logs_actor_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_logs_actor_date ON public.tb_logs USING btree (actor_id, operation_date DESC);


--
-- Name: ix_tb_logs_job_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_logs_job_id ON public.tb_logs USING btree (job_id) WHERE (job_id IS NOT NULL);


--
-- Name: ix_tb_logs_operation_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_logs_operation_date ON public.tb_logs USING btree (operation_date DESC, id DESC);


--
-- Name: ix_tb_logs_outcome_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_logs_outcome_date ON public.tb_logs USING btree (outcome, operation_date DESC);


--
-- Name: ix_tb_logs_request_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_logs_request_id ON public.tb_logs USING btree (request_id) WHERE (request_id IS NOT NULL);


--
-- Name: ix_tb_logs_role_op_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_logs_role_op_date ON public.tb_logs USING btree (actor_role, operation, operation_date DESC);


--
-- Name: ix_tb_logs_table_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_logs_table_date ON public.tb_logs USING btree (table_name, operation_date DESC);


--
-- Name: ix_tb_payment_transactions_idx_payment_transactions_payment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_payment_transactions_idx_payment_transactions_payment ON public.tb_payment_transactions USING btree (payment_id);


--
-- Name: ix_tb_people_idx_people_country; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_people_idx_people_country ON public.tb_people USING btree (country_code);


--
-- Name: ix_tb_people_idx_people_courtesy_title; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_people_idx_people_courtesy_title ON public.tb_people USING btree (courtesy_title_id);


--
-- Name: ix_tb_people_idx_people_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_people_idx_people_user ON public.tb_people USING btree (user_id);


--
-- Name: ix_tb_refunds_idx_refunds_cancellation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_refunds_idx_refunds_cancellation ON public.tb_refunds USING btree (cancellation_id);


--
-- Name: ix_tb_refunds_idx_refunds_payment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_refunds_idx_refunds_payment ON public.tb_refunds USING btree (payment_id);


--
-- Name: ix_tb_refunds_idx_refunds_return; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_refunds_idx_refunds_return ON public.tb_refunds USING btree (return_id);


--
-- Name: ix_tb_returns_idx_returns_payment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_returns_idx_returns_payment ON public.tb_returns USING btree (payment_id);


--
-- Name: ix_tb_returns_idx_returns_product; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_returns_idx_returns_product ON public.tb_returns USING btree (product_id);


--
-- Name: ix_tb_returns_idx_returns_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_returns_idx_returns_user ON public.tb_returns USING btree (user_id);


--
-- Name: ix_tb_seller_orders_seller_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_seller_orders_seller_id ON public.tb_seller_orders USING btree (seller_id);


--
-- Name: ix_tb_shipments_idx_shipments_payment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_shipments_idx_shipments_payment ON public.tb_shipments USING btree (payment_id);


--
-- Name: ix_tb_user_addresses_idx_user_addresses; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_user_addresses_idx_user_addresses ON public.tb_user_addresses USING btree (user_id);


--
-- Name: ix_tb_users_role; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tb_users_role ON public.tb_users USING btree (role);


--
-- Name: ix_tbb_orders_idx_orders_cart; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbb_orders_idx_orders_cart ON public.tbb_orders USING btree (cart_id);


--
-- Name: ix_tbb_orders_idx_orders_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbb_orders_idx_orders_user ON public.tbb_orders USING btree (user_id);


--
-- Name: ix_tbc_categories_fk_superior_category; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbc_categories_fk_superior_category ON public.tbc_categories USING btree (sup_id_category);


--
-- Name: ix_tbd_address_components_idx_address_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_address_components_idx_address_parent ON public.tbd_address_components USING btree (address_id, address_sup_id);


--
-- Name: ix_tbd_carts_items_idx_carts_items_product; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_carts_items_idx_carts_items_product ON public.tbd_carts_items USING btree (product_id);


--
-- Name: ix_tbd_carts_items_idx_carts_items_provider; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_carts_items_idx_carts_items_provider ON public.tbd_carts_items USING btree (provider_id);


--
-- Name: ix_tbd_order_details_idx_order_details_order; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_order_details_idx_order_details_order ON public.tbd_order_details USING btree (order_id);


--
-- Name: ix_tbd_order_details_idx_order_details_product; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_order_details_idx_order_details_product ON public.tbd_order_details USING btree (product_id);


--
-- Name: ix_tbd_order_items_product_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_order_items_product_id ON public.tbd_order_items USING btree (product_id);


--
-- Name: ix_tbd_order_items_provider_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_order_items_provider_id ON public.tbd_order_items USING btree (provider_id, product_id);


--
-- Name: ix_tbd_order_items_seller_order_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_order_items_seller_order_id ON public.tbd_order_items USING btree (seller_order_id);


--
-- Name: ix_tbd_payments_idx_payments_method; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_payments_idx_payments_method ON public.tbd_payments USING btree (payment_method_id);


--
-- Name: ix_tbd_payments_idx_payments_order; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_payments_idx_payments_order ON public.tbd_payments USING btree (order_id);


--
-- Name: ix_tbd_products_categories_fk_product; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_products_categories_fk_product ON public.tbd_products_categories USING btree (product_id);


--
-- Name: ix_tbd_user_payment_methods_payment_method_type_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_user_payment_methods_payment_method_type_id ON public.tbd_user_payment_methods USING btree (payment_method_type_id);


--
-- Name: ix_tbd_user_payment_methods_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_user_payment_methods_user_id ON public.tbd_user_payment_methods USING btree (user_id);


--
-- Name: ix_tbd_users_offer_products_idx_offer_product; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_users_offer_products_idx_offer_product ON public.tbd_users_offer_products USING btree (product_id);


--
-- Name: ix_tbd_users_offer_products_idx_offer_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_users_offer_products_idx_offer_user ON public.tbd_users_offer_products USING btree (user_id);


--
-- Name: ix_tbd_users_wishlist_proudcts_fk_products3; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_tbd_users_wishlist_proudcts_fk_products3 ON public.tbd_users_wishlist_proudcts USING btree (product_id);


--
-- Name: tb_cancellations trg_tb_cancellations_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_cancellations_after_delete AFTER DELETE ON public.tb_cancellations FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_cancellations trg_tb_cancellations_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_cancellations_after_insert AFTER INSERT ON public.tb_cancellations FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_cancellations trg_tb_cancellations_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_cancellations_after_update AFTER UPDATE ON public.tb_cancellations FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_carts trg_tb_carts_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_carts_after_delete AFTER DELETE ON public.tb_carts FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_carts trg_tb_carts_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_carts_after_insert AFTER INSERT ON public.tb_carts FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_carts trg_tb_carts_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_carts_after_update AFTER UPDATE ON public.tb_carts FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_logs trg_tb_logs_append_only; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_logs_append_only BEFORE DELETE OR UPDATE ON public.tb_logs FOR EACH ROW EXECUTE FUNCTION public.fn_tb_logs_append_only();


--
-- Name: tb_logs trg_tb_logs_no_truncate; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_logs_no_truncate BEFORE TRUNCATE ON public.tb_logs FOR EACH STATEMENT EXECUTE FUNCTION public.fn_tb_logs_append_only();


--
-- Name: tb_payment_transactions trg_tb_payment_transactions_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_payment_transactions_after_delete AFTER DELETE ON public.tb_payment_transactions FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_payment_transactions trg_tb_payment_transactions_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_payment_transactions_after_insert AFTER INSERT ON public.tb_payment_transactions FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_payment_transactions trg_tb_payment_transactions_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_payment_transactions_after_update AFTER UPDATE ON public.tb_payment_transactions FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_people trg_tb_people_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_people_after_delete AFTER DELETE ON public.tb_people FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('person_id');


--
-- Name: tb_people trg_tb_people_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_people_after_insert AFTER INSERT ON public.tb_people FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('person_id');


--
-- Name: tb_people trg_tb_people_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_people_after_update AFTER UPDATE ON public.tb_people FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('person_id');


--
-- Name: tb_products trg_tb_products_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_products_after_delete AFTER DELETE ON public.tb_products FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_products trg_tb_products_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_products_after_insert AFTER INSERT ON public.tb_products FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_products trg_tb_products_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_products_after_update AFTER UPDATE ON public.tb_products FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_refunds trg_tb_refunds_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_refunds_after_delete AFTER DELETE ON public.tb_refunds FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_refunds trg_tb_refunds_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_refunds_after_insert AFTER INSERT ON public.tb_refunds FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_refunds trg_tb_refunds_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_refunds_after_update AFTER UPDATE ON public.tb_refunds FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_returns trg_tb_returns_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_returns_after_delete AFTER DELETE ON public.tb_returns FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_returns trg_tb_returns_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_returns_after_insert AFTER INSERT ON public.tb_returns FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_returns trg_tb_returns_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_returns_after_update AFTER UPDATE ON public.tb_returns FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_seller_orders trg_tb_seller_orders_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_seller_orders_after_delete AFTER DELETE ON public.tb_seller_orders FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_seller_orders trg_tb_seller_orders_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_seller_orders_after_insert AFTER INSERT ON public.tb_seller_orders FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_seller_orders trg_tb_seller_orders_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_seller_orders_after_update AFTER UPDATE ON public.tb_seller_orders FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_shipments trg_tb_shipments_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_shipments_after_delete AFTER DELETE ON public.tb_shipments FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_shipments trg_tb_shipments_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_shipments_after_insert AFTER INSERT ON public.tb_shipments FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_shipments trg_tb_shipments_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_shipments_after_update AFTER UPDATE ON public.tb_shipments FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_user_addresses trg_tb_user_addresses_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_user_addresses_after_delete AFTER DELETE ON public.tb_user_addresses FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_user_addresses trg_tb_user_addresses_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_user_addresses_after_insert AFTER INSERT ON public.tb_user_addresses FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_user_addresses trg_tb_user_addresses_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_user_addresses_after_update AFTER UPDATE ON public.tb_user_addresses FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_users trg_tb_users_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_users_after_delete AFTER DELETE ON public.tb_users FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_users trg_tb_users_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_users_after_insert AFTER INSERT ON public.tb_users FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tb_users trg_tb_users_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tb_users_after_update AFTER UPDATE ON public.tb_users FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbb_orders trg_tbb_orders_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbb_orders_after_delete AFTER DELETE ON public.tbb_orders FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbb_orders trg_tbb_orders_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbb_orders_after_insert AFTER INSERT ON public.tbb_orders FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbb_orders trg_tbb_orders_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbb_orders_after_update AFTER UPDATE ON public.tbb_orders FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbc_categories trg_tbc_categories_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbc_categories_after_delete AFTER DELETE ON public.tbc_categories FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbc_categories trg_tbc_categories_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbc_categories_after_insert AFTER INSERT ON public.tbc_categories FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbc_categories trg_tbc_categories_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbc_categories_after_update AFTER UPDATE ON public.tbc_categories FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbc_payment_methods trg_tbc_payment_methods_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbc_payment_methods_after_delete AFTER DELETE ON public.tbc_payment_methods FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('payment_method_id');


--
-- Name: tbc_payment_methods trg_tbc_payment_methods_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbc_payment_methods_after_insert AFTER INSERT ON public.tbc_payment_methods FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('payment_method_id');


--
-- Name: tbc_payment_methods trg_tbc_payment_methods_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbc_payment_methods_after_update AFTER UPDATE ON public.tbc_payment_methods FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('payment_method_id');


--
-- Name: tbc_payment_methods_types trg_tbc_payment_methods_types_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbc_payment_methods_types_after_delete AFTER DELETE ON public.tbc_payment_methods_types FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbc_payment_methods_types trg_tbc_payment_methods_types_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbc_payment_methods_types_after_insert AFTER INSERT ON public.tbc_payment_methods_types FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbc_payment_methods_types trg_tbc_payment_methods_types_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbc_payment_methods_types_after_update AFTER UPDATE ON public.tbc_payment_methods_types FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbd_address_components trg_tbd_address_components_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_address_components_after_delete AFTER DELETE ON public.tbd_address_components FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbd_address_components trg_tbd_address_components_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_address_components_after_insert AFTER INSERT ON public.tbd_address_components FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbd_address_components trg_tbd_address_components_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_address_components_after_update AFTER UPDATE ON public.tbd_address_components FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbd_carts_items trg_tbd_carts_items_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_carts_items_after_delete AFTER DELETE ON public.tbd_carts_items FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('cart_id', 'provider_id', 'product_id');


--
-- Name: tbd_carts_items trg_tbd_carts_items_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_carts_items_after_insert AFTER INSERT ON public.tbd_carts_items FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('cart_id', 'provider_id', 'product_id');


--
-- Name: tbd_carts_items trg_tbd_carts_items_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_carts_items_after_update AFTER UPDATE ON public.tbd_carts_items FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('cart_id', 'provider_id', 'product_id');


--
-- Name: tbd_order_details trg_tbd_order_details_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_order_details_after_delete AFTER DELETE ON public.tbd_order_details FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('order_detail_id');


--
-- Name: tbd_order_details trg_tbd_order_details_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_order_details_after_insert AFTER INSERT ON public.tbd_order_details FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('order_detail_id');


--
-- Name: tbd_order_details trg_tbd_order_details_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_order_details_after_update AFTER UPDATE ON public.tbd_order_details FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('order_detail_id');


--
-- Name: tbd_order_items trg_tbd_order_items_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_order_items_after_delete AFTER DELETE ON public.tbd_order_items FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbd_order_items trg_tbd_order_items_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_order_items_after_insert AFTER INSERT ON public.tbd_order_items FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbd_order_items trg_tbd_order_items_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_order_items_after_update AFTER UPDATE ON public.tbd_order_items FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbd_payments trg_tbd_payments_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_payments_after_delete AFTER DELETE ON public.tbd_payments FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('payment_id');


--
-- Name: tbd_payments trg_tbd_payments_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_payments_after_insert AFTER INSERT ON public.tbd_payments FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('payment_id');


--
-- Name: tbd_payments trg_tbd_payments_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_payments_after_update AFTER UPDATE ON public.tbd_payments FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('payment_id');


--
-- Name: tbd_products_categories trg_tbd_products_categories_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_products_categories_after_delete AFTER DELETE ON public.tbd_products_categories FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('category_id', 'product_id');


--
-- Name: tbd_products_categories trg_tbd_products_categories_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_products_categories_after_insert AFTER INSERT ON public.tbd_products_categories FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('category_id', 'product_id');


--
-- Name: tbd_products_categories trg_tbd_products_categories_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_products_categories_after_update AFTER UPDATE ON public.tbd_products_categories FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('category_id', 'product_id');


--
-- Name: tbd_user_payment_methods trg_tbd_user_payment_methods_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_user_payment_methods_after_delete AFTER DELETE ON public.tbd_user_payment_methods FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbd_user_payment_methods trg_tbd_user_payment_methods_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_user_payment_methods_after_insert AFTER INSERT ON public.tbd_user_payment_methods FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbd_user_payment_methods trg_tbd_user_payment_methods_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_user_payment_methods_after_update AFTER UPDATE ON public.tbd_user_payment_methods FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('id');


--
-- Name: tbd_users_offer_products trg_tbd_users_offer_products_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_users_offer_products_after_delete AFTER DELETE ON public.tbd_users_offer_products FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('product_offer_id');


--
-- Name: tbd_users_offer_products trg_tbd_users_offer_products_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_users_offer_products_after_insert AFTER INSERT ON public.tbd_users_offer_products FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('product_offer_id');


--
-- Name: tbd_users_offer_products trg_tbd_users_offer_products_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_users_offer_products_after_update AFTER UPDATE ON public.tbd_users_offer_products FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('product_offer_id');


--
-- Name: tbd_users_wishlist_proudcts trg_tbd_users_wishlist_proudcts_after_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_users_wishlist_proudcts_after_delete AFTER DELETE ON public.tbd_users_wishlist_proudcts FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('user_id', 'product_id');


--
-- Name: tbd_users_wishlist_proudcts trg_tbd_users_wishlist_proudcts_after_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_users_wishlist_proudcts_after_insert AFTER INSERT ON public.tbd_users_wishlist_proudcts FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('user_id', 'product_id');


--
-- Name: tbd_users_wishlist_proudcts trg_tbd_users_wishlist_proudcts_after_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tbd_users_wishlist_proudcts_after_update AFTER UPDATE ON public.tbd_users_wishlist_proudcts FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row('user_id', 'product_id');


--
-- Name: tb_user_addresses fk_addresses_users; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_user_addresses
    ADD CONSTRAINT fk_addresses_users FOREIGN KEY (user_id) REFERENCES public.tb_users(id);


--
-- Name: tb_cancellations fk_cancellations_payment; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_cancellations
    ADD CONSTRAINT fk_cancellations_payment FOREIGN KEY (payment_id) REFERENCES public.tbd_payments(payment_id);


--
-- Name: tb_cancellations fk_cancellations_user; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_cancellations
    ADD CONSTRAINT fk_cancellations_user FOREIGN KEY (requested_by_user_id) REFERENCES public.tb_users(id);


--
-- Name: tbd_carts_items fk_carts_items_cart; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_carts_items
    ADD CONSTRAINT fk_carts_items_cart FOREIGN KEY (cart_id) REFERENCES public.tb_carts(id);


--
-- Name: tbd_carts_items fk_carts_items_product; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_carts_items
    ADD CONSTRAINT fk_carts_items_product FOREIGN KEY (product_id) REFERENCES public.tb_products(id);


--
-- Name: tbd_carts_items fk_carts_items_provider; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_carts_items
    ADD CONSTRAINT fk_carts_items_provider FOREIGN KEY (provider_id) REFERENCES public.tb_users(id);


--
-- Name: tbd_products_categories fk_category; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_products_categories
    ADD CONSTRAINT fk_category FOREIGN KEY (category_id) REFERENCES public.tbc_categories(id);


--
-- Name: tbd_address_components fk_component_address; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_address_components
    ADD CONSTRAINT fk_component_address FOREIGN KEY (address_id) REFERENCES public.tb_user_addresses(id) ON DELETE RESTRICT;


--
-- Name: tbd_address_components fk_component_parent; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_address_components
    ADD CONSTRAINT fk_component_parent FOREIGN KEY (address_id, address_sup_id) REFERENCES public.tbd_address_components(address_id, id) ON DELETE RESTRICT;


--
-- Name: tbd_users_offer_products fk_offer_product; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_users_offer_products
    ADD CONSTRAINT fk_offer_product FOREIGN KEY (product_id) REFERENCES public.tb_products(id);


--
-- Name: tbd_users_offer_products fk_offer_user; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_users_offer_products
    ADD CONSTRAINT fk_offer_user FOREIGN KEY (user_id) REFERENCES public.tb_users(id);


--
-- Name: tbd_order_details fk_order_details_order; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_order_details
    ADD CONSTRAINT fk_order_details_order FOREIGN KEY (order_id) REFERENCES public.tbb_orders(id);


--
-- Name: tbd_order_details fk_order_details_product; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_order_details
    ADD CONSTRAINT fk_order_details_product FOREIGN KEY (product_id) REFERENCES public.tb_products(id);


--
-- Name: tbb_orders fk_orders_cart; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbb_orders
    ADD CONSTRAINT fk_orders_cart FOREIGN KEY (cart_id) REFERENCES public.tb_carts(id);


--
-- Name: tbb_orders fk_orders_user; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbb_orders
    ADD CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES public.tb_users(id);


--
-- Name: tb_payment_transactions fk_payment_transactions_payment; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_payment_transactions
    ADD CONSTRAINT fk_payment_transactions_payment FOREIGN KEY (payment_id) REFERENCES public.tbd_payments(payment_id);


--
-- Name: tbd_payments fk_payments_method; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_payments
    ADD CONSTRAINT fk_payments_method FOREIGN KEY (payment_method_id) REFERENCES public.tbc_payment_methods(payment_method_id);


--
-- Name: tbd_payments fk_payments_order; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_payments
    ADD CONSTRAINT fk_payments_order FOREIGN KEY (order_id) REFERENCES public.tbb_orders(id);


--
-- Name: tb_people fk_people_users; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_people
    ADD CONSTRAINT fk_people_users FOREIGN KEY (user_id) REFERENCES public.tb_users(id);


--
-- Name: tbd_products_categories fk_product; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_products_categories
    ADD CONSTRAINT fk_product FOREIGN KEY (product_id) REFERENCES public.tb_products(id);


--
-- Name: tbd_users_wishlist_proudcts fk_products3; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_users_wishlist_proudcts
    ADD CONSTRAINT fk_products3 FOREIGN KEY (product_id) REFERENCES public.tb_products(id);


--
-- Name: tb_refunds fk_refunds_cancellation; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_refunds
    ADD CONSTRAINT fk_refunds_cancellation FOREIGN KEY (cancellation_id) REFERENCES public.tb_cancellations(id);


--
-- Name: tb_refunds fk_refunds_payment; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_refunds
    ADD CONSTRAINT fk_refunds_payment FOREIGN KEY (payment_id) REFERENCES public.tbd_payments(payment_id);


--
-- Name: tb_refunds fk_refunds_return; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_refunds
    ADD CONSTRAINT fk_refunds_return FOREIGN KEY (return_id) REFERENCES public.tb_returns(id);


--
-- Name: tb_returns fk_returns_payment; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_returns
    ADD CONSTRAINT fk_returns_payment FOREIGN KEY (payment_id) REFERENCES public.tbd_payments(payment_id);


--
-- Name: tb_returns fk_returns_product; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_returns
    ADD CONSTRAINT fk_returns_product FOREIGN KEY (product_id) REFERENCES public.tb_products(id);


--
-- Name: tb_returns fk_returns_user; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_returns
    ADD CONSTRAINT fk_returns_user FOREIGN KEY (user_id) REFERENCES public.tb_users(id);


--
-- Name: tb_shipments fk_shipments_payment; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_shipments
    ADD CONSTRAINT fk_shipments_payment FOREIGN KEY (payment_id) REFERENCES public.tbd_payments(payment_id);


--
-- Name: tbc_categories fk_superior_category; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbc_categories
    ADD CONSTRAINT fk_superior_category FOREIGN KEY (sup_id_category) REFERENCES public.tbc_categories(id);


--
-- Name: tbd_users_wishlist_proudcts fk_user2; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_users_wishlist_proudcts
    ADD CONSTRAINT fk_user2 FOREIGN KEY (user_id) REFERENCES public.tb_users(id);


--
-- Name: tb_carts tb_carts_ibfk_1; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_carts
    ADD CONSTRAINT tb_carts_ibfk_1 FOREIGN KEY (user_id) REFERENCES public.tb_users(id);


--
-- Name: tb_seller_orders tb_seller_orders_ibfk_1; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tb_seller_orders
    ADD CONSTRAINT tb_seller_orders_ibfk_1 FOREIGN KEY (seller_id) REFERENCES public.tb_users(id);


--
-- Name: tbd_order_items tbd_order_items_ibfk_1; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_order_items
    ADD CONSTRAINT tbd_order_items_ibfk_1 FOREIGN KEY (seller_order_id) REFERENCES public.tb_seller_orders(id);


--
-- Name: tbd_order_items tbd_order_items_ibfk_2; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_order_items
    ADD CONSTRAINT tbd_order_items_ibfk_2 FOREIGN KEY (provider_id, product_id) REFERENCES public.tbd_users_offer_products(user_id, product_id);


--
-- Name: tbd_user_payment_methods tbd_user_payment_methods_ibfk_1; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_user_payment_methods
    ADD CONSTRAINT tbd_user_payment_methods_ibfk_1 FOREIGN KEY (user_id) REFERENCES public.tb_users(id);


--
-- Name: tbd_user_payment_methods tbd_user_payment_methods_ibfk_2; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tbd_user_payment_methods
    ADD CONSTRAINT tbd_user_payment_methods_ibfk_2 FOREIGN KEY (payment_method_type_id) REFERENCES public.tbc_payment_methods_types(id);


--
-- PostgreSQL database dump complete
--

\unrestrict gKdUUr5y7wKSHew0KrtwbSk3y5P3DVLTTfBpT5OnqGLZ5GRTDPeFCa8X9Y72sRb

