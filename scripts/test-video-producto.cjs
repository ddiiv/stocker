/*
 * Video de producto: validación del archivo, tope, un solo video por producto y subida a ML con ML simulado.
 * Uso: correr-stocker-tests.sh video-producto   (base descartable; no toca Mercado Libre real)
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const { Op } = require('sequelize');
const { Business, Product, ProductVideo, ProductVariant, MercadoLibreAccount, MercadoLibreLink } = require('../src/models');
const svc = require('../src/services/videoService');
const ml = require('../src/services/mercadolibreService');

let ok = 0, ko = 0;
const chk = (t, c) => { if (c) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; } else { console.log(`  \x1b[31m✗\x1b[0m ${t}`); ko++; } };
const falla = async (f) => { try { await f(); return null; } catch (e) { return e; } };

// MP4 mínimo: caja ftyp + moov/mvhd (v0) con escala 1000 y duración en ms.
function mp4(segundos) {
  const b = Buffer.alloc(200);
  b.writeUInt32BE(24, 0); b.write('ftyp', 4, 'latin1'); b.write('isom', 8, 'latin1');
  b.write('mvhd', 60, 'latin1'); b[64] = 0; b.writeUInt32BE(1000, 76); b.writeUInt32BE(Math.round(segundos * 1000), 80);
  return b;
}

(async () => {
  const b = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const variantes = await ProductVariant.findAll({ where: { businessId: b.id, activo: true, sku: { [Op.ne]: null } } });
  const v1 = variantes.find((v) => variantes.some((w) => w.id !== v.id && w.productId === v.productId));
  const v2 = variantes.find((w) => w.id !== v1.id && w.productId === v1.productId);
  const p = await Product.findOne({ where: { id: v1.productId } });
  const viejoHttp = ml.httpML.post;
  const tocados = [];
  try {
    chk('duración leída del mvhd', Math.abs(svc.duracionDe(mp4(12)) - 12) < 0.01);
    chk('no es video: 400 VIDEO_FORMATO', (await falla(() => svc.subir(b.id, p.id, Buffer.from('hola mundo, no soy un video'))))?.codigo === 'VIDEO_FORMATO');
    chk('de 90 s: 400 VIDEO_LARGO', (await falla(() => svc.subir(b.id, p.id, mp4(90))))?.codigo === 'VIDEO_LARGO');
    chk('sin archivo: 400 VIDEO_FALTA', (await falla(() => svc.subir(b.id, p.id, null)))?.codigo === 'VIDEO_FALTA');
    chk('producto ajeno: 404', (await falla(() => svc.subir(b.id, 99999999, mp4(12))))?.status === 404);

    const r = await svc.subir(b.id, p.id, mp4(12));
    chk('sube un video de 12 s', r.video && Math.round(r.video.segundos) === 12);
    await svc.subir(b.id, p.id, mp4(14));
    chk('subir otro lo reemplaza (uno por producto)', (await ProductVideo.count({ where: { businessId: b.id, productId: p.id } })) === 1);
    chk('sin publicaciones en ML: 409', (await falla(() => svc.enviarAMl(b.id, p.id)))?.codigo === 'SIN_PUBLICACIONES');

    // ML simulado: la primera ruta da 404, la segunda anda; otra publicación da 401.
    const cuenta = await ml.cuentaPrincipal(b.id) || await MercadoLibreAccount.create({ businessId: b.id, mlUserId: 'TEST-VIDEO', accessToken: 'x', refreshToken: 'x', expiresAt: new Date(Date.now() + 3600e3) });
    for (const [v, id] of [[v1, 'MLA900000001'], [v2, 'MLA900000002']]) tocados.push(await MercadoLibreLink.create({ businessId: b.id, sku: v.sku, mlItemId: id, mlAccountId: cuenta.id }));
    const llamadas = [];
    ml.httpML.post = async (url) => {
      llamadas.push(url);
      if (url.includes('/marketplace/')) { const e = new Error('nf'); e.response = { status: 404, data: { message: 'not found' } }; throw e; }
      if (url.includes('MLA900000002')) { const e = new Error('no'); e.response = { status: 401, data: { message: 'sin permiso de clips' } }; throw e; }
      return { data: {} };
    };
    const env = await svc.enviarAMl(b.id, p.id);
    const por = Object.fromEntries(env.resultados.map((x) => [x.mlItemId, x]));
    chk('prueba la segunda ruta si la primera da 404', por.MLA900000001?.ok === true && llamadas.some((u) => u.includes('/items/MLA900000001/clips')));
    chk('un 401 no tumba al resto y se informa', por.MLA900000002?.ok === false && /401/.test(por.MLA900000002.mensaje));
    chk('tras el 404 de la 1ª ruta prueba la 2ª, y un 401 ahí corta', llamadas.filter((u) => u.includes('MLA900000002')).length === 2);

    await svc.borrar(b.id, p.id);
    chk('borrado', (await svc.ver(b.id, p.id)).video === null);
  } finally {
    ml.httpML.post = viejoHttp;
    for (const l of tocados) await l.destroy();
    await ProductVideo.destroy({ where: { businessId: b.id, productId: p.id } });
  }
  console.log(`\n  Pasaron: ${ok}   Fallaron: ${ko}`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
