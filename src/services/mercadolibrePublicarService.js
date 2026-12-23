/*
 * Publicar en Mercado Libre desde Stocker, en tanda.
 *
 * El dueño elige productos y Stocker crea las publicaciones. Todo lo que no es
 * del producto —categoría, tipo de publicación, ficha técnica, envío, garantía
 * y dominio— se COPIA de una publicación suya que él elige de modelo: así no hay
 * que adivinar qué pide cada categoría. La guía de talles NO: sale de la guía de
 * isu del producto y se crea en ML (mercadolibreGuiasService).
 *
 * Eso es la ROPA, que es lo que hace un producto sin ficha. Un producto con ficha
 * 'otros' (café, electrónica...) no usa guía ni talle: su categoría y sus atributos
 * salen de la ficha guardada y el modelo es opcional (mercadolibreFichaService).
 *
 * La cuenta publica con el modelo User Products: un ítem por variante (color ×
 * talle) con `family_name`, SIN `title` ni `variations`. Ver
 * entregas/ml-api-publicar.md: lo que ahí figura como INFERIDO se manda igual
 * pero el error de ML se muestra tal cual, sin traducirlo.
 *
 * El SKU viaja en SELLER_SKU: es lo que la sincronización de stock
 * (mercadolibreService: skuDe / mapearPorSku) usa para enganchar. Por eso un SKU
 * que ya está publicado se saltea: dos ítems con el mismo SKU y la sincronización
 * escribiría stock a uno solo.
 *
 * Costo de Stocker, fotos de la tienda, stock publicable el mismo que usa la
 * sincronización. No se usa publicidad de ML: no se suma nada por campañas.
 */

const axios = require('axios');
const { Op } = require('sequelize');
const crypto = require('crypto');
const net = require('net');
const { log, sinDatos } = require('../utils/logger');
const { Business, MercadoLibreLink, MercadoLibreGuia, MercadoLibreFoto, PackComponente, Product, ProductVariant } = require('../models');
const stockService = require('./stockService');
const ml = require('./mercadolibreService');
const cuentasMl = require('./mercadolibreCuentasService');
const guiasMl = require('./mercadolibreGuiasService');
const fichasMl = require('./mercadolibreFichaService');
const { ejesDe } = require('./tiendaService');
const { cantidadesPublicables } = require('./stockPublicableService');
const precios = require('./precioService');
const { NO_ES_FERIA } = require('../utils/feria');
const fotosStocker = require('./fotoService');

const ML_API = 'https://api.mercadolibre.com';
const TAG_3_CUOTAS = '3x_campaign';
// La campaña de cuotas también figura como condición de venta, pero esa la pone ML: mandarla da "Not allowed to modify sale term".
const TERMINO_CUOTAS = 'INSTALLMENTS_CAMPAIGN';
const tiene3Cuotas = (item) => (item?.tags || []).includes(TAG_3_CUOTAS) || (item?.sale_terms || []).some((t) => t.id === TERMINO_CUOTAS);
// De las condiciones de venta sólo se copia la garantía: el resto (cuotas, facturación) lo decide ML.
const TERMINOS_COPIABLES = new Set(['WARRANTY_TYPE', 'WARRANTY_TIME']);
// Atributos que ML calcula solo: mandarlos no rompe, pero llena el resultado de avisos "ignored because it is not modifiable".
const ATRIBUTO_DE_ML = /^(FILTRABLE_|PACKAGE_|IS_\w+_BRAND$|SYI_PYMES_ID$|VERTICAL_TAGS$|WITH_VIRTUAL_TRY_ON$|AGE_GROUP$)/;
// Lo que cabe en family_name en moda (max_title_length del dominio de remeras).
const TOPE_FAMILY_NAME = 60;
const TOPE_FOTOS_DEFECTO = 10;
const FOTOS_POR_COLOR = 5;
const FOTOS_GENERALES = 5; // tarjeta de colores y guía incluidas

// ── Parámetros del negocio ────────────────────────────────────────

/*
 * Porcentajes en "por ciento" (15.5 es 15,5 %), como los escribe el dueño.
 * `tiendaUrl` es la API de la tienda minorista de donde se lee el catálogo y,
 * si `fotosUrl` está vacío, también las fotos ({tiendaUrl}/fotos): la de Isuwaya
 * las sirve ahí y en .jpg (verificado en producción con el catálogo de
 * WhatsApp). `fotosUrl` es para una tienda que las tenga en otro dominio.
 */
const PARAMETROS_POR_DEFECTO = {
  multiplicador: 2,
  packing: 1500,
  comisionPct: 15.5,
  cuotasPct: 8.5,
  envioGratis: 7000,
  impuestos: 2000,
  umbral: 33000,
  extraPct: 5,
  // Peso del paquete en gramos: en Argentina ML lo pide para cotizar el cargo (billable_weight).
  pesoGramos: 300,
  tiendaUrl: 'https://apiisu.up.railway.app',
  fotosUrl: '',
  // Unidades que esta cuenta deja para la principal. Sin valor: 0 en la principal y 1 en las demás (ver colchonDe).
  colchon: null,
  // Sólo para las cuentas de un revendedor (ver netoObjetivo): su ganancia por prenda sobre el precio mayorista es
  // min(gananciaPct % del mayorista, gananciaTope). Decidido por el dueño (2026-12-17).
  gananciaPct: 40,
  gananciaTope: 15000,
};

// Con las fotos en Stocker no hay guía de isu: la cuenta no tiene tienda (la guía para esas cuentas es trabajo pendiente).
const MENSAJE_SIN_GUIA = {
  tienda: 'El producto no tiene guía de talles en isu: Mercado Libre la exige en ropa. Asignale una en el backoffice de isu.',
  stocker: 'Las cuentas sin tienda isu todavía no tienen guía de talles: Mercado Libre la exige en ropa.',
};

const error400 = (mensaje) => Object.assign(new Error(mensaje), { status: 400 });

function parametrosDe(cuenta) {
  let guardados = {};
  try { guardados = JSON.parse(cuenta?.publicarConfig || '{}') || {}; } catch { /* JSON roto: valen los de fábrica */ }
  const salida = { ...PARAMETROS_POR_DEFECTO };
  for (const k of Object.keys(PARAMETROS_POR_DEFECTO)) if (guardados[k] != null) salida[k] = guardados[k];
  // No se guarda: sale del tipo de la cuenta. Cambia la base del precio (mayorista en vez de costo), ver netoObjetivo.
  salida.revendedor = cuenta?.tipo === 'revendedor';
  return salida;
}

/** Valida y completa: un parámetro mal puesto da precios absurdos (o divisiones por cero) en toda la tanda. */
function validarParametros(entrada) {
  const p = { ...PARAMETROS_POR_DEFECTO, ...entrada };
  const num = (k, min, max, nombre) => {
    const n = typeof p[k] === 'string' && p[k].trim() === '' ? NaN : Number(p[k]);
    if (!Number.isFinite(n) || n < min || n > max) throw error400(`${nombre} tiene que ser un número entre ${min} y ${max}.`);
    p[k] = n;
  };
  num('multiplicador', 0.01, 100, 'El multiplicador');
  num('packing', 0, 1e7, 'El packing');
  num('comisionPct', 0, 90, 'La comisión de Mercado Libre');
  num('cuotasPct', 0, 90, 'El costo de las cuotas');
  num('envioGratis', 0, 1e7, 'El costo del envío gratis');
  num('impuestos', 0, 1e7, 'Los impuestos');
  num('umbral', 1, 1e9, 'El umbral de envío gratis');
  num('extraPct', 0, 90, 'El extra para descuentos');
  num('pesoGramos', 1, 100000, 'El peso en gramos');
  num('gananciaPct', 0, 1000, 'La ganancia del revendedor (%)');
  num('gananciaTope', 0, 1e7, 'El tope de ganancia del revendedor');
  if (p.colchon != null && p.colchon !== '') {
    num('colchon', 0, 1000, 'El colchón');
    p.colchon = Math.trunc(p.colchon);
  } else p.colchon = null;
  if (p.comisionPct + p.cuotasPct >= 100) throw error400('La comisión más las cuotas tienen que sumar menos de 100 %.');
  // De dónde salen las fotos: la tienda isu (como siempre) o las cargadas en Stocker, que no necesitan tienda.
  p.fuenteFotos = entrada?.fuenteFotos ?? 'tienda';
  if (!['tienda', 'stocker'].includes(p.fuenteFotos)) throw error400('La fuente de las fotos tiene que ser la tienda o Stocker.');
  if (p.fuenteFotos === 'stocker' && !String(p.tiendaUrl || '').trim()) {
    p.tiendaUrl = '';
  } else {
    try {
      const u = new URL(String(p.tiendaUrl || ''));
      if (u.protocol !== 'https:' || hostInterno(u.hostname)) throw new Error('x');
      p.tiendaUrl = u.origin;
    } catch { throw error400('La dirección de la tienda tiene que ser una URL https, como https://apiisu.up.railway.app.'); }
  }
  p.fotosUrl = String(p.fotosUrl || '').trim();
  if (p.fotosUrl) {
    try {
      const u = new URL(p.fotosUrl);
      if (u.protocol !== 'https:') throw new Error('x');
      p.fotosUrl = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
    } catch { throw error400('La dirección de las fotos tiene que ser una URL https, como https://fotos.isuwaya.com.'); }
  }
  return p;
}

// La cuenta pedida (o la principal) del negocio.
const cuentaDe = (businessId, cuentaId = null) => ml.cuentaConectada(businessId, cuentaId);

// `fuenteFotos` no vive en publicarConfig sino en el negocio (Business.fuenteFotos): sirve también sin cuenta de ML.
async function parametros(businessId, cuentaId = null) {
  const cuenta = await cuentaDe(businessId, cuentaId);
  // `colchon` sale con el valor que rige (el guardado o el de fábrica según sea principal o no).
  return { ...parametrosDe(cuenta), colchon: await cuentasMl.colchonDe(cuenta), fuenteFotos: await fotosStocker.fuenteDe(businessId) };
}

/** Guarda los que vienen; los que faltan quedan como estaban. */
async function guardarParametros(businessId, cambios, cuentaId = null) {
  const cuenta = await cuentaDe(businessId, cuentaId);
  const actual = await fotosStocker.fuenteDe(businessId);
  const { fuenteFotos, revendedor, ...nuevos } = validarParametros({ ...parametrosDe(cuenta), ...(cambios || {}), fuenteFotos: cambios?.fuenteFotos ?? actual });
  await cuenta.update({ publicarConfig: JSON.stringify(nuevos) });
  if (fuenteFotos !== actual) await Business.update({ fuenteFotos }, { where: { id: businessId } });
  return { ...nuevos, colchon: await cuentasMl.colchonDe(cuenta), fuenteFotos };
}

// ── Precio "al revés" ─────────────────────────────────────────────

const redondear2 = (n) => Math.round(n * 100) / 100;

/*
 * Lo que tiene que quedarle a la cuenta por prenda, después de lo que cobra ML.
 *
 * La del dueño: costo × multiplicador + packing. La de un revendedor: su costo es el precio MAYORISTA (lo que le
 * cobra el dueño) y gana min(gananciaPct % del mayorista, gananciaTope) por prenda, sin packing (despacha el
 * depósito del dueño). El que llama pasa el mayorista como `costo`: ver datosDeStocker.
 */
function netoObjetivo(costo, p = PARAMETROS_POR_DEFECTO) {
  const c = Number(costo) || 0;
  if (!p.revendedor) return c * p.multiplicador + p.packing;
  return c + Math.min(c * p.gananciaPct / 100, p.gananciaTope);
}

// Lo mínimo que debería recuperar la cuenta por prenda: el costo y el packing (el revendedor, su mayorista).
const pisoDe = (costo, p = PARAMETROS_POR_DEFECTO) => (p.revendedor ? Number(costo) || 0 : (Number(costo) || 0) + p.packing);

/*
 * El precio que hay que publicar para que, después de lo que cobra ML y con el
 * descuento ya aplicado, al dueño le quede el neto que quiere.
 *
 *   neto = costo × multiplicador + packing
 *   Bajo el umbral: el precio sólo cubre la comisión.
 *   Sobre el umbral: ML obliga envío gratis y se ofrecen cuotas, así que el
 *   precio también tiene que pagar envío, impuestos y el costo de las cuotas.
 *
 * El umbral se mira con el precio YA inflado por el extra (publicadoSinEnvio):
 * es el que ve ML. Si se mirara antes, un producto justo bajo el umbral cruzaría
 * al publicarlo y saldría con envío gratis sin haberlo contado.
 *
 * `p.extraPct` es el extra de ese producto (el de los parámetros, o el que se
 * eligió para él). El publicado se redondea para arriba a pesos enteros: nunca
 * queda de menos.
 */
function precioMl(costo, p = PARAMETROS_POR_DEFECTO) {
  const c = Number(costo) || 0;
  const com = p.comisionPct / 100;
  const cuo = p.cuotasPct / 100;
  const ext = p.extraPct / 100;
  const neto = netoObjetivo(c, p);
  const sinEnvio = neto / (1 - com);
  // toFixed: 1000.0000000001 por redondeo de coma flotante no debe subir un peso.
  const aPesos = (n) => Math.ceil(Number(n.toFixed(6)));
  const publicadoSinEnvio = aPesos(sinEnvio / (1 - ext));
  // ">=": ML obliga el envío gratis "desde" el umbral, y se mira el precio ya redondeado, que es el que ve.
  const llevaEnvio = publicadoSinEnvio >= p.umbral;
  const publicado = llevaEnvio ? aPesos((neto + p.envioGratis + p.impuestos) / (1 - com - cuo) / (1 - ext)) : publicadoSinEnvio;
  const conDescuento = publicado * (1 - ext);
  const cobraMl = conDescuento * (com + (llevaEnvio ? cuo : 0));
  const fijos = llevaEnvio ? p.envioGratis + p.impuestos : 0;
  return {
    costo: c,
    neto: redondear2(neto),
    llevaEnvio,
    llevaCuotas: llevaEnvio && cuo > 0, // con cuotas en 0 % sólo hay envío gratis: sale Clásica
    publicado,
    conDescuento: redondear2(conDescuento),
    cobraMl: redondear2(cobraMl),
    envio: llevaEnvio ? p.envioGratis : 0,
    impuestos: llevaEnvio ? p.impuestos : 0,
    leQueda: redondear2(conDescuento - cobraMl - fijos),
  };
}

// ── Caché en memoria ──────────────────────────────────────────────

const cache = new Map();

/** Guarda la promesa, no el valor: dos vistas previas a la vez no leen dos veces. Un error no se guarda. */
function conCache(clave, ttlMs, fn) {
  const e = cache.get(clave);
  if (e && e.hasta > Date.now()) return e.valor;
  const valor = fn();
  cache.set(clave, { hasta: Date.now() + ttlMs, valor });
  valor.catch(() => { if (cache.get(clave)?.valor === valor) cache.delete(clave); });
  return valor;
}

// ── Fotos de la tienda ────────────────────────────────────────────

const TTL_FOTOS_MS = 15 * 60 * 1000;
const PEDIDOS_TIENDA = 8;
const TIMEOUT_TIENDA_MS = 10000;

/*
 * SKU de variante → fotos de SU color.
 *
 * Las propias del color, después las generales cargadas a mano y al final las
 * que dibuja la tienda (tarjeta de colores y guía de talles, `auto`). Nunca las
 * de otro color: una remera negra publicada con la foto de la blanca es una
 * venta que vuelve. Sin ninguna foto real (propia o general a mano) queda vacío
 * y esa variante no se publica: ML exige foto y la guía no puede ser la portada.
 * Topes (regla del dueño, 2026-11-30): hasta 5 del color y hasta 5 generales,
 * contando entre las generales la tarjeta de colores y la guía (que no se recortan).
 * Devuelve [sku, { urls, autos }], con `autos` = cuántas del final son de la tienda.
 */
function fotosPorColor(detalle, fotosUrl) {
  // .jpg: ML sólo acepta JPG y PNG, y la API de la tienda convierte la .webp al pedirla así.
  // shortcut: un CDN que sólo tenga .webp no sirve acá; ahí hay que subir también las .jpg.
  const url = (f) => `${fotosUrl}/${f.clave}-1200.jpg`;
  const exhibicion = detalle.exhibicion || [];
  const generales = exhibicion.filter((f) => !f.color && !f.auto).map(url);
  // La API ya las da en orden: colores y después guía.
  const autos = exhibicion.filter((f) => !f.color && f.auto).map(url);
  const salida = [];
  for (const v of detalle.variantes || []) {
    const propias = v.color ? [
      ...exhibicion.filter((f) => f.color === v.color).map(url),
      ...((detalle.colores || []).find((c) => c.clave === v.color)?.fotos || []).map(url),
    ] : [];
    const delColor = [...new Set(propias)].slice(0, FOTOS_POR_COLOR);
    const reales = [...new Set([...delColor, ...generales.slice(0, Math.max(0, FOTOS_GENERALES - autos.length))])];
    salida.push([v.sku, reales.length ? { urls: [...reales, ...autos], autos: autos.length } : { urls: [], autos: 0 }]);
  }
  return salida;
}

/** Hasta `max` fotos sin perder las `autos` del final (colores y guía): se recortan las reales. */
function recortarFotos(urls, autos, max) {
  if (urls.length <= max) return urls;
  const quedan = Math.min(autos, max - 1); // al menos una real, que es la portada
  return [...urls.slice(0, max - quedan), ...urls.slice(urls.length - quedan)];
}

/*
 * ¿El host de la tienda es de la red interna (loopback, privada, link-local, *.internal, un nombre sin punto)? La
 * dirección la escribe el usuario y el servidor la lee: sin esto, "https://postgres.railway.internal:5432" o
 * "https://169.254.169.254" servían para escanear la red de Railway con el error de conexión como respuesta.
 * shortcut: sólo mira el texto del host; un DNS público que apunte a una IP interna (rebinding) no se detecta.
 * Resolver con dns.lookup al leer, si algún día hace falta cerrarlo.
 */
function hostInterno(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local') || !h.includes('.') && !h.includes(':')) return true;
  // Una IPv4 dentro de una IPv6: la URL la normaliza a hexadecimal (::ffff:7f00:1), así que se vuelve a leer como 127.0.0.1.
  const mapeada = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const hex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  const v4 = mapeada ? mapeada[1] : (hex ? [parseInt(hex[1], 16) >> 8, parseInt(hex[1], 16) & 255, parseInt(hex[2], 16) >> 8, parseInt(hex[2], 16) & 255].join('.') : h);
  if (net.isIP(v4) === 4) {
    const [a, b] = v4.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (net.isIP(h) === 6) return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  return false;
}

/** Lee todo el catálogo de la tienda (pública, sin clave) y arma el índice por SKU. */
function indiceDeFotos(tienda, fotosUrl, { http = axios, esperar = dormir } = {}) {
  const clave = `fotos:${tienda}:${fotosUrl}`;
  return conCache(clave, TTL_FOTOS_MS, async () => {
    // También al leer: la dirección guardada puede ser anterior a esta validación.
    let interno = true;
    try { interno = hostInterno(new URL(tienda).hostname); } catch { /* URL ilegible */ }
    if (interno) throw Object.assign(new Error('La dirección de la tienda no es válida: tiene que ser una URL https pública.'), { status: 400 });
    // La API de la tienda limita los pedidos por IP (300 por minuto): ante un 429 se espera lo que ella pide.
    const get = (ruta) => con429(() => http.get(`${tienda}${ruta}`, { timeout: TIMEOUT_TIENDA_MS }), { intentos: 6, esperar }).then((r) => r.data);
    let lista;
    try {
      lista = await get('/v1/productos-slugs');
    } catch (e) {
      // Sin el texto del error: con una dirección interna delataba qué puertos y hosts responden.
      log.warn('ml-publicar', 'no se pudo leer la tienda', { error: sinDatos(e.message, 120) });
      throw Object.assign(new Error(`No se pudo leer la tienda (${tienda}).`), { status: 502 });
    }
    const porSku = new Map();
    const guiasPorSku = new Map(); // SKU → la guía de talles de isu del producto (o null)
    let fallidos = 0;
    await ml.enParalelo(Array.isArray(lista) ? lista : [], PEDIDOS_TIENDA, async (p) => {
      try {
        const detalle = await get(`/v1/productos/${encodeURIComponent(p.slug)}`);
        for (const [sku, fotos] of fotosPorColor(detalle, fotosUrl)) { porSku.set(sku, fotos); guiasPorSku.set(sku, detalle.guiaTalles || null); }
      } catch { fallidos += 1; }
    });
    // Un índice con huecos no se guarda: esos productos saldrían "sin fotos" durante 15 minutos aunque las tengan.
    if (fallidos) cache.delete(clave);
    return { porSku, guiasPorSku, productos: Array.isArray(lista) ? lista.length : 0, fallidos };
  });
}

// ── La publicación modelo ─────────────────────────────────────────

// Atributos de ML donde puede ir la tela del producto, en orden de preferencia (el primero que tenga la categoría).
const ATRIBUTOS_TELA = ['FABRIC_TYPE', 'MAIN_MATERIAL'];

// Lo propio de cada variante: se arma aparte, nunca se copia del modelo.
const ATRIBUTOS_PROPIOS = new Set(['COLOR', 'MAIN_COLOR', 'SIZE', 'SELLER_SKU', 'GTIN', 'SIZE_GRID_ROW_ID', 'SIZE_GRID_ID']);

const { normalizarTalle, leerGuia } = guiasMl;

/** El error de ML tal cual: mensaje + cada causa. El detalle crudo va aparte para quien quiera verlo. */
function textoDeError(err) {
  const d = err.response?.data;
  if (!d) return err.message;
  // Las guías de talles traen el detalle en `causes` o `errors`, no en `cause`.
  const lista = [d.cause, d.causes, d.errors].find((x) => Array.isArray(x) && x.length) || [];
  const causas = lista.map((c) => (typeof c === 'string' ? c : [c?.code, c?.message].filter(Boolean).join(': ') || JSON.stringify(c)));
  const cabeza = d.message || d.error || err.message;
  // Sin causas reconocibles va el cuerpo entero, recortado: sin el detalle no se sabe qué corregir.
  if (!causas.length && typeof d === 'object') causas.push(JSON.stringify(d).slice(0, 600));
  return `ML ${err.response.status}: ${[cabeza, ...causas].filter(Boolean).join(' | ')}`;
}

/*
 * Lo que se copia de la publicación del vendedor que sirve de modelo.
 * Los atributos sin valor se dejan: mandar uno vacío es un error de ML.
 */
async function leerModelo(itemId, { headers, http = ml.httpML, mlUserId = null }) {
  let item;
  try {
    ({ data: item } = await http.get(`${ML_API}/items/${itemId}`, { headers }));
  } catch (e) {
    throw Object.assign(new Error(`No se pudo leer la publicación modelo ${itemId}. ${textoDeError(e)}`), { status: 400 });
  }
  if (mlUserId && item.seller_id && String(item.seller_id) !== String(mlUserId)) {
    throw error400('La publicación modelo no es de la cuenta de Mercado Libre conectada.');
  }
  const atributos = [];
  for (const a of item.attributes || []) {
    const valor = a.value_name ?? a.values?.[0]?.name;
    if (ATRIBUTOS_PROPIOS.has(a.id) || ATRIBUTO_DE_ML.test(a.id) || valor == null || valor === '') continue;
    atributos.push(a.value_id && a.value_id !== '-1'
      ? { id: a.id, value_id: String(a.value_id), value_name: String(valor) }
      : { id: a.id, value_name: String(valor) });
  }
  let maxFotos = TOPE_FOTOS_DEFECTO;
  try {
    const { data: cat } = await http.get(`${ML_API}/categories/${item.category_id}`, { headers });
    maxFotos = Number(cat.max_pictures_per_item_var || cat.max_pictures_per_item) || TOPE_FOTOS_DEFECTO;
  } catch { /* se queda en el tope por defecto */ }
  // Si la categoría tiene atributo de tela/material, ahí va la tela del producto. Sin poder leerla, no se manda nada.
  let atributoTela = null;
  try {
    const { data: lista } = await http.get(`${ML_API}/categories/${item.category_id}/attributes`, { headers });
    const ids = new Map((Array.isArray(lista) ? lista : []).map((a) => [a.id, a]));
    const id = ATRIBUTOS_TELA.find((x) => ids.has(x));
    if (id) atributoTela = { id, valores: (ids.get(id).values || []).map((v) => ({ id: String(v.id), name: v.name })) };
  } catch { /* la tela queda sólo en el título */ }
  const envio = item.shipping || {};
  return {
    itemId: String(item.id || itemId),
    titulo: item.title || item.family_name || null,
    // Para sumar variantes a esta misma publicación: en User Products se agrupan por family_name.
    familyName: item.family_name || null,
    precio: item.price ?? null,
    link: item.permalink || null,
    categoriaId: item.category_id,
    // El dominio decide qué medidas acepta la guía de talles de ML: va sin el "MLA-" (T_SHIRTS).
    dominio: guiasMl.dominioSinSitio(item.domain_id) || null,
    tipo: item.listing_type_id,
    tresCuotas: tiene3Cuotas(item),
    genero: atributos.find((a) => a.id === 'GENDER')?.value_name || null,
    atributos,
    atributoTela,
    envio: { mode: envio.mode || 'me2', logistic_type: envio.logistic_type || null, local_pick_up: envio.local_pick_up ?? null },
    saleTerms: (item.sale_terms || [])
      .filter((t) => TERMINOS_COPIABLES.has(t.id) && (t.value_name != null || t.value_id != null))
      .map((t) => (t.value_id ? { id: t.id, value_id: String(t.value_id), value_name: t.value_name } : { id: t.id, value_name: t.value_name })),
    maxFotos,
  };
}

// ── Qué se publica ────────────────────────────────────────────────

const { problema } = fichasMl; // { codigo, mensaje, campo? }: el campo sólo cuando el problema es de un dato de la ficha

/*
 * El público de un género, igual para Stocker ("Hombre", "Niños", "Unisex") y
 * para el GENDER de ML ("Hombre", "Niñas", "Sin género infantil"…). El género y
 * la guía de talles se copian del modelo: con uno de otro público ML rechaza
 * ("the words in the title match the gender") o deja una guía que no corresponde.
 */
function publicoDe(genero) {
  const g = String(genero || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  if (!g) return null;
  if (/nin|bebe|infantil|kid/.test(g)) return 'niños';
  if (/unisex|sin genero/.test(g)) return 'unisex';
  if (/mujer|dama|femenin/.test(g)) return 'mujer';
  if (/hombre|caballero|masculin/.test(g)) return 'hombre';
  return null;
}

function textoPlano(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').trim().slice(0, 50000);
}

/*
 * La tela dentro del título, si no está. Va al final y es lo que se respeta: si
 * el título pasa del tope se recorta el título, no la tela. Dos telas del mismo
 * modelo con el mismo título serían la misma publicación para ML.
 */
function tituloConTela(titulo, tela) {
  const t = String(titulo || '').trim().replace(/\s+/g, ' ');
  const k = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (!tela || k(t).includes(k(tela))) return t;
  const cabe = Math.max(TOPE_FAMILY_NAME - tela.length - 1, 1);
  const corte = t.slice(0, cabe);
  return `${t.length > cabe ? corte.slice(0, Math.max(corte.lastIndexOf(' '), 1)).trim() : t} ${tela}`;
}

function recortarFamilyName(nombre) {
  const n = String(nombre || '').trim().replace(/\s+/g, ' ');
  if (n.length <= TOPE_FAMILY_NAME) return n;
  const corte = n.slice(0, TOPE_FAMILY_NAME);
  return corte.slice(0, Math.max(corte.lastIndexOf(' '), 1)).trim();
}

/*
 * La vista previa, sin tocar nada de afuera: recibe todo ya leído.
 *
 *   productos   lo que eligió el usuario [{ skuAgrupador, familyName?, descripcion?, extra? }]
 *   datos       lo de Stocker por skuAgrupador: { titulo, descripcion, costo, variantes:[{ sku, color, talle, stock, costo, esPack }] }
 *   fotos       Map SKU → { urls, autos }
 *   guias       Map skuAgrupador → la guía de ML resuelta (resolverGuias); sin entrada: SIN_GUIA_ISU
 *   publicados  Map SKU → { mlItemId, permalink } (lo que ya está en ML)
 *
 * Cada variante sale con `problemas` y `publicable`. Todo problema bloquea esa
 * variante (no el resto del producto): publicarla igual sería un error de ML
 * (talle fuera de la guía, sin foto) o una pérdida (sin costo).
 */
/*
 * `fichas`: skuAgrupador → la ficha de un producto que NO es ropa (armarFichaOtros). Sin entrada es ropa:
 * guía de talles de isu y ficha copiada del modelo, como siempre. Con ella no hay guía ni talle, y la
 * categoría, los atributos y el GTIN salen de la ficha y de cada variante (mercadolibreFichaService).
 *
 * `propios`: skuAgrupador → la publicación que ese producto YA tiene en ML
 * (leída como modelo), o { error } si no se pudo leer. Un producto con alguna
 * variante publicada no abre otra familia: las que faltan se suman a la suya,
 * con SU family_name, categoría y ficha, que es lo que hace que
 * ML las agrupe en la misma publicación. El modelo elegido es para los nuevos.
 */
function armarVista({ productos, datos, parametros: params, modelo: elegido, propios = new Map(), fotos, publicados, guias = new Map(), fuente = 'tienda', fichas = new Map() }) {
  return productos.map((pedido) => {
    const d = datos.get(pedido.skuAgrupador);
    const propio = propios.get(pedido.skuAgrupador) || null;
    const otros = fichas.get(pedido.skuAgrupador) || null;
    const modelo = otros ? otros.modelo : propio && !propio.error ? propio : elegido;
    if (!d) {
      return {
        skuAgrupador: pedido.skuAgrupador, familyName: null, variantes: [], publicables: 0, avisos: [],
        problemas: [problema('PRODUCTO_NO_ENCONTRADO', 'No hay un producto activo con ese SKU en Stocker.')],
      };
    }
    const extraPct = pedido.extra != null ? Number(pedido.extra) : params.extraPct;
    const p = { ...params, extraPct };
    const avisos = [];
    const existente = propio && !propio.error && propio.familyName ? propio : null;
    // Con publicación propia el título no se elige: tiene que ser el de ella, o ML arma otra familia.
    const titulo = existente ? existente.familyName : tituloConTela(pedido.familyName || d.titulo, d.tela);
    const familyName = existente ? existente.familyName : recortarFamilyName(titulo);
    if (existente) {
      avisos.push(`Este producto ya tiene publicación en Mercado Libre ("${existente.familyName}"): las variantes que faltan se suman a esa, con su categoría, ficha y guía de talles.`);
    } else if (familyName !== String(titulo).trim().replace(/\s+/g, ' ')) {
      avisos.push(`El título pasaba de ${TOPE_FAMILY_NAME} caracteres: se publica como "${familyName}".`);
    }
    // No se pudo leer la publicación que ya tiene, o es del formato viejo (con variaciones adentro): abrir otra la duplicaría.
    const sinPropia = propio && !existente
      ? problema('PUBLICACION_EXISTENTE', propio.error
        ? `Este producto ya tiene publicación en Mercado Libre pero no se pudo leer (${propio.error}): probá de nuevo en un rato.`
        : 'Este producto ya tiene una publicación del formato viejo (con las variantes adentro): las que faltan se agregan a mano en Mercado Libre.')
      : null;
    const guia = otros ? { problemas: [], filas: {}, nombres: {} } : guias.get(pedido.skuAgrupador) || { problemas: [problema('SIN_GUIA_ISU', MENSAJE_SIN_GUIA[fuente])], filas: {}, nombres: {} };
    if (otros) avisos.push(...otros.r.avisos);
    // Lo que no depende de la variante (categoría ilegible, falta un dato de la ficha) frena a todas.
    const bloqueoOtros = Boolean(otros?.r.problemas.length);
    const costoProducto = Number(d.costo) || 0;
    const [suPublico, elDelModelo] = [publicoDe(d.genero), publicoDe(modelo.genero)];
    // Un producto unisex puede ir con cualquier modelo (se avisa); uno de hombre, mujer o niños, sólo con uno de su público.
    const otroPublico = suPublico && elDelModelo && suPublico !== elDelModelo;
    // Si se suma a su propia publicación, el género ya es el de ella y ML ya lo aceptó: no se frena.
    const generoDistinto = !existente && otroPublico && suPublico !== 'unisex';
    if (!existente && otroPublico && !generoDistinto) avisos.push(`El producto es unisex y la publicación modelo es de ${modelo.genero}: se publica con ese género y su guía de talles.`);
    const variantes = d.variantes.map((v) => {
      const costo = Number(v.costo) > 0 ? Number(v.costo) : costoProducto;
      const precio = costo > 0 ? precioMl(costo, p) : null;
      const { urls, autos } = fotos.get(v.sku) || { urls: [], autos: 0 };
      const talleGuia = guia.nombres[normalizarTalle(v.talle)] ?? null; // el talle de isu tal cual: el SIZE de la variante tiene que ser idéntico
      const fila = guia.filas[normalizarTalle(v.talle)] || null; // sin fila todavía si la guía se crea al publicar
      const ya = publicados.get(v.sku);
      const ox = otros ? otros.r.porVariante.get(v.sku) : null;
      const problemas = [];
      if (v.esPack) problemas.push(problema('ES_PACK', 'Es un pack: se publica a mano.'));
      // Publicarla la crearía con una unidad fantasma que se podría vender antes de bajarla a 0.
      if (v.pausada) problemas.push(problema('PAUSADA', 'Está pausada desde Stocker: reanudala para poder publicarla.'));
      if (!precio) problemas.push(problema('SIN_COSTO', params.revendedor
        ? 'No tiene precio mayorista cargado en Stocker (ni la variante ni el producto).'
        : 'No tiene costo cargado en Stocker (ni la variante ni el producto).'));
      if (!urls.length) problemas.push(problema('SIN_FOTOS', fuente === 'stocker'
        ? 'No hay fotos de este color ni generales cargadas en Stocker: cargalas en el detalle del producto.'
        : 'La tienda no tiene fotos de este color ni generales para este SKU.'));
      if (!otros && !guia.problemas.length && talleGuia == null) problemas.push(problema('TALLE_FUERA_DE_GUIA', `El talle "${v.talle ?? ''}" no está en la guía de talles de isu del producto: se publica cuando se agregue a la guía (las demás variantes salen igual).`));
      // El precio sobre el umbral cuenta 3 cuotas a 8,5 %: sólo valen si el modelo es Premium con el tag. Si no, ML cobraría otra cosa.
      if (precio?.llevaCuotas && !(modelo.tipo === 'gold_pro' && modelo.tresCuotas)) {
        problemas.push(problema('MODELO_SIN_3_CUOTAS', modelo.sinModelo
          ? 'Este precio cuenta 3 cuotas sin interés y no hay publicación modelo Premium con el tag de 3 cuotas: elegí una.'
          : 'Este precio cuenta 3 cuotas sin interés, pero la publicación modelo no es Premium con el tag de 3 cuotas: elegí un modelo que lo sea.'));
      }
      if (ox) problemas.push(...ox.problemas);
      // Una variante que se separa del resto sale con su propio family_name. Sumada a una publicación que ya existe va con el de ella.
      const familyNameVariante = ox?.familyNameSufijo && !existente ? recortarFamilyName(tituloConTela(familyName, ox.familyNameSufijo)) : null;
      return {
        sku: v.sku, color: otros ? ox?.color ?? null : v.color, talle: otros ? null : v.talle, stock: v.stock, costo,
        ...(otros ? { ejesTexto: (d.variantes.find((x) => x.sku === v.sku)?.ejes || []).map((e) => e.valor).join(' · '), atributosEje: ox?.atributosEje || [], gtin: ox?.gtin ?? null } : {}),
        ...(familyNameVariante ? { familyName: familyNameVariante } : {}),
        precio, fotos: recortarFotos(urls, autos, modelo.maxFotos), filaGuia: fila, talleGuia,
        yaPublicada: ya ? { itemId: ya.mlItemId, link: ya.permalink || ml.enlaceDe(ya.mlItemId) } : null,
        problemas,
        publicable: !ya && !problemas.length && !generoDistinto && !sinPropia && !guia.problemas.length && !bloqueoOtros,
      };
    });
    // Las variantes que se separan salen cada una con su family_name: si dos distintas quedan con el mismo (el sufijo ya estaba en el título, o el recorte lo comió), ML las confunde.
    if (otros && !existente) {
      const norm = fichasMl.norm;
      const sufijoDe = (v) => norm(otros.r.porVariante.get(v.sku)?.familyNameSufijo || '');
      const porNombre = new Map();
      for (const v of variantes) {
        const k = norm(v.familyName ?? familyName);
        porNombre.set(k, new Set([...(porNombre.get(k) || []), sufijoDe(v)]));
      }
      for (const v of variantes) {
        if (porNombre.get(norm(v.familyName ?? familyName)).size < 2) continue;
        v.problemas.push(problema('FAMILY_NAME_REPETIDO', `Esta variante sale con el mismo título que otra del producto ("${v.familyName ?? familyName}") y Mercado Libre no las distingue: cambiá el título del producto o el valor del eje.`));
        v.publicable = false;
      }
    }
    if (modelo.tipo === 'gold_pro' && variantes.some((v) => v.precio && !v.precio.llevaCuotas)) {
      avisos.push('Bajo el umbral de envío gratis se publica como Clásica (sin cuotas), porque el precio no las cubre.');
    }
    if (!otros && fuente === 'stocker') avisos.push('¿No es ropa? Elegí el tipo «Otros» y su categoría en la ficha de Mercado Libre.');
    if (guia.accion === 'crear') avisos.push(`La guía de talles "${guia.nombre}" se crea en Mercado Libre al publicar.`);
    if (guia.accion === 'ampliar') avisos.push(`A la guía de talles de Mercado Libre ${guia.chartId} se le suman los talles ${guia.nuevos.join(', ')} al publicar: las publicaciones que ya la usan no cambian.`);
    if (guia.accion === 'reusar') avisos.push(`Usa la guía de talles ya creada en Mercado Libre (${guia.chartId}, "${guia.nombre}"): coincide con la de isu.`);
    return {
      skuAgrupador: pedido.skuAgrupador,
      familyName,
      tela: d.tela || null,
      tipo: otros ? 'otros' : 'ropa',
      ...(otros ? { categoria: otros.categoria, tipoPropuesto: otros.tipoPropuesto, campos: otros.r.campos, ejes: otros.r.ejes } : {}),
      guia: guia.accion ? { accion: guia.accion, nombre: guia.nombre, chartId: guia.chartId || null, hash: guia.hash } : null,
      descripcion: pedido.descripcion != null ? textoPlano(pedido.descripcion) : textoPlano(d.descripcion),
      extraPct,
      costo: costoProducto,
      precio: costoProducto > 0 ? precioMl(costoProducto, p) : null,
      avisos,
      existente: existente ? { itemId: existente.itemId, link: existente.link || ml.enlaceDe(existente.itemId), familyName: existente.familyName, precio: existente.precio } : null,
      problemas: [
        ...(variantes.length ? [] : [problema('SIN_VARIANTES', 'No tiene variantes activas.')]),
        ...(sinPropia ? [sinPropia] : []),
        ...guia.problemas,
        ...(otros ? otros.r.problemas : []),
        ...(generoDistinto ? [problema('GENERO_DISTINTO', `Este producto es de ${d.genero} y la publicación modelo es de ${modelo.genero}: elegí un modelo de ${d.genero} (el género se copia del modelo).`)] : []),
      ],
      publicables: variantes.filter((v) => v.publicable).length,
      variantes,
    };
  });
}

/*
 * El cuerpo de POST /items de una variante (modelo User Products).
 *
 * Sin `title` ni `variations`: con la cuenta en el modelo nuevo, ML da 400 si
 * van. Las fotos del color van en cada ítem. SIZE_GRID_ROW_ID es de la fila del
 * talle en la guía de ML del producto (la de isu hecha guía nativa). El tag de 3 cuotas va cuando el precio las
 * cubre (la vista bloquea la variante si el modelo no es Premium con el tag);
 * sin cuotas, el tipo Premium (que trae 6 por defecto) baja a Clásica para que
 * el precio calculado sea el que se cobra.
 */
function armarItem({ modelo, producto, variante }) {
  const llevaCuotas = variante.precio.llevaCuotas;
  const tipo = !llevaCuotas && modelo.tipo === 'gold_pro' ? 'gold_special' : modelo.tipo;
  const atributos = [...modelo.atributos];
  // La tela del producto pisa la que traiga el modelo (puede ser de otra tela).
  // Si no se pudo leer la ficha de la categoría, se usa el que el modelo ya trae.
  const destinoTela = modelo.atributoTela || (() => { const a = modelo.atributos.find((x) => ATRIBUTOS_TELA.includes(x.id)); return a && { id: a.id, valores: [] }; })();
  const deOtros = Boolean(variante.atributosEje); // producto que no es ropa: sin talle ni guía, los atributos de eje y el GTIN ya vienen resueltos
  if (producto.tela && destinoTela && !deOtros) {
    const { id, valores } = destinoTela;
    const k = (x) => String(x ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    const valor = valores.find((v) => k(v.name) === k(producto.tela));
    const i = atributos.findIndex((a) => a.id === id);
    if (i >= 0) atributos.splice(i, 1);
    atributos.push(valor ? { id, value_id: valor.id, value_name: valor.name } : { id, value_name: producto.tela });
  }
  if (deOtros) {
    // Con el color de la publicación que ya tiene, el mismo valor que ella (ver abajo).
    atributos.push(...variante.atributosEje.filter((a) => !(variante.colorMl && a.id === 'COLOR')));
    if (variante.colorMl) atributos.push({ ...variante.colorMl });
  } else {
    // Si la publicación ya tiene ese color, el MISMO valor de ML: con otro nombre ("Azul" y "Azul marino") ML lo muestra como otro color.
    if (variante.colorMl) atributos.push({ ...variante.colorMl });
    else if (variante.color) atributos.push({ id: 'COLOR', value_name: String(variante.color) });
    if (variante.talle) atributos.push({ id: 'SIZE', value_name: String(variante.talleGuia || variante.talle) });
    // La guía de ML creada desde la de isu del producto, y la fila de SU talle (no la del modelo).
    if (producto.guia?.chartId && variante.filaGuia) {
      atributos.push({ id: 'SIZE_GRID_ID', value_name: producto.guia.chartId });
      atributos.push({ id: 'SIZE_GRID_ROW_ID', value_name: variante.filaGuia });
    }
  }
  atributos.push({ id: 'SELLER_SKU', value_name: variante.sku });

  const envio = { mode: modelo.envio.mode };
  // El tipo de logística (logistic_type) no se manda: lo asigna ML, y copiarlo da "Client not allowed to update item null logistic_type".
  if (modelo.envio.local_pick_up != null) envio.local_pick_up = modelo.envio.local_pick_up;
  if (modelo.envio.mode === 'me2') envio.free_shipping = variante.precio.llevaEnvio;

  const item = {
    family_name: variante.familyName ?? producto.familyName, // sólo cambia en las variantes que se separan (productos que no son ropa)
    category_id: modelo.categoriaId,
    price: variante.precio.publicado,
    currency_id: 'ARS',
    // Sin stock va con una unidad fantasma: ML no crea un ítem en 0. publicarItems la saca enseguida y queda pausada.
    available_quantity: Math.max(1, variante.stock),
    buying_mode: 'buy_it_now',
    condition: 'new',
    listing_type_id: tipo,
    shipping: envio,
    pictures: variante.fotos.map((source) => ({ source })),
    attributes: atributos,
  };
  if (modelo.saleTerms.length) item.sale_terms = modelo.saleTerms;
  if (producto.descripcion) item.description = { plain_text: producto.descripcion };
  if (modelo.tresCuotas && llevaCuotas) item.tags = [TAG_3_CUOTAS];
  return item;
}

// ── El color con que ya está publicada cada variante ──────────────
/*
 * En User Products cada variante es un ítem y ML arma el selector de color con
 * el atributo COLOR de cada uno: dos ítems del mismo color de Stocker con
 * valores distintos ("Azul" y "Azul marino") aparecen como dos colores. Pasa
 * cuando la publicación vieja se hizo con un nombre y Stocker usa otro.
 *
 * Por cada color de Stocker (el cruce es por SKU, no por nombre) devuelve el
 * valor que tiene la mayoría de sus ítems (a igualdad, el del ítem más viejo)
 * y los ítems que se desviaron de él.
 */
const claveColor = (c) => String(c ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
const mismoColor = (a, b) => (a.value_id && b.value_id ? a.value_id === b.value_id : claveColor(a.value_name) === claveColor(b.value_name));
const numeroDeItem = (id) => Number(String(id).replace(/\D/g, '')) || 0;

// Se leen con ml.traerItems (/items/bulk): el multiget /items?ids= ML lo dio de baja y contesta 403.
async function coloresPublicados({ variantes, publicados, headers, esperar = dormir, leerItems = (ids) => ml.traerItems(ids, headers) }) {
  const colorDeItem = new Map();
  for (const v of variantes) {
    const p = publicados.get(v.sku);
    // Con mlVariationId es una publicación del formato viejo: ahí el color es de la variación, no del ítem.
    if (p?.mlItemId && !p.mlVariationId && v.color) colorDeItem.set(String(p.mlItemId), v.color);
  }
  const ids = [...colorDeItem.keys()];
  const porColor = new Map();
  for (let i = 0; i < ids.length; i += 20) {
    const items = await con429(() => leerItems(ids.slice(i, i + 20)), { esperar });
    for (const body of items || []) {
      const a = (body.attributes || []).find((x) => x.id === 'COLOR');
      if (!a || (a.value_name == null && !a.value_id)) continue;
      const color = colorDeItem.get(String(body.id));
      const attr = a.value_id && a.value_id !== '-1'
        ? { id: 'COLOR', value_id: String(a.value_id), value_name: String(a.value_name ?? '') }
        : { id: 'COLOR', value_name: String(a.value_name) };
      const k = claveColor(color);
      if (!porColor.has(k)) porColor.set(k, { color, items: [] });
      porColor.get(k).items.push({ itemId: String(body.id), attr });
    }
  }
  const salida = new Map();
  for (const [k, { color, items }] of porColor) {
    const valores = [];
    for (const it of items) {
      const g = valores.find((x) => mismoColor(x.attr, it.attr));
      if (g) { g.n += 1; g.viejo = Math.min(g.viejo, numeroDeItem(it.itemId)); } else valores.push({ attr: it.attr, n: 1, viejo: numeroDeItem(it.itemId) });
    }
    valores.sort((a, b) => b.n - a.n || a.viejo - b.viejo);
    const canonico = valores[0].attr;
    salida.set(k, {
      color, canonico,
      valores: valores.map((x) => x.attr.value_name),
      aCambiar: items.filter((it) => !mismoColor(it.attr, canonico)).map((it) => ({ itemId: it.itemId, de: it.attr.value_name })),
    });
  }
  return salida;
}

// ── Hablar con ML ─────────────────────────────────────────────────

const dormir = (ms) => new Promise((listo) => setTimeout(listo, ms));

/*
 * Reintenta ante 429 (demasiados pedidos) con espera creciente; respeta
 * Retry-After si viene. Los demás errores suben tal cual: reintentar un POST
 * que falló por otra causa puede duplicar la publicación.
 */
async function con429(fn, { intentos = 4, baseMs = 1000, esperar = dormir } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (err.response?.status !== 429 || i >= intentos) throw err;
      const pedido = Number(err.response.headers?.['retry-after']) * 1000;
      await esperar(Math.min(pedido > 0 ? pedido : baseMs * 2 ** (i - 1) * (1 + Math.random() * 0.25), 30000));
    }
  }
}

/*
 * Si ML rechaza el tag de 3 cuotas el error sale tal cual y esa variante no se
 * publica: sin el tag, un Premium trae 6 cuotas sin interés por defecto, que le
 * cuestan a ML más que el 8,5 % del precio y se llevarían la ganancia.
 */
const mandar = (url, payload, { http, headers, esperar }) => con429(() => http.post(url, payload, { headers }), { esperar });

// ── El descuento propio (seller-promotions, PRICE_DISCOUNT) ───────
/*
 * El precio se publica inflado por el "extra" justamente para poder mostrar
 * ese descuento: acá se pone. ML lo deja durar 14 días como mucho (se piden 13
 * para no pisar el borde) y exige 5 % o más, ítem activo y reputación verde;
 * por eso una publicación pausada no lo recibe al crearse y `renovarDescuentos`
 * lo pone cuando se activa y lo vuelve a poner cada vez que vence.
 */
const DESCUENTO_MIN_PCT = 5;
const DIAS_DESCUENTO = 13;
const UN_DIA_MS = 24 * 60 * 60 * 1000;
const diaAr = (fecha) => new Date(fecha.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
// Para abajo: redondeado para arriba, un 5 % justo quedaría en 4,9 % y ML lo rechaza. La calculadora usa esta misma cuenta.
const precioConDescuento = (precio, pct) => Math.floor(precio * (1 - pct / 100));

async function ponerDescuento({ itemId, precio, pct, headers, http = ml.httpML, esperar = dormir, ahora = new Date() }) {
  const hasta = new Date(ahora.getTime() + DIAS_DESCUENTO * UN_DIA_MS);
  await con429(() => http.post(`${ML_API}/seller-promotions/items/${itemId}?app_version=v2`, {
    deal_price: precioConDescuento(precio, pct),
    start_date: `${diaAr(ahora)}T00:00:00`,
    finish_date: `${diaAr(hasta)}T00:00:00`,
    promotion_type: 'PRICE_DISCOUNT',
  }, { headers }), { esperar });
  return hasta;
}

/*
 * Pone el descuento a las publicaciones de la cuenta que lo llevan y no lo
 * tienen vigente: las que vencieron y las que se crearon pausadas y ya están
 * activas. Si ML lo rechaza (reputación, una oferta de ML encima) se reintenta
 * al día siguiente, no en cada vuelta.
 */
async function renovarDescuentos(cuenta, { http = ml.httpML, esperar = dormir, ahora = new Date(), leerItems = null } = {}) {
  const links = await MercadoLibreLink.findAll({ where: {
    businessId: cuenta.businessId, ...await cuentasMl.filtroDeCuenta(cuenta), descuentoPct: { [Op.gte]: DESCUENTO_MIN_PCT },
    [Op.or]: [{ descuentoHasta: null }, { descuentoHasta: { [Op.lt]: ahora } }],
  } });
  const r = { renovados: 0, fallaron: 0 };
  if (!links.length) return r;
  const headers = { Authorization: `Bearer ${await ml.tokenValido(cuenta)}` };
  // Con ml.traerItems (/items/bulk): el multiget /items?ids= ML lo dio de baja y contesta 403.
  const leer = leerItems || ((ids) => ml.traerItems(ids, headers));
  for (let i = 0; i < links.length; i += 20) {
    const tanda = links.slice(i, i + 20);
    const leidos = await con429(() => leer(tanda.map((l) => String(l.mlItemId))), { esperar });
    const items = new Map((leidos || []).map((x) => [String(x.id), x]));
    for (const link of tanda) {
      const item = items.get(link.mlItemId);
      if (!item || item.status !== 'active') continue; // pausada: se mira de nuevo en la próxima vuelta
      try {
        const hasta = await ponerDescuento({ itemId: link.mlItemId, precio: item.original_price || item.price, pct: link.descuentoPct, headers, http, esperar, ahora });
        await link.update({ descuentoHasta: hasta });
        r.renovados += 1;
      } catch (e) {
        r.fallaron += 1;
        await link.update({ descuentoHasta: new Date(ahora.getTime() + UN_DIA_MS), ultimoError: `Descuento: ${textoDeError(e)}`.slice(0, 500) }).catch(() => {});
      }
    }
  }
  return r;
}

/*
 * Publica los ítems de a uno (en serie: ML limita los pedidos por app y un 429
 * a mitad de tanda es peor que ir de a uno).
 *
 *   items       [{ sku, payload }]
 *   publicados  Map/Set de SKU ya en ML: se saltean, así reintentar una tanda
 *               que quedó a medias no duplica nada. Lo que se va creando se suma.
 *
 * `alCrear` guarda cada ítem creado (en Stocker, como vínculo SKU ↔ ítem).
 *
 * Un ítem con `fantasma` (la variante no tiene stock) se crea con una unidad y
 * en el mismo momento se pasa a 0: ML lo deja pausado y la sincronización lo
 * activa sola cuando entre mercadería. Entre un paso y otro hay un instante en
 * que se puede vender esa unidad: por eso va pegado a la creación y, si falla,
 * queda avisado bien claro para pausarlo a mano.
 *
 * Devuelve { porSku }, con por SKU: 'publicada' (itemId, link, pausada),
 * 'salteada' o 'error' (el texto de ML y el detalle crudo).
 */
async function publicarItems({ items, publicados, http = ml.httpML, headers, esperar = dormir, onProgreso = () => {}, alCrear = async () => {} }) {
  const porSku = {};
  const vistos = new Set(publicados instanceof Map ? publicados.keys() : publicados);
  onProgreso({ total: items.length, hechos: 0, porSku });
  let hechos = 0;
  for (const { sku, payload, fantasma, descuentoPct = null } of items) {
    if (vistos.has(sku)) {
      porSku[sku] = { estado: 'salteada', motivo: 'Ese SKU ya está publicado en Mercado Libre.' };
    } else {
      try {
        const { data } = await mandar(`${ML_API}/items`, payload, { http, headers, esperar });
        vistos.add(sku);
        porSku[sku] = { estado: 'publicada', itemId: data.id, link: data.permalink || ml.enlaceDe(data.id) };
        // La campaña de 3 cuotas se pide con el tag, pero la decide ML: si no quedó, que se sepa (una Premium sin ella ofrece 6 cuotas, que cuestan más).
        if ((payload.tags || []).includes(TAG_3_CUOTAS) && !tiene3Cuotas(data)) {
          porSku[sku].avisos = ['Se publicó, pero Mercado Libre no le puso las 3 cuotas sin interés: revisala en ML (una Premium sin esa campaña ofrece 6 cuotas, que te cuestan más).'];
        }
        if (fantasma) {
          try {
            await con429(() => http.put(`${ML_API}/items/${data.id}`, { available_quantity: 0 }, { headers }), { esperar });
            porSku[sku].pausada = true;
          } catch (e) {
            porSku[sku].avisos = [...(porSku[sku].avisos || []), `OJO: se publicó con 1 unidad que no existe y no se pudo pasar a 0 (${textoDeError(e)}). Pausala a mano en Mercado Libre.`];
          }
        }
        // El descuento por el que se infló el precio. La pausada no lo admite: lo pone el barrido cuando se active.
        const llevaDescuento = descuentoPct >= DESCUENTO_MIN_PCT;
        let descuentoHasta = null;
        if (llevaDescuento && !fantasma) {
          try {
            descuentoHasta = await ponerDescuento({ itemId: data.id, precio: payload.price, pct: descuentoPct, headers, http, esperar });
            porSku[sku].descuentoPct = descuentoPct;
          } catch (e) {
            porSku[sku].avisos = [...(porSku[sku].avisos || []), `Se publicó, pero Mercado Libre no aceptó el descuento del ${descuentoPct} % (${textoDeError(e)}). Se vuelve a intentar solo en una hora.`];
          }
        }
        // Sin esto, la búsqueda de ML tarda en mostrar lo recién creado y reintentar la tanda lo duplicaría.
        try { await alCrear({ sku, itemId: data.id, titulo: payload.family_name, descuentoPct: llevaDescuento ? descuentoPct : null, descuentoHasta }); } catch (e) {
          porSku[sku].avisos = [...(porSku[sku].avisos || []), `Se publicó, pero no se pudo guardar el vínculo con el SKU (${e.message}): vinculalo a mano para que se sincronice el stock.`];
        }
      } catch (err) {
        porSku[sku] = { estado: 'error', error: textoDeError(err), detalle: err.response?.data ?? null };
      }
    }
    hechos += 1;
    onProgreso({ total: items.length, hechos, porSku });
  }
  return { porSku };
}

/*
 * POST /items/validate de cada ítem: lo que ML diría sin crear nada. Que
 * `/items/validate` replique las reglas de moda y de User Products no está
 * confirmado (ver el informe), así que "ok" acá no garantiza que publicar vaya
 * a andar.
 */
async function validarItems({ items, http = ml.httpML, headers, esperar = dormir }) {
  const porSku = {};
  for (const { sku, payload } of items) {
    try {
      await mandar(`${ML_API}/items/validate`, payload, { http, headers, esperar });
      porSku[sku] = { ok: true, errores: [], avisos: [] };
    } catch (err) {
      const causas = err.response?.data?.cause || [];
      const errores = causas.filter((c) => c?.type !== 'warning');
      if (err.response?.status === 400 && causas.length && !errores.length) {
        porSku[sku] = { ok: true, errores: [], avisos: causas.map((c) => c.message || c.code) };
      } else {
        porSku[sku] = { ok: false, errores: [textoDeError(err)], detalle: err.response?.data ?? null };
      }
    }
  }
  return { porSku };
}

// ── La guía de talles de ML, desde la de isu ──────────────────────

const TTL_SPECS_MS = 60 * 60 * 1000;
const problemaGuia = (guia, codigo, mensaje) => ({ ...guia, problemas: [...(guia.problemas || []), problema(codigo, mensaje)] });

/*
 * Por producto, la guía de ML que le toca: Map skuAgrupador → { problemas, nombre, hash,
 * accion: 'crear' | 'reusar' | 'creada', chartId, filas (talle → id de fila), nombres (talle → como lo escribe la guía) }.
 *
 * Mismo hash (dominio, género, talles, medidas, valores): se reusa la guía que ya está
 * en la tabla; otro hash: guía nueva. `crearDe` son los productos para los que se crea de
 * verdad en ML (sólo al publicar): sin ella (vista previa, validar) no se crea nada, sólo se
 * lee. La guía de ML se lee siempre que existe y se compara con la de isu: si difiere,
 * GUIA_ML_DISTINTA y no se publica.
 */
async function resolverGuias({ businessId, cuenta = null, productos, datos, guiasIsu, modeloDe, headers, http = ml.httpML, crearDe = new Set(), fuente = 'tienda' }) {
  const memo = new Map(); // dominio|hash → resolución: dos productos con la misma guía comparten la creación
  const resolver = async (skuAgrupador, d) => {
    const guiaIsu = d.variantes.map((v) => guiasIsu.get(v.sku)).find(Boolean);
    if (!guiaIsu) return { problemas: [problema('SIN_GUIA_ISU', MENSAJE_SIN_GUIA[fuente])], filas: {}, nombres: {} };
    const modelo = modeloDe(skuAgrupador);
    const base = { problemas: [], filas: {}, nombres: {} };
    if (!modelo.dominio) return problemaGuia(base, 'SIN_DOMINIO_ML', 'La publicación modelo no trae dominio (domain_id): no se sabe qué medidas acepta la guía de ML.');
    let specs;
    try {
      specs = await conCache(claveSpecs(modelo.dominio, modelo.atributos), TTL_SPECS_MS, () => guiasMl.leerEspecificaciones(modelo.dominio, headers, http, modelo.atributos));
    } catch (e) {
      return problemaGuia(base, 'ESPECIFICACIONES_ML', `No se pudo leer qué medidas acepta Mercado Libre para ${modelo.dominio} (${textoDeError(e)}).`);
    }
    const arm = guiasMl.armarGuia({ guiaIsu, dominio: modelo.dominio, specs, modelo });
    if (arm.problemas.length) return { ...base, problemas: arm.problemas, nombre: arm.nombre, hash: arm.hash };
    const clave = `${modelo.dominio}|${arm.hash}|${crearDe.has(skuAgrupador)}`;
    if (!memo.has(clave)) memo.set(clave, resolverUna({ businessId, cuenta, arm, dominio: modelo.dominio, specs, headers, http, crear: crearDe.has(skuAgrupador) }));
    return memo.get(clave);
  };
  const salida = new Map();
  for (const { skuAgrupador } of productos) {
    const d = datos.get(skuAgrupador);
    if (d) salida.set(skuAgrupador, await resolver(skuAgrupador, d));
  }
  return salida;
}

async function resolverUna({ businessId, cuenta = null, arm, dominio, specs, headers, http, crear }) {
  // Una guía de talles de ML es del vendedor que la creó: se busca y se anota por cuenta.
  const deLaCuenta = cuenta ? await cuentasMl.filtroDeCuenta(cuenta) : {};
  const mlAccountId = cuenta ? cuenta.id : null;
  const idsMedida = new Set([...specs.medidas.values()].flatMap((m) => [m.desde, m.hasta].filter(Boolean)));
  const guia = { problemas: [], nombre: arm.nombre, hash: arm.hash, filas: {}, nombres: {}, chartId: null, accion: null };
  // Las talles de isu, para que la vista sepa cuáles cubre aunque la guía todavía no exista en ML.
  for (const t of arm.talles) guia.nombres[normalizarTalle(t)] = t;
  const leerYComparar = async (chartId, accion) => {
    let nativa;
    try {
      nativa = await leerGuia(chartId, headers, http);
    } catch (e) {
      return problemaGuia(guia, 'GUIA_ML_ILEGIBLE', `No se pudo leer la guía ${chartId} de Mercado Libre (${textoDeError(e)}).`);
    }
    const dif = guiasMl.compararGuias({ esperado: arm.esperado, nombresMedida: arm.nombresMedida, idsMedida }, nativa);
    if (dif.length) {
      return problemaGuia(guia, 'GUIA_ML_DISTINTA', `La guía ${chartId} de Mercado Libre no coincide con la de isu: ${dif.slice(0, 5).join(' ')}${dif.length > 5 ? ` (y ${dif.length - 5} más)` : ''} Sin publicar hasta que coincidan.`);
    }
    return { ...guia, accion, chartId, filas: nativa.filas, nombres: nativa.nombres };
  };
  const hecha = await MercadoLibreGuia.findOne({ where: { businessId, hash: arm.hash, ...deLaCuenta } });
  if (hecha) return leerYComparar(hecha.chartId, 'reusar');
  // La misma guía de isu con talles nuevos: a la de ML se le suman las filas, en vez de crear otra.
  const ampliable = await guiaParaAmpliar({ businessId, deLaCuenta, arm, dominio, idsMedida, headers, http });
  if (ampliable) {
    if (!crear) return { ...guia, accion: 'ampliar', chartId: ampliable.id, filas: ampliable.filas, nombres: { ...guia.nombres, ...ampliable.nombres }, nuevos: ampliable.faltan };
    try {
      for (const t of ampliable.faltan) await guiasMl.agregarFila(ampliable.id, arm.filasPorTalle[t], headers, http);
    } catch (e) {
      return problemaGuia(guia, 'GUIA_ML_NO_AMPLIADA', `Mercado Libre no aceptó sumar los talles ${ampliable.faltan.join(', ')} a la guía ${ampliable.id} (${textoDeError(e)}).`);
    }
    await MercadoLibreGuia.create({ businessId, mlAccountId, hash: arm.hash, dominio, chartId: ampliable.id, nombre: arm.nombre });
    return leerYComparar(ampliable.id, 'ampliada');
  }
  if (!crear) return { ...guia, accion: 'crear' };
  let chartId;
  try {
    chartId = await guiasMl.crearGuia(arm.payload, headers, http);
  } catch (e) {
    return problemaGuia(guia, 'GUIA_ML_NO_CREADA', `Mercado Libre no aceptó crear la guía de talles (${textoDeError(e)}).`);
  }
  // Sin este registro, la próxima tanda crearía otra igual (las guías de ML no se borran).
  await MercadoLibreGuia.create({ businessId, mlAccountId, hash: arm.hash, dominio, chartId, nombre: arm.nombre });
  return leerYComparar(chartId, 'creada');
}

const claveSpecs = (dominio, atributos = []) => `specs:${dominio}:${JSON.stringify(guiasMl.cuerpoEspecificaciones(atributos))}`;

/** La guía de ML de esta misma guía de isu (por el prefijo del nombre) a la que le faltan talles, o null. */
async function guiaParaAmpliar({ businessId, deLaCuenta = {}, arm, dominio, idsMedida, headers, http }) {
  const previas = await MercadoLibreGuia.findAll({ where: { businessId, ...deLaCuenta, dominio, nombre: { [Op.like]: `${arm.prefijo.replace(/[%_\\]/g, '\\$&')}%` } }, order: [['id', 'DESC']], limit: 5 });
  for (const chartId of [...new Set(previas.map((g) => g.chartId))]) {
    let nativa;
    try { nativa = await leerGuia(chartId, headers, http); } catch { continue; }
    const r = guiasMl.puedeAmpliar({ esperado: arm.esperado, nombresMedida: arm.nombresMedida, idsMedida, genero: arm.genero }, nativa);
    if (r) return r;
  }
  return null;
}

// ── Las tres entradas con base de datos ───────────────────────────

const TTL_MODELO_MS = 5 * 60 * 1000;
const TTL_PUBLICADOS_MS = 60 * 1000;
const TOPE_PRODUCTOS = 50;

/** Valida lo que manda la pantalla: nada de lo de acá abajo debe recibir basura. */
function validarPedido({ productos, modeloItemId }) {
  // El modelo es opcional (los productos que no son ropa no lo necesitan: prepararVista exige el de la ropa), pero si viene tiene que ser un id.
  const modeloId = String(modeloItemId || '').trim();
  if (modeloId && !/^MLA\d+$/i.test(modeloId)) throw error400('La publicación modelo es un id como MLA123456789.');
  if (!Array.isArray(productos) || !productos.length) throw error400('Elegí al menos un producto.');
  if (productos.length > TOPE_PRODUCTOS) throw error400(`Se pueden publicar hasta ${TOPE_PRODUCTOS} productos por tanda.`);
  const vistos = new Set();
  const limpios = productos.map((p) => {
    const sku = String(p?.skuAgrupador || '').trim();
    if (!sku) throw error400('Falta el SKU de un producto.');
    if (vistos.has(sku)) throw error400(`El producto ${sku} está repetido.`);
    vistos.add(sku);
    if (p.extra != null && !(Number(p.extra) >= 0 && Number(p.extra) <= 90)) throw error400(`El extra de ${sku} tiene que estar entre 0 y 90.`);
    return {
      skuAgrupador: sku,
      familyName: p.familyName ? String(p.familyName) : undefined,
      descripcion: p.descripcion != null ? String(p.descripcion) : undefined,
      extra: p.extra != null ? Number(p.extra) : undefined,
    };
  });
  return { productos: limpios, modeloItemId: modeloId ? modeloId.toUpperCase() : null };
}

async function datosDeStocker(businessId, skus, cuenta = null) {
  const locales = await stockService.localesQueAbastecenOnline(businessId);
  if (!locales.length) {
    throw Object.assign(
      new Error('Ningún local está marcado para abastecer las ventas online. Marcá al menos uno desde Empleados → Locales.'),
      { status: 409, detalles: { codigo: 'SIN_LUGAR_ONLINE' } },
    );
  }
  const variantes = await ProductVariant.findAll({
    where: { activo: true },
    include: [{
      model: Product, as: 'producto', required: true,
      where: { businessId, activo: true, skuAgrupador: skus, ...NO_ES_FERIA },
    }],
    order: [['id', 'ASC']],
  });
  // El mismo número que publica la sincronización: disponible en los locales online menos el margen.
  const cantidades = await cantidadesPublicables(businessId, locales, variantes, { colchon: cuenta ? await cuentasMl.colchonDe(cuenta) : 0, cuentaId: cuenta?.id });
  const datos = new Map();
  // La cuenta de un revendedor parte del precio MAYORISTA: el costo del dueño no sale nunca de acá.
  const reventa = cuenta?.tipo === 'revendedor';
  for (const v of variantes) {
    const prod = v.producto;
    if (!datos.has(prod.skuAgrupador)) {
      datos.set(prod.skuAgrupador, { titulo: prod.titulo, descripcion: prod.descripcion, costo: reventa ? precios.precioMayorista(null, prod) : prod.costo, genero: prod.genero, tela: prod.tela, variantes: [] });
    }
    const { color, talle } = ejesDe(v);
    datos.get(prod.skuAgrupador).variantes.push({
      sku: v.sku, color, talle, esPack: Boolean(v.esPack),
      stock: cantidades.get(v.id)?.cantidad || 0, pausada: Boolean(cantidades.get(v.id)?.pausada), costo: reventa ? precios.precioMayorista(v, prod) : v.costo,
      // Para los productos que no son ropa: los ejes tal cual (ejesDe tomaría el primero como color) y el código de barras.
      ejes: fichasMl.ejesDeVariante(v), colorReal: fotosStocker.colorDe(v), codigoBarras: v.codigoBarras || null,
    });
  }
  return datos;
}

/*
 * Un producto sólo se publica en las cuentas que tiene asignadas (o en la principal, si no tiene ninguna).
 * Se corta acá, antes de leer nada de ML: publicar de más en otra cuenta no se deshace.
 */
async function exigirProductosDeLaCuenta(cuenta, skusAgrupadores) {
  const filas = await Product.findAll({ where: { businessId: cuenta.businessId, skuAgrupador: skusAgrupadores, activo: true }, attributes: ['id', 'skuAgrupador'] });
  const va = await cuentasMl.productosDeLaCuenta(cuenta);
  const fuera = [...new Set(filas.filter((p) => !va(p.id)).map((p) => p.skuAgrupador))];
  if (fuera.length) {
    // Con una cuenta de revendedor, "no asignado" y "no existe" se contestan igual: el 409 le confirmaría qué SKU del dueño existen.
    if (cuenta.tipo === 'revendedor') throw Object.assign(new Error('Producto no encontrado.'), { status: 404 });
    throw Object.assign(new Error(
      `Estos productos no están asignados a la cuenta ${cuentasMl.nombreDe(cuenta)} de Mercado Libre: ${fuera.join(', ')}. Asignalos desde el producto (Cuentas que lo publican).`,
    ), { status: 409, detalles: { codigo: 'PRODUCTO_SIN_CUENTA', productos: fuera } });
  }
}

/** Todo lo que hace falta para armar la vista; `fresco` vuelve a leer lo ya publicado (al publicar de verdad). */
async function prepararVista(businessId, pedido, { fresco = false, http, crearGuias = false, cuentaId = null } = {}) {
  const { productos, modeloItemId } = validarPedido(pedido);
  const fichas = await fichasMl.fichasDe(businessId, productos.map((p) => p.skuAgrupador));
  const esOtros = (sku) => fichas.get(sku)?.tipo === 'otros';
  const deRopa = productos.filter((p) => !esOtros(p.skuAgrupador));
  if (deRopa.length && !modeloItemId) throw error400(`Elegí una publicación modelo: la necesitan los productos de ropa (${deRopa.map((p) => p.skuAgrupador).join(', ')}).`);
  const cuenta = await cuentaDe(businessId, cuentaId);
  await exigirProductosDeLaCuenta(cuenta, productos.map((p) => p.skuAgrupador));
  const fuente = await fotosStocker.fuenteDe(businessId);
  const params = { ...parametrosDe(cuenta), fuenteFotos: fuente };
  const headers = { Authorization: `Bearer ${await ml.tokenValido(cuenta)}` };
  const clavePublicados = `publicados:${cuenta.id}`;
  if (fresco) cache.delete(clavePublicados);
  const [modelo, indice, publicados, datos] = await Promise.all([
    modeloItemId ? conCache(`modelo:${cuenta.id}:${modeloItemId}`, TTL_MODELO_MS, () => leerModelo(modeloItemId, { headers, mlUserId: cuenta.mlUserId })) : null,
    fuente === 'stocker' ? fotosStocker.indiceStocker(businessId) : indiceDeFotos(params.tiendaUrl, params.fotosUrl || `${params.tiendaUrl}/fotos`, { http }),
    // Lo mismo que ve la sincronización, con los vínculos manuales: si no, un SKU vinculado a mano se publicaría de nuevo.
    conCache(clavePublicados, TTL_PUBLICADOS_MS, async () => (await ml.destinosDeLaCuenta(cuenta, businessId)).porSku),
    datosDeStocker(businessId, productos.map((p) => p.skuAgrupador), cuenta),
  ]);
  const propios = new Map();
  for (const { skuAgrupador } of productos) {
    const ya = (datos.get(skuAgrupador)?.variantes || []).map((v) => publicados.get(v.sku)).find(Boolean);
    if (!ya) continue;
    try {
      propios.set(skuAgrupador, await conCache(`modelo:${cuenta.id}:${ya.mlItemId}`, TTL_MODELO_MS, () => leerModelo(ya.mlItemId, { headers, mlUserId: cuenta.mlUserId })));
    } catch (e) {
      propios.set(skuAgrupador, { error: e.message });
    }
  }
  // Los productos que no son ropa: su categoría sale de la ficha (o de la publicación que ya tienen) y se lee en ML.
  const otros = new Map();
  await Promise.all(productos.filter((p) => esOtros(p.skuAgrupador) && datos.has(p.skuAgrupador)).map(async ({ skuAgrupador }) => {
    const ficha = fichas.get(skuAgrupador);
    const m = propios.get(skuAgrupador);
    const propio = m && !m.error ? m : null;
    const categoriaId = propio?.categoriaId ?? ficha.categoriaId;
    let categoria = null;
    if (categoriaId) {
      try { categoria = await fichasMl.leerCategoria(categoriaId, headers, http); } catch (e) { categoria = { id: categoriaId, error: textoDeError(e) }; }
    }
    otros.set(skuAgrupador, fichasMl.armarFichaOtros({ ficha, categoria, d: datos.get(skuAgrupador), propio, elegido: modelo }));
  }));
  // El modelo de cada producto: su propia publicación si ya tiene una, o el elegido (o, si no es ropa, el de su ficha).
  const modeloDe = (sku) => { const m = propios.get(sku); return otros.get(sku)?.modelo ?? (m && !m.error ? m : modelo); };
  const resolver = (crearDe) => resolverGuias({ businessId, cuenta, productos: deRopa, datos, guiasIsu: indice.guiasPorSku, modeloDe, headers, http, crearDe, fuente });
  const armar = (guias) => armarVista({ productos, datos, parametros: params, modelo, propios, fotos: indice.porSku, publicados, guias, fuente, fichas: otros });
  let guias = await resolver(new Set());
  let vista = armar(guias);
  if (crearGuias) {
    // Recién acá se crea en ML, y sólo la de los productos que van a publicar algo: las guías no se borran.
    const aCrear = new Set(vista.filter((p) => p.publicables && ['crear', 'ampliar'].includes(guias.get(p.skuAgrupador)?.accion)).map((p) => p.skuAgrupador));
    if (aCrear.size) { guias = await resolver(aCrear); vista = armar(guias); }
  }
  // Producto con publicación: cada variante nueva va con el color tal como ya figura en ML, y se avisa si hay colores repetidos.
  for (const prod of vista) {
    const m = propios.get(prod.skuAgrupador);
    if (!m || m.error) continue;
    try {
      const colores = await coloresPublicados({ variantes: prod.variantes, publicados, headers });
      for (const v of prod.variantes) { const c = colores.get(claveColor(v.color)); if (c) v.colorMl = c.canonico; }
      prod.coloresDispersos = [...colores.values()].filter((c) => c.aCambiar.length)
        .map((c) => ({ color: c.color, queda: c.canonico.value_name, valores: c.valores, aCambiar: c.aCambiar }));
      for (const c of prod.coloresDispersos) {
        prod.avisos.push(`En Mercado Libre el color ${c.color} figura repartido como ${c.valores.map((x) => `"${x}"`).join(' y ')}: con "Unificar colores" quedan ${c.aCambiar.length} variante(s) como "${c.queda}".`);
      }
    } catch (e) {
      prod.avisos.push(`No se pudo leer cómo figuran los colores en Mercado Libre (${textoDeError(e)}): las variantes nuevas van con el nombre de Stocker.`);
    }
  }
  return { vista, modelo, modeloDe: (prod) => modeloDe(prod.skuAgrupador), params, headers, publicados, cuenta, tienda: fuente === 'stocker' ? null : { url: params.tiendaUrl, fotosUrl: params.fotosUrl, productos: indice.productos, fallidos: indice.fallidos } };
}

const resumenDeModelo = (m) => ({
  itemId: m.itemId, titulo: m.titulo, categoriaId: m.categoriaId, tipo: m.tipo, tresCuotas: m.tresCuotas, genero: m.genero,
  envio: m.envio, garantia: m.saleTerms, maxFotos: m.maxFotos,
  atributos: m.atributos.map((a) => ({ id: a.id, valor: a.value_name })),
  dominio: m.dominio,
});

async function vistaPrevia(businessId, pedido, { cuentaId = null } = {}) {
  const { vista, modelo, params, tienda } = await prepararVista(businessId, pedido, { cuentaId });
  return { modelo: modelo ? resumenDeModelo(modelo) : null, parametros: params, tienda, fuenteFotos: params.fuenteFotos, productos: vista };
}

/** Los ítems a mandar: las variantes publicables, de los productos elegidos (y de `skus`, si se pide un subconjunto). */
function itemsDe(vista, modeloDe, skus) {
  const items = [];
  for (const prod of vista) {
    for (const v of prod.variantes) {
      if (!v.publicable || (skus && !skus.includes(v.sku))) continue;
      items.push({ sku: v.sku, tipo: prod.tipo, payload: armarItem({ modelo: modeloDe(prod), producto: prod, variante: v }), fantasma: !(v.stock > 0), descuentoPct: prod.extraPct });
    }
  }
  return items;
}

async function validar(businessId, pedido, { cuentaId = null } = {}) {
  const { vista, modeloDe, headers } = await prepararVista(businessId, pedido, { cuentaId });
  const skus = Array.isArray(pedido.skus) && pedido.skus.length ? pedido.skus.map(String) : null;
  const items = itemsDe(vista, modeloDe, skus);
  // Sin guía en ML todavía (se crea al publicar) no hay SIZE_GRID_ID que validar.
  const sinGuia = items.filter((i) => i.tipo !== 'otros' && !i.payload.attributes.some((a) => a.id === 'SIZE_GRID_ID'));
  const r = await validarItems({ items: items.filter((i) => !sinGuia.includes(i)), headers });
  for (const { sku } of sinGuia) r.porSku[sku] = { ok: true, errores: [], avisos: ['No se validó: la guía de talles todavía no existe en Mercado Libre, se crea al publicar.'], sinValidar: true };
  return r;
}

/*
 * Lo que acepta ML para armar guías, por dominio, de las publicaciones modelo y/o
 * de los dominios que se pidan. Sólo lee. Es para confirmar los nombres de las
 * medidas y el formato de technical_specs con la cuenta real; `crudo` suma la respuesta tal cual.
 */
async function medidasDeDominios(businessId, { modelos = [], dominios = [], crudo = false, http = ml.httpML, cuentaId = null } = {}) {
  const ids = [...new Set(modelos.map((m) => String(m).trim().toUpperCase()).filter(Boolean))];
  if (ids.some((m) => !/^MLA\d+$/.test(m))) throw error400('Un modelo no es un id como MLA123456789.');
  const doms = [...new Set(dominios.map((d) => guiasMl.dominioSinSitio(String(d).trim().toUpperCase())).filter(Boolean))];
  if (doms.some((d) => !/^[A-Z0-9_]+$/.test(d))) throw error400('Un dominio no es como T_SHIRTS.');
  if (!ids.length && !doms.length) throw error400('Pasá modelo (ids de publicaciones) o dominio (T_SHIRTS).');
  const cuenta = await cuentaDe(businessId, cuentaId);
  const headers = { Authorization: `Bearer ${await ml.tokenValido(cuenta)}` };
  const salida = [];
  const errores = [];
  // Cada dominio con el género y la marca de su modelo: sin ellos ML no devuelve las medidas de las filas.
  const pedidos = new Map(doms.map((d) => [d, []]));
  for (const id of ids) {
    try {
      const m = await conCache(`modelo:${cuenta.id}:${id}`, TTL_MODELO_MS, () => leerModelo(id, { headers, mlUserId: cuenta.mlUserId }));
      if (m.dominio) pedidos.set(m.dominio, m.atributos); else errores.push({ modelo: id, error: 'La publicación no trae domain_id.' });
    } catch (e) { errores.push({ modelo: id, error: e.message }); }
  }
  for (const [dominio, atributos] of pedidos) {
    try {
      const sp = await conCache(claveSpecs(dominio, atributos), TTL_SPECS_MS, () => guiasMl.leerEspecificaciones(dominio, headers, http, atributos));
      const fila = (a) => ({ id: a.id, nombre: a.nombre, valores: a.values.length });
      salida.push({
        dominio,
        medidas: [...sp.medidas.values()].map((m) => ({ id: m.id, nombre: m.nombre, desde: m.desde, hasta: m.hasta, tieneTo: Boolean(m.hasta) })),
        talle: sp.talle, requeridosDeFila: sp.filaRequeridos.map(fila), requeridosDeGuia: sp.guiaRequeridos.map(fila),
        ...(crudo ? { crudo: sp.crudo } : {}),
      });
    } catch (e) { errores.push({ dominio, error: textoDeError(e) }); }
  }
  return { dominios: salida, errores };
}

/** Les pone a los ítems desviados de un color el COLOR que queda. Sólo toca ese atributo. */
async function aplicarColor({ aCambiar, canonico, queda, headers, http = ml.httpML, esperar = dormir }) {
  const porItem = {};
  for (const { itemId, de } of aCambiar) {
    try {
      await con429(() => http.put(`${ML_API}/items/${itemId}`, { attributes: [canonico] }, { headers }), { esperar });
      porItem[itemId] = { estado: 'unificado', de, a: queda };
    } catch (e) {
      porItem[itemId] = { estado: 'error', de, a: queda, error: textoDeError(e) };
    }
  }
  return porItem;
}

/*
 * Unifica los colores repetidos de las publicaciones que ya existen: a cada
 * ítem que se desvió le pone el COLOR que tiene la mayoría de su color de
 * Stocker. Sólo toca ese atributo.
 */
async function unificarColores(businessId, pedido, { http = ml.httpML, esperar = dormir, cuentaId = null } = {}) {
  const { vista, headers, cuenta } = await prepararVista(businessId, pedido, { fresco: true, http, cuentaId });
  const porItem = {};
  for (const prod of vista) {
    for (const c of prod.coloresDispersos || []) {
      const canonico = prod.variantes.find((v) => claveColor(v.color) === claveColor(c.color))?.colorMl;
      Object.assign(porItem, await aplicarColor({ aCambiar: c.aCambiar, canonico, queda: c.queda, headers, http, esperar }));
    }
  }
  cache.delete(`publicados:${cuenta.id}`);
  const n = (estado) => Object.values(porItem).filter((r) => r.estado === estado).length;
  return { unificados: n('unificado'), fallaron: n('error'), porItem };
}

/*
 * El descuento para lo que YA está publicado, de los productos elegidos: cada
 * variante publicada queda anotada con el extra de su producto y se le pone en
 * el momento si está activa (las pausadas, cuando se activen; después se renueva
 * solo). Es para lo publicado antes de que existiera el descuento automático.
 */
async function descontarPublicadas(businessId, pedido, { http, cuentaId = null } = {}) {
  const { vista, publicados, cuenta } = await prepararVista(businessId, pedido, { fresco: true, cuentaId });
  let marcadas = 0;
  for (const prod of vista) {
    if (!(prod.extraPct >= DESCUENTO_MIN_PCT)) continue;
    for (const v of prod.variantes) {
      const ya = publicados.get(v.sku);
      if (!ya) continue;
      const [link, nuevo] = await ml.guardarVinculo(cuenta, v.sku, { mlItemId: String(ya.mlItemId), mlVariationId: ya.mlVariationId || null, descuentoPct: prod.extraPct });
      if (!nuevo) await link.update({ descuentoPct: prod.extraPct, descuentoHasta: null });
      marcadas += 1;
    }
  }
  const r = marcadas ? await renovarDescuentos(cuenta, { http }) : { renovados: 0, fallaron: 0 };
  return { marcadas, puestos: r.renovados, fallaron: r.fallaron };
}

/*
 * La tanda. Corre como trabajo en segundo plano (ver el controlador): cien
 * variantes en serie son minutos. Devuelve cómo terminó cada SKU: publicada,
 * salteada (ya estaba), omitida (con sus problemas) o con el error de ML.
 */
async function publicar(businessId, pedido, { onProgreso = () => {}, http, cuentaId = null } = {}) {
  const { vista, modeloDe, headers, publicados, cuenta: cuentaMl } = await prepararVista(businessId, pedido, { fresco: true, http, crearGuias: true, cuentaId });
  const skus = Array.isArray(pedido.skus) && pedido.skus.length ? pedido.skus.map(String) : null;
  const items = itemsDe(vista, modeloDe, skus);
  const alCrear = async ({ sku, itemId, titulo, descuentoPct, descuentoHasta }) => {
    const r = await ml.guardarVinculo(
      cuentaMl, sku, { mlItemId: String(itemId), mlVariationId: null, titulo: titulo || null, descuentoPct, descuentoHasta },
    );
    // El ítem salió con la cantidad leída al preparar: lo que se vendió o pausó mientras tanto lo corrige la próxima sincronización.
    ml.marcarParaSync(cuentaMl.businessId, sku);
    return r;
  };
  const { porSku } = await publicarItems({ items, publicados, headers, onProgreso, alCrear });
  cache.delete(`publicados:${cuentaMl.id}`);
  for (const prod of vista) {
    for (const v of prod.variantes) {
      if (porSku[v.sku] || (skus && !skus.includes(v.sku))) continue;
      porSku[v.sku] = v.yaPublicada
        ? { estado: 'salteada', itemId: v.yaPublicada.itemId, link: v.yaPublicada.link, motivo: 'Ese SKU ya está publicado en Mercado Libre.' }
        : { estado: 'omitida', problemas: v.problemas };
    }
    if (prod.problemas.length) porSku[prod.skuAgrupador] = { estado: 'omitida', problemas: prod.problemas };
  }
  const cuenta = (estado) => Object.values(porSku).filter((r) => r.estado === estado).length;
  return {
    publicadas: cuenta('publicada'), salteadas: cuenta('salteada'), omitidas: cuenta('omitida'), conError: cuenta('error'),
    porSku,
  };
}


// ── Fotos de las publicaciones que ya existen ─────────────────────
/*
 * Pone en cada publicación de la cuenta las fotos que hoy tiene la tienda para
 * su SKU (las de su color, las generales, y al final la tarjeta de colores y la
 * guía de talles), con el tope de fotos de su categoría. La tienda manda.
 *
 * ML no devuelve la URL de origen de sus fotos, así que se guarda el hash de la
 * lista mandada (MercadoLibreFoto): la primera pasada actualiza todas y las
 * siguientes sólo las que cambiaron en la tienda.
 *
 * Nunca deja una publicación sin fotos: si la tienda no tiene fotos reales para
 * ese SKU, la publicación no se toca. Las del formato viejo (una publicación
 * con variaciones) tampoco: ahí las fotos son de toda la publicación y cada
 * variación elige las suyas, y eso no se reescribe a ciegas.
 */
const hashFotos = (urls) => crypto.createHash('sha1').update(urls.join('\n')).digest('hex');

/** Publicación → qué fotos le van. Sin I/O. */
/*
 * Los packs heredan del producto padre (regla del dueño, 2026-11-30): su guía de talles y, de las
 * fotos, sólo las generales de la tienda (tarjeta de colores y guía). Las suyas ya están editadas
 * en ML y se dejan. Devuelve SKU del pack → SKU de un componente; un pack que mezcla productos
 * no tiene un padre y queda afuera (sigue como antes: sin guía ni fotos de la tienda).
 */
async function padresDePacks(businessId, skus) {
  const packs = await ProductVariant.findAll({
    where: { businessId, sku: skus, esPack: true },
    attributes: ['id', 'sku'],
    include: [{ model: PackComponente, as: 'componentes', include: [{ model: ProductVariant, as: 'componente', attributes: ['sku', 'productId'] }] }],
  });
  const salida = new Map();
  for (const p of packs) {
    const comps = p.componentes.map((c) => c.componente).filter((c) => c?.sku);
    if (comps.length && new Set(comps.map((c) => c.productId)).size === 1) salida.set(p.sku, comps[0].sku);
  }
  return salida;
}

/** Las guías de isu por SKU con las de los packs agregadas: la del producto de su componente. */
function guiasConPacks(guiasPorSku, packs) {
  const g = new Map(guiasPorSku);
  for (const [pack, comp] of packs) g.set(pack, guiasPorSku.get(comp) ?? null);
  return g;
}

function planDeFotos({ publicados, porSku, packs = new Map() }) {
  const planes = new Map(); // itemId → { sku, urls, autos, pack? }
  const omitidas = [];
  for (const [sku, p] of publicados) {
    const itemId = String(p.mlItemId);
    if (p.mlVariationId) { omitidas.push({ sku, itemId, motivo: 'Publicación del formato viejo (con variaciones): las fotos se cambian a mano.' }); continue; }
    if (planes.has(itemId)) continue; // otro SKU de la misma publicación: van las del primero
    if (packs.has(sku)) {
      const f = porSku.get(packs.get(sku));
      const autos = f?.autos ? f.urls.slice(f.urls.length - f.autos) : [];
      if (!autos.length) { omitidas.push({ sku, itemId, motivo: 'Pack: el producto padre no tiene tarjeta de colores ni guía en la tienda. Se deja como está.' }); continue; }
      planes.set(itemId, { sku, urls: autos, autos: autos.length, pack: true });
      continue;
    }
    const f = porSku.get(sku);
    if (!f?.urls.length) { omitidas.push({ sku, itemId, motivo: 'La tienda no tiene fotos para este SKU: se deja como está.' }); continue; }
    planes.set(itemId, { sku, urls: f.urls, autos: f.autos });
  }
  return { planes, omitidas };
}

// Se leen con ml.traerItems (/items/bulk): el multiget /items?ids= de siempre ML lo dio de baja y contesta 403.
async function aplicarFotos({ planes, hechos, simular, headers, http = ml.httpML, esperar = dormir, guardar = async () => {}, onProgreso = () => {}, leerItems = (ids) => ml.traerItems(ids, headers) }) {
  const ids = [...planes.keys()];
  const porItem = {};
  const maxDe = new Map();
  let n = 0;
  onProgreso({ total: ids.length, hechos: 0 });
  for (let i = 0; i < ids.length; i += 20) {
    let leidos = new Map();
    let fallo = 'No se pudo leer la publicación en Mercado Libre.';
    try {
      leidos = new Map((await con429(() => leerItems(ids.slice(i, i + 20)), { esperar })).map((it) => [String(it.id), it]));
    } catch (e) { fallo = `No se pudo leer la publicación en Mercado Libre (${textoDeError(e)}).`; }
    for (const itemId of ids.slice(i, i + 20)) {
      const plan = planes.get(itemId);
      const item = leidos.get(itemId);
      n += 1;
      onProgreso({ total: ids.length, hechos: n });
      if (!item) { porItem[itemId] = { sku: plan.sku, estado: 'error', error: fallo }; continue; }
      if (item.status === 'closed') { porItem[itemId] = { sku: plan.sku, estado: 'cerrada' }; continue; } // ML no deja modificarla
      if (!maxDe.has(item.category_id)) {
        let max = TOPE_FOTOS_DEFECTO;
        try {
          const { data: cat } = await con429(() => http.get(`${ML_API}/categories/${item.category_id}`, { headers }), { esperar });
          max = Number(cat.max_pictures_per_item_var || cat.max_pictures_per_item) || TOPE_FOTOS_DEFECTO;
        } catch { /* se queda en el tope por defecto */ }
        maxDe.set(item.category_id, max);
      }
      if (plan.pack) { porItem[itemId] = await fotosDePack({ itemId, plan, item, max: maxDe.get(item.category_id), hechos, simular, headers, http, esperar, guardar }); continue; }
      const urls = recortarFotos(plan.urls, plan.autos, maxDe.get(item.category_id));
      const hash = hashFotos(urls);
      const base = { sku: plan.sku, antes: (item.pictures || []).length, despues: urls.length };
      if (hechos.get(itemId) === hash) { porItem[itemId] = { ...base, estado: 'al día' }; continue; }
      if (simular) { porItem[itemId] = { ...base, estado: 'cambiaría' }; continue; }
      try {
        await con429(() => http.put(`${ML_API}/items/${itemId}`, { pictures: urls.map((source) => ({ source })) }, { headers }), { esperar });
        await guardar(itemId, hash);
        porItem[itemId] = { ...base, estado: 'actualizada' };
      } catch (e) {
        porItem[itemId] = { ...base, estado: 'error', error: textoDeError(e) };
      }
    }
  }
  return porItem;
}

/*
 * Pack: sus fotos de ML quedan primero y al final van las generales del padre. Lo guardado es
 * `pack:<cuántas agregamos>:<hash>`, para saber cuáles sacar si cambian (ML les cambia la URL).
 * shortcut: si alguien edita a mano las fotos del pack después, la cuenta de las nuestras puede
 * quedar corrida; si pasa, borrar su fila de mercadolibre_fotos y volver a correr.
 */
async function fotosDePack({ itemId, plan, item, max, hechos, simular, headers, http, esperar, guardar }) {
  const hash = hashFotos(plan.urls);
  const previo = /^pack:(\d+):(\w+)$/.exec(hechos.get(itemId) || '');
  const actuales = item.pictures || [];
  const propias = actuales.slice(0, actuales.length - (previo ? Number(previo[1]) : 0)).map((f) => ({ id: f.id }));
  const base = { sku: plan.sku, antes: actuales.length };
  if (previo?.[2] === hash) return { ...base, despues: actuales.length, estado: 'al día' };
  if (!propias.length) return { ...base, estado: 'error', error: 'Pack sin fotos propias en Mercado Libre: se cargan a mano antes.' };
  const fotos = recortarFotos([...propias, ...plan.urls.map((source) => ({ source }))], plan.autos, max);
  const agregadas = fotos.filter((f) => f.source).length;
  const r = { ...base, despues: fotos.length };
  if (simular) return { ...r, estado: 'cambiaría' };
  try {
    await con429(() => http.put(`${ML_API}/items/${itemId}`, { pictures: fotos }, { headers }), { esperar });
    await guardar(itemId, `pack:${agregadas}:${hash}`);
    return { ...r, estado: 'actualizada' };
  } catch (e) {
    return { ...r, estado: 'error', error: textoDeError(e) };
  }
}

async function sincronizarFotos(businessId, { simular = true, onProgreso, http, esperar, cuentaId = null } = {}) {
  const cuenta = await cuentaDe(businessId, cuentaId);
  const params = parametrosDe(cuenta);
  const headers = { Authorization: `Bearer ${await ml.tokenValido(cuenta)}` };
  const fotosUrl = params.fotosUrl || `${params.tiendaUrl}/fotos`;
  const stocker = await fotosStocker.fuenteDe(businessId) === 'stocker';
  if (!stocker) cache.delete(`fotos:${params.tiendaUrl}:${fotosUrl}`); // las de recién, no las de hace 15 minutos
  const indice = stocker ? await fotosStocker.indiceStocker(businessId) : await indiceDeFotos(params.tiendaUrl, fotosUrl, { http });
  // Con productos de la tienda sin leer, sus SKU saldrían "sin fotos": mejor no tocar nada.
  if (indice.fallidos) throw Object.assign(new Error(`No se pudieron leer ${indice.fallidos} productos de la tienda: probá de nuevo en un rato.`), { status: 502 });
  const { porSku: publicados } = await ml.destinosDeLaCuenta(cuenta, businessId);
  const packs = await padresDePacks(businessId, [...publicados.keys()]);
  const { planes, omitidas } = planDeFotos({ publicados, porSku: indice.porSku, packs });
  const filas = await MercadoLibreFoto.findAll({ where: { businessId, mlItemId: [...planes.keys()] } });
  const hechos = new Map(filas.map((f) => [f.mlItemId, f.hash]));
  const guardar = async (mlItemId, hash) => {
    const [fila, nueva] = await MercadoLibreFoto.findOrCreate({ where: { businessId, mlItemId }, defaults: { businessId, mlItemId, hash } });
    if (!nueva) await fila.update({ hash });
  };
  const porItem = await aplicarFotos({ planes, hechos, simular, headers, http, esperar, guardar, onProgreso });
  for (const [itemId, r] of Object.entries(porItem)) {
    if (r.estado === 'cerrada') { omitidas.push({ sku: r.sku, itemId, motivo: 'Publicación cerrada en Mercado Libre: no se puede modificar.' }); delete porItem[itemId]; }
  }
  const n = (e) => Object.values(porItem).filter((r) => r.estado === e).length;
  return { simular, publicaciones: Object.keys(porItem).length, alDia: n('al día'), cambiarian: n('cambiaría'), actualizadas: n('actualizada'), conError: n('error'), omitidas, porItem };
}


// ── Guía de talles de las publicaciones que ya existen ────────────
/*
 * A cada publicación de la cuenta le asigna la guía de ML hecha desde la guía de isu de su
 * producto (SIZE_GRID_ID) y la fila de su talle (SIZE_GRID_ROW_ID). La guía se crea, se
 * reusa o se amplía como al publicar. `simular` (por defecto) no crea ni escribe nada.
 *
 * No se tocan: las del formato viejo (con variaciones), las de un SKU que no está en
 * Stocker, y los talles que la guía de isu todavía no tiene (falta medirlos: cuando se
 * agreguen, la guía de ML se amplía y la próxima pasada los asigna).
 */
const valorAtributo = (it, id) => { const a = (it?.attributes || []).find((x) => x.id === id); return a ? String(a.value_name ?? a.values?.[0]?.name ?? '') : null; };

/** Qué le falta a una publicación (`it`, de ML) para tener la guía resuelta `g`. Sin I/O. */
function guiaDeItem(it, g) {
  if (!it) return { estado: 'error', error: 'No se pudo leer la publicación en Mercado Libre.' };
  if (g.problemas.length) return { estado: 'error', error: g.problemas.map((p) => p.mensaje).join(' ') };
  const talle = valorAtributo(it, 'SIZE');
  const t = normalizarTalle(talle);
  if (!(t in g.nombres)) return { estado: 'sin fila', error: `El talle ${talle ?? '(sin talle)'} no está en la guía de isu: falta medirlo.` };
  const fila = g.filas[t];
  const nombre = g.nombres[t];
  if (!fila) return { estado: 'cambiaría', detalle: g.accion === 'ampliar' ? 'se suma el talle a la guía de ML' : 'se crea la guía en ML', cambios: [] };
  const cambios = [];
  if (valorAtributo(it, 'SIZE_GRID_ID') !== String(g.chartId)) cambios.push({ id: 'SIZE_GRID_ID', value_name: String(g.chartId) });
  if (valorAtributo(it, 'SIZE_GRID_ROW_ID') !== String(fila)) cambios.push({ id: 'SIZE_GRID_ROW_ID', value_name: String(fila) });
  if (talle !== nombre) cambios.push({ id: 'SIZE', value_name: nombre }); // tiene que ser idéntico al de la fila
  if (!cambios.length) return { estado: 'al día' };
  return { estado: 'cambiaría', cambios, detalle: cambios.map((c) => (c.id === 'SIZE' ? `talle ${talle} → ${nombre}` : c.id)).join(', ') };
}

async function asignarGuiasPublicadas(businessId, { simular = true, onProgreso = () => {}, http = ml.httpML, esperar = dormir, cuentaId = null } = {}) {
  if (await fotosStocker.fuenteDe(businessId) === 'stocker') throw error400('Con las fotos en Stocker no hay guías de isu para asignar.');
  const cuenta = await cuentaDe(businessId, cuentaId);
  const params = parametrosDe(cuenta);
  const headers = { Authorization: `Bearer ${await ml.tokenValido(cuenta)}` };
  const fotosUrl = params.fotosUrl || `${params.tiendaUrl}/fotos`;
  cache.delete(`fotos:${params.tiendaUrl}:${fotosUrl}`); // las guías de recién
  const indice = await indiceDeFotos(params.tiendaUrl, fotosUrl, { http: axios });
  if (indice.fallidos) throw Object.assign(new Error(`No se pudieron leer ${indice.fallidos} productos de la tienda: probá de nuevo en un rato.`), { status: 502 });
  const { porSku } = await ml.destinosDeLaCuenta(cuenta, businessId);
  const variantes = await ProductVariant.findAll({
    where: { sku: [...porSku.keys()] },
    include: [{ model: Product, as: 'producto', required: true, where: { businessId } }],
  });
  const agrupadorDe = new Map(variantes.map((v) => [v.sku, v.producto.skuAgrupador]));
  const guiasIsu = guiasConPacks(indice.guiasPorSku, await padresDePacks(businessId, [...porSku.keys()]));
  const omitidas = [];
  const porProducto = new Map(); // skuAgrupador → [{ sku, itemId }]
  const vistos = new Set();
  for (const [sku, p] of porSku) {
    const itemId = String(p.mlItemId);
    if (p.mlVariationId) { omitidas.push({ sku, itemId, motivo: 'Publicación del formato viejo (con variaciones): la guía se asigna a mano.' }); continue; }
    if (vistos.has(itemId)) continue;
    vistos.add(itemId);
    const ag = agrupadorDe.get(sku);
    if (!ag) { omitidas.push({ sku, itemId, motivo: 'El SKU no está en Stocker.' }); continue; }
    if (!porProducto.has(ag)) porProducto.set(ag, []);
    porProducto.get(ag).push({ sku, itemId });
  }
  const leidos = new Map((await ml.traerItems([...vistos], headers)).map((it) => [String(it.id), it]));
  const valor = valorAtributo;
  const porItem = {};
  const guias = {};
  const total = [...porProducto.values()].reduce((n, l) => n + l.length, 0);
  let hechos = 0;
  onProgreso({ total, hechos });
  for (const [ag, lista] of porProducto) {
    let g;
    try {
      // La primera publicación del producto hace de modelo: de ahí salen el dominio, el género y la marca de la guía.
      const modelo = await leerModelo(lista[0].itemId, { headers, mlUserId: cuenta.mlUserId, http });
      const datos = new Map([[ag, { variantes: lista.map((x) => ({ sku: x.sku })) }]]);
      g = (await resolverGuias({ businessId, cuenta, productos: [{ skuAgrupador: ag }], datos, guiasIsu, modeloDe: () => modelo, headers, http, crearDe: simular ? new Set() : new Set([ag]) })).get(ag);
    } catch (e) {
      g = { problemas: [{ codigo: 'ERROR', mensaje: textoDeError(e) }] };
    }
    guias[ag] = { accion: g.accion || null, chartId: g.chartId || null, nombre: g.nombre || null, problemas: g.problemas.map((p) => p.mensaje) };
    for (const { sku, itemId } of lista) {
      hechos += 1;
      onProgreso({ total, hechos });
      const it = leidos.get(itemId);
      if (it?.status === 'closed') { omitidas.push({ sku, itemId, motivo: 'Publicación cerrada en Mercado Libre: no se puede modificar.' }); continue; }
      const plan = guiaDeItem(it, g);
      const base = { sku, producto: ag, talle: valor(it, 'SIZE') };
      const { cambios, detalle } = plan;
      if (plan.estado !== 'cambiaría' || !cambios.length || simular) { porItem[itemId] = { ...base, ...plan, cambios: undefined }; continue; }
      try {
        await con429(() => http.put(`${ML_API}/items/${itemId}`, { attributes: cambios }, { headers }), { esperar });
        porItem[itemId] = { ...base, estado: 'actualizada', detalle };
      } catch (e) {
        porItem[itemId] = { ...base, estado: 'error', detalle, error: textoDeError(e) };
      }
    }
  }
  cache.delete(`publicados:${cuenta.id}`);
  const n = (e) => Object.values(porItem).filter((r) => r.estado === e).length;
  return { simular, publicaciones: Object.keys(porItem).length, alDia: n('al día'), cambiarian: n('cambiaría'), actualizadas: n('actualizada'), sinFila: n('sin fila'), conError: n('error'), omitidas, guias, porItem };
}

module.exports = {
  PARAMETROS_POR_DEFECTO,
  parametros, parametrosDe, guardarParametros, validarParametros,
  precioMl, netoObjetivo, pisoDe, fotosPorColor, recortarFotos, indiceDeFotos, leerModelo, armarVista, armarItem,
  datosDeStocker, publicarItems, validarItems, con429, ponerDescuento, renovarDescuentos,
  vistaPrevia, validar, publicar, validarPedido, medidasDeDominios, resolverGuias, leerGuia, descontarPublicadas, unificarColores, coloresPublicados,
  planDeFotos, aplicarFotos, guiasConPacks, sincronizarFotos, asignarGuiasPublicadas, guiaDeItem,
  // Para la administración de publicaciones (mercadolibreAdminService).
  textoDeError, aplicarColor, claveColor, tiene3Cuotas, precioConDescuento, DESCUENTO_MIN_PCT, TOPE_FAMILY_NAME,
  TOPE_FOTOS_DEFECTO, ATRIBUTO_DE_ML, cuentaDe, exigirProductosDeLaCuenta,
  conCache, olvidar: (clave) => cache.delete(clave),
  __limpiarCache: () => cache.clear(),
};
