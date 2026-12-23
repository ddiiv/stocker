/*
 * Pausa manual vista desde la tienda minorista (isu): producto, variante y masiva.
 *
 * Lo que se prueba, con el controlador real y una base descartable:
 *   · cada pausa y cada reactivación avisan (NOTIFY stock_cambio, una por variante): sin eso isu no se entera;
 *   · lo pausado sale en 0 en el stock y en el catálogo de la tienda, y al reactivar vuelve lo de antes;
 *   · pausadoEnMl (pausa de una cuenta de ML) NO apaga la tienda;
 *   · la última barrera: un pedido de la tienda con algo pausado se rechaza sin apartar, y uno de
 *     Mercado Libre se acepta igual (esa venta ya ocurrió).
 *
 * Uso: correr-qa-ml.sh pausa-tienda   (base descartable)
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const { Client } = require('pg');
const { Op } = require('sequelize');
const {
  Business, Product, ProductVariant, VariantStock, IntegracionExterna, PedidoPlataforma, PedidoPlataformaItem,
} = require('../src/models');
const integraciones = require('../src/services/integracionesService');
const { variantesPublicables } = require('../src/services/stockPublicableService');
const { localesQueAbastecenOnline } = require('../src/services/stockService');
const tienda = require('../src/services/tiendaService');
const cola = require('../src/services/colaVentasOnlineService');
const ctrl = require('../src/controllers/productController');
const integ = require('../src/controllers/integracionesController');
const { requireIntegracion } = require('../src/middleware/integracion');

let ok = 0, ko = 0;
const chk = (t, c) => { if (c) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; } else { console.log(`  \x1b[31m✗\x1b[0m ${t}`); ko++; } };
const QA = 'QA-PAUSA-TIENDA-';
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!/\/stocker_tmp_\d+$/.test(process.env.DATABASE_URL || '')) { console.error('Sólo con la base descartable del runner.'); process.exit(1); }
  const b = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const locales = await localesQueAbastecenOnline(b.id);
  const variantes = await variantesPublicables(b.id, { soloActivas: true });

  // Un producto con al menos dos variantes con fila de stock en un local online.
  const filas = await VariantStock.findAll({ where: { businessId: b.id, locationId: locales.map((l) => l.id) } });
  const porProd = new Map();
  for (const v of variantes) if (!v.esPack && filas.some((f) => f.productVariantId === v.id)) {
    if (!porProd.has(v.productId)) porProd.set(v.productId, []);
    porProd.get(v.productId).push(v);
  }
  const grupo = [...porProd.values()].find((g) => g.length >= 3);
  chk('hay un producto con 3 variantes con stock para probar', !!grupo);
  if (!grupo) process.exit(1);
  const [v1, v2, v3] = grupo;
  const productoId = v1.productId;
  const otro = [...porProd.values()].find((g) => g[0].productId !== productoId)?.[0];

  // Stock conocido: 20 en cada variante (en la primera fila de un local online).
  for (const v of [v1, v2, v3, otro].filter(Boolean)) {
    const f = filas.find((x) => x.productVariantId === v.id);
    await VariantStock.update({ stock: 20, reservado: 0 }, { where: { id: f.id } });
    await VariantStock.update({ stock: 0, reservado: 0 }, { where: { productVariantId: v.id, id: { [Op.ne]: f.id } } });
  }

  // Escucha de verdad, como isu.
  const oyente = new Client({ connectionString: process.env.DATABASE_URL });
  await oyente.connect();
  await oyente.query('LISTEN stock_cambio');
  let avisos = [];
  oyente.on('notification', (n) => avisos.push(n.payload));
  const avisados = async () => { await dormir(300); const r = [...avisos]; avisos = []; return r; };
  const clave = (v) => `${b.id}:${v.id}`;

  const llamar = async (fn, req) => {
    let status = 200, json;
    const res = { status(c) { status = c; return res; }, json(j) { json = j; return res; } };
    await fn({ auth: { businessId: b.id }, ...req }, res, (e) => { throw e; });
    return { status, json };
  };
  const stockDe = async (skus) => (await tienda.stockDeSkus({ businessId: b.id, skus })).stock;
  const publicables = async () => {
    const cat = await tienda.catalogo({ businessId: b.id });
    return new Map(cat.productos.flatMap((p) => p.variantes).map((v) => [v.sku, v.publicable]));
  };
  const skus = [v1.sku, v2.sku, v3.sku];

  const antes = await stockDe(skus);
  chk('antes de pausar la tienda ve 20 en cada una', skus.every((s) => antes[s] === 20));

  // ── Producto ──
  await llamar(ctrl.pausarProducto, { params: { id: productoId }, body: { pausado: true } });
  const avProd = await avisados();
  const delProducto = await ProductVariant.findAll({ where: { productId: productoId }, attributes: ['id'] });
  chk('pausar el producto avisa a la tienda una vez por variante (todas)', delProducto.every((v) => avProd.includes(clave(v))));
  const sP = await stockDe(skus);
  chk('producto pausado: stockDeSkus da 0 en todas sus variantes', skus.every((s) => sP[s] === 0));
  const cP = await publicables();
  chk('producto pausado: el catálogo da publicable 0', skus.every((s) => cP.get(s) === 0));
  chk('producto pausado: otro producto sigue igual', !otro || (await stockDe([otro.sku]))[otro.sku] === 20);
  await llamar(ctrl.pausarProducto, { params: { id: productoId }, body: { pausado: false } });
  const avProd2 = await avisados();
  chk('reactivar el producto también avisa', delProducto.every((v) => avProd2.includes(clave(v))));
  const sP2 = await stockDe(skus);
  chk('reactivado: vuelve el stock de antes', skus.every((s) => sP2[s] === 20));

  // ── Variante ──
  await llamar(ctrl.pausarVariante, { params: { variantId: v1.id }, body: { pausado: true } });
  const avV = await avisados();
  chk('pausar una variante avisa sólo esa', avV.length === 1 && avV[0] === clave(v1));
  const sV = await stockDe(skus);
  chk('variante pausada: 0 en ella y las hermanas intactas', sV[v1.sku] === 0 && sV[v2.sku] === 20 && sV[v3.sku] === 20);
  chk('variante pausada: el catálogo también', (await publicables()).get(v1.sku) === 0);

  // ── Convivencia con la pausa por cuenta de ML ──
  await ProductVariant.update({ pausadoEnMl: 'mercadolibre:9999' }, { where: { id: v2.id } });
  const sML = await stockDe(skus);
  chk('pausadoEnMl de una cuenta NO apaga la tienda', sML[v2.sku] === 20);
  await ProductVariant.update({ pausadoEnMl: null }, { where: { id: v2.id } });

  // ── Pedido por la puerta de atrás (carrito viejo / vidriera atrasada) ──
  const { token } = await integraciones.emitir({ businessId: b.id, origen: 'tienda', nombre: 'QA pausa tienda' });
  const pedidoTienda = (n, sku, cantidad = 1) => new Promise((resolve, reject) => {
    const req = {
      headers: { authorization: `Bearer ${token}` }, query: {}, params: {}, ip: '127.0.0.1',
      body: { pedidoExterno: `${QA}${n}`, items: [{ sku, cantidad }], comprador: { nombre: 'QA', documento: '30999999911' }, total: 1000 },
    };
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(j) { resolve({ status: this.statusCode, json: j }); } };
    Promise.resolve(requireIntegracion('tienda')(req, res, () => Promise.resolve(integ.pedidoDeTienda(req, res, reject)).catch(reject))).catch(reject);
  });
  const reservado = async (v) => Number((await VariantStock.sum('reservado', { where: { productVariantId: v.id } })) || 0);

  const r1 = await pedidoTienda('001', v1.sku);
  chk('tienda: pedir una variante pausada se rechaza (409)', r1.status === 409 && r1.json?.estado === 'rechazado');
  chk('tienda: el motivo se lee como falta de esa variante (isu dice "se agotó")', /^Sin stock para despachar\. \S+: pide 1 y faltan 1/.test(r1.json?.motivo || '') && (r1.json?.motivo || '').includes(v1.sku));
  chk('tienda: no apartó nada', (await reservado(v1)) === 0);
  const r2 = await pedidoTienda('002', v2.sku);
  chk('tienda: la hermana sin pausar sigue vendiéndose', r2.status === 201 && r2.json?.estado === 'aceptado' && (await reservado(v2)) === 1);

  // Mercado Libre: ya vendió, entra aunque esté pausada.
  const ml = await cola.encolarYProcesar({ businessId: b.id, plataforma: 'mercadolibre', pedidoExterno: `${QA}ML1`, items: [{ sku: v1.sku, cantidad: 1 }], total: 1000 });
  chk('mercadolibre: lo pausado entra igual (esa venta ya ocurrió)', ml.pedido?.estado === 'aceptado' && (await reservado(v1)) === 1);

  // Pausa del producto entero: también frena a la tienda.
  await llamar(ctrl.pausarProducto, { params: { id: productoId }, body: { pausado: true } });
  const r3 = await pedidoTienda('003', v3.sku);
  chk('tienda: producto pausado también se rechaza', r3.status === 409 && (await reservado(v3)) === 0);

  // Masiva.
  await llamar(ctrl.pausarProducto, { params: { id: productoId }, body: { pausado: false } });
  await avisados();
  const m = await llamar(ctrl.pausarVariantes, { body: { variantIds: [v2.id, v3.id, 999999999], pausado: true } });
  const avM = await avisados();
  chk('masiva: pausa las dos y cuenta la ajena', m.json.cambiadas === 2 && m.json.ignoradas === 1);
  chk('masiva: avisa una por variante y nada más', avM.length === 2 && avM.includes(clave(v2)) && avM.includes(clave(v3)));
  const sM = await stockDe(skus);
  chk('masiva: 0 en las tres pausadas', skus.every((s) => sM[s] === 0));

  // Reactivar todo: la tienda vuelve a vender.
  await llamar(ctrl.pausarVariantes, { body: { variantIds: [v1.id, v2.id, v3.id], pausado: false } });
  const avR = await avisados();
  chk('reactivar masivo avisa las tres', [v1, v2, v3].every((v) => avR.includes(clave(v))));
  const sR = await stockDe(skus);
  chk('reactivado: vuelve el stock real (descontando lo apartado)', sR[v3.sku] === 20 && sR[v2.sku] === 19 && sR[v1.sku] === 19);
  const r4 = await pedidoTienda('004', v3.sku);
  chk('tienda: reactivada, se vende de nuevo', r4.status === 201 && (await reservado(v3)) === 1);

  // Limpieza por id exacto.
  const ped = await PedidoPlataforma.findAll({ where: { pedidoExterno: { [Op.like]: `${QA}%` } }, attributes: ['id'] });
  if (ped.length) {
    await PedidoPlataformaItem.destroy({ where: { pedidoId: ped.map((p) => p.id) } });
    await PedidoPlataforma.destroy({ where: { id: ped.map((p) => p.id) } });
  }
  await IntegracionExterna.destroy({ where: { nombre: 'QA pausa tienda' } });
  await ProductVariant.update({ pausado: false }, { where: { id: [v1.id, v2.id, v3.id] } });
  await oyente.end();
  console.log(`\n${ok} ✓  ${ko} ✗`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
