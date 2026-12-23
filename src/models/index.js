const { DataTypes } = require('sequelize');
const db = require('../config/database');

// NOTA: los campos unique NO llevan unique:true en el modelo porque SQL Server
// no soporta UNIQUE inline en ALTER COLUMN. Las constraints únicas están
// definidas en database/schema.sql y Sequelize las respeta igual.

// ─── Business ────────────────────────────────────────────────────
const Business = db.define('Business', {
  id:            { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  nombreNegocio: { type: DataTypes.STRING(150), allowNull: false },
  /*
   * De dónde salen las fotos que Stocker le manda a Mercado Libre: 'tienda' (las lee de la tienda isu) o
   * 'stocker' (las que se cargan en el detalle del producto). Las cuentas que ya existían quedan en NULL
   * (ensureColumns no rellena), que se lee como 'tienda': Isuwaya sigue igual. Las nuevas nacen en 'stocker'.
   */
  fuenteFotos:   { type: DataTypes.STRING(10), allowNull: true, defaultValue: 'stocker' },
  ownerNombre:   { type: DataTypes.STRING(100), allowNull: false },
  ownerApellido: { type: DataTypes.STRING(100), allowNull: false },
  ownerTelefono: { type: DataTypes.STRING(30) },
  // El CUIT identifica fiscalmente a la cuenta: se fija al registrarse y no
  // se edita. Cambiarlo sería otra cuenta, y arrastraría facturas ya emitidas
  // a nombre del CUIT anterior.
  cuit:          { type: DataTypes.STRING(20),  allowNull: false },
  // Condición frente a ARCA (Responsable Inscripto, Monotributo, Exento…).
  // Se trae del padrón, no la escribe el usuario.
  condicionIva:  { type: DataTypes.STRING(60) },
  // Cuándo se sincronizaron por última vez los datos del padrón.
  arcaSyncEn:    { type: DataTypes.DATE },
  telefono:      { type: DataTypes.STRING(30) },
  email:         { type: DataTypes.STRING(150), allowNull: false },
  passwordHash:  { type: DataTypes.STRING(255), allowNull: false },
  /*
   * Desde cuándo valen las sesiones de esta cuenta.
   *
   * Cambiar la contraseña tiene que echar a quien ya esté adentro, en
   * cualquier computadora — si no, cambiarla después de sospechar que alguien
   * entró no sirve de nada: el intruso sigue con su cookie hasta el tope de
   * 24 h. Se guarda desde cuándo valen, y toda sesión iniciada antes deja de
   * verificar en el pedido siguiente.
   *
   * Hoy las sesiones además tienen tabla (SesionCuenta) y cada corte cierra
   * también sus filas. Esto se queda como segunda llave: si algún camino
   * nuevo se olvidara de cerrar las filas, el corte por fecha igual echa a
   * todos. Las dos lecturas ya ocurren en cada pedido, así que no cuesta nada.
   */
  sesionesDesde: { type: DataTypes.DATE, allowNull: true },

  /*
   * ── Segundo factor (TOTP, el código de la app del teléfono) ──────
   *
   * `totpPendiente` es el secreto de una activación a medio hacer: se genera
   * al empezar y sólo pasa a `totpSecret` cuando la persona escribe un código
   * correcto. Sin ese paso intermedio, alguien que abre la pantalla y se va
   * queda con el 2FA prendido y sin ninguna app cargada — o sea, afuera de su
   * propia cuenta.
   *
   * `totpUltimoPaso` es el último bloque de 30 segundos aceptado. Un código
   * vale 90 segundos contando la tolerancia; guardando cuál se usó, el mismo
   * código no entra dos veces.
   *
   * `totpRecuperacion` son los códigos de un solo uso para cuando el teléfono
   * se pierde. Se guardan HASHEADOS: si alguien lee la base, encuentra lo
   * mismo que encontraría con las contraseñas, que es nada útil.
   */
  totpSecret:       { type: DataTypes.STRING(64), allowNull: true },
  totpPendiente:    { type: DataTypes.STRING(64), allowNull: true },
  totpActivadoEn:   { type: DataTypes.DATE, allowNull: true },
  // Horas sin usar Stocker en una computadora antes de volver a pedir el
  // segundo factor (null = 24; 0 = en cada ingreso). Ver dosFactoresService.
  dobleFactorVentanaH: { type: DataTypes.INTEGER, allowNull: true },
  // Minutos sin uso hasta que se cierra la sesión, para el dueño y los
  // empleados (null = SESSION_IDLE_MINUTES). Ver utils/session.js.
  sesionInactividadMin: { type: DataTypes.INTEGER, allowNull: true },
  // Qué va en las barras de las etiquetas (labelService.TIPOS_CODIGO). Vacío = EAN-13.
  etiquetaCodigo: { type: DataTypes.STRING(12), allowNull: true },
  totpUltimoPaso:   { type: DataTypes.BIGINT, allowNull: true },
  totpRecuperacion: { type: DataTypes.TEXT, allowNull: true },

  /*
   * Qué canales de segundo factor tiene prendidos la cuenta.
   *
   * JSON en texto con cualquier combinación de 'app', 'email' y 'whatsapp'.
   * Se pueden tener los tres: cada uno que se suma es otra forma de entrar el
   * día que se pierde el teléfono, y ninguno debilita a los otros —para pasar
   * hace falta UNO, y todos exigen algo que sólo el dueño tiene—.
   *
   * 'app' es redundante con `totpSecret` a propósito: el secreto es el dato y
   * esto es la preferencia. Sin separarlos, apagar el canal obligaría a borrar
   * el secreto, y volver a prenderlo obligaría a re-escanear el QR.
   */
  dobleFactorCanales: { type: DataTypes.TEXT, allowNull: true },
  /*
   * Quién aceptó los términos, cuándo y qué versión.
   *
   * No alcanza con un `true`. Si mañana hay una discusión sobre qué se aceptó,
   * la pregunta no es "¿aceptó?" sino "¿aceptó ESTE texto?", y los términos
   * cambian. Guardar la versión es lo que convierte el registro en algo que se
   * puede sostener; sin ella queda un booleano que no prueba nada.
   *
   * La IP y la fecha son lo que hace que sea un consentimiento y no una
   * declaración nuestra sobre el cliente.
   */
  terminosVersion:   { type: DataTypes.STRING(20), allowNull: true },
  terminosAceptadosEn: { type: DataTypes.DATE, allowNull: true },
  terminosIp:        { type: DataTypes.STRING(60), allowNull: true },
  // Las categorías y géneros que se eligen al cargar un producto (JSON, lista
  // de textos). null = nunca se cargaron: se ofrecen las que ya usan los
  // productos. Ver variantTypeController.listas.
  categorias: { type: DataTypes.TEXT, allowNull: true },
  generos:    { type: DataTypes.TEXT, allowNull: true },
  /*
   * Reglas de confección de SKU de las variantes.
   *
   * TEXT con JSON adentro y no un tipo JSON: MSSQL no lo tiene, y el proyecto
   * corre sobre MSSQL local y Postgres en Railway con el mismo modelo.
   */
  reglaSku: {
    type: DataTypes.TEXT,
    allowNull: true,
    get() { try { return JSON.parse(this.getDataValue('reglaSku')); } catch { return null; } },
    set(val) { this.setDataValue('reglaSku', val == null ? null : JSON.stringify(val)); },
  },
  /*
   * Qué hacer cuando se vende algo que el sistema no tiene en stock.
   *
   *   permitir  (por defecto) → la venta pasa y el stock queda en negativo,
   *                             marcado para regularizar.
   *   bloquear                → no se vende hasta cargar la mercadería.
   *
   * El default es permitir porque en el mostrador la mercadería está en la
   * mano del cliente y el sistema va atrás: frenar la venta por un dato que
   * todavía no se cargó pierde la venta o empuja a inventar una vuelta rara.
   *
   * El negativo NO es un error tapado: queda a la vista como faltante por
   * regularizar. Un negativo avisado dice "vendiste 3 más de las que sabía";
   * uno silencioso convierte el inventario en ficción, y por eso la venta que
   * lo genera se marca y se lista aparte.
   */
  ventaSinStock: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'permitir' },
  /*
   * Funciones que el negocio conserva aunque su plan ya no las incluya.
   *
   * Cuando una función que era libre pasa a estar en un plan, cortársela de un
   * día para el otro a quien ya la venía usando —con mercadería cargada en el
   * depósito, o el catálogo de evento armado— es dejarlo sin acceso a SUS
   * datos por un cambio comercial. Acá quedan anotadas, separadas por coma, en
   * el momento en que la puerta se pone.
   *
   * Es una foto, no una regla viva: sólo se llena una vez, para las cuentas
   * que ya tenían datos. Una cuenta nueva nace con esto vacío y pasa por la
   * puerta como corresponde.
   */
  featuresHeredadas: { type: DataTypes.STRING(255), allowNull: true },
}, { tableName: 'businesses' });

/* ─── Plan (catálogo comercial) ────────────────────────────────────
 *
 * Los límites viven en la base y no en el código porque son la palanca
 * comercial: subir el Pro de 5 a 8 empleados, o cotizarle a un Enterprise
 * puntual, no puede exigir un deploy.
 *
 * `null` en un límite significa "sin tope" — es Enterprise. Cero no sirve:
 * cero es un tope real y válido.
 */
const Plan = db.define('Plan', {
  id:            { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  codigo:        { type: DataTypes.STRING(20), allowNull: false, unique: true }, // inicial|pro|enterprise
  nombre:        { type: DataTypes.STRING(60), allowNull: false },
  descripcion:   { type: DataTypes.STRING(255) },
  // Null = "a cotizar". Enterprise se cierra a mano con cada cliente, así que
  // el precio real de esa cuenta vive en Subscription.precioAcordado.
  precioMensual: { type: DataTypes.DECIMAL(12,2), allowNull: true },
  moneda:        { type: DataTypes.STRING(3), defaultValue: 'ARS' },
  // Topes. Null = ilimitado.
  maxCuits:      { type: DataTypes.INTEGER, allowNull: true },
  maxEmpleados:  { type: DataTypes.INTEGER, allowNull: true },
  maxLocales:    { type: DataTypes.INTEGER, allowNull: true },
  // Cuántas variantes distintas puede tener cargadas. Es el tope de
  // almacenamiento: cada SKU es una fila más de inventario, de movimientos y
  // de historial.
  maxSkus:       { type: DataTypes.INTEGER, allowNull: true },
  // Comprobantes electrónicos por MES. A diferencia de los otros topes, éste
  // se reinicia el día 1: mide consumo, no capacidad.
  maxComprobantes: { type: DataTypes.INTEGER, allowNull: true },
  /*
   * Cuántas sesiones del DUEÑO puede haber abiertas a la vez (un celular es
   * una más). Las de los empleados no cuentan: ellos ya tienen su tope en
   * maxEmpleados, y cortarle la sesión a un cajero en plena venta es peor que
   * el abuso que esto frena. Null = sin tope, como los demás.
   *
   * Pasarse no rechaza el ingreso: cierra la sesión del dueño con menos
   * actividad (ver sesionesService), y sólo si SESIONES_LIMITE=activo.
   */
  maxSesiones:   { type: DataTypes.INTEGER, allowNull: true },
  /*
   * Funciones habilitadas, como JSON y no como una columna por función: cada
   * módulo nuevo agregaría una migración, y los planes cambian más seguido que
   * el esquema. Las claves las define config/planes.js.
   */
  // Mismo criterio que Role.permisos: SQL Server no tiene tipo JSON, se guarda
  // como texto y se serializa acá para que el resto del código vea un objeto.
  features: {
    type: DataTypes.TEXT,
    allowNull: false,
    defaultValue: '{}',
    get() { try { return JSON.parse(this.getDataValue('features')); } catch { return {}; } },
    set(val) { this.setDataValue('features', typeof val === 'string' ? val : JSON.stringify(val)); },
  },
  soporte:       { type: DataTypes.STRING(60) },
  // Enterprise no se contrata solo: se pide demo y se cotiza.
  requiereCotizacion: { type: DataTypes.BOOLEAN, defaultValue: false },
  activo:        { type: DataTypes.BOOLEAN, defaultValue: true },
  orden:         { type: DataTypes.INTEGER, defaultValue: 0 },
  // Cuándo lo tocó un operador desde el backoffice. Mientras sea null, la
  // semilla de config/planes.js puede seguir actualizándolo; en cuanto alguien
  // edita el precio a mano, el código deja de pisarlo.
  editadoEn:     { type: DataTypes.DATE, allowNull: true },
}, { tableName: 'plans' });

/* ─── Subscription (una por negocio) ───────────────────────────────
 *
 * Estados:
 *   trial     → 14 días con todo el plan habilitado, sin tarjeta.
 *   activa    → pago al día.
 *   morosa    → venció el período y todavía hay margen de gracia.
 *   lectura   → sin pago: se puede consultar todo pero no facturar, vender ni
 *               sincronizar. Los datos nunca se borran ni se ocultan.
 *   cancelada → baja pedida por el cliente.
 */
const Subscription = db.define('Subscription', {
  id:          { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:  { type: DataTypes.INTEGER, allowNull: false, unique: true },
  planId:      { type: DataTypes.INTEGER, allowNull: false },
  estado:      { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'trial' },
  trialInicio: { type: DataTypes.DATE, allowNull: true },
  trialFin:    { type: DataTypes.DATE, allowNull: true },
  // Período pago vigente. Fuera de él la cuenta cae a lectura.
  periodoInicio: { type: DataTypes.DATE, allowNull: true },
  periodoFin:    { type: DataTypes.DATE, allowNull: true },
  /*
   * Dónde termina el período que se está USANDO y empieza lo que ya se pagó
   * por adelantado (renovar o bajar de plan antes del vencimiento, días
   * regalados). Sin esto, pagar diez días antes dejaba como "período actual"
   * uno que todavía no empezó. Null = no hay nada pagado por adelantado.
   * periodoFin sigue siendo el fin de TODO lo pago. Ver
   * planService.partirPeriodo. Sin índice: entra por ensureColumns.
   */
  periodoSiguienteDesde: { type: DataTypes.DATE, allowNull: true },
  // Precio cerrado con este cliente. Manda sobre el del plan: es lo que
  // permite cotizar Enterprise o dejar un precio viejo a quien ya estaba.
  precioAcordado: { type: DataTypes.DECIMAL(12,2), allowNull: true },
  // mercadopago | transferencia | manual
  metodoPago:     { type: DataTypes.STRING(20), allowNull: true },
  // Id de la suscripción automática en el proveedor (preapproval de Mercado
  // Pago). Con esto se consulta o se da de baja el débito recurrente.
  proveedorRef:   { type: DataTypes.STRING(120), allowNull: true },
  ultimoPagoEn:   { type: DataTypes.DATE, allowNull: true },
  proximoCobroEn: { type: DataTypes.DATE, allowNull: true },
  canceladaEn:    { type: DataTypes.DATE, allowNull: true },
  /*
   * Renovación automática. Cancelar la suscripción NO corta el servicio en el
   * acto: apaga esta bandera y la cuenta sigue andando hasta que termine el
   * período ya pagado. Cobrar un mes y quitarlo el mismo día sería quedarse
   * con plata por un servicio no prestado.
   */
  renovacionAutomatica: { type: DataTypes.BOOLEAN, defaultValue: true },
  // Descuento comercial sobre el precio de lista, otorgado desde el backoffice.
  descuentoPct:   { type: DataTypes.DECIMAL(5,2), defaultValue: 0 },
  descuentoNota:  { type: DataTypes.STRING(200), allowNull: true },
  // Baja de cuenta pedida por el titular. Queda anotado el pedido; el borrado
  // efectivo lo hace una persona, nunca el sistema solo.
  bajaSolicitadaEn: { type: DataTypes.DATE, allowNull: true },
  bajaMotivo:     { type: DataTypes.STRING(500), allowNull: true },
  notas:          { type: DataTypes.STRING(500) },
  /*
   * Bajada de plan ya paga que todavía no rige.
   *
   * Bajar de plan aplica al terminar el período que el cliente ya pagó con el
   * plan más caro: cortarle funciones el mismo día sería cobrarle un mes y
   * prestarle otro. Mientras tanto queda anotado acá, y `planService` lo aplica
   * contra el reloj apenas llega `planPendienteDesde`. Sin índice a propósito:
   * la columna se agrega con ensureColumns, que corre DESPUÉS del sync.
   */
  planPendienteId:    { type: DataTypes.INTEGER, allowNull: true },
  planPendienteDesde: { type: DataTypes.DATE, allowNull: true },
  /*
   * Los empleados que el dueño dejó AFUERA al pagar esa bajada (JSON con los
   * ids), porque el plan nuevo tiene menos usuarios. Se suspenden cuando la
   * bajada rige, no cuando se paga: hasta esa fecha el plan caro está pago.
   * Null = nadie eligió (la hizo un operador, o un pago sin elección): se
   * aplica el criterio de planService.ajustarEmpleados.
   */
  planPendienteSuspender: { type: DataTypes.TEXT, allowNull: true },
  /*
   * El monto que tiene cargado el débito automático (preapproval) en Mercado
   * Pago, según lo último que Stocker le pudo poner. Tiene que ser siempre el
   * precio del plan con el que la cuenta SIGUE: cada débito paga el período
   * que se agrega al final. `debitoPendienteDesde` = desde cuándo hay un cambio
   * que no se le pudo mandar a Mercado Pago (se reintenta solo).
   */
  debitoMonto:          { type: DataTypes.DECIMAL(12,2), allowNull: true },
  debitoPendienteDesde: { type: DataTypes.DATE, allowNull: true },
}, { tableName: 'subscriptions' });

/* ─── SubscriptionPayment (historial de cobros) ───────────────────
 *
 * Una fila por intento de cobro, aprobado o no. Los rechazos quedan: sin
 * ellos no hay forma de explicarle a un cliente por qué se le cortó el
 * servicio, ni de detectar una tarjeta que viene fallando.
 */
const SubscriptionPayment = db.define('SubscriptionPayment', {
  id:             { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:     { type: DataTypes.INTEGER, allowNull: false },
  subscriptionId: { type: DataTypes.INTEGER, allowNull: false },
  planId:         { type: DataTypes.INTEGER, allowNull: true },
  monto:          { type: DataTypes.DECIMAL(12,2), allowNull: false },
  moneda:         { type: DataTypes.STRING(3), defaultValue: 'ARS' },
  // pendiente | aprobado | rechazado | reintegrado
  estado:         { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'pendiente' },
  // mercadopago | transferencia | manual
  metodo:         { type: DataTypes.STRING(20), allowNull: false },
  // Id del pago en el proveedor. Único: es la defensa contra el webhook
  // repetido, que Mercado Pago manda de rutina y si no acreditaría dos veces.
  proveedorRef:   { type: DataTypes.STRING(120), allowNull: true, unique: true },
  linkPago:       { type: DataTypes.STRING(500), allowNull: true },
  periodoDesde:   { type: DataTypes.DATE, allowNull: true },
  periodoHasta:   { type: DataTypes.DATE, allowNull: true },
  // Transferencia bancaria: comprobante que sube el cliente y quién lo validó
  // desde el backoffice. Una transferencia no se acredita sola.
  comprobanteUrl: { type: DataTypes.STRING(500), allowNull: true },
  verificadoPor:  { type: DataTypes.STRING(150), allowNull: true },
  verificadoEn:   { type: DataTypes.DATE, allowNull: true },
  detalle:        { type: DataTypes.STRING(500), allowNull: true },
  fecha:          { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  /*
   * Qué se cotizó: 'periodo' (el plan entero, suma 30 días) o 'diferencia' (lo
   * que falta para pasar al plan más alto los días que quedan; no mueve el
   * vencimiento). Null = fila anterior al prorrateo, se trata como 'periodo'.
   * Las columnas de acá abajo van sin índice: llegan por ensureColumns.
   */
  concepto:       { type: DataTypes.STRING(15), allowNull: true },
  // Lo que Stocker pidió cobrar. `monto` es lo que entró: para una
  // transferencia, lo que el operador vio en el banco al acreditarla.
  montoCotizado:  { type: DataTypes.DECIMAL(12,2), allowNull: true },
  // La elección del dueño en una bajada (ids de empleados que quedan afuera).
  empleadosSuspender: { type: DataTypes.TEXT, allowNull: true },
  // Por qué alguien tiene que mirar este cobro a mano (ver acreditarPago).
  aRevisar:       { type: DataTypes.STRING(300), allowNull: true },
}, { tableName: 'subscription_payments' });

/* ─── PlatformAdmin (backoffice de Stocker) ───────────────────────
 *
 * Operadores de Stocker, no de los negocios clientes. Tabla aparte a
 * propósito: un admin de plataforma no pertenece a ningún businessId, y
 * meterlo en `employees` habilitaría que un negocio se lo encuentre entre su
 * gente. Acá viven los que aprueban transferencias y cotizan Enterprise.
 */
const PlatformAdmin = db.define('PlatformAdmin', {
  id:            { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  nombre:        { type: DataTypes.STRING(120), allowNull: false },
  email:         { type: DataTypes.STRING(150), allowNull: false, unique: true },
  passwordHash:  { type: DataTypes.STRING(255), allowNull: false },
  // soporte  → lee cuentas y responde. owner → además cobra y cotiza.
  // soporte | owner | superuser. El superuser es uno solo y no se crea desde
  // la aplicación: se siembra con scripts/crear-superuser.js.
  rol:           { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'soporte' },
  /*
   * Segundo factor obligatorio (TOTP, el código de Google Authenticator).
   *
   * La contraseña sola no alcanza para una cuenta que ve todas las cuentas de
   * todos los negocios: si se filtra, se filtra el sistema entero. El secreto
   * se guarda en base32 y el código se valida contra el reloj.
   */
  totpSecret:    { type: DataTypes.STRING(64), allowNull: true },
  totpActivadoEn:{ type: DataTypes.DATE, allowNull: true },
  activo:        { type: DataTypes.BOOLEAN, defaultValue: true },
  ultimaConexion:{ type: DataTypes.DATE, allowNull: true },
  ultimaIp:      { type: DataTypes.STRING(60), allowNull: true },
}, { tableName: 'platform_admins' });

/* ─── AuthAttempt (intentos de autenticación) ─────────────────────
 *
 * Una fila por intento, exitoso o no. Es lo que permite bloquear a quien está
 * probando contraseñas sin castigar a quien se equivocó dos veces.
 *
 * Los bloqueos NO se guardan: se deducen contando estas filas. Una tabla de
 * bloqueos se llena de registros vencidos que hay que limpiar, y un bloqueo mal
 * borrado deja a alguien afuera sin motivo. Contando, el bloqueo se vence solo
 * cuando las filas salen de la ventana.
 */
const AuthAttempt = db.define('AuthAttempt', {
  id:     { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  ip:     { type: DataTypes.STRING(60), allowNull: true },
  // El email que se intentó. Se guarda para poder frenar un ataque repartido
  // entre muchas IPs contra una sola cuenta.
  identificador: { type: DataTypes.STRING(150), allowNull: true },
  // business | employee | platform | reset
  tipo:   { type: DataTypes.STRING(20), allowNull: false },
  exito:  { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  // Se recorta: un User-Agent puede venir con cientos de caracteres y acá sólo
  // interesa para distinguir un navegador de un script.
  userAgent: { type: DataTypes.STRING(200), allowNull: true },
  fecha:  { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, {
  tableName: 'auth_attempts',
  indexes: [
    { fields: ['ip', 'fecha'] },
    { fields: ['identificador', 'fecha'] },
  ],
});

/* ─── PlatformSetting (parámetros editables de la plataforma) ─────
 *
 * Clave-valor para lo que un operador cambia sin tocar código: el contacto y
 * los precios que muestra la página pública, la cotización del dólar. Vive en
 * la base para que actualizar un teléfono no sea un deploy.
 */
const PlatformSetting = db.define('PlatformSetting', {
  clave:        { type: DataTypes.STRING(60), primaryKey: true },
  valor:        { type: DataTypes.TEXT, allowNull: true },
  descripcion:  { type: DataTypes.STRING(200), allowNull: true },
  actualizadoPor: { type: DataTypes.STRING(150), allowNull: true },
}, { tableName: 'platform_settings' });

// ─── BusinessCuit (multi-CUIT por negocio) ───────────────────────
const BusinessCuit = db.define('BusinessCuit', {
  id:           { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:   { type: DataTypes.INTEGER, allowNull: false },
  nombre:       { type: DataTypes.STRING(150), allowNull: false },
  cuit:         { type: DataTypes.STRING(20),  allowNull: false },
  condicionIva: { type: DataTypes.STRING(60) },
  domicilio:    { type: DataTypes.STRING(255) },
  esPrincipal:  { type: DataTypes.BOOLEAN, defaultValue: false },
  /*
   * Ingresos Brutos e Inicio de Actividades del CUIT.
   *
   * La RG 1415 los pide en la cabecera de la factura, al lado del CUIT, y ARCA
   * no los devuelve en ninguna consulta que Stocker haga: los carga el dueño.
   * Mientras estén vacíos el renglón no se imprime —un "—" en un comprobante
   * fiscal parece un dato que falta, no uno que no se cargó—.
   *
   * Texto libre el de Ingresos Brutos: cada provincia tiene su formato, y en
   * Convenio Multilateral se escribe con la sigla adelante ("C.M. 901-…").
   *
   * El inicio de actividades es un DÍA y se guarda como texto AAAA-MM-DD, igual
   * que `cbteFchArca`: como DATEONLY, SQL Server lo devolvía corrido un día
   * según la zona horaria de la máquina, y en una factura eso es un dato falso.
   */
  ingresosBrutos:    { type: DataTypes.STRING(40), allowNull: true },
  inicioActividades: { type: DataTypes.STRING(10), allowNull: true },
  /*
   * El logo que va arriba a la izquierda de la factura, en el recuadro del
   * emisor, como en el modelo de Farmacity.
   *
   * Es del CUIT y no del negocio por lo mismo que Ingresos Brutos: el
   * encabezado de la factura es del emisor, y un negocio con dos razones
   * sociales puede tener dos marcas.
   *
   * Va EN LA BASE y no en el disco: en Railway el disco del servicio se
   * pierde en cada deploy si no hay un volumen montado, y el PDF se arma del
   * lado del servidor y tiene que poder leerlo siempre. BLOB es VARBINARY(MAX)
   * en SQL Server y BYTEA en Postgres.
   *
   * Lo que se guarda ya pasó por utils/logoFactura (sólo PNG o JPEG, firma
   * verificada, PNG rearmado). `logoTipo` es el tipo de ESE archivo, no el que
   * dijo el navegador.
   *
   * El binario NO se lee por defecto (ver defaultScope abajo): este modelo se
   * consulta en cada venta y en cada factura, y casi nadie necesita la imagen.
   */
  logo:              { type: DataTypes.BLOB, allowNull: true },
  logoTipo:          { type: DataTypes.STRING(20), allowNull: true },
  logoActualizadoEn: { type: DataTypes.DATE, allowNull: true },
}, {
  tableName: 'business_cuits',
  /*
   * Sin el logo, salvo que se pida con BusinessCuit.unscoped(). Así ninguna de
   * las lecturas que ya existían —ni un include— trae hasta 1 MB por fila, y
   * el listado de CUITs no le manda la imagen al navegador como un arreglo de
   * números dentro del JSON.
   */
  defaultScope: { attributes: { exclude: ['logo'] } },
});

/*
 * Lo que sale en una respuesta: nunca el binario, y sí si hay logo.
 *
 * El defaultScope evita LEERLO, pero después de un create o de un update
 * Sequelize puede traer la fila entera de vuelta (SQL Server usa OUTPUT
 * INSERTED.*), y un res.json(fila) lo mandaría. La imagen se baja aparte, por
 * GET /business-cuits/:id/logo.
 */
BusinessCuit.prototype.toJSON = function toJSON() {
  const { logo, ...resto } = this.get({ plain: true }); // eslint-disable-line no-unused-vars
  return { ...resto, tieneLogo: Boolean(resto.logoTipo) };
};

// ─── BusinessArcaConfig (config ARCA por CUIT del negocio) ───────
const BusinessArcaConfig = db.define('BusinessArcaConfig', {
  id:                   { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:           { type: DataTypes.INTEGER, allowNull: false },
  businessCuitId:       { type: DataTypes.INTEGER, allowNull: false },
  puntoVenta:           { type: DataTypes.INTEGER },
  condicionIva:         { type: DataTypes.STRING(60) },
  ambiente:             { type: DataTypes.STRING(20), defaultValue: 'homologacion' },
  delegacionVerificada: { type: DataTypes.BOOLEAN, defaultValue: false },
  ultimaVerificacion:   { type: DataTypes.DATE },
  ultimoError:          { type: DataTypes.STRING(500) },
  /*
   * Cuándo se avisó que este CUIT está esperando la delegación.
   *
   * El trámite de AFIP no se puede automatizar: alguien de Stocker tiene que
   * entrar al Administrador de Relaciones y crear la relación en nombre del
   * cliente. Lo que sí se puede es que nadie tenga que acordarse de avisar.
   *
   * Guarda la fecha y no un booleano para poder repetir el aviso si pasaron
   * días y sigue pendiente, sin mandar uno por cada vez que el cliente aprieta
   * "Verificar" —que es lo que hace cuando no le anda, o sea muchas veces.
   */
  delegacionAvisadaEn:  { type: DataTypes.DATE },
}, { tableName: 'business_arca_configs' });

// ─── ArcaToken (cache del TA de AFIP) ────────────────────────────
// AFIP no reemite un TA hasta que el vigente expira (12h). Guardarlo en
// disco no sirve en hosting con filesystem efímero (Railway): cada deploy
// lo perdería y quedaríamos 12h sin poder autenticar. En la base sobrevive
// deploys y lo comparten todas las instancias.
const ArcaToken = db.define('ArcaToken', {
  id:        { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  // clave = cuit::ambiente::service
  clave:     { type: DataTypes.STRING(120), allowNull: false, unique: true },
  token:     { type: DataTypes.TEXT, allowNull: false },
  sign:      { type: DataTypes.TEXT, allowNull: false },
  cuit:      { type: DataTypes.STRING(11) },
  expiraEn:  { type: DataTypes.DATE, allowNull: false },
}, { tableName: 'arca_tokens' });

/*
 * Cada vez que se le pide un CAE a AFIP, anotado ANTES de pedirlo.
 *
 * Existe por una sola razón, y es la peor que hay en facturación: si el
 * proceso se muere entre el pedido y la respuesta —un deploy justo ahí, un
 * OOM—, nadie sabe si AFIP autorizó el comprobante. El número siguiente se
 * calcula preguntándole a AFIP cuál fue el último autorizado, así que un
 * reintento a ciegas pide el SIGUIENTE, y el cliente termina con dos
 * comprobantes fiscales por una venta. Eso no se corrige después.
 *
 * Con la fila escrita antes, el reintento encuentra el número que se había
 * intentado y puede preguntarle a AFIP qué pasó con ÉSE.
 *
 * ── Por qué no hay índice único sobre el número ──────────────────
 *
 * Un intento descartado —AFIP no lo tenía— y su reintento piden exactamente
 * el mismo número: es lo correcto y con un único chocarían. Lo que evita el
 * duplicado no es un índice, es resolver los intentos abiertos antes de
 * emitir.
 */
const ArcaIntento = db.define('ArcaIntento', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  // Qué venta lo pidió. Es lo que permite devolverle SU CAE al reintento.
  saleId:     { type: DataTypes.INTEGER, allowNull: true },
  cuitEmisor: { type: DataTypes.STRING(11), allowNull: false },
  ambiente:   { type: DataTypes.STRING(20), allowNull: false },
  ptoVta:     { type: DataTypes.INTEGER, allowNull: false },
  cbteTipo:   { type: DataTypes.INTEGER, allowNull: false },
  numero:     { type: DataTypes.INTEGER, allowNull: false },

  /*
   * Con qué se pidió. Sirve para reconocerlo en AFIP: si el número está
   * ocupado por otro importe u otro documento, ese comprobante no es éste y
   * adoptar su CAE sería pegarle nuestra venta a la factura de otro.
   */
  total:      { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  // Hasta once dígitos: no entra en un entero de 32 bits.
  docNro:     { type: DataTypes.STRING(20), allowNull: true },
  fecha:      { type: DataTypes.STRING(8), allowNull: true },   // CbteFch, AAAAMMDD
  /*
   * La condición del receptor que se declaró en ESTE pedido (RG 5616).
   *
   * Si el CAE se rescata en un reintento, la factura tiene que guardar la que
   * se le mandó a ARCA, no la que se calcule en el reintento: el padrón puede
   * haber contestado "Monotributo" la primera vez y estar caído la segunda, y
   * la factura saldría impresa —y su nota declarada— como Consumidor Final.
   */
  condicionIvaReceptorId: { type: DataTypes.INTEGER, allowNull: true },

  /*
   * en_curso   → se pidió y todavía no se sabe. Es el estado peligroso.
   * autorizado → AFIP lo autorizó; `cae` tiene el que vale.
   * descartado → AFIP no lo tiene: ese número quedó libre y se puede reintentar.
   * incierto   → no se pudo averiguar. Lo tiene que mirar una persona.
   */
  estado:     { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'en_curso' },
  /*
   * La factura que quedó guardada con este CAE, o null.
   *
   * Es el campo que de verdad cierra el circuito, y la diferencia importa:
   * `estado: 'autorizado'` dice lo que hizo AFIP; `invoiceId` dice lo que
   * quedó registrado de este lado.
   *
   * El CAE se pide adentro de la transacción de la venta, pero la factura se
   * crea DESPUÉS —numeración, renglones, commit—, y cualquier cosa que falle
   * ahí la deshace. Con el CAE ya emitido. Si el rescate mirara el estado,
   * ese comprobante autorizado y sin factura no lo volvería a mirar nadie, y
   * el reintento pediría el número siguiente: dos comprobantes fiscales por
   * una venta, que es exactamente lo que esta tabla viene a impedir.
   *
   * Se escribe DENTRO de la transacción que crea la factura, a propósito: si
   * la factura se deshace, el vínculo también, y el intento vuelve a quedar
   * disponible para rescatar.
   */
  invoiceId:  { type: DataTypes.INTEGER, allowNull: true },
  cae:        { type: DataTypes.STRING(20), allowNull: true },
  caeVencimiento: { type: DataTypes.STRING(10), allowNull: true },
  error:      { type: DataTypes.STRING(500), allowNull: true },
  resueltoEn: { type: DataTypes.DATE, allowNull: true },
}, {
  tableName: 'arca_intentos',
  indexes: [
    // Por donde se busca al empezar una emisión: los abiertos de ese punto de venta.
    { name: 'ix_arca_intento_abierto', fields: ['cuitEmisor', 'ambiente', 'ptoVta', 'cbteTipo', 'estado'] },
    { name: 'ix_arca_intento_venta', fields: ['businessId', 'saleId'] },
    { name: 'ix_arca_intento_sin_factura', fields: ['saleId', 'invoiceId'] },
  ],
});

/* ═══════════════════════════════════════════════════════════════════
 * Lista de espera de venta online
 *
 * Todo pedido que llega de una plataforma —Mercado Libre, Jumpseller, la que
 * venga— entra acá ANTES de tocar el inventario, y se procesa de a uno en
 * orden de llegada.
 *
 * Por qué una cola y no descontar en el momento:
 *
 *   · Dos plataformas pueden vender la misma última unidad con medio segundo
 *     de diferencia. Sin una fila, las dos leen "queda 1", las dos descuentan,
 *     y el stock queda en −1 con dos clientes esperando la misma prenda. Con
 *     la fila, la segunda se encuentra con cero y se rechaza — que es un
 *     problema, pero UNO, y avisado.
 *
 *   · El orden de llegada es la regla de desempate, y es la única que se puede
 *     explicar sin que nadie se sienta perjudicado: vendió primero el que
 *     llegó primero.
 *
 *   · Un webhook puede llegar dos veces. El índice único sobre
 *     (negocio, plataforma, pedido) hace que el segundo no descuente de nuevo.
 *
 * Lo rechazado NO se borra, y es a propósito: un rechazo significa que la
 * plataforma ya vendió algo que no teníamos. Ese es exactamente el caso que
 * hay que poder mirar al día siguiente.
 * ═══════════════════════════════════════════════════════════════════ */
const PedidoPlataforma = db.define('PedidoPlataforma', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  // 'mercadolibre' | 'jumpseller' | el que se sume después.
  plataforma: { type: DataTypes.STRING(20), allowNull: false },
  // Por qué cuenta de ML entró; nulo en las demás plataformas.
  mlAccountId: { type: DataTypes.INTEGER, allowNull: true },
  /*
   * El id del pedido EN la plataforma.
   *
   * Es la clave de la idempotencia: junto al negocio y la plataforma forma un
   * índice único, así que el mismo pedido reenviado no descuenta dos veces.
   */
  pedidoExterno: { type: DataTypes.STRING(60), allowNull: false },

  // pendiente → aceptado | parcial | rechazado
  estado:     { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'pendiente' },
  /*
   * Por qué se rechazó, o qué quedó afuera si fue parcial.
   *
   * Se guarda el texto y no un código porque quien lo lee es una persona
   * mirando la lista, y necesita saber QUÉ artículo faltó, no un número.
   */
  motivo:     { type: DataTypes.STRING(500), allowNull: true },

  /*
   * Datos del comprador, como los manda la plataforma.
   *
   * El documento es lo que hace falta para facturar: sin él la venta online
   * queda a consumidor final y después hay que ir a buscarlo a mano.
   */
  /*
   * ── El envío ─────────────────────────────────────────────────
   *
   * Lo que hace falta para armar la jornada del depósito. Se guarda al recibir
   * el pedido y no se vuelve a preguntar: la pantalla de Envíos del Día se mira
   * decenas de veces por día, y consultar la plataforma en cada vista quema el
   * límite de la API para no enterarse de nada nuevo.
   */
  envioId:        { type: DataTypes.STRING(60), allowNull: true },
  /*
   * Cómo se despacha. 'flex' es el que tiene reloj —el vendedor entrega el
   * mismo día y no cumplir golpea la reputación—, pero la jornada del depósito
   * incluye todo lo que sale hoy, así que los otros también entran y se
   * distinguen por acá.
   */
  envioTipo:      { type: DataTypes.STRING(30), allowNull: true },
  // Hasta cuándo hay para despacharlo. Es lo que ordena la lista: primero lo
  // que vence antes, no lo que llegó antes.
  despacharAntesDe: { type: DataTypes.DATE, allowNull: true },
  /*
   * Dónde está el paquete en la jornada: pendiente → despachado.
   *
   * `con_faltante` es el estado que aparece cuando el pickeador no encuentra la
   * prenda. No toca el stock a propósito: el egreso nunca ocurrió, así que el
   * estante sigue diciendo la verdad y la diferencia se resuelve con un
   * recuento, no desde la pantalla de picking.
   */
  estadoEnvio:    { type: DataTypes.STRING(20), allowNull: true },
  /*
   * En qué anda el envío según Mercado Libre.
   *
   * Es distinto de `estadoEnvio`, y los dos hacen falta. El nuestro dice qué
   * hizo el depósito —si el paquete se armó y salió—; éste dice qué pasó
   * después: si el transportista lo levantó, si llegó, si el comprador lo
   * canceló. Con uno solo no se puede contestar "¿qué me falta despachar?" y
   * "¿qué está en camino?" al mismo tiempo, que son las dos preguntas de la
   * jornada.
   */
  estadoEnvioMl:  { type: DataTypes.STRING(30), allowNull: true },
  /*
   * Cuándo lo canceló la plataforma. Es la fecha que ubica una cancelación en
   * una jornada: "hoy se cancelaron dos" es lo que el depósito tiene que saber
   * para no armar esos paquetes, aunque la venta haya entrado hace tres días.
   */
  canceladoEn:    { type: DataTypes.DATE, allowNull: true },
  despachadoEn:   { type: DataTypes.DATE, allowNull: true },
  despachadoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
  compradorNombre:    { type: DataTypes.STRING(150), allowNull: true },
  compradorDocumento: { type: DataTypes.STRING(20),  allowNull: true },
  compradorEmail:     { type: DataTypes.STRING(150), allowNull: true },

  total:      { type: DataTypes.DECIMAL(12, 2), allowNull: true },

  /*
   * La venta de Stocker que salió de este pedido.
   *
   * Se guarda para poder ir del pedido de la plataforma a la venta y al revés.
   * Sin esto, una venta online aparece en el listado sin forma de saber de
   * dónde vino.
   */
  saleId:     { type: DataTypes.INTEGER, allowNull: true },

  recibidoEn:  { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  procesadoEn: { type: DataTypes.DATE, allowNull: true },
  /*
   * ── El pago, cuando el canal aparta antes de cobrar ───────────
   *
   * Ver ensureColumns para el por qué de cada una. Lo importante acá: NULL en
   * pagoEstado significa "este canal no informa pago" y el pedido se despacha
   * como siempre. Es lo que tienen Mercado Libre, Jumpseller y todas las filas
   * anteriores a esto.
   *
   * Ninguna lleva un indexes en el modelo: db.sync corre ANTES de que
   * ensureColumns las agregue, así que un índice declarado acá intentaría
   * crearse sobre una columna que todavía no existe y el arranque se caería.
   */
  pagoEstado:  { type: DataTypes.STRING(12), allowNull: true },
  pagoDetalle: { type: DataTypes.STRING(120), allowNull: true },
  cobrado:     { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
  pagoVenceEn: { type: DataTypes.DATE, allowNull: true },
  // El cursor del feed de resoluciones y el número de la etiqueta.
  novedadEn:   { type: DataTypes.DATE, allowNull: true },
  seguimiento: { type: DataTypes.STRING(60), allowNull: true },
}, { tableName: 'plataforma_pedidos' });

/*
 * Los cobros que informa una plataforma, uno por movimiento.
 *
 * Existe como tabla aparte y no como columnas del pedido por una razón
 * concreta: una seña y el resto son DOS cobros del mismo pedido, y con un solo
 * importe y una sola referencia en la fila del pedido el segundo pisa al
 * primero y se pierde la conciliación. Sin una fila por movimiento tampoco hay
 * forma de distinguir un reintento de un segundo cobro, que es exactamente el
 * doble cobro que el contrato promete no hacer.
 *
 * ── Lo que esta tabla NO es ───────────────────────────────────────
 *
 * No es un asiento contable. El dinero de la tienda no entra todavía a la caja
 * ni a ninguna venta, porque un pedido de plataforma no llega a ser Sale. Esto
 * es un registro de recepción y una compuerta de despacho: alcanza para no
 * despachar sin cobrar y para conciliar contra el resumen de la pasarela, y no
 * alcanza para ningún reporte de facturación. Está dicho así en el contrato.
 */
const PlataformaCobro = db.define('PlataformaCobro', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  pedidoId:   { type: DataTypes.INTEGER, allowNull: false },
  plataforma: { type: DataTypes.STRING(20), allowNull: false },
  /*
   * El id del movimiento que mandó la plataforma, sin el prefijo.
   *
   * Es la idempotencia, igual que pedidoExterno lo es para el pedido: el mismo
   * cobro reenviado no cobra dos veces. Va NOT NULL a propósito, porque la
   * unicidad tiene que apoyarse en algo que siempre esté.
   */
  movimientoExterno: { type: DataTypes.STRING(60), allowNull: false },
  importe:  { type: DataTypes.DECIMAL(12, 2), allowNull: false },
  /*
   * El medio, como texto y tal cual llega.
   *
   * No se mapea a un PaymentMethod del negocio y no se crea ninguno: esa tabla
   * decide si el dinero entra al arqueo (esEfectivo) y a qué CUIT se imputa
   * (destinoCuit), y ninguna de esas dos cosas se puede deducir de la palabra
   * "mercadopago". Es una decisión del dueño y se le pide cuando haga falta.
   */
  medio:    { type: DataTypes.STRING(30), allowNull: false },
  /*
   * El número de la pasarela, o la referencia de la transferencia.
   *
   * Sin unicidad: la referencia de una transferencia la tipea una persona, y
   * dos clientes que transfieren el mismo monto el mismo día pueden dejar la
   * misma. Un índice único acá rechazaría un cobro real. El doble cobro se
   * detecta con una consulta, no con una restricción.
   */
  operacion: { type: DataTypes.STRING(60), allowNull: true },
  recibidoEn: { type: DataTypes.DATE, allowNull: false },
  // Cuándo pasó en la plataforma, si lo dice. Puede ser anterior a recibidoEn.
  ocurrioEn:  { type: DataTypes.DATE, allowNull: true },
  /*
   * Si el cobro se aplicó al pedido o sólo quedó registrado.
   *
   * Un cobro que llega sobre un pedido ya cancelado se guarda con aplicado en
   * false y el motivo escrito: el cliente pagó y hay que devolverle la plata, y
   * la única forma de que alguien se entere es que quede una fila. Contestarle
   * un error a la plataforma la haría reintentar para siempre y el pago no
   * quedaría anotado en ninguna parte.
   */
  aplicado: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  // En qué estado estaba el pedido cuando llegó el cobro, para poder explicarlo.
  estadoPedidoAlCobrar: { type: DataTypes.STRING(12), allowNull: true },
  motivo:   { type: DataTypes.STRING(500), allowNull: true },
}, {
  tableName: 'plataforma_cobros',
  /*
   * Acá sí van declarados: la tabla es NUEVA, así que db.sync la crea con sus
   * índices en el mismo CREATE TABLE y no hay ninguna columna que todavía no
   * exista. Lo que no se puede es declarar índices en el modelo de una tabla
   * que ya existe sobre columnas que agrega ensureColumns después.
   */
  indexes: [
    { name: 'uq_plataforma_cobro', unique: true, fields: ['businessId', 'plataforma', 'movimientoExterno'] },
    { name: 'ix_plataforma_cobro_pedido', fields: ['pedidoId'] },
    { name: 'ix_plataforma_cobro_operacion', fields: ['businessId', 'operacion'] },
  ],
});

const PedidoPlataformaItem = db.define('PedidoPlataformaItem', {
  id:       { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  pedidoId: { type: DataTypes.INTEGER, allowNull: false },
  sku:      { type: DataTypes.STRING(80), allowNull: false },
  cantidad: { type: DataTypes.INTEGER, allowNull: false },
  /*
   * La variante de Stocker, si el SKU existe.
   *
   * En null significa que la plataforma vendió un SKU que Stocker no tiene.
   * Se guarda igual —con el SKU en texto— porque es la única forma de que
   * alguien pueda ver qué se vendió sin descontar. Saltearlo en silencio
   * dejaría un pedido con menos artículos de los que realmente tuvo.
   */
  productVariantId: { type: DataTypes.INTEGER, allowNull: true },
  precioUnitario:   { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  // De qué local salió cada unidad, para poder rastrearlo después.
  locationId:       { type: DataTypes.INTEGER, allowNull: true },
  /*
   * De qué locales se apartó, y cuánto de cada uno. JSON: [{locationId, unidades}].
   *
   * `locationId` guarda sólo el PRIMERO. Cuando ningún local tiene la cantidad
   * entera, la reserva se reparte —2 en Palermo, 1 en Belgrano— y con sólo el
   * primero, despachar intentaba consumir las 3 de Palermo, donde había 2
   * apartadas: el despacho fallaba con "la reserva ya no está". Devolver una
   * reserva por cancelación tendría el mismo error al revés. Nulo en los ítems
   * viejos: ahí vale `locationId` con la cantidad entera, que es lo que pasaba.
   */
  reparto:          { type: DataTypes.TEXT, allowNull: true },
}, { tableName: 'plataforma_pedido_items' });

PedidoPlataforma.hasMany(PedidoPlataformaItem, { as: 'items', foreignKey: 'pedidoId' });
PedidoPlataforma.hasMany(PlataformaCobro, { as: 'cobros', foreignKey: 'pedidoId' });
PlataformaCobro.belongsTo(PedidoPlataforma, { as: 'pedido', foreignKey: 'pedidoId' });
PedidoPlataformaItem.belongsTo(PedidoPlataforma, { as: 'pedido', foreignKey: 'pedidoId' });

// ─── MercadoLibreAccount (integración por negocio) ───────────────
// Guarda el OAuth de ML. El access_token dura 6h y se renueva con el
// refresh_token (que dura 6 meses y se rota en cada refresh, así que hay
// que persistir el nuevo cada vez).
const MercadoLibreAccount = db.define('MercadoLibreAccount', {
  id:              { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  // Varias cuentas por negocio: el único ahora está en `mlUserId` (ver ensureColumns), no acá.
  businessId:      { type: DataTypes.INTEGER, allowNull: false },
  mlUserId:        { type: DataTypes.STRING(30) },
  nickname:        { type: DataTypes.STRING(120) },
  accessToken:     { type: DataTypes.TEXT },
  refreshToken:    { type: DataTypes.TEXT },
  tokenExpiraEn:   { type: DataTypes.DATE },
  // sincronizacion
  syncActiva:      { type: DataTypes.BOOLEAN, defaultValue: true },
  /*
   * De qué lugar sale el stock que se publica.
   *
   * Antes se mandaba el total de la variante, que desde que el stock es por
   * local incluye el depósito: ML ofrecía mercadería que estaba en la bodega
   * y podía salir para una sucursal en cualquier momento. Ahora publica un
   * lugar concreto —normalmente el de tipo `online`— y lo que se ve en la
   * publicación es lo que se puede despachar.
   *
   * Nulo: se resuelve solo al primer lugar de tipo `online`.
   */
  locationId:      { type: DataTypes.INTEGER, allowNull: true },
  ultimaSync:      { type: DataTypes.DATE },
  ultimoError:     { type: DataTypes.STRING(500) },
  /*
   * La última vez que se compararon los envíos con Mercado Libre. Aparte de
   * `ultimaSync`, que es la del stock: son dos procesos con frecuencias y
   * fallas distintas, y mezclarlos haría que un stock recién sincronizado
   * tape unos envíos que hace horas que no se revisan.
   */
  ultimaSyncEnvios: { type: DataTypes.DATE, allowNull: true },
  /*
   * Los parámetros de la publicación en tanda, como JSON: multiplicador, packing,
   * comisión, tienda de las fotos, etc. Texto y no columnas sueltas porque son
   * de este negocio y se leen y escriben juntos; los que faltan caen al valor
   * por defecto. Ver mercadolibrePublicarService.
   */
  publicarConfig: { type: DataTypes.TEXT, allowNull: true },
  // Varias cuentas por negocio: la principal es la de prioridad 1 (la que gana la última unidad). 'revendedor'
  // = cuenta de un tercero que vende sobre el stock del negocio; `clientId` es el cliente mayorista que es.
  tipo:            { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'propia' },
  etiqueta:        { type: DataTypes.STRING(60), allowNull: true },
  prioridad:       { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  clientId:        { type: DataTypes.INTEGER, allowNull: true },
  activa:          { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
}, { tableName: 'mercadolibre_accounts' });

// ─── ProductoCuentaMl (en qué cuentas de ML se publica un producto) ─────
// Sin filas, el producto sólo va a la cuenta principal; con filas, a esas (tope en mercadolibreCuentasService).
const ProductoCuentaMl = db.define('ProductoCuentaMl', {
  id:          { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:  { type: DataTypes.INTEGER, allowNull: false },
  productId:   { type: DataTypes.INTEGER, allowNull: false },
  mlAccountId: { type: DataTypes.INTEGER, allowNull: false },
}, { tableName: 'producto_cuentas_ml', indexes: [{ unique: true, fields: ['productId', 'mlAccountId'] }, { fields: ['businessId'] }] });

// ─── MercadoLibreLink (vínculo SKU Stocker ↔ publicación ML) ─────
const MercadoLibreLink = db.define('MercadoLibreLink', {
  id:              { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:      { type: DataTypes.INTEGER, allowNull: false },
  sku:             { type: DataTypes.STRING(60), allowNull: false },
  mlItemId:        { type: DataTypes.STRING(30), allowNull: false }, // MLA123456789
  mlVariationId:   { type: DataTypes.STRING(30) },                   // si la publicación tiene variantes
  titulo:          { type: DataTypes.STRING(200) },
  ultimoStockEnviado: { type: DataTypes.INTEGER },
  ultimaSync:      { type: DataTypes.DATE },
  ultimoError:     { type: DataTypes.STRING(500) },
  // El descuento propio que lleva esta publicación (el "extra" con que se publicó) y hasta cuándo está puesto
  // en ML, que lo deja durar 14 días: el barrido lo renueva. Ver mercadolibrePublicarService.renovarDescuentos.
  descuentoPct:    { type: DataTypes.FLOAT },
  descuentoHasta:  { type: DataTypes.DATE },
  mlAccountId:     { type: DataTypes.INTEGER, allowNull: true },
}, { tableName: 'mercadolibre_links' });

// ─── MercadoLibreGuia (guía de talles de isu ↔ guía nativa creada en ML) ─────
// Las guías de ML no se editan: la identidad es un hash del contenido (dominio, género, talles, medidas y
// valores). Mismo hash, misma guía en ML; otro hash, otra guía. No se borra nunca: es lo que evita crear
// de nuevo una guía que ya existe. Ver mercadolibreGuiasService. La crea `sync` (tabla nueva).
const MercadoLibreGuia = db.define('MercadoLibreGuia', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  hash:       { type: DataTypes.STRING(64), allowNull: false },
  dominio:    { type: DataTypes.STRING(80), allowNull: false },
  chartId:    { type: DataTypes.STRING(30), allowNull: false },
  nombre:     { type: DataTypes.STRING(80) },
  mlAccountId: { type: DataTypes.INTEGER, allowNull: true },
// El único (businessId, mlAccountId, hash) lo crea ensureColumns: sync lo intentaría antes de que exista la columna.
}, { tableName: 'mercadolibre_guias' });

// ─── MercadoLibreFicha (qué tipo de cosa es un producto para publicarlo en ML, y su ficha) ─────
// Sin fila el producto es 'ropa' (guía de talles de isu, ficha copiada de la publicación modelo): así
// publica todo lo que ya existe. 'otros' (café, electrónica, hogar...) se define por la categoría de ML:
// los atributos que esa categoría pide se guardan acá, una vez por producto (skuAgrupador). La crea `sync`.
const MercadoLibreFicha = db.define('MercadoLibreFicha', {
  id:           { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:   { type: DataTypes.INTEGER, allowNull: false },
  skuAgrupador: { type: DataTypes.STRING(80), allowNull: false },
  tipo:         { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ropa' }, // 'ropa' | 'otros'
  categoriaId:  { type: DataTypes.STRING(20) },
  // JSON {"BRAND":{"value_name":"Cabrales"},"COFFEE_FORMAT":{"value_id":"1","value_name":"Molido"}}
  atributos:    { type: DataTypes.TEXT },
  // JSON {"peso":"NET_WEIGHT","color":"COLOR"}: nombre del eje de las variantes (sin tildes, minúsculas) → atributo de ML; null = publicación aparte
  ejes:         { type: DataTypes.TEXT },
  // JSON [{"id":"WARRANTY_TYPE","value_name":"Garantía del vendedor"}]: sólo se usa si no hay publicación modelo con garantía
  garantia:     { type: DataTypes.TEXT },
}, { tableName: 'mercadolibre_fichas', indexes: [{ unique: true, fields: ['businessId', 'skuAgrupador'] }] });

// ─── MercadoLibreFoto (qué fotos de la tienda se le mandaron a cada publicación) ─────
// ML no devuelve la URL de origen de una foto: sin esto no hay forma de saber si una publicación ya tiene
// las fotos de la tienda. El hash es de la lista de URLs mandada. La crea `sync` (tabla nueva).
const MercadoLibreFoto = db.define('MercadoLibreFoto', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  mlItemId:   { type: DataTypes.STRING(30), allowNull: false },
  hash:       { type: DataTypes.STRING(64), allowNull: false },
}, { tableName: 'mercadolibre_fotos', indexes: [{ unique: true, fields: ['businessId', 'mlItemId'] }] });

// ─── FotoArchivo (los archivos de las fotos cuando se guardan en la base) ─────────
// Sin R2 ni volumen, las fotos de Stocker se guardan acá: sobreviven a los deploys y entran en los respaldos de la
// base. Son pocas (4 archivos por foto, ~400 KB). `archivo` es el nombre del almacén (s/<12 hex>/<16 hex>-400.webp).
const FotoArchivo = db.define('FotoArchivo', {
  archivo: { type: DataTypes.STRING(60), primaryKey: true },
  tipo:    { type: DataTypes.STRING(30), allowNull: false },
  datos:   { type: DataTypes.BLOB('long'), allowNull: false },
}, { tableName: 'foto_archivos' });

// ─── ProductVideo (un video corto por producto, para subir a Mercado Libre) ─────────
// El archivo va en la base (como las fotos sin R2): tope por video y por negocio en videoService. Sin asociaciones.
// La crea `sync` (tabla nueva).
const ProductVideo = db.define('ProductVideo', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  productId:  { type: DataTypes.INTEGER, allowNull: false },
  bytes:      { type: DataTypes.INTEGER, allowNull: false },
  segundos:   { type: DataTypes.FLOAT },                    // null si no se pudo leer del archivo
  datos:      { type: DataTypes.BLOB('long'), allowNull: false },
}, { tableName: 'product_videos', indexes: [{ unique: true, fields: ['businessId', 'productId'] }] });

// ─── ProductFoto (fotos de producto cargadas en Stocker) ─────────
// Van por el producto padre (cada tela tiene las suyas). `clave` es al azar y sin ids: la URL de la foto es
// pública. Cada foto son 4 archivos en el almacén (ver almacenFotos). Sin asociaciones: se filtra por businessId.
// La crea `sync` (tabla nueva).
const ProductFoto = db.define('ProductFoto', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  productId:  { type: DataTypes.INTEGER, allowNull: false },
  tipo:       { type: DataTypes.STRING(10), allowNull: false }, // 'color' | 'general'
  color:      { type: DataTypes.STRING(60) },                   // nulo si es general; el valor tal como está en la variante
  orden:      { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  clave:      { type: DataTypes.STRING(40), allowNull: false },
  ancho:      { type: DataTypes.INTEGER, allowNull: false },
  alto:       { type: DataTypes.INTEGER, allowNull: false },
  alt:        { type: DataTypes.STRING(150) },
}, { tableName: 'product_fotos', indexes: [{ fields: ['businessId', 'productId'] }] });

/* ─── MercadoLibreMensaje (lo que escribe el comprador) ──────────
 *
 * Se guarda en Stocker en vez de leerse de ML cada vez que alguien abre la
 * pantalla. Tres razones, en orden de importancia:
 *
 *   · Se puede saber qué está sin leer. ML marca leído cuando lo abrís EN ML;
 *     acá hace falta un estado propio para que la pantalla sirva como bandeja
 *     de trabajo y no como un espejo.
 *   · Un mensaje de una venta de hace dos meses se sigue viendo aunque ML ya
 *     no lo devuelva en las consultas recientes.
 *   · La pantalla abre sin esperar a la API de ML, que con doscientas ventas
 *     serían doscientas consultas.
 */
const MercadoLibreMensaje = db.define('MercadoLibreMensaje', {
  id:            { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:    { type: DataTypes.INTEGER, allowNull: false },
  // El id del mensaje en ML. Es lo que evita guardarlo dos veces cuando la
  // misma notificación llega repetida, que en ML pasa seguido.
  mensajeIdMl:   { type: DataTypes.STRING(80), allowNull: false },
  /*
   * El "pack": la conversación. Para una venta de un solo artículo coincide
   * con el número de la orden; cuando el comprador junta varias en un carrito,
   * ML abre una sola conversación para todas.
   */
  packId:        { type: DataTypes.STRING(30), allowNull: false },
  pedidoExterno: { type: DataTypes.STRING(40) },
  // 'comprador' o 'vendedor'. Los del vendedor se guardan igual: sin ellos la
  // conversación queda coja y no se entiende qué se contestó.
  deQuien:       { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'comprador' },
  remitenteMl:   { type: DataTypes.STRING(30) },
  texto:         { type: DataTypes.TEXT },
  // Los nombres de los archivos que mandó, si mandó. No se bajan: pesan y se
  // pueden mirar en ML; lo que hace falta acá es saber que existen.
  adjuntos:      { type: DataTypes.TEXT },
  enviadoEn:     { type: DataTypes.DATE },
  // Leído EN STOCKER. Es distinto de lo que diga ML: ver el comentario de arriba.
  leidoEn:       { type: DataTypes.DATE, allowNull: true },
  mlAccountId:   { type: DataTypes.INTEGER, allowNull: true },
}, {
  tableName: 'mercadolibre_mensajes',
  indexes: [
    { name: 'uq_ml_mensaje', unique: true, fields: ['businessId', 'mensajeIdMl'] },
    { name: 'idx_ml_mensaje_pack', fields: ['businessId', 'packId'] },
  ],
});

/* ─── MercadoLibreReclamo (reclamos que afectan a la cuenta) ──────
 *
 * Un reclamo tiene reloj: ML da un plazo para responder y, si se vence, lo
 * resuelve a favor del comprador y le pega a la reputación de la cuenta. Por
 * eso lo que se guarda no es sólo "hay un reclamo" sino hasta cuándo hay para
 * contestarlo, y un estado propio para llevar el seguimiento acá.
 */
const MercadoLibreReclamo = db.define('MercadoLibreReclamo', {
  id:            { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:    { type: DataTypes.INTEGER, allowNull: false },
  reclamoIdMl:   { type: DataTypes.STRING(40), allowNull: false },
  // Con qué venta tiene que ver, cuando ML lo dice.
  pedidoExterno: { type: DataTypes.STRING(40) },
  envioId:       { type: DataTypes.STRING(40) },
  // Lo que informa ML, tal cual: tipo, estado y etapa.
  tipo:          { type: DataTypes.STRING(40) },
  estadoMl:      { type: DataTypes.STRING(40) },
  etapa:         { type: DataTypes.STRING(40) },
  razon:         { type: DataTypes.STRING(200) },
  abiertoEn:     { type: DataTypes.DATE },
  /*
   * Hasta cuándo hay para contestar. Es el dato que convierte la lista en algo
   * accionable: sin él, un reclamo abierto hace tres días se ve igual que uno
   * que vence en dos horas.
   */
  venceEn:       { type: DataTypes.DATE },
  cerradoEn:     { type: DataTypes.DATE },
  // La respuesta cruda de ML, para poder mostrar lo que todavía no modelamos
  // sin tener que volver a pedirla.
  detalle:       { type: DataTypes.TEXT },
  // Seguimiento nuestro: quién lo tomó y qué se hizo. ML no tiene dónde anotar
  // esto y es lo que se pierde cuando lo maneja una persona sola de memoria.
  atendidoEn:    { type: DataTypes.DATE, allowNull: true },
  atendidoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
  nota:          { type: DataTypes.TEXT },
  ultimaSync:    { type: DataTypes.DATE },
  mlAccountId:   { type: DataTypes.INTEGER, allowNull: true },
}, {
  tableName: 'mercadolibre_reclamos',
  indexes: [
    { name: 'uq_ml_reclamo', unique: true, fields: ['businessId', 'reclamoIdMl'] },
    { name: 'idx_ml_reclamo_estado', fields: ['businessId', 'estadoMl'] },
  ],
});

// ─── VariantType (variantes maestras: Color, Talle, …) ───────────
const VariantType = db.define('VariantType', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  nombre:     { type: DataTypes.STRING(80), allowNull: false },
  valores:    {
    type: DataTypes.TEXT,
    allowNull: false,
    defaultValue: '[]',
    get() { try { return JSON.parse(this.getDataValue('valores')); } catch { return []; } },
    set(val) { this.setDataValue('valores', typeof val === 'string' ? val : JSON.stringify(val)); },
  },
}, { tableName: 'variant_types' });

// ─── Tela (catálogo de telas del negocio) ────────────────────────
// `codigo` (2 a 4 letras o números) es el segmento que lleva el SKU de los
// productos nuevos. Único por negocio, lo valida el controlador.
const Tela = db.define('Tela', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  nombre:     { type: DataTypes.STRING(60), allowNull: false },
  codigo:     { type: DataTypes.STRING(4), allowNull: false },
  activo:     { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
}, { tableName: 'telas' });

// ─── PasswordResetCode (recuperación de contraseña) ─────────────
const PasswordResetCode = db.define('PasswordResetCode', {
  id:           { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:   { type: DataTypes.INTEGER, allowNull: false },
  code:         { type: DataTypes.STRING(10), allowNull: false },
  attemptsLeft: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 4 },
  expiresAt:    { type: DataTypes.DATE, allowNull: false },
  usedAt:       { type: DataTypes.DATE },
  alertSentAt:  { type: DataTypes.DATE },
}, { tableName: 'password_reset_codes' });

// ─── AccountChangeCode ──────────────────────────────────────────
// Códigos para confirmar cambios sensibles de la cuenta del dueño: email y
// contraseña. Se separa de PasswordResetCode porque aquél es para recuperar
// el acceso desde afuera (sin sesión) y éste para modificar datos desde
// adentro, con la sesión ya iniciada — distinto flujo y distinto destinatario.
//
// `canal` queda preparado para sumar SMS/WhatsApp más adelante sin migrar.
const AccountChangeCode = db.define('AccountChangeCode', {
  id:           { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:   { type: DataTypes.INTEGER, allowNull: false },
  // email | password
  tipo:         { type: DataTypes.STRING(20), allowNull: false },
  // email | sms | whatsapp — hoy siempre email.
  canal:        { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'email' },
  // A dónde se mandó el código. En el cambio de email es la casilla NUEVA:
  // así se prueba que el dueño realmente la controla.
  destino:      { type: DataTypes.STRING(150), allowNull: false },
  code:         { type: DataTypes.STRING(10), allowNull: false },
  // Datos del cambio pendiente (ej. el email nuevo), en JSON.
  payload:      { type: DataTypes.TEXT },
  attemptsLeft: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 4 },
  expiresAt:    { type: DataTypes.DATE, allowNull: false },
  usedAt:       { type: DataTypes.DATE },
}, { tableName: 'account_change_codes' });

// ─── EmployeeSession (tracking) ──────────────────────────────────
const EmployeeSession = db.define('EmployeeSession', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  employeeId: { type: DataTypes.INTEGER, allowNull: false },
  ip:         { type: DataTypes.STRING(64) },
  userAgent:  { type: DataTypes.STRING(500) },
  loginAt:    { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  lastSeenAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { tableName: 'employee_sessions', timestamps: false });

/* ─── SesionCuenta (las sesiones abiertas, del dueño y de los empleados) ──
 *
 * El JWT sigue siendo la sesión: lleva la ventana de inactividad y el tope
 * absoluto, y los valida el servidor sin mirar la base. Esta tabla es la LISTA
 * y el INTERRUPTOR. Sin ella no había forma de ver qué computadoras tienen la
 * cuenta abierta ni de cerrar una sola: el único corte era `sesionesDesde`,
 * que echa a todas juntas.
 *
 * El token lleva el `sid` de su fila y requireAuth la lee en cada pedido. Una
 * fila cerrada deja afuera a su token en el pedido siguiente, aunque el JWT
 * siga firmado y vigente.
 *
 * `sid` es un identificador al azar y no el `id` de la fila a propósito: el id
 * es el que viaja en las rutas para cerrar una sesión y el que ve la pantalla,
 * y el sid no tiene por qué salir nunca del token.
 *
 * `tipo` es la verdad sobre de quién es la sesión, y no "employeeId nulo":
 * un empleado borrado deja su employeeId apuntando a nada, y esa fila no
 * puede pasar a contarse como del dueño.
 *
 * Es una tabla NUEVA, así que sus índices van acá y `sync` los crea con la
 * tabla. Una columna que se le sume más adelante va por ensureColumns y su
 * índice por INDICES: `sync` corre antes y un índice sobre una columna que
 * todavía no existe tira abajo el arranque.
 */
const SesionCuenta = db.define('SesionCuenta', {
  id:          { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  sid:         { type: DataTypes.STRING(36), allowNull: false },
  businessId:  { type: DataTypes.INTEGER, allowNull: false },
  // 'business' (el dueño) | 'employee'
  tipo:        { type: DataTypes.STRING(10), allowNull: false },
  employeeId:  { type: DataTypes.INTEGER, allowNull: true },
  // req.ip, que respeta TRUST_PROXY_HOPS. NO el primer valor de
  // X-Forwarded-For: ése lo escribe el cliente y puede poner cualquier cosa.
  ip:          { type: DataTypes.STRING(64), allowNull: true },
  userAgent:   { type: DataTypes.STRING(300), allowNull: true },
  // «Chrome · Windows», calculado al entrar. Es lo que reconoce una persona;
  // el user agent entero no lo lee nadie.
  dispositivo: { type: DataTypes.STRING(80), allowNull: true },
  creadaEn:    { type: DataTypes.DATE, allowNull: false },
  // Se escribe como mucho una vez por minuto, no en cada pedido.
  ultimaActividadEn: { type: DataTypes.DATE, allowNull: false },
  // El tope absoluto del token (creadaEn + SESSION_ABSOLUTE_HOURS).
  venceEn:     { type: DataTypes.DATE, allowNull: false },
  cerradaEn:   { type: DataTypes.DATE, allowNull: true },
  // usuario | cerrar-todo | remota | password | limite | baja
  motivoCierre: { type: DataTypes.STRING(20), allowNull: true },
  // Los minutos de inactividad con los que se abrió (los de la cuenta en ese
  // momento; null = SESSION_IDLE_MINUTES). Ver finDeVida.
  inactividadMin: { type: DataTypes.INTEGER, allowNull: true },
}, {
  tableName: 'sesiones_cuenta',
  timestamps: false,
  indexes: [
    { name: 'uq_sesiones_cuenta_sid', unique: true, fields: ['sid'] },
    { name: 'idx_sesiones_cuenta_negocio', fields: ['businessId', 'cerradaEn', 'ultimaActividadEn'] },
    { name: 'idx_sesiones_cuenta_empleado', fields: ['employeeId'] },
  ],
});

// ─── BusinessLocation ─────────────────────────────────────────────
const BusinessLocation = db.define('BusinessLocation', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  nombre:     { type: DataTypes.STRING(150), allowNull: false },
  direccion:  { type: DataTypes.STRING(255), allowNull: false },
  telefono:   { type: DataTypes.STRING(30) },
  /*
   * Qué es este lugar. No es una etiqueta decorativa: de cada tipo depende
   * qué se puede hacer con su stock.
   *
   *   local     Sucursal que atiende público. Vende y recibe reposición.
   *
   *   deposito  Entra la mercadería nueva y de ahí se transfiere. NO vende.
   *             Sin distinguirlo, el punto de venta ofrecía descontar de la
   *             bodega y el stock del salón quedaba mintiendo.
   *
   *   online    El stock reservado para las ventas web. Vende como un local,
   *             pero además es el único que se publica en MercadoLibre.
   *
   * Por qué online es un tipo aparte y no un local más: lo que se publica
   * tiene que ser stock contado y quieto. En los locales el conteo es
   * confiable; en el depósito la mercadería rota todo el tiempo, así que
   * publicar su stock es ofrecer online algo que quizá ya salió para una
   * sucursal. Separándolo, lo que ML muestra es lo que realmente se puede
   * despachar.
   *
   * Un negocio puede tener varios depósitos. Los que ya existían son locales:
   * es lo que eran hasta ahora y cambiarlos por adivinanza rompería sus ventas.
   */
  tipo:       { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'local' }, // local|deposito|online|feria
  /*
   * Si de este local sale la mercadería que se vende por internet.
   *
   * La tienda `online` existe para identificar el CANAL, no para llevar
   * inventario: en la práctica lo que se vende por Mercado Libre o Jumpseller
   * sale del salón. Publicar el stock del local `online` era publicar quince
   * unidades teniendo dos mil ochocientas en los locales.
   *
   * Es un tilde por local y no un local fijo porque la decisión cambia: un
   * negocio puede querer que su sucursal chica no aparezca online para no
   * quedarse sin nada en el salón un sábado.
   */
  abasteceOnline: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  /*
   * Cuándo una venta de este local pasa a precio mayorista.
   *
   * Hasta ahora eran tres prendas, escrito a mano en el controlador y otra vez
   * en dos pantallas. Con tres copias del mismo número, el día que alguien
   * cambie una, la pantalla muestra un precio y el servidor cobra otro.
   *
   *   cantidad  a partir de N prendas (lo de siempre; N por defecto, 3)
   *   monto     a partir de $X en la venta
   *   ambos     lo que se cumpla primero
   *   siempre   este local vende siempre al por mayor
   *   nunca     este local vende siempre al detalle
   *
   * Cada local tiene la suya: un puesto de feria puede vender todo al por mayor
   * mientras la sucursal del centro sigue pidiendo tres prendas.
   */
  mayoristaModo:     { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'cantidad' },
  mayoristaCantidad: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 3 },
  /*
   * El umbral por monto se mide con PRECIOS MINORISTAS.
   *
   * El precio depende del total y el total depende del precio: es circular y
   * hay que cortar por algún lado. Midiendo en lista, el cajero puede explicarlo
   * —"llegaste a $50.000, ahora va por mayor"— y el número que ve mientras arma
   * la venta es el mismo contra el que se compara.
   */
  mayoristaMonto:    { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  activo:     { type: DataTypes.BOOLEAN, defaultValue: true },
}, { tableName: 'business_locations' });

// ─── Role ─────────────────────────────────────────────────────────
const Role = db.define('Role', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  nombre:     { type: DataTypes.STRING(80), allowNull: false },
  // SQL Server almacena JSON como NVARCHAR(MAX)
  permisos:   {
    type: DataTypes.TEXT,   // se serializa/deserializa manualmente
    allowNull: false,
    defaultValue: '{"stock":"ninguno","ventas":"ninguno","facturacion":"ninguno","empleados":"ninguno","dashboard":"ninguno","cotizaciones":"ninguno"}',
    get() { try { return JSON.parse(this.getDataValue('permisos')); } catch { return {}; } },
    set(val) { this.setDataValue('permisos', typeof val === 'string' ? val : JSON.stringify(val)); },
  },
}, { tableName: 'roles' });

// ─── Employee ─────────────────────────────────────────────────────
const Employee = db.define('Employee', {
  id:             { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:     { type: DataTypes.INTEGER, allowNull: false },
  locationId:     { type: DataTypes.INTEGER, allowNull: true },
  roleId:         { type: DataTypes.INTEGER, allowNull: true },
  dni:            { type: DataTypes.STRING(20), allowNull: false },
  nombre:         { type: DataTypes.STRING(100), allowNull: false },
  apellido:       { type: DataTypes.STRING(100), allowNull: false },
  telefono:       { type: DataTypes.STRING(30) },
  email:          { type: DataTypes.STRING(150), allowNull: false },
  passwordHash:   { type: DataTypes.STRING(255) },
  /*
   * Igual que en el negocio, pero por empleado: cambiarle la contraseña a
   * alguien cierra las sesiones que esa contraseña había abierto.
   */
  sesionesDesde:  { type: DataTypes.DATE, allowNull: true },
  activo:         { type: DataTypes.BOOLEAN, defaultValue: true },
  ultimaConexion: { type: DataTypes.DATE, allowNull: true },
  /*
   * Inactivo porque el plan bajó y tiene menos usuarios, no porque lo haya
   * desactivado el dueño. Va siempre con `activo: false` —así todo lo que ya
   * mira `activo` (el login, requireAuth, el conteo del tope) lo deja afuera
   * sin tocarlo—, y es lo que permite reactivarlo solo cuando la cuenta vuelve
   * a subir de plan sin despertar a quien el dueño apagó a propósito. Sin
   * índice: llega por ensureColumns.
   */
  suspendidoPorPlan: { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
  /*
   * Las cuentas de Mercado Libre que este usuario puede ver y operar (ids, como JSON). Nulo = todas, como siempre.
   * Con una lista es un revendedor: sólo ve y toca lo de SUS cuentas y nada más del negocio (ver
   * mercadolibreRevendedorService y el candado de middleware/auth). Una lista vacía no ve ninguna: falla cerrado.
   */
  mlAccountIds: {
    type: DataTypes.TEXT, allowNull: true,
    get() {
      const crudo = this.getDataValue('mlAccountIds');
      if (crudo === null || crudo === undefined) return null;
      try { const l = JSON.parse(crudo); return Array.isArray(l) ? l.map(Number).filter(Number.isInteger) : []; } catch { return []; }
    },
    set(v) { this.setDataValue('mlAccountIds', v === null || v === undefined ? null : JSON.stringify(v)); },
  },
}, { tableName: 'employees' });

// ─── Client ───────────────────────────────────────────────────────
const Client = db.define('Client', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  nombre:     { type: DataTypes.STRING(100), allowNull: false },
  apellido:   { type: DataTypes.STRING(100) },
  email:      { type: DataTypes.STRING(150) },
  telefono:   { type: DataTypes.STRING(30) },
  whatsapp:   { type: DataTypes.STRING(30) },
  cuit:       { type: DataTypes.STRING(20) },
  dni:        { type: DataTypes.STRING(20) },
  direccion:  { type: DataTypes.STRING(255) },
  tipo:       { type: DataTypes.STRING(20), defaultValue: 'minorista' }, // minorista|mayorista|empresa
  notas:      { type: DataTypes.TEXT },
  /*
   * Cuenta corriente.
   *
   * `saldoCuenta` es lo que el cliente debe: positivo = nos debe. Está
   * desnormalizado a propósito — la alternativa es sumar todos los movimientos
   * en cada validación de límite, y esa suma corre en medio de cada venta a
   * crédito. Se actualiza siempre dentro de la misma transacción que crea el
   * movimiento, así no puede quedar desfasado.
   *
   * `limiteCredito` en 0 con `cuentaHabilitada` en false es el estado normal:
   * el cliente paga al contado y no puede comprar fiado.
   */
  cuentaHabilitada: { type: DataTypes.BOOLEAN, defaultValue: false },
  limiteCredito:    { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  saldoCuenta:      { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
}, { tableName: 'clients' });

// ─── ClientAccountEntry (movimiento de cuenta corriente) ─────────
// Libro mayor del cliente: cada fila es una deuda que nace (cargo) o que se
// cancela (pago). El saldo del cliente sale de acá; la columna `saldoCuenta`
// es sólo la caché.
const ClientAccountEntry = db.define('ClientAccountEntry', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  clientId:   { type: DataTypes.INTEGER, allowNull: false },
  // Venta que originó el cargo. Null en ajustes manuales y en los pagos.
  saleId:     { type: DataTypes.INTEGER, allowNull: true },
  employeeId: { type: DataTypes.INTEGER, allowNull: true },
  // cargo = el cliente se lleva mercadería y queda debiendo.
  // pago  = trae plata y baja la deuda.
  tipo:       { type: DataTypes.STRING(10), allowNull: false },
  monto:      { type: DataTypes.DECIMAL(12,2), allowNull: false },
  // Saldo que quedó después de este movimiento. Congelado: sirve para leer el
  // extracto sin recalcular, y para detectar si la caché se desincronizó.
  saldoPosterior: { type: DataTypes.DECIMAL(12,2), allowNull: true },
  // Con qué pagó (sólo en los pagos).
  paymentMethodId: { type: DataTypes.INTEGER, allowNull: true },
  medioPago:  { type: DataTypes.STRING(60) },
  notas:      { type: DataTypes.STRING(255) },
  fecha:      { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { tableName: 'client_account_entries' });

// ─── Product ──────────────────────────────────────────────────────
const Product = db.define('Product', {
  id:              { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:      { type: DataTypes.INTEGER, allowNull: false },
  sku:             { type: DataTypes.STRING(80), allowNull: false },
  skuAgrupador:    { type: DataTypes.STRING(80), allowNull: false },
  titulo:          { type: DataTypes.STRING(200), allowNull: false },
  descripcion:     { type: DataTypes.TEXT },
  precioMinorista: { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  precioMayorista: { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  costo:           { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  variantes: {
    type: DataTypes.TEXT,
    defaultValue: '{}',
    get() { try { return JSON.parse(this.getDataValue('variantes')); } catch { return {}; } },
    set(val) { this.setDataValue('variantes', typeof val === 'string' ? val : JSON.stringify(val)); },
  },
  modelo:             { type: DataTypes.STRING(80) },
  categoria:          { type: DataTypes.STRING(80) },
  genero:             { type: DataTypes.STRING(40) },
  /*
   * De qué tela es (frizada, rústica…). Texto del catálogo `telas`, para que no
   * haya "Frizado", "frizada" y "FRIZ". Una misma prenda en dos telas son DOS
   * productos con su stock, precio y publicación de Mercado Libre: mezclarlos
   * mandó tela de verano a una publicación de invierno. Nulo en lo viejo.
   */
  tela:               { type: DataTypes.STRING(60), allowNull: true },
  activo:             { type: DataTypes.BOOLEAN, defaultValue: true },
  // Pausa manual: todas sus variantes salen con 0 en todos los canales (ML, tienda, mayorista, WhatsApp) hasta reactivarla.
  pausado:            { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
  fechaActualizacion: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
  /*
   * Producto de feria: se vende sin llevar inventario.
   *
   * Hay negocios con puestos de feria donde lo único que importa es registrar
   * QUÉ se vendió, no cuánto queda. Estos productos tienen un solo SKU —el
   * padre ES la variante, sin color ni talle—, precio propio, y su stock no se
   * consulta ni se mueve nunca.
   *
   * Es una bandera y no una tabla aparte porque siguen siendo productos: se
   * venden, se facturan y se cuentan en el total del negocio como cualquier
   * otro. Lo único que cambia es que quedan afuera de todo lo que presupone un
   * inventario — depósito, reposición, MercadoLibre y Stock a regularizar.
   */
  esFeria:        { type: DataTypes.BOOLEAN, defaultValue: false },
  /*
   * De qué producto del catálogo normal salió este de feria.
   *
   * Se guarda para poder decir "esto es el Loan Pantalón" cuando alguien mira
   * el de feria, y para no generarlo dos veces. No arrastra cambios: si al
   * original le cambian el título, el de feria conserva el suyo, que puede ser
   * distinto a propósito.
   */
  origenProductId: { type: DataTypes.INTEGER, allowNull: true },
  /*
   * Qué lleva un combo, cuando este producto lo es. JSON:
   *   { eje: 'Talle', piezas: [{ productId, cantidad, fijos: { Color: 'Negro' } }] }
   *
   * Un combo junta productos DISTINTOS (remera + pantalón) y se genera una
   * variante por cada talle que tienen en común. Las variantes y sus
   * componentes ya dicen qué descuenta cada una; esto guarda la regla con la
   * que se generaron, que es lo único que permite agregar solo un talle nuevo
   * el día que las prendas lo sumen. Nulo en todo lo que no es combo.
   */
  definicionCombo: { type: DataTypes.TEXT, allowNull: true },
}, { tableName: 'products' });

// ─── ProductVariant ───────────────────────────────────────────────
const ProductVariant = db.define('ProductVariant', {
  id:              { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  productId:       { type: DataTypes.INTEGER, allowNull: false },
  /*
   * Copia del negocio del producto. Ver ensureColumns: es lo que permite que el
   * SKU sea único dentro de un negocio en vez de único en todo Stocker.
   *
   * Nullable en el modelo aunque en la práctica nunca lo sea: las bases que
   * vienen de antes tienen filas sin completar hasta que corre el relleno, y
   * declararlo obligatorio rompería el arranque justo en esas.
   */
  businessId:      { type: DataTypes.INTEGER, allowNull: true },
  sku:             { type: DataTypes.STRING(100), allowNull: false },
  // Código que devuelve el lector de barras. Puede ser el EAN del proveedor
  // o el de una etiqueta propia. Si está vacío, el escaneo cae al SKU.
  codigoBarras:    { type: DataTypes.STRING(60) },
  variante1Nombre: { type: DataTypes.STRING(40) },
  variante1Valor:  { type: DataTypes.STRING(80) },
  variante2Nombre: { type: DataTypes.STRING(40) },
  variante2Valor:  { type: DataTypes.STRING(80) },
  stock:           { type: DataTypes.INTEGER, defaultValue: 0 },
  stockMinimo:     { type: DataTypes.INTEGER, defaultValue: 5 },
  /*
   * Margen de seguridad para Mercado Libre: unidades que no se publican.
   *
   * A ML va lo disponible menos este número. Es para lo que se vende rápido en
   * el mostrador: entre una venta en el local y la próxima sincronización, ML
   * puede vender la misma prenda dos veces. En un pack son packs enteros.
   * Nulo o cero, que es lo normal: se publica todo lo disponible.
   */
  margenMl: { type: DataTypes.INTEGER, allowNull: true, defaultValue: 0 },
  /*
   * Un pack no lleva stock propio: lo lleva lo que tiene adentro.
   *
   * Un "pack de 3 remeras" es una forma de vender, no mercadería aparte. Las
   * tres remeras están en el estante una sola vez, y cuando se vende el pack
   * salen esas tres — no una cuarta cosa llamada pack.
   *
   * Por eso el pack ES una variante y no una tabla nueva: la sincronización con
   * Mercado Libre busca por SKU sobre variantes, la cola de pedidos resuelve
   * SKU sobre variantes y el picking arma sobre variantes. Con una entidad
   * aparte habría que enseñarle a los tres caminos que existe otra clase de
   * cosa vendible, y el día que alguien agregue un cuarto camino se va a
   * olvidar. Con esta marca, un pack entra por donde ya entra todo.
   *
   * Lo que cambia es de dónde sale su stock: no de `variant_stocks` sino de la
   * cuenta sobre sus componentes. Ver packService.
   */
  esPack:          { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  /*
   * Con qué plataformas online está sincronizada esta variante.
   *
   * Lista separada por comas: 'mercadolibre', 'mercadolibre,jumpseller', o
   * vacío. Vacío significa que ninguna plataforma la encontró por SKU, y eso
   * hay que poder verlo de un vistazo: una variante sin sincronizar es una que
   * se puede vender online sin que Stocker se entere, o que no se ofrece
   * aunque haya stock. Las dos cosas terminan en un reclamo.
   *
   * Se guarda como texto y no como tabla aparte porque es un dato derivado de
   * la última sincronización: se reescribe entero cada vez y nadie lo cruza
   * con otra cosa.
   */
  sincronizadoCon: { type: DataTypes.STRING(120), allowNull: true },
  sincronizadoEn:  { type: DataTypes.DATE, allowNull: true },
  // Cuentas de ML donde Stocker la mantiene en 0 a pedido ('mercadolibre:<id>,...'). Ver mercadolibreCuentasService.pausarVariantes.
  pausadoEnMl:     { type: DataTypes.STRING(120), allowNull: true },
  // Pausa manual de la variante en todos los canales (no se vende más). Distinta de no tener stock.
  pausado:         { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
  activo:          { type: DataTypes.BOOLEAN, defaultValue: true },
  /*
   * Precio propio de la variante. NULL = usa el del producto.
   *
   * Nulo y no cero, y la diferencia importa: un talle especial que sale más
   * caro necesita su precio, pero la mayoría de las variantes comparte el del
   * padre y tiene que seguir haciéndolo. Con cero por defecto, subir el precio
   * del producto no llegaría a ninguna variante y todo pasaría a valer nada.
   *
   * El nulo también es lo que permite cambiar el precio de un producto de
   * cuarenta variantes tocando un solo número, que es el caso habitual.
   */
  precioMinorista: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  precioMayorista: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  costo:           { type: DataTypes.DECIMAL(12, 2), allowNull: true },
}, { tableName: 'product_variants' });

/*
 * El negocio se completa solo a partir del producto.
 *
 * Va en un hook y no en cada controlador a propósito: las variantes se crean
 * desde el alta de producto, el alta individual, la importación de Excel y la
 * sincronización con Mercado Libre. Repartir la responsabilidad entre cuatro
 * lugares es garantizar que el quinto se olvide, y una fila sin negocio no sólo
 * queda fuera de su propio listado: bloquea la creación del índice único.
 */
ProductVariant.addHook('beforeValidate', async (variante, opciones) => {
  if (variante.businessId || !variante.productId) return;
  const producto = await Product.findByPk(variante.productId, {
    attributes: ['businessId'],
    transaction: opciones.transaction,
  });
  if (producto) variante.businessId = producto.businessId;
});

/*
 * ─── Historial de cambios de precio ──────────────────────────────
 *
 * Una cabecera por cambio (un aplicar masivo, una edición, una importación) y
 * una fila de detalle por cada valor que cambió. Se separan porque el cambio
 * masivo toca hasta 20.000 valores con los mismos datos de quién, cuándo y con
 * qué parámetros: repetirlos en cada fila multiplica el tamaño por nada, y la
 * lista de "qué se cambió y cuándo" lee sólo cabeceras.
 *
 * Ninguna columna apunta a productos, variantes ni empleados con una clave
 * foránea: el historial tiene que sobrevivir a que se borren. El nombre de
 * quien lo hizo se guarda copiado por lo mismo.
 */
const PrecioCambio = db.define('PrecioCambio', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  // Null = lo hizo el dueño de la cuenta (no es un empleado).
  employeeId: { type: DataTypes.INTEGER, allowNull: true },
  usuarioNombre: { type: DataTypes.STRING(150), allowNull: true },
  fecha:      { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  // masivo | manual | excel | variantes | feria
  origen:     { type: DataTypes.STRING(12), allowNull: false },
  // Para 'masivo', los parámetros (precio/base/modo/valor/redondeo/categorias) y
  // cuántos productos y variantes cambió. Para los demás, sólo los conteos.
  resumen: {
    type: DataTypes.TEXT,
    allowNull: true,
    get() { try { return JSON.parse(this.getDataValue('resumen')); } catch { return null; } },
    set(val) { this.setDataValue('resumen', val == null ? null : JSON.stringify(val)); },
  },
  // Cuántas filas de detalle tiene: la lista las muestra sin contarlas.
  filas:      { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
}, {
  tableName: 'precio_cambios',
  timestamps: false,
  indexes: [{ name: 'idx_precio_cambios_negocio_fecha', fields: ['businessId', 'fecha'] }],
});

const PrecioCambioDetalle = db.define('PrecioCambioDetalle', {
  id:             { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  precioCambioId: { type: DataTypes.INTEGER, allowNull: false },
  productId:      { type: DataTypes.INTEGER, allowNull: false },
  // Null = el cambio es del precio del producto, no de una variante.
  variantId:      { type: DataTypes.INTEGER, allowNull: true },
  // precioMinorista | precioMayorista | costo
  campo:          { type: DataTypes.STRING(20), allowNull: false },
  // Null en una variante = hereda el del producto.
  antes:          { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  despues:        { type: DataTypes.DECIMAL(12, 2), allowNull: true },
}, {
  tableName: 'precio_cambio_detalle',
  timestamps: false,
  indexes: [
    { name: 'idx_precio_detalle_cambio', fields: ['precioCambioId'] },
    { name: 'idx_precio_detalle_producto', fields: ['productId'] },
  ],
});

/*
 * ─── VariantStock: el stock de una variante EN UN LOCAL ──────────
 *
 * Cada local tiene los mismos productos y distinto stock. Esta tabla es la
 * verdad: una fila por combinación de variante y local.
 *
 * `ProductVariant.stock` se conserva como el TOTAL, recalculado como la suma de
 * estas filas cada vez que una cambia. Es una desnormalización a propósito y
 * conviene entender por qué: media docena de pantallas —métricas, publicación
 * en Mercado Libre, exportación a Excel, el buscador del punto de venta,
 * etiquetas— leen ese campo y lo que quieren mostrar es justamente el total.
 * Reescribirlas todas de una para que sumen por su cuenta es la forma segura de
 * dejar una sin migrar y que muestre un número inventado durante meses.
 *
 * Quien escribe stock lo hace por services/stockService, que actualiza la fila
 * del local y el total en la misma transacción. Ningún controlador toca
 * `ProductVariant.stock` directamente.
 */
const VariantStock = db.define('VariantStock', {
  id:               { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:       { type: DataTypes.INTEGER, allowNull: false },
  productVariantId: { type: DataTypes.INTEGER, allowNull: false },
  locationId:       { type: DataTypes.INTEGER, allowNull: false },
  /*
   * Lo que hay en el estante. No baja hasta que la mercadería sale de verdad.
   */
  stock:            { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  /*
   * Lo que está apartado y todavía no salió.
   *
   * Una venta online reserva en el momento en que entra: nadie más puede
   * vender esa unidad, pero sigue estando en el estante hasta que alguien la
   * pickea y la despacha. Ahí la reserva se convierte en egreso.
   *
   * Es lo que separa dos preguntas que antes eran la misma:
   *
   *   · ¿Cuánto hay?      → `stock`, y es lo que tiene que decir un recuento.
   *   · ¿Cuánto se puede
   *     vender?           → `stock - reservado`, que es lo que se publica y lo
   *                         que el mostrador puede comprometer.
   *
   * Con un solo número había que elegir entre no sobrevender y que el libro
   * coincidiera con el estante. Descontando al vender, el inventario decía que
   * la prenda no estaba mientras seguía colgada esperando que la pickearan; sin
   * descontar, la misma unidad se vendía dos veces.
   *
   * Invariante: 0 <= reservado <= stock. Lo sostienen las restas condicionadas
   * de stockService, que es el único lugar que lo escribe.
   */
  reservado:        { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  // Mínimo por local: un depósito central y un local de barrio no reponen con
  // el mismo umbral.
  stockMinimo:      { type: DataTypes.INTEGER, allowNull: true },
}, {
  tableName: 'variant_stocks',
  indexes: [
    { name: 'uq_variant_stock', unique: true, fields: ['productVariantId', 'locationId'] },
    { name: 'idx_variant_stock_local', fields: ['businessId', 'locationId'] },
  ],
});

/* ═══════════════════════════════════════════════════════════════════
 * Qué lleva un pack
 *
 * Una fila por componente: "el pack X lleva 3 de la variante Y". Varias filas
 * permiten un pack mixto —una remera y un short— que es el caso siguiente
 * apenas alguien arma el primero.
 *
 * Un componente NO puede ser otro pack. Se valida al crearlo: packs anidados
 * obligan a resolver la cuenta de stock en profundidad, y con un ciclo —A lleva
 * B, B lleva A— la cuenta no termina nunca. No vale la complejidad para un caso
 * que nadie pidió.
 * ═══════════════════════════════════════════════════════════════════ */
const PackComponente = db.define('PackComponente', {
  id:               { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:       { type: DataTypes.INTEGER, allowNull: false },
  // La variante que ES el pack.
  packVariantId:    { type: DataTypes.INTEGER, allowNull: false },
  // Lo que el pack lleva adentro.
  componenteVariantId: { type: DataTypes.INTEGER, allowNull: false },
  // Cuántas unidades de ese componente entran en UN pack.
  cantidad:         { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
}, {
  tableName: 'pack_componentes',
  indexes: [
    // Un componente aparece una sola vez por pack: dos filas del mismo
    // componente son la misma cantidad escrita en dos lugares, y el día que se
    // corrija una queda la otra.
    { name: 'uq_pack_componente', unique: true, fields: ['packVariantId', 'componenteVariantId'] },
    { name: 'idx_pack_componente_comp', fields: ['componenteVariantId'] },
  ],
});

// ─── StockMovement ────────────────────────────────────────────────
const StockMovement = db.define('StockMovement', {
  id:               { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  productVariantId: { type: DataTypes.INTEGER, allowNull: false },
  locationId:       { type: DataTypes.INTEGER, allowNull: true },
  employeeId:       { type: DataTypes.INTEGER, allowNull: true },
  saleItemId:       { type: DataTypes.INTEGER, allowNull: true },
  tipo:             { type: DataTypes.STRING(20), allowNull: false }, // ingreso|egreso|ajuste|devolucion
  cantidad:         { type: DataTypes.INTEGER, allowNull: false },
  stockAnterior:    { type: DataTypes.INTEGER, allowNull: false },
  stockNuevo:       { type: DataTypes.INTEGER, allowNull: false },
  motivo:           { type: DataTypes.STRING(255) },
  fechaMovimiento:  { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
}, { tableName: 'stock_movements', timestamps: false });

/* ═══════════════════════════════════════════════════════════════════
 * Circuito depósito → local
 *
 * Dos documentos, cada uno con su hoja de items, que juntos cubren el camino
 * de la mercadería desde que baja del camión hasta que está en la góndola:
 *
 *   StockIngreso       mercadería nueva que entra al depósito.
 *   PedidoReposicion   lo que un local pide y el depósito le manda.
 *
 * Los dos guardan quién hizo cada paso y cuándo, porque son justamente los
 * papeles que alguien va a querer revisar cuando las cantidades no cierren.
 * Nada se borra: rechazar y anular son estados, no un DELETE.
 * ═══════════════════════════════════════════════════════════════════ */

// ─── StockIngreso ─────────────────────────────────────────────────
const StockIngreso = db.define('StockIngreso', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  // Siempre un depósito: la mercadería cruda no entra por el salón.
  locationId: { type: DataTypes.INTEGER, allowNull: false },
  employeeId: { type: DataTypes.INTEGER, allowNull: true },
  numero:     { type: DataTypes.STRING(25), allowNull: false },
  /*
   * Cómo se contó, que es lo que decide si el stock sube solo o espera firma.
   *
   *   etiquetas → se contó una vez y se imprimieron etiquetas en el acto. El
   *               stock sube ahí mismo: la etiqueta impresa ya es la prueba
   *               física de la cuenta y hacerlo contar de nuevo para "confirmar"
   *               es el error que este circuito viene a sacar.
   *   conteo    → se contó a mano, sin etiquetas. Queda pendiente de que
   *               oficina lo acepte.
   */
  origen:     { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'etiquetas' },
  // aplicado|pendiente|rechazado|anulado
  estado:     { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pendiente' },
  // Cuando el ingreso nace para cubrir un pedido del local.
  pedidoId:   { type: DataTypes.INTEGER, allowNull: true },
  notas:      { type: DataTypes.STRING(500) },
  /*
   * El porqué del rechazo o de la anulación. Es obligatorio en el controller:
   * un ingreso que desaparece sin explicación es exactamente el agujero por el
   * que después nadie puede reconstruir qué pasó.
   */
  motivo:     { type: DataTypes.STRING(500) },
  resueltoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
  resueltoEn:            { type: DataTypes.DATE, allowNull: true },
}, { tableName: 'stock_ingresos' });

const StockIngresoItem = db.define('StockIngresoItem', {
  id:               { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  ingresoId:        { type: DataTypes.INTEGER, allowNull: false },
  productVariantId: { type: DataTypes.INTEGER, allowNull: false },
  cantidad:         { type: DataTypes.INTEGER, allowNull: false },
  /*
   * Copia del SKU y la descripción al momento del ingreso.
   *
   * El remito tiene que poder leerse dentro de un año aunque la variante se
   * haya renombrado o dado de baja. Sin la copia, el historial muestra filas
   * vacías justo cuando se lo consulta para discutir un faltante.
   */
  sku:              { type: DataTypes.STRING(100) },
  descripcion:      { type: DataTypes.STRING(255) },
}, { tableName: 'stock_ingreso_items' });

// ─── PedidoReposicion ─────────────────────────────────────────────
const PedidoReposicion = db.define('PedidoReposicion', {
  id:          { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:  { type: DataTypes.INTEGER, allowNull: false },
  numero:      { type: DataTypes.STRING(25), allowNull: false },
  // Quién pide (local) y de dónde sale (depósito).
  locationId:  { type: DataTypes.INTEGER, allowNull: false },
  depositoId:  { type: DataTypes.INTEGER, allowNull: true },
  solicitadoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
  /*
   * pendiente → aprobado → enviado → recibido | recibido_parcial
   *           ↘ rechazado                      ↘ (faltantes con nota)
   *
   * `enviado` es el estado en el que la mercadería ya salió del depósito y
   * todavía no llegó: en tránsito. Existe porque el stock sale al despachar,
   * así que durante el viaje no está en ningún lado y tiene que poder verse.
   */
  estado:      { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pendiente' },
  notas:       { type: DataTypes.STRING(500) },

  aprobadoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
  aprobadoEn:            { type: DataTypes.DATE, allowNull: true },
  motivoRechazo:         { type: DataTypes.STRING(500) },

  enviadoPorEmployeeId:  { type: DataTypes.INTEGER, allowNull: true },
  enviadoEn:             { type: DataTypes.DATE, allowNull: true },

  recibidoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
  recibidoEn:            { type: DataTypes.DATE, allowNull: true },
  notaRecepcion:         { type: DataTypes.STRING(500) },

  /*
   * El saldo: lo que se pidió y nunca salió del depósito.
   *
   * Es `pedida - enviada`, y NO `pedida - recibida`. La diferencia importa:
   * lo que salió y no llegó es una pérdida en tránsito que hay que investigar,
   * no mercadería para volver a mandar. Confundirlas haría despachar dos veces
   * la misma prenda.
   *
   * Un pedido con saldo queda esperando una decisión —mandarlo o darlo de
   * baja— y se muestra primero en la bandeja para que nadie se olvide. La
   * alternativa, cerrarlo en silencio, obliga al local a darse cuenta solo y a
   * pedir todo de nuevo.
   */
  saldoEstado:    { type: DataTypes.STRING(20), allowNull: true },  // pendiente|aceptado|rechazado
  saldoMotivo:    { type: DataTypes.STRING(500) },
  saldoResueltoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
  saldoResueltoEn:            { type: DataTypes.DATE, allowNull: true },
  // El pedido que continúa a éste, cuando el saldo se acepta y se rearma.
  pedidoOrigenId: { type: DataTypes.INTEGER, allowNull: true },
}, { tableName: 'pedidos_reposicion' });

const PedidoReposicionItem = db.define('PedidoReposicionItem', {
  id:               { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  pedidoId:         { type: DataTypes.INTEGER, allowNull: false },
  productVariantId: { type: DataTypes.INTEGER, allowNull: false },
  /*
   * Las tres cantidades del circuito, y las tres hacen falta.
   *
   * Pedida vs enviada muestra qué no había en el depósito; enviada vs recibida
   * muestra qué se perdió en el camino. Guardando una sola, cualquier faltante
   * es indistinguible de un error de carga.
   */
  cantidadPedida:   { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  cantidadEnviada:  { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  cantidadRecibida: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  notaFaltante:     { type: DataTypes.STRING(300) },
  sku:              { type: DataTypes.STRING(100) },
  descripcion:      { type: DataTypes.STRING(255) },
}, { tableName: 'pedido_reposicion_items' });

/*
 * ══ El puente con un sistema de afuera ═══════════════════════════
 *
 * Hoy lo usa ISUWAYA, el portal de pedidos mayoristas: el cliente arma el
 * pedido allá y acá entra como una solicitud para revisar.
 *
 * ── Por qué una credencial propia y no un login ──────────────────
 *
 * La sesión de una persona no sirve para esto: se corta a los 30 minutos de
 * inactividad, se revoca cuando el dueño cambia la contraseña, y con doble
 * factor no se puede renovar sola. Una integración que se apaga sin avisar es
 * peor que una que no existe, porque los pedidos se pierden en silencio.
 *
 * ── El negocio sale de acá y NUNCA del pedido ────────────────────
 *
 * Es la misma regla que ya vale para Mercado Libre: si el negocio viniera en
 * el cuerpo, cualquiera con una credencial podría escribir ventas, stock y
 * cuenta corriente en la cuenta de otro cliente de Stocker.
 */
const IntegracionExterna = db.define('IntegracionExterna', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  // 'isuwaya' | el que se sume después.
  origen:     { type: DataTypes.STRING(20), allowNull: false },
  nombre:     { type: DataTypes.STRING(100), allowNull: true },
  /*
   * El token se guarda hasheado, como los códigos de recuperación.
   *
   * Lo generamos nosotros con azar de sobra, así que no hay diccionario que
   * probar y bcrypt sólo costaría tiempo en cada pedido. Lo que sí importa es
   * que una copia de la base no alcance para hacerse pasar por ISUWAYA.
   */
  tokenHash:  { type: DataTypes.STRING(64), allowNull: false },
  // Los últimos caracteres del token en claro, para reconocerlo en la pantalla
  // sin poder reconstruirlo.
  pista:      { type: DataTypes.STRING(12), allowNull: true },
  activa:     { type: DataTypes.BOOLEAN, defaultValue: true },
  ultimoUsoEn: { type: DataTypes.DATE, allowNull: true },
}, {
  tableName: 'integraciones_externas',
  indexes: [
    { name: 'uq_integracion_token', unique: true, fields: ['tokenHash'] },
    { name: 'ix_integracion_negocio', fields: ['businessId', 'origen'] },
  ],
});

/*
 * Un pedido de afuera esperando que alguien lo mire.
 *
 * No es una venta todavía y esa es toda la idea: la venta la crea la persona
 * que aprueba, con su sesión, su local y su caja. Hasta entonces no se toca
 * inventario, no se numera nada y no aparece en ninguna métrica.
 *
 * ── Por qué no se reusó la cola de Mercado Libre ─────────────────
 *
 * Esa cola APARTA stock y decide sola por stock; un pedido mayorista se hace a
 * pedido, sin stock, y lo decide una persona. Meter las dos políticas en la
 * misma tabla es tocar con las manos adentro del circuito por el que hoy entra
 * la venta online.
 *
 * ── El último envío gana ─────────────────────────────────────────
 *
 * El origen manda el pedido ENTERO cada vez que cambia, con un número de
 * secuencia. Reintentar es volver a mandar cómo quedó, así que no importa
 * cuántas veces llegue ni en qué orden: se guarda el más nuevo y se descarta
 * el que llegó tarde. Una vez revisada, la solicitud ya no se pisa.
 */
const SolicitudMayorista = db.define('SolicitudMayorista', {
  id:            { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:    { type: DataTypes.INTEGER, allowNull: false },
  origen:        { type: DataTypes.STRING(20), allowNull: false },
  // El número del pedido EN el origen (ISU-137). Con el negocio y el origen
  // forma la clave de la idempotencia.
  pedidoExterno: { type: DataTypes.STRING(60), allowNull: false },
  secuencia:     { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },

  // pendiente → aceptada | rechazada | cancelada
  estado:        { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'pendiente' },
  // En qué estado dice el origen que está el pedido (pendiente, confirmado,
  // modificado, cancelado…). Es suyo y no se traduce: sirve para ver cuando
  // los dos lados dejaron de coincidir.
  estadoOrigen:  { type: DataTypes.STRING(20), allowNull: true },

  total:         { type: DataTypes.DECIMAL(12, 2), defaultValue: 0 },
  unidades:      { type: DataTypes.INTEGER, defaultValue: 0 },
  /*
   * Cómo se acordó cobrar, según el origen: contado | cuenta_corriente |
   * financiado. Es una propuesta, no una orden: la decisión final la toma
   * quien aprueba, que es el que conoce el límite de crédito del cliente.
   */
  pagoCondicion: { type: DataTypes.STRING(20), allowNull: true },
  pagoForma:     { type: DataTypes.STRING(60), allowNull: true },

  // Comprador, cliente y envío como los manda el origen, en JSON. Se guardan
  // enteros porque quien revisa necesita ver a dónde va el pedido, y traducir
  // cada campo a una columna propia ataría esta tabla al formato del origen.
  comprador:     { type: DataTypes.TEXT, allowNull: true },
  cliente:       { type: DataTypes.TEXT, allowNull: true },
  envio:         { type: DataTypes.TEXT, allowNull: true },

  creadoEnOrigen:      { type: DataTypes.STRING(40), allowNull: true },
  actualizadoEnOrigen: { type: DataTypes.STRING(40), allowNull: true },

  revisadoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
  revisadoEn:            { type: DataTypes.DATE, allowNull: true },
  motivoRechazo:         { type: DataTypes.STRING(500), allowNull: true },
  // La venta que salió de aceptarla. Es lo que evita crearla dos veces.
  saleId:                { type: DataTypes.INTEGER, allowNull: true },
  /*
   * El origen cambió el pedido DESPUÉS de que acá se revisó.
   *
   * Una solicitud revisada no se pisa: la venta ya existe y reescribirla por
   * detrás sería cambiarle el importe a algo que ya se cobró. Pero perder el
   * aviso es peor: el depósito prepararía lo que el cliente ya no pidió. Se
   * anota el cambio en JSON y la bandeja lo muestra para que una persona
   * decida.
   */
  cambioPosterior:       { type: DataTypes.TEXT, allowNull: true },
}, {
  tableName: 'solicitudes_mayoristas',
  indexes: [
    /*
     * El índice único de verdad, desde el primer día.
     *
     * La tabla de pedidos de plataforma promete esta protección en sus
     * comentarios y no la tiene: se defiende con un SELECT previo, que deja
     * una ventana de carrera. Con un origen que reintenta solo ante un
     * timeout, esa ventana se visita seguido.
     */
    { name: 'uq_solicitud_externa', unique: true, fields: ['businessId', 'origen', 'pedidoExterno'] },
    { name: 'ix_solicitud_estado', fields: ['businessId', 'estado'] },
  ],
});

const SolicitudMayoristaItem = db.define('SolicitudMayoristaItem', {
  id:           { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  solicitudId:  { type: DataTypes.INTEGER, allowNull: false },
  /*
   * El SKU va SIEMPRE en texto, y la variante puede faltar.
   *
   * El catálogo del origen se importó de acá, pero se desfasa: un color que se
   * renombró, una variante que se borró, otra que allá se inventó. Saltear esa
   * línea haría que el pedido se vea completo cuando no lo está. Guardando el
   * texto, quien revisa ve exactamente qué no se pudo identificar.
   */
  sku:              { type: DataTypes.STRING(100), allowNull: false },
  productVariantId: { type: DataTypes.INTEGER, allowNull: true },
  cantidad:         { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  // Lo que el origen muestra en su remito. Descriptivo: el precio de la venta
  // lo pone Stocker con su lista y su regla.
  descripcion:      { type: DataTypes.STRING(255), allowNull: true },
  /*
   * El precio con el que el origen valorizó la línea.
   *
   * No se usa para cobrar: se muestra al lado del precio de Stocker para que
   * la diferencia se vea ANTES de aceptar. Un pedido que el cliente aceptó por
   * un importe y acá se registra por otro es un reclamo asegurado.
   */
  precioOrigen:     { type: DataTypes.DECIMAL(12, 2), allowNull: true },
}, { tableName: 'solicitud_mayorista_items' });

SolicitudMayorista.hasMany(SolicitudMayoristaItem, { as: 'items', foreignKey: 'solicitudId' });
SolicitudMayoristaItem.belongsTo(SolicitudMayorista, { as: 'solicitud', foreignKey: 'solicitudId' });

/*
 * Un pedido de cotización de un desarrollo a medida: el portal mayorista
 * propio de un negocio, o conectar su tienda online.
 *
 * Se llama "de desarrollo" para no confundirla con las cotizaciones de venta
 * (COT-), que son otra cosa y viven en `sales`.
 *
 * ── Se guarda primero, se avisa después ──────────────────────────
 *
 * El pedido es un cliente que quiere pagar un trabajo. Si dependiera del mail
 * —que puede no estar configurado, o caerse— se perdería en silencio, y el
 * cliente creería que pidió algo que nadie vio. Por eso la fila es lo que
 * cuenta: el backoffice la lista con su estado, y el mail es sólo el aviso.
 * `avisoEnviadoEn` / `avisoError` dicen qué pasó con ese aviso.
 *
 * Es tabla nueva, así que declara sus índices acá: sync la crea con ellos.
 */
const CotizacionDesarrollo = db.define('CotizacionDesarrollo', {
  id:              { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:      { type: DataTypes.INTEGER, allowNull: false },
  // 'portal_mayorista' | 'tienda_propia' (ver plataformasService.TIPOS_COTIZACION)
  tipo:            { type: DataTypes.STRING(30), allowNull: false },
  detalle:         { type: DataTypes.TEXT, allowNull: false },
  contactoNombre:  { type: DataTypes.STRING(150), allowNull: true },
  contactoEmail:   { type: DataTypes.STRING(150), allowNull: true },
  contactoTelefono: { type: DataTypes.STRING(40), allowNull: true },
  // nueva → contactada → cotizada → aceptada | descartada. Lo mueve el equipo
  // desde el backoffice; el cliente sólo lo ve.
  estado:          { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'nueva' },
  // Quién lo pidió: el dueño (employeeId nulo) o un empleado con permiso.
  pedidaPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
  avisoEnviadoEn:  { type: DataTypes.DATE, allowNull: true },
  avisoError:      { type: DataTypes.STRING(200), allowNull: true },
  // Del equipo, para el equipo: el cliente nunca la ve.
  notaInterna:     { type: DataTypes.TEXT, allowNull: true },
  estadoCambiadoEn:  { type: DataTypes.DATE, allowNull: true },
  estadoCambiadoPor: { type: DataTypes.STRING(150), allowNull: true },
}, {
  tableName: 'cotizaciones_desarrollo',
  indexes: [
    { name: 'idx_cotizacion_desarrollo_negocio', fields: ['businessId', 'createdAt'] },
    { name: 'idx_cotizacion_desarrollo_estado', fields: ['estado', 'createdAt'] },
  ],
});

// ─── Sale ────────────────────────────────────────────────────────
const Sale = db.define('Sale', {
  id:           { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:   { type: DataTypes.INTEGER, allowNull: false },
  locationId:   { type: DataTypes.INTEGER, allowNull: true },
  employeeId:   { type: DataTypes.INTEGER, allowNull: true },
  clientId:     { type: DataTypes.INTEGER, allowNull: true },
  numero:       { type: DataTypes.STRING(25), allowNull: false },
  /*
   * El número de venta que la cotización tiene reservado.
   *
   * Una cotización se numera COT-… porque es un presupuesto y así lo tiene que
   * ver el cliente, pero desde que nace se le aparta el próximo número de
   * venta. Si más tarde se convierte, ya lo tiene: no compite con las ventas
   * que se hicieron mientras tanto ni le pisa el número a ninguna.
   *
   * Si nunca se convierte, ese número queda reservado igual y nadie lo toma.
   * La serie de ventas queda con saltos y está bien: es el número interno de
   * Stocker, no el del comprobante fiscal —ese lo numera ARCA con su propio
   * correlativo, en `invoices`.
   *
   * En una venta normal es null: su número vive en `numero` y punto.
   */
  numeroVenta:  { type: DataTypes.STRING(25), allowNull: true },
  tipo:         { type: DataTypes.STRING(15), defaultValue: 'venta' },    // venta|cotizacion
  estado:       { type: DataTypes.STRING(15), defaultValue: 'pendiente' }, // pendiente|pagado|cancelado|vencida
  /*
   * Cómo se acordó cobrar la venta, no con qué medio.
   *
   *   contado          → se cobra en el acto, con uno o varios medios de pago.
   *   cuenta_corriente → se fía. No se elige medio de pago ahora, porque
   *                      todavía no se sabe con qué va a pagar el cliente.
   *                      Exige cliente identificado y nace como deuda suya.
   *
   * Fiar dejó de ser un medio de pago: el medio recién se define al cobrar,
   * y ahí valen todas las combinaciones y ajustes de siempre.
   */
  condicionPago:   { type: DataTypes.STRING(20), defaultValue: 'contado' },
  // Lo que falta cobrar de ESTA venta. Cero cuando está saldada. Es lo que
  // permite cobrar una venta fiada en partes sin perder de vista cuál quedó.
  saldoPendiente:  { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  /*
   * Si la mercadería ya salió del inventario.
   *
   * Antes se deducía de `estado === 'pagado'`, pero con las ventas fiadas se
   * separan los dos momentos: el cliente puede llevarse la ropa hoy y pagar la
   * semana que viene, o dejarla señada sin llevársela. Guardarlo explícito es
   * lo que evita descontar dos veces el mismo stock al cobrar.
   */
  stockDescontado: { type: DataTypes.BOOLEAN, defaultValue: false },
  // Cuándo y en la caja de quién entró la plata. En una venta de mostrador es
  // el mismo momento y el mismo empleado que la registró; en una fiada, no.
  // El arqueo se apoya en estos dos: el efectivo se rinde en el turno en que
  // se cobró, no en aquel en que se hizo la venta.
  cobradoEn:            { type: DataTypes.DATE, allowNull: true },
  cobradoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
  /*
   * Venta en espera: el cliente sigue en el mostrador y la caja atiende al
   * siguiente. Es contado, pendiente y sin cobros; la mercadería queda apartada
   * (`reservaStock`) hasta que se cobre o se anule.
   */
  enEspera:     { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
  /*
   * Foto de lo que esta venta tiene apartado: JSON {variantId: unidades} en el
   * local de la venta, o null si no hay nada apartado. Se guarda y no se
   * recalcula desde los ítems porque la composición de un pack puede cambiar
   * mientras la venta espera, y soltar con la composición nueva liberaría
   * reservas de otros pedidos.
   */
  reservaStock: { type: DataTypes.TEXT, allowNull: true },
  editadaEn:    { type: DataTypes.DATE, allowNull: true },
  vecesEditada: { type: DataTypes.INTEGER, allowNull: true, defaultValue: 0 },
  /*
   * Idempotencia: lo que permite reintentar un pedido cortado sin duplicarlo.
   *
   * `claveOperacion` es la del alta: no se pisa nunca y tiene índice único
   * (businessId, claveOperacion) parcial, creado en ensureColumns. Si el POST
   * se repite con la misma clave, se devuelve la venta que ya existe.
   * `claveUltimoCambio` es la del último PUT o cobro, sin índice: un reintento
   * con la misma clave no se vuelve a aplicar. Van separadas porque con una sola
   * un PUT pisaría la del alta, y el reintento tardío del POST crearía otra venta.
   */
  claveOperacion:    { type: DataTypes.STRING(64), allowNull: true },
  claveUltimoCambio: { type: DataTypes.STRING(64), allowNull: true },
  esMayorista:  { type: DataTypes.BOOLEAN, defaultValue: false },
  subtotal:     { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  descuentoPct: { type: DataTypes.DECIMAL(5,2), defaultValue: 0 },
  descuento:    { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  // `total` es el neto de la mercadería. Se mantiene con ese significado
  // porque encima se apoyan la facturación y todas las métricas: es lo que
  // el negocio vendió, sin el costo financiero del medio de pago.
  total:        { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  // Texto de resumen ("Efectivo" o "Efectivo + Transferencia"). El detalle
  // real vive en sale_payments; esto queda para listados y tickets.
  medioPago:    { type: DataTypes.STRING(60) },
  // Suma neta de recargos y descuentos de los medios de pago usados.
  // Positivo = recargo; negativo = descuento.
  recargoPagos: { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  // Lo que efectivamente pagó el cliente: total + recargoPagos.
  totalCobrado: { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  notas:        { type: DataTypes.TEXT },
  cotizacionId: { type: DataTypes.INTEGER, allowNull: true },
  fecha:        { type: DataTypes.DATEONLY, allowNull: false },
}, { tableName: 'sales' });

// ─── PaymentMethod ───────────────────────────────────────────────
// Medios de pago que ofrece cada negocio, con su ajuste por defecto.
const PaymentMethod = db.define('PaymentMethod', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  nombre:     { type: DataTypes.STRING(60), allowNull: false },
  // Porcentaje sobre el total. Positivo recarga (ej. 5 = +5% por
  // transferencia), negativo descuenta (ej. -10 = 10% off por efectivo).
  ajustePct:  { type: DataTypes.DECIMAL(5,2), defaultValue: 0 },
  activo:     { type: DataTypes.BOOLEAN, defaultValue: true },
  orden:      { type: DataTypes.INTEGER, defaultValue: 0 },
  notas:      { type: DataTypes.STRING(200) },
  // Marca explícita en vez de adivinar por el nombre: es lo único que entra al
  // arqueo, porque el resto no pasa por el cajón. Con un "Efectivo USD" o un
  // "Contado" la deducción por texto fallaba en silencio y la caja cerraba mal.
  esEfectivo: { type: DataTypes.BOOLEAN, defaultValue: false },
  /*
   * Este medio entra a una cuenta bancaria del negocio, y hay que decir a cuál.
   *
   * Una transferencia, un débito o un QR no pasan por el cajón: caen en la
   * cuenta de alguno de los CUIT del negocio. Con más de un CUIT —que es el
   * caso que esto viene a resolver— saber cuál cobró no es un detalle
   * administrativo: es lo que después permite conciliar el extracto del banco
   * contra las ventas, y lo que decide con qué CUIT se factura.
   *
   * Va como marca propia y no deducida de `esEfectivo`. Son dos preguntas
   * distintas: "¿entra al arqueo?" y "¿a qué cuenta cae?". Hay medios que no
   * son ninguna de las dos —una tarjeta que liquida un agregador, un vale— y
   * obligarlos a elegir CUIT sería pedir un dato inventado en cada venta.
   */
  destinoCuit: { type: DataTypes.BOOLEAN, defaultValue: false },
  // Fiar no es un medio de pago: es una condición de la venta (`Sale.condicionPago`).
  // Cualquiera de estos medios sirve después para cobrar lo fiado.
}, { tableName: 'payment_methods' });

// ─── CashShift (turno de caja) ───────────────────────────────────
// El arqueo es del empleado que atiende la caja. El dueño no abre turno:
// no está detrás del mostrador y no tiene efectivo que rendir.
const CashShift = db.define('CashShift', {
  id:            { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:    { type: DataTypes.INTEGER, allowNull: false },
  employeeId:    { type: DataTypes.INTEGER, allowNull: false },
  locationId:    { type: DataTypes.INTEGER, allowNull: true },
  // Efectivo con el que arranca el turno (cambio inicial).
  montoInicial:  { type: DataTypes.DECIMAL(12,2), allowNull: false, defaultValue: 0 },
  abiertoEn:     { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  cerradoEn:     { type: DataTypes.DATE, allowNull: true },
  // Lo que el sistema calcula que debería haber: inicial + ventas en efectivo
  // + ingresos - egresos - retiros. Se congela al cerrar.
  montoEsperado: { type: DataTypes.DECIMAL(12,2), allowNull: true },
  // Lo que el empleado contó físicamente en la caja.
  montoDeclarado:{ type: DataTypes.DECIMAL(12,2), allowNull: true },
  // declarado - esperado. Negativo = falta plata.
  diferencia:    { type: DataTypes.DECIMAL(12,2), allowNull: true },
  estado:        { type: DataTypes.STRING(15), defaultValue: 'abierto' }, // abierto|cerrado
  notaCierre:    { type: DataTypes.STRING(500) },
}, { tableName: 'cash_shifts' });

// ─── CashMovement (movimientos de caja) ──────────────────────────
const CashMovement = db.define('CashMovement', {
  id:          { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:  { type: DataTypes.INTEGER, allowNull: false },
  // Null cuando lo registra el dueño fuera de un turno.
  cashShiftId: { type: DataTypes.INTEGER, allowNull: true },
  employeeId:  { type: DataTypes.INTEGER, allowNull: true },
  // ingreso | egreso | retiro. El retiro es plata que sale de la caja hacia
  // alguien (el dueño la lleva al banco, se paga un flete, etc).
  tipo:        { type: DataTypes.STRING(15), allowNull: false },
  monto:       { type: DataTypes.DECIMAL(12,2), allowNull: false },
  motivo:      { type: DataTypes.STRING(255) },
  // En los retiros: quién saca la plata y a quién se la entrega. Sin esto un
  // faltante no tiene a quién atribuirse.
  entregadoPor:{ type: DataTypes.STRING(120) },
  recibidoPor: { type: DataTypes.STRING(120) },
  fecha:       { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { tableName: 'cash_movements' });

// ─── SalePayment ─────────────────────────────────────────────────
// Una fila por medio de pago usado en la venta. Permite pagos combinados
// (parte en efectivo, parte en transferencia) con su propio ajuste cada uno.
const SalePayment = db.define('SalePayment', {
  id:              { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  saleId:          { type: DataTypes.INTEGER, allowNull: false },
  // Puede quedar en null si después se borra el método: el nombre se guarda
  // aparte para que las ventas viejas no pierdan el dato.
  paymentMethodId: { type: DataTypes.INTEGER, allowNull: true },
  nombre:          { type: DataTypes.STRING(60), allowNull: false },
  // Parte del total de mercadería que se cubre con este medio.
  monto:           { type: DataTypes.DECIMAL(12,2), allowNull: false },
  // Se precarga del método pero es editable por venta: a veces se negocia.
  ajustePct:       { type: DataTypes.DECIMAL(5,2), defaultValue: 0 },
  ajusteMonto:     { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  // monto + ajusteMonto: lo que entra por este medio.
  montoFinal:      { type: DataTypes.DECIMAL(12,2), allowNull: false },
  // Copia del flag al momento del cobro. Si después se edita el medio de pago,
  // un arqueo ya cerrado no puede cambiar de resultado.
  esEfectivo:      { type: DataTypes.BOOLEAN, defaultValue: false },
  /*
   * A qué CUIT del negocio entró esta plata.
   *
   * Se guarda el id Y una copia del CUIT y del nombre, por la misma razón por
   * la que `nombre` convive con `paymentMethodId`: el id sirve para agrupar y
   * conciliar, y la copia para que un comprobante emitido hace ocho meses siga
   * diciendo la verdad si mañana se corrige la razón social o se borra el CUIT.
   * Un ticket que cambia de destinatario después de impreso no es un ticket.
   */
  businessCuitId:  { type: DataTypes.INTEGER, allowNull: true },
  destinoCuit:     { type: DataTypes.STRING(20), allowNull: true },
  destinoNombre:   { type: DataTypes.STRING(150), allowNull: true },
}, { tableName: 'sale_payments' });

// ─── SaleItem ────────────────────────────────────────────────────
const SaleItem = db.define('SaleItem', {
  id:               { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  saleId:           { type: DataTypes.INTEGER, allowNull: false },
  productVariantId: { type: DataTypes.INTEGER, allowNull: true },
  titulo:           { type: DataTypes.STRING(200), allowNull: false },
  sku:              { type: DataTypes.STRING(100), allowNull: false },
  skuAgrupador:     { type: DataTypes.STRING(80) },
  variante1Nombre:  { type: DataTypes.STRING(40) },
  variante1Valor:   { type: DataTypes.STRING(80) },
  variante2Nombre:  { type: DataTypes.STRING(40) },
  variante2Valor:   { type: DataTypes.STRING(80) },
  cantidad:         { type: DataTypes.INTEGER, allowNull: false },
  precioUnitario:   { type: DataTypes.DECIMAL(12,2), allowNull: false },
  /*
   * El costo de la mercadería el día que se vendió, congelado acá.
   *
   * Sin esta copia el margen se calcula contra el costo actual del producto, y
   * entonces una suba del proveedor reescribe el resultado de todos los meses
   * anteriores. Para un panel que se mira a varios años, el pasado tiene que
   * quedarse quieto.
   */
  costoUnitario:    { type: DataTypes.DECIMAL(12,2), allowNull: true },
  subtotal:         { type: DataTypes.DECIMAL(12,2), allowNull: false },
  esMayorista:      { type: DataTypes.BOOLEAN, defaultValue: false },
}, { tableName: 'sale_items', timestamps: false });

// ─── SaleCambio ──────────────────────────────────────────────────
// Registro de lo que se corrige en una venta ya cerrada sin tocar su plata ni su
// stock. Hoy sólo el cliente: en el mostrador no se carga al vender para que salga rápido.
const SaleCambio = db.define('SaleCambio', {
  id:         { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  saleId:     { type: DataTypes.INTEGER, allowNull: false },
  businessId: { type: DataTypes.INTEGER, allowNull: false },
  // Null cuando lo cambió el dueño, que no es un empleado.
  employeeId: { type: DataTypes.INTEGER, allowNull: true },
  campo:      { type: DataTypes.STRING(30), allowNull: false },
  // JSON {id, nombre}: el nombre se copia para que el historial no cambie si después se edita o borra el cliente.
  antes:      { type: DataTypes.TEXT, allowNull: false },
  despues:    { type: DataTypes.TEXT, allowNull: false },
}, { tableName: 'sale_cambios', indexes: [{ name: 'idx_sale_cambios_venta', fields: ['saleId'] }] });

// ─── Invoice ─────────────────────────────────────────────────────
const Invoice = db.define('Invoice', {
  id:               { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  businessId:       { type: DataTypes.INTEGER, allowNull: false },
  saleId:           { type: DataTypes.INTEGER, allowNull: false },
  clientId:         { type: DataTypes.INTEGER, allowNull: true },
  employeeId:       { type: DataTypes.INTEGER, allowNull: true },
  numero:           { type: DataTypes.STRING(25), allowNull: false },
  tipo:             { type: DataTypes.STRING(5), defaultValue: 'B' },  // A|B|C
  clienteNombre:    { type: DataTypes.STRING(200), allowNull: false },
  clienteCuit:      { type: DataTypes.STRING(20) },
  clienteEmail:     { type: DataTypes.STRING(150) },
  clienteDireccion: { type: DataTypes.STRING(255) },
  subtotal:         { type: DataTypes.DECIMAL(12,2), allowNull: false },
  iva:              { type: DataTypes.DECIMAL(12,2), defaultValue: 0 },
  total:            { type: DataTypes.DECIMAL(12,2), allowNull: false },
  esMayorista:      { type: DataTypes.BOOLEAN, defaultValue: false },
  cae:              { type: DataTypes.STRING(20) },
  /*
   * En qué ambiente de ARCA se emitió, y si el CAE es de verdad.
   *
   * Sin esto, un comprobante de homologación y uno de producción se guardan
   * exactamente iguales: mismo formato de CAE, mismo PDF, mismo mail. Y no son
   * lo mismo — el de homologación NO existe en ARCA, así que buscarlo por CAE
   * no devuelve nada y no sirve para respaldar una venta ante nadie.
   *
   * Eso fue justamente lo que se reportó: "busco por el número de CAE y esa
   * factura no existe". El comprobante estaba bien emitido; estaba bien emitido
   * en el ambiente de prueba, y nada en la pantalla lo decía.
   *
   * `simulado` es todavía peor y por eso va aparte: con ARCA_MOCK el CAE lo
   * inventa Stocker a partir del reloj. Nunca pasó por AFIP.
   */
  ambiente:         { type: DataTypes.STRING(20), allowNull: true },
  simulado:         { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  /*
   * Si el mail al cliente salió, y por qué no si no salió.
   *
   * Antes un fallo de correo quedaba sólo en el log del servidor: la pantalla
   * decía "factura emitida" y nadie se enteraba de que el cliente no la había
   * recibido nunca. Se anota en el comprobante, que es donde alguien lo va a
   * mirar cuando el cliente reclame.
   */
  emailEstado:      { type: DataTypes.STRING(20), allowNull: true },
  emailError:       { type: DataTypes.STRING(300), allowNull: true },
  caeVencimiento:   { type: DataTypes.DATEONLY },
  arcaRespuesta: {
    type: DataTypes.TEXT,
    get() { try { return JSON.parse(this.getDataValue('arcaRespuesta')); } catch { return null; } },
    set(val) { this.setDataValue('arcaRespuesta', val ? JSON.stringify(val) : null); },
  },
  businessCuitId: { type: DataTypes.INTEGER, allowNull: true },
  /*
   * A qué CUIT del negocio entró el cobro de esta venta, como texto.
   *
   * Es una foto para imprimir, igual que `emisorNombre`: el comprobante ya
   * emitido no puede cambiar de destinatario si mañana se corrige una razón
   * social. Para conciliar contra el banco está `SalePayment.businessCuitId`,
   * que sí es relacional.
   *
   * Texto y no una relación porque una venta se puede cobrar con dos medios que
   * entran a dos cuentas distintas, y la factura tiene que decir las dos.
   */
  cobroDestino: { type: DataTypes.STRING(300), allowNull: true },
  emisorCuit:     { type: DataTypes.STRING(20) },
  emisorNombre:   { type: DataTypes.STRING(150) },
  /*
   * El domicilio comercial y la condición frente al IVA del emisor, como foto.
   *
   * El domicilio es el del LOCAL donde se hizo la venta, no el fiscal: es lo
   * que la factura tiene que decir, y un local se puede mudar después sin que
   * las facturas viejas cambien de dirección. La condición, porque quien hoy
   * es monotributista mañana puede ser inscripto, y su factura C de ayer tiene
   * que seguir diciendo monotributo.
   */
  emisorDomicilio:    { type: DataTypes.STRING(300), allowNull: true },
  emisorCondicionIva: { type: DataTypes.STRING(60), allowNull: true },
  /*
   * Ingresos Brutos e Inicio de Actividades del emisor, también como foto.
   *
   * Se leían del CUIT cada vez que se pedía el PDF: una factura que salió por
   * mail sin Ingresos Brutos —todavía no estaba cargado— lo mostraba al volver
   * a descargarla, y un cambio de número (pasar a Convenio Multilateral)
   * cambiaba todas las facturas viejas. Dos papeles del mismo CAE no pueden
   * decir cosas distintas.
   *
   * Texto VACÍO = se emitió sin ese dato (y la reimpresión tampoco lo lleva).
   * null = factura anterior a esta foto: ahí no queda otra que el CUIT de hoy.
   */
  emisorIngresosBrutos:    { type: DataTypes.STRING(40), allowNull: true },
  emisorInicioActividades: { type: DataTypes.STRING(10), allowNull: true },
  /*
   * La condición frente al IVA del receptor que se le DECLARÓ a ARCA (RG 5616),
   * con el código de ARCA. Se calculaba al emitir y se perdía: el papel no la
   * podía imprimir, y una nota sobre esta factura la recalculaba a ciegas.
   */
  condicionIvaReceptorId: { type: DataTypes.INTEGER, allowNull: true },
  pdfPath:      { type: DataTypes.STRING(255) },
  fechaEmision: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
  estado:       { type: DataTypes.STRING(15), defaultValue: 'emitida' }, // emitida|anulada|error
  /*
   * Qué clase de comprobante es.
   *
   * Una nota de crédito no es una factura anulada: es OTRO comprobante, con su
   * propio tipo ante AFIP, su propio correlativo y su propio CAE. La factura
   * original sigue existiendo y sigue siendo válida —por eso no se puede
   * "borrar" una factura con CAE—; lo que la nota hace es revertir su efecto.
   *
   * Vive en la misma tabla porque todo lo demás es idéntico: numeración, PDF,
   * mail, QR, cliente, renglones. Separarla en otra tabla sería duplicar seis
   * circuitos para cambiar un número.
   */
  clase:        { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'factura' }, // factura|nota_credito|nota_debito
  /*
   * A qué comprobante revierte, cuando es una nota.
   *
   * AFIP lo pide como CbtesAsoc y es lo que hace que la nota "apunte" a la
   * factura; acá además es lo que permite saber cuánto de una factura ya se
   * acreditó, que es lo que decide si todavía se le puede emitir otra.
   */
  facturaAsociadaId: { type: DataTypes.INTEGER, allowNull: true },
  /* Por qué se emitió la nota. Del otro lado hay un cliente que va a preguntar. */
  motivo:       { type: DataTypes.STRING(300), allowNull: true },

  /*
   * Las coordenadas del comprobante EN AFIP, como datos y no dentro del JSON.
   *
   * Son las tres cosas con las que AFIP identifica un comprobante —tipo, punto
   * de venta y número— más la fecha con la que se lo pidió. Hacen falta para
   * dos cosas: imprimir el número que vale, y poder REVERTIRLO con una nota,
   * que se las manda a AFIP en CbtesAsoc.
   *
   * Vivían sólo adentro de `arcaRespuesta`, un texto con JSON que puede no
   * parsear. Un comprobante fiscal no puede depender de eso para poder
   * anularse.
   */
  ptoVtaArca:   { type: DataTypes.INTEGER, allowNull: true },
  cbteNroArca:  { type: DataTypes.INTEGER, allowNull: true },
  cbteTipoArca: { type: DataTypes.INTEGER, allowNull: true },
  cbteFchArca:  { type: DataTypes.STRING(8), allowNull: true },   // AAAAMMDD, el que se le mandó
  notas:        { type: DataTypes.TEXT },
}, { tableName: 'invoices' });

// ─── InvoiceItem ─────────────────────────────────────────────────
const InvoiceItem = db.define('InvoiceItem', {
  id:              { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  invoiceId:       { type: DataTypes.INTEGER, allowNull: false },
  titulo:          { type: DataTypes.STRING(200), allowNull: false },
  sku:             { type: DataTypes.STRING(100), allowNull: false },
  skuAgrupador:    { type: DataTypes.STRING(80) },
  variante1Nombre: { type: DataTypes.STRING(40) },
  variante1Valor:  { type: DataTypes.STRING(80) },
  variante2Nombre: { type: DataTypes.STRING(40) },
  variante2Valor:  { type: DataTypes.STRING(80) },
  cantidad:        { type: DataTypes.INTEGER, allowNull: false },
  esMayorista:     { type: DataTypes.BOOLEAN, defaultValue: false },
  precioUnitario:  { type: DataTypes.DECIMAL(12,2), allowNull: false },
  subtotal:        { type: DataTypes.DECIMAL(12,2), allowNull: false },
}, { tableName: 'invoice_items', timestamps: false });

// ─── Associations ─────────────────────────────────────────────────
Business.hasMany(BusinessLocation, { foreignKey: 'businessId', as: 'locales',   onDelete: 'CASCADE' });
BusinessLocation.belongsTo(Business, { foreignKey: 'businessId' });

Business.hasMany(BusinessCuit, { foreignKey: 'businessId', as: 'cuits', onDelete: 'CASCADE' });
BusinessCuit.belongsTo(Business, { foreignKey: 'businessId' });

BusinessCuit.hasOne(BusinessArcaConfig, { foreignKey: 'businessCuitId', as: 'arcaConfig' });
BusinessArcaConfig.belongsTo(BusinessCuit, { foreignKey: 'businessCuitId', as: 'cuit' });
BusinessArcaConfig.belongsTo(Business, { foreignKey: 'businessId' });

Business.hasMany(VariantType, { foreignKey: 'businessId', as: 'variantTypes', onDelete: 'CASCADE' });
VariantType.belongsTo(Business, { foreignKey: 'businessId' });
Business.hasMany(Tela, { foreignKey: 'businessId', as: 'telas', onDelete: 'CASCADE' });
Tela.belongsTo(Business, { foreignKey: 'businessId' });

Employee.hasMany(EmployeeSession, { foreignKey: 'employeeId', as: 'sesiones', onDelete: 'CASCADE' });
EmployeeSession.belongsTo(Employee, { foreignKey: 'employeeId' });

// Borrar el negocio se lleva sus sesiones. Con el empleado NO hay restricción
// en la base: una restricción sin cascada haría fallar el borrado de un
// empleado, y con cascada SQL Server rechaza la tabla por tener dos caminos de
// borrado desde businesses. Las filas de un empleado borrado se cierran a
// mano antes de borrarlo (motivo 'baja') y quedan en el historial.
Business.hasMany(SesionCuenta, { foreignKey: 'businessId', as: 'sesionesCuenta', onDelete: 'CASCADE' });
SesionCuenta.belongsTo(Business, { foreignKey: 'businessId' });
SesionCuenta.belongsTo(Employee, { foreignKey: 'employeeId', as: 'empleado', constraints: false });

Business.hasMany(PasswordResetCode, { foreignKey: 'businessId', as: 'resetCodes', onDelete: 'CASCADE' });
Business.hasMany(AccountChangeCode, { foreignKey: 'businessId', as: 'codigosCuenta', onDelete: 'CASCADE' });
AccountChangeCode.belongsTo(Business, { foreignKey: 'businessId' });
PasswordResetCode.belongsTo(Business, { foreignKey: 'businessId' });

Business.hasMany(Role,     { foreignKey: 'businessId', as: 'roles',     onDelete: 'CASCADE' });
Role.belongsTo(Business,   { foreignKey: 'businessId' });

Business.hasMany(Employee, { foreignKey: 'businessId', as: 'empleados', onDelete: 'CASCADE' });
Employee.belongsTo(Business, { foreignKey: 'businessId' });

BusinessLocation.hasMany(Employee, { foreignKey: 'locationId', as: 'empleados' });
Employee.belongsTo(BusinessLocation, { foreignKey: 'locationId', as: 'local' });

Role.hasMany(Employee, { foreignKey: 'roleId', as: 'empleados' });
Employee.belongsTo(Role, { foreignKey: 'roleId', as: 'cargo' });

Business.hasMany(Client,  { foreignKey: 'businessId', as: 'clientes',  onDelete: 'CASCADE' });
Client.belongsTo(Business, { foreignKey: 'businessId' });

Client.hasMany(ClientAccountEntry, { foreignKey: 'clientId', as: 'movimientosCuenta', onDelete: 'CASCADE' });
ClientAccountEntry.belongsTo(Client, { foreignKey: 'clientId', as: 'cliente' });
// NO ACTION: SQL Server rechaza varios caminos de borrado en cascada hacia la
// misma tabla, y el movimiento tiene que sobrevivir igual — la deuda no
// desaparece porque se borre la venta que la originó.
ClientAccountEntry.belongsTo(Sale, { foreignKey: 'saleId', as: 'venta', onDelete: 'NO ACTION' });
ClientAccountEntry.belongsTo(Employee, { foreignKey: 'employeeId', as: 'empleado', onDelete: 'NO ACTION' });

Business.hasMany(Product, { foreignKey: 'businessId', as: 'productos', onDelete: 'CASCADE' });
Product.belongsTo(Business, { foreignKey: 'businessId' });

ProductVariant.hasMany(PackComponente, { foreignKey: 'packVariantId', as: 'componentes', onDelete: 'CASCADE' });
PackComponente.belongsTo(ProductVariant, { foreignKey: 'packVariantId', as: 'pack' });
PackComponente.belongsTo(ProductVariant, { foreignKey: 'componenteVariantId', as: 'componente' });

// Sin cascada hacia el negocio: borrar una cuenta no tiene por qué llevarse el
// historial a una tabla que se consulta aparte, y así hay un solo camino de borrado.
PrecioCambio.hasMany(PrecioCambioDetalle, { foreignKey: 'precioCambioId', as: 'detalle', onDelete: 'CASCADE' });
PrecioCambioDetalle.belongsTo(PrecioCambio, { foreignKey: 'precioCambioId', as: 'cambio' });

Product.hasMany(ProductVariant, { foreignKey: 'productId', as: 'productVariants', onDelete: 'CASCADE' });
ProductVariant.belongsTo(Product, { foreignKey: 'productId', as: 'producto' });

/*
 * Borrar una variante borra su stock en todos los locales: sin la variante, esas
 * filas no significan nada.
 */
ProductVariant.hasMany(VariantStock, { foreignKey: 'productVariantId', as: 'porLocal', onDelete: 'CASCADE' });
VariantStock.belongsTo(ProductVariant, { foreignKey: 'productVariantId', as: 'variante' });

/*
 * El local NO cascadea, y no es un olvido.
 *
 * SQL Server rechaza crear la tabla si las dos claves foráneas borran en
 * cascada: `product_variants` y `business_locations` cuelgan las dos de
 * `businesses`, así que borrar un negocio llegaría hasta acá por dos caminos y
 * el motor no lo permite ("multiple cascade paths"). Verificado probando las
 * cuatro combinaciones: cualquiera de las dos sola funciona, juntas no.
 *
 * Elegir cuál conservar es fácil: los locales de este sistema se dan de baja
 * con `activo = false`, no se borran, así que la cascada por local nunca se
 * dispararía. La de variante sí.
 */
BusinessLocation.hasMany(VariantStock, { foreignKey: 'locationId', as: 'stocks', onDelete: 'NO ACTION' });
// El `onDelete` va también acá: la restricción la crea el lado que tiene la
// columna, y sin declararlo Sequelize le pone CASCADE por su cuenta.
VariantStock.belongsTo(BusinessLocation, { foreignKey: 'locationId', as: 'local', onDelete: 'NO ACTION' });

ProductVariant.hasMany(StockMovement, { foreignKey: 'productVariantId', as: 'movimientos', onDelete: 'CASCADE' });
StockMovement.belongsTo(ProductVariant, { foreignKey: 'productVariantId', as: 'variante' });
StockMovement.belongsTo(Employee, { foreignKey: 'employeeId', as: 'empleado' });
StockMovement.belongsTo(BusinessLocation, { foreignKey: 'locationId', as: 'local' });

Business.hasMany(Sale, { foreignKey: 'businessId', as: 'ventas', onDelete: 'CASCADE' });
Sale.belongsTo(Business,  { foreignKey: 'businessId' });
Sale.belongsTo(Employee,  { foreignKey: 'employeeId', as: 'empleado' });
Sale.belongsTo(Client,    { foreignKey: 'clientId',   as: 'cliente' });
Sale.belongsTo(BusinessLocation, { foreignKey: 'locationId', as: 'local' });

Employee.hasMany(Sale,  { foreignKey: 'employeeId', as: 'ventas' });
Employee.hasMany(StockMovement, { foreignKey: 'employeeId', as: 'movimientosStock' });

Sale.hasMany(SaleItem, { foreignKey: 'saleId', as: 'items', onDelete: 'CASCADE' });
SaleItem.belongsTo(Sale, { foreignKey: 'saleId' });
SaleItem.belongsTo(ProductVariant, { foreignKey: 'productVariantId', as: 'variante' });

/*
 * Una venta tiene UNA factura y puede tener varias notas.
 *
 * El `hasOne` con `scope` es lo que mantiene cierto el nombre: sin él, desde
 * que existen las notas de crédito "la factura de esta venta" devolvía
 * cualquiera de las dos filas, sin fallar ni avisar.
 */
Sale.hasOne(Invoice, { foreignKey: 'saleId', as: 'factura', scope: { clase: 'factura' } });
Sale.hasMany(Invoice, { foreignKey: 'saleId', as: 'comprobantes' });
Invoice.belongsTo(Invoice, { foreignKey: 'facturaAsociadaId', as: 'facturaAsociada' });
Invoice.hasMany(Invoice, { foreignKey: 'facturaAsociadaId', as: 'notasAsociadas' });
Invoice.belongsTo(Sale,     { foreignKey: 'saleId',     as: 'venta' });
Invoice.belongsTo(Client,   { foreignKey: 'clientId',   as: 'cliente' });
Invoice.belongsTo(Employee, { foreignKey: 'employeeId', as: 'empleado' });
Invoice.belongsTo(BusinessCuit, { foreignKey: 'businessCuitId', as: 'emisor' });
Business.hasMany(Invoice,   { foreignKey: 'businessId', as: 'facturas', onDelete: 'CASCADE' });
Invoice.belongsTo(Business, { foreignKey: 'businessId' });

Invoice.hasMany(InvoiceItem, { foreignKey: 'invoiceId', as: 'items', onDelete: 'CASCADE' });
InvoiceItem.belongsTo(Invoice, { foreignKey: 'invoiceId' });

Business.hasMany(CashShift, { foreignKey: 'businessId', as: 'turnosCaja', onDelete: 'CASCADE' });
CashShift.belongsTo(Business,  { foreignKey: 'businessId' });
CashShift.belongsTo(Employee,  { foreignKey: 'employeeId', as: 'empleado', onDelete: 'NO ACTION' });
CashShift.belongsTo(BusinessLocation, { foreignKey: 'locationId', as: 'local', onDelete: 'NO ACTION' });
// Sin CASCADE hacia el turno: SQL Server rechaza dos caminos de borrado que
// terminen en la misma tabla, y acá businessId ya trae uno.
CashShift.hasMany(CashMovement, { foreignKey: 'cashShiftId', as: 'movimientos', onDelete: 'NO ACTION' });
CashMovement.belongsTo(CashShift, { foreignKey: 'cashShiftId', as: 'turno' });
CashMovement.belongsTo(Employee,  { foreignKey: 'employeeId', as: 'empleado', onDelete: 'NO ACTION' });
Business.hasMany(CashMovement, { foreignKey: 'businessId', as: 'movimientosCaja', onDelete: 'CASCADE' });
CashMovement.belongsTo(Business, { foreignKey: 'businessId' });

Business.hasMany(PaymentMethod, { foreignKey: 'businessId', as: 'mediosPago', onDelete: 'CASCADE' });
PaymentMethod.belongsTo(Business, { foreignKey: 'businessId' });

Sale.hasMany(SaleCambio, { foreignKey: 'saleId', as: 'cambios', onDelete: 'CASCADE' });
SaleCambio.belongsTo(Sale, { foreignKey: 'saleId' });
// NO ACTION: sale_cambios ya recibe cascada desde sales (ver sale_payments más abajo).
SaleCambio.belongsTo(Employee, { foreignKey: 'employeeId', as: 'empleado', onDelete: 'NO ACTION' });

Sale.hasMany(SalePayment, { foreignKey: 'saleId', as: 'pagos', onDelete: 'CASCADE' });
SalePayment.belongsTo(Sale, { foreignKey: 'saleId' });
// NO ACTION en vez de SET NULL: sale_payments ya recibe cascada desde sales, y
// ambas ramas terminan en businesses. SQL Server rechaza crear la tabla cuando
// hay más de un camino de borrado en cascada hacia la misma tabla.
//
// No se pierde nada: el controller no deja borrar un medio de pago que tenga
// ventas asociadas (lo desactiva), así que la base nunca queda con un
// paymentMethodId colgado.
SalePayment.belongsTo(PaymentMethod, { foreignKey: 'paymentMethodId', as: 'metodo', onDelete: 'NO ACTION' });

/* ─── Circuito depósito → local: asociaciones ──────────────────────
 *
 * Todo lo que apunta a `business_locations`, `employees` o `product_variants`
 * va en NO ACTION. Las tres cuelgan de `businesses` igual que estos
 * documentos, así que borrar un negocio llegaría a la misma tabla por dos
 * caminos y SQL Server rechaza crearla ("multiple cascade paths"). El único
 * CASCADE es el de cada documento hacia sus propios items, que sin la cabecera
 * no significan nada.
 */
Business.hasMany(StockIngreso, { foreignKey: 'businessId', as: 'ingresos', onDelete: 'CASCADE' });
StockIngreso.belongsTo(Business, { foreignKey: 'businessId' });
StockIngreso.belongsTo(BusinessLocation, { foreignKey: 'locationId', as: 'deposito', onDelete: 'NO ACTION' });
StockIngreso.belongsTo(Employee, { foreignKey: 'employeeId', as: 'empleado', onDelete: 'NO ACTION' });
StockIngreso.belongsTo(Employee, { foreignKey: 'resueltoPorEmployeeId', as: 'resueltoPor', onDelete: 'NO ACTION' });

StockIngreso.hasMany(StockIngresoItem, { foreignKey: 'ingresoId', as: 'items', onDelete: 'CASCADE' });
StockIngresoItem.belongsTo(StockIngreso, { foreignKey: 'ingresoId', as: 'ingreso' });
StockIngresoItem.belongsTo(ProductVariant, { foreignKey: 'productVariantId', as: 'variante', onDelete: 'NO ACTION' });

Business.hasMany(PedidoReposicion, { foreignKey: 'businessId', as: 'pedidosReposicion', onDelete: 'CASCADE' });
PedidoReposicion.belongsTo(Business, { foreignKey: 'businessId' });
PedidoReposicion.belongsTo(BusinessLocation, { foreignKey: 'locationId', as: 'local', onDelete: 'NO ACTION' });
PedidoReposicion.belongsTo(BusinessLocation, { foreignKey: 'depositoId', as: 'deposito', onDelete: 'NO ACTION' });
PedidoReposicion.belongsTo(Employee, { foreignKey: 'solicitadoPorEmployeeId', as: 'solicitadoPor', onDelete: 'NO ACTION' });
PedidoReposicion.belongsTo(Employee, { foreignKey: 'aprobadoPorEmployeeId', as: 'aprobadoPor', onDelete: 'NO ACTION' });
PedidoReposicion.belongsTo(Employee, { foreignKey: 'enviadoPorEmployeeId', as: 'enviadoPor', onDelete: 'NO ACTION' });
PedidoReposicion.belongsTo(Employee, { foreignKey: 'recibidoPorEmployeeId', as: 'recibidoPor', onDelete: 'NO ACTION' });

PedidoReposicion.hasMany(PedidoReposicionItem, { foreignKey: 'pedidoId', as: 'items', onDelete: 'CASCADE' });
PedidoReposicionItem.belongsTo(PedidoReposicion, { foreignKey: 'pedidoId', as: 'pedido' });
PedidoReposicionItem.belongsTo(ProductVariant, { foreignKey: 'productVariantId', as: 'variante', onDelete: 'NO ACTION' });

// El ingreso que se generó para cubrir un pedido. Sin cascada: el remito de
// entrada al depósito sobrevive aunque el pedido se dé de baja.
PedidoReposicion.hasMany(StockIngreso, { foreignKey: 'pedidoId', as: 'ingresos', onDelete: 'NO ACTION' });
StockIngreso.belongsTo(PedidoReposicion, { foreignKey: 'pedidoId', as: 'pedido', onDelete: 'NO ACTION' });

// ─── Suscripciones ───────────────────────────────────────────────
Business.hasOne(Subscription, { foreignKey: 'businessId', as: 'suscripcion', onDelete: 'CASCADE' });
Subscription.belongsTo(Business, { foreignKey: 'businessId' });
Subscription.belongsTo(Plan,     { foreignKey: 'planId', as: 'plan', onDelete: 'NO ACTION' });
Plan.hasMany(Subscription,       { foreignKey: 'planId', as: 'suscripciones' });

Subscription.hasMany(SubscriptionPayment, { foreignKey: 'subscriptionId', as: 'pagos', onDelete: 'NO ACTION' });
SubscriptionPayment.belongsTo(Subscription, { foreignKey: 'subscriptionId', as: 'suscripcion' });
Business.hasMany(SubscriptionPayment, { foreignKey: 'businessId', as: 'pagosSuscripcion', onDelete: 'CASCADE' });
SubscriptionPayment.belongsTo(Business, { foreignKey: 'businessId' });
SubscriptionPayment.belongsTo(Plan, { foreignKey: 'planId', as: 'plan', onDelete: 'NO ACTION' });

module.exports = {
  // Packs: una variante que se vende sola pero descuenta lo que lleva adentro.
  PackComponente,
  StockIngreso, StockIngresoItem, PedidoReposicion, PedidoReposicionItem,
  IntegracionExterna, SolicitudMayorista, SolicitudMayoristaItem, CotizacionDesarrollo,
  db,
  Plan, Subscription, SubscriptionPayment, PlatformAdmin, PlatformSetting, AuthAttempt,
  Business, BusinessLocation, BusinessCuit, BusinessArcaConfig, ArcaToken, VariantType, Tela, VariantStock,
  ArcaIntento,
  MercadoLibreAccount,
  ProductoCuentaMl,
  MercadoLibreLink, MercadoLibreGuia, MercadoLibreFicha, MercadoLibreFoto, ProductFoto, ProductVideo, FotoArchivo, MercadoLibreMensaje, MercadoLibreReclamo,
  PedidoPlataforma, PedidoPlataformaItem, PlataformaCobro,
  Role, Employee, EmployeeSession, SesionCuenta, PasswordResetCode, AccountChangeCode, Client,
  Product, ProductVariant, StockMovement, PrecioCambio, PrecioCambioDetalle,
  Sale, SaleItem, SaleCambio, Invoice, InvoiceItem,
  PaymentMethod, SalePayment, CashShift, CashMovement,
  ClientAccountEntry,
};
