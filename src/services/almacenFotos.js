/*
 * Dónde quedan las fotos de producto que se cargan en Stocker.
 *
 * Con las cuatro variables de R2 (R2_CUENTA, R2_BUCKET, R2_ACCESS_KEY_ID,
 * R2_SECRET_ACCESS_KEY) van al bucket, y su dirección pública sale del dominio
 * CDN_IMAGENES. Sin R2 van a disco (FOTOS_DIR) y las sirve Stocker mismo por
 * GET /api/fotos/*: el backend no tiene dominio público, Mercado Libre llega por
 * el del front. En producción el disco sin volumen pierde todo en cada deploy:
 * por eso ahí, sin R2 ni FOTOS_DIR, el almacén queda "no listo" y no deja subir.
 *
 * Cada foto son 4 archivos (400, 800 y 1200 en webp, y la 1200 en jpg: ML sólo
 * acepta JPG y PNG, y con R2 no hay quien convierta al pedirla). El nombre que
 * entra a una ruta o a una URL tiene que calzar con PATRON: ni un error de
 * programación ni un pedido armado pueden leer o escribir fuera de su lugar.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { AwsClient } = require('aws4fetch');
const { log } = require('../utils/logger');

const PATRON = /^s\/[a-f0-9]{12}\/[a-f0-9]{16}-(?:(?:400|800|1200)\.webp|1200\.jpg)$/;
/** Una clave nueva: sin ids ni datos del negocio, todo al azar (la dirección de la foto es pública). */
const claveNueva = () => `s/${crypto.randomBytes(6).toString('hex')}/${crypto.randomBytes(8).toString('hex')}`;
const archivosDe = (clave) => [`${clave}-400.webp`, `${clave}-800.webp`, `${clave}-1200.webp`, `${clave}-1200.jpg`];

const VARIABLES_R2 = ['R2_CUENTA', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
const validar = (archivo) => {
  if (!PATRON.test(archivo)) throw new Error('Nombre de archivo inválido para el almacén de fotos');
};

/** Qué almacén hay y si se puede usar. El motivo (si no está listo) se lee en pantalla. */
function estado(env = process.env) {
  const hay = VARIABLES_R2.filter((k) => env[k]);
  if (hay.length && hay.length < VARIABLES_R2.length) {
    return { listo: false, modo: null, motivo: 'La configuración de las fotos está incompleta en este servidor.' };
  }
  if (hay.length) {
    if (!env.CDN_IMAGENES) return { listo: false, modo: 'r2', motivo: 'La configuración de las fotos está incompleta en este servidor.' };
    return { listo: true, modo: 'r2', motivo: null };
  }
  if (env.FOTOS_DIR || env.NODE_ENV !== 'production') return { listo: true, modo: 'disco', motivo: null };
  return { listo: false, modo: null, motivo: 'Las fotos todavía no están habilitadas en este servidor.' };
}

// Un R2 a medio configurar no cae al disco en silencio: queda dicho en el log al arrancar.
{
  const hay = VARIABLES_R2.filter((k) => process.env[k]);
  if (hay.length && hay.length < VARIABLES_R2.length) log.warn('fotos', 'R2 a medias: faltan variables, las fotos no se pueden subir', { faltan: VARIABLES_R2.filter((k) => !process.env[k]) });
  else if (hay.length && !process.env.CDN_IMAGENES) log.warn('fotos', 'R2 sin CDN_IMAGENES: las fotos no se pueden subir');
}

/** La base pública de las URL: el dominio de R2 o, en disco, la ruta de este mismo servidor. */
const base = () => (process.env.CDN_IMAGENES || '').replace(/\/+$/, '') || '/api/fotos';

// ── Disco ─────────────────────────────────────────────────────────

const raiz = () => path.resolve(process.env.FOTOS_DIR || path.join(__dirname, '../../storage/fotos'));
/** La ruta en disco de un archivo del almacén, verificada; lanza si el nombre no calza o se sale de la carpeta. */
function rutaEnDisco(archivo) {
  validar(archivo);
  const r = raiz();
  const ruta = path.join(r, archivo);
  if (!ruta.startsWith(r + path.sep)) throw new Error('Ruta fuera de la carpeta del almacén de fotos');
  return ruta;
}

const disco = {
  async guardar(archivo, datos) {
    const ruta = rutaEnDisco(archivo);
    await fs.promises.mkdir(path.dirname(ruta), { recursive: true });
    await fs.promises.writeFile(ruta, datos);
  },
  async leer(archivo) {
    try { return await fs.promises.readFile(rutaEnDisco(archivo)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  },
  async borrar(archivo) {
    await fs.promises.rm(rutaEnDisco(archivo), { force: true });
  },
};

// ── R2 ────────────────────────────────────────────────────────────

let clienteR2 = null;
let claveCliente = '';
function r2() {
  const e = process.env;
  const k = VARIABLES_R2.map((v) => e[v]).join('|');
  if (k !== claveCliente) {
    claveCliente = k;
    clienteR2 = new AwsClient({ accessKeyId: e.R2_ACCESS_KEY_ID, secretAccessKey: e.R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto' });
  }
  return clienteR2;
}
function pedirR2(metodo, archivo, cuerpo, tipo) {
  validar(archivo);
  const url = `https://${encodeURIComponent(process.env.R2_CUENTA)}.r2.cloudflarestorage.com/${encodeURIComponent(process.env.R2_BUCKET)}/${archivo}`;
  return r2().fetch(url, {
    method: metodo,
    // Con tope (cubre también los reintentos de aws4fetch): si R2 se cuelga, la subida falla en vez de quedar esperando.
    signal: AbortSignal.timeout(metodo === 'PUT' ? Math.max(30000, (cuerpo?.length || 0) / 1000) : 10000),
    body: cuerpo ? new Uint8Array(cuerpo) : undefined,
    headers: cuerpo ? { 'content-type': tipo || 'application/octet-stream', 'cache-control': 'public, max-age=31536000, immutable' } : {},
  });
}
const enR2 = {
  async guardar(archivo, datos, tipo) {
    const r = await pedirR2('PUT', archivo, datos, tipo);
    if (!r.ok) throw new Error(`R2 contestó ${r.status} al subir`);
  },
  async leer(archivo) {
    const r = await pedirR2('GET', archivo);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`R2 contestó ${r.status} al leer`);
    return Buffer.from(await r.arrayBuffer());
  },
  async borrar(archivo) {
    const r = await pedirR2('DELETE', archivo);
    if (!r.ok && r.status !== 404) throw new Error(`R2 contestó ${r.status} al borrar`);
  },
};

/** El almacén en uso; lanza si no está listo (los llamadores miran `estado()` antes y contestan 503). */
function almacen() {
  const e = estado();
  if (!e.listo) throw new Error(e.motivo);
  return e.modo === 'r2' ? enR2 : disco;
}

module.exports = {
  PATRON, claveNueva, archivosDe, estado, base, rutaEnDisco,
  // async: si el almacén no está listo, el error sale como rechazo (y lo atrapan los .catch) y no como excepción síncrona.
  guardar: async (archivo, datos, tipo) => almacen().guardar(archivo, datos, tipo),
  leer: async (archivo) => almacen().leer(archivo),
  borrar: async (archivo) => almacen().borrar(archivo),
};
