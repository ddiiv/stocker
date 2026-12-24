/*
 * Pausa manual de un producto: todas sus variantes salen con 0 en los canales
 * (stock publicable de ML y la tienda, y el stock por local del mayorista) y
 * vuelven solas al reactivarlo. Sólo toca el producto que elige, por id.
 *
 * Uso: correr-stocker-tests.sh pausa-producto   (base descartable)
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const { Business, Product, ProductVariant, VariantStock } = require('../src/models');
const { cantidadesPublicables, variantesPublicables } = require('../src/services/stockPublicableService');
const { localesQueAbastecenOnline } = require('../src/services/stockService');
const { stockDelLocal, pausadosPortal } = require('../src/services/preciosIntegracionService');

let ok = 0, ko = 0;
const chk = (t, c) => { if (c) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; } else { console.log(`  \x1b[31m✗\x1b[0m ${t}`); ko++; } };

(async () => {
  const b = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const locales = await localesQueAbastecenOnline(b.id);
  const variantes = await variantesPublicables(b.id, { soloActivas: true });
  const antes = await cantidadesPublicables(b.id, locales, variantes);
  const conStock = variantes.find((v) => antes.get(v.id)?.cantidad > 0);
  chk('hay una variante con stock para probar', !!conStock);
  if (!conStock) return process.exit(1);
  const productoId = conStock.productId;
  const delProducto = variantes.filter((v) => v.productId === productoId);

  try {
    await Product.update({ pausado: true }, { where: { id: productoId } });
    const pausado = await cantidadesPublicables(b.id, locales, variantes);
    chk('pausado: todas las variantes del producto salen en 0', delProducto.every((v) => pausado.get(v.id).cantidad === 0));
    chk('pausado: se marca como pausada', delProducto.every((v) => pausado.get(v.id).pausada === true));
    const otra = variantes.find((v) => v.productId !== productoId && antes.get(v.id).cantidad > 0);
    chk('pausado: no toca a los otros productos', !otra || pausado.get(otra.id).cantidad === antes.get(otra.id).cantidad);

    const fila = await VariantStock.findOne({ where: { productVariantId: conStock.id, locationId: locales.map((l) => l.id) } });
    const mayorista = await stockDelLocal({ businessId: b.id, local: fila.locationId });
    const item = mayorista.stock.find((s) => s.sku === conStock.sku);
    chk('pausado: el stock del mayorista también sale en 0', item && item.cantidad === 0);
    chk('pausado: el mayorista recibe sus SKUs como pausados', delProducto.every((v) => !v.sku || mayorista.pausados.includes(v.sku)));
  } finally {
    await Product.update({ pausado: false }, { where: { id: productoId } });
  }
  const despues = await cantidadesPublicables(b.id, locales, variantes);
  chk('reactivado: vuelve la cantidad de antes', delProducto.every((v) => despues.get(v.id).cantidad === antes.get(v.id).cantidad));

  // Pausa de UNA variante: sólo ella sale en 0, el resto del producto sigue.
  const hermana = delProducto.find((v) => v.id !== conStock.id && antes.get(v.id).cantidad > 0);
  try {
    await ProductVariant.update({ pausado: true }, { where: { id: conStock.id } });
    const vs = await variantesPublicables(b.id, { soloActivas: true });
    const pv = await cantidadesPublicables(b.id, locales, vs);
    chk('variante pausada: sale en 0 aunque tenga stock', pv.get(conStock.id).cantidad === 0 && pv.get(conStock.id).pausada === true);
    chk('variante pausada: las hermanas siguen igual', !hermana || pv.get(hermana.id).cantidad === antes.get(hermana.id).cantidad);
    const fila2 = await VariantStock.findOne({ where: { productVariantId: conStock.id, locationId: locales.map((l) => l.id) } });
    const may2 = await stockDelLocal({ businessId: b.id, local: fila2.locationId });
    chk('variante pausada: el mayorista también la ve en 0', may2.stock.find((s) => s.sku === conStock.sku)?.cantidad === 0);
    chk('variante pausada: el mayorista recibe sólo su SKU como pausado', may2.pausados.includes(conStock.sku) && !(hermana && may2.pausados.includes(hermana.sku)));
  } finally {
    await ProductVariant.update({ pausado: false }, { where: { id: conStock.id } });
  }
  const fin = await cantidadesPublicables(b.id, locales, await variantesPublicables(b.id, { soloActivas: true }));
  chk('variante reactivada: vuelve su cantidad', fin.get(conStock.id).cantidad === antes.get(conStock.id).cantidad);

  // Pausa masiva: varias variantes de una, con ids ajenos/inexistentes ignorados y entradas inválidas rechazadas.
  const ctrl = require('../src/controllers/productController');
  const llamar = async (body) => {
    let status = 200, json;
    const res = { status(c) { status = c; return res; }, json(j) { json = j; return res; } };
    await ctrl.pausarVariantes({ auth: { businessId: b.id }, body }, res, (e) => { throw e; });
    return { status, json };
  };
  const dos = delProducto.slice(0, 2).map((v) => v.id);
  try {
    const r = await llamar({ variantIds: [...dos, 999999999], pausado: true });
    chk('masiva: pausa las pedidas y cuenta la ignorada', r.json.cambiadas === dos.length && r.json.ignoradas === 1);
    const pm = await cantidadesPublicables(b.id, locales, await variantesPublicables(b.id, { soloActivas: true }));
    chk('masiva: salen en 0', dos.every((id) => pm.get(id).cantidad === 0 && pm.get(id).pausada));
    const ajena = await llamar({ variantIds: [dos[0]], pausado: true });
    chk('masiva: otro negocio no las toca', (await (async () => { let st; await ctrl.pausarVariantes({ auth: { businessId: -1 }, body: { variantIds: [dos[0]], pausado: false } }, { status() { return this; }, json(j) { st = j; } }, () => {}); return st; })()).cambiadas === 0);
    chk('masiva: sigue pausada tras el intento ajeno', (await ProductVariant.findByPk(dos[0])).pausado === true && ajena.status === 200);
    const r2 = await llamar({ variantIds: dos, pausado: false });
    chk('masiva: reactiva', r2.json.cambiadas === dos.length && (await ProductVariant.count({ where: { id: dos, pausado: true } })) === 0);
  } finally { await ProductVariant.update({ pausado: false }, { where: { id: dos } }); }
  chk('masiva: lista vacía → 400', (await llamar({ variantIds: [], pausado: true })).status === 400);
  chk('masiva: ids no numéricos → 400', (await llamar({ variantIds: ['1; DROP'], pausado: true })).status === 400);
  chk('masiva: sin "pausado" → 400', (await llamar({ variantIds: dos })).status === 400);

  // Pausa masiva de productos: todas sus variantes salen en 0 con UN producto marcado, y vuelven al reactivar.
  const llamarProductos = async (body, businessId = b.id) => {
    let status = 200, json;
    const res = { status(c) { status = c; return res; }, json(j) { json = j; return res; } };
    await ctrl.pausarProductos({ auth: { businessId }, body }, res, (e) => { throw e; });
    return { status, json };
  };
  try {
    const rp = await llamarProductos({ productIds: [productoId, 999999999], pausado: true });
    chk('productos: pausa el pedido y cuenta el ignorado', rp.json.cambiados === 1 && rp.json.ignorados === 1);
    const pp = await cantidadesPublicables(b.id, locales, variantes);
    chk('productos: todas sus variantes salen en 0', delProducto.every((v) => pp.get(v.id).cantidad === 0 && pp.get(v.id).pausada));
    chk('productos: otro negocio no lo toca', (await llamarProductos({ productIds: [productoId], pausado: false }, -1)).json.cambiados === 0 && (await Product.findByPk(productoId)).pausado === true);
    await llamarProductos({ productIds: [productoId], pausado: false });
    const pf = await cantidadesPublicables(b.id, locales, variantes);
    chk('productos: reactivado vuelve su cantidad', delProducto.every((v) => pf.get(v.id).cantidad === antes.get(v.id).cantidad));
  } finally { await Product.update({ pausado: false }, { where: { id: productoId } }); }
  chk('productos: lista vacía → 400', (await llamarProductos({ productIds: [], pausado: true })).status === 400);
  chk('productos: sin "pausado" → 400', (await llamarProductos({ productIds: [productoId] })).status === 400);

  // La ruta del mayorista que no pide local: lo pausado llega aunque no haya local elegido ni fila de stock.
  const lista = async () => (await pausadosPortal({ businessId: b.id })).pausados;
  const base = await lista();
  chk('pausados sin local: sin pausas, ninguno de los de prueba', delProducto.every((v) => !base.includes(v.sku)));
  try {
    await Product.update({ pausado: true }, { where: { id: productoId } });
    const l1 = await lista();
    chk('pausados sin local: producto pausado trae todas sus variantes', delProducto.filter((v) => v.sku).every((v) => l1.includes(v.sku)));
    await Product.update({ pausado: false }, { where: { id: productoId } });
    await ProductVariant.update({ pausado: true }, { where: { id: conStock.id } });
    const l2 = await lista();
    chk('pausados sin local: variante pausada trae sólo la suya', l2.includes(conStock.sku) && !(hermana && l2.includes(hermana.sku)));
  } finally {
    await Product.update({ pausado: false }, { where: { id: productoId } });
    await ProductVariant.update({ pausado: false }, { where: { id: conStock.id } });
  }
  chk('pausados sin local: reactivado vuelve a no estar', !(await lista()).includes(conStock.sku));

  console.log(`\nPasaron: ${ok}   Fallaron: ${ko}`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
