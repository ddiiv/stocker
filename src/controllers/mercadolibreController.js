const ml = require('../services/mercadolibreService');
const mlPedidos = require('../services/mercadolibrePedidosService');
const mlPublicar = require('../services/mercadolibrePublicarService');
const mlFicha = require('../services/mercadolibreFichaService');
const mlAdmin = require('../services/mercadolibreAdminService');
const revendedor = require('../services/mercadolibreRevendedorService');
const trabajos = require('../services/trabajosService');
const { log, sinDatos } = require('../utils/logger');
const { Op } = require('sequelize');
const cuentasMl = require('../services/mercadolibreCuentasService');
const { MercadoLibreLink, BusinessLocation, Client } = require('../models');
const crypto = require('crypto');
const { signToken, verifyToken } = require('../utils/jwt');
const { isSecureRequest } = require('../utils/authCookie');

// La cookie que ata el OAuth al navegador que lo inició (ver authUrl y callback).
const COOKIE_OAUTH = 'ml_oauth';
const RUTA_CALLBACK = '/api/mercadolibre/callback';

// Un error de la red de ML no es un bug nuestro: 401 pide reconectar y lo demás, reintentar.
const errorDeMl = (e) => {
  if (!e?.isAxiosError && !e?.response) return e;
  return Object.assign(new Error(e.response?.status === 401
    ? 'Reconectá la cuenta de Mercado Libre.' : 'Mercado Libre no respondió, reintentá.'), { status: e.response?.status === 401 ? 409 : 502 });
};

/*
 * La cuenta de ML sobre la que opera una ruta: `?cuentaId=` o, sin pedirla, la principal. Se valida contra el
 * negocio de la sesión (una cuenta de otro negocio es un 404). Devuelve el id, o null si el negocio no tiene
 * ninguna: ahí el servicio contesta lo de siempre ("no hay una cuenta conectada").
 */
const cuentaIdDe = async (req) => (await cuentasMl.cuentaDePedido(req))?.id ?? null;
// Una clave de trabajo en segundo plano por cuenta: dos cuentas del mismo negocio pueden publicar a la vez.
const claveDe = (tipo, businessId, cuentaId) => `${tipo}:${businessId}:${cuentaId ?? 0}`;

// Lo que se muestra de una cuenta (nunca un token).
const resumenDeCuenta = (c, principal, vinculos = 0, colchonEfectivo = null) => ({
  id:          c.id,
  etiqueta:    c.etiqueta || null,
  nombre:      cuentasMl.nombreDe(c),
  tipo:        c.tipo,
  prioridad:   c.prioridad,
  principal,
  clientId:    c.clientId || null,
  activa:      c.activa !== false,
  conectado:   Boolean(c.refreshToken),
  nickname:    c.nickname,
  mlUserId:    c.mlUserId,
  syncActiva:  c.syncActiva,
  ultimaSync:  c.ultimaSync,
  ultimaSyncEnvios: c.ultimaSyncEnvios,
  ultimoError: c.ultimoError,
  vinculosManuales: vinculos,
  // `colchon` es lo que el dueño fijó (null = de fábrica); `colchonEfectivo`, lo que rige. El formulario edita el primero:
  // si se precargara el efectivo, cualquier guardado lo fijaría como override y no se podría volver al de fábrica.
  colchon: cuentasMl.configDe(c).colchon ?? null,
  colchonEfectivo,
  // La regla de precio de la cuenta de un revendedor (mayorista + min(pct % del mayorista, tope)); nulos en las propias.
  gananciaPct:   c.tipo === 'revendedor' ? mlPublicar.parametrosDe(c).gananciaPct : null,
  gananciaTope:  c.tipo === 'revendedor' ? mlPublicar.parametrosDe(c).gananciaTope : null,
});

/*
 * Con `alcance` (un revendedor) sólo salen sus cuentas, y sin el cliente ni el colchón: son del dueño. El
 * "principal" se decide sobre todas las del negocio, no sobre las suyas (y nunca es una de revendedor).
 */
const listaDeCuentas = async (businessId, alcance = null) => {
  const todas = await cuentasMl.cuentasDelNegocio(businessId);
  const principal = await cuentasMl.cuentaPrincipal(businessId);
  const out = [];
  for (const c of todas) {
    if (alcance && !alcance.includes(c.id)) continue;
    const vinculos = await MercadoLibreLink.count({ where: { businessId, ...await cuentasMl.filtroDeCuenta(c) } });
    const resumen = resumenDeCuenta(c, c.id === principal?.id, vinculos, await cuentasMl.colchonDe(c));
    out.push(alcance ? { ...resumen, clientId: null, colchon: null, colchonEfectivo: null } : resumen);
  }
  return out;
};

// GET /api/mercadolibre/status
// Los campos de siempre son los de la cuenta principal (el front de una sola cuenta sigue andando) y
// `cuentas` trae todas, con la principal primero.
const status = async (req, res, next) => {
  try {
    if (!ml.estaConfigurado()) {
      return res.json({
        configurado: false,
        conectado: false,
        cuentas: [],
        hint: 'Faltan las variables ML_CLIENT_ID, ML_CLIENT_SECRET y ML_REDIRECT_URI en el servidor. Creá una app en developers.mercadolibre.com.ar y cargalas.',
      });
    }
    const cuentas = await listaDeCuentas(req.auth.businessId, cuentasMl.alcanceDe(req.auth));
    if (!cuentas.length) return res.json({ configurado: true, conectado: false, cuentas: [], maximo: cuentasMl.MAX_CUENTAS_NEGOCIO });
    // Los campos de arriba son los de la principal; sin ninguna propia (o para un revendedor) la primera de la lista.
    const p = cuentas.find((c) => c.principal) || cuentas[0];
    res.json({
      configurado: true,
      conectado: p.conectado,
      nickname:    p.nickname,
      mlUserId:    p.mlUserId,
      syncActiva:  p.syncActiva,
      ultimaSync:  p.ultimaSync,
      ultimoError: p.ultimoError,
      vinculosManuales: p.vinculosManuales,
      cuentas,
      maximo: cuentasMl.MAX_CUENTAS_NEGOCIO,
    });
  } catch (e) { next(e); }
};

// GET /api/mercadolibre/cuentas  → las cuentas del negocio, la principal primero
const listarCuentas = async (req, res, next) => {
  try {
    res.json({ cuentas: await listaDeCuentas(req.auth.businessId, cuentasMl.alcanceDe(req.auth)), maximo: cuentasMl.MAX_CUENTAS_NEGOCIO });
  } catch (e) { next(e); }
};

/*
 * PATCH /api/mercadolibre/cuentas/:id   { etiqueta?, prioridad?, tipo?, clientId?, activa?, syncActiva?, colchon?, gananciaPct?, gananciaTope? }
 *
 * Lo que el dueño ajusta de cada cuenta. La prioridad decide la principal (la más baja gana la última unidad);
 * `activa: false` la saca de los barridos y de la sincronización automática (las ventas se siguen tomando);
 * `syncActiva: false` pausa sólo el stock.
 */
const actualizarCuenta = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    const cuenta = await cuentasMl.cuentaDe(businessId, req.params.id);
    const b = req.body || {};
    const cambios = {};
    const error = (message) => Object.assign(new Error(message), { status: 400 });

    // Un objeto o un arreglo pasaría por String()/Number() y se guardaría como "[object Object]" o como 5.
    for (const campo of ['etiqueta', 'prioridad', 'colchon', 'gananciaPct', 'gananciaTope']) {
      if (b[campo] !== null && typeof b[campo] === 'object') throw error(`"${campo}" no es válido.`);
    }
    if (b.etiqueta !== undefined) {
      const e = String(b.etiqueta ?? '').trim();
      if (e.length > 60) throw error('La etiqueta puede tener hasta 60 caracteres.');
      cambios.etiqueta = e || null;
    }
    if (b.prioridad !== undefined) {
      const n = Number(b.prioridad);
      if (!Number.isInteger(n) || n < 1 || n > 99) throw error('La prioridad es un número entero entre 1 y 99 (la más baja es la principal).');
      cambios.prioridad = n;
    }
    if (b.tipo !== undefined) {
      if (!['propia', 'revendedor'].includes(b.tipo)) throw error('El tipo de cuenta es "propia" o "revendedor".');
      cambios.tipo = b.tipo;
    }
    if (b.clientId !== undefined) {
      if (b.clientId === null || b.clientId === '') cambios.clientId = null;
      else {
        const idCliente = Number(b.clientId);
        if (typeof b.clientId === 'object' || !Number.isInteger(idCliente) || idCliente <= 0) throw error('Ese cliente no existe en tu negocio.');
        const cliente = await Client.findOne({ where: { id: idCliente, businessId }, attributes: ['id'] });
        if (!cliente) throw error('Ese cliente no existe en tu negocio.');
        cambios.clientId = cliente.id;
      }
    }
    for (const campo of ['activa', 'syncActiva']) {
      if (b[campo] === undefined) continue;
      if (typeof b[campo] !== 'boolean') throw error(`"${campo}" es verdadero o falso.`);
      cambios[campo] = b[campo];
    }
    if (b.colchon !== undefined) {
      const n = Number(b.colchon);
      if (b.colchon === null || b.colchon === '') {
        const cfg = cuentasMl.configDe(cuenta);
        delete cfg.colchon;
        cambios.publicarConfig = JSON.stringify(cfg);
      } else {
        if (!Number.isInteger(n) || n < 0 || n > 1000) throw error('El colchón es un número entero entre 0 y 1000.');
        cambios.publicarConfig = JSON.stringify({ ...cuentasMl.configDe(cuenta), colchon: n });
      }
    }
    // La ganancia del revendedor (gananciaPct y gananciaTope, en publicarConfig). null o '' vuelve al valor de fábrica.
    for (const [campo, tope, nombre] of [['gananciaPct', 1000, 'La ganancia (%)'], ['gananciaTope', 1e7, 'El tope de ganancia']]) {
      if (b[campo] === undefined) continue;
      const cfg = cambios.publicarConfig ? JSON.parse(cambios.publicarConfig) : cuentasMl.configDe(cuenta);
      if (b[campo] === null || b[campo] === '') delete cfg[campo];
      else {
        const n = Number(b[campo]);
        if (!Number.isFinite(n) || n < 0 || n > tope) throw error(`${nombre} es un número entre 0 y ${tope}.`);
        cfg[campo] = n;
      }
      cambios.publicarConfig = JSON.stringify(cfg);
    }
    const avisos = [];
    const cambiaReparto = (cambios.prioridad !== undefined && cambios.prioridad !== cuenta.prioridad) || (cambios.tipo !== undefined && cambios.tipo !== cuenta.tipo);
    if (cambios.activa === false && cuenta.activa !== false) {
      avisos.push('Sus publicaciones siguen con el último stock: pausalas en Mercado Libre o dejala activa con la sincronización prendida.');
    }
    if (Object.keys(cambios).length) await cuenta.update(cambios);
    // Cambió quién es la principal o qué productos le tocan: cada cuenta se pone al día (la que perdió productos los deja en 0).
    // ML_BARRIDO=off es el interruptor de lo automático hacia ML (las pruebas lo apagan).
    if (cambiaReparto && process.env.ML_BARRIDO !== 'off') ml.sincronizarCuentasEnSegundoPlano(businessId);
    const cuentas = await listaDeCuentas(businessId);
    res.json({ ok: true, cuenta: cuentas.find((c) => c.id === cuenta.id), cuentas, avisos });
  } catch (e) { next(e); }
};

/*
 * GET/PUT /api/mercadolibre/productos/:id/cuentas   { cuentaIds: [1, 2] }
 *
 * En qué cuentas de ML se publica un producto (hasta 3). Sin asignaciones va sólo a la principal. Quitar una
 * cuenta pone en 0 lo que ese producto tiene publicado en ella. Ver mercadolibreCuentasService.asignarCuentas.
 */
const productoCuentas = async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ message: 'Producto no encontrado.' });
    res.json(await cuentasMl.cuentasDelProducto(req.auth.businessId, id));
  } catch (e) { next(e); }
};

const guardarProductoCuentas = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ message: 'Producto no encontrado.' });
    const r = await cuentasMl.asignarCuentas(id, req.body?.cuentaIds, { businessId });
    res.json({ ...r, ...await cuentasMl.cuentasDelProducto(businessId, r.productId) });
  } catch (e) { next(e); }
};

/*
 * GET/PUT /api/mercadolibre/productos/cuentas: la matriz producto × cuenta y su guardado en tanda (del dueño).
 * PUT /api/mercadolibre/pausas?cuentaId=  { variantIds, pausar }: pausa o reanuda variantes en UNA cuenta. Sin
 * cuentaId es 400 (no cae en la principal); la cuenta se valida contra el negocio y el alcance del revendedor.
 */
const productosPorCuenta = async (req, res, next) => {
  try { res.json(await cuentasMl.productosPorCuenta(req.auth.businessId)); } catch (e) { next(e); }
};

const guardarProductosPorCuenta = async (req, res, next) => {
  try { res.json(await cuentasMl.asignarEnTanda(req.auth.businessId, req.body?.cambios)); } catch (e) { next(e); }
};

const pausar = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    if (req.query.cuentaId === undefined || req.query.cuentaId === '') return res.status(400).json({ message: 'Falta la cuenta (cuentaId).' });
    const cuenta = await cuentasMl.cuentaDe(businessId, req.query.cuentaId, { alcance: cuentasMl.alcanceDe(req.auth) });
    res.json(await cuentasMl.pausarVariantes(cuenta, req.body?.variantIds, req.body?.pausar));
  } catch (e) { next(e); }
};

// GET /api/mercadolibre/auth-url  → devuelve la URL de autorización de ML
const authUrl = async (req, res, next) => {
  try {
    if (!ml.estaConfigurado()) {
      return res.status(400).json({ message: 'La integración con MercadoLibre no está configurada en el servidor.' });
    }
    /*
     * `?cuentaId=` reconecta esa cuenta; sin él se SUMA una cuenta (nunca reemplaza). El tope se mira ya acá:
     * que el dueño autorice en ML para enterarse después de que no entraba es lo peor de los dos mundos.
     */
    const pedida = req.query.cuentaId ? await cuentasMl.cuentaDe(req.auth.businessId, req.query.cuentaId) : null;
    if (!pedida) {
      const hay = (await cuentasMl.cuentasDelNegocio(req.auth.businessId)).length;
      if (hay >= cuentasMl.MAX_CUENTAS_NEGOCIO) {
        return res.status(409).json({ message: `Un negocio puede conectar hasta ${cuentasMl.MAX_CUENTAS_NEGOCIO} cuentas de Mercado Libre.` });
      }
    }
    /*
     * `?mover=<mt>`: el pase de una cuenta desde otro negocio. `mt` lo firma el callback cuando ML dijo que esa cuenta
     * ya está conectada (ver más abajo): inventar un mlUserId acá le sacaría la cuenta a otro negocio. Sólo al sumar.
     */
    let mover = null;
    if (!pedida && req.query.mover) {
      let mt = null;
      try { mt = verifyToken(String(req.query.mover)); } catch { /* firma inválida o vencido */ }
      if (mt?.tipo !== 'ml_mover' || mt.businessId !== req.auth.businessId || !/^\d{1,30}$/.test(String(mt.mlUserId))) {
        return res.status(400).json({ message: 'El pase de cuenta no es válido o venció. Volvé a conectar la cuenta.' });
      }
      mover = String(mt.mlUserId);
    }
    // El state sólo vale en el navegador que lo pidió: el callback es público y sin esto cualquiera podía mandarle el link a otro.
    const nonce = crypto.randomBytes(16).toString('base64url');
    res.cookie(COOKIE_OAUTH, nonce, { httpOnly: true, secure: isSecureRequest(req), sameSite: 'lax', path: RUTA_CALLBACK, maxAge: 10 * 60 * 1000 });
    res.json({ url: ml.urlAutorizacion(req.auth.businessId, { intencion: pedida ? pedida.id : 'nueva', mover, nonce }) });
  } catch (e) { next(e); }
};

// GET /api/mercadolibre/callback?code=...&state=businessId
// ML redirige acá después de que el usuario autoriza. Es una ruta pública
// (ML no manda nuestro JWT), por eso el businessId viaja en `state`.
const callback = async (req, res, next) => {
  let abierto = null;
  try {
    const { code, state, error, error_description: errorDescription } = req.query;
    const nonce = req.cookies?.[COOKIE_OAUTH];
    res.clearCookie(COOKIE_OAUTH, { path: RUTA_CALLBACK });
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
    abierto = ml.leerState(state);
    if (!abierto) {
      return volver({ ml_error: 'La autorización no es válida o venció. Reintentá desde la app.' });
    }
    // Y que haya salido de ESTE navegador: la cookie lleva el nonce cuyo hash firmó el state. Sin ella, otro negocio
    // podía mandarle su link a un vendedor ajeno y quedarse con su cuenta (o sacársela a quien la tenía).
    const huella = abierto.n && nonce ? ml.huellaDeNonce(nonce) : '';
    if (!huella || huella.length !== abierto.n.length || !crypto.timingSafeEqual(Buffer.from(huella), Buffer.from(abierto.n))) {
      return volver({ ml_error: 'La autorización no salió de este navegador. Reintentá desde la app.' });
    }

    // El verifier de PKCE vuelve adentro del state: es la mitad que prueba que
    // este `code` es del pedido que salió de acá y no de otro.
    const cuenta = await ml.conectarConCodigo({
      businessId: abierto.businessId, code, verifier: abierto.verifier, intencion: abierto.intencion, mover: abierto.mover,
    });
    // Se dice qué cuenta quedó conectada: la pantalla la resalta entre las del negocio.
    volver({ ml_ok: '1', cuenta: String(cuenta.id) });
  } catch (e) {
    // La cuenta está en otro negocio: la pantalla pregunta si se pasa y, si acepta, vuelve a autorizar con `?mover=`.
    if (e.codigo === 'ML_EN_OTRO_NEGOCIO' && abierto) {
      // `ml_mover` es un pase firmado para este negocio y este vendedor, de diez minutos: authUrl no acepta otra cosa.
      const pase = signToken({ tipo: 'ml_mover', businessId: abierto.businessId, mlUserId: e.mlUserId }, { expiresIn: '10m' });
      return res.redirect(`/plataformas/mercadolibre?${new URLSearchParams({ ml_mover: pase, nick: e.nickname || '' })}`);
    }
    const detalle = e.response?.data?.message || e.message;
    res.redirect(`/plataformas/mercadolibre?${new URLSearchParams({ ml_error: detalle })}`);
  }
};

// DELETE /api/mercadolibre/disconnect?cuentaId=  (o DELETE /api/mercadolibre/cuentas/:id)
// Con más de una cuenta hay que decir cuál: desconectar la principal por omisión sería borrar la que más vende.
const disconnect = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    let id = req.params.id ?? req.query.cuentaId ?? null;
    if (id === null) {
      const todas = await cuentasMl.cuentasDelNegocio(businessId);
      if (todas.length > 1) return res.status(400).json({ message: 'Elegí qué cuenta de Mercado Libre desconectar.' });
      // La única, aunque sea de un revendedor (que no es "la principal").
      id = todas[0]?.id ?? null;
    }
    const r = await cuentasMl.desconectar(businessId, id);
    const avisos = r.alPrincipal ? [`${r.alPrincipal} producto(s) que sólo iban a esta cuenta pasan a la principal: revisalos en la matriz.`] : [];
    res.json({ ok: true, avisos });
  } catch (e) { next(e); }
};

// GET /api/mercadolibre/preview  → qué cambiaría una sincronización (sin enviar nada)
const preview = async (req, res, next) => {
  try {
    const resultado = await ml.sincronizarStock(req.auth.businessId, { simular: true, cuentaId: await cuentaIdDe(req) });
    res.json(cuentasMl.paraElAlcance(req.auth, resultado));
  } catch (e) { next(errorDeMl(e)); }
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
    res.json(cuentasMl.paraElAlcance(req.auth, await ml.coberturaMl(req.auth.businessId, { cuentaId: await cuentaIdDe(req) })));
  } catch (e) { next(errorDeMl(e)); }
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
    return res.json(await ml.republicar(req.auth.businessId, { mlItemId, cuentaId: await cuentaIdDe(req) }));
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
    return res.json(await ml.reactivar(req.auth.businessId, { mlItemIds: ids, cuentaId: await cuentaIdDe(req) }));
  } catch (e) { return next(e); }
};

const sync = async (req, res, next) => {
  try {
    const { skus } = req.body || {};
    // Un `skus` que no es una lista (un texto, un objeto) no puede volverse "todo el catálogo".
    if (skus !== undefined && skus !== null
      && (!Array.isArray(skus) || skus.length > 5000 || skus.some((x) => typeof x !== 'string'))) {
      return res.status(400).json({ message: 'skus tiene que ser una lista de SKU (hasta 5000).' });
    }
    const resultado = await ml.sincronizarStock(req.auth.businessId, {
      cuentaId: await cuentaIdDe(req),
      simular: false,
      skus: Array.isArray(skus) && skus.length ? skus : null,
    });
    res.json(cuentasMl.paraElAlcance(req.auth, resultado));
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
    const cuentaId = await cuentaIdDe(req);
    const opciones = { dias: req.body?.dias, desde: req.body?.desde, tope: req.body?.tope, cuentaId };
    const trabajo = trabajos.iniciar(claveDe('ml-import', businessId, cuentaId), (avisar) => mlPedidos
      .importarPedidos(businessId, { ...opciones, onProgreso: avisar })
      .then((r) => ({ ok: true, ...r, mensaje: mensajeDeImportacion(r) })));
    res.status(202).json(trabajo);
  } catch (e) { next(e); }
};

/** Cómo viene la importación que está corriendo, o cómo terminó la última. */
const importarEstado = async (req, res, next) => {
  try {
    res.json(trabajos.estado(claveDe('ml-import', req.auth.businessId, await cuentaIdDe(req))));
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
  try {
    const p = await mlPublicar.parametros(req.auth.businessId, await cuentaIdDe(req));
    // El colchón es del dueño (cuánto se guarda para la principal): un revendedor no lo ve.
    res.json(cuentasMl.alcanceDe(req.auth) ? { ...p, colchon: null } : p);
  } catch (e) { next(e); }
};

const publicarGuardarParametros = async (req, res, next) => {
  try { res.json(await mlPublicar.guardarParametros(req.auth.businessId, req.body, await cuentaIdDe(req))); } catch (e) { next(e); }
};

const publicarVistaPrevia = async (req, res, next) => {
  try { res.json(await mlPublicar.vistaPrevia(req.auth.businessId, req.body || {}, { cuentaId: await cuentaIdDe(req) })); } catch (e) { next(e); }
};

const publicarCategorias = async (req, res, next) => {
  try { res.json(await mlFicha.buscarCategoriasDe(req.auth.businessId, req.query.q, { cuentaId: await cuentaIdDe(req) })); } catch (e) { next(e); }
};
const publicarCategoria = async (req, res, next) => {
  try { res.json(await mlFicha.categoriaDe(req.auth.businessId, req.params.categoriaId, { cuentaId: await cuentaIdDe(req) })); } catch (e) { next(e); }
};
const publicarFicha = async (req, res, next) => {
  try {
    // La ficha es compartida: un revendedor sólo lee la de los productos asignados a su cuenta.
    if (cuentasMl.alcanceDe(req.auth)) await mlPublicar.exigirProductosDeLaCuenta(await cuentasMl.cuentaDePedido(req), [req.params.skuAgrupador]);
    res.json(await mlFicha.obtenerFicha(req.auth.businessId, req.params.skuAgrupador));
  } catch (e) { next(e); }
};
const publicarGuardarFicha = async (req, res, next) => {
  try { res.json(await mlFicha.guardarFicha(req.auth.businessId, req.params.skuAgrupador, req.body || {}, { cuentaId: await cuentaIdDe(req) })); } catch (e) { next(e); }
};

// GET /mercadolibre/publicar/medidas?modelo=MLA1,MLA2&dominio=T_SHIRTS[&crudo=1]: lo que acepta ML para las guías (sólo lectura).
const publicarMedidas = async (req, res, next) => {
  try {
    const lista = (v) => String(v || '').split(',').filter(Boolean);
    res.json(await mlPublicar.medidasDeDominios(req.auth.businessId, { modelos: lista(req.query.modelo), dominios: lista(req.query.dominio), crudo: req.query.crudo === '1', cuentaId: await cuentaIdDe(req) }));
  } catch (e) { next(e); }
};

const publicarValidar = async (req, res, next) => {
  try { res.json(await mlPublicar.validar(req.auth.businessId, req.body || {}, { cuentaId: await cuentaIdDe(req) })); } catch (e) { next(e); }
};

const publicarUnificarColores = async (req, res, next) => {
  try {
    const pedido = req.body || {};
    mlPublicar.validarPedido(pedido);
    res.json(await mlPublicar.unificarColores(req.auth.businessId, pedido, { cuentaId: await cuentaIdDe(req) }));
  } catch (e) { next(e); }
};

const publicarDescuento = async (req, res, next) => {
  try {
    const pedido = req.body || {};
    mlPublicar.validarPedido(pedido);
    res.json(await mlPublicar.descontarPublicadas(req.auth.businessId, pedido, { cuentaId: await cuentaIdDe(req) }));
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
    const cuentaId = await cuentaIdDe(req);
    const trabajo = trabajos.iniciar(claveDe('ml-publicar', businessId, cuentaId), (avisar) => mlPublicar
      .publicar(businessId, pedido, { onProgreso: avisar, cuentaId })
      .then((r) => ({ ok: true, ...r })));
    res.status(202).json(trabajo);
  } catch (e) { next(e); }
};

/* Fotos de la tienda en las publicaciones que ya existen. `simular` (por defecto) sólo cuenta qué cambiaría. */
const publicarFotos = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    const simular = req.body?.simular !== false;
    const cuentaId = await cuentaIdDe(req);
    const clave = claveDe('ml-fotos', businessId, cuentaId);
    if (trabajos.estado(clave).estado === 'corriendo') return res.status(409).json({ message: 'Ya hay una pasada de fotos en curso: esperá a que termine.' });
    return res.status(202).json(trabajos.iniciar(clave, (avisar) => mlPublicar
      .sincronizarFotos(businessId, { simular, onProgreso: avisar, cuentaId })
      .then((r) => ({ ok: true, ...r }))));
  } catch (e) { return next(e); }
};

/* Guía de talles de ML en las publicaciones que ya existen. `simular` (por defecto) no crea ni escribe nada. */
const publicarGuias = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    const simular = req.body?.simular !== false;
    const cuentaId = await cuentaIdDe(req);
    const clave = claveDe('ml-guias', businessId, cuentaId);
    if (trabajos.estado(clave).estado === 'corriendo') return res.status(409).json({ message: 'Ya hay una pasada de guías en curso: esperá a que termine.' });
    return res.status(202).json(trabajos.iniciar(clave, (avisar) => mlPublicar
      .asignarGuiasPublicadas(businessId, { simular, onProgreso: avisar, cuentaId })
      .then((r) => ({ ok: true, ...r }))));
  } catch (e) { return next(e); }
};

const publicarGuiasEstado = async (req, res, next) => {
  try { res.json(trabajos.estado(claveDe('ml-guias', req.auth.businessId, await cuentaIdDe(req)))); } catch (e) { next(e); }
};

const publicarFotosEstado = async (req, res, next) => {
  try { res.json(trabajos.estado(claveDe('ml-fotos', req.auth.businessId, await cuentaIdDe(req)))); } catch (e) { next(e); }
};

const publicarEstado = async (req, res, next) => {
  try { res.json(trabajos.estado(claveDe('ml-publicar', req.auth.businessId, await cuentaIdDe(req)))); } catch (e) { next(e); }
};

/*
 * "Mis publicaciones" y la calculadora de precios. Ver mercadolibreAdminService.
 * Todo contesta en el pedido salvo aplicar precios, que va como trabajo.
 */
const admin = (fn) => async (req, res, next) => {
  try { res.json(await fn(req.auth.businessId, req, await cuentaIdDe(req))); } catch (e) { next(mlAdmin.conMotivo(e)); }
};

const adminListar = admin((negocio, { query }, cuentaId) => mlAdmin.listar(negocio, {
  buscar: String(query.buscar || ''), conProblemas: query.conProblemas === '1', fresco: query.fresco === '1',
  pagina: query.pagina, porPagina: query.porPagina, cuentaId,
}));
const adminDescripcion = admin((negocio, { params }, cuentaId) => mlAdmin.leerDescripcion(negocio, params.itemId, cuentaId));
const adminGuardarDescripcion = admin((negocio, { body }, cuentaId) => mlAdmin.guardarDescripcion(negocio, { ...(body || {}), cuentaId }));
const adminNombre = admin((negocio, { body }, cuentaId) => mlAdmin.renombrar(negocio, { ...(body || {}), cuentaId }));
const adminVincular = admin((negocio, { body }, cuentaId) => mlAdmin.vincular(negocio, { ...(body || {}), cuentaId }));
const adminDesvincular = admin((negocio, { body }, cuentaId) => mlAdmin.desvincular(negocio, { ...(body || {}), cuentaId }));
const adminEstado = admin((negocio, { body }, cuentaId) => mlAdmin.cambiarEstado(negocio, { ...(body || {}), cuentaId }));
const adminColores = admin((negocio, { body }, cuentaId) => mlAdmin.unificarColores(negocio, { ...(body || {}), cuentaId }));
const adminCalcular = admin((negocio, { body }, cuentaId) => mlAdmin.calcular(negocio, { ...(body || {}), cuentaId }));
const adminPreciosVista = admin((negocio, { body }, cuentaId) => mlAdmin.vistaPreviaPrecios(negocio, { ...(body || {}), cuentaId }));

const adminPreciosAplicar = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    const cuentaId = await cuentaIdDe(req);
    const plan = await mlAdmin.prepararPrecios(businessId, { ...(req.body || {}), cuentaId });
    const clave = claveDe('ml-precios', businessId, cuentaId);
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
  try { res.json(trabajos.estado(claveDe('ml-precios', req.auth.businessId, await cuentaIdDe(req)))); } catch (e) { next(e); }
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

/*
 * GET /api/mercadolibre/stock?cuentaId=&buscar=&pagina=&porPagina=
 *
 * Lo que la cuenta puede vender (disponible menos margen y colchón) y su precio mayorista. Es lo que ve el
 * revendedor del stock: nunca el costo ni lo que hay en cada local. Ver mercadolibreRevendedorService.
 */
const stockDeLaCuenta = async (req, res, next) => {
  try {
    const cuenta = await cuentasMl.cuentaDePedido(req);
    if (!cuenta) return res.status(400).json({ message: 'No hay una cuenta de MercadoLibre conectada.' });
    res.json(await revendedor.stockDeLaCuenta(cuenta, req.query));
  } catch (e) { next(e); }
};

/*
 * GET /api/mercadolibre/cuentas/:id/liquidacion?desde=AAAA-MM-DD&hasta=AAAA-MM-DD
 *
 * Lo despachado de una cuenta de revendedor en el período, a precio mayorista: el reporte para cobrarle. No
 * carga nada a la cuenta corriente (ver el aviso del reporte). Es del dueño: el candado le cierra la ruta al revendedor.
 */
const liquidacion = async (req, res, next) => {
  try {
    const cuenta = await cuentasMl.cuentaDe(req.auth.businessId, req.params.id, { alcance: cuentasMl.alcanceDe(req.auth) });
    res.json(await revendedor.liquidacion(cuenta, req.query));
  } catch (e) { next(e); }
};

// ── Vínculos manuales SKU ↔ publicación ──────────────────────────
const listLinks = async (req, res, next) => {
  try {
    const cuenta = await cuentasMl.cuentaDePedido(req);
    const links = await MercadoLibreLink.findAll({
      where: { businessId: req.auth.businessId, ...(cuenta ? await cuentasMl.filtroDeCuenta(cuenta) : {}) }, order: [['sku', 'ASC']],
    });
    res.json(links);
  } catch (e) { next(e); }
};

const upsertLink = async (req, res, next) => {
  try {
    const { sku, mlItemId, mlVariationId, titulo } = req.body;
    if (!sku || !mlItemId) return res.status(400).json({ message: 'sku y mlItemId son obligatorios.' });

    const cuenta = await cuentasMl.cuentaDePedido(req);
    if (!cuenta) return res.status(400).json({ message: 'No hay una cuenta de MercadoLibre conectada.' });
    const [link, creado] = await ml.guardarVinculo(cuenta, String(sku).trim(), {
      mlItemId: String(mlItemId).trim(),
      mlVariationId: mlVariationId ? String(mlVariationId).trim() : null,
      titulo: titulo || null,
    }, { actualizar: true });
    res.status(creado ? 201 : 200).json(link);
  } catch (e) { next(e); }
};

const deleteLink = async (req, res, next) => {
  try {
    const borrados = await MercadoLibreLink.destroy({
      where: { id: req.params.id, businessId: req.auth.businessId, ...cuentasMl.filtroDeAlcance(req.auth) },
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

module.exports = { status, listarCuentas, actualizarCuenta, stockDeLaCuenta, liquidacion, productoCuentas, guardarProductoCuentas, productosPorCuenta, guardarProductosPorCuenta, pausar, authUrl, callback, disconnect, preview, sync, importarPedidos, getLocales, setLocales, listLinks, upsertLink, deleteLink, notificacion, cobertura, republicar, reactivar, importarEstado,
  publicarParametros, publicarGuardarParametros, publicarVistaPrevia, publicarCategorias, publicarCategoria, publicarFicha, publicarGuardarFicha, publicarMedidas, publicarValidar, publicarDescuento, publicarUnificarColores, publicarTanda, publicarEstado, publicarFotos, publicarFotosEstado, publicarGuias, publicarGuiasEstado,
  adminVincular, adminDesvincular, adminListar, adminDescripcion, adminGuardarDescripcion, adminNombre, adminEstado, adminColores, adminCalcular, adminPreciosVista, adminPreciosAplicar, adminPreciosEstado };
