const { Router } = require('express');
const multer = require('multer');
const { requireAuth, requirePermission, requireAnyPermission, requireOwner } = require('../middleware/auth');
const {
  loginLimiter, passwordResetLimiter, registerLimiter, reporteLimiter, frenoContrasenaDeSesion,
  cotizacionLimiter, subidaFotosLimiter,
} = require('../middleware/rateLimit');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
// El mismo multer, con el tope del logo de la factura (300 KB).
const { recibirLogo } = require('../middleware/subidaLogo');
const { recibirFoto } = require('../middleware/subidaFoto');

const {
  register, login, employeeLogin, logout, me,
  forgotPassword, verifyResetCode, resetPassword, enviarCodigo2FA,
} = require('../controllers/authController');
const { validatePasswordBody } = require('../utils/passwordPolicy');
const productCtrl  = require('../controllers/productController');
const feriaCtrl    = require('../controllers/feriaController');
const colaCtrl     = require('../controllers/colaOnlineController');
const enviosCtrl   = require('../controllers/enviosDelDiaController');
const employeeCtrl = require('../controllers/employeeController');
const saleCtrl     = require('../controllers/saleController');
const invoiceCtrl  = require('../controllers/invoiceController');
const {
  getLocations, createLocation, updateLocation, deleteLocation,
  getRoles, createRole, updateRole, deleteRole,
  getClients, clientePorCuit, createClient, updateClient, deleteClient,
  getDashboard,
} = require('../controllers/otherControllers');
const { lookupCuit } = require('../controllers/arcaController');
const arcaConfigCtrl = require('../controllers/arcaConfigController');
const variantTypeCtrl = require('../controllers/variantTypeController');
const telaCtrl = require('../controllers/telaController');
const fotoCtrl = require('../controllers/fotoController');
const videoCtrl = require('../controllers/videoController');
const skuCtrl = require('../controllers/skuController');
const packCtrl = require('../controllers/packController');
const businessCuitCtrl = require('../controllers/businessCuitController');
const { testSend: whatsappTestSend } = require('../controllers/whatsappTestController');
const mlCtrl = require('../controllers/mercadolibreController');
const mlPostCtrl = require('../controllers/mercadolibrePostventaController');
const metricsCtrl = require('../controllers/metricsController');
const creditCtrl = require('../controllers/creditController');
const paymentCtrl = require('../controllers/paymentMethodController');
const cashCtrl = require('../controllers/cashController');
const depositoCtrl = require('../controllers/depositoController');
const soporteCtrl = require('../controllers/soporteController');
const reposicionCtrl = require('../controllers/reposicionController');
const accountCtrl = require('../controllers/accountController');
const sesionesCtrl = require('../controllers/sesionesController');
const billingCtrl = require('../controllers/billingController');
const { exigirOperativa, requireFeature } = require('../middleware/plan');
const backofficeCtrl = require('../controllers/backofficeController');
const { requirePlatformAdmin } = require('../middleware/backoffice');
const { restringirBackoffice } = require('../middleware/ipAllowlist');
const { frenarSiBloqueado } = require('../services/bloqueoService');
const publicCtrl = require('../controllers/publicController');
const integracionesCtrl = require('../controllers/integracionesController');
const plataformasCtrl = require('../controllers/plataformasController');
const solicitudMayoristaCtrl = require('../controllers/solicitudMayoristaController');
const { requireIntegracion } = require('../middleware/integracion');
const { FEATURES } = require('../config/planes');

const r = Router();

/*
 * Express 4 no entiende de promesas.
 *
 * Si un handler `async` rechaza, Express no lo ve: el rechazo queda sin
 * manejar y Node lo convierte en uncaughtException, que en index.js termina en
 * process.exit(1). O sea que un error asincrónico en UNA ruta dejaba sin
 * sistema a todos los negocios a la vez.
 *
 * No es teórico. `const t = await sequelize.transaction()` está escrito ANTES
 * del try en treinta controladores, y cuando el pool se agota —doce ventas
 * simultáneas alcanzan, con pool de 10— eso lanza fuera de todo catch. Se
 * reprodujo: el proceso se caía con "Operation timeout" y sin stack.
 *
 * Envolver acá, en el registro, cubre las 178 rutas de una y también las que
 * se agreguen después, que es lo que hace que el arreglo no se pierda. Un
 * rechazo pasa a ser un 500 con su log, como cualquier error sincrónico.
 */
const envolver = (fn) => (
  typeof fn === 'function' && fn.constructor.name === 'AsyncFunction'
    ? function envuelto(req, res, next) { return Promise.resolve(fn(req, res, next)).catch(next); }
    : fn
);

for (const metodo of ['get', 'post', 'put', 'patch', 'delete', 'all']) {
  const original = r[metodo].bind(r);
  r[metodo] = (ruta, ...handlers) => original(ruta, ...handlers.map(envolver));
}

// ── Auth ──────────────────────────────────────────────────────────
r.post('/auth/register',              registerLimiter, validatePasswordBody(), register);
r.post('/auth/login',                 loginLimiter, frenarSiBloqueado('business'), login);
/*
 * Pedir el código de segundo factor antes de entrar. Con el limitador de
 * envíos —manda un mail o un WhatsApp real— y con el bloqueo por fuerza bruta,
 * porque valida la contraseña y por lo tanto es un lugar donde probarla.
 */
r.post('/auth/2fa/enviar',            passwordResetLimiter, frenarSiBloqueado('business'), enviarCodigo2FA);
r.post('/auth/employee-login',        loginLimiter, frenarSiBloqueado('employee'), employeeLogin);
r.post('/auth/logout',                logout);
r.get ('/auth/me',                    requireAuth, me);
r.post('/auth/forgot-password',       passwordResetLimiter, frenarSiBloqueado('reset'), forgotPassword);
r.post('/auth/verify-reset-code',     passwordResetLimiter, verifyResetCode);
r.post('/auth/reset-password',        passwordResetLimiter, validatePasswordBody('newPassword'), resetPassword);

// ── Cuenta del dueño ─────────────────────────────────────────────
/*
 * Suscripción a Stocker.
 *
 * El catálogo de planes es público: lo consume la pantalla de precios, y quien
 * está en modo lectura tiene que poder ver a qué plan pasarse.
 *
 * El resto pide requireOwner: un empleado no decide qué plan paga el negocio.
 * Ninguna de estas rutas lleva `exigirOperativa` — sería encerrar al cliente
 * fuera de la única pantalla que le permite volver a operar.
 *
 * El webhook queda sin auth porque lo llama Mercado Pago; se defiende
 * validando la firma y consultando el pago contra la API de MP.
 */
r.get ('/billing/planes',          billingCtrl.getPlanes);
// El catálogo de funciones, para que ninguna pantalla lo escriba a mano.
r.get ('/billing/features',        billingCtrl.getFeatures);
r.post('/billing/webhook/mercadopago', billingCtrl.webhookMercadoPago);
r.get ('/billing/suscripcion',     requireAuth, requireOwner, billingCtrl.getSuscripcion);
r.get ('/billing/pagos',           requireAuth, requireOwner, billingCtrl.getPagos);
r.get ('/billing/cotizacion',      requireAuth, requireOwner, billingCtrl.getCotizacion);
r.post('/billing/checkout',        requireAuth, requireOwner, billingCtrl.crearCheckout);
r.get ('/billing/transferencia',   requireAuth, requireOwner, billingCtrl.getDatosTransferencia);
r.post('/billing/transferencia',   requireAuth, requireOwner, billingCtrl.informarTransferencia);
r.post('/billing/verificar',       requireAuth, requireOwner, billingCtrl.verificarPagos);
r.post('/billing/renovacion',      requireAuth, requireOwner, billingCtrl.cambiarRenovacion);
r.post('/billing/baja',            requireAuth, requireOwner, billingCtrl.solicitarBaja);
r.delete('/billing/baja',          requireAuth, requireOwner, billingCtrl.cancelarBaja);
r.get ('/billing/pagos/:id/recibo', requireAuth, requireOwner, billingCtrl.descargarRecibo);

/*
 * Datos que consume la página pública (contacto, precios, cotización).
 *
 * Abierto a propósito: lo lee un sitio estático sin sesión. Sólo devuelve lo
 * que ya está publicado en la página de precios.
 */
r.get ('/public/landing',          publicCtrl.datosLanding);
// Dónde están los textos legales: el registro los enlaza antes de tener sesión.
r.get ('/public/legales',          publicCtrl.legales);

/*
 * Backoffice de Stocker — administración de la plataforma.
 *
 * Sesión propia (`type: platform`), separada de la de los negocios: un token
 * de dueño no abre estas rutas ni con el id correcto. El login exige segundo
 * factor porque es la única cuenta que ve los datos de todos los clientes.
 */
/*
 * Restricción por IP para TODO el backoffice, incluido el login.
 *
 * Va como un `use` sobre el prefijo y no ruta por ruta: una ruta nueva que
 * alguien olvide anotar quedaría abierta a internet, y ese olvido no se nota
 * hasta que ya pasó algo.
 *
 * Se aplica antes del login a propósito. Si sólo cubriera las rutas con sesión,
 * cualquiera podría seguir probando contraseñas contra el login desde afuera.
 */
r.use('/backoffice', restringirBackoffice);

r.post('/backoffice/login',          loginLimiter, frenarSiBloqueado('platform'), backofficeCtrl.login);
r.post('/backoffice/logout',         backofficeCtrl.logout);
r.post('/backoffice/totp/activar',   loginLimiter, backofficeCtrl.activarTotp);
r.get ('/backoffice/me',             requirePlatformAdmin, backofficeCtrl.yo);
r.get ('/backoffice/resumen',        requirePlatformAdmin, backofficeCtrl.resumen);
r.get ('/backoffice/cuentas',        requirePlatformAdmin, backofficeCtrl.listarCuentas);
r.get ('/backoffice/cuentas/:id',    requirePlatformAdmin, backofficeCtrl.verCuenta);
r.put ('/backoffice/cuentas/:id/suscripcion', requirePlatformAdmin, backofficeCtrl.editarSuscripcion);
r.post('/backoffice/pagos/:id/aprobar',   requirePlatformAdmin, backofficeCtrl.aprobarPago);
r.post('/backoffice/pagos/:id/rechazar',  requirePlatformAdmin, backofficeCtrl.rechazarPago);
r.get ('/backoffice/planes',         requirePlatformAdmin, backofficeCtrl.listarPlanes);
r.get ('/backoffice/planes/catalogo', requirePlatformAdmin, backofficeCtrl.catalogoDeFeatures);
r.put ('/backoffice/planes/:codigo', requirePlatformAdmin, backofficeCtrl.editarPlan);
r.get ('/backoffice/mercadopago',    requirePlatformAdmin, backofficeCtrl.estadoMercadoPago);
r.get ('/backoffice/seguridad',      requirePlatformAdmin, backofficeCtrl.estadoSeguridad);
// Los CUIT esperando que alguien haga el trámite de delegación en AFIP. Ver
// backofficeController.delegacionesArca: el mail avisa cuando aparece uno,
// esta lista es la que no deja que se pierda.
r.get ('/backoffice/arca/delegaciones', requirePlatformAdmin, backofficeCtrl.delegacionesArca);
r.post('/backoffice/arca/delegaciones/sincronizar', requirePlatformAdmin, backofficeCtrl.sincronizarDelegacionesArca);

/*
 * Las credenciales con las que un sistema de afuera le escribe a un negocio.
 * Las emite el equipo de Stocker al conectar el puente, no el cliente.
 */
r.get   ('/backoffice/integraciones',     requirePlatformAdmin, backofficeCtrl.listarIntegraciones);
r.post  ('/backoffice/integraciones',     requirePlatformAdmin, backofficeCtrl.emitirIntegracion);
r.delete('/backoffice/integraciones/:id', requirePlatformAdmin, backofficeCtrl.revocarIntegracion);
/*
 * Los pedidos de cotización de un desarrollo a medida (portal mayorista,
 * tienda propia). El cliente los crea desde Plataformas; acá el equipo los
 * sigue y les cambia el estado.
 */
r.get  ('/backoffice/cotizaciones',     requirePlatformAdmin, plataformasCtrl.listarBackoffice);
r.patch('/backoffice/cotizaciones/:id', requirePlatformAdmin, plataformasCtrl.actualizarBackoffice);
r.get ('/backoffice/ajustes',        requirePlatformAdmin, backofficeCtrl.getAjustes);
r.put ('/backoffice/ajustes',        requirePlatformAdmin, backofficeCtrl.editarAjustes);

// requireOwner en todas (salvo las de sesiones, más abajo): un empleado no
// toca las credenciales del negocio.
// Los cambios de email y contraseña pasan por el limitador de recuperación,
// que ya acota los pedidos que disparan un mail.
r.get ('/account',                   requireAuth, requireOwner, accountCtrl.obtener);
r.put ('/account',                   requireAuth, requireOwner, accountCtrl.actualizar);
r.post('/account/sincronizar-arca',  requireAuth, requireOwner, accountCtrl.sincronizarConArca);
r.post('/account/email/solicitar',   requireAuth, requireOwner, passwordResetLimiter, accountCtrl.solicitarCambioEmail);
r.post('/account/email/confirmar',   requireAuth, requireOwner, accountCtrl.confirmarCambioEmail);
r.post('/account/password/solicitar', requireAuth, requireOwner, passwordResetLimiter, accountCtrl.solicitarCambioPassword);
r.post('/account/password/confirmar', requireAuth, requireOwner, validatePasswordBody('passwordNueva'), accountCtrl.confirmarCambioPassword);

/*
 * Las sesiones de la cuenta: ver cuáles hay abiertas (y las que terminaron en
 * los últimos 30 días), cerrar una, cerrar todas menos ésta.
 *
 * Son las únicas de /account SIN requireOwner: un empleado ve y cierra las
 * suyas, y nada más (el filtro está en sesionesService.listar y en el
 * controlador, siempre por el token). El dueño ve y cierra las de todo el
 * negocio. "Cerrar todas" del dueño sigue siendo el botón de pánico de
 * siempre: dueño y empleados.
 *
 * Las dos que cierran piden la contraseña de quien tiene la sesión, y por eso
 * van con `frenoContrasenaDeSesion`: sin freno, son un oráculo cómodo para
 * adivinarla —una petición por intento, respuesta inmediata—. El freno cuenta
 * por SESIÓN (ver middleware/rateLimit): con `loginLimiter`, un email
 * inventado en el cuerpo abría un contador nuevo en cada pedido, y el dueño y
 * los empleados del mismo local compartían cupo. Los aciertos no cuentan.
 *
 * Viven bajo /account, que está exenta del modo lectura: una cuenta sin pagar
 * tiene que poder echar igual a quien no debería estar adentro.
 */
r.get ('/account/sesiones',            requireAuth, sesionesCtrl.listar);
r.post('/account/sesiones/cerrar',     requireAuth, frenoContrasenaDeSesion, sesionesCtrl.cerrarOtras);
r.post('/account/sesiones/:id/cerrar', requireAuth, frenoContrasenaDeSesion, sesionesCtrl.cerrarUna);

/*
 * Verificación en dos pasos (TOTP).
 *
 * Los cuatro van con `loginLimiter` porque los cuatro comparan un secreto
 * —la contraseña, o un código de seis dígitos—. Seis dígitos son un millón de
 * combinaciones: sin freno, probarlas todas contra un endpoint que contesta al
 * instante es cuestión de horas. Los aciertos no cuentan para el límite, así
 * que activar o desactivar de verdad nunca se acerca al tope.
 */
r.post('/account/2fa/iniciar',    requireAuth, requireOwner, loginLimiter, accountCtrl.iniciar2FA);
r.post('/account/2fa/activar',    requireAuth, requireOwner, loginLimiter, accountCtrl.activar2FA);
r.post('/account/2fa/desactivar', requireAuth, requireOwner, loginLimiter, accountCtrl.desactivar2FA);
r.post('/account/2fa/codigos',    requireAuth, requireOwner, loginLimiter, accountCtrl.regenerarCodigos2FA);

/*
 * Canales del segundo factor: código al mail y al WhatsApp.
 *
 * El de enviar va con `passwordResetLimiter` y no con el del login: cada
 * llamada manda un mail o un WhatsApp de verdad, así que el freno tiene que
 * ser el de los envíos y no el de los intentos.
 */
r.post('/account/2fa/canal/enviar',     requireAuth, requireOwner, passwordResetLimiter, accountCtrl.enviarCodigoCanal2FA);
r.post('/account/2fa/canal/activar',    requireAuth, requireOwner, loginLimiter, accountCtrl.activarCanal2FA);
r.post('/account/2fa/canal/desactivar', requireAuth, requireOwner, loginLimiter, accountCtrl.desactivarCanal2FA);

/*
 * A partir de acá, todo lo que ESCRIBE exige la cuenta al día.
 *
 * Va como un `use` y no repetido ruta por ruta: una ruta nueva que alguien
 * olvide anotar quedaría cobrando gratis, y ese olvido no se nota nunca.
 *
 * Sólo afecta a métodos de escritura y sólo a sesiones ya autenticadas: los
 * GET siguen abiertos aunque la cuenta esté impaga. Es la regla del modo
 * lectura — el cliente nunca pierde el acceso a sus propios datos.
 */
// El candado vive ahora dentro de requireAuth (middleware/auth.js): acá corría
// antes de que existiera req.auth y por eso dejaba pasar todo. La lista de
// rutas exentas está en middleware/plan.js.

/*
 * Feria.
 *
 * Preparar el catálogo de un puesto de feria es trabajo de stock: se eligen
 * productos del catálogo normal y se genera su versión sin variantes. Vender en
 * la feria, en cambio, es el punto de venta de siempre — no hay rutas de venta
 * acá.
 */
/*
 * Depósito, reposición y eventos entran al catálogo de planes.
 *
 * Se cierran sólo los POST. Los GET quedan abiertos a propósito: un negocio
 * que baja de plan tiene que poder seguir MIRANDO la mercadería que cargó y
 * los pedidos que hizo. Cerrarle la lectura sería quitarle sus datos, no una
 * función.
 *
 * Y quien ya venía usando esto antes de que existiera la puerta la conserva:
 * lo resuelve requireFeature contra `featuresHeredadas` (ver ensureColumns).
 */
/*
 * Lista de espera de venta online.
 *
 * Todo pedido de una plataforma pasa por acá antes de tocar el inventario. El
 * permiso es de ventas porque eso es lo que se está registrando; el de stock no
 * alcanzaría, y el de stock solo tampoco: quien integra necesita poder vender.
 */
/*
 * ── Integraciones: sistemas de afuera que escriben acá ────────────
 *
 * Hoy es ISUWAYA, el portal de pedidos mayoristas. Entra con una credencial de
 * máquina y NO con una sesión: la de una persona se corta a los 30 minutos, se
 * revoca al cambiar la contraseña del dueño y con doble factor no se renueva
 * sola. El negocio sale de la credencial y nunca del cuerpo del pedido, que es
 * la misma regla que ya vale para Mercado Libre.
 *
 * Lo que entra por acá no crea ninguna venta: deja una solicitud esperando que
 * una persona la mire. Por eso esta ruta no puede tocar stock ni plata.
 */
r.post('/integraciones/isuwaya/pedidos', requireIntegracion('isuwaya'), integracionesCtrl.recibirPedido);
/* Lo que pasó con esos pedidos, y la lista de precios: las dos las pregunta el portal. */
r.get('/integraciones/isuwaya/pedidos/resoluciones', requireIntegracion('isuwaya'), integracionesCtrl.resolucionesDePedidos);
r.get('/integraciones/isuwaya/precios',              requireIntegracion('isuwaya'), integracionesCtrl.preciosPorSku);
/*
 * El catálogo (el mismo que lee la tienda) para que el portal se arme solo desde
 * acá, y el stock de un local para mirar al revisar un pedido: el portal elige
 * de qué local, o ninguno.
 */
r.get('/integraciones/isuwaya/catalogo',             requireIntegracion('isuwaya'), integracionesCtrl.catalogoTienda);
r.get('/integraciones/isuwaya/locales',              requireIntegracion('isuwaya'), integracionesCtrl.localesPortal);
r.get('/integraciones/isuwaya/stock',                requireIntegracion('isuwaya'), integracionesCtrl.stockPortal);
r.get('/integraciones/isuwaya/pausados',             requireIntegracion('isuwaya'), integracionesCtrl.pausadosPortal);

/*
 * ── La tienda minorista ───────────────────────────────────────────
 *
 * Un canal online más: pregunta catálogo y stock, y sus pedidos entran por la
 * misma cola que Mercado Libre y Jumpseller. Que el que aparta mercadería sea
 * uno solo es lo que impide que dos canales vendan la última unidad.
 */
r.get ('/integraciones/tienda/catalogo', requireIntegracion('tienda'), integracionesCtrl.catalogoTienda);
r.get ('/integraciones/tienda/stock',    requireIntegracion('tienda'), integracionesCtrl.stockTienda);
r.post('/integraciones/tienda/pedidos',  requireIntegracion('tienda'), integracionesCtrl.pedidoDeTienda);
/*
 * Esta va ANTES de cualquier /pedidos/:algo: si algún día se agrega un
 * GET /pedidos/:numero, "resoluciones" entraría por ahí como si fuera un número
 * de pedido y devolvería 404 para siempre.
 */
r.get ('/integraciones/tienda/pedidos/resoluciones', requireIntegracion('tienda'), integracionesCtrl.resolucionesDeTienda);
r.post('/integraciones/tienda/pedidos/:pedidoExterno/cancelar', requireIntegracion('tienda'), integracionesCtrl.cancelarPedidoDeTienda);
r.post('/integraciones/tienda/pedidos/:pedidoExterno/envio',    requireIntegracion('tienda'), integracionesCtrl.envioDeTienda);
r.post('/integraciones/tienda/cobros',   requireIntegracion('tienda'), integracionesCtrl.cobroDeTienda);

/*
 * ── El asistente con IA ───────────────────────────────────────────
 *
 * Busca productos como los escribe una persona, reconoce al cliente y deja
 * pedidos en la bandeja de mayoristas, igual que el portal: una persona los
 * acepta o los rechaza. El stock por SKU es el mismo que ve la tienda.
 */
r.get ('/integraciones/asistente/negocio',   requireIntegracion('asistente'), integracionesCtrl.negocioAsistente);
r.get ('/integraciones/asistente/productos', requireIntegracion('asistente'), integracionesCtrl.productosAsistente);
r.get ('/integraciones/asistente/stock',     requireIntegracion('asistente'), integracionesCtrl.stockTienda);
r.get ('/integraciones/asistente/clientes',  requireIntegracion('asistente'), integracionesCtrl.clientesAsistente);
r.post('/integraciones/asistente/pedidos',   requireIntegracion('asistente'), integracionesCtrl.recibirPedido);

/*
 * ── La bandeja de pedidos mayoristas ──────────────────────────────
 *
 * Aceptar crea una venta, así que pide el permiso de ventas: es exactamente lo
 * que se está haciendo. Rechazar pide el mismo, porque del otro lado hay un
 * cliente esperando y la decisión es comercial, no de depósito.
 */
r.get ('/solicitudes-mayoristas',     requireAuth, requireAnyPermission(['ventas', 'stock'], 'ver'), solicitudMayoristaCtrl.getSolicitudes);
r.get ('/solicitudes-mayoristas/:id', requireAuth, requireAnyPermission(['ventas', 'stock'], 'ver'), solicitudMayoristaCtrl.getSolicitud);
r.post('/solicitudes-mayoristas/:id/aceptar',  requireAuth, requirePermission('ventas', 'editar'), solicitudMayoristaCtrl.postAceptar);
r.post('/solicitudes-mayoristas/:id/rechazar', requireAuth, requirePermission('ventas', 'editar'), solicitudMayoristaCtrl.postRechazar);

/*
 * ── Plataformas ───────────────────────────────────────────────────
 *
 * El estado lo ve quien entra a la sección: integraciones (Mercado Libre,
 * Jumpseller, tienda propia) o ventas (la bandeja de pedidos mayoristas vive
 * ahí). No trae ningún token: ver plataformasService.
 *
 * Pedir una cotización es contratar trabajo en nombre del negocio: el dueño,
 * o un cargo con integraciones en edición (decisión del dueño). Está exenta
 * del modo lectura (middleware/plan.js EXENTAS): una cuenta vencida tiene que
 * poder pedir, y perder ese pedido por un 402 sería perder un cliente.
 */
r.get ('/plataformas',              requireAuth, requireAnyPermission(['integraciones', 'ventas'], 'ver'), plataformasCtrl.estado);
r.get ('/plataformas/cotizaciones', requireAuth, requireAnyPermission(['integraciones', 'ventas'], 'ver'), plataformasCtrl.listarCotizaciones);
r.post('/plataformas/cotizaciones', requireAuth, requirePermission('integraciones', 'editar'), cotizacionLimiter, plataformasCtrl.crearCotizacion);

/*
 * Las credenciales del negocio, para el dueño: verlas (sin el token) y cortar
 * una si hace falta. EMITIR no: las emite el equipo de Stocker desde el
 * backoffice (decisión del dueño). Había un POST para que el dueño se las
 * emitiera solo, sin pantalla que lo usara; con eso cualquier dueño podía
 * conectar una página a su negocio sin que el equipo se enterara.
 */
r.get   ('/integraciones',     requireAuth, requireOwner, integracionesCtrl.listar);
r.delete('/integraciones/:id', requireAuth, requireOwner, integracionesCtrl.revocar);

r.post('/online/pedidos',   requireAuth, requirePermission('ventas', 'editar'), colaCtrl.postPedido);
r.get ('/online/pedidos',   requireAuth, requireAnyPermission(['ventas', 'stock'], 'ver'), colaCtrl.getPedidos);
/*
 * ── Envíos del Día ────────────────────────────────────────────────
 *
 * La jornada del depósito: qué sale hoy, qué hay que bajar del estante y el
 * despacho, que es donde la reserva se convierte en egreso.
 *
 * Ver es permiso de stock o de ventas —quien arma paquetes suele tener uno de
 * los dos—. Despachar exige EDITAR stock: es lo único acá que mueve
 * inventario, y mueve el de verdad.
 */
r.get ('/envios/del-dia',       requireAuth, requireAnyPermission(['stock', 'ventas'], 'ver'), enviosCtrl.getDelDia);
r.get ('/envios/del-dia/pdf',   requireAuth, requireAnyPermission(['stock', 'ventas'], 'ver'), enviosCtrl.getPdf);
/*
 * Las etiquetas de despacho de ML. Van antes de `/envios/:id/...` para que
 * "etiquetas" no caiga adentro de :id, que es lo primero que matchea.
 */
r.get ('/envios/etiquetas',     requireAuth, requireAnyPermission(['stock', 'ventas'], 'ver'), enviosCtrl.getEtiquetas);
/*
 * Reconciliar con Mercado Libre. Con el MISMO permiso que ver la jornada, a
 * propósito: la pantalla lo pide sola al abrirse, y con un permiso más alto un
 * empleado que puede ver Envíos se comería un 403 —y el cartel de permisos—
 * cada vez que entra. Leer el estado de ML no cambia nada que ese empleado no
 * pudiera ver.
 */
r.post('/envios/sincronizar',      requireAuth, requireAnyPermission(['stock', 'ventas'], 'ver'), enviosCtrl.postSincronizar);
r.post('/envios/despachar-varios', requireAuth, requirePermission('stock', 'editar'), enviosCtrl.postDespacharVarios);
r.post('/envios/:id/despachar', requireAuth, requirePermission('stock', 'editar'), enviosCtrl.postDespachar);
r.post('/envios/:id/faltante',  requireAuth, requirePermission('stock', 'editar'), enviosCtrl.postFaltante);

r.post('/online/procesar',  requireAuth, requirePermission('ventas', 'editar'), colaCtrl.postProcesar);
/*
 * Reintenta las líneas de un pedido cuyo SKU no existía cuando entró.
 *
 * Aparta mercadería, así que pide permiso de editar ventas como el resto de la
 * cola: no es una consulta.
 */
r.post('/online/pedidos/:id/reprocesar', requireAuth, requirePermission('ventas', 'editar'), colaCtrl.postReprocesar);

r.get ('/feria/candidatos', requireAuth, requirePermission('stock', 'ver'),    feriaCtrl.getCandidatos);
r.get ('/feria/productos',  requireAuth, requireAnyPermission(['stock', 'ventas'], 'ver'), feriaCtrl.getProductos);
// La lista de precios del puesto, en PDF. Es un informe: alcanza con poder ver.
r.get ('/feria/lista-precios', requireAuth, requireAnyPermission(['stock', 'ventas'], 'ver'), feriaCtrl.getListaPrecios);
r.post('/feria/generar',    requireAuth, requirePermission('stock', 'editar'), requireFeature(FEATURES.EVENTOS), feriaCtrl.postGenerar);
// Un producto de evento cargado a mano, sin original en el catálogo.
r.post('/feria/productos',  requireAuth, requirePermission('stock', 'editar'), requireFeature(FEATURES.EVENTOS), feriaCtrl.postManual);
r.post('/feria/precios',    requireAuth, requirePermission('stock', 'editar'), requireFeature(FEATURES.EVENTOS), feriaCtrl.postPrecios);

// ── Locations ─────────────────────────────────────────────────────
// El listado queda con requireAuth solo: lo necesitan casi todas las pantallas
// (venta, POS, stock, movimientos) y sólo devuelve nombres de sucursal del
// propio negocio. Escribir sí exige permiso de empleados.
r.get   ('/locations',     requireAuth, getLocations);
r.post  ('/locations',     requireAuth, requirePermission('empleados','editar'), createLocation);
r.put   ('/locations/:id', requireAuth, requirePermission('empleados','editar'), updateLocation);
r.delete('/locations/:id', requireAuth, requirePermission('empleados','editar'), deleteLocation);

// ── Roles / Cargos ────────────────────────────────────────────────
r.get   ('/roles',     requireAuth, requirePermission('empleados','ver'),    getRoles);
r.post  ('/roles',     requireAuth, requirePermission('empleados','editar'), createRole);
r.put   ('/roles/:id', requireAuth, requirePermission('empleados','editar'), updateRole);
r.delete('/roles/:id', requireAuth, requirePermission('empleados','editar'), deleteRole);

// ── Employees ─────────────────────────────────────────────────────
r.get   ('/employees',              requireAuth, requirePermission('empleados','ver'),    employeeCtrl.getEmployees);
r.get   ('/employees/:id',          requireAuth, requirePermission('empleados','ver'),    employeeCtrl.getEmployee);
r.get   ('/employees/:id/sessions', requireAuth, requirePermission('empleados','ver'),    employeeCtrl.getSessions);
/*
 * El empleado entra al sistema con esta contraseña, así que pasa por la misma
 * política que la del dueño. Antes no pasaba por ninguna: `123` se aceptaba, y
 * sin contraseña se creaba una cuenta que no podía entrar y nadie avisaba.
 */
r.post  ('/employees',              requireAuth, requirePermission('empleados','editar'), validatePasswordBody('password', {
  mensajeFalta: 'Poné una contraseña: es con la que el empleado va a entrar al sistema.',
}), employeeCtrl.createEmployee);
r.put   ('/employees/:id',          requireAuth, requirePermission('empleados','editar'), validatePasswordBody('password', { opcional: true }), employeeCtrl.updateEmployee);
r.patch ('/employees/:id/toggle',   requireAuth, requirePermission('empleados','editar'), employeeCtrl.toggleActive);
// Levantar el bloqueo por intentos fallidos: sólo el dueño. Es una decisión de
// seguridad —si fue un ataque o alguien que se equivocó de tecla—, y no algo
// que se delegue con el módulo de empleados.
r.post  ('/employees/:id/desbloquear', requireAuth, requireOwner, employeeCtrl.desbloquear);
r.delete('/employees/:id',          requireAuth, requirePermission('empleados','editar'), employeeCtrl.deleteEmployee);

// ── Clients ───────────────────────────────────────────────────────
/*
 * Cuentas corrientes. Va antes de '/clients/:id' — si no, Express toma
 * "cuentas" como un id y la ruta nunca se alcanza.
 *
 * Consultar y cobrar entra con permiso de clientes: es tarea de mostrador.
 * Fijar el límite exige permiso de pagos, porque decidir a quién se le fía y
 * por cuánto es una decisión de plata, no de carga de datos.
 */
r.get   ('/clients/cuentas',       requireAuth, requirePermission('clientes','ver'),    creditCtrl.getCuentas);
r.get   ('/clients/:id/cuenta',    requireAuth, requirePermission('clientes','ver'),    creditCtrl.getCuenta);
r.put   ('/clients/:id/cuenta',    requireAuth, requirePermission('pagos','editar'),    requireFeature(FEATURES.CUENTAS_CORRIENTES), creditCtrl.updateCuentaConfig);
r.post  ('/clients/:id/cuenta/pagos', requireAuth, requirePermission('clientes','editar'), requireFeature(FEATURES.CUENTAS_CORRIENTES), creditCtrl.registrarPago);

/*
 * Va ANTES de '/clients/:id' por la misma razón que '/clients/cuentas': si no,
 * Express toma "por-cuit" como si fuera un id.
 */
r.get   ('/clients/por-cuit', requireAuth, requirePermission('clientes','ver'), clientePorCuit);
r.get   ('/clients',     requireAuth, requirePermission('clientes','ver'),    getClients);
r.post  ('/clients',     requireAuth, requirePermission('clientes','editar'), createClient);
r.put   ('/clients/:id', requireAuth, requirePermission('clientes','editar'), updateClient);
r.delete('/clients/:id', requireAuth, requirePermission('clientes','editar'), deleteClient);

// ── ARCA / CUIT lookup ───────────────────────────────────────────
// Lo consumen la pantalla de clientes y la de CUITs del negocio.
r.get('/arca/cuit/:cuit', requireAuth, requireAnyPermission(['clientes', 'facturacion']), lookupCuit);

// ── ARCA / config por CUIT del negocio ───────────────────────────
r.get ('/arca/status',                  requireAuth, requirePermission('facturacion','ver'), arcaConfigCtrl.status);
/*
 * Los pedidos de CAE que quedaron sin resolver.
 *
 * Es lo único del circuito que una máquina no puede cerrar sola: cuando no se
 * pudo averiguar si AFIP autorizó un comprobante, reintentar a ciegas es
 * exactamente cómo se duplica una factura. Lo mira una persona.
 */
r.get ('/arca/intentos',                requireAuth, requirePermission('facturacion','ver'),    arcaConfigCtrl.intentosPendientes);
r.post('/arca/intentos/:id/resolver',   requireAuth, requirePermission('facturacion','editar'), arcaConfigCtrl.resolverIntentoPendiente);
// Expone CUIT de Stocker y rutas de certificados: sólo el dueño.
r.get ('/arca/debug',                   requireAuth, requireOwner, arcaConfigCtrl.debug);
r.get ('/arca/cuits/:cuitId/config',    requireAuth, requirePermission('facturacion','ver'), arcaConfigCtrl.getConfig);
r.put ('/arca/cuits/:cuitId/config',    requireAuth, requirePermission('facturacion','editar'), arcaConfigCtrl.saveConfig);
r.post('/arca/cuits/:cuitId/verify',    requireAuth, requirePermission('facturacion','editar'), arcaConfigCtrl.verifyDelegation);

// ── MercadoLibre (sincronización de stock por SKU) ───────────────
// El callback es público: ML redirige al usuario ahí sin nuestro JWT,
// el negocio se identifica por el parámetro `state`.
r.get   ('/mercadolibre/callback',    mlCtrl.callback);
/*
 * Las notificaciones de Mercado Libre. Sin sesión: las manda ML.
 *
 * Lleva el mismo limitador que el resto de lo público. ML no firma las
 * notificaciones, así que cualquiera que sepa la URL puede golpearla; lo que
 * la protege es que sólo se toma el id del recurso y los datos se leen de la
 * API con nuestro token. Ver mercadolibrePedidosService.
 */
r.post  ('/mercadolibre/notificaciones', mlCtrl.notificacion);
r.get   ('/mercadolibre/status',      requireAuth, requirePermission('integraciones','ver'),    mlCtrl.status);
r.get   ('/mercadolibre/auth-url',    requireAuth, requirePermission('integraciones','editar'), requireFeature(FEATURES.ECOMMERCE), mlCtrl.authUrl);
r.delete('/mercadolibre/disconnect',  requireAuth, requirePermission('integraciones','editar'), mlCtrl.disconnect);
// Varias cuentas de ML por negocio. Las rutas que operan sobre una cuenta aceptan `?cuentaId=` (por defecto, la principal).
r.get   ('/mercadolibre/cuentas',     requireAuth, requirePermission('integraciones','ver'),    mlCtrl.listarCuentas);
r.patch ('/mercadolibre/cuentas/:id', requireAuth, requirePermission('integraciones','editar'), mlCtrl.actualizarCuenta);
// La liquidación de una cuenta de revendedor (lo despachado × precio mayorista). Sólo reporte, no carga ventas.
r.get   ('/mercadolibre/cuentas/:id/liquidacion', requireAuth, requirePermission('integraciones','editar'), mlCtrl.liquidacion);
// Lo que una cuenta puede vender (disponible − margen − colchón) con su precio mayorista; es el stock que ve el revendedor.
r.get   ('/mercadolibre/stock',       requireAuth, requirePermission('integraciones','ver'),    mlCtrl.stockDeLaCuenta);
r.delete('/mercadolibre/cuentas/:id', requireAuth, requirePermission('integraciones','editar'), mlCtrl.disconnect);
// En qué cuentas se publica un producto (hasta 3; sin asignar, sólo la principal).
r.get   ('/mercadolibre/productos/cuentas', requireAuth, requirePermission('integraciones','ver'),    mlCtrl.productosPorCuenta);
r.put   ('/mercadolibre/productos/cuentas', requireAuth, requirePermission('integraciones','editar'), requireFeature(FEATURES.ECOMMERCE), mlCtrl.guardarProductosPorCuenta);
r.put   ('/mercadolibre/pausas',      requireAuth, requirePermission('integraciones','editar'), requireFeature(FEATURES.ECOMMERCE), mlCtrl.pausar);
r.get   ('/mercadolibre/productos/:id/cuentas', requireAuth, requirePermission('integraciones','ver'),    mlCtrl.productoCuentas);
r.put   ('/mercadolibre/productos/:id/cuentas', requireAuth, requirePermission('integraciones','editar'), mlCtrl.guardarProductoCuentas);
r.get   ('/mercadolibre/preview',     requireAuth, requirePermission('integraciones','ver'),    mlCtrl.preview);
r.get   ('/mercadolibre/cobertura',   requireAuth, requirePermission('integraciones','ver'),    mlCtrl.cobertura);
r.post  ('/mercadolibre/republicar',  requireAuth, requirePermission('integraciones','editar'), requireFeature(FEATURES.ECOMMERCE), mlCtrl.republicar);
r.post  ('/mercadolibre/reactivar',   requireAuth, requirePermission('integraciones','editar'), requireFeature(FEATURES.ECOMMERCE), mlCtrl.reactivar);
// Qué locales abastecen las ventas online. Se configura desde acá además de
// Empleados → Locales: es donde se lo mira cuando el número publicado no cierra.
/*
 * Traer las ventas anteriores a que se configuraran las notificaciones.
 *
 * Aparta stock, así que pide permiso de editar y la feature de ecommerce, igual
 * que sincronizar. Ver mercadolibrePedidosService.importarPedidos.
 */
r.post  ('/mercadolibre/importar-pedidos', requireAuth, requirePermission('integraciones','editar'), requireFeature(FEATURES.ECOMMERCE), mlCtrl.importarPedidos);
r.get   ('/mercadolibre/importar-pedidos/estado', requireAuth, requirePermission('integraciones','ver'), mlCtrl.importarEstado);
r.get   ('/mercadolibre/locales',     requireAuth, requirePermission('integraciones','ver'),    mlCtrl.getLocales);
r.put   ('/mercadolibre/locales',     requireAuth, requirePermission('integraciones','editar'), mlCtrl.setLocales);
r.post  ('/mercadolibre/sync',        requireAuth, requirePermission('integraciones','editar'), requireFeature(FEATURES.ECOMMERCE), mlCtrl.sync);
r.get   ('/mercadolibre/links',       requireAuth, requirePermission('integraciones','ver'),    mlCtrl.listLinks);
/*
 * Publicar productos de Stocker en Mercado Libre, en tanda. Crea publicaciones
 * activas, así que va con editar y la feature de ecommerce, igual que sincronizar.
 * Los parámetros (multiplicador, packing) son márgenes del negocio: tampoco se
 * leen con sólo ver. Ver mercadolibrePublicarService.
 */
const permisoPublicar = [requireAuth, requirePermission('integraciones','editar'), requireFeature(FEATURES.ECOMMERCE)];
r.get   ('/mercadolibre/publicar/parametros',   ...permisoPublicar, mlCtrl.publicarParametros);
r.put   ('/mercadolibre/publicar/parametros',   ...permisoPublicar, mlCtrl.publicarGuardarParametros);
r.post  ('/mercadolibre/publicar/vista-previa', ...permisoPublicar, mlCtrl.publicarVistaPrevia);
r.get   ('/mercadolibre/publicar/categorias',   ...permisoPublicar, mlCtrl.publicarCategorias);
r.get   ('/mercadolibre/publicar/categorias/:categoriaId', ...permisoPublicar, mlCtrl.publicarCategoria);
r.get   ('/mercadolibre/publicar/ficha/:skuAgrupador', ...permisoPublicar, mlCtrl.publicarFicha);
r.put   ('/mercadolibre/publicar/ficha/:skuAgrupador', ...permisoPublicar, mlCtrl.publicarGuardarFicha);
r.get   ('/mercadolibre/publicar/medidas',      ...permisoPublicar, mlCtrl.publicarMedidas);
r.post  ('/mercadolibre/publicar/validar',      ...permisoPublicar, mlCtrl.publicarValidar);
r.post  ('/mercadolibre/publicar/descuento',    ...permisoPublicar, mlCtrl.publicarDescuento);
r.post  ('/mercadolibre/publicar/unificar-colores', ...permisoPublicar, mlCtrl.publicarUnificarColores);
r.post  ('/mercadolibre/publicar/fotos',        ...permisoPublicar, mlCtrl.publicarFotos);
r.get   ('/mercadolibre/publicar/fotos/estado', ...permisoPublicar, mlCtrl.publicarFotosEstado);
r.post  ('/mercadolibre/publicar/guias',        ...permisoPublicar, mlCtrl.publicarGuias);
r.get   ('/mercadolibre/publicar/guias/estado', ...permisoPublicar, mlCtrl.publicarGuiasEstado);
r.post  ('/mercadolibre/publicar',              ...permisoPublicar, mlCtrl.publicarTanda);
r.get   ('/mercadolibre/publicar/estado',       ...permisoPublicar, mlCtrl.publicarEstado);
// "Mis publicaciones" y la calculadora de precios (mercadolibreAdminService): mismo permiso que publicar.
r.get   ('/mercadolibre/admin/publicaciones',          ...permisoPublicar, mlCtrl.adminListar);
r.get   ('/mercadolibre/admin/descripcion/:itemId',    ...permisoPublicar, mlCtrl.adminDescripcion);
r.put   ('/mercadolibre/admin/descripcion',            ...permisoPublicar, mlCtrl.adminGuardarDescripcion);
r.put   ('/mercadolibre/admin/nombre',                 ...permisoPublicar, mlCtrl.adminNombre);
r.post  ('/mercadolibre/admin/estado',                 ...permisoPublicar, mlCtrl.adminEstado);
r.post  ('/mercadolibre/admin/vinculo',                 ...permisoPublicar, mlCtrl.adminVincular);
r.delete('/mercadolibre/admin/vinculo',                 ...permisoPublicar, mlCtrl.adminDesvincular);
r.post  ('/mercadolibre/admin/unificar-colores',       ...permisoPublicar, mlCtrl.adminColores);
r.post  ('/mercadolibre/admin/calcular',               ...permisoPublicar, mlCtrl.adminCalcular);
r.post  ('/mercadolibre/admin/precios/vista-previa',   ...permisoPublicar, mlCtrl.adminPreciosVista);
r.post  ('/mercadolibre/admin/precios/aplicar',        ...permisoPublicar, mlCtrl.adminPreciosAplicar);
r.get   ('/mercadolibre/admin/precios/estado',         ...permisoPublicar, mlCtrl.adminPreciosEstado);

r.post  ('/mercadolibre/links',       requireAuth, requirePermission('integraciones','editar'), requireFeature(FEATURES.ECOMMERCE), mlCtrl.upsertLink);
r.delete('/mercadolibre/links/:id',   requireAuth, requirePermission('integraciones','editar'), mlCtrl.deleteLink);

/*
 * Posventa: lo que escribe el comprador y lo que reclama.
 *
 * Leer va con permiso de ver integraciones; marcar leído y anotar el
 * seguimiento de un reclamo cambian estado, así que piden editar.
 *
 * `/postventa/sincronizar` pega contra la API de ML, así que además exige el
 * plan con e-commerce, igual que el resto de lo que consume la integración.
 */
r.get   ('/mercadolibre/mensajes',              requireAuth, requirePermission('integraciones','ver'),    mlPostCtrl.listarMensajes);
r.post  ('/mercadolibre/mensajes/:packId/leido', requireAuth, requirePermission('integraciones','editar'), mlPostCtrl.marcarLeida);
r.get   ('/mercadolibre/reclamos',              requireAuth, requirePermission('integraciones','ver'),    mlPostCtrl.listarReclamos);
r.patch ('/mercadolibre/reclamos/:id',          requireAuth, requirePermission('integraciones','editar'), mlPostCtrl.seguirReclamo);
r.post  ('/mercadolibre/postventa/sincronizar', requireAuth, requirePermission('integraciones','editar'), requireFeature(FEATURES.ECOMMERCE), mlPostCtrl.sincronizar);

// ── Variant types (variantes maestras del negocio) ───────────────
r.get   ('/variant-types',      requireAuth, requirePermission('stock','ver'),    variantTypeCtrl.list);
// Las categorías y géneros que se eligen al cargar un producto.
r.get   ('/catalogo/listas',    requireAuth, requirePermission('stock','ver'),    variantTypeCtrl.listas);
r.put   ('/catalogo/listas',    requireAuth, requirePermission('stock','editar'), variantTypeCtrl.guardarListas);
r.post  ('/variant-types',      requireAuth, requirePermission('stock','editar'), variantTypeCtrl.create);
r.put   ('/variant-types/:id',  requireAuth, requirePermission('stock','editar'), variantTypeCtrl.update);
r.delete('/variant-types/:id',  requireAuth, requirePermission('stock','editar'), variantTypeCtrl.remove);
// Catálogo de telas: no se borran, se desactivan (PUT activo:false).
r.get   ('/telas',              requireAuth, requirePermission('stock','ver'),    telaCtrl.list);
r.post  ('/telas',              requireAuth, requirePermission('stock','editar'), telaCtrl.create);
r.put   ('/telas/:id',          requireAuth, requirePermission('stock','editar'), telaCtrl.update);

// ── WhatsApp test (debug) ─────────────────────────────────────────
// Manda mensajes reales con las credenciales de Meta compartidas por toda la
// plataforma: `requireOwner` sólo saca a los empleados, pero cualquier dueño
// de cualquier negocio de Stocker seguía pudiendo mandarle un WhatsApp a
// cualquier número (riesgo de spam/abuso con la identidad del número
// compartido) y ver un preview del token en la respuesta. Ver informe QA F-03:
// ahora sólo existe fuera de producción, para debug de quien lo despliega.
if (process.env.NODE_ENV !== 'production') {
  r.post('/whatsapp/test', requireAuth, requireOwner, whatsappTestSend);
  r.get ('/whatsapp/test', requireAuth, requireOwner, whatsappTestSend);
}

// ── Business CUITs (multi-CUIT para facturación) ─────────────────
// Lo lee la pantalla de CUITs y también el detalle de venta.
r.get   ('/business-cuits',     requireAuth, requireAnyPermission(['facturacion', 'ventas']), businessCuitCtrl.list);
r.post  ('/business-cuits',     requireAuth, requirePermission('facturacion','editar'), businessCuitCtrl.create);
r.put   ('/business-cuits/:id', requireAuth, requirePermission('facturacion','editar'), businessCuitCtrl.update);
r.delete('/business-cuits/:id', requireAuth, requirePermission('facturacion','editar'), businessCuitCtrl.remove);
/*
 * El logo de la factura de cada CUIT. Subirlo y quitarlo, con el mismo permiso
 * que editar el CUIT (el de la pantalla); verlo, con el de ver facturación.
 * La subida pasa por su propio multer, con tope de 300 KB: ver subidaLogo.
 */
r.get   ('/business-cuits/:id/logo', requireAuth, requirePermission('facturacion','ver'),    businessCuitCtrl.verLogo);
r.put   ('/business-cuits/:id/logo', requireAuth, requirePermission('facturacion','editar'), recibirLogo, businessCuitCtrl.subirLogo);
r.delete('/business-cuits/:id/logo', requireAuth, requirePermission('facturacion','editar'), businessCuitCtrl.quitarLogo);

// ── Products ──────────────────────────────────────────────────────
r.get   ('/products',                                     requireAuth, requirePermission('stock','ver'),    productCtrl.getProducts);
r.get   ('/products/export',                              requireAuth, requirePermission('stock','ver'),    productCtrl.exportProducts);
r.get   ('/products/catalogo',                            requireAuth, requirePermission('stock','ver'),    productCtrl.exportCatalogo);
r.post  ('/products/import',    requireAuth, requirePermission('stock','editar'), requireFeature(FEATURES.IMPORTACION_MASIVA), upload.single('file'),    productCtrl.importProducts);
r.get   ('/products/sku/:skuV', requireAuth, requirePermission('stock','ver'),    productCtrl.getProductPadreBySkuVariante);
// Antes de /products/:id para que no los capture.
r.get   ('/products/precios-historial',                    requireAuth, requirePermission('stock','ver'),    productCtrl.preciosHistorial);
r.get   ('/products/precios-historial/:id',                requireAuth, requirePermission('stock','ver'),    productCtrl.preciosHistorialDetalle);
// Buscador de variantes para el alta de ventas. Vale con ver stock o ver
// ventas: quien vende necesita encontrar la prenda aunque no tenga el módulo
// de stock, y es sólo consulta.
r.get   ('/products/buscar-variantes',                    requireAuth, requireAnyPermission(['stock','ventas'],'ver'), productCtrl.buscarVariantes);
// Escaneo con lector de barras — antes de /products/:id para que no lo capture
r.post  ('/products/scan/lote',                          requireAuth, requireAnyPermission(['stock','ventas'],'ver'), productCtrl.scanLote);
r.get   ('/products/scan/:codigo',                        requireAuth, requirePermission('stock','ver'),    productCtrl.scanLookup);
r.post  ('/products/scan/stock',                          requireAuth, requirePermission('stock','editar'), productCtrl.scanAdjustStock);
// Fotos de producto cargadas en Stocker (el resumen, antes de /products/:id). Cargarlas pide Mercado Libre o la tienda propia:
// sólo sirven para publicar, y cada una son unos 2 MB de la base. Borrar y ver quedan libres.
const FOTOS_FEATURES = [FEATURES.ECOMMERCE, FEATURES.TIENDA_PROPIA];
r.get   ('/products/fotos/resumen',                        requireAuth, requirePermission('stock','ver'),    fotoCtrl.resumen);
r.get   ('/products/:id/fotos',                            requireAuth, requirePermission('stock','ver'),    fotoCtrl.listar);
r.post  ('/products/:id/fotos',                            requireAuth, requirePermission('stock','editar'), requireFeature(FOTOS_FEATURES), subidaFotosLimiter, recibirFoto, fotoCtrl.subir);
r.put   ('/products/:id/fotos/orden',                      requireAuth, requirePermission('stock','editar'), requireFeature(FOTOS_FEATURES), fotoCtrl.ordenar);
r.patch ('/products/:id/fotos/:fotoId',                    requireAuth, requirePermission('stock','editar'), requireFeature(FOTOS_FEATURES), fotoCtrl.cambiar);
r.delete('/products/:id/fotos/:fotoId',                    requireAuth, requirePermission('stock','editar'), fotoCtrl.borrar);
r.get   ('/products/:id/video',                             requireAuth, requirePermission('stock','ver'),    videoCtrl.ver);
r.post  ('/products/:id/video',                             requireAuth, requirePermission('stock','editar'), subidaFotosLimiter, videoCtrl.recibirVideo, videoCtrl.subir);
r.delete('/products/:id/video',                             requireAuth, requirePermission('stock','editar'), videoCtrl.borrar);
r.post  ('/products/:id/video/mercadolibre',                requireAuth, requirePermission('integraciones','editar'), subidaFotosLimiter, videoCtrl.enviarAMl);
r.get   ('/products/:id',                                 requireAuth, requirePermission('stock','ver'),    productCtrl.getProduct);
r.post  ('/products',                                     requireAuth, requirePermission('stock','editar'), productCtrl.createProduct);
// Antes de '/products/:id': si no, 'pausa' entraría como :id.
r.put   ('/products/pausa',                                 requireAuth, requirePermission('stock','editar'), productCtrl.pausarProductos);
r.put   ('/products/:id',                                 requireAuth, requirePermission('stock','editar'), productCtrl.updateProduct);
// Antes de '/products/:id/pausa': si no, 'variants' entraría como :id.
r.put   ('/products/variants/pausa',                        requireAuth, requirePermission('stock','editar'), productCtrl.pausarVariantes);
// Antes de '/products/variants/:variantId': 'masivo' entraría como :variantId.
r.put   ('/products/variants/masivo',                       requireAuth, requirePermission('stock','editar'), productCtrl.editarVariantesMasivo);
r.post  ('/products/variants/eliminar',                     requireAuth, requirePermission('stock','editar'), productCtrl.eliminarVariantes);
r.put   ('/products/:id/pausa',                           requireAuth, requirePermission('stock','editar'), productCtrl.pausarProducto);
r.delete('/products/:id',                                 requireAuth, requirePermission('stock','editar'), productCtrl.deleteProduct);
r.post  ('/products/:id/otra-tela',                       requireAuth, requirePermission('stock','editar'), productCtrl.crearOtraTela);
r.post  ('/products/:id/variants',                        requireAuth, requirePermission('stock','editar'), productCtrl.addVariant);
// Alta por combinatoria desde la tabla maestra de variantes. Sin `confirmar`
// sólo devuelve el plan, así la pantalla muestra exactamente lo que va a grabar.
r.post  ('/products/:id/variants/masivo',                 requireAuth, requirePermission('stock','editar'), productCtrl.agregarVariantesMasivo);
r.put   ('/products/variants/:variantId/pausa',           requireAuth, requirePermission('stock','editar'), productCtrl.pausarVariante);
r.put   ('/products/variants/:variantId',                 requireAuth, requirePermission('stock','editar'), productCtrl.updateVariant);
r.delete('/products/variants/:variantId',                 requireAuth, requirePermission('stock','editar'), productCtrl.deleteVariant);
r.patch ('/products/variants/:variantId/stock',           requireAuth, requirePermission('stock','editar'), productCtrl.adjustStock);
// El libro de movimientos es de lectura: alcanza con permiso de ver stock.
/*
 * Confección de SKU. Ver la regla es parte de ver el stock; cambiarla afecta a
 * todo el catálogo y pide permiso de edición.
 */
r.get   ('/sku/regla',                                    requireAuth, requirePermission('stock','ver'),    skuCtrl.getRegla);
r.put   ('/sku/regla',                                    requireAuth, requirePermission('stock','editar'), skuCtrl.putRegla);
r.post  ('/sku/vista-previa',                             requireAuth, requirePermission('stock','ver'),    skuCtrl.vistaPrevia);
r.post  ('/sku/sugerir',                                  requireAuth, requirePermission('stock','ver'),    skuCtrl.sugerir);
r.get   ('/sku/disponible',                               requireAuth, requirePermission('stock','ver'),    skuCtrl.disponible);

// Imprimir etiquetas es parte de operar el stock, no de editarlo.
r.post  ('/products/precios-masivo',                       requireAuth, requirePermission('stock','editar'), productCtrl.preciosMasivo);
r.post  ('/products/precios-porcentaje',                   requireAuth, requirePermission('stock','editar'), productCtrl.preciosPorcentaje);
r.get   ('/products/etiquetas/ajustes',                   requireAuth, requirePermission('stock','ver'),    productCtrl.ajustesEtiquetas);
r.put   ('/products/etiquetas/ajustes',                   requireAuth, requirePermission('stock','editar'), productCtrl.cambiarAjustesEtiquetas);
r.post  ('/products/etiquetas',                           requireAuth, requirePermission('stock','ver'),    productCtrl.generarEtiquetasPdf);

r.post  ('/stock/ajuste-masivo',                          requireAuth, requirePermission('stock','editar'), productCtrl.ajusteMasivo);
r.get   ('/stock/ingresos',                               requireAuth, requirePermission('stock','ver'),    productCtrl.getIngresosDelDia);
r.get   ('/stock/por-local/productos',                     requireAuth, requirePermission('stock','ver'),    productCtrl.getProductosPorLocal);
r.get   ('/stock/por-local/producto/:id',                 requireAuth, requirePermission('stock','ver'),    productCtrl.getVariantesPorLocal);
r.get   ('/stock/por-local',                              requireAuth, requirePermission('stock','ver'),    productCtrl.getStockPorLocal);
r.post  ('/stock/transferir',                             requireAuth, requirePermission('stock','editar'), productCtrl.transferirStock);

// Lo vendido sin stock cargado, que quedó en negativo esperando conteo.
r.get   ('/stock/a-regularizar',                          requireAuth, requirePermission('stock','ver'),    productCtrl.stockARegularizar);
r.get   ('/stock/movimientos',                            requireAuth, requirePermission('stock','ver'),    productCtrl.getStockMovements);
r.get   ('/products/variants/:variantId/movements',       requireAuth, requirePermission('stock','ver'),    productCtrl.getVariantMovements);

/*
 * Packs (combos).
 *
 * Van bajo el permiso de stock y no bajo uno propio: armar un pack es decidir
 * de qué prendas se descuenta stock al vender, así que quien puede tocar el
 * stock puede armarlo y quien sólo mira, sólo mira.
 *
 * `usan` cuelga de /packs/usan/... y no de /products/variants/:id/packs para
 * que la ruta no compita con :variantId de acá arriba: Express toma la primera
 * que matchea y "usan" caería adentro de :variantId.
 */
r.get   ('/packs',                                        requireAuth, requirePermission('stock','ver'),    packCtrl.listar);
// Combos de productos distintos. Antes de `/packs/:variantId`, por orden de rutas.
r.post  ('/packs/combo/sugerencia',                       requireAuth, requirePermission('stock','ver'),    packCtrl.sugerenciaCombo);
r.post  ('/packs/combo',                                  requireAuth, requirePermission('stock','editar'), packCtrl.crearCombo);
r.post  ('/packs/combo/:productId/ampliar',              requireAuth, requirePermission('stock','editar'), packCtrl.ampliarCombo);
r.post  ('/packs',                                        requireAuth, requirePermission('stock','editar'), packCtrl.crear);
r.get   ('/packs/sugerencia',                             requireAuth, requirePermission('stock','ver'),    packCtrl.sugerencia);
r.get   ('/packs/usan/:variantId',                        requireAuth, requirePermission('stock','ver'),    packCtrl.usan);
r.post  ('/packs/:productId/completar',                    requireAuth, requirePermission('stock','editar'), packCtrl.completar);
r.get   ('/packs/:variantId',                             requireAuth, requirePermission('stock','ver'),    packCtrl.detalle);
r.put   ('/packs/:variantId',                             requireAuth, requirePermission('stock','editar'), packCtrl.definir);
r.delete('/packs/producto/:productId',                     requireAuth, requirePermission('stock','editar'), packCtrl.eliminar);
r.delete('/packs/:variantId',                             requireAuth, requirePermission('stock','editar'), packCtrl.desarmar);

// ── Sales & Quotes ───────────────────────────────────────────────
r.get   ('/sales',                      requireAuth, requirePermission('ventas','ver'),    saleCtrl.getSales);
r.get   ('/sales/:numero',                  requireAuth, requirePermission('ventas','ver'),    saleCtrl.getSale);
r.get   ('/sales/:numero/ticket',           requireAuth, requirePermission('ventas','ver'),    saleCtrl.downloadTicket);
r.post  ('/sales',                      requireAuth, requirePermission('ventas','editar'), saleCtrl.createSale);
// Mismo permiso que vender: quien atiende el mostrador es quien cobra lo que
// quedó fiado. Fijar los límites de crédito, en cambio, sigue siendo de pagos.
r.post  ('/sales/:numero/cobrar',           requireAuth, requirePermission('ventas','editar'), saleCtrl.cobrarSale);
r.patch ('/sales/:numero/estado',           requireAuth, requirePermission('ventas','editar'), saleCtrl.updateSaleStatus);
// Anular: devuelve el stock, cancela la deuda y exige el motivo. Separado del
// cambio de estado porque deshace cosas, no sólo mueve una etiqueta.
r.post  ('/sales/:numero/anular',           requireAuth, requirePermission('ventas','editar'), saleCtrl.anularSale);
// Editar una venta (en espera o cobrada con la caja abierta): mismo número, local y vendedor.
r.put   ('/sales/:numero',                  requireAuth, requirePermission('ventas','editar'), saleCtrl.editarSale);
// Cambiar sólo el cliente: vale también con la caja cerrada (no toca plata ni stock) y queda registrado.
r.patch ('/sales/:numero/cliente',          requireAuth, requirePermission('ventas','editar'), saleCtrl.cambiarClienteSale);
r.post  ('/sales/cotizacion/:numero/convertir', requireAuth, requirePermission('cotizaciones','editar'), saleCtrl.convertQuoteToSale);

// ── Invoices ─────────────────────────────────────────────────────
r.get   ('/invoices',           requireAuth, requirePermission('facturacion','ver'),    invoiceCtrl.getInvoices);
r.get   ('/invoices/:id',       requireAuth, requirePermission('facturacion','ver'),    invoiceCtrl.getInvoice);
r.post  ('/invoices',           requireAuth, requirePermission('facturacion','editar'), requireFeature(FEATURES.FACTURACION), invoiceCtrl.createInvoice);
r.patch ('/invoices/:id/anular',requireAuth, requirePermission('facturacion','editar'), invoiceCtrl.voidInvoice);
/*
 * La nota de crédito: la única forma de revertir una factura con CAE.
 *
 * Mismo permiso que emitir, porque es exactamente eso — emitir un comprobante
 * fiscal—, y porque quien puede facturar mal tiene que poder corregirlo sin
 * depender de otra persona.
 */
r.post  ('/invoices/:id/nota-credito', requireAuth, requirePermission('facturacion','editar'), invoiceCtrl.emitirNotaDeCredito);
r.get   ('/invoices/:id/saldo-notas',  requireAuth, requirePermission('facturacion','ver'),    invoiceCtrl.saldoDeNotas);
r.get   ('/invoices/:id/pdf',   requireAuth, requirePermission('facturacion','ver'),    invoiceCtrl.downloadPdf);

// ── Métodos de pago ──────────────────────────────────────────────
r.get   ('/payment-methods',     requireAuth, requireAnyPermission(['pagos','ventas']), paymentCtrl.list);
r.post  ('/payment-methods',     requireAuth, requirePermission('pagos','editar'), paymentCtrl.create);
r.put   ('/payment-methods/:id', requireAuth, requirePermission('pagos','editar'), paymentCtrl.update);
r.delete('/payment-methods/:id', requireAuth, requirePermission('pagos','editar'), paymentCtrl.remove);

// ── Caja / arqueo ────────────────────────────────────────────────
/* ─── Circuito depósito → local ────────────────────────────────────
 *
 * Tres permisos distintos porque son tres trabajos distintos:
 *   deposito     cuenta e ingresa mercadería nueva.
 *   reposicion   pide desde el local y prepara los envíos.
 *   aprobaciones firma. Es el control que separa a quien carga de quien
 *                autoriza, así que no se hereda de ninguno de los otros dos.
 */
r.get   ('/deposito/lugares',                requireAuth, requireAnyPermission(['deposito','reposicion','stock'],'ver'), depositoCtrl.lugares);
r.get   ('/deposito/ingresos',               requireAuth, requireAnyPermission(['deposito','aprobaciones'],'ver'),       depositoCtrl.listar);
r.get   ('/deposito/curva',                  requireAuth, requirePermission('deposito','ver'),                          depositoCtrl.curva);
r.post  ('/deposito/ingresos',               requireAuth, requirePermission('deposito','editar'), requireFeature(FEATURES.DEPOSITO),  depositoCtrl.crear);
r.post  ('/deposito/ingresos/:id/etiquetas', requireAuth, requirePermission('deposito','ver'),                           depositoCtrl.etiquetas);
r.post  ('/deposito/ingresos/:id/aceptar',   requireAuth, requirePermission('aprobaciones','editar'), requireFeature(FEATURES.DEPOSITO), depositoCtrl.aceptar);
r.post  ('/deposito/ingresos/:id/rechazar',  requireAuth, requirePermission('aprobaciones','editar'),                    depositoCtrl.rechazar);
r.post  ('/deposito/ingresos/:id/anular',    requireAuth, requirePermission('aprobaciones','editar'),                    depositoCtrl.anular);

// El contador de bandejas lo mira cualquiera de los tres roles: es lo que
// hace que un pedido aprobado no se quede esperando a que alguien pregunte.
r.get   ('/reposicion/pendientes',           requireAuth, requireAnyPermission(['reposicion','deposito','aprobaciones'],'ver'), reposicionCtrl.pendientes);
// Los saldos sin resolver: lo que se pidió, no salió del depósito y espera
// que alguien decida. Va primero en la pantalla para que no se olvide.
r.get   ('/reposicion/saldos',               requireAuth, requireAnyPermission(['reposicion','deposito','aprobaciones'],'ver'), reposicionCtrl.saldos);
r.post  ('/reposicion/pedidos/:id/saldo',    requireAuth, requirePermission('aprobaciones','editar'), reposicionCtrl.resolverSaldo);
r.get   ('/reposicion/en-transito',          requireAuth, requireAnyPermission(['reposicion','deposito','stock'],'ver'),        reposicionCtrl.transito);
r.get   ('/reposicion/pedidos',              requireAuth, requireAnyPermission(['reposicion','deposito','aprobaciones'],'ver'), reposicionCtrl.listar);
r.get   ('/reposicion/pedidos/:id',          requireAuth, requireAnyPermission(['reposicion','deposito','aprobaciones'],'ver'), reposicionCtrl.detalle);
// Qué hay en el depósito de lo que este pedido pide. La miran oficina para
// aprobar y el depósito para armar: el mismo número para los dos.
r.get   ('/reposicion/pedidos/:id/disponibilidad', requireAuth, requireAnyPermission(['reposicion','deposito','aprobaciones'],'ver'), reposicionCtrl.disponibilidad);
// Cargar mercadería que estaba en el estante sin registrar, para completar el
// pedido. Es un ingreso al depósito y por eso pide permiso de depósito.
r.post  ('/reposicion/pedidos/:id/registrar-faltante', requireAuth, requirePermission('deposito','editar'), reposicionCtrl.registrarFaltante);
r.post  ('/reposicion/pedidos',              requireAuth, requirePermission('reposicion','editar'), requireFeature(FEATURES.REPOSICION), reposicionCtrl.crear);
r.post  ('/reposicion/pedidos/:id/cancelar', requireAuth, requirePermission('reposicion','editar'),   reposicionCtrl.cancelar);
r.post  ('/reposicion/pedidos/:id/despachar',requireAuth, requirePermission('reposicion','editar'), requireFeature(FEATURES.REPOSICION), reposicionCtrl.despachar);
r.post  ('/reposicion/pedidos/:id/recibir',  requireAuth, requirePermission('reposicion','editar'),   reposicionCtrl.recibir);
r.post  ('/reposicion/pedidos/:id/aprobar',  requireAuth, requirePermission('aprobaciones','editar'), reposicionCtrl.aprobar);
r.post  ('/reposicion/pedidos/:id/rechazar', requireAuth, requirePermission('aprobaciones','editar'), reposicionCtrl.rechazar);

/* ─── Soporte ──────────────────────────────────────────────────────
 *
 * Reportar un problema desde adentro del sistema. Cualquiera con sesión puede:
 * el que se topa con el bug suele ser quien está atendiendo, no el dueño.
 */
r.get ('/soporte/info',    requireAuth, soporteCtrl.info);
// Manda un mail por llamada: va con su propio límite. Ver reporteLimiter.
r.post('/soporte/reporte', requireAuth, reporteLimiter, soporteCtrl.reportar);

r.get ('/cash/turno-actual',   requireAuth, requirePermission('caja','ver'),    cashCtrl.turnoActual);
r.post('/cash/abrir',          requireAuth, requirePermission('caja','editar'), cashCtrl.abrir);
r.post('/cash/cerrar',         requireAuth, requirePermission('caja','editar'), cashCtrl.cerrar);
r.post('/cash/movimientos',    requireAuth, requirePermission('caja','editar'), cashCtrl.registrarMovimiento);
r.get ('/cash/turnos',         requireAuth, requirePermission('caja','ver'),    cashCtrl.listarTurnos);
r.get ('/cash/retiros',        requireAuth, requirePermission('caja','ver'),    cashCtrl.listarRetiros);
r.get ('/cash/turnos/:id',     requireAuth, requirePermission('caja','ver'),    cashCtrl.detalleTurno);

// ── Dashboard ─────────────────────────────────────────────────────
r.get('/dashboard', requireAuth, requirePermission('dashboard','ver'), getDashboard);

// ── Métricas analíticas (histórico + rendimiento por producto) ───
// El panel analítico: todo agregado en la base, para que el costo no crezca
// con los años de historia del negocio.
r.get('/metrics/panel',    requireAuth, requirePermission('dashboard','ver'), metricsCtrl.panel);
r.get('/metrics/timeline', requireAuth, requirePermission('dashboard','ver'), metricsCtrl.timeline);
r.get('/metrics/products', requireAuth, requirePermission('dashboard','ver'), metricsCtrl.products);

module.exports = r;
