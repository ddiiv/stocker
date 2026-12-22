/*
 * Fotos de producto cargadas en Stocker.
 *
 * Para los negocios sin tienda isu: Mercado Libre exige fotos y hasta ahora
 * Stocker se las pedía a la tienda. Las fotos van por el producto PADRE (cada tela
 * tiene las suyas), de dos clases: "generales" y "de color" (el valor del color de
 * sus variantes). Topes: 5 por color y 5 generales (los mismos que se mandan a ML),
 * y 5000 por negocio contra abuso (unos 2,5 GB). Las fotos de productos dados de
 * baja siguen contando.
 *
 * `Business.fuenteFotos` dice de dónde salen las de ML: 'tienda' (NULL en lo que ya
 * existía) o 'stocker'. Con 'tienda' no se puede subir (se cargan en la tienda), pero
 * sí borrar, mover y ordenar, para limpiar.
 */
const sharp = require('sharp');
const { Op } = require('sequelize');
const db = require('../config/database');
const { Business, Product, ProductVariant, ProductFoto } = require('../models');
const almacen = require('./almacenFotos');
const { log, sinDatos } = require('../utils/logger');

const TOPE_COLOR = 60; // el de la columna de color de la variante
const FOTOS_POR_COLOR = 5;
const FOTOS_GENERALES = 5;
const TOPE_FOTOS_NEGOCIO = 5000;
const MAX_ARCHIVO = 10 * 1024 * 1024;
const MAX_PIXELES = 50_000_000;
const LADO_MINIMO = 500; // ML pide al menos 500 × 500
const TOPES = { porColor: FOTOS_POR_COLOR, generales: FOTOS_GENERALES, negocio: TOPE_FOTOS_NEGOCIO };

const fallo = (status, codigo, message) => Object.assign(new Error(message), { status, detalles: { codigo } });
class FotoInvalida extends Error {}

// Un objeto (color[x]=1 en el formulario) no es un color: sin esto, String() revienta con un 500.
// Sólo dígitos: Number('1e1') o Number('0x10') borrarían otra foto.
const idDeFoto = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : 0);
const claveColor = (s) => String(typeof s === 'object' ? '' : (s ?? '')).normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

/** El color de una variante: el eje que se llama "color" (sin caer al talle, como ejesDe); nulo si no tiene. */
function colorDe(v) {
  const par = [[v.variante1Nombre, v.variante1Valor], [v.variante2Nombre, v.variante2Valor]]
    .find(([nombre]) => String(nombre || '').trim().toLowerCase().includes('color'));
  const c = par && par[1] != null ? String(par[1]).trim().slice(0, TOPE_COLOR) : '';
  return c || null;
}

/** De dónde salen las fotos del negocio: 'tienda' si nunca se eligió. */
async function fuenteDe(businessId) {
  return (await Business.findByPk(businessId, { attributes: ['fuenteFotos'] }))?.fuenteFotos || 'tienda';
}

// ── Procesar la imagen ────────────────────────────────────────────

sharp.cache(false);
sharp.concurrency(1);
// Una foto a la vez por proceso: sharp usa memoria nativa que no cubre --max-old-space-size y la RAM es lo caro.
let cola = Promise.resolve();
// Una procesándose y hasta 3 esperando: con más, el pedido de turno pasaría el tiempo del proxy del front y el usuario vería un error con la foto guardada igual.
const MAX_EN_COLA = 4;
// Y de esos lugares, uno o dos por negocio: la cola es del proceso entero y un negocio con 4 pedidos a la vez dejaba a todos los demás sin subir.
const MAX_POR_NEGOCIO = 2;
let enEspera = 0;
const porNegocio = new Map();
const enCola = (fn, businessId) => {
  const propios = porNegocio.get(businessId) || 0;
  if (enEspera >= MAX_EN_COLA || propios >= MAX_POR_NEGOCIO) return Promise.reject(fallo(503, 'FOTOS_OCUPADO', 'Se están procesando muchas fotos a la vez: probá de nuevo en un momento.'));
  enEspera += 1;
  porNegocio.set(businessId, propios + 1);
  const r = cola.then(fn, fn).finally(() => {
    enEspera -= 1;
    if ((porNegocio.get(businessId) || 1) <= 1) porNegocio.delete(businessId); else porNegocio.set(businessId, porNegocio.get(businessId) - 1);
  });
  cola = r.catch(() => {});
  return r;
};

/** Una foto subida → los 4 archivos (400/800/1200 webp y 1200 jpg), sin EXIF (ni GPS) y girada según el EXIF. */
function procesar(original, businessId) {
  return enCola(async () => {
    let meta;
    try {
      meta = await sharp(original, { limitInputPixels: MAX_PIXELES, failOn: 'error' }).metadata();
    } catch { throw new FotoInvalida('No es una imagen válida.'); }
    if (!['jpeg', 'png', 'webp'].includes(meta.format)) throw new FotoInvalida('Formato no admitido: subí JPG, PNG o WebP.');
    // Con orientación EXIF acostada (5 a 8) el ancho y el alto vienen cruzados.
    const [w0, h0] = meta.orientation >= 5 ? [meta.height, meta.width] : [meta.width, meta.height];
    if (!w0 || !h0 || w0 < LADO_MINIMO || h0 < LADO_MINIMO) throw new FotoInvalida('Muy chica: Mercado Libre pide al menos 500 × 500 px.');
    if (w0 / h0 > 3 || h0 / w0 > 3) throw new FotoInvalida('Proporción rara (más de 3 a 1).');
    const redimensionada = (w) => sharp(original, { limitInputPixels: MAX_PIXELES }).rotate()
      .resize({ width: w, height: w, fit: 'inside', withoutEnlargement: true });
    const webp = async (w) => redimensionada(w).webp({ quality: w <= 400 ? 72 : 80, effort: 4 }).toBuffer({ resolveWithObject: true });
    // Un archivo cortado o dañado pasa la lectura de metadata y recién falla al decodificar los píxeles: eso es la foto, no el servidor.
    try {
      const [a400, a800, a1200] = [await webp(400), await webp(800), await webp(1200)];
      const jpg = await redimensionada(1200).flatten({ background: '#ffffff' }).jpeg({ quality: 85 }).toBuffer();
      return { ancho: a1200.info.width, alto: a1200.info.height, datos: [a400.data, a800.data, a1200.data, jpg] };
    } catch (e) {
      log.warn('fotos', 'foto dañada al convertir', { error: sinDatos(e.message, 120) });
      throw new FotoInvalida('La foto está dañada o quedó incompleta: probá subirla de nuevo.');
    }
  }, businessId);
}

// ── Listados ──────────────────────────────────────────────────────

const urlsDe = (f) => {
  const b = almacen.base();
  return {
    url400: `${b}/${f.clave}-400.webp`, url800: `${b}/${f.clave}-800.webp`, url1200: `${b}/${f.clave}-1200.webp`,
    // Sólo con una base https: ML descarga la foto por su cuenta y una ruta relativa no le sirve.
    jpg1200: b.startsWith('https://') ? `${b}/${f.clave}-1200.jpg` : null,
  };
};
const fotoDe = (f) => ({ id: f.id, tipo: f.tipo, color: f.color, orden: f.orden, ancho: f.ancho, alto: f.alto, alt: f.alt, ...urlsDe(f) });
const porOrden = (a, b) => a.orden - b.orden || a.id - b.id;

async function productoDe(businessId, productId, { soloActivo = false, transaction } = {}) {
  const id = Number(productId);
  const p = Number.isInteger(id) && id > 0
    ? await Product.findOne({ where: { id, businessId, ...(soloActivo ? { activo: true } : {}) }, attributes: ['id', 'activo'], transaction })
    : null;
  if (!p) throw fallo(404, 'PRODUCTO_NO_ENCONTRADO', 'Producto no encontrado.');
  return p;
}

/** Los colores distintos de las variantes activas del producto, en el orden de id de variante. */
async function coloresDe(productId, transaction) {
  const variantes = await ProductVariant.findAll({ where: { productId, activo: true }, order: [['id', 'ASC']], transaction });
  const vistos = new Map();
  for (const v of variantes) {
    const c = colorDe(v);
    if (c && !vistos.has(claveColor(c))) vistos.set(claveColor(c), c);
  }
  return [...vistos.values()];
}

async function listar(businessId, productId) {
  await productoDe(businessId, productId);
  const [fuente, colores, filas, usadas] = await Promise.all([
    fuenteDe(businessId),
    coloresDe(Number(productId)),
    ProductFoto.findAll({ where: { businessId, productId: Number(productId) } }),
    ProductFoto.count({ where: { businessId } }),
  ]);
  const fotos = filas.sort(porOrden);
  const deColor = (c) => fotos.filter((f) => f.tipo === 'color' && claveColor(f.color) === claveColor(c));
  const conVariante = new Set(colores.map(claveColor));
  const estado = almacen.estado();
  return {
    fuente,
    almacen: { listo: estado.listo, motivo: estado.motivo },
    topes: TOPES, usadasNegocio: usadas,
    generales: fotos.filter((f) => f.tipo === 'general').map(fotoDe),
    colores: colores.map((color) => ({ color, fotos: deColor(color).map(fotoDe) })),
    otras: fotos.filter((f) => f.tipo === 'color' && !conVariante.has(claveColor(f.color))).map(fotoDe),
  };
}

/** Las fotos de un grupo: las generales o las de un color (se compara sin acentos ni mayúsculas). */
const delGrupo = (fotos, tipo, color) => fotos.filter((f) => f.tipo === tipo && (tipo === 'general' || claveColor(f.color) === claveColor(color)));
const topeDe = (tipo) => (tipo === 'general' ? FOTOS_GENERALES : FOTOS_POR_COLOR);
const mensajeTope = (tipo, color) => `Ya hay ${topeDe(tipo)} fotos ${tipo === 'general' ? 'generales' : `de ${color}`}: borrá una para subir otra.`;

/** Valida tipo y color; devuelve el color como está en la variante (nunca lo que mandó el cliente). */
async function destinoDe(productId, tipo, color, transaction) {
  if (tipo === 'general') return { tipo, color: null };
  if (tipo !== 'color') throw fallo(400, 'TIPO_INVALIDO', "El tipo de foto tiene que ser 'general' o 'color'.");
  const real = (await coloresDe(productId, transaction)).find((c) => claveColor(c) === claveColor(color));
  if (!real) throw fallo(400, 'COLOR_INEXISTENTE', 'Ese color no está en las variantes del producto.');
  return { tipo, color: real };
}

async function revisarTopes({ businessId, productId, tipo, color, transaction }) {
  const fotos = await ProductFoto.findAll({ where: { businessId, productId }, attributes: ['id', 'tipo', 'color', 'orden'], transaction });
  if (delGrupo(fotos, tipo, color).length >= topeDe(tipo)) throw fallo(409, tipo === 'general' ? 'TOPE_GENERALES' : 'TOPE_COLOR', mensajeTope(tipo, color));
  if (await ProductFoto.count({ where: { businessId }, transaction }) >= TOPE_FOTOS_NEGOCIO) {
    throw fallo(409, 'TOPE_NEGOCIO', `Llegaste al máximo de ${TOPE_FOTOS_NEGOCIO} fotos del negocio: borrá alguna para subir otra.`);
  }
  return fotos;
}

const siguienteOrden = (fotos, tipo, color) => Math.max(-1, ...delGrupo(fotos, tipo, color).map((f) => f.orden)) + 1;

/** Borra archivos del almacén sin frenar si alguno falla (quedan huérfanos, no rompen nada). */
async function borrarArchivos(clave) {
  await Promise.all(almacen.archivosDe(clave).map((a) => almacen.borrar(a).catch((e) => log.warn('fotos', 'no se pudo borrar un archivo', { error: sinDatos(e.message, 120) }))));
}

async function subir(businessId, productId, archivo, { tipo, color } = {}) {
  const prod = await productoDe(businessId, productId, { soloActivo: true });
  if (await fuenteDe(businessId) === 'tienda') throw fallo(409, 'FUENTE_TIENDA', 'Las fotos de este negocio se cargan en la tienda.');
  const est = almacen.estado();
  if (!est.listo) throw fallo(503, 'FOTOS_SIN_ALMACEN', est.motivo);
  const dest = await destinoDe(prod.id, tipo, color);
  if (!archivo?.length) throw fallo(400, 'FOTO_FALTA', 'Mandá la foto en el campo "foto".');
  // Los topes primero: es barato y evita procesar una foto que no va a entrar.
  await revisarTopes({ businessId, productId: prod.id, ...dest });
  let foto;
  try { foto = await procesar(archivo, businessId); } catch (e) {
    if (e instanceof FotoInvalida) throw fallo(400, 'FOTO_INVALIDA', e.message);
    throw e;
  }
  const clave = almacen.claveNueva();
  const nombres = almacen.archivosDe(clave);
  const tipos = ['image/webp', 'image/webp', 'image/webp', 'image/jpeg'];
  const subidos = await Promise.allSettled(nombres.map((n, i) => almacen.guardar(n, foto.datos[i], tipos[i])));
  if (subidos.some((r) => r.status === 'rejected')) {
    await borrarArchivos(clave);
    log.warn('fotos', 'falló la subida al almacén', { error: sinDatos(subidos.find((r) => r.status === 'rejected').reason?.message, 120) });
    throw fallo(502, 'FOTOS_ALMACEN_FALLO', 'No se pudo guardar la foto. Probá de nuevo.');
  }
  const t = await db.transaction();
  try {
    // Una subida a la vez por producto: sin esto dos subidas a la par pasan el tope de 5.
    await Product.findOne({ where: { id: prod.id, businessId }, attributes: ['id'], lock: t.LOCK.UPDATE, transaction: t });
    const fotos = await revisarTopes({ businessId, productId: prod.id, ...dest, transaction: t });
    await ProductFoto.create({ businessId, productId: prod.id, ...dest, orden: siguienteOrden(fotos, dest.tipo, dest.color), clave, ancho: foto.ancho, alto: foto.alto }, { transaction: t });
    await t.commit();
  } catch (e) {
    await t.rollback().catch(() => {});
    await borrarArchivos(clave);
    throw e;
  }
  return listar(businessId, prod.id);
}

const idsEnteros = (ids) => Array.isArray(ids) && ids.every((n) => Number.isInteger(n) && n > 0);

async function ordenar(businessId, productId, { tipo, color, ids } = {}) {
  const prod = await productoDe(businessId, productId, { soloActivo: true });
  if (!['general', 'color'].includes(tipo)) throw fallo(400, 'TIPO_INVALIDO', "El tipo de foto tiene que ser 'general' o 'color'.");
  const t = await db.transaction();
  try {
    await Product.findOne({ where: { id: prod.id, businessId }, attributes: ['id'], lock: t.LOCK.UPDATE, transaction: t });
    const fotos = await ProductFoto.findAll({ where: { businessId, productId: prod.id }, transaction: t });
    const grupo = delGrupo(fotos, tipo, color);
    const pedidos = idsEnteros(ids) ? ids : null;
    if (!pedidos || pedidos.length !== grupo.length || new Set(pedidos).size !== pedidos.length || !grupo.every((f) => pedidos.includes(f.id))) {
      throw fallo(400, 'ORDEN_INVALIDO', 'La lista de fotos no es la que hay cargada: recargá la pantalla.');
    }
    for (const [i, id] of pedidos.entries()) await grupo.find((f) => f.id === id).update({ orden: i }, { transaction: t });
    await t.commit();
  } catch (e) { await t.rollback().catch(() => {}); throw e; }
  return listar(businessId, prod.id);
}

async function cambiar(businessId, productId, fotoId, { tipo, color, alt } = {}) {
  const prod = await productoDe(businessId, productId, { soloActivo: true });
  const t = await db.transaction();
  try {
    await Product.findOne({ where: { id: prod.id, businessId }, attributes: ['id'], lock: t.LOCK.UPDATE, transaction: t });
    const foto = await ProductFoto.findOne({ where: { id: idDeFoto(fotoId), businessId, productId: prod.id }, transaction: t });
    if (!foto) throw fallo(404, 'FOTO_NO_ENCONTRADA', 'Foto no encontrada.');
    const cambios = {};
    if (alt !== undefined) {
      if (alt !== null && (typeof alt !== 'string' || alt.length > 150)) throw fallo(400, 'ALT_INVALIDO', 'El texto alternativo no puede pasar de 150 caracteres.');
      cambios.alt = alt === null ? null : alt.trim() || null;
    }
    if (tipo !== undefined || color !== undefined) {
      const dest = await destinoDe(prod.id, tipo ?? foto.tipo, tipo === 'general' ? null : (color ?? foto.color), t);
      const mismoGrupo = dest.tipo === foto.tipo && claveColor(dest.color) === claveColor(foto.color);
      if (!mismoGrupo) {
        const fotos = await revisarTopes({ businessId, productId: prod.id, ...dest, transaction: t });
        Object.assign(cambios, dest, { orden: siguienteOrden(fotos, dest.tipo, dest.color) });
      }
    }
    await foto.update(cambios, { transaction: t });
    await t.commit();
  } catch (e) { await t.rollback().catch(() => {}); throw e; }
  return listar(businessId, prod.id);
}

async function borrar(businessId, productId, fotoId) {
  // Borrar vale también con el producto dado de baja: es la única forma de liberar el tope del negocio.
  const prod = await productoDe(businessId, productId);
  const foto = await ProductFoto.findOne({ where: { id: idDeFoto(fotoId), businessId, productId: prod.id } });
  if (!foto) throw fallo(404, 'FOTO_NO_ENCONTRADA', 'Foto no encontrada.');
  // Sin almacén los archivos no se pueden borrar: mejor avisar antes que dejar la fila afuera y los archivos huérfanos.
  const est = almacen.estado();
  if (!est.listo) throw fallo(503, 'FOTOS_SIN_ALMACEN', est.motivo);
  await foto.destroy();
  await borrarArchivos(foto.clave);
  return listar(businessId, prod.id);
}

/** { porProducto: { id: { cantidad, miniatura } } } de los productos pedidos (sólo los que tienen fotos). */
async function resumen(businessId, ids) {
  if (!idsEnteros(ids) || ids.length > 100) throw fallo(400, 'IDS_INVALIDOS', 'Mandá hasta 100 ids de producto.');
  const porProducto = {};
  if (!ids.length) return { porProducto };
  const fotos = (await ProductFoto.findAll({ where: { businessId, productId: { [Op.in]: ids } } })).sort(porOrden);
  for (const id of new Set(ids)) {
    const suyas = fotos.filter((f) => f.productId === id);
    if (suyas.length) porProducto[id] = { cantidad: suyas.length, miniatura: urlsDe(suyas.find((f) => f.tipo === 'general') || suyas[0]).url400 };
  }
  return { porProducto };
}

// ── Para Mercado Libre ────────────────────────────────────────────

/*
 * SKU de variante → fotos de SU color y después las generales, en .jpg de 1200 (ML sólo acepta JPG y PNG).
 * Nunca las de otro color ni de otro producto. Sin ninguna foto: urls vacío y esa variante queda SIN_FOTOS.
 * `autos` es 0: la tarjeta de colores y la guía las dibuja la tienda isu y estas cuentas no la tienen.
 */
function fotosPorColorStocker({ variantes, fotos, base }) {
  const url = (f) => `${base}/${f.clave}-1200.jpg`;
  return variantes.map((v) => {
    const suyas = fotos.filter((f) => f.productId === v.productId).sort(porOrden);
    const delColor = v.color ? suyas.filter((f) => f.tipo === 'color' && claveColor(f.color) === claveColor(v.color)) : [];
    const generales = suyas.filter((f) => f.tipo === 'general');
    return [v.sku, { urls: [...delColor.slice(0, FOTOS_POR_COLOR), ...generales.slice(0, FOTOS_GENERALES)].map(url), autos: 0 }];
  });
}

/** El mismo formato que indiceDeFotos (el de la tienda), con lo cargado en Stocker. Son a lo sumo 5000 filas: sin caché. */
async function indiceStocker(businessId) {
  const b = almacen.base();
  if (!b.startsWith('https://')) throw fallo(503, 'FOTOS_SIN_DIRECCION', 'Las fotos de Stocker no tienen dirección pública: falta CDN_IMAGENES en el servidor.');
  const fotos = await ProductFoto.findAll({ where: { businessId }, attributes: ['id', 'productId', 'tipo', 'color', 'orden', 'clave'] });
  const variantes = fotos.length
    ? await ProductVariant.findAll({ where: { productId: { [Op.in]: [...new Set(fotos.map((f) => f.productId))] }, activo: true } })
    : [];
  const porSku = new Map(fotosPorColorStocker({ variantes: variantes.map((v) => ({ sku: v.sku, productId: v.productId, color: colorDe(v) })), fotos, base: b }));
  return { porSku, guiasPorSku: new Map(), productos: new Set(fotos.map((f) => f.productId)).size, fallidos: 0 };
}

module.exports = {
  TOPES, MAX_ARCHIVO, FotoInvalida,
  colorDe, claveColor, fuenteDe, procesar, listar, subir, ordenar, cambiar, borrar, resumen,
  fotosPorColorStocker, indiceStocker,
};
