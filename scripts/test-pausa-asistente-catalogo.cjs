/*
 * Lo pausado a mano visto por el asistente de WhatsApp y por el catálogo de WhatsApp (feed de isu):
 *  - el asistente recibe `disponible` 0 en lo pausado (no lo lista ni lo vende) y vuelve solo al reactivar;
 *  - el catálogo del que lee el feed marca `pausada` por variante (variante o producto pausado), con o sin stock,
 *    y distingue "sin stock" (no pausada) de "pausada".
 * Pausa por los controladores de verdad (producto, variante y masiva).
 *
 * Uso: correr-stocker-tests.sh pausa-asistente-catalogo   (base descartable)
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const { Business, Product, ProductVariant, VariantStock } = require('../src/models');
const ctrl = require('../src/controllers/productController');
const tienda = require('../src/services/tiendaService');
const asistente = require('../src/services/asistenteService');
const { variantesPublicables } = require('../src/services/stockPublicableService');

let ok = 0, ko = 0;
const chk = (t, c) => { if (c) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; } else { console.log(`  \x1b[31m✗\x1b[0m ${t}`); ko++; } };

(async () => {
  const b = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const llamar = async (fn, { params = {}, body }) => {
    let status = 200, json;
    await fn({ auth: { businessId: b.id }, params, body }, { status(c) { status = c; return this; }, json(j) { json = j; return this; } }, (e) => { throw e; });
    return { status, json };
  };
  const locales = await tienda.localesQueVenden(b.id);
  const vistas = async () => {
    const cat = await tienda.catalogo({ businessId: b.id, locales, conPacks: true });
    return new Map(cat.productos.flatMap((p) => p.variantes.map((v) => [v.id, v])));
  };

  // Un producto con al menos dos variantes con stock, que no sea pack.
  const todas = (await variantesPublicables(b.id, { soloActivas: true })).filter((v) => !v.esPack && v.sku);
  const antes = await vistas();
  const porProducto = new Map();
  for (const v of todas) if (antes.get(v.id)?.publicable > 0) porProducto.set(v.productId, [...(porProducto.get(v.productId) || []), v]);
  const [productoId, conStock] = [...porProducto].find(([, vs]) => vs.length >= 2) || [];
  chk('hay un producto con dos variantes con stock para probar', !!productoId);
  if (!productoId) return process.exit(1);
  const [v1, v2] = conStock;
  const delProducto = todas.filter((v) => v.productId === productoId);
  const producto = await Product.findByPk(productoId);
  // La búsqueda del asistente por el SKU agrupador del producto: devuelve el producto entero con todas sus variantes.
  const buscar = async () => (await asistente.buscarProductos({ businessId: b.id, texto: producto.skuAgrupador || producto.sku, limite: 10 }))
    .productos.find((p) => delProducto.some((v) => p.variantes.some((x) => x.sku === v.sku)));
  const disp = (p, v) => p?.variantes.find((x) => x.sku === v.sku)?.disponible;

  chk('base: nada pausado en el catálogo', delProducto.every((v) => antes.get(v.id)?.pausada === false));
  const ant = await buscar();
  chk('base: el asistente ve stock en las dos', !!ant && disp(ant, v1) > 0 && disp(ant, v2) > 0);

  try {
    // Variante pausada: sólo ella sale en 0 para el asistente, y el catálogo la marca.
    chk('variante: responde ok', (await llamar(ctrl.pausarVariante, { params: { variantId: v1.id }, body: { pausado: true } })).json.pausado === true);
    let c = await vistas(), a = await buscar();
    chk('variante pausada: el catálogo la marca pausada y en 0', c.get(v1.id).pausada === true && c.get(v1.id).publicable === 0);
    chk('variante pausada: la hermana no está pausada y conserva su stock', c.get(v2.id).pausada === false && c.get(v2.id).publicable === antes.get(v2.id).publicable);
    chk('variante pausada: el asistente la ve en 0 y a la hermana igual que antes', disp(a, v1) === 0 && disp(a, v2) === disp(ant, v2));
    // Sin stock (no pausada) NO es pausada: se repone y vuelve solo.
    await ProductVariant.update({ pausado: false }, { where: { id: v1.id } });
    const filas = await VariantStock.findAll({ where: { productVariantId: v2.id } });
    const guardado = filas.map((f) => [f.id, f.stock]);
    await VariantStock.update({ stock: 0 }, { where: { productVariantId: v2.id } });
    c = await vistas();
    chk('sin stock: publicable 0 pero NO pausada', c.get(v2.id).publicable === 0 && c.get(v2.id).pausada === false);
    for (const [id, stock] of guardado) await VariantStock.update({ stock }, { where: { id } });

    // Producto pausado: todas salen en 0 y pausadas, aunque ninguna variante lo esté.
    chk('producto: responde ok', (await llamar(ctrl.pausarProducto, { params: { id: productoId }, body: { pausado: true } })).json.pausado === true);
    c = await vistas(); a = await buscar();
    chk('producto pausado: todas pausadas y en 0 en el catálogo', delProducto.every((v) => c.get(v.id).pausada === true && c.get(v.id).publicable === 0));
    chk('producto pausado: el asistente las ve todas en 0', delProducto.every((v) => disp(a, v) === 0));
    chk('producto pausado: otros productos no se tocan', [...c.values()].filter((v) => !delProducto.some((d) => d.id === v.id)).every((v) => v.pausada === false));
    await llamar(ctrl.pausarProducto, { params: { id: productoId }, body: { pausado: false } });
    c = await vistas(); a = await buscar();
    chk('producto reactivado: vuelve todo', delProducto.every((v) => c.get(v.id).pausada === false && c.get(v.id).publicable === antes.get(v.id).publicable));
    chk('producto reactivado: el asistente vuelve a ver stock', disp(a, v1) === disp(ant, v1) && disp(a, v2) === disp(ant, v2));

    // Masiva: dos variantes de una sola vez, y reactivar las devuelve.
    const r = await llamar(ctrl.pausarVariantes, { body: { variantIds: [v1.id, v2.id], pausado: true } });
    chk('masiva: pausa las dos', r.json.cambiadas === 2);
    c = await vistas(); a = await buscar();
    chk('masiva: catálogo y asistente las ven pausadas y en 0', [v1, v2].every((v) => c.get(v.id).pausada && c.get(v.id).publicable === 0 && disp(a, v) === 0));
    await llamar(ctrl.pausarVariantes, { body: { variantIds: [v1.id, v2.id], pausado: false } });
    c = await vistas(); a = await buscar();
    chk('masiva reactivada: vuelven', [v1, v2].every((v) => c.get(v.id).pausada === false && c.get(v.id).publicable === antes.get(v.id).publicable && disp(a, v) === disp(ant, v)));
  } finally {
    await Product.update({ pausado: false }, { where: { id: productoId } });
    await ProductVariant.update({ pausado: false }, { where: { id: delProducto.map((v) => v.id) } });
  }

  console.log(`\nPasaron: ${ok}   Fallaron: ${ko}`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
