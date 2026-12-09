const ml = require('../services/mercadolibreService');
const mlPedidos = require('../services/mercadolibrePedidosService');
const mlPublicar = require('../services/mercadolibrePublicarService');
const mlFicha = require('../services/mercadolibreFichaService');
const mlAdmin = require('../services/mercadolibreAdminService');
const trabajos = require('../services/trabajosService');
const { log, sinDatos } = require('../utils/logger');
const { Op } = require('sequelize');
const { MercadoLibreAccount, MercadoLibreLink, BusinessLocation } = require('../models');

// GET /api/mercadolibre/status
const status = async (req, res, next) => {
  try {
    if (!ml.estaConfigurado()) {
      return res.json({
        configurado: false,
        conectado: false,
        hint: 'Faltan las variables ML_CLIENT_ID, ML_CLIENT_SECRET y ML_REDIRECT_URI en el servidor. Creá una app en developers.mercadolibre.com.ar y cargalas.',
      });
    }
    const cuenta = await MercadoLibreAccount.findOne({ where: { businessId: req.auth.businessId } });
    if (!cuenta) return res.json({ configurado: true, conectado: false });

    const vinculos = await MercadoLibreLink.count({ where: { businessId: req.auth.businessId } });
    res.json({
      configurado: true,
      conectado: Boolean(cuenta.refreshToken),
      nickname:    cuenta.nickname,
      mlUserId:    cuenta.mlUserId,
      syncActiva:  cuenta.syncActiva,
      ultimaSync:  cuenta.ultimaSync,
      ultimoError: cuenta.ultimoError,
      vinculosManuales: vinculos,
    });
  } catch (e) { next(e); }
};

// GET /api/mercadolibre/auth-url  → devuelve la URL de autorización de ML
const authUrl = async (req, res, next) => {
  try {
    if (!ml.estaConfigurado()) {
      return res.status(400).json({ message: 'La integración con MercadoLibre no está configurada en el servidor.' });
    }
    res.json({ url: ml.urlAutorizacion(req.auth.businessId) });
  } catch (e) { next(e); }
};

// GET /api/mercadolibre/callback?code=...&state=businessId
// ML redirige acá después de que el usuario autoriza. Es una ruta pública
// (ML no manda nuestro JWT), por eso el businessId viaja en `state`.
const callback = async (req, res, next) => {
  try {
    const { code, state, error, error_description: errorDescription } = req.query;
    // Relativo a propósito: el navegador llegó por el dominio del front (que
    // proxea /api), así que volver sin host lo deja en el mismo origen. Evita
    // depender de que FRONTEND_URL esté bien puesta.
    // Mercado Libre vive ahora en Plataformas. La dirección vieja
    // (/integraciones/mercadolibre) sigue andando: el front la redirige con
    // la query intacta, por las autorizaciones que estén en vuelo.
    const volver = (params) => res.redirect(`/plataformas/mercadolibre?${new URLSearchParams(params)}`);

    if (error) return volver({ ml_error: errorDescription || error });
    if (!code || !state) return volver({ ml_error: 'Faltan parámetros en la respuesta de MercadoLibre.' });

    // El state tiene que ser uno que hayamos firmado nosotros: si no, alguien
    // está intentando enganchar su cuenta de ML a un negocio ajeno.
    const abierto = ml.leerState(state);
    if (!abierto) {
      return volver({ ml_error: 'La autorización no es válida o venció. Reintentá desde la app.' });
    }

    // El verifier de PKCE vuelve adentro del state: es la mitad que prueba que
    // este `code` es del pedido que salió de acá y no de otro.
    await ml.conectarConCodigo({
      businessId: abierto.businessId, code, verifier: abierto.verifier,
    });
    volver({ ml_ok: '1' });
  } catch (e) {
    const detalle = e.response?.data?.message || e.message;
    res.redirect(`/plataformas/mercadolibre?${new URLSearchParams({ ml_error: detalle })}`);
  }
};

// DELETE /api/mercadolibre/disconnect
const disconnect = async (req, res, next) => {
  try {
    await MercadoLibreAccount.destroy({ where: { businessId: req.auth.businessId } });
    res.status(204).send();
  } catch (e) { next(e); }
};

// GET /api/mercadolibre/preview  → qué cambiaría una sincronización (sin enviar nada)
const preview = async (req, res, next) => {
  try {
    const resultado = await ml.sincronizarStock(req.auth.businessId, { simular: true });
    res.json(resultado);
  } catch (e) { next(e); }
};

// POST /api/mercadolibre/sync  → sincroniza de verdad
/*
 * GET /api/mercadolibre/cobertura
 *
 * El checklist: qué productos tienen su stock puesto en ML y cuáles no. Va
 * aparte de la previa de sincronización porque mira también las publicaciones
 * finalizadas, que es una búsqueda más cara y no hace falta en cada venta.
 */
const cobertura = async (req, res, next) => {
  try {
    res.json(await ml.coberturaMl(req.auth.businessId));
  } catch (e) { next(e); }
};

/*
 * POST /api/mercadolibre/republicar  { mlItemId }
 *
 * Una publicación finalizada no acepta stock: ML sólo deja republicarla, y eso
 * crea otra publicación. Va a pedido y de a una, nunca sola.
 */
const republicar = async (req, res, next) => {
  try {
    const mlItemId = String(req.body?.mlItemId || '').trim();
    if (!mlItemId) return res.status(400).json({ message: 'Falta la publicación a republicar.' });
    return res.json(await ml.republicar(req.auth.businessId, { mlItemId }));
  } catch (e) { return next(e); }
};

/*
 * POST /api/mercadolibre/reactivar  { mlItemIds }
 *
 * Despausar lo que el vendedor pausó a mano. Va a pedido: la sincronización
 * manda stock, no cambia decisiones de la cuenta.
 */
const reactivar = async (req, res, next) => {
  try {
    const cuerpo = req.body || {};
    const ids = Array.isArray(cuerpo.mlItemIds) ? cuerpo.mlItemIds : [cuerpo.mlItemId].filter(Boolean);
    if (!ids.length) return res.status(400).json({ message: 'Falta la publicación a reactivar.' });
    return res.json(await ml.reactivar(req.auth.businessId, { mlItemIds: ids }));
  } catch (e) { return next(e); }
};

const sync = async (req, res, next) => {
  try {
    const { skus } = req.body || {};
    const resultado = await ml.sincronizarStock(req.auth.businessId, {
      simular: false,
      skus: Array.isArray(skus) && skus.length ? skus : null,
    });
    res.json(resultado);
  } catch (e) { next(e); }
};

/*
 * POST /api/mercadolibre/importar-pedidos   { dias?: 7, desde?: ISO }
 *
 * Trae las ventas anteriores a que se tildaran los tópicos.
 *
 * El webhook sólo avisa de lo que pasa desde que está configurado: las ventas
 * de la semana pasada nunca generaron una notificación para nosotros y por ese
 * camino no van a llegar nunca.
 *
 * Es idempotente —usa la misma puerta que el webhook— así que se puede correr
 * las veces que haga falta sin apartar stock dos veces.
 */
/*
 * El mensaje cuenta lo que se salteó y por qué.
 *
 * "Se importaron 3" a secas, sobre veinte ventas encontradas, hace pensar que
 * algo se rompió. Lo normal es que la mayoría ya se haya despachado, y eso hay
 * que decirlo.
 */
function mensajeDeImportacion(r) {
  const partes = [`${r.importados} pedido(s) importado(s)`];
  if (r.repetidos) partes.push(`${r.repetidos} ya estaban`);
  if (r.yaDespachados) partes.push(`${r.yaDespachados} ya se habían despachado y no se tocaron`);
  if (r.cancelados) partes.push(`${r.cancelados} cancelado(s) en ML`);
  if (r.sinStock) partes.push(`${r.sinStock} sin stock para apartar`);
  if (r.errores.length) partes.push(`${r.errores.length} con error`);
  return `Se revisaron ${r.encontrados} venta(s) desde el `
    + `${new Date(r.desde).toLocaleDateString('es-AR')}: ${partes.join(', ')}.`
    + (r.truncado ? ' Quedaron ventas sin revisar: pedí un rango más corto para traer el resto.' : '');
}

/*
 * Importar contesta que arrancó, no el resultado.
 *
 * Un año de ventas son miles de órdenes y varios minutos: adentro del pedido
 * HTTP, el proxy lo corta a la mitad y no queda registro de qué alcanzó a
 * entrar. La pantalla pregunta cómo viene.
 */
const importarPedidos = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    const opciones = { dias: req.body?.dias, desde: req.body?.desde, tope: req.body?.tope };
    const trabajo = trabajos.iniciar(`ml-import:${businessId}`, (avisar) => mlPedidos
      .importarPedidos(businessId, { ...opciones, onProgreso: avisar })
      .then((r) => ({ ok: true, ...r, mensaje: mensajeDeImportacion(r) })));
    res.status(202).json(trabajo);
  } catch (e) { next(e); }
};

/** Cómo viene la importación que está corriendo, o cómo terminó la última. */
const importarEstado = async (req, res, next) => {
  try {
    res.json(trabajos.estado(`ml-import:${req.auth.businessId}`));
  } catch (e) { next(e); }
};

/*
 * Publicar en Mercado Libre desde Stocker. Ver mercadolibrePublicarService.
 *
 * GET/PUT /mercadolibre/publicar/parametros   precio, tienda de las fotos
 * POST    /mercadolibre/publicar/vista-previa { productos, modeloItemId? }  (el modelo sólo es obligatorio para la ropa)
 * GET     /mercadolibre/publicar/categorias?q=café molido      busca la categoría de ML de lo que se vende
 * GET     /mercadolibre/publicar/categorias/:categoriaId       sus atributos (obligatorios, valores, unidades)
 * GET/PUT /mercadolibre/publicar/ficha/:skuAgrupador           tipo de producto (ropa/otros) y su ficha
 * GET     /mercadolibre/publicar/medidas      ?modelo=MLA1,MLA2&dominio=T_SHIRTS: las medidas que acepta ML (lectura)
 * POST    /mercadolibre/publicar/validar      igual + skus?: lo que diría ML, sin crear
 * POST    /mercadolibre/publicar              igual + skus?: arranca la tanda (202)
 * GET     /mercadolibre/publicar/estado       cómo viene la tanda
 */
const publicarParametros = async (req, res, next) => {
  try { res.json(await mlPublicar.parametros(req.auth.businessId)); } catch (e) { next(e); }
};

const publicarGuardarParametros = async (req, res, next) => {
  try { res.json(await mlPublicar.guardarParametros(req.auth.businessId, req.body)); } catch (e) { next(e); }
};

const publicarVistaPrevia = async (req, res, next) => {
  try { res.json(await mlPublicar.vistaPrevia(req.auth.businessId, req.body || {})); } catch (e) { next(e); }
};

const publicarCategorias = async (req, res, next) => {
  try { res.json(await mlFicha.buscarCategoriasDe(req.auth.businessId, req.query.q)); } catch (e) { next(e); }
};
const publicarCategoria = async (req, res, next) => {
  try { res.json(await mlFicha.categoriaDe(req.auth.businessId, req.params.categoriaId)); } catch (e) { next(e); }
};
const publicarFicha = async (req, res, next) => {
  try { res.json(await mlFicha.obtenerFicha(req.auth.businessId, req.params.skuAgrupador)); } catch (e) { next(e); }
};
const publicarGuardarFicha = async (req, res, next) => {
  try { res.json(await mlFicha.guardarFicha(req.auth.businessId, req.params.skuAgrupador, req.body || {})); } catch (e) { next(e); }
};

// GET /mercadolibre/publicar/medidas?modelo=MLA1,MLA2&dominio=T_SHIRTS[&crudo=1]: lo que acepta ML para las guías (sólo lectura).
const publicarMedidas = async (req, res, next) => {
  try {
    const lista = (v) => String(v || '').split(',').filter(Boolean);
    res.json(await mlPublicar.medidasDeDominios(req.auth.businessId, { modelos: lista(req.query.modelo), dominios: lista(req.query.dominio), crudo: req.query.crudo === '1' }));
  } catch (e) { next(e); }
};

const publicarValidar = async (req, res, next) => {
  try { res.json(await mlPublicar.validar(req.auth.businessId, req.body || {})); } catch (e) { next(e); }
};

const publicarUnificarColores = async (req, res, next) => {
  try {
    const pedido = req.body || {};
    mlPublicar.validarPedido(pedido);
    res.json(await mlPublicar.unificarColores(req.auth.businessId, pedido));
  } catch (e) { next(e); }
};

const publicarDescuento = async (req, res, next) => {
  try {
    const pedido = req.body || {};
    mlPublicar.validarPedido(pedido);
    res.json(await mlPublicar.descontarPublicadas(req.auth.businessId, pedido));
  } catch (e) { next(e); }
};

/*
 * Contesta que arrancó, no el resultado: cien variantes en serie son minutos y
 * el proxy corta el pedido. Se valida acá antes de arrancar para que un cuerpo
 * mal armado sea un 400 y no un trabajo que falla en silencio.
 */
const publicarTanda = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    const pedido = req.body || {};
    mlPublicar.validarPedido(pedido);
    const trabajo = trabajos.iniciar(`ml-publicar:${businessId}`, (avisar) => mlPublicar
      .publicar(businessId, pedido, { onProgreso: avisar })
      .then((r) => ({ ok: true, ...r })));
    res.status(202).json(trabajo);
  } catch (e) { next(e); }
};

/* Fotos de la tienda en las publicaciones que ya existen. `simular` (por defecto) sólo cuenta qué cambiaría. */
const publicarFotos = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    const simular = req.body?.simular !== false;
    const clave = `ml-fotos:${businessId}`;
    if (trabajos.estado(clave).estado === 'corriendo') return res.status(409).json({ message: 'Ya hay una pasada de fotos en curso: esperá a que termine.' });
    return res.status(202).json(trabajos.iniciar(clave, (avisar) => mlPublicar
      .sincronizarFotos(businessId, { simular, onProgreso: avisar })
      .then((r) => ({ ok: true, ...r }))));
  } catch (e) { return next(e); }
};

/* Guía de talles de ML en las publicaciones que ya existen. `simular` (por defecto) no crea ni escribe nada. */
const publicarGuias = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    const simular = req.body?.simular !== false;
    const clave = `ml-guias:${businessId}`;
    if (trabajos.estado(clave).estado === 'corriendo') return res.status(409).json({ message: 'Ya hay una pasada de guías en curso: esperá a que termine.' });
    return res.status(202).json(trabajos.iniciar(clave, (avisar) => mlPublicar
      .asignarGuiasPublicadas(businessId, { simular, onProgreso: avisar })
      .then((r) => ({ ok: true, ...r }))));
  } catch (e) { return next(e); }
};

const publicarGuiasEstado = async (req, res, next) => {
  try { res.json(trabajos.estado(`ml-guias:${req.auth.businessId}`)); } catch (e) { next(e); }
};

const publicarFotosEstado = async (req, res, next) => {
  try { res.json(trabajos.estado(`ml-fotos:${req.auth.businessId}`)); } catch (e) { next(e); }
};

const publicarEstado = async (req, res, next) => {
  try { res.json(trabajos.estado(`ml-publicar:${req.auth.businessId}`)); } catch (e) { next(e); }
};

/*
 * "Mis publicaciones" y la calculadora de precios. Ver mercadolibreAdminService.
 * Todo contesta en el pedido salvo aplicar precios, que va como trabajo.
 */
const admin = (fn) => async (req, res, next) => {
  try { res.json(await fn(req.auth.businessId, req)); } catch (e) { next(mlAdmin.conMotivo(e)); }
};

const adminListar = admin((negocio, { query }) => mlAdmin.listar(negocio, {
  buscar: String(query.buscar || ''), conProblemas: query.conProblemas === '1', fresco: query.fresco === '1',
  pagina: query.pagina, porPagina: query.porPagina,
}));
const adminDescripcion = admin((negocio, { params }) => mlAdmin.leerDescripcion(negocio, params.itemId));
const adminGuardarDescripcion = admin((negocio, { body }) => mlAdmin.guardarDescripcion(negocio, body || {}));
const adminNombre = admin((negocio, { body }) => mlAdmin.renombrar(negocio, body || {}));
const adminVincular = admin((negocio, { body }) => mlAdmin.vincular(negocio, body || {}));
const adminDesvincular = admin((negocio, { body }) => mlAdmin.desvincular(negocio, body || {}));
const adminEstado = admin((negocio, { body }) => mlAdmin.cambiarEstado(negocio, body || {}));
const adminColores = admin((negocio, { body }) => mlAdmin.unificarColores(negocio, body || {}));
const adminCalcular = admin((negocio, { body }) => mlAdmin.calcular(negocio, body || {}));
const adminPreciosVista = admin((negocio, { body }) => mlAdmin.vistaPreviaPrecios(negocio, body || {}));

const adminPreciosAplicar = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    const plan = await mlAdmin.prepararPrecios(businessId, req.body || {});
    const clave = `ml-precios:${businessId}`;
    // iniciar() devolvería el trabajo que ya corre, y la pantalla creería que estos precios entraron.
    if (trabajos.estado(clave).estado === 'corriendo') {
      return res.status(409).json({ message: 'Ya hay un cambio de precios en curso: esperá a que termine.' });
    }
    return res.status(202).json(trabajos.iniciar(clave, (avisar) => mlAdmin
      .aplicarPrecios(plan, { onProgreso: avisar })
      .then((r) => ({ ok: true, ...r }))));
  } catch (e) { return next(e); }
};

const adminPreciosEstado = async (req, res, next) => {
  try { res.json(trabajos.estado(`ml-precios:${req.auth.businessId}`)); } catch (e) { next(e); }
};

/*
 * GET  /api/mercadolibre/locales
 * PUT  /api/mercadolibre/locales   { locationIds: [1, 5] }
 *
 * Qué locales abastecen las ventas online: lo que se publica en ML es la suma
 * de su stock, y de ahí sale el descuento cuando entra un pedido.
 *
 * Se puede configurar desde acá y no sólo desde Empleados → Locales porque es
 * donde se lo mira: quien está viendo por qué ML publica un número que no
 * entiende, está en esta pantalla, y mandarlo a otra sección a buscar un tilde
 * es donde se pierde la mitad de la gente.
 *
 * Es la misma marca, no una copia: se escribe `abasteceOnline`, así que las dos
 * pantallas dicen siempre lo mismo.
 */
const getLocales = async (req, res, next) => {
  try {
    const locales = await BusinessLocation.findAll({
      where: {
        businessId: req.auth.businessId,
        activo: true,
        // El depósito no: lo que está ahí todavía no está en ningún mostrador,
        // y ofrecerlo online sería prometer algo que hay que mover antes de
        // despachar. Un local de evento tampoco lleva stock.
        tipo: { [Op.notIn]: ['deposito', 'feria'] },
      },
      attributes: ['id', 'nombre', 'tipo', 'abasteceOnline'],
      order: [['nombre', 'ASC']],
    });
    res.json(locales);
  } catch (e) { next(e); }
};

const setLocales = async (req, res, next) => {
  try {
    const pedidos = Array.isArray(req.body?.locationIds) ? req.body.locationIds.map(Number) : null;
    if (!pedidos) return res.status(400).json({ message: 'Mandá la lista de locales.' });

    /*
     * Los ids se filtran contra los locales DEL NEGOCIO de la sesión. Sin eso,
     * mandando un id ajeno se podría marcar el local de otro negocio como
     * abastecedor del propio.
     */
    const propios = await BusinessLocation.findAll({
      where: {
        businessId: req.auth.businessId,
        activo: true,
        tipo: { [Op.notIn]: ['deposito', 'feria'] },
      },
      attributes: ['id'],
    });
    const validos = new Set(propios.map((l) => l.id));
    const elegidos = pedidos.filter((id) => validos.has(id));

    /*
     * Dejar cero locales rompe la sincronización sin decir por qué: ML pasaría
     * a publicar cero de todo. Se frena acá, que es donde se entiende.
     */
    if (!elegidos.length) {
      return res.status(400).json({
        message: 'Elegí al menos un local. Sin ninguno, Mercado Libre publicaría cero de todo.',
      });
    }

    await BusinessLocation.update(
      { abasteceOnline: false },
      { where: { businessId: req.auth.businessId } },
    );
    await BusinessLocation.update(
      { abasteceOnline: true },
      { where: { businessId: req.auth.businessId, id: elegidos } },
    );

    const locales = await BusinessLocation.findAll({
      where: { businessId: req.auth.businessId, id: [...validos] },
      attributes: ['id', 'nombre', 'tipo', 'abasteceOnline'],
      order: [['nombre', 'ASC']],
    });
    res.json({ ok: true, locales });
  } catch (e) { next(e); }
};

// ── Vínculos manuales SKU ↔ publicación ──────────────────────────
const listLinks = async (req, res, next) => {
  try {
    const links = await MercadoLibreLink.findAll({
      where: { businessId: req.auth.businessId }, order: [['sku', 'ASC']],
    });
    res.json(links);
  } catch (e) { next(e); }
};

const upsertLink = async (req, res, next) => {
  try {
    const { sku, mlItemId, mlVariationId, titulo } = req.body;
    if (!sku || !mlItemId) return res.status(400).json({ message: 'sku y mlItemId son obligatorios.' });

    const valores = {
      businessId: req.auth.businessId,
      sku: String(sku).trim(),
      mlItemId: String(mlItemId).trim(),
      mlVariationId: mlVariationId ? String(mlVariationId).trim() : null,
      titulo: titulo || null,
    };
    const [link, creado] = await MercadoLibreLink.findOrCreate({
      where: { businessId: valores.businessId, sku: valores.sku }, defaults: valores,
    });
    if (!creado) await link.update(valores);
    res.status(creado ? 201 : 200).json(link);
  } catch (e) { next(e); }
};

const deleteLink = async (req, res, next) => {
  try {
    const borrados = await MercadoLibreLink.destroy({
      where: { id: req.params.id, businessId: req.auth.businessId },
    });
    if (!borrados) return res.status(404).json({ message: 'Vínculo no encontrado.' });
    res.status(204).send();
  } catch (e) { next(e); }
};

/*
 * POST /api/mercadolibre/notificaciones
 *
 * Lo llama Mercado Libre, sin sesión. Ver mercadolibrePedidosService: la
 * defensa no está en creerle a la notificación —ML no las firma— sino en no
 * creerle: sólo se toma el id del recurso y los datos se leen de la API con
 * nuestro token.
 *
 * Se contesta 200 SIEMPRE, incluso cuando se ignora o cuando algo falla.
 *
 * Es deliberado. ML reintenta hasta ocho veces ante un 4xx o un 5xx, y la
 * mayoría de lo que ignoramos no va a cambiar por reintentar: un tópico que no
 * usamos, un vendedor que no tiene cuenta acá. Devolver error convierte eso en
 * ocho notificaciones por cada una, que es como se tapa un webhook.
 *
 * Un fallo real —la API de ML caída, el token vencido— sí se pierde. Se
 * registra con detalle para poder recuperarlo, y es el motivo por el que
 * conviene tener también la consulta periódica de respaldo.
 */
const notificacion = async (req, res) => {
  const cuerpo = req.body || {};
  /*
   * Se responde ANTES de procesar.
   *
   * ML corta a los pocos segundos y reintenta lo que no contestó a tiempo.
   * Leer la orden y apartar stock puede llevar más que eso, y un reintento
   * mientras el primero todavía corre es la carrera que la cola tiene que
   * resolver de nuevo. Contestando primero, no ocurre.
   */
  res.status(200).json({ ok: true });

  try {
    const r = await mlPedidos.procesarNotificacion({
      topic: cuerpo.topic,
      resource: cuerpo.resource,
      userId: cuerpo.user_id,
    });
    if (r?.ignorado) {
      log.info('ml-webhook', 'notificación ignorada', { motivo: r.ignorado, tema: r.tema });
    }
  } catch (e) {
    // Sin datos del comprador ni del pedido: esto va al log de producción.
    log.error('ml-webhook', 'no se pudo procesar la notificación', {
      tema: cuerpo.topic, motivo: sinDatos(e.message, 200),
    });
  }
};

module.exports = { status, authUrl, callback, disconnect, preview, sync, importarPedidos, getLocales, setLocales, listLinks, upsertLink, deleteLink, notificacion, cobertura, republicar, reactivar, importarEstado,
  publicarParametros, publicarGuardarParametros, publicarVistaPrevia, publicarCategorias, publicarCategoria, publicarFicha, publicarGuardarFicha, publicarMedidas, publicarValidar, publicarDescuento, publicarUnificarColores, publicarTanda, publicarEstado, publicarFotos, publicarFotosEstado, publicarGuias, publicarGuiasEstado,
  adminVincular, adminDesvincular, adminListar, adminDescripcion, adminGuardarDescripcion, adminNombre, adminEstado, adminColores, adminCalcular, adminPreciosVista, adminPreciosAplicar, adminPreciosEstado };
