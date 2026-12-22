/*
 * Fotos de producto cargadas en Stocker (para los negocios sin tienda isu).
 *
 * Se prueba la subida (JPG, PNG con transparencia y WebP generados con sharp; rechazo de
 * lo que no es imagen, de lo muy chico, de lo muy apaisado y del archivo de 11 MB), los
 * topes (5 por color, 5 generales), mover, ordenar y borrar (los 4 archivos salen del
 * almacén), la fuente 'tienda' (no sube), que otro negocio no ve ni toca nada, la ruta
 * pública GET /api/fotos/* (webp y jpg, cache largo, regex estricta: nada de `..`) y
 * Mercado Libre con fuente 'stocker': las fotos de SU color y después las generales, nunca
 * las de otro color; sin fotos queda SIN_FOTOS; con 'tienda' no cambia (eso lo cubre
 * test-ml-publicar, que sigue corriendo entero).
 *
 * Va por HTTP contra el router real en un puerto efímero, con negocios propios y un
 * almacén en disco (nunca R2: las variables se vacían acá). La ML es falsa: sin red.
 * Uso:  PUERTO=3981 bash <runner de base descartable> fotos
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

// Antes de cargar nada: sin R2, con una carpeta propia y una base pública https (para las .jpg de ML).
for (const k of ['R2_CUENTA', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) process.env[k] = '';
const CARPETA_PROPIA = !process.env.FOTOS_DIR;
if (CARPETA_PROPIA) process.env.FOTOS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'stocker-fotos-test-'));
process.env.CDN_IMAGENES = 'https://fotos.test';
const DIR = process.env.FOTOS_DIR;

let ok = 0;
let ko = 0;
const chk = (t, esperado, obtenido) => {
  const igual = JSON.stringify(esperado) === JSON.stringify(obtenido);
  console.log(`  ${igual ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${t}`);
  if (!igual) console.log(`      esperaba ${JSON.stringify(esperado)} · vino ${JSON.stringify(obtenido)}`);
  igual ? (ok += 1) : (ko += 1);
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

(async () => {
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const bcrypt = require('bcryptjs');
  const sharp = require('sharp');
  const db = require('../src/config/database');
  const { ensureColumns } = require('../src/database/ensureColumns');
  await ensureColumns(db);
  const { Business, BusinessLocation, Product, ProductVariant, ProductFoto, MercadoLibreAccount } = require('../src/models');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const { fotosPublicasLimiter } = require('../src/middleware/rateLimit');
  const { servirFoto } = require('../src/controllers/fotoController');
  const fotoSvc = require('../src/services/fotoService');
  const almacen = require('../src/services/almacenFotos');
  const ml = require('../src/services/mercadolibreService');
  const pub = require('../src/services/mercadolibrePublicarService');

  const app = express();
  app.set('trust proxy', 1);
  app.use(cookieParser());
  // Igual que index.js: la ruta pública, antes del resto.
  app.get('/api/fotos/*', fotosPublicasLimiter, servirFoto);
  app.use(express.json());
  app.use('/api', require('../src/routes'));
  app.use(errorHandler);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const puerto = server.address().port;
  const base = `http://127.0.0.1:${puerto}/api`;

  // Una "sesión" por negocio: su cookie.
  const sesion = (ip) => {
    let cookie = '';
    return async (metodo, ruta, cuerpo) => {
      const form = cuerpo instanceof FormData;
      const r = await fetch(base + ruta, {
        method: metodo,
        headers: { 'X-Forwarded-For': ip, ...(form || !cuerpo ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}) },
        body: cuerpo ? (form ? cuerpo : JSON.stringify(cuerpo)) : undefined,
      });
      const c = (r.headers.getSetCookie?.() || []).find((x) => x.startsWith('stockerToken='));
      if (c) cookie = c.split(';')[0];
      let json = null;
      try { json = await r.json(); } catch { /* sin cuerpo */ }
      return { status: r.status, json };
    };
  };
  const rnd = () => `10.82.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  const A = sesion(rnd());
  const B = sesion(rnd());

  // ── Imágenes de prueba, generadas con sharp ─────────────────────
  const ruido = (w, h, canales = 3) => {
    const b = Buffer.alloc(w * h * canales);
    for (let i = 0; i < b.length; i++) b[i] = (i * 31 + (i >> 7)) & 255;
    return b;
  };
  const cruda = (w, h, canales) => ({ raw: { width: w, height: h, channels: canales } });
  const jpeg800 = await sharp(ruido(800, 800), cruda(800, 800, 3)).jpeg().toBuffer();
  const pngTransparente = await sharp(ruido(600, 600, 4), cruda(600, 600, 4)).png().toBuffer();
  const webp700 = await sharp(ruido(700, 700), cruda(700, 700, 3)).webp().toBuffer();
  const chica = await sharp(ruido(100, 100), cruda(100, 100, 3)).jpeg().toBuffer();
  const apaisada = await sharp(ruido(4000, 600), cruda(4000, 600, 3)).jpeg().toBuffer();
  const gif = await sharp(ruido(600, 600), cruda(600, 600, 3)).gif().toBuffer();
  const texto = Buffer.from('esto no es una imagen, aunque se llame .jpg');
  const enorme = Buffer.alloc(11 * 1024 * 1024, 7);
  // Una foto acostada (EXIF 6): 800 de ancho por 1000 de alto en pantalla, guardada como 1000 × 800.
  const acostada = await sharp(ruido(1000, 800), cruda(1000, 800, 3)).jpeg().withMetadata({ orientation: 6 }).toBuffer();

  const forma = (buf, nombre, tipo, campos) => {
    const fd = new FormData();
    if (buf) fd.append('foto', new Blob([buf], { type: 'image/jpeg' }), nombre);
    for (const [k, v] of Object.entries(campos)) if (v !== undefined) fd.append(k, v);
    return fd;
  };
  const subir = (ses, productId, buf, campos, nombre = 'foto.jpg') => ses('POST', `/products/${productId}/fotos`, forma(buf, nombre, null, campos));
  const nombresDe = (f) => [`-400.webp`, `-800.webp`, `-1200.webp`, `-1200.jpg`].map((s) => `${f.clave}${s}`);
  const enDisco = (f) => nombresDe(f).map((n) => fs.existsSync(path.join(DIR, n)));
  const idsDe = (l) => [...l.generales, ...l.colores.flatMap((c) => c.fotos), ...l.otras].map((f) => f.id);

  // ── Negocios, productos y la ML falsa ───────────────────────────
  const SUF = String(Date.now()).slice(-7);
  const pass = await bcrypt.hash('QaPrueba2026!', 10);
  const negocio = (n) => Business.create({ nombreNegocio: `QA Fotos ${n}`, ownerNombre: 'QA', ownerApellido: n, cuit: `207${SUF}${n === 'A' ? 1 : 2}`, email: `qa.fotos.${n.toLowerCase()}.${SUF}@stocker.test`, passwordHash: pass });
  const negA = await negocio('A');
  const negB = await negocio('B');
  const prod = (neg, sku, variantes) => Product.create({ businessId: neg.id, sku, skuAgrupador: sku, titulo: `QA ${sku}`, precioMinorista: 1000, precioMayorista: 800, costo: 400, activo: true })
    .then(async (p) => {
      for (const [i, [color, talle]] of variantes.entries()) {
        await ProductVariant.create({ productId: p.id, businessId: neg.id, sku: `${sku}-${i + 1}`, variante1Nombre: color ? 'Color' : 'Talle', variante1Valor: color || talle, variante2Nombre: color ? 'Talle' : null, variante2Valor: color ? talle : null, stock: 0, stockMinimo: 0, activo: true });
      }
      return p;
    });
  const pA = await prod(negA, `QAFOTO-A-${SUF}`, [['Negro', 'M'], ['Negro', 'L'], ['Blanco', 'M'], ['Rojo', 'M']]);
  const pSinColor = await prod(negA, `QAFOTO-S-${SUF}`, [[null, 'M'], [null, 'L']]);
  const pRojo = await prod(negA, `QAFOTO-R-${SUF}`, [['Rojo', 'M']]);
  const pB = await prod(negB, `QAFOTO-B-${SUF}`, [['Negro', 'M']]);
  const pDeBaja = await prod(negA, `QAFOTO-X-${SUF}`, [['Azul', 'M']]);
  await pDeBaja.update({ activo: false });
  const skuDe = (p, i) => `${p.sku}-${i}`;
  const claves = [];
  const [accountReal, tokenReal, destinosReal, httpReal] = [ml.tokenValido, ml.destinosDeLaCuenta, ml.httpML];

  try {
    tit('0. SESIÓN Y ALMACÉN');
    chk('entra el negocio A', 200, (await A('POST', '/auth/login', { email: negA.email, password: 'QaPrueba2026!' })).status);
    chk('entra el negocio B', 200, (await B('POST', '/auth/login', { email: negB.email, password: 'QaPrueba2026!' })).status);
    chk('el almacén es el de disco y está listo', { listo: true, modo: 'disco', motivo: null }, almacen.estado());
    chk('un negocio nuevo nace con las fotos en Stocker', 'stocker', (await Business.findByPk(negA.id)).fuenteFotos);
    chk('sin R2 ni FOTOS_DIR (ni siquiera en producción) usa la base: está listo', [true, 'db', null],
      Object.values(almacen.estado({ NODE_ENV: 'production' })));
    chk('R2 a medias no cae al disco en silencio', [false, null], Object.values(almacen.estado({ R2_CUENTA: 'x', FOTOS_DIR: '/tmp/x' })).slice(0, 2));
    chk('R2 sin CDN_IMAGENES tampoco', false, almacen.estado({ R2_CUENTA: 'a', R2_BUCKET: 'b', R2_ACCESS_KEY_ID: 'c', R2_SECRET_ACCESS_KEY: 'd' }).listo);
    chk('R2 completo con CDN_IMAGENES está listo', ['r2', true], (({ modo, listo }) => [modo, listo])(almacen.estado({ R2_CUENTA: 'a', R2_BUCKET: 'b', R2_ACCESS_KEY_ID: 'c', R2_SECRET_ACCESS_KEY: 'd', CDN_IMAGENES: 'https://f.x' })));
    const clave0 = 'ab12ab12ab12/0123456789abcdef';
    chk('el patrón del nombre es estricto', [true, true, true, false, false, false, false, false, false],
      [`s/${clave0}-400.webp`, `s/${clave0}-800.webp`, `s/${clave0}-1200.jpg`, `s/${clave0}-400.jpg`, `s/${clave0}-1200.png`, `s/../${clave0}-400.webp`, `s/${clave0.toUpperCase()}-400.webp`, 'p/139/abcdefgh-400.webp', `s/${clave0}-400.webp\n`]
        .map((n) => almacen.PATRON.test(n)));

    tit('1. LISTAR');
    const vacio = await A('GET', `/products/${pA.id}/fotos`);
    chk('listar: fuente, almacén, topes y un renglón por color de las variantes (sin repetir)', [200, 'stocker', true, { porColor: 5, generales: 5, negocio: 5000 }, ['Negro', 'Blanco', 'Rojo'], [], []],
      [vacio.status, vacio.json?.fuente, vacio.json?.almacen?.listo, vacio.json?.topes, vacio.json?.colores?.map((c) => c.color), vacio.json?.generales, vacio.json?.otras]);
    chk('un producto sin color: sólo generales', [], (await A('GET', `/products/${pSinColor.id}/fotos`)).json.colores);
    chk('un producto inexistente es 404', 404, (await A('GET', '/products/999999999/fotos')).status);
    chk('un id que no es número es 404', 404, (await A('GET', '/products/abc/fotos')).status);

    tit('2. SUBIR: FORMATOS Y RECHAZOS');
    const g1 = await subir(A, pA.id, jpeg800, { tipo: 'general' });
    chk('JPG de 800 × 800: 201 con el listado', [201, 1], [g1.status, g1.json?.generales?.length]);
    const f1 = g1.json.generales[0];
    claves.push(f1);
    chk('la foto trae 400, 800 y 1200 en webp, el jpg para ML y su medida', [true, true, true, true, 800, 800],
      [f1.url400.endsWith('-400.webp'), f1.url800.endsWith('-800.webp'), f1.url1200.endsWith('-1200.webp'), f1.jpg1200.endsWith('-1200.jpg'), f1.ancho, f1.alto]);
    chk('las URL salen de CDN_IMAGENES y la clave no lleva ids (12 y 16 hex al azar)', true,
      /^https:\/\/fotos\.test\/s\/[a-f0-9]{12}\/[a-f0-9]{16}-400\.webp$/.test(f1.url400) && !f1.url400.includes(`/${pA.id}/`) && !/product|negocio|business/i.test(f1.url400));
    const fila = await ProductFoto.findByPk(f1.id);
    chk('en disco están los 4 archivos', [true, true, true, true], enDisco(fila));
    const meta = await sharp(fs.readFileSync(path.join(DIR, `${fila.clave}-1200.jpg`))).metadata();
    chk('el .jpg es un JPG de verdad', 'jpeg', meta.format);
    const png = await subir(A, pA.id, pngTransparente, { tipo: 'color', color: 'Negro' }, 'x.png');
    chk('PNG con transparencia: 201 (el .jpg se aplana sobre blanco)', [201, 1], [png.status, png.json?.colores?.[0]?.fotos?.length]);
    const pngFila = await ProductFoto.findByPk(png.json.colores[0].fotos[0].id); claves.push(pngFila);
    const px = await sharp(fs.readFileSync(path.join(DIR, `${pngFila.clave}-1200.jpg`))).metadata();
    chk('el .jpg del PNG no tiene canal alfa', false, px.hasAlpha);
    const wp = await subir(A, pA.id, webp700, { tipo: 'general' }, 'x.webp');
    chk('WebP de 700: 201, sin agrandar (700 × 700)', [201, 700, 700], [wp.status, wp.json?.generales?.[1]?.ancho, wp.json?.generales?.[1]?.alto]);
    claves.push(await ProductFoto.findByPk(wp.json.generales[1].id));
    const rot = await subir(A, pA.id, acostada, { tipo: 'general' });
    const rf = rot.json?.generales?.[2];
    chk('la foto acostada (EXIF) se gira: 800 de ancho por 1000 de alto', [201, 800, 1000], [rot.status, rf?.ancho, rf?.alto]);
    if (rf) claves.push(await ProductFoto.findByPk(rf.id));
    const antesRechazos = await ProductFoto.count({ where: { businessId: negA.id } });
    const mala = (r) => [r.status, r.json?.codigo];
    chk('un texto con nombre .jpg es 400 FOTO_INVALIDA', [400, 'FOTO_INVALIDA'], mala(await subir(A, pA.id, texto, { tipo: 'general' }, 'trampa.jpg')));
    chk('un GIF es 400: formato no admitido', [400, 'FOTO_INVALIDA', 'Formato no admitido: subí JPG, PNG o WebP.'], [...mala(await subir(A, pA.id, gif, { tipo: 'general' }, 'x.gif')), (await subir(A, pA.id, gif, { tipo: 'general' }, 'x.gif')).json?.message]);
    const cortada = jpeg800.subarray(0, Math.floor(jpeg800.length * 0.6));
    chk('un JPG cortado a la mitad (pasa metadata, falla al decodificar) es 400 FOTO_INVALIDA y no 500', [400, 'FOTO_INVALIDA'], mala(await subir(A, pA.id, cortada, { tipo: 'general' }, 'cortada.jpg')));
    // Seis negocios distintos: el tope es de la cola entera. Con uno solo ver más abajo (tope por negocio).
    const siete = await Promise.allSettled([1, 2, 3, 4, 5, 6].map((n) => fotoSvc.procesar(jpeg800, 9000 + n)));
    chk('la cola de procesado tiene tope: 4 entran (1 procesando y 3 esperando) y 2 son 503 FOTOS_OCUPADO', [4, 2, ['FOTOS_OCUPADO', 'FOTOS_OCUPADO']],
      [siete.filter((r) => r.status === 'fulfilled').length, siete.filter((r) => r.status === 'rejected').length, siete.filter((r) => r.status === 'rejected').map((r) => r.reason.detalles?.codigo)]);
    chk('y la cola se vacía: una subida después anda', 4, (await fotoSvc.procesar(jpeg800, 9001)).datos.length);
    // Un negocio no puede llenar la cola de todos: 2 por negocio, y otro negocio sigue entrando.
    const tres = await Promise.allSettled([fotoSvc.procesar(jpeg800, 9100), fotoSvc.procesar(jpeg800, 9100), fotoSvc.procesar(jpeg800, 9100), fotoSvc.procesar(jpeg800, 9101)]);
    chk('tope por negocio: del mismo negocio entran 2 y la tercera es 503; otro negocio entra igual',
      ['fulfilled', 'fulfilled', 'rejected', 'fulfilled'], tres.map((r) => r.status));
    chk('y la cola del negocio se libera', 4, (await fotoSvc.procesar(jpeg800, 9100)).datos.length);
    chk('de 100 × 100 es 400: muy chica', [400, 'FOTO_INVALIDA'], mala(await subir(A, pA.id, chica, { tipo: 'general' })));
    chk('de 4000 × 600 es 400: proporción rara', [400, 'FOTO_INVALIDA'], mala(await subir(A, pA.id, apaisada, { tipo: 'general' })));
    chk('de 11 MB es 413 FOTO_PESADA', [413, 'FOTO_PESADA'], mala(await subir(A, pA.id, enorme, { tipo: 'general' })));
    chk('sin archivo es 400 FOTO_FALTA', [400, 'FOTO_FALTA'], mala(await subir(A, pA.id, null, { tipo: 'general' })));
    chk('con dos archivos es 400 FOTO_FALTA', [400, 'FOTO_FALTA'], mala(await (async () => {
      const fd = forma(jpeg800, 'a.jpg', null, { tipo: 'general' }); fd.append('foto', new Blob([jpeg800]), 'b.jpg');
      return A('POST', `/products/${pA.id}/fotos`, fd);
    })()));
    chk('un tipo que no existe es 400 TIPO_INVALIDO', [400, 'TIPO_INVALIDO'], mala(await subir(A, pA.id, jpeg800, { tipo: 'portada' })));
    chk('un color que no está en las variantes es 400 COLOR_INEXISTENTE', [400, 'COLOR_INEXISTENTE'], mala(await subir(A, pA.id, jpeg800, { tipo: 'color', color: 'Violeta' })));
    chk('tipo color sin color es 400 COLOR_INEXISTENTE', [400, 'COLOR_INEXISTENTE'], mala(await subir(A, pA.id, jpeg800, { tipo: 'color' })));
    chk('un producto de otro negocio es 404', [404, 'PRODUCTO_NO_ENCONTRADO'], mala(await subir(A, pB.id, jpeg800, { tipo: 'general' })));
    chk('un producto dado de baja es 404', [404, 'PRODUCTO_NO_ENCONTRADO'], mala(await subir(A, pDeBaja.id, jpeg800, { tipo: 'general' })));
    chk('nada de lo rechazado quedó guardado', antesRechazos, await ProductFoto.count({ where: { businessId: negA.id } }));
    chk('"negro" sin mayúscula ni acento se guarda como está en la variante: Negro', 'Negro',
      (await subir(A, pA.id, jpeg800, { tipo: 'color', color: ' nEgrO ' })).json?.colores?.[0]?.fotos?.[1]?.color);
    chk('una general ignora el color que venga', null, (await subir(A, pSinColor.id, jpeg800, { tipo: 'general', color: 'Negro' })).json?.generales?.[0]?.color);

    tit('3. TOPES: 5 POR COLOR Y 5 GENERALES');
    // Hasta ahora: generales 3 (jpeg, webp, acostada) en pA; Negro 2 (png y "negro"). Blanco 0.
    const gs = [];
    for (let i = 0; i < 2; i++) gs.push((await subir(A, pA.id, jpeg800, { tipo: 'general' })).status);
    chk('las generales llegan a 5', [201, 201], gs);
    chk('la sexta general es 409 TOPE_GENERALES', [409, 'TOPE_GENERALES'], mala(await subir(A, pA.id, jpeg800, { tipo: 'general' })));
    const ns = [];
    for (let i = 0; i < 3; i++) ns.push((await subir(A, pA.id, jpeg800, { tipo: 'color', color: 'Negro' })).status);
    chk('el Negro llega a 5', [201, 201, 201], ns);
    const sexta = await subir(A, pA.id, jpeg800, { tipo: 'color', color: 'Negro' });
    chk('la sexta del Negro es 409 TOPE_COLOR, con el color en el mensaje', [409, 'TOPE_COLOR', 'Ya hay 5 fotos de Negro: borrá una para subir otra.'], [sexta.status, sexta.json?.codigo, sexta.json?.message]);
    chk('el tope de un color no frena a otro', 201, (await subir(A, pA.id, jpeg800, { tipo: 'color', color: 'Blanco' })).status);
    chk('el tope es por producto: otro producto del mismo negocio sube sus 5', 201, (await subir(A, pRojo.id, jpeg800, { tipo: 'general' })).status);
    await subir(A, pSinColor.id, jpeg800, { tipo: 'general' });
    const carrera = await Promise.all([1, 2, 3, 4, 5, 6].map(() => subir(A, pSinColor.id, jpeg800, { tipo: 'general' })));
    // Quedan 3 lugares: entran 3; de las otras 3, las que pasan la cola son 409 (tope) y las que no, 503 (cola llena).
    // Un negocio tiene 2 lugares en la cola: entran al menos 2 (las demás son 409 por el tope o 503 por la cola) y nunca se pasa de 5.
    const entran = carrera.filter((r) => r.status === 201).length;
    chk('seis subidas a la par sobre un producto con 2 de 5: entran 2 o más, el resto es 409 o 503; no se pasa el tope',
      [true, 6], [entran >= 2 && entran <= 3 && await ProductFoto.count({ where: { productId: pSinColor.id } }) === 2 + entran, entran + carrera.filter((r) => [409, 503].includes(r.status)).length]);
    const archivosHuerfanos = fs.readdirSync(path.join(DIR, 's'), { recursive: true }).filter((n) => n.endsWith('.jpg')).length;
    chk('las subidas rechazadas por la carrera no dejaron archivos sueltos (un .jpg por fila)', await ProductFoto.count({ where: { businessId: [negA.id, negB.id] } }), archivosHuerfanos);

    tit('4. MOVER, ORDENAR Y BORRAR');
    let lista = (await A('GET', `/products/${pA.id}/fotos`)).json;
    chk('listado: 5 generales, 5 del Negro, 1 del Blanco, ninguna sin variante', [5, 5, 1, 0], [lista.generales.length, lista.colores[0].fotos.length, lista.colores[1].fotos.length, lista.otras.length]);
    const generales = lista.generales.map((f) => f.id);
    const nuevoOrden = [...generales].reverse();
    const ord = await A('PUT', `/products/${pA.id}/fotos/orden`, { tipo: 'general', ids: nuevoOrden });
    chk('ordenar con el conjunto correcto: queda en ese orden', [200, nuevoOrden], [ord.status, ord.json?.generales?.map((f) => f.id)]);
    chk('ordenar con un id de menos es 400 ORDEN_INVALIDO', [400, 'ORDEN_INVALIDO'], mala(await A('PUT', `/products/${pA.id}/fotos/orden`, { tipo: 'general', ids: nuevoOrden.slice(1) })));
    chk('ordenar con un id repetido es 400', 400, (await A('PUT', `/products/${pA.id}/fotos/orden`, { tipo: 'general', ids: [...nuevoOrden.slice(1), nuevoOrden[1]] })).status);
    chk('ordenar con un id de otro grupo es 400', 400, (await A('PUT', `/products/${pA.id}/fotos/orden`, { tipo: 'general', ids: [...nuevoOrden.slice(1), lista.colores[0].fotos[0].id] })).status);
    chk('ordenar con ids que no son números es 400', 400, (await A('PUT', `/products/${pA.id}/fotos/orden`, { tipo: 'general', ids: ['a', 'b'] })).status);
    chk('el orden persiste al volver a pedir', nuevoOrden, (await A('GET', `/products/${pA.id}/fotos`)).json.generales.map((f) => f.id));

    const aMover = lista.generales[0].id;
    chk('mover una general al Negro (lleno) es 409 TOPE_COLOR', [409, 'TOPE_COLOR'], mala(await A('PATCH', `/products/${pA.id}/fotos/${aMover}`, { tipo: 'color', color: 'Negro' })));
    const mov = await A('PATCH', `/products/${pA.id}/fotos/${aMover}`, { tipo: 'color', color: 'blanco' });
    chk('mover al Blanco (con lugar): 200, queda al final de ese grupo', [200, 4, 2, aMover], [mov.status, mov.json?.generales?.length, mov.json?.colores?.[1]?.fotos?.length, mov.json?.colores?.[1]?.fotos?.[1]?.id]);
    chk('mover a un color que no existe es 400', 400, (await A('PATCH', `/products/${pA.id}/fotos/${aMover}`, { tipo: 'color', color: 'Violeta' })).status);
    chk('mover a "general" borra el color', [200, null], [(await A('PATCH', `/products/${pA.id}/fotos/${aMover}`, { tipo: 'general' })).status, (await ProductFoto.findByPk(aMover)).color]);
    chk('cambiar el texto alternativo', [200, 'Remera negra'], [(await A('PATCH', `/products/${pA.id}/fotos/${aMover}`, { alt: 'Remera negra' })).status, (await ProductFoto.findByPk(aMover)).alt]);
    chk('un alt de más de 150 caracteres es 400', 400, (await A('PATCH', `/products/${pA.id}/fotos/${aMover}`, { alt: 'x'.repeat(151) })).status);
    chk('una foto de otro producto es 404 FOTO_NO_ENCONTRADA', [404, 'FOTO_NO_ENCONTRADA'], mala(await A('PATCH', `/products/${pRojo.id}/fotos/${aMover}`, { alt: 'x' })));

    lista = (await A('GET', `/products/${pA.id}/fotos`)).json;
    const aBorrar = ProductFoto.build(await ProductFoto.findByPk(lista.generales[0].id, { raw: true }));
    chk('antes de borrar, sus 4 archivos están', [true, true, true, true], enDisco(aBorrar));
    const del = await A('DELETE', `/products/${pA.id}/fotos/${aBorrar.id}`);
    chk('borrar: 200 y ya no está en el listado', [200, false], [del.status, idsDe(del.json).includes(aBorrar.id)]);
    chk('se borran los 4 archivos del almacén', [false, false, false, false], enDisco(aBorrar));
    // Con el almacén sin configurar, borrar avisa 503 ANTES de tocar la fila: no deja la fila afuera y los archivos huérfanos.
    const otra = lista.generales[1];
    const filaOtra = ProductFoto.build(await ProductFoto.findByPk(otra.id, { raw: true }));
    process.env.R2_CUENTA = 'a-medias';
    const sinAlmacen = await A('DELETE', `/products/${pA.id}/fotos/${otra.id}`);
    process.env.R2_CUENTA = '';
    chk('borrar con el almacén a medio configurar es 503 FOTOS_SIN_ALMACEN, la fila sigue y los archivos también', [503, 'FOTOS_SIN_ALMACEN', true, [true, true, true, true]],
      [sinAlmacen.status, sinAlmacen.json?.codigo, !!(await ProductFoto.findByPk(otra.id)), enDisco(filaOtra)]);
    process.env.R2_CUENTA = 'a-medias';
    const rechazo = await almacen.borrar(`s/ab12ab12ab12/0123456789abcdef-400.webp`).then(() => 'resolvió', () => 'rechazó');
    process.env.R2_CUENTA = '';
    chk('los wrappers del almacén fallan como rechazo (lo atrapa un .catch), no como excepción síncrona', 'rechazó', rechazo);
    chk('con lugar de nuevo, se puede subir otra general', 201, (await subir(A, pA.id, jpeg800, { tipo: 'general' })).status);
    chk('borrar una que ya no existe es 404', 404, (await A('DELETE', `/products/${pA.id}/fotos/${aBorrar.id}`)).status);
    chk('un id con formato raro (1e1, 0x10) no borra ninguna foto: 404', [404, 404], [(await A('DELETE', `/products/${pA.id}/fotos/1e1`)).status, (await A('DELETE', `/products/${pA.id}/fotos/0x10`)).status]);

    tit('5. OTRO NEGOCIO NO VE NI TOCA NADA');
    const fotoDeA = lista.colores[0].fotos[0];
    chk('B no lista el producto de A', 404, (await B('GET', `/products/${pA.id}/fotos`)).status);
    chk('B no borra una foto de A (ni usando su propio producto)', [404, 404], [(await B('DELETE', `/products/${pA.id}/fotos/${fotoDeA.id}`)).status, (await B('DELETE', `/products/${pB.id}/fotos/${fotoDeA.id}`)).status]);
    chk('B no mueve ni ordena una foto de A', [404, 404], [(await B('PATCH', `/products/${pA.id}/fotos/${fotoDeA.id}`, { tipo: 'general' })).status, (await B('PUT', `/products/${pA.id}/fotos/orden`, { tipo: 'general', ids: [] })).status]);
    chk('la foto de A sigue en su lugar', [true, true], [!!(await ProductFoto.findByPk(fotoDeA.id)), enDisco(await ProductFoto.findByPk(fotoDeA.id)).every(Boolean)]);
    const deB = await subir(B, pB.id, jpeg800, { tipo: 'color', color: 'Negro' });
    chk('B sube lo suyo (tiene su propio contador)', [201, 1], [deB.status, deB.json?.usadasNegocio]);
    const bFila = await ProductFoto.findByPk(deB.json.colores[0].fotos[0].id); claves.push(bFila);
    chk('A no ve las de B en el resumen', { porProducto: {} }, (await A('GET', `/products/fotos/resumen?ids=${pB.id}`)).json);
    chk('B tampoco ve las de A', { porProducto: {} }, (await B('GET', `/products/fotos/resumen?ids=${pA.id}`)).json);

    tit('6. RESUMEN PARA LA LISTA DE STOCK');
    const res = (await A('GET', `/products/fotos/resumen?ids=${pA.id},${pRojo.id},${pDeBaja.id},${pA.id}`)).json.porProducto;
    chk('trae sólo los que tienen fotos, con la cantidad', [true, false, 11, 1], [!!res[pA.id], !!res[pDeBaja.id], res[pA.id]?.cantidad, res[pRojo.id]?.cantidad]);
    const primeraGeneral = (await A('GET', `/products/${pA.id}/fotos`)).json.generales[0];
    chk('la miniatura es la 400 de la primera general', primeraGeneral.url400, res[pA.id]?.miniatura);
    chk('más de 100 ids es 400', 400, (await A('GET', `/products/fotos/resumen?ids=${Array.from({ length: 101 }, (_, i) => i + 1).join(',')}`)).status);
    chk('ids que no son números es 400', 400, (await A('GET', '/products/fotos/resumen?ids=a,b')).status);
    chk('sin ids: vacío', { porProducto: {} }, (await A('GET', '/products/fotos/resumen')).json);

    tit('7. LA RUTA PÚBLICA GET /api/fotos/*');
    const pedirCrudo = (ruta) => new Promise((resolver, rechazar) => {
      http.get({ host: '127.0.0.1', port: puerto, path: ruta }, (r) => { const trozos = []; r.on('data', (c) => trozos.push(c)); r.on('end', () => resolver({ status: r.statusCode, h: r.headers, cuerpo: Buffer.concat(trozos) })); }).on('error', rechazar);
    });
    const f = await ProductFoto.findByPk(fotoDeA.id);
    const webp = await pedirCrudo(`/api/fotos/${f.clave}-400.webp`);
    chk('la .webp, sin sesión: 200 image/webp con cache largo y sin olfatear', [200, 'image/webp', 'public, max-age=31536000, immutable', 'nosniff', 'cross-origin'],
      [webp.status, webp.h['content-type'], webp.h['cache-control'], webp.h['x-content-type-options'], webp.h['cross-origin-resource-policy']]);
    chk('y es una webp de verdad', 'webp', (await sharp(webp.cuerpo).metadata()).format);
    const jpg = await pedirCrudo(`/api/fotos/${f.clave}-1200.jpg`);
    chk('la .jpg: 200 image/jpeg', [200, 'image/jpeg', 'jpeg'], [jpg.status, jpg.h['content-type'], (await sharp(jpg.cuerpo).metadata()).format]);
    const falsa = `s/${'a'.repeat(12)}/${'b'.repeat(16)}`;
    chk('un archivo que no existe es 404', [404, 'No encontrado.'], [(await pedirCrudo(`/api/fotos/${falsa}-400.webp`)).status, JSON.parse((await pedirCrudo(`/api/fotos/${falsa}-400.webp`)).cuerpo).message]);
    for (const [desc, ruta] of [
      ['con ..', `/api/fotos/s/../../../etc/passwd`], ['con .. dentro de la clave', `/api/fotos/${f.clave}/../../x-400.webp`],
      ['con .. codificado', `/api/fotos/s/%2e%2e/%2e%2e/etc/passwd`], ['con la barra codificada', `/api/fotos/s%2f..%2f..%2fetc%2fpasswd`],
      ['de otro tamaño', `/api/fotos/${f.clave}-999.webp`], ['con otra extensión', `/api/fotos/${f.clave}-400.png`], ['jpg de 400', `/api/fotos/${f.clave}-400.jpg`],
      ['con mayúsculas', `/api/fotos/${f.clave.toUpperCase()}-400.webp`], ['con una clave vieja de isu', '/api/fotos/p/139/abcdefgh-400.webp'], ['vacía', '/api/fotos/'],
      ['con el nombre pegado', `/api/fotos/${f.clave}-400.webpx`],
    ]) chk(`${desc}: 404`, 404, (await pedirCrudo(ruta)).status);
    chk('la carpeta de una clave tampoco se lista', 404, (await pedirCrudo(`/api/fotos/${f.clave.split('/').slice(0, 2).join('/')}`)).status);
    chk('un POST a la ruta pública no existe', 404, (await fetch(`${base}/fotos/${f.clave}-400.webp`, { method: 'POST' })).status);
    chk('los archivos no están en /fotos (sin /api)', 404, (await pedirCrudo(`/fotos/${f.clave}-400.webp`)).status);
    if (process.env.API) {
      const real = await fetch(`${process.env.API}/api/fotos/${falsa}-400.webp`);
      chk('el backend real tiene la ruta montada antes del resto (su propio 404)', [404, 'No encontrado.'], [real.status, (await real.json()).message]);
    }

    tit('8. FUENTE "TIENDA": NO SE SUBE, SÍ SE LIMPIA');
    await Business.update({ fuenteFotos: null }, { where: { id: negA.id } }); // como los negocios que ya existían
    lista = (await A('GET', `/products/${pA.id}/fotos`)).json;
    chk('NULL se lee como tienda', 'tienda', lista.fuente);
    chk('subir es 409 FUENTE_TIENDA', [409, 'FUENTE_TIENDA', 'Las fotos de este negocio se cargan en la tienda.'], (({ status, json }) => [status, json?.codigo, json?.message])(await subir(A, pA.id, jpeg800, { tipo: 'general' })));
    chk('ordenar sigue permitido', 200, (await A('PUT', `/products/${pA.id}/fotos/orden`, { tipo: 'general', ids: [...lista.generales.map((x) => x.id)].reverse() })).status);
    chk('mover sigue permitido', 200, (await A('PATCH', `/products/${pA.id}/fotos/${lista.generales[0].id}`, { alt: 'x' })).status);
    const limpiar = lista.generales[1];
    const sinFuente = await A('DELETE', `/products/${pA.id}/fotos/${limpiar.id}`);
    chk('borrar sigue permitido', [200, false], [sinFuente.status, idsDe(sinFuente.json).includes(limpiar.id)]);

    tit('8b. SIN R2 NI CARPETA: LAS FOTOS VAN A LA BASE');
    {
      const { FotoArchivo } = require('../src/models');
      const dirAntes = process.env.FOTOS_DIR;
      const fuenteAntes = (await Business.findByPk(negA.id)).fuenteFotos;
      await Business.update({ fuenteFotos: 'stocker' }, { where: { id: negA.id } });
      process.env.FOTOS_DIR = '';
      try {
        const pDb = await prod(negA, `QAFOTO-DB-${SUF}`, [['Negro', 'M']]);
        const sub = await subir(A, pDb.id, jpeg800, { tipo: 'general' });
        chk('con el almacén en la base: 201 y modo db', [201, 'db'], [sub.status, sub.json?.almacen?.modo ?? almacen.estado().modo]);
        const fdb = await ProductFoto.findOne({ where: { productId: pDb.id } });
        const filas = await FotoArchivo.count({ where: { archivo: [`${fdb.clave}-400.webp`, `${fdb.clave}-800.webp`, `${fdb.clave}-1200.webp`, `${fdb.clave}-1200.jpg`] } });
        chk('quedan los 4 archivos en la tabla foto_archivos', 4, filas);
        const rw = await pedirCrudo(`/api/fotos/${fdb.clave}-400.webp`);
        const rj = await pedirCrudo(`/api/fotos/${fdb.clave}-1200.jpg`);
        chk('se sirven por la ruta pública: webp y jpg con cache largo', [200, 'image/webp', 200, 'image/jpeg', 'public, max-age=31536000, immutable'], [rw.status, rw.h['content-type'], rj.status, rj.h['content-type'], rj.h['cache-control']]);
        chk('y son imágenes de verdad', ['webp', 'jpeg'], [(await sharp(rw.cuerpo).metadata()).format, (await sharp(rj.cuerpo).metadata()).format]);
        chk('una clave que no está en la base es 404', 404, (await pedirCrudo(`/api/fotos/s/aaaaaaaaaaaa/bbbbbbbbbbbbbbbb-400.webp`)).status);
        const borr = await A('DELETE', `/products/${pDb.id}/fotos/${fdb.id}`);
        chk('borrar: 200 y no queda ningún archivo en la tabla', [200, 0], [borr.status, await FotoArchivo.count({ where: { archivo: `${fdb.clave}-400.webp` } })]);
        chk('la foto borrada da 404', 404, (await pedirCrudo(`/api/fotos/${fdb.clave}-400.webp`)).status);
      } finally { process.env.FOTOS_DIR = dirAntes; await Business.update({ fuenteFotos: fuenteAntes }, { where: { id: negA.id } }); }
    }

    tit('9. PARÁMETROS DE PUBLICACIÓN');
    chk('fuente inválida es 400', 400, (() => { try { pub.validarParametros({ fuenteFotos: 'otra' }); return 0; } catch (e) { return e.status; } })());
    chk("con 'tienda' (y por defecto) la URL de la tienda vacía es 400", [400, 400], [{ fuenteFotos: 'tienda', tiendaUrl: '' }, { tiendaUrl: '' }].map((c) => { try { pub.validarParametros(c); return 0; } catch (e) { return e.status; } }));
    chk("con 'stocker' la URL de la tienda vacía se acepta y queda ''", ['stocker', ''], (({ fuenteFotos, tiendaUrl }) => [fuenteFotos, tiendaUrl])(pub.validarParametros({ fuenteFotos: 'stocker', tiendaUrl: '' })));
    chk("con 'stocker' una URL que no es https sigue siendo 400", 400, (() => { try { pub.validarParametros({ fuenteFotos: 'stocker', tiendaUrl: 'http://x.com' }); return 0; } catch (e) { return e.status; } })());
    chk('sin la fuente, valen los parámetros de siempre (tienda)', 'tienda', pub.validarParametros({}).fuenteFotos);

    const cuenta = await MercadoLibreAccount.create({ businessId: negA.id, mlUserId: '77', nickname: 'QAFOTOS', accessToken: 'x', refreshToken: 'x', tokenExpiraEn: new Date(Date.now() + 3600e3) });
    chk('parámetros: el negocio sin fuente elegida figura en tienda', 'tienda', (await pub.parametros(negA.id)).fuenteFotos);
    const guardados = await pub.guardarParametros(negA.id, { fuenteFotos: 'stocker', tiendaUrl: '' });
    chk("elegir 'stocker' se guarda en el negocio y no en publicarConfig", ['stocker', 'stocker', undefined, ''],
      [guardados.fuenteFotos, (await Business.findByPk(negA.id)).fuenteFotos, JSON.parse((await cuenta.reload()).publicarConfig).fuenteFotos, guardados.tiendaUrl]);
    chk('guardar otro parámetro sin mandar la fuente no la cambia', ['stocker', 3], [(await pub.guardarParametros(negA.id, { multiplicador: 3 })).fuenteFotos, (await pub.parametros(negA.id)).multiplicador]);
    chk("volver a 'tienda' sin URL de tienda es 400 y no cambia nada", [400, 'stocker'], [await pub.guardarParametros(negA.id, { fuenteFotos: 'tienda' }).then(() => 0, (e) => e.status), (await Business.findByPk(negA.id)).fuenteFotos]);
    chk("volver a 'tienda' con su URL anda", ['tienda', 'https://apiisu.up.railway.app'], (({ fuenteFotos, tiendaUrl }) => [fuenteFotos, tiendaUrl])(await pub.guardarParametros(negA.id, { fuenteFotos: 'tienda', tiendaUrl: 'https://apiisu.up.railway.app' })));
    await pub.guardarParametros(negA.id, { fuenteFotos: 'stocker', tiendaUrl: '' });

    tit('10. MERCADO LIBRE CON FUENTE "STOCKER"');
    const fotos = await ProductFoto.findAll({ where: { businessId: negA.id } });
    const urlDe = (x) => `https://fotos.test/${x.clave}-1200.jpg`;
    const lasDe = (productId, tipo, color) => fotos.filter((x) => x.productId === productId && x.tipo === tipo && (!color || x.color === color)).sort((a, b) => a.orden - b.orden || a.id - b.id);
    const negras = lasDe(pA.id, 'color', 'Negro'); const blancas = lasDe(pA.id, 'color', 'Blanco'); const generalesA = lasDe(pA.id, 'general');
    const indice = await fotoSvc.indiceStocker(negA.id);
    chk('el índice tiene la forma del de la tienda', [true, true, 0], [indice.porSku instanceof Map, indice.guiasPorSku instanceof Map && indice.guiasPorSku.size === 0, indice.fallidos]);
    chk('Negro: sus fotos y después las generales (hasta 5 + 5), todas .jpg de 1200 con la base pública', [[...negras, ...generalesA].map(urlDe), 0], [indice.porSku.get(skuDe(pA, 1)).urls, indice.porSku.get(skuDe(pA, 1)).autos]);
    chk('el otro talle del Negro lleva las mismas', indice.porSku.get(skuDe(pA, 1)).urls, indice.porSku.get(skuDe(pA, 2)).urls);
    chk('Blanco: las suyas y las generales, nunca las del Negro', [[...blancas, ...generalesA].map(urlDe), false], [indice.porSku.get(skuDe(pA, 3)).urls,
      indice.porSku.get(skuDe(pA, 3)).urls.some((u) => negras.map(urlDe).includes(u))]);
    chk('Rojo (sin fotos propias): sólo las generales', generalesA.map(urlDe), indice.porSku.get(skuDe(pA, 4)).urls);
    chk('las fotos de un producto no pasan a otro del mismo negocio', [lasDe(pRojo.id, 'general').map(urlDe)], [indice.porSku.get(skuDe(pRojo, 1)).urls]);
    chk('una variante sin color recibe sólo las generales de su producto', lasDe(pSinColor.id, 'general').map(urlDe), indice.porSku.get(skuDe(pSinColor, 1)).urls);
    chk('el índice no trae nada del negocio B', false, [...indice.porSku.keys()].includes(skuDe(pB, 1)));
    // La función pura.
    const F = (productId, tipo, color, orden, clave, id = orden) => ({ productId, tipo, color, orden, clave, id });
    const puro = new Map(fotoSvc.fotosPorColorStocker({
      base: 'https://x.test',
      variantes: [{ sku: 'N', productId: 1, color: 'negro' }, { sku: 'B', productId: 1, color: 'Blanco' }, { sku: 'S', productId: 1, color: null }, { sku: 'V', productId: 1, color: 'Verde' }, { sku: 'SIN', productId: 2, color: 'Negro' }],
      fotos: [F(1, 'general', null, 1, 'g2'), F(1, 'general', null, 0, 'g1'), F(1, 'color', 'Negro', 1, 'n2'), F(1, 'color', 'Negro', 0, 'n1'), F(1, 'color', 'Blanco', 0, 'b1')],
    }));
    chk('pura: el negro recibe primero las suyas (en orden) y después las generales', ['https://x.test/n1-1200.jpg', 'https://x.test/n2-1200.jpg', 'https://x.test/g1-1200.jpg', 'https://x.test/g2-1200.jpg'], puro.get('N').urls);
    chk('pura: el negro nunca recibe las del blanco', false, puro.get('N').urls.some((u) => u.includes('b1')));
    chk('pura: sin color, sólo las generales', ['https://x.test/g1-1200.jpg', 'https://x.test/g2-1200.jpg'], puro.get('S').urls);
    chk('pura: un color sin fotos recibe sólo las generales', 2, puro.get('V').urls.length);
    chk('pura: un producto sin ninguna foto da urls vacío y autos 0', { urls: [], autos: 0 }, puro.get('SIN'));
    const muchas = [...Array(8)].map((_, i) => F(1, 'color', 'Negro', i, `c${i}`)).concat([...Array(8)].map((_, i) => F(1, 'general', null, i, `p${i}`)));
    chk('pura: topes de 5 del color y 5 generales', [10, 'c0', 'p4'], (() => { const u = new Map(fotoSvc.fotosPorColorStocker({ base: 'https://x.test', variantes: [{ sku: 'N', productId: 1, color: 'Negro' }], fotos: muchas })).get('N').urls; return [u.length, u[0].split('/').pop().split('-')[0], u[9].split('/').pop().split('-')[0]]; })());
    const nombreAnterior = process.env.CDN_IMAGENES;
    process.env.CDN_IMAGENES = '';
    chk('sin base https el índice contesta 503 (ML no puede bajar una ruta relativa)', [503, 'FOTOS_SIN_DIRECCION'], await fotoSvc.indiceStocker(negA.id).then(() => [0], (e) => [e.status, e.detalles?.codigo]));
    chk('y el listado no ofrece jpg1200 sin base absoluta', null, (await A('GET', `/products/${pA.id}/fotos`)).json.generales[0]?.jpg1200 ?? null);
    process.env.CDN_IMAGENES = nombreAnterior;

    tit('11. LA VISTA PREVIA DE PUBLICAR (ML falsa, sin red)');
    pub.__limpiarCache();
    await BusinessLocation.create({ businessId: negA.id, nombre: 'QA Online', direccion: 'x', tipo: 'local', activo: true, abasteceOnline: true });
    ml.tokenValido = async () => 'token-falso';
    ml.destinosDeLaCuenta = async () => ({ porSku: new Map() });
    ml.httpML = { get: async (url) => {
      if (url.includes('/items/MLA1')) return { data: { id: 'MLA1', seller_id: 77, title: 'Modelo', domain_id: 'MLA-T_SHIRTS', category_id: 'MLA1', listing_type_id: 'gold_special', shipping: { mode: 'me2' }, attributes: [{ id: 'GENDER', value_id: '339665', value_name: 'Hombre' }] } };
      if (url.includes('/categories/')) return { data: { max_pictures_per_item_var: 10 } };
      throw new Error(`pedido inesperado ${url}`);
    } };
    const vp = await pub.vistaPrevia(negA.id, { modeloItemId: 'MLA1', productos: [{ skuAgrupador: pA.sku }, { skuAgrupador: pRojo.sku }, { skuAgrupador: pDeBaja.sku }] });
    chk("la vista dice la fuente 'stocker' y no trae el bloque de la tienda", ['stocker', 'stocker', null], [vp.fuenteFotos, vp.parametros.fuenteFotos, vp.tienda]);
    const vA = vp.productos.find((p) => p.skuAgrupador === pA.sku);
    const vNegro = vA.variantes.find((v) => v.sku === skuDe(pA, 1));
    chk('la variante Negro lleva sus fotos y las generales, sin ninguna del Blanco', [[...negras, ...generalesA].map(urlDe), false], [vNegro.fotos, vNegro.fotos.some((u) => blancas.map(urlDe).includes(u))]);
    chk('con fotos no está SIN_FOTOS', false, vNegro.problemas.some((p) => p.codigo === 'SIN_FOTOS'));
    chk('las cuentas sin tienda no tienen guía: la variante no se publica y el mensaje lo dice', [true, 0, 'Las cuentas sin tienda isu todavía no tienen guía de talles: Mercado Libre la exige en ropa.'],
      [vA.problemas.some((p) => p.codigo === 'SIN_GUIA_ISU'), vA.publicables, vA.problemas.find((p) => p.codigo === 'SIN_GUIA_ISU')?.mensaje]);
    // Un producto del mismo negocio sin ninguna foto: SIN_FOTOS con el texto de Stocker.
    const pVacio = await prod(negA, `QAFOTO-V-${SUF}`, [['Verde', 'M']]);
    pub.__limpiarCache();
    const vp2 = await pub.vistaPrevia(negA.id, { modeloItemId: 'MLA1', productos: [{ skuAgrupador: pVacio.sku }] });
    chk('sin fotos de su color ni generales: SIN_FOTOS que manda a cargarlas en Stocker', ['SIN_FOTOS', 'No hay fotos de este color ni generales cargadas en Stocker: cargalas en el detalle del producto.'],
      (({ codigo, mensaje }) => [codigo, mensaje])(vp2.productos[0].variantes[0].problemas.find((p) => p.codigo === 'SIN_FOTOS') || {}));
    // Fotos de la tienda: con 'tienda' la vista vuelve a leer la tienda (que acá no existe) y no toca el índice de Stocker.
    await pub.guardarParametros(negA.id, { fuenteFotos: 'tienda', tiendaUrl: 'https://tienda.invalida.test' });
    const axios = require('axios'); const axiosReal = axios.get;
    axios.get = async () => { throw new Error('sin red'); }; // la tienda no se consulta de verdad
    pub.__limpiarCache();
    chk("con 'tienda' la vista previa busca en la tienda: sin ella da 502, no usa lo de Stocker", 502, await pub.vistaPrevia(negA.id, { modeloItemId: 'MLA1', productos: [{ skuAgrupador: pA.sku }] }).then(() => 0, (e) => e.status));
    axios.get = axiosReal;
    await pub.guardarParametros(negA.id, { fuenteFotos: 'stocker', tiendaUrl: '' });
    chk("con 'stocker', asignar guías es 400 sin llamar a ML", 400, await pub.asignarGuiasPublicadas(negA.id, { http: { get: async () => { throw new Error('no debería llamar'); } } }).then(() => 0, (e) => e.status));
    // Sincronizar las fotos: modo simular, sin publicaciones.
    const sync = await pub.sincronizarFotos(negA.id, { simular: true });
    chk("sincronizar fotos con 'stocker' en simulación: sin tienda ni error", [0, 0], [sync.publicaciones, sync.conError]);

    tit('12. UNA BASE DE ANTES: LA COLUMNA SE AGREGA EN NULL (= tienda)');
    const qi = db.getQueryInterface();
    await qi.removeColumn('businesses', 'fuenteFotos');
    chk('sin la columna, ensureColumns la agrega', true, (await ensureColumns(db)).includes('businesses.fuenteFotos'));
    chk('los negocios que ya existían quedan en NULL: se leen como tienda', [null, 'tienda'], [(await Business.findByPk(negB.id)).fuenteFotos, await fotoSvc.fuenteDe(negB.id)]);
    chk('correr ensureColumns de nuevo no cambia nada', false, (await ensureColumns(db)).includes('businesses.fuenteFotos'));
  } finally {
    ml.tokenValido = tokenReal; ml.destinosDeLaCuenta = destinosReal; ml.httpML = httpReal; void accountReal;
    // Limpieza: sólo lo mío, por id exacto.
    const mios = await ProductFoto.findAll({ where: { businessId: [negA.id, negB.id] } });
    for (const x of mios) for (const n of nombresDe(x)) fs.rmSync(path.join(DIR, n), { force: true });
    for (const x of claves) if (x?.clave) for (const n of nombresDe(x)) fs.rmSync(path.join(DIR, n), { force: true });
    await ProductFoto.destroy({ where: { id: mios.map((x) => x.id) } });
    const productos = [pA, pSinColor, pRojo, pB, pDeBaja, ...(await Product.findAll({ where: { businessId: [negA.id, negB.id] } }))].map((p) => p.id);
    const sinFallar = (p) => p.catch((e) => console.log(`  (limpieza: ${e.message.slice(0, 80)})`));
    await sinFallar(ProductVariant.destroy({ where: { productId: [...new Set(productos)] } }));
    await sinFallar(Product.destroy({ where: { id: [...new Set(productos)] } }));
    await sinFallar(MercadoLibreAccount.destroy({ where: { businessId: negA.id } }));
    await sinFallar(BusinessLocation.destroy({ where: { businessId: negA.id, nombre: 'QA Online' } }));
    await sinFallar(Business.destroy({ where: { id: [negA.id, negB.id] } }));
    if (CARPETA_PROPIA) fs.rmSync(DIR, { recursive: true, force: true });
    server.close();
  }

  console.log(`\nPasaron ${ok} de ${ok + ko}`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
