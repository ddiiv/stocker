/*
 * La venta se escribe en lote (stockService.moverLote) y tiene que dejar EL MISMO libro que
 * escribiendo de a una línea: un movimiento por línea, con su saleItemId, la cadena
 * stockAnterior → stockNuevo consecutiva por variante, el alta antes que la salida, el total de
 * la variante igual a la suma de sus locales y el número de venta de verdad (no el provisorio)
 * en los motivos.
 *
 * Una venta con la misma remera suelta, adentro de un pack y suelta otra vez, con faltante
 * confirmado; después se anula y se comprueba la devolución. Más: dejar en espera aparta y
 * anular suelta.
 *
 * Con base descartable (correr-stocker-tests.sh venta-lote).
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const bcrypt = require('bcryptjs');
const API = process.env.API || 'http://localhost:3000';
const {
  Business, BusinessLocation, Product, ProductVariant, VariantStock, PackComponente, PaymentMethod,
  Employee, Role, Sale, SaleItem, StockMovement,
} = require('../src/models');
const { Op } = require('sequelize');

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; } else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

function sesion() {
  let cookie = '';
  return async (m, ruta, cuerpo) => {
    const r = await fetch(`${API}${ruta}`, { method: m, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
    const set = r.headers.getSetCookie?.() || [];
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
    let json = null; try { json = JSON.parse(await r.text()); } catch { /* sin json */ }
    return { status: r.status, json };
  };
}

(async () => {
  const negocio = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const [L1] = await BusinessLocation.findAll({ where: { businessId: negocio.id, tipo: 'local', activo: true }, order: [['id', 'ASC']] });
  await negocio.update({ ventaSinStock: 'permitir' });
  const rol = await Role.findOne({ where: { businessId: negocio.id, nombre: 'Administrador' } }) || await Role.findOne({ where: { businessId: negocio.id } });
  await Employee.create({
    businessId: negocio.id, roleId: rol.id, locationId: L1.id, dni: '99780002', nombre: 'QA', apellido: 'Lote',
    email: 'qa.lote@stocker.test', passwordHash: await bcrypt.hash('QaLote2026!', 10), activo: true,
  });
  const efectivo = await PaymentMethod.create({ businessId: negocio.id, nombre: 'QA Efectivo L', tipo: 'efectivo', esEfectivo: true, ajustePct: 0, activo: true });

  const prod = await Product.create({ businessId: negocio.id, sku: 'QA-LT', skuAgrupador: 'QA-LT', titulo: 'QA Lote', precioMinorista: 100, precioMayorista: 100, costo: 40, activo: true });
  const mk = (sku, extra = {}) => ProductVariant.create({ productId: prod.id, businessId: negocio.id, sku, variante1Nombre: 'Talle', variante1Valor: sku, stock: 0, stockMinimo: 0, activo: true, ...extra });
  const A = await mk('QA-LT-A'); const B = await mk('QA-LT-B'); const C = await mk('QA-LT-C');
  const P = await mk('QA-LT-P3', { esPack: true });
  await PackComponente.create({ businessId: negocio.id, packVariantId: P.id, componenteVariantId: A.id, cantidad: 3 });
  const dar = async (v, n) => { await VariantStock.create({ businessId: negocio.id, productVariantId: v.id, locationId: L1.id, stock: n, reservado: 0 }); await v.update({ stock: n }); };
  await dar(A, 5); await dar(B, 5); // C no tiene fila: se crea en cero y se da de alta
  const fila = async (v) => VariantStock.findOne({ where: { productVariantId: v.id, locationId: L1.id } });
  const totalOk = async (v) => {
    const suma = (await VariantStock.findAll({ where: { productVariantId: v.id } })).reduce((s, f) => s + f.stock, 0);
    return [suma, (await ProductVariant.findByPk(v.id)).stock];
  };

  const a = sesion();
  chk('entra', 200, (await a('POST', '/api/auth/employee-login', { email: 'qa.lote@stocker.test', password: 'QaLote2026!' })).status);
  await a('POST', '/api/cash/abrir', { montoInicial: 0 });

  const cadena = (movs) => {
    const porVariante = new Map();
    for (const m of movs) { if (!porVariante.has(m.productVariantId)) porVariante.set(m.productVariantId, []); porVariante.get(m.productVariantId).push(m); }
    return [...porVariante.values()].every((l) => l.every((m, i) => i === 0 || l[i - 1].stockNuevo === m.stockAnterior));
  };

  tit('1. VENTA: A suelta ×2, pack de 3 A, A suelta ×1, B ×1, C ×2 (sin stock), con faltante confirmado');
  let r = await a('POST', '/api/sales', {
    tipo: 'venta', estado: 'pagado', confirmarAltaStock: true,
    items: [{ productVariantId: A.id, cantidad: 2 }, { productVariantId: P.id, cantidad: 1 }, { productVariantId: A.id, cantidad: 1 }, { productVariantId: B.id, cantidad: 1 }, { productVariantId: C.id, cantidad: 2 }],
    pagos: [{ paymentMethodId: efectivo.id, monto: 700 }],
  });
  chk('201', 201, r.status);
  if (r.status !== 201) console.log('      ', JSON.stringify(r.json).slice(0, 400));
  const numero = r.json?.numero;
  chk('el número es el de verdad (V-), no el provisorio', true, /^V-\d{4}-\d{2}-\d{6}$/.test(numero || ''));
  const venta = await Sale.findOne({ where: { numero } });
  const itemIds = (await SaleItem.findAll({ where: { saleId: venta.id }, attributes: ['id'] })).map((i) => i.id);
  let movs = await StockMovement.findAll({ where: { saleItemId: { [Op.in]: itemIds } }, order: [['id', 'ASC']] });
  const egresos = movs.filter((m) => m.tipo === 'egreso'); const altas = movs.filter((m) => m.tipo === 'ingreso');
  chk('un egreso por línea expandida (A, pack→A, A, B, C = 5) y 2 altas (A y C)', [5, 2], [egresos.length, altas.length]);
  chk('el alta va antes que la salida', true, Math.max(...altas.map((m) => m.id)) < Math.min(...egresos.map((m) => m.id)));
  chk('la cadena stockAnterior → stockNuevo es consecutiva por variante', true, cadena(movs));
  chk('los egresos de A, en el orden de las líneas, restan 2, 3 y 1', [2, 3, 1], egresos.filter((m) => m.productVariantId === A.id).map((m) => m.cantidad));
  chk('el pack figura en el motivo de su línea', 1, egresos.filter((m) => /pack QA-LT-P3/.test(m.motivo)).length);
  chk('ningún motivo quedó con el número provisorio', 0, movs.filter((m) => /TMP-/.test(m.motivo)).length);
  chk('todos los motivos nombran la venta', true, movs.every((m) => m.motivo.includes(numero)));
  chk('el alta de A es de 1 (había 5 y se piden 6) y la de C de 2', [1, 2], [altas.find((m) => m.productVariantId === A.id)?.cantidad, altas.find((m) => m.productVariantId === C.id)?.cantidad]);
  chk('estante: A 0, B 4, C 0', [0, 4, 0], [(await fila(A)).stock, (await fila(B)).stock, (await fila(C)).stock]);
  for (const v of [A, B, C]) { const [suma, total] = await totalOk(v); chk(`total de ${v.sku} = suma por local`, suma, total); }

  tit('2. ANULARLA: vuelve lo que salió, línea por línea');
  r = await a('POST', `/api/sales/${numero}/anular`, { motivo: 'prueba de lote' });
  chk('200', 200, r.status);
  movs = await StockMovement.findAll({ where: { saleItemId: { [Op.in]: itemIds } }, order: [['id', 'ASC']] });
  const devueltas = movs.filter((m) => m.id > Math.max(...egresos.map((e) => e.id)));
  chk('5 ingresos por la anulación, uno por línea expandida', [5, true], [devueltas.length, devueltas.every((m) => m.tipo === 'ingreso')]);
  chk('la cadena sigue consecutiva tras anular', true, cadena(movs));
  chk('estante: A 6 (5 + el alta), B 5, C 2', [6, 5, 2], [(await fila(A)).stock, (await fila(B)).stock, (await fila(C)).stock]);
  for (const v of [A, B, C]) { const [suma, total] = await totalOk(v); chk(`total de ${v.sku} = suma por local`, suma, total); }
  chk('el pack nunca tuvo stock propio', 0, await VariantStock.count({ where: { productVariantId: P.id } }));

  tit('3. EN ESPERA: aparta (A ×2, B ×1) y anular suelta; la que falta se da de alta y se aparta');
  r = await a('POST', '/api/sales', { tipo: 'venta', enEspera: true, confirmarAltaStock: true, items: [{ productVariantId: A.id, cantidad: 2 }, { productVariantId: B.id, cantidad: 1 }, { productVariantId: C.id, cantidad: 3 }] });
  chk('201', 201, r.status);
  const espera = r.json?.numero;
  chk('el número es el de verdad', true, /^V-/.test(espera || ''));
  chk('reservado: A 2, B 1, C 3 (C tenía 2 y se dio de alta 1)', [2, 1, 3], [(await fila(A)).reservado, (await fila(B)).reservado, (await fila(C)).reservado]);
  const ve = await Sale.findOne({ where: { numero: espera } });
  chk('la foto de lo apartado', { [A.id]: 2, [B.id]: 1, [C.id]: 3 }, JSON.parse(ve.reservaStock));
  r = await a('POST', `/api/sales/${espera}/anular`, { motivo: 'prueba de lote' });
  chk('anular la espera: 200', 200, r.status);
  chk('suelta todo: reservado 0', [0, 0, 0], [(await fila(A)).reservado, (await fila(B)).reservado, (await fila(C)).reservado]);
  chk('el alta de la espera sigue: C quedó en 3', 3, (await fila(C)).stock);

  console.log(`\n  Pasaron: ${ok}   Fallaron: ${ko}`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
