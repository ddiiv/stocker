/*
 * Lo que isu y el portal mayorista dan por cierto para mantenerse sincronizados: en el catálogo
 * completo, lo que no viene es una baja. Si Stocker dejara de cumplirlo (una variante dada de baja
 * que sigue viajando, o un producto dado de baja con sus variantes), los destinos no tendrían cómo
 * esconderla. Cubre las dos rutas (tienda para isu, isuwaya para el portal) con la misma función.
 *
 * Necesita base (la descartable). Va por HTTP contra el router real en un puerto efímero.
 */
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const db = require('../src/config/database');
const m = require('../src/models');
const integraciones = require('../src/services/integracionesService');
const { darDeBaja } = require('../src/services/bajaVarianteService');
const { deleteProduct } = require('../src/controllers/productController');
const { errorHandler } = require('../src/middleware/errorHandler');

(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', require('../src/routes'));
  app.use(errorHandler);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/integraciones`;

  const negocio = await m.Business.findOne({ where: { email: 'demo@stocker.app' } });
  const local = await m.BusinessLocation.findOne({ where: { businessId: negocio.id, activo: true } });
  // Directo y no con emitir(): emitir anula la credencial activa de ese origen.
  const credenciales = {};
  for (const origen of ['tienda', 'isuwaya']) {
    const token = crypto.randomBytes(24).toString('base64url');
    const fila = await m.IntegracionExterna.create({
      businessId: negocio.id, origen, nombre: 'QA sync catálogo',
      tokenHash: integraciones.__hash(token), pista: token.slice(-6), activa: true,
    });
    credenciales[origen] = { token, id: fila.id };
  }
  const catalogo = async (origen) => {
    const r = await fetch(`${base}/${origen}/catalogo`, { headers: { Authorization: `Bearer ${credenciales[origen].token}` } });
    assert.equal(r.status, 200);
    return r.json();
  };
  const skusDe = (c) => c.productos.flatMap((p) => p.variantes.map((v) => v.sku));

  const sello = `SYNC-T${process.pid}`;
  const ids = { productos: [], variantes: [] };
  try {
    const crearProducto = async (clave, colores) => {
      const p = await m.Product.create({ businessId: negocio.id, titulo: clave, sku: clave, skuAgrupador: clave, precioMinorista: 100, precioMayorista: 80 });
      ids.productos.push(p.id);
      const vs = [];
      for (const c of colores) {
        const v = await m.ProductVariant.create({ businessId: negocio.id, productId: p.id, sku: `${clave}-${c}`, variante1Nombre: 'Color', variante1Valor: c, stock: 0 });
        ids.variantes.push(v.id);
        await require('../src/services/stockService').mover({ variantId: v.id, businessId: negocio.id, locationId: local.id, delta: 5, tipo: 'ajuste' });
        v.producto = p;
        vs.push(v);
      }
      return { p, vs };
    };
    const A = await crearProducto(`${sello}-A`, ['NEGRO', 'ROJO', 'AZUL']);
    const B = await crearProducto(`${sello}-B`, ['VERDE']);

    for (const origen of ['tienda', 'isuwaya']) {
      const c = await catalogo(origen);
      assert.ok(['negocio', 'truncado', 'generadoEn'].every((k) => k in c), `${origen}: trae negocio, truncado y generadoEn`);
      assert.equal(c.truncado, false);
      assert.ok(skusDe(c).includes(`${sello}-A-ROJO`), `${origen}: la variante activa viaja`);
    }

    // (a) Baja de una variante: deja de viajar y las hermanas siguen.
    // La baja le avisa a isu (NOTIFY stock_cambio) aunque no haya stock que mover: así reacciona en ~20 s y no en 10 min.
    const stockService = require('../src/services/stockService');
    const avisados = [];
    const [orig1, orig2] = [stockService.avisarCambioDeStock, stockService.avisarLote];
    stockService.avisarCambioDeStock = async (neg, id) => { avisados.push([neg, id]); return true; };
    stockService.avisarLote = async (neg, vs) => { for (const v of vs) avisados.push([neg, v.id]); };
    await darDeBaja(A.vs[1], { businessId: negocio.id });
    assert.deepEqual(avisados, [[negocio.id, A.vs[1].id]], 'la baja de variante avisa a la tienda');
    avisados.length = 0;
    for (const origen of ['tienda', 'isuwaya']) {
      const skus = skusDe(await catalogo(origen));
      assert.ok(!skus.includes(`${sello}-A-ROJO`), `${origen}: la variante dada de baja no viaja`);
      assert.ok(!skus.some((s) => s.includes('-BAJA')), `${origen}: ningún SKU de baja viaja`);
      assert.ok(skus.includes(`${sello}-A-NEGRO`) && skus.includes(`${sello}-A-AZUL`), `${origen}: las hermanas siguen`);
    }
    // La fila sigue en Stocker (no se pierde historia): sólo deja de ofrecerse.
    const baja = await m.ProductVariant.findByPk(A.vs[1].id);
    assert.equal(baja.activo, false);

    // (b) Baja del producto entero: no viaja ninguna de sus variantes, aunque sigan activo=true.
    await new Promise((res, rej) => deleteProduct({ params: { id: B.p.id }, auth: { businessId: negocio.id } }, { status: () => ({ send: res }) }, rej));
    assert.equal((await m.ProductVariant.findByPk(B.vs[0].id)).activo, true, 'las variantes del producto dado de baja quedan activas');
    assert.deepEqual(avisados.map(([, id]) => id).sort(), B.vs.map((v) => v.id).sort(), 'la baja del producto avisa por cada una de sus variantes');
    stockService.avisarCambioDeStock = orig1; stockService.avisarLote = orig2;
    for (const origen of ['tienda', 'isuwaya']) {
      const c = await catalogo(origen);
      assert.ok(!c.productos.some((p) => p.skuAgrupador === `${sello}-B`), `${origen}: el producto dado de baja no viaja`);
      assert.ok(!skusDe(c).some((s) => s.startsWith(`${sello}-B`)), `${origen}: ni sus variantes`);
    }

    // (c) Cambio de precio y de color: viaja en la misma foto (los destinos lo toman por upsert).
    await m.ProductVariant.update({ precioMayorista: 77, variante1Valor: 'AZUL MARINO' }, { where: { id: A.vs[2].id } });
    for (const origen of ['tienda', 'isuwaya']) {
      const v = (await catalogo(origen)).productos.flatMap((p) => p.variantes).find((x) => x.sku === `${sello}-A-AZUL`);
      assert.equal(v.precioMayorista, 77, `${origen}: precio nuevo`);
      assert.equal(v.color, 'AZUL MARINO', `${origen}: color nuevo`);
    }
    console.log('Pasaron: sincronización del catálogo OK');
  } finally {
    // Sólo lo que creó esta corrida, por id.
    if (ids.variantes.length) {
      await m.StockMovement.destroy({ where: { productVariantId: ids.variantes } });
      await m.VariantStock.destroy({ where: { productVariantId: ids.variantes } }).catch(() => {});
      await m.ProductVariant.destroy({ where: { id: ids.variantes } });
    }
    if (ids.productos.length) await m.Product.destroy({ where: { id: ids.productos } });
    await m.IntegracionExterna.destroy({ where: { id: Object.values(credenciales).map((c) => c.id) } });
    server.close();
    await db.close().catch(() => {});
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
