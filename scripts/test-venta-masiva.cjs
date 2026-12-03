/*
 * Ventas masivas: 10.000 y 20.000 líneas, en espera y cobradas, con tope de tiempo.
 *
 * Se escribe en lote (stockService.moverLote): un número fijo de consultas por venta. Antes eran
 * ~18 por línea: 78 s con 10.000 y un 500 (53200, "out of shared memory") con 20.000.
 * Topes: 20 s para 10.000 líneas y 30 s (lo que corta el front) para 20.000.
 *
 * Aparte de test-venta-grande a propósito: crea 20.000 variantes, y en la regresión compartida
 * (scripts/ci-pruebas.sh) eso agota el límite de productos del plan demo para las pruebas que siguen.
 * Con base descartable: correr-stocker-tests.sh venta-masiva
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const bcrypt = require('bcryptjs');
const API = process.env.API || 'http://localhost:3000';
const { Business, BusinessLocation, Product, ProductVariant, VariantStock, PaymentMethod, Employee, Role } = require('../src/models');

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; } else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

function sesion() {
  let cookie = '';
  return async (m, ruta, cuerpo) => {
    const desde = Date.now();
    const r = await fetch(`${API}${ruta}`, { method: m, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
    const set = r.headers.getSetCookie?.() || [];
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
    let json = null; try { json = JSON.parse(await r.text()); } catch { /* sin json */ }
    return { status: r.status, json, ms: Date.now() - desde };
  };
}

(async () => {
  const negocio = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const [L1] = await BusinessLocation.findAll({ where: { businessId: negocio.id, tipo: 'local', activo: true }, order: [['id', 'ASC']] });
  await negocio.update({ ventaSinStock: 'permitir' });
  const rol = await Role.findOne({ where: { businessId: negocio.id, nombre: 'Administrador' } }) || await Role.findOne({ where: { businessId: negocio.id } });
  await Employee.create({
    businessId: negocio.id, roleId: rol.id, locationId: L1.id, dni: '99780003', nombre: 'QA', apellido: 'Masiva',
    email: 'qa.masiva@stocker.test', passwordHash: await bcrypt.hash('QaMasiva2026!', 10), activo: true,
  });
  const efectivo = await PaymentMethod.create({ businessId: negocio.id, nombre: 'QA Efectivo M', tipo: 'efectivo', esEfectivo: true, ajustePct: 0, activo: true });
  const a = sesion();
  chk('entra', 200, (await a('POST', '/api/auth/employee-login', { email: 'qa.masiva@stocker.test', password: 'QaMasiva2026!' })).status);
  await a('POST', '/api/cash/abrir', { montoInicial: 0 });
  let r;

  {
    const TOPES = { 10000: 20_000, 20000: 30_000 };
    for (const lineas of [10000, 20000]) {
      const nV = 10000;
      const pm = await Product.create({ businessId: negocio.id, sku: `QA-GM${lineas}`, skuAgrupador: `QA-GM${lineas}`, titulo: `QA Masiva ${lineas}`, precioMinorista: 100, precioMayorista: 100, costo: 40, activo: true });
      const vm = await ProductVariant.bulkCreate(Array.from({ length: nV }, (_, i) => ({
        productId: pm.id, businessId: negocio.id, sku: `QA-GM${lineas}-${i}`, variante1Nombre: 'Talle', variante1Valor: `T${i}`, stock: 0, stockMinimo: 0, activo: true,
      })), { returning: true });
      // Las primeras 500 sin stock (se dan de alta); el resto con lo justo para dos líneas de 1.
      await VariantStock.bulkCreate(vm.map((v, i) => ({ businessId: negocio.id, productVariantId: v.id, locationId: L1.id, stock: i < 500 ? 0 : 2, reservado: 0 })));
      const itemsM = [...vm, ...(lineas > nV ? vm : [])].map((v) => ({ productVariantId: v.id, cantidad: 1 }));

      tit(`4. ${lineas} LÍNEAS: EN ESPERA`);
      r = await a('POST', '/api/sales', { tipo: 'venta', enEspera: true, items: itemsM, confirmarAltaStock: true });
      console.log(`      tardó ${r.ms} ms`);
      chk('201 (sin 500 ni 53200)', 201, r.status);
      chk(`en menos de ${TOPES[lineas] / 1000} s`, true, r.ms < TOPES[lineas]);

      tit(`4. ${lineas} LÍNEAS: COBRADA`);
      r = await a('POST', '/api/sales', { tipo: 'venta', estado: 'pagado', items: itemsM, confirmarAltaStock: true, pagos: [{ paymentMethodId: efectivo.id, monto: itemsM.length * 100 }] });
      console.log(`      tardó ${r.ms} ms`);
      chk('201 (sin 500 ni 53200)', 201, r.status);
      chk(`en menos de ${TOPES[lineas] / 1000} s`, true, r.ms < TOPES[lineas]);
      if (r.status !== 201) console.log('      ', JSON.stringify(r.json).slice(0, 300));
      chk('el número es el de verdad', true, /^V-/.test(r.json?.numero || ''));

      tit(`4. ${lineas} LÍNEAS: ANULAR LA COBRADA`);
      r = await a('POST', `/api/sales/${r.json?.numero}/anular`, { motivo: 'qa masiva' });
      console.log(`      tardó ${r.ms} ms`);
      chk('200', 200, r.status);
      chk(`en menos de ${TOPES[lineas] / 1000} s`, true, r.ms < TOPES[lineas]);
    }
  }


  console.log(`\n  Pasaron: ${ok}   Fallaron: ${ko}`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
