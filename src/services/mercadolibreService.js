/*
 * Integración con MercadoLibre — sincronización de stock por SKU.
 *
 * Alcance deliberadamente acotado: NO crea ni edita publicaciones, no toca
 * precios ni descripciones. Solo empuja la cantidad disponible de Stocker
 * hacia las publicaciones de ML que matcheen por SKU.
 *
 * El matcheo usa, en orden:
 *   1. El vínculo manual guardado en mercadolibre_links (si el usuario lo fijó).
 *   2. El campo `seller_custom_field` de la publicación (el "SKU" que ML
 *      muestra en el panel del vendedor).
 *   3. El atributo SELLER_SKU de la publicación o de cada variación.
 *
 * OAuth: el access_token dura 6h. El refresh_token dura 6 meses PERO se rota
 * en cada refresh — hay que guardar el nuevo o perdés el acceso.
 *
 * Variables de entorno necesarias:
 *   ML_CLIENT_ID       — App ID de tu aplicación en developers.mercadolibre.com.ar
 *   ML_CLIENT_SECRET   — Secret de la app
 *   ML_REDIRECT_URI    — Redirect URI registrada (ej. https://tu-back.railway.app/api/mercadolibre/callback)
 */

const { NO_ES_FERIA } = require('../utils/feria');
const crypto = require('crypto');
const https = require('https');
const axios = require('axios');
const { MercadoLibreAccount, MercadoLibreLink, ProductVariant, Product, VariantStock, Business } = require('../models');
const cuentas = require('./mercadolibreCuentasService');
const stockService = require('./stockService');
const packService = require('./packService');
const { variantesPublicables, cantidadesPublicables } = require('./stockPublicableService');
const { signToken, verifyToken } = require('../utils/jwt');
const { log, sinDatos } = require('../utils/logger');

const ML_AUTH = 'https://auth.mercadolibre.com.ar';
const ML_API  = 'https://api.mercadolibre.com';

/*
 * ── El cliente HTTP hacia Mercado Libre ───────────────────────────
 *
 * Agente propio y no el global, por tres razones que se pagan con un catálogo
 * de doscientas publicaciones:
 *
 *   · TIMEOUT. Sin él, una petición que queda colgada frena la sincronización
 *     entera hasta que el sistema operativo la corte, que pueden ser minutos.
 *     Con doscientas publicaciones, una sola alcanza para que el usuario vea un
 *     spinner eterno y recargue, disparando una segunda sincronización encima.
 *
 *   · CONCURRENCIA ACOTADA. Se mandan varias a la vez, pero pocas: ML tiene
 *     límite de peticiones y pasarse devuelve 429 para todas. `maxSockets` es
 *     el techo real, no una sugerencia.
 *
 *   · LISTENERS. Node avisa cuando un emisor pasa de diez listeners del mismo
 *     tipo, y un socket keep-alive que atiende cientos de peticiones seguidas
 *     los acumula de a poco. Ese aviso —"MaxListenersExceededWarning: 11
 *     timeout listeners"— apareció sincronizando 204 publicaciones. No rompe
 *     nada: es un aviso, y la sincronización termina igual.
 *
 *     Se sube el techo SOBRE NUESTRO AGENTE y no globalmente, que sería tapar
 *     el aviso para todo el proceso. Acá sabemos cuántos esperamos: como mucho
 *     unos pocos por socket concurrente. Si algún día se acumulan de verdad,
 *     el aviso vuelve a aparecer y esa es la señal que se quiere conservar.
 *
 * Lo que de verdad achica el problema no es esto: es mandar menos peticiones.
 * Ver `sincronizarStock`, que sólo escribe lo que cambió, y la selección por
 * SKU, que deja elegir qué sincronizar en vez de barrer el catálogo entero.
 */
const CONCURRENCIA = Number(process.env.ML_CONCURRENCIA) || 4;
const TIMEOUT_MS = Number(process.env.ML_TIMEOUT_MS) || 20000;

const agenteML = new https.Agent({
  keepAlive: true,
  maxSockets: CONCURRENCIA,
  // Un socket ocioso más de 30s lo cierra ML igual: soltarlo antes evita
  // reusar uno muerto y comerse un ECONNRESET en la primera petición.
  keepAliveMsecs: 15000,
  timeout: TIMEOUT_MS,
});
agenteML.setMaxListeners(CONCURRENCIA * 8);

const httpML = axios.create({ timeout: TIMEOUT_MS, httpsAgent: agenteML });

/*
 * Corre `fn` sobre cada elemento, de a `limite` a la vez.
 *
 * Doscientas peticiones de a una son doscientas idas y vueltas en serie: a
 * 300ms cada una, un minuto entero con el usuario esperando. De a cuatro es el
 * mismo trabajo en un cuarto del tiempo, y cuatro es un número que ML tolera
 * sin devolver 429.
 *
 * No usa `Promise.all` sobre todo el arreglo: eso largaría doscientas a la vez,
 * que es exactamente cómo se llega al límite de peticiones y a que ML rechace
 * la mitad.
 */
async function enParalelo(items, limite, fn) {
  const resultados = new Array(items.length);
  let siguiente = 0;

  const obrero = async () => {
    for (;;) {
      const i = siguiente++;
      if (i >= items.length) return;
      resultados[i] = await fn(items[i], i);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(limite, items.length) }, obrero),
  );
  return resultados;
}

// El callback tiene que caer en el FRONT, que es el único servicio con dominio
// público: desde ahí el proxy lo reenvía al backend por la red privada. Si no
// se define ML_REDIRECT_URI, se arma con el dominio compartido del proyecto.
//
// Ojo: MercadoLibre compara esta URL carácter por carácter contra la que
// tengas registrada en developers.mercadolibre.com.ar. Si no coinciden
// exactamente, rechaza la autorización.
function redirectUri() {
  if (process.env.ML_REDIRECT_URI) return process.env.ML_REDIRECT_URI;
  const dominio = process.env.FRONTEND_DOMAIN || process.env.FRONTEND_URL;
  if (!dominio) return null;
  const base = /^https?:\/\//i.test(dominio) ? dominio : `https://${dominio}`;
  return `${base.replace(/\/+$/, '')}/api/mercadolibre/callback`;
}

function config() {
  return {
    clientId:     process.env.ML_CLIENT_ID,
    clientSecret: process.env.ML_CLIENT_SECRET,
    redirectUri:  redirectUri(),
  };
}

function estaConfigurado() {
  const c = config();
  return Boolean(c.clientId && c.clientSecret && c.redirectUri);
}

// ── OAuth ─────────────────────────────────────────────────────────

/** URL a la que mandamos al usuario para que autorice la app. */
// `state` viaja de ida y vuelta para saber de qué negocio es el callback.
//
// Va firmado y no en crudo: con el businessId a la vista (un entero chico),
// cualquiera podía pedirle a ML un `code` de su propia cuenta y después armar
// a mano .../callback?code=<suyo>&state=<id de la víctima>, dejando su cuenta
// de MercadoLibre enganchada al negocio de otro. Al firmarlo, un state que no
// haya salido de acá no valida. Los 10 minutos acotan la ventana de reuso.
/*
 * ── PKCE ──────────────────────────────────────────────────────────
 *
 * Se manda un `code_challenge` en la ida y el `code_verifier` en la vuelta.
 * MercadoLibre los cruza y así el `code` que viaja por la barra del navegador
 * no le sirve a nadie más: sin el verifier no se canjea por un token.
 *
 * Va apagado salvo que se pida con ML_PKCE=1, y tiene que coincidir con el
 * tilde "Requiere PKCE" del panel de la aplicación. Los dos lados van juntos:
 * con el tilde puesto y sin mandar el challenge, la autorización falla para
 * todas las cuentas por igual; al revés, mandarlo cuando la app no lo espera
 * es meter un campo que MercadoLibre no pidió en el único momento del flujo
 * que no se puede probar sin una cuenta real.
 *
 * O sea: primero el tilde en el panel, después la variable. Nunca al revés.
 *
 * El verifier viaja adentro del `state`, que va firmado y dura diez minutos.
 * Es un compromiso conocido: quien pueda leer el state lee el verifier. Se
 * acepta porque acá el PKCE es una defensa de más y no la única —el canje
 * pide igual el client_secret, que no sale del servidor—, y porque la
 * alternativa, guardarlo del lado del servidor, se rompe con dos instancias o
 * con un deploy en el medio de la autorización. Un usuario que quedó a mitad
 * de camino porque justo se reinició el proceso es peor que esto.
 */
function usaPkce() {
  return process.env.ML_PKCE === '1';
}

function generarPkce() {
  const verifier = crypto.randomBytes(32).toString('base64url'); // 43 caracteres
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/*
 * `intencion` dice para qué se autoriza: 'nueva' (sumar una cuenta) o el id de la cuenta que se reconecta.
 * Va firmada con el resto: el callback no puede decidir por su cuenta qué cuenta pisar.
 */
function firmarState(businessId, verifier = null, intencion = 'nueva', mover = null, nonce = null) {
  const payload = { tipo: 'ml_oauth', businessId, i: intencion === 'nueva' ? 'nueva' : Number(intencion) };
  if (verifier) payload.v = verifier;
  // Ata el state al navegador que lo pidió: el callback exige la cookie con el nonce (ver huellaDeNonce).
  if (nonce) payload.n = huellaDeNonce(nonce);
  // `mover`: el vendedor que el usuario ya aceptó pasar desde otro negocio. Firmado, el callback no lo puede inventar.
  if (mover) payload.m = mover;
  return signToken(payload, { expiresIn: '10m' });
}

const huellaDeNonce = (nonce) => crypto.createHash('sha256').update(String(nonce || '')).digest('hex');

function leerState(state) {
  try {
    const payload = verifyToken(String(state || ''));
    if (payload?.tipo !== 'ml_oauth') return null;
    const businessId = Number(payload.businessId) || null;
    if (!businessId) return null;
    // El verifier puede no estar: un state emitido antes de que existiera PKCE
    // y usado dentro de sus diez minutos. Se deja pasar sin él.
    // Un state anterior a las cuentas múltiples no trae intención: es 'nueva'.
    const intencion = Number.isInteger(payload.i) && payload.i > 0 ? payload.i : 'nueva';
    const mover = typeof payload.m === 'string' && /^\d{1,30}$/.test(payload.m) ? payload.m : null;
    return { businessId, verifier: payload.v || null, intencion, mover, n: typeof payload.n === 'string' ? payload.n : null };
  } catch {
    return null; // firma inválida, vencido o manipulado
  }
}

function urlAutorizacion(businessId, { intencion = 'nueva', mover = null, nonce = null } = {}) {
  const c = config();
  const pkce = usaPkce() ? generarPkce() : null;
  const params = new URLSearchParams({
    response_type: 'code',
    client_id:     c.clientId,
    redirect_uri:  c.redirectUri,
    state:         firmarState(businessId, pkce?.verifier || null, intencion, mover, nonce),
  });
  if (pkce) {
    params.set('code_challenge', pkce.challenge);
    params.set('code_challenge_method', 'S256');
  }
  return `${ML_AUTH}/authorization?${params}`;
}

/** Canjea el `code` del callback por tokens y guarda la cuenta. */
async function conectarConCodigo({ businessId, code, verifier = null, intencion = 'nueva', mover = null }) {
  const c = config();
  const cuerpo = {
    grant_type:    'authorization_code',
    client_id:     c.clientId,
    client_secret: c.clientSecret,
    code,
    redirect_uri:  c.redirectUri,
  };
  // El verifier sólo si la ida llevó challenge. Mandarlo vacío es peor que no
  // mandarlo: MercadoLibre lo compara igual y no coincide con nada.
  if (verifier) cuerpo.code_verifier = verifier;

  const { data } = await httpML.post(`${ML_API}/oauth/token`, new URLSearchParams(cuerpo),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });

  const perfil = await httpML.get(`${ML_API}/users/me`, {
    headers: { Authorization: `Bearer ${data.access_token}` },
  }).then((r) => r.data).catch(() => ({}));

  const valores = {
    businessId,
    mlUserId:      String(data.user_id || perfil.id || ''),
    nickname:      perfil.nickname || null,
    accessToken:   data.access_token,
    refreshToken:  data.refresh_token,
    tokenExpiraEn: new Date(Date.now() + (data.expires_in || 21600) * 1000),
    ultimoError:   null,
  };
  if (!valores.mlUserId) throw Object.assign(new Error('Mercado Libre no dijo qué cuenta se autorizó. Reintentá.'), { status: 502 });

  /*
   * Un negocio puede tener varias cuentas: autorizar NO reemplaza la que había.
   *   · si ese vendedor ya está en este negocio, se reconecta esa fila (tokens nuevos);
   *   · si está en OTRO negocio, se rechaza (ML_EN_OTRO_NEGOCIO) y la pantalla pregunta; si el usuario acepta vuelve
   *     con `mover` y recién ahí se le saca al otro negocio (la notificación manda las ventas al negocio de su user_id).
   *     Si ese negocio ya no existe, pasa sola;
   *   · si no está, es una cuenta nueva (con tope), o —si se pidió reconectar una— tiene que ser la misma de ML.
   */
  // Con repetidos de antes de v4.40 gana la fila de este negocio.
  const filas = await MercadoLibreAccount.findAll({ where: { mlUserId: valores.mlUserId }, order: [['id', 'ASC']] });
  const previa = filas.find((f) => f.businessId === businessId);
  const ajenas = filas.filter((f) => f.businessId !== businessId);
  if (previa) {
    // Reconectar A autorizando al vendedor de B no es reconectar A (y devolvería B como si lo fuera).
    if (intencion !== 'nueva' && previa.id !== Number(intencion)) {
      throw Object.assign(new Error(
        `Autorizaste otra cuenta de Mercado Libre (${valores.nickname || valores.mlUserId}) y no la que querías reconectar. `
        + 'Para sumar una cuenta distinta, usá "Agregar cuenta".',
      ), { status: 409 });
    }
    await previa.update(valores);
    return previa;
  }

  if (ajenas.length) {
    if (intencion !== 'nueva') {
      throw Object.assign(new Error(
        `Autorizaste otra cuenta de Mercado Libre (${valores.nickname || valores.mlUserId}) y no la que querías reconectar. `
        + 'Para sumar una cuenta distinta, usá "Agregar cuenta".',
      ), { status: 409 });
    }
    const negocios = await Business.findAll({ where: { id: ajenas.map((f) => f.businessId) }, attributes: ['id'] });
    if (negocios.length && mover !== valores.mlUserId) {
      // Sin pistas del otro negocio: la URL de vuelta queda en el historial y en los logs del proxy.
      throw Object.assign(new Error('Esa cuenta de Mercado Libre está conectada a otro negocio de Stocker.'), {
        status: 409, codigo: 'ML_EN_OTRO_NEGOCIO', mlUserId: valores.mlUserId, nickname: valores.nickname,
      });
    }
    // El tope de este negocio se mira ANTES de sacarla del otro: si no entra, allá sigue conectada.
    if ((await cuentas.cuentasDelNegocio(businessId)).length >= cuentas.MAX_CUENTAS_NEGOCIO) {
      throw Object.assign(new Error(`Un negocio puede conectar hasta ${cuentas.MAX_CUENTAS_NEGOCIO} cuentas de Mercado Libre.`), { status: 409 });
    }
    // shortcut: desconectar allá y crear acá no son atómicos; si el create falla la cuenta queda libre y reintentar la conecta sin conflicto.
    let pedidosAbiertos = 0;
    for (const f of ajenas) pedidosAbiertos += (await cuentas.desconectar(f.businessId, f.id, { forzar: true })).pedidosAbiertos || 0;
    log.warn('mercadolibre', 'cuenta de ML pasada de negocio', { desde: ajenas.map((f) => f.businessId), hacia: businessId, pedidosAbiertos });
  }

  if (intencion !== 'nueva') {
    const objetivo = await MercadoLibreAccount.findOne({ where: { id: intencion, businessId } });
    if (!objetivo) throw Object.assign(new Error('La cuenta que querías reconectar ya no existe.'), { status: 404 });
    if (objetivo.mlUserId) {
      throw Object.assign(new Error(
        `Autorizaste otra cuenta de Mercado Libre (${valores.nickname || valores.mlUserId}) y no la de ${objetivo.nickname || objetivo.mlUserId}. `
        + 'Para sumar una cuenta distinta, usá "Agregar cuenta".',
      ), { status: 409 });
    }
    await objetivo.update(valores);
    return objetivo;
  }

  const existentes = await cuentas.cuentasDelNegocio(businessId);
  if (existentes.length >= cuentas.MAX_CUENTAS_NEGOCIO) {
    throw Object.assign(new Error(`Un negocio puede conectar hasta ${cuentas.MAX_CUENTAS_NEGOCIO} cuentas de Mercado Libre.`), { status: 409 });
  }
  try {
    const nueva = await MercadoLibreAccount.create({
      // Las cuentas que no son la primera entran con el stock apagado: hasta asignar productos en la matriz, el barrido pondría en 0 todo su catálogo.
      ...valores, tipo: 'propia', syncActiva: existentes.length === 0, prioridad: existentes.length ? Math.max(...existentes.map((c) => c.prioridad || 1)) + 1 : 1,
    });
    // Contar y crear no es atómico: dos autorizaciones a la vez pueden pasar el tope. Sobrevive la de id más bajo y
    // las que quedan después de la quinta se deshacen (nunca se borran las dos).
    const ids = (await MercadoLibreAccount.findAll({ where: { businessId }, attributes: ['id'], order: [['id', 'ASC']] })).map((c) => c.id);
    if (ids.indexOf(nueva.id) >= cuentas.MAX_CUENTAS_NEGOCIO) {
      await nueva.destroy();
      throw Object.assign(new Error(`Un negocio puede conectar hasta ${cuentas.MAX_CUENTAS_NEGOCIO} cuentas de Mercado Libre.`), { status: 409 });
    }
    return nueva;
  } catch (e) {
    if (e.name === 'SequelizeUniqueConstraintError') {
      throw Object.assign(new Error('Esa cuenta de Mercado Libre ya está conectada.'), { status: 409 });
    }
    throw e;
  }
}

const MARGEN_RENOVACION_MS = 5 * 60 * 1000; // renovamos 5 min antes de que expire

/*
 * Renovaciones en curso, por cuenta.
 *
 * El refresh_token de ML es de UN SOLO USO: al canjearlo, el anterior queda
 * muerto. Y las renovaciones llegan de a montones, no de a una: el token dura
 * seis horas, y cuando vence, lo que despierta al sistema suele ser una ráfaga
 * de notificaciones —ML manda hasta ocho por venta— que entran en paralelo
 * como pedidos HTTP distintos. Las ocho leen el mismo refresh_token vencido y
 * las ocho lo canjean: gana una y las otras siete reciben `invalid_grant`,
 * escriben "Reconectá la cuenta" en la pantalla del cliente y lo mandan a
 * rehacer una autorización que no hacía falta.
 *
 * Con esto, la primera que llega hace el canje y las demás esperan SU
 * resultado en vez de pedir otro. Es por proceso, no por base: alcanza para el
 * caso real —un servicio, muchas peticiones—, y el `catch` de abajo cubre lo
 * que esto no puede cubrir.
 */
const renovaciones = new Map();

function estaVigente(cuenta) {
  return Boolean(cuenta.accessToken)
    && Boolean(cuenta.tokenExpiraEn)
    && new Date(cuenta.tokenExpiraEn).getTime() - MARGEN_RENOVACION_MS > Date.now();
}

/**
 * Devuelve un access_token válido, renovándolo si está por vencer.
 * OJO: ML rota el refresh_token en cada renovación, por eso lo persistimos.
 */
async function tokenValido(cuenta) {
  if (estaVigente(cuenta)) return cuenta.accessToken;
  if (!cuenta.refreshToken) throw new Error('La cuenta de MercadoLibre no está conectada. Volvé a autorizar la app.');

  const enCurso = renovaciones.get(cuenta.id);
  if (enCurso) return enCurso;

  const promesa = renovarToken(cuenta).finally(() => renovaciones.delete(cuenta.id));
  renovaciones.set(cuenta.id, promesa);
  return promesa;
}

async function renovarToken(cuenta) {
  const c = config();
  try {
    const { data } = await httpML.post(`${ML_API}/oauth/token`, new URLSearchParams({
      grant_type:    'refresh_token',
      client_id:     c.clientId,
      client_secret: c.clientSecret,
      refresh_token: cuenta.refreshToken,
    }), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });

    await cuenta.update({
      accessToken:   data.access_token,
      refreshToken:  data.refresh_token || cuenta.refreshToken,
      tokenExpiraEn: new Date(Date.now() + (data.expires_in || 21600) * 1000),
      ultimoError:   null,
    });
    return data.access_token;
  } catch (err) {
    /*
     * Antes de dar la cuenta por caída, mirar si otro ya la renovó.
     *
     * El candado de arriba es por proceso: con dos instancias del backend, o
     * con el barrido y un webhook cayendo en instancias distintas, las dos
     * pueden canjear el mismo refresh_token y una va a fallar aunque la cuenta
     * haya quedado perfectamente conectada. Releer la fila lo distingue: si
     * hay un access_token vigente, esto no fue una desconexión sino una
     * carrera, y la respuesta correcta es usar el token que ya está.
     */
    try {
      await cuenta.reload();
      if (estaVigente(cuenta)) {
        log.warn('mercadolibre', 'renovación en carrera: ya había un token vigente', { cuenta: cuenta.id });
        return cuenta.accessToken;
      }
    } catch { /* si ni releer se puede, sigue el error original */ }

    const detalle = err.response?.data?.message || err.message;
    await cuenta.update({ ultimoError: `Renovación de token falló: ${detalle}` });
    throw new Error(`No se pudo renovar el acceso a MercadoLibre: ${detalle}. Reconectá la cuenta.`);
  }
}

// ── Publicaciones ─────────────────────────────────────────────────

/*
 * Qué publicaciones se traen: activas Y pausadas.
 *
 * Una publicación que se quedó sin stock no desaparece: Mercado Libre la pausa
 * con el sub estado out_of_stock, y cuando se le vuelve a mandar stock la
 * reactiva sola. Buscando sólo las activas, justo las que había que reponer
 * nunca entraban en la sincronización: quedaban pausadas para siempre aunque
 * en el local hubiera mercadería. Las finalizadas no se traen: no aceptan
 * cambios.
 */
const ESTADOS_A_TRAER = ['active', 'paused'];
/*
 * El checklist mira además las finalizadas. No aceptan cambios de stock —eso
 * lo decide ML, que sólo deja republicarlas—, pero son justo las que hay que
 * ver: una publicación vieja que quedó cerrada es stock que no se está
 * ofreciendo y que, sin esta lista, no aparece en ningún lado.
 */
const ESTADOS_CON_FINALIZADAS = [...ESTADOS_A_TRAER, 'closed'];
const TAM_PAGINA_SCAN = 100;
const ESPERA_CONFLICTO_MS = Number(process.env.ML_ESPERA_CONFLICTO_MS) || 1500;

/*
 * Todos los ids del vendedor en un estado.
 *
 * Con offset, ML corta en 1000: un catálogo más grande quedaba a medias sin
 * ningún aviso. El modo scan no tiene tope; su scroll_id vence a los 5
 * minutos, así que primero se juntan los ids y recién después se piden los
 * detalles. Si la cuenta no acepta scan, se vuelve al offset de antes.
 */
async function idsDelVendedor(cuenta, headers, status) {
  const url = `${ML_API}/users/${cuenta.mlUserId}/items/search`;
  const ids = [];
  try {
    let scrollId = null;
    for (let vuelta = 0; vuelta < 5000; vuelta++) {
      const params = { search_type: 'scan', limit: TAM_PAGINA_SCAN, status };
      if (scrollId) params.scroll_id = scrollId;
      const { data } = await httpML.get(url, { headers, params });
      const lote = Array.isArray(data?.results) ? data.results : [];
      if (!lote.length) break;
      ids.push(...lote);
      if (!data.scroll_id) break;
      scrollId = data.scroll_id;
    }
    return ids;
  } catch (err) {
    const st = err.response?.status;
    if (ids.length || !st || st === 429 || st >= 500) throw err;
  }
  for (let offset = 0; offset < 1000; offset += 50) {
    const { data } = await httpML.get(url, { headers, params: { status, limit: 50, offset } });
    const lote = Array.isArray(data?.results) ? data.results : [];
    ids.push(...lote);
    if (!lote.length || ids.length >= (data.paging?.total || 0)) break;
  }
  return ids;
}

/*
 * El detalle de las publicaciones, de a 20.
 *
 * `include_attributes=all` es lo que trae los atributos de cada variación, y
 * ahí está su SKU (SELLER_SKU). Sin él las variaciones llegaban sin SKU y esas
 * publicaciones nunca se sincronizaban.
 *
 * ML reemplaza /items?ids= por /items/bulk (hay que migrar antes del
 * 25/10/2026). Se usa bulk y, si la cuenta todavía no lo tiene o responde algo
 * que no se entiende, el multiget de siempre: las dos respuestas se leen igual.
 */
async function traerItems(ids, headers) {
  const items = [];
  let usarBulk = true;
  const leer = (data) => (Array.isArray(data) ? data : [])
    .filter((e) => Number(e?.status_code ?? e?.code) === 200 && e.body)
    .map((e) => e.body);
  for (let i = 0; i < ids.length; i += 20) {
    const params = { ids: ids.slice(i, i + 20).join(','), include_attributes: 'all' };
    let leidos = null;
    if (usarBulk) {
      try {
        const { data } = await httpML.get(`${ML_API}/items/bulk`, { headers, params });
        leidos = leer(data);
        if (!leidos.length) { leidos = null; usarBulk = false; }
      } catch (err) {
        const st = err.response?.status;
        if (!st || st === 429 || st >= 500) throw err;
        usarBulk = false;
      }
    }
    if (!leidos) {
      const { data } = await httpML.get(`${ML_API}/items`, { headers, params });
      leidos = leer(data);
    }
    items.push(...leidos);
  }

  // Si igual faltan los atributos de las variaciones, se piden de a una.
  const incompletas = items.filter((it) => it.variations?.length
    && it.variations.every((v) => !Array.isArray(v.attributes)));
  const completas = await enParalelo(incompletas, CONCURRENCIA, async (it) => {
    try {
      const { data } = await httpML.get(`${ML_API}/items/${it.id}`, { headers, params: { include_attributes: 'all' } });
      return data;
    } catch { return null; }
  });
  incompletas.forEach((it, k) => {
    if (Array.isArray(completas[k]?.variations)) it.variations = completas[k].variations;
  });
  return items;
}

/** Trae las publicaciones del vendedor con su SKU: activas, pausadas y, si se pide, finalizadas. */
async function listarPublicaciones(cuenta, { incluirFinalizadas = false } = {}) {
  const token = await tokenValido(cuenta);
  const headers = { Authorization: `Bearer ${token}` };
  const ids = new Set();
  for (const status of (incluirFinalizadas ? ESTADOS_CON_FINALIZADAS : ESTADOS_A_TRAER)) {
    for (const id of await idsDelVendedor(cuenta, headers, status)) ids.add(String(id));
  }
  if (!ids.size) return [];
  return traerItems([...ids], headers);
}

/**
 * El SKU de una publicación o de una variación.
 *
 * Primero SELLER_SKU: ML lo define como el SKU y deja seller_custom_field "para
 * uso interno del vendedor", sin relación entre los dos. Leído al revés, un
 * dato interno pisaba el SKU real.
 */
function skuDe(objeto) {
  if (!objeto) return null;
  const attr = (objeto.attributes || []).find((a) => a?.id === 'SELLER_SKU');
  const valor = attr?.value_name ?? attr?.values?.[0]?.name;
  if (valor && String(valor).trim()) return String(valor).trim();
  if (objeto.seller_custom_field && String(objeto.seller_custom_field).trim()) {
    return String(objeto.seller_custom_field).trim();
  }
  return null;
}

/*
 * El link público. Se usa el permalink de ML, que ya viene armado —en las
 * publicaciones nuevas lleva a la página del producto—. Sólo si falta se arma,
 * con guión (MLA-123): articulo.mercadolibre.com.ar/MLA123 no abre nada.
 */
function enlaceDe(id) {
  return `https://articulo.mercadolibre.com.ar/${String(id || '').replace(/^([A-Z]{3})(\d+)$/, '$1-$2')}`;
}

// Exposición por tipo de publicación en MLA: Premium ≥ Clásica ("highest") > el resto.
const EXPOSICION_TIPO = { gold_pro: 0, gold_special: 1, gold_premium: 2, gold: 3, silver: 4, bronze: 5, free: 6 };
const NOMBRE_TIPO = {
  gold_pro: 'Premium', gold_special: 'Clásica', gold_premium: 'Oro Premium',
  gold: 'Oro', silver: 'Plata', bronze: 'Bronce', free: 'Gratuita',
};
const ESTADOS_NO_EDITABLES = {
  closed: 'finalizada', under_review: 'en revisión', inactive: 'inactiva',
  pending: 'inactiva por una deuda o una infracción', payment_required: 'esperando un pago',
};
const MOTIVO_MULTIORIGEN = 'Tu cuenta de Mercado Libre usa varios depósitos (multi-origen): ese stock se '
  + 'maneja por depósito y Stocker todavía no lo escribe. Actualizalo desde Mercado Libre.';

const listaDe = (x) => (Array.isArray(x) ? x : (x ? [x] : []));

/** Cómo se escribe el stock de una publicación, o por qué no se puede. */
function modoDeStock(item, userProductId) {
  const nombreEstado = ESTADOS_NO_EDITABLES[item.status];
  if (nombreEstado) {
    return { editable: false, motivo: `La publicación está ${nombreEstado} en Mercado Libre: no acepta cambios de stock.` };
  }
  if (item.shipping?.logistic_type !== 'fulfillment') return { editable: true, via: 'items' };
  const flex = [...listaDe(item.tags), ...listaDe(item.shipping?.tags)].includes('self_service_in');
  if (flex && userProductId) return { editable: true, full: true, via: 'selling_address' };
  return {
    editable: false, full: true,
    motivo: 'Está en Full: el stock lo maneja Mercado Libre con lo que hay en sus depósitos.',
  };
}

/** Una candidata por variación (o una por publicación sin variaciones), con su SKU si lo tiene. */
function candidatasDeItem(item) {
  const subEstados = listaDe(item.sub_status);
  const base = {
    mlItemId: String(item.id),
    titulo: item.title,
    permalink: item.permalink || enlaceDe(item.id),
    status: item.status || null,
    subEstados,
    pausadaPorVendedor: item.status === 'paused' && subEstados.includes('paused_by_seller'),
    tipo: item.listing_type_id || null,
    catalogo: Boolean(item.catalog_listing),
    relacionados: listaDe(item.item_relations).map((r) => String(r?.id)),
  };
  const armar = (extra, userProductId) => {
    const modo = modoDeStock(item, userProductId);
    return {
      ...base, ...extra, userProductId: userProductId || null,
      editable: modo.editable, via: modo.via || null, full: Boolean(modo.full),
      motivoNoEditable: modo.motivo || null,
    };
  };
  if (item.variations?.length) {
    const idsVariaciones = item.variations.map((v) => String(v.id));
    return item.variations.map((v) => armar({
      sku: skuDe(v), mlVariationId: String(v.id), idsVariaciones,
      stockActual: v.available_quantity, vendidas: v.sold_quantity ?? 0,
    }, v.user_product_id || item.user_product_id));
  }
  return [armar({
    sku: skuDe(item), mlVariationId: null, idsVariaciones: [],
    stockActual: item.available_quantity, vendidas: item.sold_quantity ?? 0,
  }, item.user_product_id)];
}

/*
 * El orden entre publicaciones con el mismo SKU, la mejor primero:
 *
 * 1. Que se pueda escribir (Full o finalizada, al final).
 * 2. Que no la haya pausado el vendedor: si la pausó a mano no la quiere
 *    vendiendo, y mandarle stock no la reactiva.
 * 3. La exposición del tipo de publicación: Premium, Clásica, el resto.
 * 4. Activa antes que pausada por falta de stock.
 * 5. La que más vendió.
 * Y el id, para que el resultado no cambie de una corrida a otra.
 */
function compararCandidatas(a, b) {
  const clave = (c) => [
    c.editable ? 0 : 1,
    c.pausadaPorVendedor ? 1 : 0,
    EXPOSICION_TIPO[c.tipo] ?? 9,
    c.status === 'active' ? 0 : 1,
    -(Number(c.vendidas) || 0),
  ];
  const ka = clave(a);
  const kb = clave(b);
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
  return `${a.mlItemId}:${a.mlVariationId || ''}`.localeCompare(`${b.mlItemId}:${b.mlVariationId || ''}`);
}

/** SKU → todas las publicaciones con ese SKU, la mejor primero. */
function candidatasPorSku(publicaciones) {
  const mapa = new Map();
  for (const item of publicaciones) {
    for (const c of candidatasDeItem(item)) {
      if (!c.sku) continue;
      if (!mapa.has(c.sku)) mapa.set(c.sku, []);
      mapa.get(c.sku).push(c);
    }
  }
  for (const lista of mapa.values()) lista.sort(compararCandidatas);
  return mapa;
}

/**
 * SKU → la publicación asignada: UNA por SKU, la de mejor exposición. Las
 * demás van en `otras`, para mostrarlas; a ellas no se les escribe stock.
 */
function mapearPorSku(publicaciones) {
  const mapa = new Map();
  for (const [sku, lista] of candidatasPorSku(publicaciones)) {
    mapa.set(sku, { ...lista[0], otras: lista.slice(1) });
  }
  return mapa;
}

/*
 * Dos publicaciones comparten stock cuando ML las sincroniza sola: son del
 * mismo user product, o son el par catálogo/tradicional. Importa al poner en
 * cero las duplicadas: un cero en una de ellas vaciaría también la asignada.
 */
function comparteStockCon(o, elegida) {
  return Boolean(o.userProductId && o.userProductId === elegida.userProductId)
    || (o.relacionados || []).includes(elegida.mlItemId)
    || (elegida.relacionados || []).includes(o.mlItemId);
}

/** Cómo se muestra una publicación con el mismo SKU que no es la elegida. */
function resumenDeOtra(o, elegida) {
  const comparteStock = comparteStockCon(o, elegida);
  return {
    mlItemId: o.mlItemId, mlVariationId: o.mlVariationId, titulo: o.titulo,
    permalink: o.permalink, estadoMl: o.status, subEstadosMl: o.subEstados,
    tipoNombre: NOMBRE_TIPO[o.tipo] || null, catalogo: o.catalogo, full: o.full,
    stockMl: o.stockActual ?? null, comparteStock,
  };
}

/** Lo que conviene saber del estado de la publicación al mandarle stock. */
function avisoDeEstado(d, cantidad) {
  const subs = d.subEstados || [];
  if (d.status === 'paused' && subs.includes('paused_by_seller')) {
    return 'Pausada por vos en Mercado Libre: se actualiza el stock, pero no se reactiva sola.';
  }
  if (d.status === 'paused' && subs.includes('out_of_stock')) {
    return cantidad > 0
      ? 'Pausada por falta de stock: al mandarle stock, Mercado Libre la reactiva.'
      : 'Pausada por falta de stock: sigue así hasta que haya.';
  }
  if (d.status === 'active' && cantidad === 0) {
    return 'Con stock cero, Mercado Libre la pausa hasta que vuelva a haber.';
  }
  return null;
}

/** Las etiquetas de la cuenta de ML: `warehouse_management` es multi-origen. */
async function etiquetasDelVendedor(cuenta, headers) {
  try {
    const { data } = await httpML.get(`${ML_API}/users/${cuenta.mlUserId}`, { headers });
    return Array.isArray(data?.tags) ? data.tags : [];
  } catch {
    return [];
  }
}

// ── Sincronización de stock ───────────────────────────────────────

/*
 * Un 409 de ML ("optimistic locking") es un cambio anterior que todavía no
 * terminó de aplicarse: se espera un poco y se reintenta. Cualquier otro error
 * sube tal cual.
 */
async function conReintento(fn, intentos = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (err.response?.status !== 409 || i >= intentos) throw err;
      await new Promise((listo) => setTimeout(listo, ESPERA_CONFLICTO_MS * i));
    }
  }
}

function detalleDeError(err) {
  const d = err.response?.data;
  return d?.message || d?.cause?.[0]?.message || d?.error || err.message;
}

/*
 * Lo que se manda junto.
 *
 * Todas las variaciones de una misma publicación van en UN PUT: mandadas por
 * separado, la segunda choca con la primera (409) mientras ML aplica el
 * cambio. Una publicación Full + Flex se escribe por su user product.
 */
function agruparEnvios(aMandar) {
  const grupos = new Map();
  for (const e of aMandar) {
    const d = e.destino;
    const clave = d.via === 'selling_address' ? `up:${d.userProductId}` : `item:${d.mlItemId}`;
    if (!grupos.has(clave)) grupos.set(clave, []);
    grupos.get(clave).push(e);
  }
  return [...grupos.values()];
}

/** Envía un grupo a ML. Devuelve `{ sinCambios }`. */
async function enviarGrupo(token, grupo) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const d = grupo[0].destino;

  /*
   * Full + Flex: el stock de Flex vive en el user product, en la ubicación
   * selling_address, y se escribe con la versión que devuelve la lectura. Por
   * /items se pisaría el total, que incluye lo que está en Full.
   */
  if (d.via === 'selling_address') {
    return conReintento(async () => {
      const lectura = await httpML.get(`${ML_API}/user-products/${d.userProductId}/stock`, { headers });
      const version = lectura.headers?.['x-version'];
      const actual = (lectura.data?.locations || []).find((l) => l.type === 'selling_address');
      const cantidad = grupo[0].cantidad;
      if (actual && Number(actual.quantity) === cantidad) return { sinCambios: true };
      await httpML.put(
        `${ML_API}/user-products/${d.userProductId}/stock/type/selling_address`,
        { quantity: cantidad },
        { headers: { ...headers, 'x-version': version } },
      );
      return { sinCambios: false };
    });
  }

  if (d.mlVariationId) {
    /*
     * Cada variación va con su id: una sin id, ML la borra y crea otra, y se
     * pierden sus ventas. Las que no cambian van sólo con el id.
     */
    const cambios = new Map(grupo.map((e) => [String(e.destino.mlVariationId), e.cantidad]));
    const ids = [...new Set([...(d.idsVariaciones || []), ...cambios.keys()])];
    const variations = ids.map((id) => (cambios.has(id)
      ? { id: Number(id), available_quantity: cambios.get(id) }
      : { id: Number(id) }));
    await conReintento(() => httpML.put(`${ML_API}/items/${d.mlItemId}`, { variations }, { headers }));
    return { sinCambios: false };
  }

  await conReintento(() => httpML.put(
    `${ML_API}/items/${d.mlItemId}`, { available_quantity: grupo[0].cantidad }, { headers },
  ));
  return { sinCambios: false };
}

/*
 * Qué publicación le toca a cada SKU en esta cuenta.
 *
 * Lo usan la sincronización y el checklist: si cada uno armara su propio mapa,
 * la pantalla podría decir que un SKU está publicado y la sincronización elegir
 * otra publicación, que es la clase de diferencia que nadie entiende después.
 */
/*
 * Una publicación vinculada a mano es SÓLO de ese SKU, aunque en ML tenga
 * escrito otro. Sin esto el SKU escrito la seguía contando como suya: la
 * sincronización le mandaba dos stocks distintos, o la dejaba en 0 por
 * "duplicada".
 */
function quitarReclamadas(porSku, manuales) {
  if (!manuales.length) return porSku;
  const clave = (d) => `${d.mlItemId}:${d.mlVariationId || ''}`;
  const duenos = new Map(manuales.map((l) => [`${l.mlItemId}:${l.mlVariationId || ''}`, l.sku]));
  for (const [sku, destino] of [...porSku]) {
    const ajena = (d) => duenos.has(clave(d)) && duenos.get(clave(d)) !== sku;
    const otras = (destino.otras || []).filter((o) => !ajena(o));
    if (!ajena(destino)) { porSku.set(sku, { ...destino, otras }); continue; }
    const [primera, ...resto] = otras;
    if (primera) porSku.set(sku, { ...primera, otras: resto });
    else porSku.delete(sku);
  }
  return porSku;
}

/*
 * Cambió el SKU de una variante en Stocker: su publicación no se tiene que
 * soltar (quedaría con el stock viejo). El vínculo manual se renombra; si no
 * había, se busca por el SKU anterior y se crea uno.
 */
async function conservarVinculo(businessId, viejo, nuevo) {
  const [renombrados] = await MercadoLibreLink.update({ sku: nuevo }, { where: { businessId, sku: viejo } });
  if (renombrados) return;
  for (const cuenta of await cuentas.cuentasDelNegocio(businessId)) {
    const destino = (await destinosDeLaCuenta(cuenta, businessId)).porSku.get(viejo);
    if (!destino) continue;
    await guardarVinculo(cuenta, nuevo, { mlItemId: destino.mlItemId, mlVariationId: destino.mlVariationId, titulo: destino.titulo || null });
  }
}

/*
 * Crea el vínculo SKU↔publicación de una cuenta, o devuelve el que ya tenía. `actualizar` lo pisa con los valores.
 * No usa findOrCreate: el filtro de la principal acepta también los vínculos sin cuenta (los de antes).
 */
async function guardarVinculo(cuenta, sku, valores, { actualizar = false } = {}) {
  const businessId = cuenta.businessId;
  const where = { businessId, sku, ...await cuentas.filtroDeCuenta(cuenta) };
  const previo = await MercadoLibreLink.findOne({ where });
  if (previo) {
    if (actualizar) await previo.update({ ...valores, mlAccountId: cuenta.id });
    return [previo, false];
  }
  return [await MercadoLibreLink.create({ businessId, sku, mlAccountId: cuenta.id, ...valores }), true];
}

/** La cuenta pedida (o la principal), o un 400 que dice qué hacer si el negocio no tiene ninguna. */
async function cuentaConectada(businessId, cuentaId = null) {
  const cuenta = await cuentas.cuentaDe(businessId, cuentaId);
  if (!cuenta) throw Object.assign(new Error('No hay una cuenta de MercadoLibre conectada.'), { status: 400 });
  return cuenta;
}

async function destinosDeLaCuenta(cuenta, businessId, { incluirFinalizadas = false } = {}) {
  const token = await tokenValido(cuenta);
  const headersMl = { Authorization: `Bearer ${token}` };
  const publicaciones = await listarPublicaciones(cuenta, { incluirFinalizadas });

  /*
   * Vínculos manuales: pisan lo que se detecte automáticamente. Si apuntan a
   * una publicación que la búsqueda no trajo (por ejemplo, finalizada), se la
   * pide aparte para saber su estado y su link.
   */
  const manuales = await MercadoLibreLink.findAll({ where: { businessId, ...await cuentas.filtroDeCuenta(cuenta) } });
  const traidas = new Set(publicaciones.map((p) => String(p.id)));
  const faltantes = [...new Set(manuales.map((l) => String(l.mlItemId)).filter((id) => !traidas.has(id)))];
  if (faltantes.length) publicaciones.push(...await traerItems(faltantes, headersMl));

  /*
   * En la cuenta de un revendedor sólo valen las publicaciones vinculadas a mano: él tiene las suyas, y que una
   * tenga el mismo SKU que un producto de Stocker no la hace nuestra (se la pisaría o se la pondría en cero).
   */
  const soloVinculadas = cuenta.tipo === 'revendedor';
  const candidatas = soloVinculadas ? new Map() : candidatasPorSku(publicaciones);
  const porSku = soloVinculadas ? new Map() : mapearPorSku(publicaciones);
  const todasLasCandidatas = publicaciones.flatMap(candidatasDeItem);
  for (const l of manuales) {
    const encontrada = todasLasCandidatas.find((c) => c.mlItemId === String(l.mlItemId)
      && String(c.mlVariationId || '') === String(l.mlVariationId || ''));
    const otras = (candidatas.get(l.sku) || []).filter((c) => !encontrada
      || c.mlItemId !== encontrada.mlItemId || c.mlVariationId !== encontrada.mlVariationId);
    porSku.set(l.sku, encontrada
      ? { ...encontrada, manual: true, otras }
      : {
        mlItemId: String(l.mlItemId), mlVariationId: l.mlVariationId ? String(l.mlVariationId) : null,
        titulo: l.titulo, permalink: enlaceDe(l.mlItemId), editable: true, via: 'items',
        idsVariaciones: [], subEstados: [], relacionados: [], manual: true, otras,
      });
  }
  quitarReclamadas(porSku, manuales);
  const multiOrigen = (await etiquetasDelVendedor(cuenta, headersMl)).includes('warehouse_management');
  return { token, headersMl, publicaciones, porSku, multiOrigen };
}

/**
 * Reactiva publicaciones que el vendedor pausó a mano.
 *
 * Mercado Libre reactiva sola la que se pausó por falta de stock, pero NO la
 * que pausó el vendedor: pausarla fue una decisión suya y hace falta decirlo
 * con un PUT de status. Por eso Stocker tampoco lo hace por su cuenta: la
 * sincronización les manda el stock y avisa que siguen pausadas, y despausarlas
 * es este pedido explícito.
 *
 * Sin stock no tiene sentido: ML la vuelve a pausar en el acto. La excepción es
 * Full, donde el stock lo tiene ML en sus depósitos.
 */
async function reactivar(businessId, { mlItemIds, cuentaId = null }) {
  const cuenta = await cuentaConectada(businessId, cuentaId);
  const ids = [...new Set((mlItemIds || []).map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 50);
  if (!ids.length) throw Object.assign(new Error('No hay publicaciones para reactivar.'), { status: 400 });

  const token = await tokenValido(cuenta);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const items = await traerItems(ids, headers);

  const locales = await stockService.localesQueAbastecenOnline(businessId);
  const variantes = await variantesPublicables(businessId, { soloActivas: true, cuenta });
  const cantidades = locales.length ? await cantidadesPublicables(businessId, locales, variantes, { colchon: await cuentas.colchonDe(cuenta), cuentaId: cuenta.id }) : new Map();
  const porSkuStocker = new Map(variantes.map((v) => [v.sku, v]));
  const cantidadDe = (sku) => {
    const v = sku ? porSkuStocker.get(sku) : null;
    return v ? (cantidades.get(v.id)?.cantidad || 0) : 0;
  };

  const resultados = await enParalelo(items, CONCURRENCIA, async (item) => {
    const base = { mlItemId: String(item.id), titulo: item.title };
    const rechazar = (mensaje) => ({ ...base, ok: false, error: mensaje });
    if (item.seller_id && String(item.seller_id) !== String(cuenta.mlUserId)) {
      return rechazar('Esa publicación no es de tu cuenta de Mercado Libre.');
    }
    if (item.status === 'active') return { ...base, ok: true, status: 'active', yaEstaba: true };
    if (item.status === 'closed') {
      return rechazar('Está finalizada: no se reactiva, se republica.');
    }
    if (item.status !== 'paused') {
      return rechazar(`No se puede reactivar: Mercado Libre la tiene ${ESTADOS_NO_EDITABLES[item.status] || item.status}.`);
    }
    const enFull = item.shipping?.logistic_type === 'fulfillment';
    const conStock = item.variations?.length
      ? item.variations.some((v) => cantidadDe(skuDe(v)) > 0)
      : cantidadDe(skuDe(item)) > 0;
    if (!conStock && !enFull) {
      const skusDelItem = (item.variations?.length ? item.variations : [item]).map(skuDe);
      const pausadaAca = skusDelItem.every((sku) => cantidades.get(porSkuStocker.get(sku)?.id)?.pausada);
      return rechazar(pausadaAca
        ? 'Está pausada desde Stocker: reanudala desde Stock y se repone sola.'
        : 'No tiene stock en Stocker: Mercado Libre la volvería a pausar enseguida.');
    }
    try {
      await conReintento(() => httpML.put(`${ML_API}/items/${item.id}`, { status: 'active' }, { headers }));
      return { ...base, ok: true, status: 'active' };
    } catch (err) {
      return rechazar(detalleDeError(err));
    }
  });

  const salida = resultados.filter(Boolean);
  const faltaron = ids.filter((id) => !salida.some((r) => r.mlItemId === id));
  for (const id of faltaron) {
    salida.push({ mlItemId: id, ok: false, error: 'No se pudo leer esa publicación en Mercado Libre.' });
  }
  return { resultados: salida, reactivadas: salida.filter((r) => r.ok && !r.yaEstaba).length };
}

/**
 * Republica una publicación finalizada, con el stock que hay hoy en Stocker.
 *
 * Una finalizada no acepta stock: ML sólo deja republicarla, y eso crea una
 * publicación NUEVA con otro id. Se conservan el precio y el tipo de
 * publicación; la cantidad sale de Stocker, que es la que manda.
 *
 * Se republica de a una y a pedido de la persona: ML permite una sola
 * republicación por publicación, y republicar es volver a ponerla a la venta
 * con lo que eso implica.
 */
async function republicar(businessId, { mlItemId, cuentaId = null }) {
  const cuenta = await cuentaConectada(businessId, cuentaId);
  const locales = await stockService.localesQueAbastecenOnline(businessId);
  if (!locales.length) {
    throw Object.assign(
      new Error('Ningún local está marcado para abastecer las ventas online: no hay stock que publicar.'),
      { status: 409, detalles: { codigo: 'SIN_LUGAR_ONLINE' } },
    );
  }

  const token = await tokenValido(cuenta);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const [item] = await traerItems([String(mlItemId)], headers);
  if (!item) throw Object.assign(new Error('Esa publicación no existe o no se pudo leer en Mercado Libre.'), { status: 404 });
  /*
   * De la cuenta conectada y de nadie más. El id llega del navegador, y sin
   * este control se podría republicar la publicación de otro vendedor.
   */
  if (item.seller_id && String(item.seller_id) !== String(cuenta.mlUserId)) {
    throw Object.assign(new Error('Esa publicación no es de tu cuenta de Mercado Libre.'), { status: 403 });
  }
  if (item.status !== 'closed') {
    throw Object.assign(
      new Error('Sólo se republican las publicaciones finalizadas. Las pausadas se reactivan solas cuando les llega stock.'),
      { status: 400 },
    );
  }

  const variantes = await variantesPublicables(businessId, { soloActivas: true, cuenta });
  const cantidades = await cantidadesPublicables(businessId, locales, variantes, { colchon: await cuentas.colchonDe(cuenta), cuentaId: cuenta.id });
  const porSkuStocker = new Map(variantes.map((v) => [v.sku, v]));
  const cantidadDe = (sku) => {
    const v = sku ? porSkuStocker.get(sku) : null;
    return v ? (cantidades.get(v.id)?.cantidad || 0) : 0;
  };

  let cuerpo;
  if (item.variations?.length) {
    const variations = item.variations
      .map((v) => ({ id: v.id, price: v.price ?? item.price, quantity: cantidadDe(skuDe(v)) }))
      .filter((v) => v.quantity > 0);
    if (!variations.length) {
      throw Object.assign(
        new Error('Ninguna variación de esa publicación tiene stock en Stocker, así que no hay nada para republicar.'),
        { status: 400 },
      );
    }
    cuerpo = { listing_type_id: item.listing_type_id, variations };
  } else {
    const quantity = cantidadDe(skuDe(item));
    if (quantity <= 0) {
      throw Object.assign(
        new Error('No hay stock en Stocker para ese SKU, así que no hay nada para republicar.'),
        { status: 400 },
      );
    }
    cuerpo = { price: item.price, quantity, listing_type_id: item.listing_type_id };
  }

  const { data } = await httpML.post(`${ML_API}/items/${item.id}/relist`, cuerpo, { headers });
  const nuevo = data?.id ? String(data.id) : null;
  return {
    mlItemId: nuevo,
    permalink: data?.permalink || (nuevo ? enlaceDe(nuevo) : null),
    titulo: data?.title || item.title,
    cantidad: cuerpo.quantity ?? cuerpo.variations.reduce((t, v) => t + v.quantity, 0),
    anterior: String(item.id),
  };
}

/**
 * El checklist: qué productos tienen su stock puesto en Mercado Libre y cuáles
 * no, agrupados por producto padre con sus variantes.
 *
 * Mira TODAS las publicaciones, finalizadas incluidas. Una vieja que quedó
 * cerrada no acepta stock —ML sólo deja republicarla—, pero sale en la lista
 * con ese motivo: sin eso, un SKU que en Stocker tiene mercadería y en ML no se
 * está ofreciendo no aparece en ningún lado.
 */
async function coberturaMl(businessId, { cuentaId = null } = {}) {
  const cuenta = await cuentaConectada(businessId, cuentaId);

  const locales = await stockService.localesQueAbastecenOnline(businessId);
  const { porSku } = await destinosDeLaCuenta(cuenta, businessId, { incluirFinalizadas: true });
  const variantes = await variantesPublicables(businessId, { soloActivas: true, cuenta });
  const cantidades = locales.length
    ? await cantidadesPublicables(businessId, locales, variantes, { colchon: await cuentas.colchonDe(cuenta), cuentaId: cuenta.id })
    : new Map();

  const porProducto = new Map();
  for (const v of variantes) {
    const padre = v.producto;
    if (!porProducto.has(padre.id)) {
      porProducto.set(padre.id, {
        productId: padre.id,
        sku: padre.skuAgrupador || padre.sku,
        titulo: padre.titulo,
        categoria: padre.categoria || null,
        tela: padre.tela || null,
        variantes: [],
      });
    }
    const d = porSku.get(v.sku);
    const c = cantidades.get(v.id) || { cantidad: 0, margen: 0, disponible: 0 };
    porProducto.get(padre.id).variantes.push({
      variantId: v.id,
      sku: v.sku,
      etiqueta: [v.variante1Valor, v.variante2Valor].filter(Boolean).join(' / '),
      esPack: Boolean(v.esPack),
      enMl: Boolean(d),
      sincronizable: Boolean(d) && d.editable !== false,
      motivo: d && d.editable === false ? d.motivoNoEditable : null,
      manual: Boolean(d?.manual),
      mlItemId: d?.mlItemId || null,
      mlVariationId: d?.mlVariationId || null,
      permalink: d ? (d.permalink || enlaceDe(d.mlItemId)) : null,
      estadoMl: d?.status || null,
      subEstadosMl: d?.subEstados || [],
      tipoNombre: d ? (NOMBRE_TIPO[d.tipo] || null) : null,
      otras: (d?.otras || []).length,
      stockMl: d?.stockActual ?? null,
      stockStocker: c.cantidad,
      alDia: Boolean(d) && d.editable !== false && d.stockActual === c.cantidad,
    });
  }

  const productos = [...porProducto.values()].map((g) => {
    const enMl = g.variantes.filter((x) => x.enMl).length;
    const sincronizables = g.variantes.filter((x) => x.sincronizable).length;
    return {
      ...g,
      total: g.variantes.length,
      enMl,
      sinMl: g.variantes.length - enMl,
      alDia: g.variantes.filter((x) => x.alDia).length,
      estado: sincronizables === 0 ? 'sin-publicar'
        : (sincronizables === g.variantes.length ? 'completo' : 'parcial'),
    };
  });
  // Primero lo que falta: esto es una lista de tareas, no un inventario.
  const orden = { 'sin-publicar': 0, parcial: 1, completo: 2 };
  productos.sort((a, b) => (orden[a.estado] - orden[b.estado])
    || String(a.titulo || '').localeCompare(String(b.titulo || ''), 'es'));

  return {
    sinLugarOnline: !locales.length,
    lugares: locales.map((l) => ({ id: l.id, nombre: l.nombre })),
    productos,
    resumen: {
      productos: productos.length,
      completos: productos.filter((p) => p.estado === 'completo').length,
      parciales: productos.filter((p) => p.estado === 'parcial').length,
      sinPublicar: productos.filter((p) => p.estado === 'sin-publicar').length,
      variantes: productos.reduce((t, p) => t + p.total, 0),
      variantesEnMl: productos.reduce((t, p) => t + p.enMl, 0),
      variantesSinMl: productos.reduce((t, p) => t + p.sinMl, 0),
    },
  };
}

/** Los SKU (de los pedidos) que son de una variante activa del negocio y se publicarían en alguna cuenta. */
async function skusDelNegocio(businessId, skus) {
  const hay = new Set();
  for (let i = 0; i < skus.length; i += 500) {
    const filas = await ProductVariant.findAll({
      where: { businessId, activo: true, sku: skus.slice(i, i + 500) }, attributes: ['sku'],
      include: [{ model: Product, as: 'producto', required: true, attributes: [], where: { businessId, activo: true, ...NO_ES_FERIA } }],
    });
    for (const f of filas) hay.add(f.sku);
  }
  return hay;
}

/** ¿Alguno de estos SKU se publica en la cuenta o ya figura sincronizado con ella? Si no, no hay que ir a ML. */
async function hayAlgoDeLaCuenta(cuenta, businessId, skus, variantes) {
  const pedidos = new Set(skus);
  if (variantes.some((v) => pedidos.has(v.sku))) return true;
  const principal = await cuentas.esPrincipal(cuenta);
  const filas = await ProductVariant.findAll({ where: { businessId, sku: skus }, attributes: ['sincronizadoCon'] });
  return filas.some((f) => String(f.sincronizadoCon || '').split(',').some((m) => {
    const marca = m.trim();
    return marca === `mercadolibre:${cuenta.id}` || (principal && marca === 'mercadolibre');
  }));
}

/**
 * Sincroniza el stock de Stocker hacia ML.
 * @param {number} businessId
 * @param {object} opts
 * @param {boolean} opts.simular  Si es true, calcula los cambios pero no los envía.
 * @param {string[]} opts.skus    Si viene, sincroniza solo esos SKUs.
 * @param {number} opts.cuentaId  La cuenta de ML a sincronizar; por defecto, la principal.
 */
async function sincronizarStock(businessId, { simular = false, skus = null, cuentaId = null } = {}) {
  const cuenta = await cuentaConectada(businessId, cuentaId);
  const filtroLinks = await cuentas.filtroDeCuenta(cuenta);

  /*
   * Se publica la suma de los locales que abastecen las ventas online.
   *
   * Antes se publicaba el stock de UN local designado, y eso obligaba a tener
   * mercadería apartada ahí para poder vender por internet. En un negocio con
   * varias sucursales que despachan de donde haya, esa cuenta siempre estaba
   * mal: o se publicaba de menos y se perdían ventas, o se apartaba stock que
   * al mostrador le hacía falta.
   *
   * Ahora la tienda online no guarda nada: administra. El stock vendible por
   * internet es el que está en los locales de venta, y el descuento sale de
   * ahí. Cuál local abastece se marca por local, así una sucursal que no
   * despacha envíos puede quedar afuera sin dejar de vender por mostrador.
   */
  const locales = await stockService.localesQueAbastecenOnline(businessId);
  if (!locales.length) {
    throw Object.assign(
      new Error(
        'Ningún local está marcado para abastecer las ventas online. Marcá al menos uno desde '
        + 'Empleados → Locales: ese es el stock que se va a publicar y del que se van a descontar '
        + 'las ventas por internet.',
      ),
      { status: 409, detalles: { codigo: 'SIN_LUGAR_ONLINE' } },
    );
  }

  // Sólo los productos que van a esta cuenta; con un colchón de unidades que quedan para la principal.
  const variantes = await variantesPublicables(businessId, { cuenta });

  /*
   * Con SKU pedidos (la venta, la cola de avisos) que ni se publican en esta cuenta ni estuvieron nunca en ella, no hay
   * nada que hacer acá: listar todo su catálogo para no escribir nada es gastar la cuota de ML (una venta recorría las
   * cinco cuentas). Lo que quedara publicado y sin dueño lo toma el barrido de 15 minutos, que corre sin `skus`.
   */
  if (skus && !(await hayAlgoDeLaCuenta(cuenta, businessId, skus, variantes))) {
    return {
      simulado: simular, cuentaId: cuenta.id, lugares: locales.map((l) => ({ id: l.id, nombre: l.nombre, tipo: l.tipo })),
      publicacionesEncontradas: 0, skusEnMl: 0, resultados: [], huerfanosMl: [], noAsignadosMl: [], avisos: [],
      resumen: { actualizados: 0, pendientes: 0, sinCambios: 0, errores: 0, noSincronizables: 0, duplicadasACero: 0, duplicadasEnCero: 0, noAsignadosACero: 0 },
    };
  }

  const { token, publicaciones, porSku, multiOrigen } = await destinosDeLaCuenta(cuenta, businessId);
  const cantidades = await cantidadesPublicables(businessId, locales, variantes, { colchon: await cuentas.colchonDe(cuenta), cuentaId: cuenta.id });

  const sincronizados = [];
  const sinPublicacion = [];

  /*
   * ── Primero se decide, después se manda ─────────────────────────
   *
   * Antes esto era un solo bucle que calculaba y mandaba en el mismo paso, de a
   * una publicación por vez. Con doscientas eso son doscientas idas y vueltas
   * en serie: a 300ms cada una, un minuto largo con el usuario mirando un
   * spinner, y cualquier corte en el medio deja media sincronización hecha sin
   * forma de saber cuál.
   *
   * Separarlo permite dos cosas. La cuenta se hace entera y rápido, sin red de
   * por medio; y lo que hay que mandar se manda de a varios a la vez.
   */
  const resultados = [];
  const aMandar = [];
  // Las duplicadas que hay que dejar en cero, una por publicación.
  const aCero = new Map();
  let duplicadasEnCero = 0;

  for (const v of variantes) {
    if (skus && !skus.includes(v.sku)) continue;
    const destino = porSku.get(v.sku);
    if (!destino) { sinPublicacion.push(v.id); continue; } // el SKU no está publicado en ML

    /*
     * El stock que abastece online, no el total.
     *
     * El negativo se publica como cero: un artículo que quedó en -3 por
     * venderse sin cargar no tiene nada para despachar, y mandar el negativo
     * a ML sería pedirle que ofrezca deuda.
     */
    /*
     * Y el margen de seguridad se descuenta al final, sobre lo disponible:
     * son unidades que el negocio prefiere no ofrecer online. Nunca baja de
     * cero. En un pack el margen son packs enteros, porque lo disponible de un
     * pack ya viene contado en packs.
     */
    const { margen: margenMl, cantidad } = cantidades.get(v.id) || { margen: 0, cantidad: 0 };
    const fila = {
      sku: v.sku, titulo: v.producto.titulo, margenMl,
      mlItemId: destino.mlItemId, mlVariationId: destino.mlVariationId,
      stockStocker: cantidad, stockMl: destino.stockActual ?? null,
      lugar: locales.map((l) => l.nombre).join(', '),
      manual: Boolean(destino.manual),
      permalink: destino.permalink || enlaceDe(destino.mlItemId),
      estadoMl: destino.status || null,
      subEstadosMl: destino.subEstados || [],
      tipo: destino.tipo || null,
      tipoNombre: NOMBRE_TIPO[destino.tipo] || null,
      catalogo: Boolean(destino.catalogo),
      full: Boolean(destino.full),
      otras: (destino.otras || []).map((o) => resumenDeOtra(o, destino)),
    };

    // Lo que ML no deja escribir se muestra con su motivo, sin pedir nada.
    const motivo = !destino.editable ? destino.motivoNoEditable
      : (multiOrigen && destino.via === 'items' ? MOTIVO_MULTIORIGEN : null);
    if (motivo) {
      resultados.push({ ...fila, estado: 'no-sincronizable', motivo });
      continue;
    }
    fila.aviso = avisoDeEstado(destino, cantidad);

    /*
     * Las otras publicaciones con el mismo SKU van a cero.
     *
     * Mercado Libre no permite publicaciones duplicadas, y mientras una siga
     * con el stock viejo puede vender algo que ya no está: el stock de Stocker
     * es uno solo y se publica en la asignada. El cero es además la forma que
     * ML documenta para pausar una publicación.
     *
     * Las que COMPARTEN stock con la asignada no se tocan: ML las sincroniza
     * solas, y un cero ahí vaciaría también la buena.
     */
    for (const o of destino.otras || []) {
      if (!o.editable || o.mlItemId === destino.mlItemId) continue;
      if (multiOrigen && o.via === 'items') continue;
      if (comparteStockCon(o, destino)) continue;
      if (Number(o.stockActual) === 0) continue;
      const clave = `${o.mlItemId}:${o.mlVariationId || ''}`;
      const resumen = (fila.otras || []).find((x) => `${x.mlItemId}:${x.mlVariationId || ''}` === clave);
      if (resumen) resumen.seVaACero = true;
      if (!aCero.has(clave)) aCero.set(clave, { v: { id: null, sku: v.sku }, destino: o, cantidad: 0, fila: null });
    }

    /*
     * Lo que ya coincide no se toca. Es el ahorro más grande de todos: en una
     * sincronización de rutina, casi nada cambió, y mandar doscientas
     * peticiones para escribir el mismo número es gastar el límite de la API
     * en no hacer nada.
     */
    // El stock de Flex se compara al mandar: el de la publicación suma lo que está en Full.
    if (destino.via !== 'selling_address' && destino.stockActual === cantidad) {
      sincronizados.push(v.id);
      resultados.push({ ...fila, estado: 'sin-cambios' });
      continue;
    }

    if (simular) {
      resultados.push({ ...fila, estado: 'pendiente' });
      continue;
    }

    aMandar.push({ v, destino, cantidad, fila });
  }

  // De a cuatro y no de a doscientas: ver `enParalelo`. El orden del resultado
  // se conserva, así que la pantalla muestra lo mismo que antes.
  const enviados = await enParalelo(agruparEnvios(aMandar), CONCURRENCIA, async (grupo) => {
    try {
      const { sinCambios } = await enviarGrupo(token, grupo);
      const salida = [];
      for (const { v, cantidad, fila } of grupo) {
        await MercadoLibreLink.update(
          { ultimoStockEnviado: cantidad, ultimaSync: new Date(), ultimoError: null },
          { where: { businessId, sku: v.sku, ...filtroLinks } },
        );
        salida.push({ variantId: v.id, fila: { ...fila, estado: sinCambios ? 'sin-cambios' : 'actualizado' } });
      }
      return salida;
    } catch (err) {
      const detalle = detalleDeError(err);
      const salida = [];
      for (const { v, fila } of grupo) {
        await MercadoLibreLink.update({ ultimoError: detalle }, { where: { businessId, sku: v.sku, ...filtroLinks } });
        salida.push({ variantId: null, fila: { ...fila, estado: 'error', error: detalle } });
      }
      return salida;
    }
  });

  for (const e of enviados.flat()) {
    if (e.variantId) sincronizados.push(e.variantId);
    resultados.push(e.fila);
  }

  /*
   * SKU del negocio publicados en esta cuenta que ya no le tocan (se los quitaron en la matriz, cambió la principal, la
   * cuenta se sumó con un catálogo ya publicado). Nadie más los sincroniza: se ponen en 0 para que no sigan vendiendo
   * con el último stock. No son "huérfanos": el SKU existe en Stocker.
   */
  const skusStocker = new Set(variantes.map((v) => v.sku));
  const delNegocio = await skusDelNegocio(businessId, [...porSku.keys()].filter((s) => !skusStocker.has(s)));
  const noAsignadosMl = [];
  const clavesNoAsignadas = new Set();
  for (const [sku, d0] of porSku) {
    if (!delNegocio.has(sku) || (skus && !skus.includes(sku))) continue;
    noAsignadosMl.push({ sku, mlItemId: d0.mlItemId, titulo: d0.titulo, permalink: d0.permalink || enlaceDe(d0.mlItemId) });
    if (simular || cuenta.syncActiva === false) continue;
    for (const o of [d0, ...(d0.otras || [])]) {
      if (!o.editable || (multiOrigen && o.via === 'items') || Number(o.stockActual) === 0) continue;
      const clave = `${o.mlItemId}:${o.mlVariationId || ''}`;
      if (aCero.has(clave)) continue;
      aCero.set(clave, { v: { id: null, sku }, destino: o, cantidad: 0, fila: null });
      clavesNoAsignadas.add(clave);
    }
  }

  // Recién después, las duplicadas a cero: primero queda bien la asignada.
  let noAsignadosEnCero = 0;
  if (!simular && aCero.size) {
    const puestas = await enParalelo(agruparEnvios([...aCero.values()]), CONCURRENCIA, async (grupo) => {
      const clave = (e) => `${e.destino.mlItemId}:${e.destino.mlVariationId || ''}`;
      try {
        await enviarGrupo(token, grupo);
        return grupo.map((e) => ({ clave: clave(e), ok: true }));
      } catch (err) {
        const detalle = detalleDeError(err);
        return grupo.map((e) => ({ clave: clave(e), ok: false, detalle }));
      }
    });
    const porClave = new Map(puestas.flat().map((x) => [x.clave, x]));
    for (const r of resultados) {
      for (const o of r.otras || []) {
        const hecho = porClave.get(`${o.mlItemId}:${o.mlVariationId || ''}`);
        if (!hecho) continue;
        o.enCero = hecho.ok;
        if (!hecho.ok) o.errorCero = hecho.detalle;
      }
    }
    duplicadasEnCero = puestas.flat().filter((x) => x.ok && !clavesNoAsignadas.has(x.clave)).length;
    noAsignadosEnCero = puestas.flat().filter((x) => x.ok && clavesNoAsignadas.has(x.clave)).length;
  }
  const avisos = noAsignadosEnCero
    ? [`Puse en 0 ${noAsignadosEnCero} publicación(es) de productos que no van a esta cuenta: asignalos en la matriz si querés venderlos acá.`]
    : [];

  // SKUs publicados en ML que no existen en Stocker: los reportamos para que
  // el usuario sepa qué quedó sin vincular.
  const huerfanosMl = [...porSku.entries()]
    .filter(([sku]) => !skusStocker.has(sku) && !delNegocio.has(sku))
    .map(([sku, d]) => ({ sku, mlItemId: d.mlItemId, titulo: d.titulo, permalink: d.permalink || enlaceDe(d.mlItemId) }));

  if (!simular) {
    await cuenta.update({ ultimaSync: new Date(), ultimoError: null });

    /*
     * Queda anotado en la variante en qué cuentas está sincronizada ('mercadolibre:<id>,...'). Es lo que
     * después se ve en Stock, al lado del artículo. Cada cuenta toca sólo su marca: la de otra no se pisa.
     */
    await marcarSincronizadas(cuenta, sincronizados, sinPublicacion);
  }

  return {
    simulado: simular,
    cuentaId: cuenta.id,
    lugares: locales.map((l) => ({ id: l.id, nombre: l.nombre, tipo: l.tipo })),
    publicacionesEncontradas: publicaciones.length,
    skusEnMl: porSku.size,
    resultados,
    huerfanosMl,
    noAsignadosMl,
    avisos,
    resumen: {
      actualizados: resultados.filter((r) => r.estado === 'actualizado').length,
      pendientes:   resultados.filter((r) => r.estado === 'pendiente').length,
      sinCambios:   resultados.filter((r) => r.estado === 'sin-cambios').length,
      errores:      resultados.filter((r) => r.estado === 'error').length,
      noSincronizables: resultados.filter((r) => r.estado === 'no-sincronizable').length,
      duplicadasACero: aCero.size - clavesNoAsignadas.size,
      duplicadasEnCero,
      noAsignadosACero: noAsignadosEnCero,
    },
  };
}

/* ── Sincronización automática ─────────────────────────────────────
 *
 * La cola de SKU cambiados es de todos los canales y vive en
 * `avisoStockService`: la venta es una sola, y con una cola por tienda una
 * venta de tres artículos disparaba dos tandas distintas. Acá queda sólo la
 * puerta de entrada, que es la que ya usaba el resto del sistema.
 */
/*
 * Escribe la marca `sincronizadoCon` de una cuenta en las variantes: 'mercadolibre:<id>' separadas por coma.
 *
 * Se lee y se reescribe por grupos de igual valor (pocas consultas aunque el catálogo sea grande). Dos cuentas
 * sincronizando a la vez se encolan acá, así una no pisa lo que la otra acaba de escribir. Lo que quedó como
 * 'mercadolibre' a secas (antes de las cuentas múltiples) es de la principal.
 */
let colaMarcas = Promise.resolve();
function marcarSincronizadas(cuenta, puestas, quitadas) {
  const hecho = colaMarcas.then(async () => {
    const principal = await cuentas.esPrincipal(cuenta);
    const mia = `mercadolibre:${cuenta.id}`;
    const aplicar = async (ids, cambiar) => {
      if (!ids.length) return;
      const filas = await ProductVariant.findAll({ where: { id: ids }, attributes: ['id', 'sincronizadoCon'] });
      const grupos = new Map();
      for (const f of filas) {
        const marcas = new Set(String(f.sincronizadoCon || '').split(',').map((x) => x.trim()).filter(Boolean));
        if (principal) marcas.delete('mercadolibre');
        cambiar(marcas);
        const nuevo = [...marcas].join(',') || null;
        if (nuevo === (f.sincronizadoCon || null)) continue;
        if (!grupos.has(nuevo)) grupos.set(nuevo, []);
        grupos.get(nuevo).push(f.id);
      }
      for (const [valor, lista] of grupos) {
        await ProductVariant.update(
          { sincronizadoCon: valor, sincronizadoEn: valor ? new Date() : null },
          { where: { id: lista } },
        );
      }
    };
    await aplicar(puestas, (m) => m.add(mia));
    // El que dejó de estar publicado deja de figurar como sincronizado: si no, una publicación borrada en ML
    // seguiría mostrándose como al día para siempre.
    await aplicar(quitadas, (m) => m.delete(mia));
  });
  colaMarcas = hecho.catch(() => {});
  return hecho;
}

/*
 * Pone en cero las publicaciones de unos SKU en UNA cuenta (la pausa que ML documenta). Devuelve los avisos
 * para quien lo pidió: nada si no estaba publicado. En una cuenta de revendedor sólo alcanza lo vinculado.
 */
async function dejarEnCeroSkus(cuenta, skus, { nombrar = false } = {}) {
  const { token, porSku, multiOrigen } = await destinosDeLaCuenta(cuenta, cuenta.businessId);
  const avisos = [];
  const aMandar = [];
  for (const sku of skus) {
    const destino = porSku.get(sku);
    if (!destino) continue;
    for (const d of [destino, ...(destino.otras || [])]) {
      if (!d.editable || (multiOrigen && d.via === 'items')) {
        avisos.push(`OJO: la publicación ${d.mlItemId} no se puede poner en cero desde Stocker. Pausala a mano: ${d.permalink || enlaceDe(d.mlItemId)}`);
      } else if (Number(d.stockActual) !== 0) {
        // El stock de Full no se escribe: con Flex en 0, la publicación sigue vendiendo desde Full.
        if (d.full && d.via === 'selling_address') avisos.push(`OJO: ${d.mlItemId} tiene stock en Full: quedó en 0 lo de Flex, pero sigue vendiendo desde Full. Pausala por estado en Publicaciones.`);
        aMandar.push({ v: { id: null, sku }, destino: d, cantidad: 0, fila: null });
      }
    }
  }
  // De a varios y no de a uno: 500 variantes en serie a 300 ms pasan los 30 s del proxy.
  const hechos = await enParalelo(agruparEnvios(aMandar), CONCURRENCIA, async (grupo) => {
    try {
      await enviarGrupo(token, grupo);
      return grupo.length;
    } catch (e) {
      avisos.push(`OJO: no se pudo poner en cero ${grupo.map((x) => x.destino.mlItemId).join(', ')} en Mercado Libre (${detalleDeError(e)}). Pausala a mano.`);
      return 0;
    }
  });
  const enCero = hechos.reduce((t, n) => t + n, 0);
  if (enCero) avisos.push(`En Mercado Libre quedó en 0 (pausada): ${enCero} publicación(es)${nombrar ? ` de ${cuentas.nombreDe(cuenta)}` : ''}.`);
  return avisos;
}

/*
 * Pone en cero todas las publicaciones de uno o varios SKU que se dieron de baja, en TODAS las cuentas del negocio.
 * Devuelve los avisos para quien la eliminó (nada, si no estaba publicada).
 */
async function dejarEnCero(businessId, sku) {
  const skus = [].concat(sku);
  const todas = await cuentas.cuentasDelNegocio(businessId);
  const avisos = [];
  for (const cuenta of todas) {
    try {
      avisos.push(...await dejarEnCeroSkus(cuenta, skus, { nombrar: todas.length > 1 }));
    } catch (e) {
      if (todas.length === 1) throw e; // con una sola cuenta, el error sale como siempre
      avisos.push(`OJO: no se pudo revisar la cuenta ${cuentas.nombreDe(cuenta)} de Mercado Libre (${String(e.message).slice(0, 120)}). Pausá a mano lo que tenga ese SKU.`);
    }
  }
  return avisos;
}

/*
 * La pausa manual sólo llega sola a las cuentas con la sincronización prendida (la cola de avisos y el barrido no
 * miran las otras, y esa es la configuración de toda cuenta que no sea la primera). Lo que tengan publicado seguiría
 * vendiendo: se les manda el 0 directo, como a la pausa por cuenta. Al reanudar no se repone: con la sincronización
 * apagada ese stock lo maneja el dueño.
 */
async function dejarEnCeroSinSync(businessId, skus) {
  const avisos = [];
  const lista = (await cuentas.cuentasDelNegocio(businessId, { soloActivas: true })).filter((c) => c.syncActiva === false && c.refreshToken);
  for (const cuenta of lista) {
    try {
      avisos.push(...await dejarEnCeroSkus(cuenta, skus, { nombrar: true }));
    } catch (e) {
      avisos.push(`OJO: no se pudo revisar la cuenta ${cuentas.nombreDe(cuenta)} de Mercado Libre (${sinDatos(e.message, 120)}). Pausá a mano lo que tenga esos SKU.`);
    }
  }
  return avisos;
}

/*
 * Pone al día todas las cuentas del negocio, de a una y sin que nadie espere (la ruta ya contestó). Es lo que sigue
 * a un cambio de prioridad o de tipo: la cuenta que dejó de ser principal deja en 0 lo que ya no le toca y la nueva
 * principal publica lo suyo. Devuelve la promesa para las pruebas.
 */
function sincronizarCuentasEnSegundoPlano(businessId) {
  return (async () => {
    for (const c of await cuentas.cuentasDelNegocio(businessId, { soloActivas: true })) {
      if (c.syncActiva === false || !c.refreshToken) continue;
      try { await sincronizarStock(businessId, { cuentaId: c.id }); } catch (e) {
        log.warn('mercadolibre', 'no se pudo sincronizar tras cambiar el reparto de cuentas', { businessId, cuenta: c.id, error: sinDatos(e.message, 200) });
      }
    }
  })().catch(() => {});
}

function marcarParaSync(businessId, sku) {
  require('./avisoStockService').marcar(businessId, sku);
}

module.exports = {
  quitarReclamadas, conservarVinculo, guardarVinculo, cuentaConectada,
  dejarEnCero, dejarEnCeroSkus, dejarEnCeroSinSync,
  // Las cuentas del negocio (ver mercadolibreCuentasService): todo lo que antes buscaba "la cuenta" las pide acá.
  cuentasDelNegocio: cuentas.cuentasDelNegocio, cuentaPrincipal: cuentas.cuentaPrincipal, cuentaDe: cuentas.cuentaDe,
  httpML,
  enParalelo,
  enlaceDe,
  estaConfigurado,
  marcarParaSync,
  sincronizarCuentasEnSegundoPlano,
  urlAutorizacion,
  leerState,
  huellaDeNonce,
  conectarConCodigo,
  tokenValido,
  listarPublicaciones,
  traerItems,
  skuDe,
  NOMBRE_TIPO,
  destinosDeLaCuenta,
  mapearPorSku,
  sincronizarStock,
  coberturaMl,
  republicar,
  reactivar,
  // Expuesto para las pruebas: es la regla que hace que un pack publicado no
  // se quede con el stock viejo cuando se mueve una de sus prendas.
  __conLosPacksQueLosUsan: (skus, businessId) => require('./avisoStockService').conLosPacksQueLosUsan(skus, businessId),
};
