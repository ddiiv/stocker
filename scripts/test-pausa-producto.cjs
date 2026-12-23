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
const { stockDelLocal } = require('../src/services/preciosIntegracionService');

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

  console.log(`\nPasaron: ${ok}   Fallaron: ${ko}`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
