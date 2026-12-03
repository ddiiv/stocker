/*
 * Cambiar SOLO el cliente de una venta, también con la caja cerrada.
 *
 * Contra la API real. Lo que hay que probar: que cambie el cliente y quede registrado,
 * que ni la plata, ni el stock, ni el arqueo cerrado se muevan, y que se rechace donde
 * cambiarlo movería algo (fiada, facturada, anulada) o no corresponde (otro local, otro negocio).
 *
 * Uso:  API=http://localhost:3000 node scripts/test-venta-cliente.cjs
 */
require('dotenv').config({ path: __dirname + '/../.env' });

const bcrypt = require('bcryptjs');
const API = process.env.API || 'http://localhost:3000';
const {
  Business, BusinessLocation, Product, ProductVariant, VariantStock, PaymentMethod,
  Employee, Role, Sale, SaleItem, SalePayment, SaleCambio, StockMovement, CashShift, CashMovement,
  Invoice, Client,
} = require('../src/models');
const stock = require('../src/services/stockService');

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; }
  else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

function sesion() {
  let cookie = '';
  return async (m, ruta, cuerpo) => {
    const r = await fetch(`${API}${ruta}`, {
      method: m,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    const set = r.headers.getSetCookie?.() || [];
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
    let json = null; try { json = JSON.parse(await r.text()); } catch { /* no json */ }
    return { status: r.status, json };
  };
}

(async () => {
  const negocio = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const locales = await BusinessLocation.findAll({
    where: { businessId: negocio.id, tipo: 'local', activo: true }, order: [['id', 'ASC']],
  });
  const [L1, L2] = locales;
  if (!L1 || !L2) {
    console.error(`\x1b[31m✖ Hacen falta DOS locales de tipo "local" en el demo, y hay ${locales.length}.\x1b[0m`);
    process.exit(1);
  }
  const rol = await Role.findOne({ where: { businessId: negocio.id, nombre: 'Administrador' } })
    || await Role.findOne({ where: { businessId: negocio.id } });
  const pass = await bcrypt.hash('QaCliente2026!', 10);
  const empA = await Employee.create({
    businessId: negocio.id, roleId: rol.id, locationId: L1.id, dni: '99780001',
    nombre: 'QA', apellido: 'ClienteA', email: 'qa.clientea@stocker.test', passwordHash: pass, activo: true,
  });
  const empB = await Employee.create({
    businessId: negocio.id, roleId: rol.id, locationId: L2.id, dni: '99780002',
    nombre: 'QA', apellido: 'ClienteB', email: 'qa.clienteb@stocker.test', passwordHash: pass, activo: true,
  });
  const efectivo = await PaymentMethod.create({
    businessId: negocio.id, nombre: 'QA Efectivo Cli', tipo: 'efectivo', esEfectivo: true, ajustePct: 0, activo: true,
  });
  const prod = await Product.create({
    businessId: negocio.id, sku: 'QA-CLI', skuAgrupador: 'QA-CLI', titulo: 'QA Cliente',
    precioMinorista: 1000, precioMayorista: 1000, costo: 400, activo: true,
  });
  const V = await ProductVariant.create({
    productId: prod.id, businessId: negocio.id, sku: 'QA-CLI-1',
    variante1Nombre: 'Color', variante1Valor: 'Rojo', stock: 0, stockMinimo: 0, activo: true,
  });
  const c1 = await Client.create({ businessId: negocio.id, nombre: 'QA Ana', apellido: 'Uno' });
  const c2 = await Client.create({ businessId: negocio.id, nombre: 'QA Beto', apellido: 'Dos' });
  const otroNegocio = await Business.create({
    nombreNegocio: 'QA Ajeno Cli', ownerNombre: 'Aje', ownerApellido: 'No',
    cuit: `2000${String(Date.now()).slice(-7)}`, email: 'qa.ajenocli@stocker.test', passwordHash: pass,
  });
  const ajeno = await Client.create({ businessId: otroNegocio.id, nombre: 'QA Ajeno', apellido: 'Secreto' });

  const creadas = [];
  const facturas = [];
  const turnos = [];
  const guardar = (r) => { if (r.json?.id) creadas.push(r.json.id); return r; };
  const est = async () => {
    const f = await VariantStock.findOne({ where: { productVariantId: V.id, locationId: L1.id } });
    return [Number(f?.stock) || 0, Number(f?.reservado) || 0];
  };

  try {
    await stock.mover({ variantId: V.id, businessId: negocio.id, locationId: L1.id, delta: 10, tipo: 'ingreso', motivo: 'QA cliente' });

    const a = sesion();
    const b = sesion();
    chk('A entra', 200, (await a('POST', '/api/auth/employee-login', { email: 'qa.clientea@stocker.test', password: 'QaCliente2026!' })).status);
    chk('B entra', 200, (await b('POST', '/api/auth/employee-login', { email: 'qa.clienteb@stocker.test', password: 'QaCliente2026!' })).status);
    chk('A abre turno con 1000', 201, (await a('POST', '/api/cash/abrir', { montoInicial: 1000 })).status);
    turnos.push((await CashShift.findOne({ where: { employeeId: empA.id, estado: 'abierto' } })).id);

    const venta = async (n = 1) => guardar(await a('POST', '/api/sales', {
      tipo: 'venta', estado: 'pagado', items: [{ productVariantId: V.id, cantidad: n }],
      pagos: [{ paymentMethodId: efectivo.id, monto: 1000 * n }],
    }));

    tit('1. VENTA PAGADA SIN CLIENTE, CAJA ABIERTA: SE PUEDE');
    const s1 = await venta();
    chk('la venta entra sin cliente', [201, null], [s1.status, s1.json?.clientId]);
    const g1 = await a('GET', `/api/sales/${s1.json.numero}`);
    chk('el detalle dice que el cliente es editable y sin historial', [true, null, []], [g1.json?.clienteEditable, g1.json?.motivoClienteNoEditable, g1.json?.cambios]);

    // Las que se rechazan se arman ahora: con la caja cerrada A ya no puede vender ni anular.
    const s9 = await venta();
    await Sale.update({ condicionPago: 'cuenta_corriente' }, { where: { id: s9.json.id } });
    const s10 = await venta();
    const fac = await Invoice.create({
      businessId: negocio.id, saleId: s10.json.id, numero: `QACLI-${Date.now() % 100000}`,
      tipo: 'B', clase: 'factura', clienteNombre: 'QA Cliente', subtotal: 1000, iva: 0, total: 1000,
    });
    facturas.push(fac.id);
    const s11 = await venta();
    chk('se anula una', 200, (await a('POST', `/api/sales/${s11.json.numero}/anular`, { motivo: 'QA' })).status);

    tit('2. CERRAR LA CAJA Y CAMBIAR EL CLIENTE');
    const turno = (await a('GET', '/api/cash/turno-actual')).json;
    const c = await a('POST', '/api/cash/cerrar', { montoDeclarado: turno.desglose.montoEsperado });
    chk('cierra', 200, c.status);
    const turnoCerrado = await CashShift.findByPk(turnos[0]);
    const antes = {
      total: Number(s1.json.total), pagos: await SalePayment.count({ where: { saleId: s1.json.id } }),
      stock: await est(), movs: await StockMovement.count({ where: { productVariantId: V.id } }),
      esperado: turnoCerrado.montoEsperado, vecesEditada: (await Sale.findByPk(s1.json.id)).vecesEditada,
    };
    const g2 = await a('GET', `/api/sales/${s1.json.numero}`);
    chk('con la caja cerrada: ítems no editables pero cliente sí', [false, 'caja cerrada', true], [g2.json?.editable, g2.json?.motivoNoEditable, g2.json?.clienteEditable]);
    const p2 = await a('PATCH', `/api/sales/${s1.json.numero}/cliente`, { clientId: c1.id, version: g2.json.version });
    chk('200 y el cliente cambia', [200, c1.id], [p2.status, p2.json?.clientId]);
    chk('responde el detalle con el cliente', 'QA Ana', p2.json?.cliente?.nombre);
    chk('total, pagos, stock y movimientos iguales',
      [antes.total, antes.pagos, antes.stock, antes.movs],
      [Number(p2.json.total), await SalePayment.count({ where: { saleId: s1.json.id } }), await est(), await StockMovement.count({ where: { productVariantId: V.id } })]);
    const turnoDespues = await CashShift.findByPk(turnos[0]);
    chk('el montoEsperado del turno cerrado no se movió', [antes.esperado, 'cerrado'], [turnoDespues.montoEsperado, turnoDespues.estado]);
    chk('no cuenta como edición', antes.vecesEditada, (await Sale.findByPk(s1.json.id)).vecesEditada);
    chk('queda registrado: quién, qué y antes/después',
      [1, 'cliente', { id: null, nombre: null }, { id: c1.id, nombre: 'QA Ana Uno' }, empA.id, 'QA'],
      [p2.json.cambios.length, p2.json.cambios[0]?.campo, p2.json.cambios[0]?.antes, p2.json.cambios[0]?.despues, p2.json.cambios[0]?.employeeId, p2.json.cambios[0]?.empleado?.nombre]);

    tit('3. OTRA VEZ A OTRO CLIENTE, Y VOLVER A NINGUNO');
    const p3 = await a('PATCH', `/api/sales/${s1.json.numero}/cliente`, { clientId: c2.id, version: p2.json.version });
    chk('cambia a C2', [200, c2.id], [p3.status, p3.json?.clientId]);
    chk('lo último primero, con el antes que era C1', [2, c2.id, c1.id], [p3.json.cambios.length, p3.json.cambios[0]?.despues?.id, p3.json.cambios[0]?.antes?.id]);
    const p3b = await a('PATCH', `/api/sales/${s1.json.numero}/cliente`, { clientId: null, version: p3.json.version });
    chk('vuelve a ninguno', [200, null, 3], [p3b.status, p3b.json?.clientId, p3b.json?.cambios?.length]);
    chk('y el último dice que se quitó', [c2.id, null], [p3b.json.cambios[0]?.antes?.id, p3b.json.cambios[0]?.despues?.id]);

    tit('4. EL MISMO CLIENTE NO REGISTRA NADA');
    const p4 = await a('PATCH', `/api/sales/${s1.json.numero}/cliente`, { clientId: null, version: p3b.json.version });
    chk('200 sin registrar', [200, 3], [p4.status, p4.json?.cambios?.length]);

    tit('5. VERSIÓN VIEJA');
    const p5 = await a('PATCH', `/api/sales/${s1.json.numero}/cliente`, { clientId: c1.id, version: g2.json.version });
    chk('409 VENTA_CAMBIO con la versión actual', [409, 'VENTA_CAMBIO', p4.json.version], [p5.status, p5.json?.codigo, p5.json?.version]);
    chk('sin versión: 400', 400, (await a('PATCH', `/api/sales/${s1.json.numero}/cliente`, { clientId: c1.id })).status);

    tit('6. CLIENTE DE OTRO NEGOCIO, INEXISTENTE O MAL FORMADO');
    const ver = p4.json.version;
    chk('de otro negocio: 400', 400, (await a('PATCH', `/api/sales/${s1.json.numero}/cliente`, { clientId: ajeno.id, version: ver })).status);
    chk('inexistente: 400', 400, (await a('PATCH', `/api/sales/${s1.json.numero}/cliente`, { clientId: 999999999, version: ver })).status);
    chk('sin clientId: 400', 400, (await a('PATCH', `/api/sales/${s1.json.numero}/cliente`, { version: ver })).status);
    chk('nada se registró de más', 3, await SaleCambio.count({ where: { saleId: s1.json.id } }));

    tit('7. EDITAR ÍTEMS CON LA CAJA CERRADA SIGUE SIN SER POSIBLE');
    const p7 = await a('PUT', `/api/sales/${s1.json.numero}`, {
      items: [{ productVariantId: V.id, cantidad: 2 }], version: ver, cobrar: { pagos: [{ paymentMethodId: efectivo.id, monto: 2000 }] },
    });
    chk('PUT 409 caja cerrada', [409, 'caja cerrada'], [p7.status, p7.json?.motivo]);

    tit('8. EL EMPLEADO DE OTRO LOCAL NO LO CAMBIA');
    const p8 = await b('PATCH', `/api/sales/${s1.json.numero}/cliente`, { clientId: c1.id, version: ver });
    chk('403 otro local', [403, 'otro local'], [p8.status, p8.json?.motivo]);
    const g8 = await b('GET', `/api/sales/${s1.json.numero}`);
    chk('y el detalle lo avisa', [false, 'otro local'], [g8.json?.clienteEditable, g8.json?.motivoClienteNoEditable]);

    tit('9. FIADA');
    const g9 = await a('GET', `/api/sales/${s9.json.numero}`);
    const p9 = await a('PATCH', `/api/sales/${s9.json.numero}/cliente`, { clientId: c1.id, version: g9.json.version });
    chk('409 fiada', [409, 'VENTA_NO_EDITABLE', 'fiada'], [p9.status, p9.json?.codigo, p9.json?.motivo]);
    chk('el detalle lo avisa', [false, 'fiada'], [g9.json?.clienteEditable, g9.json?.motivoClienteNoEditable]);

    tit('10. FACTURADA');
    const g10 = await a('GET', `/api/sales/${s10.json.numero}`);
    const p10 = await a('PATCH', `/api/sales/${s10.json.numero}/cliente`, { clientId: c1.id, version: g10.json.version });
    chk('409 facturada, con la nota de crédito en el mensaje', [409, 'facturada', true], [p10.status, p10.json?.motivo, /nota de crédito/.test(p10.json?.message || '')]);
    chk('el detalle lo avisa', [false, 'facturada'], [g10.json?.clienteEditable, g10.json?.motivoClienteNoEditable]);

    tit('11. ANULADA');
    const g11 = await a('GET', `/api/sales/${s11.json.numero}`);
    const p11 = await a('PATCH', `/api/sales/${s11.json.numero}/cliente`, { clientId: c1.id, version: g11.json.version });
    chk('409 cancelada', [409, 'cancelada'], [p11.status, p11.json?.motivo]);

    tit('12. EL DUEÑO (SIN EMPLEADO): QUEDA SIN EMPLEADO EN EL REGISTRO');
    const dueno = sesion();
    await dueno('POST', '/api/auth/login', { email: negocio.email, password: 'Demo2026!!' });
    const gd = await dueno('GET', `/api/sales/${s1.json.numero}`);
    const pd = await dueno('PATCH', `/api/sales/${s1.json.numero}/cliente`, { clientId: c1.id, version: gd.json.version });
    chk('200 y sin empleado', [200, null], [pd.status, pd.json?.cambios?.[0]?.employeeId]);
  } finally {
    tit('Limpieza');
    // Sólo lo que creó esta corrida, por id exacto.
    const ids = [V.id];
    const sIds = (await SaleItem.findAll({ where: { productVariantId: ids }, attributes: ['saleId'] })).map((i) => i.saleId);
    const todas = [...new Set([...creadas, ...sIds])];
    await SaleCambio.destroy({ where: { saleId: todas } });
    await Invoice.destroy({ where: { id: facturas } });
    await SalePayment.destroy({ where: { saleId: todas } });
    await SaleItem.destroy({ where: { saleId: todas } });
    await Sale.destroy({ where: { id: todas } });
    await StockMovement.destroy({ where: { productVariantId: ids } });
    await VariantStock.destroy({ where: { productVariantId: ids } });
    await ProductVariant.destroy({ where: { id: ids } });
    await Product.destroy({ where: { id: prod.id } });
    await CashMovement.destroy({ where: { cashShiftId: turnos } });
    await CashShift.destroy({ where: { id: turnos } });
    await Employee.destroy({ where: { id: [empA.id, empB.id] } });
    await Client.destroy({ where: { id: [c1.id, c2.id, ajeno.id] } });
    await PaymentMethod.destroy({ where: { id: efectivo.id } });
    await Business.destroy({ where: { id: otroNegocio.id } });
  }

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
