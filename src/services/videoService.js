/*
 * Un video corto por producto (unos 10-15 s, vertical), guardado en la base para subirlo como clip a Mercado Libre.
 * Los videos pesan: tope por archivo y por negocio. Subirlo a ML es un paso aparte (`enviarAMl`) y puede fallar sin
 * perder el video; los errores de ML se devuelven por publicación, nunca como 500.
 */
const { Op } = require('sequelize');
const { Product, ProductVariant, ProductVideo, MercadoLibreLink, MercadoLibreAccount } = require('../models');
const ml = require('./mercadolibreService');

const MAX_BYTES = 30 * 1024 * 1024;
const MAX_VIDEOS_NEGOCIO = 20;
const MAX_SEGUNDOS = 61; // el tope de los clips de ML
const ML_API = 'https://api.mercadolibre.com';

const fallo = (status, codigo, message) => Object.assign(new Error(message), { status, codigo });

// MP4/MOV: la caja `ftyp` va en los bytes 4-8. Lo que diga el navegador no vale.
const esMp4 = (b) => b.length > 12 && b.toString('latin1', 4, 8) === 'ftyp';

// Duración desde la caja `mvhd` (si el video tiene `moov` al final y no se encuentra, queda null y se acepta).
function duracionDe(b) {
  const i = b.indexOf('mvhd', 0, 'latin1');
  if (i < 0 || i + 24 > b.length) return null;
  const v = b[i + 4];
  const escala = b.readUInt32BE(i + (v === 1 ? 20 : 16));
  const dur = v === 1 ? Number(b.readBigUInt64BE(i + 24)) : b.readUInt32BE(i + 20);
  return escala ? dur / escala : null;
}

async function productoDe(businessId, productId) {
  const p = await Product.findOne({ where: { id: Number(productId), businessId, activo: true }, attributes: ['id'] });
  if (!p) throw fallo(404, 'NO_ENCONTRADO', 'Producto no encontrado.');
  return p;
}

async function ver(businessId, productId) {
  await productoDe(businessId, productId);
  const v = await ProductVideo.findOne({ where: { businessId, productId: Number(productId) }, attributes: ['id', 'bytes', 'segundos', 'updatedAt'] });
  return { video: v ? v.toJSON() : null };
}

async function subir(businessId, productId, archivo) {
  await productoDe(businessId, productId);
  if (!archivo?.length) throw fallo(400, 'VIDEO_FALTA', 'Mandá el video en el campo "video".');
  if (!esMp4(archivo)) throw fallo(400, 'VIDEO_FORMATO', 'El video tiene que ser MP4 o MOV.');
  const segundos = duracionDe(archivo);
  if (segundos && segundos > MAX_SEGUNDOS) throw fallo(400, 'VIDEO_LARGO', `El video dura ${Math.round(segundos)} s: Mercado Libre acepta hasta ${MAX_SEGUNDOS}.`);
  const existente = await ProductVideo.findOne({ where: { businessId, productId: Number(productId) }, attributes: ['id'] });
  if (!existente && await ProductVideo.count({ where: { businessId } }) >= MAX_VIDEOS_NEGOCIO) {
    throw fallo(409, 'TOPE_NEGOCIO', `Llegaste al máximo de ${MAX_VIDEOS_NEGOCIO} videos: borrá alguno para subir otro.`);
  }
  const valores = { bytes: archivo.length, segundos, datos: archivo };
  if (existente) await existente.update(valores); else await ProductVideo.create({ businessId, productId: Number(productId), ...valores });
  return ver(businessId, productId);
}

async function borrar(businessId, productId) {
  await ProductVideo.destroy({ where: { businessId, productId: Number(productId) } });
  return { video: null };
}

/*
 * Sube el video como clip a cada publicación de ML del producto (una vez por publicación, aunque tenga varias
 * variantes). Devuelve [{ mlItemId, ok, mensaje }]. Las rutas son las de la doc de Clips (Global Selling): si
 * ML Argentina usa otra, el 404 sale en `mensaje` para ajustarla.
 */
async function enviarAMl(businessId, productId) {
  await productoDe(businessId, productId);
  const v = await ProductVideo.findOne({ where: { businessId, productId: Number(productId) } });
  if (!v) throw fallo(404, 'VIDEO_FALTA', 'Este producto no tiene video.');
  const skus = (await ProductVariant.findAll({ where: { productId: Number(productId), activo: true, sku: { [Op.ne]: null } }, attributes: ['sku'] })).map((x) => x.sku);
  const links = skus.length ? await MercadoLibreLink.findAll({ where: { businessId, sku: skus }, attributes: ['mlItemId', 'mlAccountId'] }) : [];
  const destinos = new Map(links.map((l) => [l.mlItemId, l.mlAccountId]));
  if (!destinos.size) throw fallo(409, 'SIN_PUBLICACIONES', 'Este producto no está publicado en Mercado Libre.');
  const resultados = [];
  for (const [mlItemId, cuentaId] of destinos) {
    try {
      const cuenta = cuentaId ? await MercadoLibreAccount.findOne({ where: { id: cuentaId, businessId } }) : await ml.cuentaPrincipal(businessId);
      if (!cuenta) throw new Error('La cuenta de esa publicación ya no está conectada.');
      const token = await ml.tokenValido(cuenta);
      let ultimo;
      for (const ruta of [`/marketplace/items/${mlItemId}/clips/upload`, `/items/${mlItemId}/clips/upload`]) {
        const form = new FormData();
        form.append('file', new Blob([v.datos], { type: 'video/mp4' }), 'clip.mp4');
        try {
          await ml.httpML.post(`${ML_API}${ruta}`, form, { headers: { Authorization: `Bearer ${token}` }, timeout: 120000, maxBodyLength: Infinity });
          ultimo = null; break;
        } catch (e) { ultimo = e; if (e.response?.status !== 404) break; }
      }
      if (ultimo) throw ultimo;
      resultados.push({ mlItemId, ok: true });
    } catch (e) {
      const d = e.response?.data;
      resultados.push({ mlItemId, ok: false, mensaje: `${e.response?.status || ''} ${d?.message || d?.error || e.message}`.trim().slice(0, 300) });
    }
  }
  return { resultados };
}

module.exports = { ver, subir, borrar, enviarAMl, MAX_BYTES, MAX_VIDEOS_NEGOCIO, esMp4, duracionDe };
