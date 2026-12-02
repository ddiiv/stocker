/*
 * Una venta de más de mil prendas tiene que poder dejarse en espera, abrirse,
 * editarse y cobrarse: en el local no se frena nunca. Mide además cuánto tarda
 * cada paso, porque el servidor del front corta a los 30 segundos.
 *
 * Con base descartable (correr-stocker-tests.sh venta-grande). 1200 líneas de
 * 400 variantes distintas, con stock justo, una parte apartada por otra venta
 * en espera y otra sin stock (se da de alta).
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const bcrypt = require('bcryptjs');
const API = process.env.API || 'http://localhost:3000';
const { Business, BusinessLocation, Product, ProductVariant, VariantStock, PaymentMethod, Employee, Role } = require('../src/models');
const stock = require('../src/services/stockService');

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; } else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const LIMITE_MS = 30_000;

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
    businessId: negocio.id, roleId: rol.id, locationId: L1.id, dni: '99780001', nombre: 'QA', apellido: 'Grande',
    email: 'qa.grande@stocker.test', passwordHash: await bcrypt.hash('QaGrande2026!', 10), activo: true,
  });
  const efectivo = await PaymentMethod.create({ businessId: negocio.id, nombre: 'QA Efectivo G', tipo: 'efectivo', esEfectivo: true, ajustePct: 0, activo: true });

  const prod = await Product.create({ businessId: negocio.id, sku: 'QA-GR', skuAgrupador: 'QA-GR', titulo: 'QA Grande', precioMinorista: 100, precioMayorista: 100, costo: 40, activo: true });
  const N = Number(process.env.QA_VARIANTES) || 400;
  const vars = await ProductVariant.bulkCreate(Array.from({ length: N }, (_, i) => ({
    productId: prod.id, businessId: negocio.id, sku: `QA-GR-${i}`, variante1Nombre: 'Talle', variante1Valor: `T${i}`, stock: 0, stockMinimo: 0, activo: true,
  })), { returning: true });
  // 3 por variante (son 3 líneas de 1 cada una), salvo las últimas 20 sin stock.
  await VariantStock.bulkCreate(vars.map((v, i) => ({ businessId: negocio.id, productVariantId: v.id, locationId: L1.id, stock: i >= N - 20 ? 0 : 3, reservado: 0 })));
  await ProductVariant.update({ stock: 3 }, { where: { id: vars.slice(0, N - 20).map((v) => v.id) } });

  const a = sesion();
  chk('entra', 200, (await a('POST', '/api/auth/employee-login', { email: 'qa.grande@stocker.test', password: 'QaGrande2026!' })).status);
  await a('POST', '/api/cash/abrir', { montoInicial: 0 });

  // Otra venta en espera aparta 1 unidad de las primeras 50: la grande las va a necesitar igual.
  const otra = await a('POST', '/api/sales', { tipo: 'venta', enEspera: true, items: vars.slice(0, 50).map((v) => ({ productVariantId: v.id, cantidad: 1 })) });
  chk('la otra venta queda en espera', 201, otra.status);

  // 1200 líneas: cada variante 3 veces, en líneas sueltas (como sale del escáner sin agrupar).
  const items = [0, 1, 2].flatMap(() => vars.map((v) => ({ productVariantId: v.id, cantidad: 1 })));

  tit('1. DEJAR EN ESPERA UNA VENTA DE N×3 LÍNEAS');
  let r = await a('POST', '/api/sales', { tipo: 'venta', enEspera: true, items, confirmarAltaStock: true });
  console.log(`      tardó ${r.ms} ms`);
  chk('201', 201, r.status);
  chk(`en menos de ${LIMITE_MS / 1000} s`, true, r.ms < LIMITE_MS);
  const numero = r.json?.numero;

  tit('2. ABRIRLA PARA EDITAR');
  r = await a('GET', `/api/sales/${numero}`);
  console.log(`      detalle: ${r.ms} ms`);
  chk(`200 con sus ${N * 3} líneas`, [200, N * 3], [r.status, r.json?.items?.length]);
  const version = r.json?.version;
  const ids = [...new Set(r.json.items.map((i) => i.productVariantId))];
  const lote = await a('POST', '/api/products/scan/lote', { ids, locationId: L1.id });
  console.log(`      lote de ${ids.length} prendas: ${lote.ms} ms`);
  chk('el lote trae todas las prendas', [200, N], [lote.status, lote.json?.data?.length]);

  tit('3. COBRARLA DESDE LA EDICIÓN');
  r = await a('PUT', `/api/sales/${numero}`, {
    items: vars.map((v) => ({ productVariantId: v.id, cantidad: 3 })), version, confirmarAltaStock: true,
    cobrar: { pagos: [{ paymentMethodId: efectivo.id, monto: 3 * N * 100 }] },
  });
  console.log(`      tardó ${r.ms} ms`);
  chk('200 y cobrada', [200, 'pagado'], [r.status, r.json?.estado]);
  chk(`en menos de ${LIMITE_MS / 1000} s`, true, r.ms < LIMITE_MS);
  if (r.status !== 200) console.log('      ', JSON.stringify(r.json).slice(0, 400));
  chk('avisa las apartadas por la otra venta', true, (r.json?.avisosStock || []).some((x) => x.includes(otra.json?.numero)));
  const f0 = await VariantStock.findOne({ where: { productVariantId: vars[0].id, locationId: L1.id } });
  const fSin = await VariantStock.findOne({ where: { productVariantId: vars[N - 1].id, locationId: L1.id } });
  chk('con stock: el estante queda en 0 y la otra venta debiendo 1', [0, 1], [Number(f0.stock), Number(f0.reservado)]);
  chk('sin stock: se dio de alta la diferencia y salió', [0, 0], [Number(fSin.stock), Number(fSin.reservado)]);

  console.log(`\n  Pasaron: ${ok}   Fallaron: ${ko}`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
