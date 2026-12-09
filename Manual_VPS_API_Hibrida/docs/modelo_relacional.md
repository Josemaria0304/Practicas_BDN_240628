# Modelo relacional (MR) · db_test_u2 desplegado

Generado de information_schema después de las migraciones de la Unidad 3: 25 tablas, 36 llaves foráneas. Pégalo en un visor Mermaid o úsalo como referencia para Archify; el DDL exacto está en `ddl_db_test_u2.sql`.

```mermaid
erDiagram
    tbd_payments ||--o{ tb_cancellations : "payment_id"
    tb_users ||--o{ tb_cancellations : "requested_by_user_id"
    tb_users ||--o{ tb_carts : "user_id"
    tbd_payments ||--o{ tb_payment_transactions : "payment_id"
    tb_users ||--o{ tb_people : "user_id"
    tb_cancellations |o--o{ tb_refunds : "cancellation_id"
    tbd_payments ||--o{ tb_refunds : "payment_id"
    tb_returns |o--o{ tb_refunds : "return_id"
    tbd_payments ||--o{ tb_returns : "payment_id"
    tb_products ||--o{ tb_returns : "product_id"
    tb_users ||--o{ tb_returns : "user_id"
    tb_users ||--o{ tb_seller_orders : "seller_id"
    tbd_payments ||--o{ tb_shipments : "payment_id"
    tb_users ||--o{ tb_user_addresses : "user_id"
    tb_carts |o--o{ tbb_orders : "cart_id"
    tb_users ||--o{ tbb_orders : "user_id"
    tbc_categories ||--o{ tbc_categories : "sup_id_category"
    tb_user_addresses ||--o{ tbd_address_components : "address_id"
    tbd_address_components ||--o{ tbd_address_components : "address_id,address_sup_id"
    tb_carts ||--o{ tbd_carts_items : "cart_id"
    tb_products ||--o{ tbd_carts_items : "product_id"
    tb_users ||--o{ tbd_carts_items : "provider_id"
    tbb_orders ||--o{ tbd_order_details : "order_id"
    tb_products ||--o{ tbd_order_details : "product_id"
    tbd_users_offer_products ||--o{ tbd_order_items : "product_id,provider_id"
    tb_seller_orders ||--o{ tbd_order_items : "seller_order_id"
    tbb_orders ||--o{ tbd_payments : "order_id"
    tbc_payment_methods ||--o{ tbd_payments : "payment_method_id"
    tbc_categories ||--o{ tbd_products_categories : "category_id"
    tb_products ||--o{ tbd_products_categories : "product_id"
    tbc_payment_methods_types ||--o{ tbd_user_payment_methods : "payment_method_type_id"
    tb_users ||--o{ tbd_user_payment_methods : "user_id"
    tb_products ||--o{ tbd_users_offer_products : "product_id"
    tb_users |o--o{ tbd_users_offer_products : "user_id"
    tb_products ||--o{ tbd_users_wishlist_proudcts : "product_id"
    tb_users ||--o{ tbd_users_wishlist_proudcts : "user_id"
    tb_cancellations {
        integer id PK
        integer payment_id FK
        integer requested_by_user_id FK
        text reason
        varchar cancellation_status
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tb_carts {
        integer id PK
        integer user_id FK
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tb_logs {
        integer id PK
        varchar table_name
        varchar operation
        varchar db_user
        text description
        timestamp operation_date
        boolean operation_status
        uuid event_id UK
        varchar request_id
        varchar job_id
        varchar event_type
        integer actor_id
        varchar actor_role
        varchar ip
        varchar engine
        varchar record_id
        varchar method
        varchar endpoint
        jsonb before_data
        jsonb after_data
        varchar outcome
        smallint http_status
        varchar source
        integer duration_ms
    }
    tb_payment_transactions {
        integer id PK
        integer payment_id FK
        varchar transaction_type
        numeric amount
        varchar currency
        varchar gateway_transaction_id
        text gateway_response
        varchar operation_status
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tb_people {
        bigint person_id PK
        integer user_id FK
        character courtesy_title_id
        varchar given_names
        varchar family_names
        date birth_date
        varchar gender
        character country_code
        varchar phone
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tb_products {
        integer id PK
        varchar sku UK
        varchar name
        text description
        numeric current_price
        integer current_stock
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tb_refunds {
        integer id PK
        integer payment_id FK
        integer cancellation_id FK
        integer return_id FK
        numeric refund_amount
        text refund_reason
        varchar refund_status
        varchar gateway_refund_id
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tb_returns {
        integer id PK
        integer payment_id FK
        integer product_id FK
        integer user_id FK
        integer quantity
        text return_reason
        varchar return_status
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tb_seller_orders {
        integer id PK
        integer seller_id FK
        numeric subtotal
        numeric shipping_cost
        varchar fulfillment_status
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tb_shipments {
        integer id PK
        integer payment_id FK
        varchar shipping_company
        varchar tracking_number
        numeric shipping_cost
        varchar shipping_status
        timestamp shipped_date
        timestamp estimated_delivery_date
        timestamp actual_delivery_date
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tb_user_addresses {
        bigint id PK
        integer user_id FK
        varchar address_label
        varchar recipient_name
        varchar recipient_phone
        varchar delivery_instructions
        numeric latitude
        numeric longitude
        smallint is_default
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tb_users {
        integer id PK
        varchar email UK
        varchar nickname UK
        varchar password
        timestamp creation_date
        timestamp last_update
        timestamp last_login
        boolean status
        varchar role
    }
    tbb_orders {
        integer id PK
        varchar key UK
        integer user_id FK
        integer cart_id FK
        integer total_products
        numeric total_cost
        varchar status_string
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tbc_categories {
        integer id PK
        varchar name UK
        text description
        integer sup_id_category FK
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tbc_payment_methods {
        integer payment_method_id PK
        varchar method_name UK
        varchar description
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tbc_payment_methods_types {
        integer id PK
        varchar code UK
        text description
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tbd_address_components {
        bigint id PK
        bigint address_id FK
        varchar value
        varchar component_type
        boolean status
        bigint address_sup_id FK
        timestamp creation_date
        timestamp last_update
    }
    tbd_carts_items {
        integer cart_id PK
        integer provider_id PK
        integer product_id PK
        integer quantity
        timestamp creation_date
    }
    tbd_order_details {
        integer order_detail_id PK
        integer order_id FK
        integer product_id FK
        integer quantity
        numeric unit_price
        numeric subtotal
        timestamp creation_date
        timestamp last_update
    }
    tbd_order_items {
        integer id PK
        integer seller_order_id FK
        integer product_id FK
        integer provider_id FK
        varchar product_name
        integer quantity
        numeric unit_price
        numeric subtotal
        timestamp creation_date
    }
    tbd_payments {
        integer payment_id PK
        integer order_id FK
        integer payment_method_id FK
        numeric amount
        varchar payment_status
        varchar transaction_reference UK
        timestamp payment_date
        timestamp creation_date
        timestamp last_update
    }
    tbd_products_categories {
        integer category_id PK
        integer product_id PK
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tbd_user_payment_methods {
        bigint id PK
        integer user_id FK
        integer payment_method_type_id FK
        varchar provider UK
        varchar provider_method_ref UK
        varchar label
        character last_four
        smallint is_default
        boolean status
        timestamp creation_date
        timestamp last_update
    }
    tbd_users_offer_products {
        integer product_offer_id PK
        integer user_id FK
        integer product_id FK
        varchar type_ownership
        integer available_stock
        boolean status
        timestamp creation_date
        timestamp available_date
        timestamp last_update
    }
    tbd_users_wishlist_proudcts {
        integer user_id PK
        integer product_id PK
        boolean status
        timestamp creation_date
        timestamp last_update
    }
```
