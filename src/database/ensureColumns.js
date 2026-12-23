/*
 * Agrega columnas que se sumaron a los modelos después de que las tablas ya
 * existían en producción.
 *
 * `sequelize.sync({ alter: false })` solo crea tablas faltantes: nunca toca
 * las que ya están, así que una columna nueva no llega sola a la base. Y
 * `alter: true` no es opción en producción porque puede reescribir o borrar
 * columnas cuando el modelo y la tabla difieren.
 *
 * Este helper es el punto medio: mira qué columnas faltan y las agrega una
 * por una. Es idempotente — correrlo mil veces da el mismo resultado.
 *
 * Al agregar un campo nuevo a un modelo, sumalo también a la lista de abajo.
 */

const { DataTypes, Op } = require('sequelize');
const { sinDatos } = require('../utils/logger');
const { PLANES } = require('../config/planes');

// tabla → { columna: definición }
const COLUMNAS_ESPERADAS = {
  /*
   * El puente con ISUWAYA. La tabla es nueva, así que `sync` la crea entera en
   * una base limpia; esto es para las que ya la tienen creada de una versión
   * anterior del modelo, que es justo lo que `sync` no arregla.
   */
  solicitudes_mayoristas: {
    cambioPosterior: { type: DataTypes.TEXT, allowNull: true },
  },
  business_locations: {
    /*
     * Local o depósito. Los que ya existen quedan como 'local' —es lo que
     * venían siendo—, y el negocio marca a mano cuál es su depósito. Adivinarlo
     * por el nombre convertiría en bodega a cualquier local que se llame
     * "Depósito Central" y le cortaría las ventas de un día para el otro.
     */
    tipo: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'local' },
    // Cuándo una venta de este local va a precio mayorista. Ver el modelo y
    // reglaMayoristaService: cada local tiene la suya.
    abasteceOnline: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    mayoristaModo:     { type: DataTypes.STRING(10), allowNull: true, defaultValue: 'cantidad' },
    mayoristaCantidad: { type: DataTypes.INTEGER, allowNull: true, defaultValue: 3 },
    mayoristaMonto:    { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  },
  business_arca_configs: {
    /*
     * Cuándo se avisó que este CUIT espera la delegación de AFIP.
     *
     * El trámite lo tiene que hacer una persona de Stocker en el Administrador
     * de Relaciones, en nombre del cliente. No se puede automatizar; lo que sí
     * se puede es que nadie dependa de acordarse.
     */
    delegacionAvisadaEn: { type: DataTypes.DATE, allowNull: true },
  },
  pedidos_reposicion: {
    /*
     * El saldo del pedido: lo que se pidió y no llegó a salir del depósito.
     * Queda esperando que alguien decida mandarlo o darlo de baja, y se muestra
     * primero en la bandeja para que no se pierda de vista.
     */
    saldoEstado:    { type: DataTypes.STRING(20), allowNull: true },
    saldoMotivo:    { type: DataTypes.STRING(500), allowNull: true },
    saldoResueltoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
    saldoResueltoEn:            { type: DataTypes.DATE, allowNull: true },
    pedidoOrigenId: { type: DataTypes.INTEGER, allowNull: true },
  },
  mercadolibre_accounts: {
    // De qué lugar sale el stock que se publica. Nulo hasta que el negocio lo
    // elija; ahí se resuelve al primero de tipo `online`.
    locationId: { type: DataTypes.INTEGER, allowNull: true },
    // La última reconciliación de envíos con ML. Ver el modelo.
    ultimaSyncEnvios: { type: DataTypes.DATE, allowNull: true },
    // Los parámetros de la publicación en tanda (precio, tienda de las fotos). Ver mercadolibrePublicarService.
    publicarConfig: { type: DataTypes.TEXT, allowNull: true },
    // Varias cuentas por negocio (ver DISENO-MULTICUENTA-ML). La actual queda como la principal (prioridad 1).
    tipo:      { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'propia' }, // 'propia' | 'revendedor'
    etiqueta:  { type: DataTypes.STRING(60), allowNull: true },
    prioridad: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
    clientId:  { type: DataTypes.INTEGER, allowNull: true }, // el cliente mayorista que es el revendedor
    activa:    { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  },
  mercadolibre_links: {
    // De qué cuenta es la publicación. Nulo = la principal del negocio (se rellena al arrancar).
    mlAccountId: { type: DataTypes.INTEGER, allowNull: true },
    // El descuento propio de la publicación y hasta cuándo está puesto. Ver el modelo.
    descuentoPct: { type: DataTypes.FLOAT, allowNull: true },
    descuentoHasta: { type: DataTypes.DATE, allowNull: true },
  },
  mercadolibre_guias:    { mlAccountId: { type: DataTypes.INTEGER, allowNull: true } },
  mercadolibre_mensajes: { mlAccountId: { type: DataTypes.INTEGER, allowNull: true } },
  mercadolibre_reclamos: { mlAccountId: { type: DataTypes.INTEGER, allowNull: true } },
  plataforma_pedido_items: {
    // El reparto de la reserva entre locales. Ver el modelo: sin esto, un
    // pedido repartido no se podía despachar ni devolver.
    reparto: { type: DataTypes.TEXT, allowNull: true },
  },
  sale_items: {
    /*
     * El costo de la mercadería al momento de venderla.
     *
     * Sin esto el margen histórico se calculaba contra el costo ACTUAL del
     * producto: cuando un proveedor sube los precios, todos los márgenes del
     * año pasado cambian solos y un mes que fue bueno pasa a figurar en
     * pérdida. Un análisis a varios años necesita que el pasado no se reescriba.
     *
     * Nulo en las ventas anteriores a este cambio: ahí se cae al costo del
     * producto, que es la mejor aproximación disponible y queda dicho.
     */
    costoUnitario: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  },
  product_variants: {
    codigoBarras: { type: DataTypes.STRING(60), allowNull: true },
    // Unidades que no se publican en Mercado Libre. Ver el modelo ProductVariant.
    margenMl: { type: DataTypes.INTEGER, allowNull: true },
    /*
     * El negocio dueño de la variante, copiado del producto.
     *
     * Es una desnormalización deliberada y existe por una sola razón: el SKU
     * tiene que ser único dentro de un negocio y libre entre negocios. Sin esta
     * columna el único índice posible es sobre `sku` a secas, o sea global, y
     * entonces el primer local que registra "REMERA-NEG-M" se lo saca a todos
     * los demás clientes de Stocker para siempre.
     */
    businessId: { type: DataTypes.INTEGER, allowNull: true },
    /*
     * Precios propios de la variante. Nulos a propósito: nulo significa
     * "usa el del producto", que es lo que hacen casi todas.
     */
    precioMinorista: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    precioMayorista: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    costo:           { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    // Con qué plataformas online quedó sincronizada esta variante, y cuándo.
    // Ver el modelo: vacío significa que ninguna la encontró por SKU.
    sincronizadoCon: { type: DataTypes.STRING(120), allowNull: true },
    sincronizadoEn:  { type: DataTypes.DATE, allowNull: true },
    // Cuentas de ML donde se mantiene en 0 a pedido (pausa desde Stocker).
    pausadoEnMl:     { type: DataTypes.STRING(120), allowNull: true },
    // Pausa manual de esta variante en todos los canales (ya no se vende). Distinta de no tener stock.
    pausado:         { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
    /*
     * Si esta variante es un pack. Un pack no lleva stock propio: lo lleva lo
     * que tiene adentro. Ver el modelo y packService.
     */
    esPack: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  },
  plataforma_pedidos: {
    // Por qué cuenta de ML entró (nulo: otra plataforma, o la principal de antes de las cuentas múltiples).
    mlAccountId: { type: DataTypes.INTEGER, allowNull: true },
    /*
     * Los datos del envío, para armar la jornada del depósito. Ver el modelo:
     * se guardan al recibir el pedido y no se le vuelven a preguntar a la
     * plataforma en cada vista.
     */
    envioId:          { type: DataTypes.STRING(60), allowNull: true },
    envioTipo:        { type: DataTypes.STRING(30), allowNull: true },
    despacharAntesDe: { type: DataTypes.DATE, allowNull: true },
    estadoEnvio:      { type: DataTypes.STRING(20), allowNull: true },
    // El estado que informa ML: en camino, entregado, cancelado. Ver el modelo:
    // es otra pregunta que la del depósito.
    estadoEnvioMl:    { type: DataTypes.STRING(30), allowNull: true },
    despachadoEn:     { type: DataTypes.DATE, allowNull: true },
    despachadoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
    // Cuándo la canceló la plataforma. Ver el modelo.
    canceladoEn: { type: DataTypes.DATE, allowNull: true },
    /*
     * ── El pago, para los canales que apartan antes de cobrar ─────
     *
     * La tienda minorista aparta la prenda y cobra después: el cliente elige
     * transferencia o Pago Fácil y paga en dos o tres días. Mercado Libre y
     * Jumpseller llegan cobrados y no informan nada de esto.
     *
     * pagoEstado en NULL significa "este canal no gestiona pago", y es lo que
     * tienen todas las filas que ya existen. Esa es la razón por la que la
     * columna es nullable y por la que el filtro del depósito tiene que
     * preguntar por NULL explícitamente: un pagoEstado = pagado a secas
     * dejaría la pantalla de Envíos del Día vacía para todo Mercado Libre.
     */
    pagoEstado:   { type: DataTypes.STRING(12), allowNull: true },
    // El texto para la persona ("Transferencia · vence 04/10 14:00"), tal cual
    // lo manda la plataforma: el vencimiento lo sabe ella, y dos relojes
    // distintos imprimen dos textos distintos.
    pagoDetalle:  { type: DataTypes.STRING(120), allowNull: true },
    // Acumulado, para que una seña y el resto sumen y el número detrás de
    // pagoEstado se pueda auditar.
    cobrado:      { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    /*
     * El reloj PROPIO de Stocker.
     *
     * La plataforma dice hasta cuándo vale la reserva. Si no lo dice, Stocker
     * pone el suyo. Existe porque la alternativa es confiar en que la plataforma
     * va a cancelar cuando el pago no llegue, y el día que la plataforma se cae
     * esa mercadería queda apartada para siempre sin que nadie sepa por qué.
     */
    pagoVenceEn:  { type: DataTypes.DATE, allowNull: true },
    /*
     * ── Para que la plataforma se entere de lo que pasó después ────
     *
     * novedadEn es el cursor del feed de resoluciones: se escribe en el MISMO
     * update que cada cambio, nunca en uno aparte. No sirve updatedAt, que se
     * mueve con cualquier escritura y haría que la tienda le mande al cliente el
     * mismo mail dos veces.
     */
    novedadEn:    { type: DataTypes.DATE, allowNull: true },
    /*
     * El número de la etiqueta. NO va en envioId: ese agrupa cajas de un mismo
     * envío en la pantalla de despacho y en el PDF de picking, y meterle el
     * seguimiento taparía el número de pedido justo donde el depósito lo lee.
     */
    seguimiento:  { type: DataTypes.STRING(60), allowNull: true },
  },
  variant_stocks: {
    /*
     * Lo apartado y todavía no despachado. Ver el modelo: separa "cuánto hay"
     * de "cuánto se puede vender".
     *
     * Arranca en cero para todas las filas existentes, que es la verdad: antes
     * de que existiera la reserva, nada estaba apartado.
     */
    reservado: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  },
  invoices: {
    /*
     * Notas de crédito y débito.
     *
     * Van en ESTA entrada y no en una nueva: `invoices` ya era una clave de
     * este objeto, y en un objeto literal la segunda gana en silencio. Una
     * entrada repetida no falla: simplemente no migra nada.
     */
    clase:             { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'factura' },
    facturaAsociadaId: { type: DataTypes.INTEGER, allowNull: true },
    motivo:            { type: DataTypes.STRING(300), allowNull: true },
    // Las coordenadas del comprobante en AFIP: hacen falta para revertirlo.
    ptoVtaArca:        { type: DataTypes.INTEGER, allowNull: true },
    cbteNroArca:       { type: DataTypes.INTEGER, allowNull: true },
    cbteTipoArca:      { type: DataTypes.INTEGER, allowNull: true },
    cbteFchArca:       { type: DataTypes.STRING(8), allowNull: true },
    // A qué CUIT del negocio entró el cobro, como texto para imprimir. Ver el
    // modelo: es una foto, igual que emisorNombre.
    cobroDestino: { type: DataTypes.STRING(300), allowNull: true },
    // En qué ambiente de ARCA se emitió y si el CAE es real. Ver el modelo:
    // un comprobante de homologación no existe en AFIP y hay que poder saberlo
    // mirando el comprobante, no adivinando.
    ambiente:     { type: DataTypes.STRING(20), allowNull: true },
    simulado:     { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    // Si el mail al cliente salió. Antes un fallo quedaba sólo en el log.
    emailEstado:  { type: DataTypes.STRING(20), allowNull: true },
    emailError:   { type: DataTypes.STRING(300), allowNull: true },
    /*
     * Lo que la factura impresa necesita y no se guardaba: el domicilio del
     * local que la emitió, la condición del emisor y la del receptor que se le
     * declaró a ARCA. Ver el modelo. Las facturas viejas quedan en null y el
     * PDF las deduce como puede (pdf de la factura, facturaPdf.js).
     */
    emisorDomicilio:        { type: DataTypes.STRING(300), allowNull: true },
    emisorCondicionIva:     { type: DataTypes.STRING(60), allowNull: true },
    condicionIvaReceptorId: { type: DataTypes.INTEGER, allowNull: true },
    // Ingresos Brutos e Inicio de Actividades como estaban al emitir: una
    // reimpresión dice lo mismo que el original. Vacío = se emitió sin el dato;
    // null = factura anterior, que cae al CUIT de hoy. Ver el modelo.
    emisorIngresosBrutos:    { type: DataTypes.STRING(40), allowNull: true },
    emisorInicioActividades: { type: DataTypes.STRING(10), allowNull: true },
  },
  arca_intentos: {
    // La condición del receptor con que se pidió el CAE: un rescate la
    // devuelve tal cual en vez de recalcularla. Ver el modelo de ArcaIntento.
    condicionIvaReceptorId: { type: DataTypes.INTEGER, allowNull: true },
  },
  business_cuits: {
    // Ingresos Brutos e Inicio de Actividades: van en la cabecera de la
    // factura (RG 1415) y ARCA no los da. Los carga el dueño. Ver el modelo.
    ingresosBrutos:    { type: DataTypes.STRING(40), allowNull: true },
    inicioActividades: { type: DataTypes.STRING(10), allowNull: true },
    // El logo de la factura, en la base porque en Railway el disco no dura.
    // Sin índice: nadie busca por él. Ver el modelo.
    logo:              { type: DataTypes.BLOB, allowNull: true },
    logoTipo:          { type: DataTypes.STRING(20), allowNull: true },
    logoActualizadoEn: { type: DataTypes.DATE, allowNull: true },
  },
  payment_methods: {
    esEfectivo: { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
    // Si este medio cae en una cuenta bancaria de un CUIT del negocio. Es otra
    // pregunta que "entra al arqueo": ver el modelo.
    destinoCuit: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  },
  sale_payments: {
    esEfectivo: { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
    /*
     * A qué CUIT del negocio entró este cobro. El id para conciliar contra el
     * banco, y la copia del CUIT y el nombre para que un comprobante ya emitido
     * no cambie de destinatario si mañana se corrige la razón social.
     */
    businessCuitId: { type: DataTypes.INTEGER, allowNull: true },
    destinoCuit:    { type: DataTypes.STRING(20), allowNull: true },
    destinoNombre:  { type: DataTypes.STRING(150), allowNull: true },
  },
  clients: {
    // Cuenta corriente. Arrancan todos deshabilitados: habilitar el crédito es
    // una decisión del negocio cliente por cliente, no un default.
    cuentaHabilitada: { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
    limiteCredito:    { type: DataTypes.DECIMAL(12, 2), allowNull: true, defaultValue: 0 },
    saldoCuenta:      { type: DataTypes.DECIMAL(12, 2), allowNull: true, defaultValue: 0 },
  },
  sesiones_cuenta: {
    // Los minutos de inactividad con los que se abrió cada sesión.
    inactividadMin: { type: DataTypes.INTEGER, allowNull: true },
  },
  businesses: {
    // De dónde salen las fotos de Mercado Libre. Sin default y sin relleno: lo que ya existe queda en NULL, que se lee como 'tienda'. Ver el modelo.
    fuenteFotos: { type: DataTypes.STRING(10), allowNull: true },
    // Ver el modelo: cada cuántas horas sin uso se vuelve a pedir el segundo factor.
    dobleFactorVentanaH: { type: DataTypes.INTEGER, allowNull: true },
    // Minutos sin uso hasta que se cierra la sesión. Ver el modelo.
    sesionInactividadMin: { type: DataTypes.INTEGER, allowNull: true },
    // Qué va en las barras de las etiquetas. Ver el modelo.
    etiquetaCodigo: { type: DataTypes.STRING(12), allowNull: true },
    // Quién aceptó los términos, cuándo y qué versión. Ver el modelo: sin la
    // versión, un booleano no prueba QUÉ texto se aceptó.
    terminosVersion:     { type: DataTypes.STRING(20), allowNull: true },
    terminosAceptadosEn: { type: DataTypes.DATE, allowNull: true },
    terminosIp:          { type: DataTypes.STRING(60), allowNull: true },
    // Datos que ahora se traen del padrón de ARCA.
    condicionIva: { type: DataTypes.STRING(60), allowNull: true },
    arcaSyncEn:   { type: DataTypes.DATE, allowNull: true },
    // Cómo arma este negocio los SKU de sus variantes. JSON en texto, como el
    // resto: MSSQL no tiene tipo JSON. Vacío = las reglas de fábrica.
    reglaSku:     { type: DataTypes.TEXT, allowNull: true },
    // Las listas de categorías y géneros para elegir al cargar un producto.
    categorias:   { type: DataTypes.TEXT, allowNull: true },
    generos:      { type: DataTypes.TEXT, allowNull: true },
    // Política de venta sin stock. Los negocios que ya existen arrancan en
    // 'permitir': es lo que pide el mostrador y lo que evita perder la venta.
    ventaSinStock: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'permitir' },
    // Funciones que el negocio conserva aunque su plan no las incluya. La
    // llena `heredarFeaturesEnUso` una sola vez. Ver el modelo Business.
    featuresHeredadas: { type: DataTypes.STRING(255), allowNull: true },
    // Desde cuándo valen las sesiones de la cuenta. Cambiar la contraseña la
    // pone en ahora y echa a todo el mundo. Ver el modelo Business.
    // Nula a propósito para las cuentas que ya existen: nula = todo vale, así
    // que el deploy no desloguea a nadie.
    sesionesDesde: { type: DataTypes.DATE, allowNull: true },
    // Segundo factor con app de autenticación. Ver el modelo Business.
    totpSecret:       { type: DataTypes.STRING(64), allowNull: true },
    totpPendiente:    { type: DataTypes.STRING(64), allowNull: true },
    totpActivadoEn:   { type: DataTypes.DATE, allowNull: true },
    totpUltimoPaso:   { type: DataTypes.BIGINT, allowNull: true },
    totpRecuperacion: { type: DataTypes.TEXT, allowNull: true },
    // Canales de segundo factor prendidos. Ver el modelo Business.
    dobleFactorCanales: { type: DataTypes.TEXT, allowNull: true },
  },
  employees: {
    // Lo mismo por empleado: cambiarle la contraseña cierra SUS sesiones.
    sesionesDesde: { type: DataTypes.DATE, allowNull: true },
    // Suspendido porque el plan bajó (va con activo=false). Nulo = no lo está.
    suspendidoPorPlan: { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
    // Revendedor de ML: las cuentas (ids, JSON) que puede ver y operar. Nulo = todas. Ver el modelo.
    mlAccountIds: { type: DataTypes.TEXT, allowNull: true },
  },
  products: {
    // Pausa manual del producto en todos los canales. Ver el modelo Product.
    pausado:         { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
    // Producto de feria: se vende sin llevar inventario. Ver el modelo.
    esFeria:         { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
    origenProductId: { type: DataTypes.INTEGER, allowNull: true },
    // Qué lleva un combo de productos distintos. Ver el modelo Product.
    definicionCombo: { type: DataTypes.TEXT, allowNull: true },
    // De qué tela es. Ver el modelo Product.
    tela: { type: DataTypes.STRING(60), allowNull: true },
  },

  sales: {
    // El número de venta que una cotización tiene apartado. Ver el modelo.
    numeroVenta: { type: DataTypes.STRING(25), allowNull: true },
    // Recargos/descuentos por medio de pago. `total` sigue siendo el neto de
    // mercadería, así que las ventas anteriores quedan con 0 y totalCobrado
    // se rellena abajo con el total que ya tenían.
    recargoPagos: { type: DataTypes.DECIMAL(12, 2), allowNull: true, defaultValue: 0 },
    totalCobrado: { type: DataTypes.DECIMAL(12, 2), allowNull: true, defaultValue: 0 },
    // Ventas fiadas: la condición de pago, lo que falta cobrar y si la
    // mercadería ya salió. Ver los rellenos: las ventas viejas son todas al
    // contado y su stock ya se descontó si estaban pagadas.
    condicionPago:        { type: DataTypes.STRING(20), allowNull: true, defaultValue: 'contado' },
    saldoPendiente:       { type: DataTypes.DECIMAL(12, 2), allowNull: true, defaultValue: 0 },
    stockDescontado:      { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
    cobradoEn:            { type: DataTypes.DATE, allowNull: true },
    cobradoPorEmployeeId: { type: DataTypes.INTEGER, allowNull: true },
    // Ventas en espera y edición de ventas. Ver el modelo; null cuenta como
    // false / 0, así que no necesitan relleno.
    enEspera:     { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: false },
    reservaStock: { type: DataTypes.TEXT, allowNull: true },
    editadaEn:    { type: DataTypes.DATE, allowNull: true },
    vecesEditada: { type: DataTypes.INTEGER, allowNull: true, defaultValue: 0 },
    // Idempotencia: la clave del alta (con índice único) y la del último cambio (PUT o cobro). Ver el modelo.
    claveOperacion:    { type: DataTypes.STRING(64), allowNull: true },
    claveUltimoCambio: { type: DataTypes.STRING(64), allowNull: true },
  },
  plans: {
    editadoEn:       { type: DataTypes.DATE, allowNull: true },
    maxSkus:         { type: DataTypes.INTEGER, allowNull: true },
    maxComprobantes: { type: DataTypes.INTEGER, allowNull: true },
    // Sesiones del dueño a la vez. Ver el modelo Plan y el relleno de abajo:
    // nulo es "sin tope", así que agregarla sin relleno regalaba sesiones
    // ilimitadas a los planes editados desde el backoffice.
    maxSesiones:     { type: DataTypes.INTEGER, allowNull: true },
  },
  subscriptions: {
    renovacionAutomatica: { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: true },
    descuentoPct:         { type: DataTypes.DECIMAL(5, 2), allowNull: true, defaultValue: 0 },
    descuentoNota:        { type: DataTypes.STRING(200), allowNull: true },
    bajaSolicitadaEn:     { type: DataTypes.DATE, allowNull: true },
    bajaMotivo:           { type: DataTypes.STRING(500), allowNull: true },
    // La bajada de plan ya paga que rige al terminar el período. Ver el modelo.
    planPendienteId:      { type: DataTypes.INTEGER, allowNull: true },
    planPendienteDesde:   { type: DataTypes.DATE, allowNull: true },
    // Quiénes quedan afuera cuando rige esa bajada, y el monto del débito
    // automático en Mercado Pago. Ver el modelo.
    planPendienteSuspender: { type: DataTypes.TEXT, allowNull: true },
    debitoMonto:          { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    debitoPendienteDesde: { type: DataTypes.DATE, allowNull: true },
    // El corte entre el período en uso y lo pagado por adelantado. Ver el
    // modelo. Sin relleno: nulo es "nada por adelantado", y una fila vieja con
    // el inicio en el futuro la entiende planService.partirPeriodo.
    periodoSiguienteDesde: { type: DataTypes.DATE, allowNull: true },
  },
  subscription_payments: {
    // Qué se cotizó (plan entero o diferencia), cuánto, la elección de
    // empleados de una bajada y si hay que mirarlo a mano. Ver el modelo.
    concepto:           { type: DataTypes.STRING(15), allowNull: true },
    montoCotizado:      { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    empleadosSuspender: { type: DataTypes.TEXT, allowNull: true },
    aRevisar:           { type: DataTypes.STRING(300), allowNull: true },
  },
  platform_admins: {
    totpSecret:     { type: DataTypes.STRING(64), allowNull: true },
    totpActivadoEn: { type: DataTypes.DATE, allowNull: true },
    ultimaIp:       { type: DataTypes.STRING(60), allowNull: true },
  },
};

/*
 * Arreglos de datos que acompañan a una columna nueva.
 *
 * Agregar `totalCobrado` con default 0 dejaría todas las ventas históricas
 * mostrando "cobrado: $0". Como antes no había recargos por medio de pago,
 * lo cobrado era exactamente el total.
 */
/*
 * Índices que no están declarados en los modelos.
 *
 * Se manejan acá y no en la definición del modelo porque son cambios sobre
 * tablas que ya existen en producción, y porque uno de ellos reemplaza a otro:
 * hay que crear el nuevo y recién después borrar el viejo.
 */
const INDICES = [
  /*
   * El cursor del feed de resoluciones de la tienda.
   *
   * La plataforma pregunta "qué cambió desde acá" cada uno o dos minutos. Sin
   * índice, cada vuelta recorre todos los pedidos del negocio para devolver casi
   * siempre cero filas, y son decenas de vueltas por hora.
   *
   * Va acá y no en el `indexes` del modelo porque `novedadEn` la agrega
   * ensureColumns, que corre DESPUÉS de db.sync: declarado en el modelo, sync
   * intentaría crearlo sobre una columna que todavía no existe y el arranque se
   * caería entero.
   */
  {
    tabla: 'plataforma_pedidos',
    nombre: 'idx_plataforma_pedidos_novedad',
    columnas: ['businessId', 'plataforma', 'novedadEn', 'id'],
    unico: false,
  },
  /*
   * La idempotencia de las ventas online, en la base y no sólo en el código.
   *
   * `colaVentasOnlineService.encolar` busca el pedido antes de crearlo y, si lo
   * encuentra, contesta "ya lo tenía" sin apartar de nuevo. Eso alcanza para el
   * reintento normal —el webhook que llega dos veces, una después de la otra—,
   * pero no para dos que entren JUNTOS: los dos SELECT no encuentran nada, los
   * dos INSERT pasan, y la misma venta descuenta dos veces. El caso real es el
   * worker de una plataforma vaciando una cola después de un corte, con dos
   * trabajos del mismo pedido en vuelo.
   *
   * El modelo decía en un comentario que este índice existía. No existía: el
   * contrato de movimientos promete "si llega dos veces, se procesa una sola
   * vez", y hasta acá eso lo sostenía una carrera.
   *
   * Si ya hubiera duplicados de antes, no se crea y se avisa: hay que resolverlos
   * a mano, porque elegir cuál de dos ventas sobrevive no es decisión de un
   * arranque.
   */
  {
    tabla: 'plataforma_pedidos',
    nombre: 'uq_plataforma_pedido_externo',
    columnas: ['businessId', 'plataforma', 'pedidoExterno'],
    unico: true,
    requiere: 'SELECT COUNT(*) AS faltan FROM (SELECT 1 AS x FROM plataforma_pedidos GROUP BY businessId, plataforma, pedidoExterno HAVING COUNT(*) > 1) d',
    requierePg: 'SELECT COUNT(*) AS faltan FROM (SELECT 1 AS x FROM plataforma_pedidos GROUP BY "businessId", plataforma, "pedidoExterno" HAVING COUNT(*) > 1) d',
  },
  /*
   * El SKU de un producto es único DENTRO del negocio, no en todo Stocker.
   *
   * Las bases viejas traen `uq_products_sku` sobre la columna sola, de cuando
   * el sistema era de un solo negocio. Con eso, que un negocio use "REM-001"
   * le impide usarlo a todos los demás — y en indumentaria los códigos cortos
   * se repiten entre comercios todo el tiempo.
   *
   * Se ve al importar un catálogo: la planilla entra, encuentra un SKU que ya
   * usa OTRO cliente y rebota con "ya tenés un producto con ese SKU", que
   * además miente — el producto no es suyo y no lo puede ver ni editar.
   *
   * El esquema nuevo ya lo declara bien; esto es para las bases que vienen de
   * antes. Es exactamente lo que se hizo con las variantes acá abajo.
   */
  {
    tabla: 'products',
    nombre: 'uq_products_biz_sku',
    columnas: ['businessId', 'sku'],
    unico: true,
    // Mismo cuidado que con las variantes: un índice único trata los NULL como
    // un valor más, así que no se crea hasta que ninguna fila quedó sin negocio.
    requiere: 'SELECT COUNT(*) AS faltan FROM products WHERE businessId IS NULL',
    requierePg: 'SELECT COUNT(*) AS faltan FROM products WHERE "businessId" IS NULL',
    // El global se va recién cuando el nuevo está en pie.
    reemplaza: 'uq_products_sku',
  },
  /*
   * Una venta tiene UNA factura, pero puede tener varias notas.
   *
   * El único viejo era sobre `saleId` a secas, de cuando el único comprobante
   * posible era una factura. Con notas de crédito en la misma tabla —y en la
   * misma venta— ese único las hace imposibles de guardar, y de la peor
   * manera: el CAE se pide ANTES del insert, así que el comprobante queda
   * autorizado en AFIP y recién ahí revienta al guardar. Un comprobante fiscal
   * emitido que el sistema no registra.
   *
   * El parcial conserva lo que el viejo protegía —no se puede facturar dos
   * veces la misma venta— y deja pasar las notas.
   */
  {
    tabla: 'invoices',
    nombre: 'uq_invoices_sale_factura',
    columnas: ['saleId'],
    unico: true,
    where: { clase: 'factura' },
    reemplaza: 'uq_invoices_sale',
  },
  {
    tabla: 'product_variants',
    nombre: 'uq_variants_business_sku',
    columnas: ['businessId', 'sku'],
    unico: true,
    /*
     * Sólo se crea cuando ninguna variante quedó sin negocio.
     *
     * En SQL Server y en Postgres un índice único trata a los NULL como un
     * valor más: con dos filas sin businessId la creación falla, y peor, si
     * llegara a pasar dejaría el sistema sin ninguna garantía de unicidad.
     * Mejor no crearlo y volver a intentar en el próximo arranque, cuando el
     * relleno ya haya terminado.
     */
    requiere: 'SELECT COUNT(*) AS faltan FROM product_variants WHERE businessId IS NULL',
    requierePg: 'SELECT COUNT(*) AS faltan FROM product_variants WHERE "businessId" IS NULL',
    // El global se va recién cuando el nuevo está en pie.
    reemplaza: 'uq_variants_sku',
  },
  /*
   * Varias cuentas de ML por negocio: el único pasa de `businessId` a `mlUserId`.
   *
   * Un mismo vendedor de ML no puede estar en dos negocios: la notificación llega con su user_id y de él
   * sale el negocio, así que dos filas con el mismo mlUserId mandarían las ventas a uno al azar. Si hoy hay
   * repetidos no se crea y se avisa: cuál negocio se queda con la cuenta no lo decide un arranque.
   */
  {
    tabla: 'mercadolibre_accounts',
    nombre: 'uq_ml_accounts_mluser',
    columnas: ['mlUserId'],
    unico: true,
    where: { mlUserId: { [Op.not]: null } },
    requiere: "SELECT COUNT(*) AS faltan FROM (SELECT 1 AS x FROM mercadolibre_accounts WHERE mlUserId IS NOT NULL GROUP BY mlUserId HAVING COUNT(*) > 1) d",
    requierePg: 'SELECT COUNT(*) AS faltan FROM (SELECT 1 AS x FROM mercadolibre_accounts WHERE "mlUserId" IS NOT NULL GROUP BY "mlUserId" HAVING COUNT(*) > 1) d',
    aviso: 'mlUserId repetido(s) entre negocios: resolverlos a mano (dejar cada vendedor en un solo negocio)',
  },
  // La misma publicación SKU↔ítem una vez por cuenta (la columna mlAccountId la agrega ensureColumns).
  {
    tabla: 'mercadolibre_links',
    nombre: 'uq_ml_links_cuenta_sku',
    columnas: ['businessId', 'mlAccountId', 'sku'],
    unico: true,
    where: { mlAccountId: { [Op.not]: null } },
    requiere: 'SELECT COUNT(*) AS faltan FROM (SELECT 1 AS x FROM mercadolibre_links WHERE mlAccountId IS NOT NULL GROUP BY businessId, mlAccountId, sku HAVING COUNT(*) > 1) d',
    requierePg: 'SELECT COUNT(*) AS faltan FROM (SELECT 1 AS x FROM mercadolibre_links WHERE "mlAccountId" IS NOT NULL GROUP BY "businessId", "mlAccountId", sku HAVING COUNT(*) > 1) d',
    aviso: 'vínculo(s) repetidos por cuenta y SKU',
  },
  // Una guía de talles de ML es del vendedor que la creó: el hash se repite por cuenta.
  {
    tabla: 'mercadolibre_guias',
    nombre: 'uq_ml_guias_cuenta_hash',
    columnas: ['businessId', 'mlAccountId', 'hash'],
    unico: true,
    reemplaza: 'mercadolibre_guias_business_id_hash',
  },
  /*
   * Los índices del análisis.
   *
   * Todas las consultas del dashboard filtran por negocio + tipo + estado y
   * recortan por fecha. Sin este índice, cada carga del panel recorre la tabla
   * de ventas entera: con tres años de historia eso son decenas de miles de
   * filas leídas para mostrar un número.
   */
  {
    tabla: 'sales',
    nombre: 'idx_sales_analitica',
    columnas: ['businessId', 'tipo', 'estado', 'fecha'],
    unico: false,
  },
  {
    // El JOIN de los items contra su venta, que es el otro lado de cada agregado.
    tabla: 'sale_items',
    nombre: 'idx_sale_items_venta',
    columnas: ['saleId'],
    unico: false,
  },
  {
    /*
     * El número reservado también es único, y por el mismo motivo que el otro:
     * es el que la venta va a usar cuando la cotización se convierta. Si dos
     * cotizaciones reservaran el mismo, la segunda en convertirse chocaría
     * contra uq_sales_biz_numero y quedaría trabada sin forma de destrabarse.
     *
     * Va filtrado por IS NOT NULL porque las ventas normales lo tienen vacío:
     * los dos motores tratan al NULL como un valor más y sin el filtro no
     * podría haber dos ventas sin reserva. Postgres y SQL Server escriben el
     * índice parcial igual, así que alcanza con el `where`.
     */
    tabla: 'sales',
    nombre: 'uq_sales_biz_numero_venta',
    columnas: ['businessId', 'numeroVenta'],
    unico: true,
    where: { numeroVenta: { [Op.not]: null } },
  },
  {
    // La clave de operación del alta: un reintento del mismo POST /sales no crea otra venta. Parcial: sin clave no cuenta.
    tabla: 'sales',
    nombre: 'uq_sales_biz_clave',
    columnas: ['businessId', 'claveOperacion'],
    unico: true,
    where: { claveOperacion: { [Op.not]: null } },
  },
  /*
   * Las restricciones únicas de database/schema*.sql que `sequelize.sync` no crea.
   *
   * Una base creada por el arranque (no con el .sql) no las tenía, y la
   * numeración depende de ellas: crearConNumero reintenta cuando choca contra
   * el índice, y sin índice no choca nunca. Ocho cotizaciones a la vez salían
   * con tres números. Con los mismos nombres que el .sql, donde ya están no
   * se tocan; si hay duplicados viejos, se avisa y se reintenta al arrancar.
   */
  ...[
    ['sales', 'uq_sales_biz_numero', ['businessId', 'numero']],
    ['invoices', 'uq_invoices_biz_numero', ['businessId', 'numero']],
    ['businesses', 'uq_businesses_email', ['email']],
    ['employees', 'uq_employees_email', ['businessId', 'email']],
    ['roles', 'uq_roles_biz_nombre', ['businessId', 'nombre']],
    ['variant_types', 'uq_vartypes_biz_nombre', ['businessId', 'nombre']],
    ['business_cuits', 'uq_bizcuits_biz_cuit', ['businessId', 'cuit']],
    ['business_arca_configs', 'uq_arcaconfig_cuit', ['businessCuitId']],
  ].map(([tabla, nombre, columnas]) => ({
    tabla, nombre, columnas, unico: true,
    requiere: `SELECT COUNT(*) AS faltan FROM (SELECT 1 AS x FROM ${tabla} GROUP BY ${columnas.join(', ')} HAVING COUNT(*) > 1) d`,
    requierePg: `SELECT COUNT(*) AS faltan FROM (SELECT 1 AS x FROM ${tabla} GROUP BY ${columnas.map((c) => `"${c}"`).join(', ')} HAVING COUNT(*) > 1) d`,
  })),
  /*
   * Índices de búsqueda, no de unicidad.
   *
   * Los del .sql (mismos nombres) sólo existen en las bases creadas con él; una
   * creada por el arranque no tenía ninguno, y sin el de variantes por producto
   * cada listado de Stock recorre la tabla entera de variantes. Los otros
   * cuatro no estaban en ningún lado: los pagos de una venta, el extracto de un
   * cliente, los movimientos de un turno de caja y el orden del listado de
   * ventas (más nuevas primero).
   */
  ...[
    ['products', 'idx_products_biz', ['businessId']],
    ['products', 'idx_products_agrup', ['skuAgrupador']],
    ['product_variants', 'idx_variants_product', ['productId']],
    ['stock_movements', 'idx_sm_variant', ['productVariantId']],
    ['stock_movements', 'idx_sm_employee', ['employeeId']],
    ['stock_movements', 'idx_sm_saleitem', ['saleItemId']], // devolver una venta lee sus egresos por ítem
    ['stock_movements', 'idx_sm_fecha', ['fechaMovimiento']],
    ['sales', 'idx_sales_biz', ['businessId']],
    ['sales', 'idx_sales_client', ['clientId']],
    ['sales', 'idx_sales_fecha', ['fecha']],
    ['clients', 'idx_clients_biz', ['businessId']],
    ['clients', 'idx_clients_cuit', ['cuit']],
    ['invoices', 'idx_invoices_biz', ['businessId']],
    ['invoices', 'idx_invoices_fecha', ['fechaEmision']],
    ['employee_sessions', 'idx_empsess_employee_seen', ['employeeId', 'lastSeenAt']],
    ['password_reset_codes', 'idx_prc_biz', ['businessId', 'expiresAt']],
    ['sale_payments', 'idx_sale_payments_venta', ['saleId']],
    ['client_account_entries', 'idx_cae_cliente_fecha', ['clientId', 'fecha']],
    ['cash_movements', 'idx_cash_movements_turno', ['cashShiftId']],
    ['sales', 'idx_sales_biz_creado', ['businessId', 'createdAt']],
  ].map(([tabla, nombre, columnas]) => ({ tabla, nombre, columnas, unico: false })),
];

/*
 * El tope de sesiones de cada plan, sacado del catálogo y no escrito a mano:
 * si alguien corrige un número en config/planes.js, el relleno no puede
 * quedarse con el viejo. Los códigos son nuestros, no vienen de afuera.
 */
const PLANES_CON_TOPE_DE_SESIONES = PLANES.filter((p) => Number.isInteger(p.maxSesiones));
const CASO_SESIONES = PLANES_CON_TOPE_DE_SESIONES
  .map((p) => `WHEN '${p.codigo}' THEN ${p.maxSesiones}`).join(' ');
const CODIGOS_CON_TOPE = PLANES_CON_TOPE_DE_SESIONES.map((p) => `'${p.codigo}'`).join(', ');

const RELLENOS = [
  {
    /*
     * Cuentas múltiples de ML: lo que ya existe pasa a ser de la cuenta del negocio (hoy hay una sola por
     * negocio). Reintentable: sólo completa los nulos, y un negocio con dos cuentas (después de abrir esa
     * puerta) no se toca porque la subconsulta exige que haya exactamente una.
     */
    descripcion: 'ML: publicaciones, guías, mensajes, reclamos y pedidos quedan en la cuenta del negocio',
    cuandoSeAgrega: 'mercadolibre_links.mlAccountId',
    reintentable: true,
    sql: `UPDATE mercadolibre_links t SET "mlAccountId" = a.id FROM mercadolibre_accounts a WHERE t."mlAccountId" IS NULL AND a."businessId" = t."businessId" AND (SELECT COUNT(*) FROM mercadolibre_accounts x WHERE x."businessId" = t."businessId") = 1;
          UPDATE mercadolibre_guias t SET "mlAccountId" = a.id FROM mercadolibre_accounts a WHERE t."mlAccountId" IS NULL AND a."businessId" = t."businessId" AND (SELECT COUNT(*) FROM mercadolibre_accounts x WHERE x."businessId" = t."businessId") = 1;
          UPDATE mercadolibre_mensajes t SET "mlAccountId" = a.id FROM mercadolibre_accounts a WHERE t."mlAccountId" IS NULL AND a."businessId" = t."businessId" AND (SELECT COUNT(*) FROM mercadolibre_accounts x WHERE x."businessId" = t."businessId") = 1;
          UPDATE mercadolibre_reclamos t SET "mlAccountId" = a.id FROM mercadolibre_accounts a WHERE t."mlAccountId" IS NULL AND a."businessId" = t."businessId" AND (SELECT COUNT(*) FROM mercadolibre_accounts x WHERE x."businessId" = t."businessId") = 1;
          UPDATE plataforma_pedidos t SET "mlAccountId" = a.id FROM mercadolibre_accounts a WHERE t.plataforma = 'mercadolibre' AND t."mlAccountId" IS NULL AND a."businessId" = t."businessId" AND (SELECT COUNT(*) FROM mercadolibre_accounts x WHERE x."businessId" = t."businessId") = 1;`,
    sqlMssql: `UPDATE t SET mlAccountId = a.id FROM mercadolibre_links t JOIN mercadolibre_accounts a ON a.businessId = t.businessId WHERE t.mlAccountId IS NULL AND (SELECT COUNT(*) FROM mercadolibre_accounts x WHERE x.businessId = t.businessId) = 1;
               UPDATE t SET mlAccountId = a.id FROM mercadolibre_guias t JOIN mercadolibre_accounts a ON a.businessId = t.businessId WHERE t.mlAccountId IS NULL AND (SELECT COUNT(*) FROM mercadolibre_accounts x WHERE x.businessId = t.businessId) = 1;
               UPDATE t SET mlAccountId = a.id FROM mercadolibre_mensajes t JOIN mercadolibre_accounts a ON a.businessId = t.businessId WHERE t.mlAccountId IS NULL AND (SELECT COUNT(*) FROM mercadolibre_accounts x WHERE x.businessId = t.businessId) = 1;
               UPDATE t SET mlAccountId = a.id FROM mercadolibre_reclamos t JOIN mercadolibre_accounts a ON a.businessId = t.businessId WHERE t.mlAccountId IS NULL AND (SELECT COUNT(*) FROM mercadolibre_accounts x WHERE x.businessId = t.businessId) = 1;
               UPDATE t SET mlAccountId = a.id FROM plataforma_pedidos t JOIN mercadolibre_accounts a ON a.businessId = t.businessId WHERE t.plataforma = 'mercadolibre' AND t.mlAccountId IS NULL AND (SELECT COUNT(*) FROM mercadolibre_accounts x WHERE x.businessId = t.businessId) = 1;`,
  },
  {
    /*
     * Los SKU de lo que ya estaba dado de baja, liberados una vez.
     *
     * Desde v3.70 la baja renombra los SKU a "-BAJA<id>" (utils/codigoDeBaja);
     * esto hace lo mismo con lo que se dio de baja antes, que seguía ocupando
     * su código. Productos inactivos, sus variantes, y las variantes inactivas
     * (las presentaciones de pack eliminadas). Nada vuelve a activarse en el
     * sistema, así que renombrar no le quita nada a nadie.
     */
    descripcion: 'productos y variantes dados de baja: se liberan sus SKU',
    marca: 'relleno:skus-de-baja',
    sql: `UPDATE product_variants v SET sku = LEFT(v.sku, 100 - LENGTH('-BAJA' || v.id)) || '-BAJA' || v.id
           WHERE (v.activo = false OR v."productId" IN (SELECT p.id FROM products p WHERE p.activo = false))
             AND v.sku NOT LIKE ('%-BAJA' || v.id);
          UPDATE products SET sku = LEFT(sku, 80 - LENGTH('-BAJA' || id)) || '-BAJA' || id
           WHERE activo = false AND sku NOT LIKE ('%-BAJA' || id);`,
    sqlMssql: `UPDATE v SET sku = LEFT(v.sku, 100 - LEN('-BAJA' + CAST(v.id AS varchar(20)))) + '-BAJA' + CAST(v.id AS varchar(20))
                FROM product_variants v
                WHERE (v.activo = 0 OR v.productId IN (SELECT p.id FROM products p WHERE p.activo = 0))
                  AND v.sku NOT LIKE ('%-BAJA' + CAST(v.id AS varchar(20)));
               UPDATE products SET sku = LEFT(sku, 80 - LEN('-BAJA' + CAST(id AS varchar(20)))) + '-BAJA' + CAST(id AS varchar(20))
                WHERE activo = 0 AND sku NOT LIKE ('%-BAJA' + CAST(id AS varchar(20)));`,
  },
  {
    /*
     * El tope de sesiones a los planes que ya existían.
     *
     * Los planes que nadie editó los corrige igual la semilla (sembrarPlanes),
     * pero ésa deja de tocar un plan en cuanto un operador lo edita desde el
     * backoffice. Sin esto, esos planes quedaban en nulo, que quiere decir SIN
     * TOPE: el límite no habría existido justo para los planes que alguien se
     * tomó el trabajo de ajustar.
     *
     * NO es reintentable a propósito: después de la primera vez, un nulo
     * puesto desde el backoffice es una decisión ("sin tope para este plan")
     * y un arranque no puede revertirla.
     *
     * Pero tampoco puede depender de ver agregarse la columna en ESE mismo
     * arranque, como los demás no reintentables: si el proceso se moría entre
     * el addColumn y el relleno (Railway redespliega con SIGTERM, falta
     * memoria) o el UPDATE fallaba una vez, el arranque siguiente ya
     * encontraba la columna, no lo corría nunca más, y cada plan editado
     * quedaba sin tope para siempre. Por eso lleva `marca`: corre mientras la
     * marca no exista, y la marca se escribe en la misma transacción que el
     * UPDATE (ver aplicarRellenos). En una base donde el relleno ya había
     * corrido sin marca, vuelve a correr una vez: sólo toca nulos de
     * inicial/pro/superior, y el backoffice todavía no tiene cómo poner ese
     * nulo a mano.
     */
    descripcion: 'planes existentes: tope de sesiones del dueño según el catálogo',
    cuandoSeAgrega: 'plans.maxSesiones',
    reintentable: false,
    marca: 'relleno:plans.maxSesiones',
    sql: `UPDATE plans SET "maxSesiones" = CASE codigo ${CASO_SESIONES} END
           WHERE "maxSesiones" IS NULL AND codigo IN (${CODIGOS_CON_TOPE})`,
    sqlMssql: `UPDATE plans SET maxSesiones = CASE codigo ${CASO_SESIONES} END
                WHERE maxSesiones IS NULL AND codigo IN (${CODIGOS_CON_TOPE})`,
  },
  {
    descripcion: 'locales anteriores a la regla mayorista quedan con las 3 prendas de siempre',
    cuandoSeAgrega: 'business_locations.mayoristaModo',
    /*
     * Con NULL, la regla no existe y hay que decidir en cada consulta qué
     * significa eso — que es como se cuelan dos interpretaciones distintas del
     * mismo dato. Se deja escrito lo que el sistema venía haciendo.
     */
    reintentable: true,
    sql: `UPDATE business_locations SET "mayoristaModo" = 'cantidad', "mayoristaCantidad" = 3
           WHERE "mayoristaModo" IS NULL OR "mayoristaCantidad" IS NULL`,
    sqlMssql: `UPDATE business_locations SET mayoristaModo = 'cantidad', mayoristaCantidad = 3
                WHERE mayoristaModo IS NULL OR mayoristaCantidad IS NULL`,
  },

  {
    descripcion: 'productos anteriores al evento marcados como catálogo normal',
    cuandoSeAgrega: 'products.esFeria',
    /*
     * Reintentable y con guarda de NULL: la columna se agregó a una tabla que ya
     * tenía filas, así que todo lo anterior quedó en NULL. Un NULL acá no es
     * inocuo — en SQL, "no es de feria" preguntado sobre NULL da NULL, y la fila
     * queda afuera del filtro sin que nadie se entere.
     */
    reintentable: true,
    sql: 'UPDATE products SET "esFeria" = false WHERE "esFeria" IS NULL',
    sqlMssql: 'UPDATE products SET esFeria = 0 WHERE esFeria IS NULL',
  },

  {
    // Los medios que ya existen y se llaman "Efectivo" quedan marcados solos:
    // si no, al deployar el arqueo dejaría de contar las ventas en efectivo.
    descripcion: 'medios de pago existentes: marcar los de efectivo',
    cuandoSeAgrega: 'payment_methods.esEfectivo',
    sql: `UPDATE payment_methods SET "esEfectivo" = true WHERE nombre ILIKE '%efectivo%' OR nombre ILIKE '%contado%'`,
    sqlMssql: `UPDATE payment_methods SET esEfectivo = 1 WHERE nombre LIKE '%fectivo%' OR nombre LIKE '%ontado%'`,
  },
  {
    descripcion: 'cobros anteriores: marcar los de efectivo',
    cuandoSeAgrega: 'sale_payments.esEfectivo',
    sql: `UPDATE sale_payments SET "esEfectivo" = true WHERE nombre ILIKE '%efectivo%' OR nombre ILIKE '%contado%'`,
    sqlMssql: `UPDATE sale_payments SET esEfectivo = 1 WHERE nombre LIKE '%fectivo%' OR nombre LIKE '%ontado%'`,
  },
  {
    descripcion: 'ventas anteriores: totalCobrado = total',
    cuandoSeAgrega: 'sales.totalCobrado',
    sql: 'UPDATE sales SET "totalCobrado" = total WHERE "totalCobrado" IS NULL OR "totalCobrado" = 0',
    sqlMssql: 'UPDATE sales SET totalCobrado = total WHERE totalCobrado IS NULL OR totalCobrado = 0',
  },
  {
    descripcion: 'clientes anteriores: cuenta corriente en cero',
    cuandoSeAgrega: 'clients.saldoCuenta',
    sql: 'UPDATE clients SET "saldoCuenta" = 0, "limiteCredito" = 0, "cuentaHabilitada" = false WHERE "saldoCuenta" IS NULL',
    sqlMssql: 'UPDATE clients SET saldoCuenta = 0, limiteCredito = 0, cuentaHabilitada = 0 WHERE saldoCuenta IS NULL',
  },
  {
    // addColumn no aplica el defaultValue a las filas que ya estaban.
    descripcion: 'ventas anteriores: recargoPagos = 0',
    cuandoSeAgrega: 'sales.recargoPagos',
    sql: 'UPDATE sales SET "recargoPagos" = 0 WHERE "recargoPagos" IS NULL',
    sqlMssql: 'UPDATE sales SET recargoPagos = 0 WHERE recargoPagos IS NULL',
  },
  {
    /*
     * Cada variante hereda el negocio de su producto.
     *
     * Reintentable y filtrando por IS NULL: si el arranque se corta a la mitad,
     * el próximo termina lo que falta. Y es lo que habilita el índice único de
     * arriba, que no se crea hasta que esto no deje ninguna fila sin completar.
     */
    descripcion: 'variantes: heredar el negocio del producto',
    cuandoSeAgrega: 'product_variants.businessId',
    reintentable: true,
    sql: 'UPDATE product_variants SET "businessId" = p."businessId" FROM products p WHERE p.id = product_variants."productId" AND product_variants."businessId" IS NULL',
    sqlMssql: 'UPDATE v SET v.businessId = p.businessId FROM product_variants v JOIN products p ON p.id = v.productId WHERE v.businessId IS NULL',
  },
  {
    /*
     * El stock que había pasa al primer local de cada negocio.
     *
     * Hasta ahora `product_variants.stock` era un número suelto, sin lugar.
     * Al pasar a stock por local hay que decidir dónde estaba, y la única
     * respuesta honesta es "en el local principal": es donde el negocio venía
     * operando, y repartirlo entre locales sería inventar datos.
     *
     * Reintentable y con NOT EXISTS: sólo crea las filas que faltan, así que
     * repetirlo no duplica ni pisa un stock ya ajustado por local. Una variante
     * que ya fue distribuida a mano no se toca.
     *
     * Los negocios sin locales quedan sin filas: su stock sigue viviendo en el
     * total, que es exactamente lo que tenían antes.
     *
     * Va después del relleno de `businessId` porque filtra por esa columna: al
     * revés, en una base recién migrada no encontraría ninguna variante y todo
     * el stock quedaría sin local hasta el arranque siguiente.
     */
    descripcion: 'stock existente: asignarlo al local principal',
    cuandoSeAgrega: 'product_variants.businessId',
    reintentable: true,
    sql: `
      INSERT INTO variant_stocks ("businessId", "productVariantId", "locationId", stock, "createdAt", "updatedAt")
      SELECT v."businessId", v.id, l.id, COALESCE(v.stock, 0), NOW(), NOW()
      FROM product_variants v
      JOIN LATERAL (
        SELECT id FROM business_locations
        WHERE "businessId" = v."businessId" AND activo = true
        ORDER BY id ASC LIMIT 1
      ) l ON true
      WHERE v."businessId" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM variant_stocks vs WHERE vs."productVariantId" = v.id)`,
    sqlMssql: `
      INSERT INTO variant_stocks (businessId, productVariantId, locationId, stock, createdAt, updatedAt)
      SELECT v.businessId, v.id, l.id, ISNULL(v.stock, 0), GETDATE(), GETDATE()
      FROM product_variants v
      CROSS APPLY (
        SELECT TOP 1 id FROM business_locations
        WHERE businessId = v.businessId AND activo = 1
        ORDER BY id ASC
      ) l
      WHERE v.businessId IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM variant_stocks vs WHERE vs.productVariantId = v.id)`,
  },
  /*
   * Los cinco de abajo son `reintentable`: corren en cada arranque, no sólo
   * cuando la columna se acaba de crear.
   *
   * Es la lección de una migración a medias: la columna llegó a la base pero
   * el relleno no, y las ventas viejas quedaron con la condición de pago y el
   * saldo pendiente en NULL. Sin reintento eso no se arregla nunca, porque la
   * columna ya existe y el relleno no vuelve a mirarla.
   *
   * Por eso cada uno filtra por `IS NULL`: sólo tocan filas sin completar, así
   * que repetirlos no pisa el saldo de una venta que ya se cobró en parte.
   */
  {
    // Todo lo anterior a las ventas fiadas se cobró al contado.
    descripcion: 'ventas anteriores: condición de pago contado',
    cuandoSeAgrega: 'sales.condicionPago',
    reintentable: true,
    sql: `UPDATE sales SET "condicionPago" = 'contado' WHERE "condicionPago" IS NULL`,
    sqlMssql: `UPDATE sales SET condicionPago = 'contado' WHERE condicionPago IS NULL`,
  },
  {
    // Una venta pendiente sigue debiéndose entera; una pagada no debe nada.
    descripcion: 'ventas anteriores: saldo pendiente según estado',
    cuandoSeAgrega: 'sales.saldoPendiente',
    reintentable: true,
    sql: `UPDATE sales SET "saldoPendiente" = CASE WHEN estado = 'pendiente' AND tipo = 'venta' THEN total ELSE 0 END WHERE "saldoPendiente" IS NULL`,
    sqlMssql: `UPDATE sales SET saldoPendiente = CASE WHEN estado = 'pendiente' AND tipo = 'venta' THEN total ELSE 0 END WHERE saldoPendiente IS NULL`,
  },
  {
    // Antes el stock se descontaba exactamente cuando la venta pasaba a pagada.
    descripcion: 'ventas anteriores: stock descontado si estaban pagadas',
    cuandoSeAgrega: 'sales.stockDescontado',
    reintentable: true,
    sql: `UPDATE sales SET "stockDescontado" = (estado = 'pagado') WHERE "stockDescontado" IS NULL`,
    sqlMssql: `UPDATE sales SET stockDescontado = CASE WHEN estado = 'pagado' THEN 1 ELSE 0 END WHERE stockDescontado IS NULL`,
  },
  {
    // El arqueo pasa a mirar cuándo se cobró. Para las viejas, cobrar y
    // registrar fue el mismo acto, así que la fecha de alta es la del cobro.
    descripcion: 'ventas anteriores: fecha de cobro = fecha de alta',
    cuandoSeAgrega: 'sales.cobradoEn',
    reintentable: true,
    sql: `UPDATE sales SET "cobradoEn" = "createdAt" WHERE estado = 'pagado' AND "cobradoEn" IS NULL`,
    sqlMssql: `UPDATE sales SET cobradoEn = createdAt WHERE estado = 'pagado' AND cobradoEn IS NULL`,
  },
  {
    descripcion: 'ventas anteriores: cobrador = vendedor',
    cuandoSeAgrega: 'sales.cobradoPorEmployeeId',
    reintentable: true,
    // `employeeId IS NOT NULL` evita reescribir en cada arranque las ventas del
    // dueño, que no tienen vendedor y quedarían siempre "sin completar".
    sql: `UPDATE sales SET "cobradoPorEmployeeId" = "employeeId" WHERE estado = 'pagado' AND "cobradoPorEmployeeId" IS NULL AND "employeeId" IS NOT NULL`,
    sqlMssql: `UPDATE sales SET cobradoPorEmployeeId = employeeId WHERE estado = 'pagado' AND cobradoPorEmployeeId IS NULL AND employeeId IS NOT NULL`,
  },
  {
    // Las suscripciones que ya existían renuevan salvo que pidan lo contrario.
    descripcion: 'suscripciones anteriores: renovación automática y sin descuento',
    cuandoSeAgrega: 'subscriptions.renovacionAutomatica',
    reintentable: true,
    sql: `UPDATE subscriptions SET "renovacionAutomatica" = true WHERE "renovacionAutomatica" IS NULL`,
    sqlMssql: `UPDATE subscriptions SET renovacionAutomatica = 1 WHERE renovacionAutomatica IS NULL`,
  },
  {
    /*
     * Ventas fiadas saldadas con un pago a cuenta antes del arreglo: quedaron
     * en 'pagado' con totalCobrado en cero, así que las métricas las contaban
     * como $0. Sobre un pago a cuenta no hay recargo, o sea que lo cobrado es
     * el total. Reintentable y acotado a ese caso exacto.
     */
    descripcion: 'ventas fiadas saldadas a cuenta: completar lo cobrado',
    cuandoSeAgrega: 'sales.totalCobrado',
    reintentable: true,
    sql: `UPDATE sales SET "totalCobrado" = total WHERE estado = 'pagado' AND "condicionPago" = 'cuenta_corriente' AND ("totalCobrado" IS NULL OR "totalCobrado" = 0) AND total > 0`,
    sqlMssql: `UPDATE sales SET totalCobrado = total WHERE estado = 'pagado' AND condicionPago = 'cuenta_corriente' AND (totalCobrado IS NULL OR totalCobrado = 0) AND total > 0`,
  },
  {
    descripcion: 'suscripciones anteriores: descuento en cero',
    cuandoSeAgrega: 'subscriptions.descuentoPct',
    reintentable: true,
    sql: `UPDATE subscriptions SET "descuentoPct" = 0 WHERE "descuentoPct" IS NULL`,
    sqlMssql: `UPDATE subscriptions SET descuentoPct = 0 WHERE descuentoPct IS NULL`,
  },
  {
    /*
     * Ventas anteriores: se copia el costo actual del producto.
     *
     * Es una aproximación y no hay otra: el costo de entonces no quedó
     * guardado en ninguna parte. A partir de ahora cada venta guarda el suyo,
     * así que el error no crece.
     */
    descripcion: 'items de venta anteriores: costo del producto',
    cuandoSeAgrega: 'sale_items.costoUnitario',
    reintentable: true,
    /*
     * Postgres y SQL Server escriben el UPDATE con JOIN distinto, y no es un
     * detalle de estilo: en Postgres la tabla que se actualiza NO se repite en
     * el FROM —la relación va en el WHERE— y el SET no lleva el alias adelante.
     * Escrito a la manera de SQL Server, Postgres responde
     * `relation "si" does not exist` y el relleno no corre nunca.
     */
    sql: `UPDATE sale_items si
             SET "costoUnitario" = p.costo
            FROM product_variants pv
            JOIN products p ON p.id = pv."productId"
           WHERE pv.id = si."productVariantId"
             AND si."costoUnitario" IS NULL`,
    sqlMssql: `UPDATE si SET si.costoUnitario = p.costo
               FROM sale_items si
               JOIN product_variants pv ON pv.id = si.productVariantId
               JOIN products p ON p.id = pv.productId
               WHERE si.costoUnitario IS NULL`,
  },
  {
    // Los locales que ya existían son locales. Un depósito se marca a mano.
    descripcion: 'locales existentes: tipo local',
    cuandoSeAgrega: 'business_locations.tipo',
    reintentable: true,
    sql: `UPDATE business_locations SET tipo = 'local' WHERE tipo IS NULL OR tipo = ''`,
    sqlMssql: `UPDATE business_locations SET tipo = 'local' WHERE tipo IS NULL OR tipo = ''`,
  },
  {
    /*
     * Qué locales abastecen lo que se vende por internet.
     *
     * Los de tipo `local` sí; el resto no. Es lo que el negocio venía haciendo
     * en la práctica —la prenda que se despacha sale del salón— sólo que hasta
     * ahora el sistema publicaba el stock de la tienda `online`, que existe
     * para identificar el canal y casi no lleva inventario. En el negocio de
     * prueba eran quince unidades contra dos mil ochocientas.
     *
     * El depósito queda afuera a propósito: su mercadería está para reponer los
     * locales y puede salir en cualquier momento. Publicarla es ofrecer online
     * algo que quizá ya esté camino a una sucursal.
     *
     * Es el punto de partida, no una regla: cada local se puede destildar desde
     * Empleados → Locales.
     */
    descripcion: 'los locales de venta pasan a abastecer las ventas online',
    cuandoSeAgrega: 'business_locations.abasteceOnline',
    reintentable: false,
    sql: `UPDATE business_locations SET "abasteceOnline" = true WHERE tipo = 'local'`,
    sqlMssql: `UPDATE business_locations SET abasteceOnline = 1 WHERE tipo = 'local'`,
  },
];

async function ensureColumns(sequelize) {
  const qi = sequelize.getQueryInterface();
  const agregadas = [];

  for (const [tabla, columnas] of Object.entries(COLUMNAS_ESPERADAS)) {
    let existentes;
    try {
      existentes = await qi.describeTable(tabla);
    } catch {
      // La tabla todavía no existe: sync la va a crear ya con sus columnas.
      continue;
    }

    for (const [nombre, definicion] of Object.entries(columnas)) {
      if (nombre in existentes) continue;
      try {
        await qi.addColumn(tabla, nombre, definicion);
        agregadas.push(`${tabla}.${nombre}`);
      } catch (err) {
        console.warn(`[schema] No se pudo agregar ${tabla}.${nombre}: ${sinDatos(err.message, 160)}`);
      }
    }
  }

  const esPostgres = sequelize.getDialect() === 'postgres';
  await aplicarRellenos(sequelize, agregadas);

  await liberarNumeroDeCotizaciones(sequelize);
  await heredarFeaturesEnUso(sequelize);
  // Después de heredarFeaturesEnUso y no antes: ésa sólo mira negocios con
  // featuresHeredadas en NULL, y si ésta escribiera primero los dejaría
  // afuera de la foto de depósito, reposición y eventos para siempre.
  await heredarConexionesPropias(sequelize);
  await asegurarIndices(sequelize, esPostgres);
  await retirarUnicosDeCuentas(sequelize);

  return agregadas;
}

/*
 * Rellenos: corren para las columnas que se acaban de crear. Los marcados
 * como `reintentable` corren siempre — filtran por IS NULL, así que sólo
 * completan filas que quedaron a medias y repetirlos no cambia nada.
 *
 * Los que llevan `marca` corren hasta que terminan bien UNA vez, se haya
 * agregado o no su columna en este arranque. La marca es una fila de
 * platform_settings (la tabla la crea sync antes de llegar acá) que se
 * escribe en la MISMA transacción que el UPDATE: si el UPDATE falla, o el
 * proceso se muere en el medio, no queda marca y el próximo arranque lo
 * vuelve a intentar; si quedó la marca, el UPDATE entró entero. Esas claves
 * no son ajustes: el backoffice y la página pública leen sólo las suyas por
 * lista blanca, así que no aparecen en ningún lado.
 */
async function aplicarRellenos(sequelize, agregadas, rellenos = RELLENOS) {
  const { PlatformSetting } = require('../models');
  const esPostgres = sequelize.getDialect() === 'postgres';
  for (const relleno of rellenos) {
    const sql = esPostgres ? relleno.sql : relleno.sqlMssql;
    try {
      if (relleno.marca) {
        if (await PlatformSetting.findByPk(relleno.marca, { attributes: ['clave'] })) continue;
        await sequelize.transaction(async (transaction) => {
          await sequelize.query(sql, { transaction });
          // upsert y no create: dos réplicas arrancando a la vez llegan las
          // dos acá, y la segunda no tiene por qué avisar un error.
          await PlatformSetting.upsert({
            clave: relleno.marca,
            valor: new Date().toISOString(),
            descripcion: `Relleno de esquema hecho: ${relleno.descripcion}`.slice(0, 200),
            actualizadoPor: 'arranque',
          }, { transaction });
        });
      } else {
        if (!relleno.reintentable && !agregadas.includes(relleno.cuandoSeAgrega)) continue;
        await sequelize.query(sql);
      }
      console.log(`[schema] ${relleno.descripcion}`);
    } catch (err) {
      console.warn(`[schema] No se pudo aplicar "${relleno.descripcion}": ${sinDatos(err.message, 160)}`);
    }
  }
}

/*
 * Le respeta a cada negocio las funciones que ya venía usando.
 *
 * Depósito, reposición y eventos existieron sin puerta durante meses:
 * cualquier cuenta los usaba, pagara lo que pagara. El día que entran al
 * catálogo de planes, cortarle el acceso a quien ya tiene mercadería cargada o
 * el catálogo de evento armado sería dejarlo afuera de SUS datos por un cambio
 * comercial nuestro.
 *
 * Así que se saca una foto: quien ya tenía datos de esa función, la conserva.
 * Quien todavía no la usó, pasa por la puerta como corresponde.
 *
 * Corre una sola vez por negocio —la marca es la columna ya escrita— y por eso
 * la foto es del momento del despliegue y no se mueve después. Es exactamente
 * lo que se quiere: si se recalculara en cada arranque, cualquiera se abriría
 * la función usándola una vez el día que le corten.
 */
async function heredarFeaturesEnUso() {
  const { Business, BusinessLocation, StockIngreso, PedidoReposicion, Product } = require('../models');

  let negocios;
  try {
    negocios = await Business.findAll({ where: { featuresHeredadas: null }, attributes: ['id'] });
  } catch {
    // La columna todavía no existe (primer arranque del deploy). El próximo la
    // encuentra.
    return;
  }
  if (!negocios.length) return;

  let marcados = 0;
  for (const negocio of negocios) {
    const heredadas = [];
    try {
      const [depositos, ingresos, pedidos, ferias, productosFeria] = await Promise.all([
        BusinessLocation.count({ where: { businessId: negocio.id, tipo: 'deposito' } }),
        StockIngreso.count({ where: { businessId: negocio.id } }),
        PedidoReposicion.count({ where: { businessId: negocio.id } }),
        BusinessLocation.count({ where: { businessId: negocio.id, tipo: 'feria' } }),
        Product.count({ where: { businessId: negocio.id, esFeria: true } }),
      ]);
      if (depositos > 0 || ingresos > 0) heredadas.push('deposito');
      if (pedidos > 0) heredadas.push('reposicion');
      if (ferias > 0 || productosFeria > 0) heredadas.push('eventos');
    } catch (err) {
      console.warn(`[schema] no se pudo mirar el uso del negocio ${negocio.id}: ${sinDatos(err.message, 160)}`);
      continue;
    }

    /*
     * Se escribe SIEMPRE, aunque la lista quede vacía.
     *
     * La cadena vacía es la marca de "a éste ya lo miramos". Dejarlo en NULL
     * haría que el próximo arranque lo volviera a mirar, y con eso la foto
     * dejaría de ser una foto.
     */
    await negocio.update({ featuresHeredadas: heredadas.join(',') });
    if (heredadas.length) marcados += 1;
  }
  if (marcados) {
    console.log(`[schema] ${marcados} negocio(s) conservan funciones que ya usaban antes de entrar al plan`);
  }
}

/*
 * La tienda propia y el portal mayorista entran al plan (desde el Pro): quien
 * ya tenía el puente andando lo conserva (decisión del dueño).
 *
 * Hasta acá esos dos puentes no tenían puerta de plan: bastaba la credencial.
 * El día que requireIntegracion empieza a mirar el plan, un negocio en el
 * Inicial con su portal conectado empezaría a recibir 402 en cada pedido, y
 * sus clientes mayoristas dejarían de poder comprarle. Es el mismo criterio
 * que heredarFeaturesEnUso: un cambio comercial nuestro no le corta a nadie
 * lo que ya estaba usando.
 *
 * Se marca a TODO negocio con una credencial viva de ese origen, tenga el plan
 * que tenga: "la conserva aunque su plan no la incluya" vale también para el
 * Pro que mañana baja al Inicial.
 *
 * Es una foto y corre UNA vez. La marca es una fila de platform_settings
 * escrita en la misma transacción que los UPDATE (como los rellenos con
 * `marca`): si algo falla en el medio, no queda marca y el arranque siguiente
 * la vuelve a sacar entera. Una vez hecha, una credencial que emita el equipo
 * después ya no hereda nada: pasa por el plan como corresponde.
 *
 * Agrega a la lista y no la pisa: lo heredado de depósito, reposición o
 * eventos se queda. Y si un negocio todavía tiene featuresHeredadas en NULL
 * (heredarFeaturesEnUso no pudo mirarlo), no se le escribe nada y la foto no
 * se cierra: escribirle la clave lo sacaría de esa otra foto para siempre.
 */
const MARCA_CONEXIONES_PROPIAS = 'herencia:conexionesPropias';

async function heredarConexionesPropias(sequelize) {
  const { PlatformSetting, IntegracionExterna, Business } = require('../models');
  const { FEATURE_POR_ORIGEN } = require('../config/plataformas');

  try {
    if (await PlatformSetting.findByPk(MARCA_CONEXIONES_PROPIAS, { attributes: ['clave'] })) return null;

    const vivas = await IntegracionExterna.findAll({
      where: { activa: true, origen: Object.keys(FEATURE_POR_ORIGEN) },
      attributes: ['businessId', 'origen'],
    });

    // negocio → claves que hereda
    const porNegocio = new Map();
    for (const v of vivas) {
      const clave = FEATURE_POR_ORIGEN[v.origen];
      if (!porNegocio.has(v.businessId)) porNegocio.set(v.businessId, new Set());
      porNegocio.get(v.businessId).add(clave);
    }

    const negocios = porNegocio.size
      ? await Business.findAll({ where: { id: [...porNegocio.keys()] }, attributes: ['id', 'featuresHeredadas'] })
      : [];
    if (negocios.some((n) => n.featuresHeredadas == null)) {
      console.warn('[schema] conexiones propias: hay negocios sin mirar por heredarFeaturesEnUso; se reintenta en el próximo arranque');
      return null;
    }

    const marcados = [];
    await sequelize.transaction(async (transaction) => {
      for (const negocio of negocios) {
        const actuales = String(negocio.featuresHeredadas).split(',').map((x) => x.trim()).filter(Boolean);
        const nuevas = [...porNegocio.get(negocio.id)].filter((c) => !actuales.includes(c));
        if (!nuevas.length) continue;
        await negocio.update({ featuresHeredadas: [...actuales, ...nuevas].join(',') }, { transaction });
        marcados.push({ negocio: negocio.id, claves: nuevas });
      }
      await PlatformSetting.upsert({
        clave: MARCA_CONEXIONES_PROPIAS,
        valor: new Date().toISOString(),
        descripcion: 'Foto hecha: negocios con tienda propia o portal mayorista conectados antes de la puerta de plan',
        actualizadoPor: 'arranque',
      }, { transaction });
    });

    // Los ids y nada más: es para poder decir después a quién se le respetó.
    for (const m of marcados) {
      console.log(`[schema] el negocio ${m.negocio} conserva ${m.claves.join(', ')}: ya tenía la credencial viva`);
    }
    return marcados;
  } catch (err) {
    console.warn(`[schema] No se pudo heredar las conexiones propias: ${sinDatos(err.message, 160)}`);
    return null;
  }
}

/*
 * Les suelta el número de venta a las cotizaciones que lo tenían apartado.
 *
 * Es el reverso de lo que hacía este mismo archivo hasta hace poco. Mientras
 * las cotizaciones se convertían en venta, cada una nacía con un número de
 * venta reservado para no pelearlo el día de la conversión. Las cotizaciones
 * dejaron de convertirse, así que esa reserva pasó a ser un número sacado de
 * la serie que nadie va a usar nunca: un hueco permanente en la numeración,
 * imposible de explicar mirando la lista de ventas.
 *
 * Soltarlo no reescribe ninguna cotización: sigue siendo el mismo presupuesto,
 * con su mismo número COT-. Lo único que cambia es que el número de venta
 * vuelve a la cola.
 *
 * Va en un UPDATE y no en un RELLENO de la tabla de arriba porque no completa
 * una columna nueva: limpia una vieja. Es idempotente —en cuanto no queda
 * ninguna con reserva no escribe nada— y por eso corre en cada arranque.
 */
async function liberarNumeroDeCotizaciones(sequelize) {
  const { Sale } = require('../models');
  const { Op } = require('sequelize');

  try {
    const soltadas = await Sale.update(
      { numeroVenta: null },
      { where: { tipo: 'cotizacion', numeroVenta: { [Op.ne]: null } } },
    );
    const n = Array.isArray(soltadas) ? soltadas[0] : 0;
    if (n) console.log(`[schema] ${n} cotización(es) soltaron el número de venta que tenían apartado`);
  } catch (err) {
    // La columna puede no existir todavía en un primer arranque. El próximo la
    // encuentra, y mientras tanto no hay nada que soltar.
    console.warn(`[schema] no se pudo soltar la reserva de las cotizaciones: ${sinDatos(err.message, 160)}`);
  }
}

/*
 * Crea los índices de INDICES y retira los que reemplazan.
 *
 * Todo lo que falla acá se avisa y sigue: un índice que no se pudo crear no
 * puede impedir que arranque el servidor, pero tampoco puede pasar en silencio
 * — si el único de SKU no está, el sistema queda aceptando duplicados y eso hay
 * que verlo en los logs del deploy.
 */
/*
 * Retira un índice único, sea índice o constraint.
 *
 * Un UNIQUE creado como constraint se apoya en un índice que aparece en
 * showIndex, pero DROP INDEX lo rechaza: hay que soltar la constraint. Cuál de
 * las dos formas tiene cada base depende de cómo se creó en su momento, y en
 * este proyecto conviven las dos. Se prueba la constraint primero y se cae al
 * índice, en vez de adivinar.
 */
async function retirar(sequelize, qi, tabla, nombre) {
  try {
    await sequelize.query(`ALTER TABLE ${qi.quoteIdentifier(tabla)} DROP CONSTRAINT ${qi.quoteIdentifier(nombre)}`);
  } catch {
    await qi.removeIndex(tabla, nombre);
  }
}

/*
 * Saca el único que tenía `mercadolibre_accounts.businessId` (una cuenta por negocio).
 *
 * El nombre depende de cómo se creó la tabla (constraint `..._businessId_key` en Postgres, índice en otras
 * bases), así que se busca por columnas en vez de adivinarlo. Idempotente: sin único sobre businessId solo no
 * hace nada, y no se toca el único de mlUserId (que tiene otra columna).
 */
async function retirarUnicosDeCuentas(sequelize) {
  const qi = sequelize.getQueryInterface();
  try {
    const indices = await qi.showIndex('mercadolibre_accounts');
    for (const i of indices) {
      const campos = (i.fields || []).map((f) => f.attribute || f.name);
      if (i.unique && !i.primary && campos.length === 1 && campos[0] === 'businessId') {
        await retirar(sequelize, qi, 'mercadolibre_accounts', i.name);
        console.log(`[schema] ${i.name} retirado: ahora un negocio puede tener varias cuentas de Mercado Libre`);
      }
    }
  } catch (err) {
    console.warn(`[schema] No se pudo retirar el único de businessId en mercadolibre_accounts: ${sinDatos(err.message, 160)}`);
  }
}

async function asegurarIndices(sequelize, esPostgres) {
  const qi = sequelize.getQueryInterface();

  for (const idx of INDICES) {
    try {
      const existentes = await qi.showIndex(idx.tabla);
      const yaEsta = existentes.some((i) => i.name === idx.nombre);

      if (!yaEsta) {
        if (idx.requiere) {
          const [filas] = await sequelize.query(esPostgres ? idx.requierePg : idx.requiere);
          const faltan = Number(filas?.[0]?.faltan) || 0;
          if (faltan > 0) {
            console.warn(`[schema] ${idx.nombre} todavía no: ${faltan} ${idx.aviso || 'fila(s) sin completar'}. Se reintenta en el próximo arranque.`);
            continue;
          }
        }
        await qi.addIndex(idx.tabla, idx.columnas, { name: idx.nombre, unique: idx.unico, where: idx.where });
        console.log(`[schema] índice ${idx.nombre} creado`);
      }

      /*
       * El viejo se borra sólo después de confirmar que el nuevo está.
       *
       * Al revés quedaría una ventana —corta, pero real— en la que no hay
       * ninguna restricción de unicidad sobre el SKU, y en ese hueco cualquier
       * alta concurrente mete el duplicado que el índice existía para impedir.
       */
      if (idx.reemplaza) {
        const ahora = await qi.showIndex(idx.tabla);
        const nuevoEsta = ahora.some((i) => i.name === idx.nombre);
        const viejoEsta = ahora.some((i) => i.name === idx.reemplaza);
        if (nuevoEsta && viejoEsta) {
          await retirar(sequelize, qi, idx.tabla, idx.reemplaza);
          console.log(`[schema] ${idx.reemplaza} retirado (lo reemplaza ${idx.nombre})`);
        }
      }
    } catch (err) {
      console.warn(`[schema] No se pudo asegurar el índice ${idx.nombre}: ${sinDatos(err.message, 160)}`);
    }
  }
}

/*
 * Datos mínimos para que una función nueva no aparezca vacía.
 *
 * Los medios de pago se crean junto con el negocio, pero los que ya existían
 * antes de esta función se quedarían sin ninguno: entrarían al punto de venta
 * y no tendrían con qué cobrar. Esto les carga los mismos que trae una cuenta
 * nueva, sin ajustes, para que después los editen.
 *
 * Es idempotente: sólo toca negocios que no tienen ninguno cargado.
 */
const MEDIOS_INICIALES = ['Efectivo', 'Débito', 'Crédito', 'Transferencia', 'QR / Billetera'];

async function ensureDatosIniciales() {
  const { Business, PaymentMethod } = require('../models');
  const { sembrarPlanes, iniciarTrial } = require('../services/planService');
  const { Subscription } = require('../models');
  let sembrados = 0;

  // Catálogo comercial. Copia config/planes.js a la tabla si falta; de ahí en
  // más manda la base, para poder retocar precios y topes sin deploy.
  await sembrarPlanes();

  const negocios = await Business.findAll({ attributes: ['id'] });
  for (const negocio of negocios) {
    const tiene = await PaymentMethod.count({ where: { businessId: negocio.id } });
    if (tiene > 0) continue;
    await PaymentMethod.bulkCreate(
      MEDIOS_INICIALES.map((nombre, i) => ({
        businessId: negocio.id, nombre, ajustePct: 0, activo: true, orden: i,
      }))
    );
    sembrados++;
  }

  /*
   * Cuentas anteriores a los planes: se les abre la prueba de 14 días en vez
   * de dejarlas sin suscripción. Sin esto quedarían bloqueadas de golpe por
   * una función que ellas no pidieron.
   */
  for (const negocio of negocios) {
    const tiene = await Subscription.count({ where: { businessId: negocio.id } });
    if (!tiene) await iniciarTrial(negocio.id);
  }

  return sembrados;
}

// Sin coma al final: test-rellenos le agrega claves a esta línea con un replace.
module.exports = {
  ensureColumns, ensureDatosIniciales, COLUMNAS_ESPERADAS, aplicarRellenos, RELLENOS,
  heredarConexionesPropias, MARCA_CONEXIONES_PROPIAS
};
