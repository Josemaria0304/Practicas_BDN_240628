# Catálogo de endpoints (/api/v1)

| Método | Ruta | Etiqueta | Roles | Propósito |
|---|---|---|---|---|
| GET | `/users/{id}/profile` | Integración híbrida | buyer, common, seller, superadmin, admin, support | Perfil: usuario y persona (PostgreSQL) + domicilios (MongoDB) |
| GET | `/products/{id}/detail` | Integración híbrida | público (+JWT opcional) | Producto (PostgreSQL) + reseñas, calificación promedio y conteo (MongoDB) |
| GET | `/orders/{id}/detail` | Integración híbrida | buyer, seller, superadmin, admin, support | Pedido, partidas, pagos y envíos (PostgreSQL) + historial de seguimiento (MongoDB) |
| POST | `/maintenance/reconcile` | Integración híbrida | superadmin, admin | Reconciliar: crear seguimientos pendientes y vaciar el spool de auditoría |
| GET | `/maintenance/consistency` | Integración híbrida | superadmin, admin | Verificar referencias SQL ↔ NoSQL (documentos huérfanos) |
| POST | `/auth/login` | Auth | público | Iniciar sesión y obtener un JWT |
| POST | `/auth/register` | Auth | público | Registro público de cuenta (siempre rol buyer) |
| GET | `/auth/me` | Auth | autenticado | Datos del usuario del token |
| POST | `/users` | Usuarios | superadmin, admin | Crear usuario (flujo administrativo) |
| GET | `/users` | Usuarios | superadmin, admin, support | Listar usuarios con filtros y paginación |
| GET | `/users/{id}` | Usuarios | autenticado | Consultar un usuario |
| PATCH | `/users/{id}` | Usuarios | autenticado | Actualizar perfil (campos permitidos) |
| PATCH | `/users/{id}/role` | Usuarios | superadmin, admin | Cambiar el rol de un usuario (gestión de roles) |
| DELETE | `/users/{id}` | Usuarios | superadmin, admin | Baja lógica de usuario (status = false) |
| GET | `/users/{uid}/cart` | Carrito y deseos | buyer, superadmin, admin, support | Ver el carrito del usuario |
| PUT | `/users/{uid}/cart/items/{productId}` | Carrito y deseos | buyer | Agregar o cambiar la cantidad de un producto en el carrito |
| DELETE | `/users/{uid}/cart/items/{productId}` | Carrito y deseos | buyer | Quitar un producto del carrito |
| GET | `/users/{uid}/wishlist` | Carrito y deseos | buyer, common, superadmin, admin | Ver lista de deseos |
| PUT | `/users/{uid}/wishlist/{productId}` | Carrito y deseos | buyer, common | Agregar producto a la lista de deseos |
| DELETE | `/users/{uid}/wishlist/{productId}` | Carrito y deseos | buyer, common | Quitar de la lista de deseos (tabla puente: borrado físico) |
| GET | `/users/{uid}/payment-methods` | Pagos | buyer, superadmin, admin | Métodos de pago guardados (sin datos sensibles) |
| POST | `/users/{uid}/payment-methods` | Pagos | buyer | Guardar método de pago tokenizado |
| DELETE | `/users/{uid}/payment-methods/{id}` | Pagos | buyer, superadmin, admin | Baja lógica de un método de pago |
| GET | `/payment-methods` | Pagos | público (+JWT opcional) | Catálogo tbc_payment_methods |
| POST | `/payment-methods` | Pagos | superadmin, admin | Agregar a tbc_payment_methods |
| PATCH | `/payment-methods/{id}` | Pagos | superadmin, admin | Actualizar o desactivar en tbc_payment_methods |
| GET | `/payment-method-types` | Pagos | público (+JWT opcional) | Catálogo tbc_payment_methods_types |
| POST | `/payment-method-types` | Pagos | superadmin, admin | Agregar a tbc_payment_methods_types |
| PATCH | `/payment-method-types/{id}` | Pagos | superadmin, admin | Actualizar o desactivar en tbc_payment_methods_types |
| GET | `/users/{uid}/address-book` | Usuarios | buyer, common, superadmin, admin, support | Libreta de direcciones SQL con sus componentes |
| POST | `/users/{uid}/address-book` | Usuarios | buyer, common | Agregar dirección con componentes (una transacción) |
| PATCH | `/users/{uid}/address-book/{id}` | Usuarios | buyer, common | Actualizar dirección SQL |
| DELETE | `/users/{uid}/address-book/{id}` | Usuarios | buyer, common, superadmin, admin | Baja lógica de dirección SQL (y sus componentes) |
| GET | `/products` | Catálogo | público (+JWT opcional) | Listar catálogo con filtros, orden y paginación |
| GET | `/products/{id}` | Catálogo | público (+JWT opcional) | Consultar un producto |
| POST | `/products` | Catálogo | seller, superadmin, admin | Crear producto asociado a su vendedor y categorías válidas |
| PATCH | `/products/{id}` | Catálogo | seller, superadmin, admin | Actualizar precio, existencia u otros campos permitidos |
| DELETE | `/products/{id}` | Catálogo | seller, superadmin, admin | Baja lógica de producto (preserva integridad referencial) |
| GET | `/products/{id}/offers` | Catálogo | público (+JWT opcional) | Vendedores que ofrecen el producto |
| POST | `/products/{id}/offers` | Catálogo | seller | Ofrecer un producto existente como Reseller o Distributor |
| PUT | `/products/{id}/categories/{categoryId}` | Catálogo | seller, superadmin, admin, support | Asignar una categoría al producto |
| DELETE | `/products/{id}/categories/{categoryId}` | Catálogo | seller, superadmin, admin, support | Quitar una categoría del producto (tabla puente: borrado físico) |
| GET | `/categories` | Catálogo | público (+JWT opcional) | Listar categorías con ruta jerárquica y conteo de productos |
| GET | `/categories/{id}` | Catálogo | público (+JWT opcional) | Consultar una categoría |
| POST | `/categories` | Catálogo | superadmin, admin, support | Crear categoría |
| PATCH | `/categories/{id}` | Catálogo | superadmin, admin, support | Actualizar categoría |
| DELETE | `/categories/{id}` | Catálogo | superadmin, admin | Baja lógica de categoría |
| POST | `/orders` | Pedidos | buyer | Crear pedido (SQL) e inicializar su seguimiento (MongoDB) — operación híbrida |
| GET | `/orders` | Pedidos | buyer, seller, superadmin, admin, support | Listar pedidos autorizados |
| GET | `/orders/{id}` | Pedidos | buyer, seller, superadmin, admin, support | Consultar pedido con su detalle (recurso compuesto) |
| PATCH | `/orders/{id}/status` | Pedidos | buyer, seller, superadmin, admin, support | Cambiar estado del pedido (SQL) y registrar el evento en el seguimiento (MongoDB) |
| GET | `/orders/{oid}/payments` | Pagos | buyer, superadmin, admin, support | Pagos del pedido |
| POST | `/orders/{oid}/payments` | Pagos | buyer | Pagar un pedido (pasarela simulada) |
| GET | `/payments/{id}/transactions` | Pagos | buyer, superadmin, admin, support | Transacciones de pasarela del pago (sin respuesta cruda del gateway) |
| POST | `/payments/{id}/transactions` | Pagos | superadmin, admin | Registrar transacción de pasarela (autorización, reembolso, anulación) |
| GET | `/orders/{oid}/shipments` | Pedidos | buyer, seller, superadmin, admin, support | Envíos logísticos SQL del pedido (tb_shipments) |
| POST | `/payments/{id}/shipments` | Pedidos | superadmin, admin, support | Registrar envío logístico de un pago |
| PATCH | `/shipments/{id}` | Pedidos | superadmin, admin, support | Actualizar envío logístico SQL |
| GET | `/cancellations` | Postventa | buyer, superadmin, admin, support | Listar cancelaciones |
| GET | `/returns` | Postventa | buyer, superadmin, admin, support | Listar devoluciones |
| GET | `/refunds` | Postventa | buyer, superadmin, admin, support | Listar reembolsos |
| POST | `/payments/{id}/cancellations` | Postventa | buyer | Solicitar cancelación de un pago |
| POST | `/payments/{id}/returns` | Postventa | buyer | Solicitar devolución de un producto entregado |
| PATCH | `/cancellations/{id}` | Postventa | superadmin, admin, support | Avanzar estado en tb_cancellations |
| PATCH | `/returns/{id}` | Postventa | superadmin, admin, support | Avanzar estado en tb_returns |
| PATCH | `/refunds/{id}` | Postventa | superadmin, admin | Avanzar estado en tb_refunds |
| POST | `/refunds` | Postventa | superadmin, admin | Crear reembolso ligado a una cancelación aprobada o a una devolución aceptada |
| GET | `/seller-orders` | Vendedores | seller, superadmin, admin, support | Órdenes de surtido del vendedor |
| GET | `/seller-orders/{id}` | Vendedores | seller, superadmin, admin, support | Orden de vendedor con sus artículos |
| POST | `/seller-orders` | Vendedores | seller | Crear orden de surtido con productos propios |
| PATCH | `/seller-orders/{id}/status` | Vendedores | seller, superadmin, admin | Avanzar el surtido |
| GET | `/users/{uid}/addresses` | NoSQL · Domicilios | buyer, common, superadmin, admin, support | Listar domicilios (MongoDB) del usuario |
| GET | `/users/{uid}/addresses/{id}` | NoSQL · Domicilios | buyer, common, superadmin, admin, support | Consultar un domicilio |
| POST | `/users/{uid}/addresses` | NoSQL · Domicilios | buyer, common, superadmin, admin | Crear domicilio de un usuario existente en PostgreSQL |
| PATCH | `/users/{uid}/addresses/{id}` | NoSQL · Domicilios | buyer, common, superadmin, admin | Editar domicilio (verifica que pertenece al usuario de la ruta) |
| DELETE | `/users/{uid}/addresses/{id}` | NoSQL · Domicilios | buyer, common, superadmin, admin | Eliminar domicilio |
| GET | `/products/{pid}/reviews` | NoSQL · Reseñas | público (+JWT opcional) | Reseñas del producto (público) con filtros, orden y paginación |
| GET | `/products/{pid}/reviews/{id}` | NoSQL · Reseñas | público (+JWT opcional) | Consultar una reseña |
| POST | `/products/{pid}/reviews` | NoSQL · Reseñas | buyer | Publicar reseña (autor = usuario del token) |
| PATCH | `/products/{pid}/reviews/{id}` | NoSQL · Reseñas | buyer, superadmin, admin | Editar reseña propia (o moderar si eres admin/superadmin) |
| DELETE | `/products/{pid}/reviews/{id}` | NoSQL · Reseñas | buyer, superadmin, admin | Eliminar reseña (autor o moderación) |
| GET | `/orders/{oid}/tracking` | NoSQL · Seguimiento | buyer, seller, superadmin, admin, support | Historial de seguimiento del pedido (eventos en orden cronológico) |
| GET | `/orders/{oid}/tracking/{id}` | NoSQL · Seguimiento | buyer, seller, superadmin, admin, support | Un paquete del seguimiento |
| POST | `/orders/{oid}/tracking` | NoSQL · Seguimiento | seller, superadmin, admin, support | Crear seguimiento (paquete adicional) de un pedido existente |
| PATCH | `/orders/{oid}/tracking/{id}` | NoSQL · Seguimiento | seller, superadmin, admin, support | Agregar evento al seguimiento (conserva el historial) |
| DELETE | `/orders/{oid}/tracking/{id}` | NoSQL · Seguimiento | superadmin | Eliminar seguimiento (solo corrección autorizada por superadmin) |
| POST | `/simulation/full` | Simulación | superadmin | Simulación coordinada respetando dependencias |
| POST | `/simulation/users` | Simulación | superadmin | Usuarios (tb_users + tb_people) con roles y estados válidos |
| POST | `/simulation/products` | Simulación | superadmin | Productos con vendedor Owner y categorías existentes |
| POST | `/simulation/orders` | Simulación | superadmin | Pedidos con detalle, stock y pagos congruentes |
| POST | `/simulation/addresses` | Simulación | superadmin | Domicilios MongoDB de usuarios existentes |
| POST | `/simulation/reviews` | Simulación | superadmin | Reseñas MongoDB de compras reales |
| POST | `/simulation/shipment-tracking` | Simulación | superadmin | Seguimientos MongoDB cronológicos de pedidos existentes |
| GET | `/simulation/jobs/{id}` | Simulación | superadmin, admin | Avance o resultado de un trabajo: conteos, tiempos y errores |
| GET | `/simulation/statistics` | Simulación | superadmin, admin | Totales, distribución, datos simulados por trabajo y referencias inválidas |
| GET | `/logs/sql` | Auditoría | superadmin, admin | Eventos de tb_logs con filtros y paginación |
| GET | `/logs/nosql` | Auditoría | superadmin, admin | Eventos de col_logs con filtros y paginación |
| GET | `/logs` | Auditoría | superadmin, admin | Bitácora híbrida: formato común y orden cronológico estable |
| GET | `/logs/requests/{requestId}` | Auditoría | superadmin, admin | Reconstruir una solicitud: eventos SQL y NoSQL con el mismo request_id, en orden cronológico |
| GET | `/logs/statistics` | Auditoría | superadmin, admin | Resumen por rol, usuario, motor, día y resultado |
