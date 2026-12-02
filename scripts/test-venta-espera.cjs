/*
 * Ventas en espera y edición de ventas.
 *
 * Contra la API real: lo que hay que probar es la regla completa —quién puede
 * tocar qué, cuándo, y que ninguna unidad se pierda ni se duplique— y esa
 * regla se reparte entre el controlador, el stock y la caja.
 *
 * Al final de cada paso se compara {stock, reservado} de las dos prendas en el
 * local de la venta: es la forma de comprobar que editar "ajusta" y no
 * "suelta y pierde" ni "aparta de más".
 *
 * Uso:  API=http://localhost:3000 node scripts/test-venta-espera.cjs
 */
require('dotenv').config({ path: __dirname + '/../.env' });

const bcrypt = require('bcryptjs');
const API = process.env.API || 'http://localhost:3000';
const {
  Business, BusinessLocation, Product, ProductVariant, VariantStock, PaymentMethod,
  Employee, Role, Sale, SaleItem, SalePayment, StockMovement, CashShift, CashMovement,
  Invoice, PackComponente,
} = require('../src/models');
const stock = require('../src/services/stockService');
const packs = require('../src/services/packService');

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
  const abastecia = L1.abasteceOnline;
  const politica = negocio.ventaSinStock;
  await L1.update({ abasteceOnline: true });
  await negocio.update({ ventaSinStock: 'permitir' });

  const rol = await Role.findOne({ where: { businessId: negocio.id, nombre: 'Administrador' } })
    || await Role.findOne({ where: { businessId: negocio.id } });
  const pass = await bcrypt.hash('QaEspera2026!', 10);
  const empA = await Employee.create({
    businessId: negocio.id, roleId: rol.id, locationId: L1.id, dni: '99770001',
    nombre: 'QA', apellido: 'EsperaA', email: 'qa.esperaa@stocker.test', passwordHash: pass, activo: true,
  });
  const empB = await Employee.create({
    businessId: negocio.id, roleId: rol.id, locationId: L2.id, dni: '99770002',
    nombre: 'QA', apellido: 'EsperaB', email: 'qa.esperab@stocker.test', passwordHash: pass, activo: true,
  });

  const efectivo = await PaymentMethod.create({
    businessId: negocio.id, nombre: 'QA Efectivo', tipo: 'efectivo', esEfectivo: true, ajustePct: 0, activo: true,
  });
  const transfer = await PaymentMethod.create({
    businessId: negocio.id, nombre: 'QA Transferencia', tipo: 'transferencia', esEfectivo: false, ajustePct: 0, activo: true,
  });

  // Precios iguales minorista y mayorista: esto prueba stock y caja, no la regla mayorista.
  const prod = await Product.create({
    businessId: negocio.id, sku: 'QA-ESP', skuAgrupador: 'QA-ESP', titulo: 'QA Espera',
    precioMinorista: 1000, precioMayorista: 1000, costo: 400, activo: true,
  });
  const prod2 = await Product.create({
    businessId: negocio.id, sku: 'QA-ESP2', skuAgrupador: 'QA-ESP2', titulo: 'QA Espera 2',
    precioMinorista: 500, precioMayorista: 500, costo: 200, activo: true,
  });
  const prodPack = await Product.create({
    businessId: negocio.id, sku: 'QA-ESPK', skuAgrupador: 'QA-ESPK', titulo: 'QA Espera pack x2',
    precioMinorista: 1800, precioMayorista: 1800, costo: 800, activo: true,
  });
  const V1 = await ProductVariant.create({
    productId: prod.id, businessId: negocio.id, sku: 'QA-ESP-1',
    variante1Nombre: 'Color', variante1Valor: 'Rojo', stock: 0, stockMinimo: 0, activo: true,
  });
  const V2 = await ProductVariant.create({
    productId: prod2.id, businessId: negocio.id, sku: 'QA-ESP2-1',
    variante1Nombre: 'Color', variante1Valor: 'Azul', stock: 0, stockMinimo: 0, activo: true,
  });
  const K = await ProductVariant.create({
    productId: prodPack.id, businessId: negocio.id, sku: 'QA-ESPK-1',
    variante1Nombre: 'Pack', variante1Valor: '2 unidades', stock: 0, stockMinimo: 0, activo: true,
  });
  await packs.definirComponentes(K.id, negocio.id, [{ componenteVariantId: V1.id, cantidad: 2 }]);

  const creadas = [];
  const facturas = [];
  const turnos = [];
  let cotizacionId = null;

  // {stock, reservado} de una variante en un local.
  const est = async (v, loc = L1) => {
    const f = await VariantStock.findOne({ where: { productVariantId: v.id, locationId: loc.id } });
    return [Number(f?.stock) || 0, Number(f?.reservado) || 0];
  };
  const estado = async () => [await est(V1), await est(V2)];
  const guardar = (r) => { if (r.json?.id) creadas.push(r.json.id); return r; };

  try {
    await stock.mover({ variantId: V1.id, businessId: negocio.id, locationId: L1.id, delta: 10, tipo: 'ingreso', motivo: 'QA espera' });
    await stock.mover({ variantId: V2.id, businessId: negocio.id, locationId: L1.id, delta: 5, tipo: 'ingreso', motivo: 'QA espera' });
    await stock.mover({ variantId: V1.id, businessId: negocio.id, locationId: L2.id, delta: 3, tipo: 'ingreso', motivo: 'QA espera' });

    const dueno = sesion();
    await dueno('POST', '/api/auth/login', { email: negocio.email, password: 'Demo2026!!' });
    const a = sesion();
    const b = sesion();
    chk('A entra', 200, (await a('POST', '/api/auth/employee-login', { email: 'qa.esperaa@stocker.test', password: 'QaEspera2026!' })).status);
    chk('B entra', 200, (await b('POST', '/api/auth/employee-login', { email: 'qa.esperab@stocker.test', password: 'QaEspera2026!' })).status);

    chk('A abre turno con 1000', 201, (await a('POST', '/api/cash/abrir', { montoInicial: 1000 })).status);
    chk('B abre turno con 0', 201, (await b('POST', '/api/cash/abrir', { montoInicial: 0 })).status);
    for (const e of [empA, empB]) turnos.push((await CashShift.findOne({ where: { employeeId: e.id, estado: 'abierto' } })).id);

    const efectivoVentas = async () => (await a('GET', '/api/cash/turno-actual')).json?.desglose?.efectivoVentas;
    const it = (v, cantidad) => ({ productVariantId: v.id, cantidad });

    // ─────────────────────────────────────────────────────────────
    tit('1. DEJAR EN ESPERA APARTA Y BAJA LO PUBLICABLE');
    const r1 = guardar(await a('POST', '/api/sales', { tipo: 'venta', enEspera: true, items: [it(V1, 2), it(V2, 1)] }));
    const E1 = r1.json;
    chk('E1 entra', 201, r1.status);
    chk('queda pendiente y en espera', ['pendiente', true, 0], [E1.estado, E1.enEspera, E1.pagos?.length || 0]);
    chk('con el saldo entero por cobrar', 2500, Number(E1.saldoPendiente));
    chk('la mercadería sigue en el estante pero apartada', [[10, 2], [5, 1]], await estado());
    const online = await stock.stockOnline(V1.id, negocio.id);
    chk('lo publicable de V1 en L1 baja a 8', 8, online.porLocal.find((l) => l.locationId === L1.id)?.stock);
    chk('no se descontó nada (sin egreso)', 0, await StockMovement.count({ where: { productVariantId: V1.id, tipo: 'egreso' } }));

    // ─────────────────────────────────────────────────────────────
    tit('2. DOS VENTAS EN ESPERA A LA VEZ');
    const r2 = guardar(await a('POST', '/api/sales', { tipo: 'venta', enEspera: true, items: [it(V1, 1), it(K, 1)] }));
    const E2 = r2.json;
    chk('E2 entra', 201, r2.status);
    chk('el pack aparta sus componentes: 1 + 2 de V1', [[10, 5], [5, 1]], await estado());

    // ─────────────────────────────────────────────────────────────
    tit('3. EDITAR: MISMO NÚMERO, LÍNEAS REPETIDAS, SACAR UNA PRENDA');
    const p3 = await a('PUT', `/api/sales/${E1.numero}`, { items: [it(V1, 1), it(V1, 2)], version: E1.version || E1.updatedAt });
    chk('la edición entra', 200, p3.status);
    chk('mismo número', E1.numero, p3.json?.numero);
    chk('mismo vendedor', empA.id, p3.json?.employeeId);
    chk('mismo local', L1.id, p3.json?.locationId);
    chk('cuenta la edición', 1, p3.json?.vecesEditada);
    chk('sigue en espera', true, p3.json?.enEspera);
    chk('V1 apartada 3 + 3, V2 liberada', [[10, 6], [5, 0]], await estado());
    const version3 = p3.json?.version;

    // ─────────────────────────────────────────────────────────────
    tit('4. VERSIÓN VIEJA');
    const p4 = await a('PUT', `/api/sales/${E1.numero}`, { items: [it(V1, 3)], version: E1.version || E1.updatedAt });
    chk('409', 409, p4.status);
    chk('VENTA_CAMBIO', 'VENTA_CAMBIO', p4.json?.codigo);
    chk('con la versión actual para recargar', version3, p4.json?.version);
    chk('nada cambió', [[10, 6], [5, 0]], await estado());

    // ─────────────────────────────────────────────────────────────
    tit('5. DOS CAJAS EDITANDO LA MISMA VENTA');
    const [pa, pb] = await Promise.all([
      a('PUT', `/api/sales/${E1.numero}`, { items: [it(V1, 3)], notas: 'caja uno', version: version3 }),
      a('PUT', `/api/sales/${E1.numero}`, { items: [it(V1, 3)], notas: 'caja dos', version: version3 }),
    ]);
    chk('una gana y la otra pierde', [200, 409], [pa.status, pb.status].sort());
    chk('lo apartado no se duplicó', [[10, 6], [5, 0]], await estado());
    const version5 = (await a('GET', `/api/sales/${E1.numero}`)).json?.version;

    // ─────────────────────────────────────────────────────────────
    tit('6. EL PRECIO NO SE ACEPTA DEL CUERPO');
    const p6 = await a('PUT', `/api/sales/${E1.numero}`, {
      items: [{ productVariantId: V1.id, cantidad: 3, precioUnitario: 1 }], version: version5,
    });
    chk('400', 400, p6.status);
    chk('nada cambió', [[10, 6], [5, 0]], await estado());

    // ─────────────────────────────────────────────────────────────
    tit('7. EL EMPLEADO DE OTRO LOCAL NO LA TOCA');
    const p7 = await b('PUT', `/api/sales/${E1.numero}`, { items: [it(V1, 3)], version: version5 });
    chk('403', 403, p7.status);
    chk('con el motivo', 'otro local', p7.json?.motivo);
    chk('nada cambió', [[10, 6], [5, 0]], await estado());

    // ─────────────────────────────────────────────────────────────
    tit('8. FALTANTE AL EDITAR: 409 Y SE DESHACE TODO');
    const p8 = await a('PUT', `/api/sales/${E1.numero}`, { items: [it(V2, 9)], version: version5 });
    chk('409 SIN_STOCK', ['SIN_STOCK', 409], [p8.json?.codigo, p8.status]);
    chk('falta 4', 4, p8.json?.faltantes?.[0]?.falta);
    chk('V1 sigue apartada: la edición no quedó a medias', [[10, 6], [5, 0]], await estado());

    tit('9. CONFIRMANDO, SE DA DE ALTA Y SE APARTA');
    const p9 = await a('PUT', `/api/sales/${E1.numero}`, { items: [it(V2, 9)], version: version5, confirmarAltaStock: true });
    chk('200', 200, p9.status);
    chk('avisa el alta', 4, p9.json?.altaStock?.altas?.[0]?.unidades);
    chk('V2 con el alta apartada entera, V1 suelta lo de E1', [[10, 3], [9, 9]], await estado());

    // ─────────────────────────────────────────────────────────────
    tit('10. EN EL LOCAL NUNCA SE FRENA: SE APARTA LO LIBRE Y SE AVISA');
    const r10 = await a('POST', '/api/sales', { tipo: 'venta', enEspera: true, items: [it(V1, 8)] });
    guardar(r10);
    chk('201', 201, r10.status);
    chk('aparta las 7 libres de V1', [[10, 10], [9, 9]], await estado());
    chk('avisa que una no se pudo apartar', true, /V1|no quedaba libre/.test((r10.json?.avisosStock || []).join(' ')));
    await a('POST', `/api/sales/${r10.json?.numero}/anular`, { motivo: 'QA' });
    chk('anularla suelta sólo lo que apartó', [[10, 3], [9, 9]], await estado());

    tit('10b. VENDER LA ÚLTIMA UNIDAD APARTADA POR OTRA VENTA: SE COBRA Y SE AVISA A QUIÉN');
    const r10b = await a('POST', '/api/sales', {
      tipo: 'venta', estado: 'pagado', items: [it(V2, 1)], pagos: [{ paymentMethodId: efectivo.id, monto: 500 }],
    });
    guardar(r10b);
    chk('201, no se frena', 201, r10b.status);
    chk('el aviso nombra la venta en espera', true, (r10b.json?.avisosStock || []).some((x) => x.includes(E1.numero)));
    chk('el estante baja; lo apartado de E1 queda debiendo uno', [[10, 3], [8, 9]], await estado());
    await a('POST', `/api/sales/${r10b.json?.numero}/anular`, { motivo: 'QA' });
    chk('anularla devuelve la unidad', [[10, 3], [9, 9]], await estado());

    // ─────────────────────────────────────────────────────────────
    tit('10c. CARGA EN LOTE: UNA VENTA GRANDE SE ABRE EN UN SOLO PEDIDO');
    const lote = await a('POST', '/api/products/scan/lote', { ids: [...Array(119).fill(V1.id), V2.id], locationId: L1.id });
    chk('200', 200, lote.status);
    chk('una fila por prenda, con el stock del local', [2, [10, 9]], [lote.json?.data?.length, [V1, V2].map((v) => lote.json?.data?.find((x) => x.id === v.id)?.enLocal)]);
    const ajena = await a('POST', '/api/products/scan/lote', { ids: [999999999] });
    chk('un id que no es del negocio no vuelve', [], ajena.json?.data);

    tit('11. CERRAR LA CAJA CON VENTAS EN ESPERA');
    const c11 = await a('POST', '/api/cash/cerrar', { montoDeclarado: 1000 });
    chk('409', 409, c11.status);
    chk('TURNO_CON_VENTAS_EN_ESPERA', 'TURNO_CON_VENTAS_EN_ESPERA', c11.json?.codigo);
    chk('lista las dos con su total',
      [{ numero: E1.numero, total: 4500 }, { numero: E2.numero, total: 2800 }], c11.json?.ventas);
    chk('el turno sigue abierto', 'abierto', (await CashShift.findByPk(turnos[0])).estado);

    // ─────────────────────────────────────────────────────────────
    tit('12. COBRAR CONSUME LA RESERVA');
    const c12 = await a('POST', `/api/sales/${E2.numero}/cobrar`, { pagos: [{ paymentMethodId: efectivo.id, monto: 2800 }] });
    chk('cobra', 200, c12.status);
    chk('pagada y fuera de la espera', ['pagado', false], [c12.json?.estado, c12.json?.enEspera]);
    chk('V1 salió del estante y no queda apartada', [[7, 0], [9, 9]], await estado());
    const itemsE2 = await SaleItem.findAll({ where: { saleId: E2.id } });
    const egresos = await StockMovement.findAll({ where: { saleItemId: itemsE2.map((i) => i.id), tipo: 'egreso' } });
    chk('un egreso por línea u origen, cada uno con su línea', [2, true], [egresos.length, egresos.every((m) => m.saleItemId)]);
    chk('y sin reservas sueltas', [], (await a('GET', `/api/sales/${E2.numero}`)).json?.reservaStock ? ['quedó foto'] : []);

    // ─────────────────────────────────────────────────────────────
    tit('13. ANULAR LIBERA');
    const c13 = await a('POST', `/api/sales/${E1.numero}/anular`, { motivo: 'QA' });
    chk('anula', 200, c13.status);
    chk('dice que quedó libre', true, /apartada quedó libre/.test(c13.json?.mensaje || ''));
    chk('V2 libre (el alta queda), V1 igual', [[7, 0], [9, 0]], await estado());

    // ─────────────────────────────────────────────────────────────
    tit('14. EDITAR UNA COBRADA CON LA CAJA ABIERTA');
    const g14 = await a('GET', `/api/sales/${E2.numero}`);
    chk('editable', [true, null], [g14.json?.editable, g14.json?.motivoNoEditable]);
    const cobradoEn = g14.json?.cobradoEn;
    const p14 = await a('PUT', `/api/sales/${E2.numero}`, {
      items: [it(V1, 1)], version: g14.json?.version,
      cobrar: { pagos: [{ paymentMethodId: efectivo.id, monto: 1000 }] },
    });
    chk('200', 200, p14.status);
    chk('sigue cobrada', 'pagado', p14.json?.estado);
    chk('un solo cobro', 1, p14.json?.pagos?.length);
    chk('no cambia cuándo ni quién cobró', [cobradoEn, empA.id], [p14.json?.cobradoEn, p14.json?.cobradoPorEmployeeId]);
    chk('el stock se ajustó por diferencia', [[9, 0], [9, 0]], await estado());
    chk('el arqueo da el efectivo nuevo', 1000, await efectivoVentas());

    tit('15. UNA COBRADA EXIGE DECIR SI SIGUE COBRADA');
    const p15 = await a('PUT', `/api/sales/${E2.numero}`, { items: [it(V1, 1)], version: p14.json?.version });
    chk('400', 400, p15.status);
    chk('nada cambió', [[9, 0], [9, 0]], await estado());

    tit('16. DEJARLA SIN COBRAR LA VUELVE A ESPERA');
    const p16 = await a('PUT', `/api/sales/${E2.numero}`, { items: [it(V1, 1)], version: p14.json?.version, cobrar: null });
    chk('200', 200, p16.status);
    chk('pendiente y en espera', ['pendiente', true], [p16.json?.estado, p16.json?.enEspera]);
    chk('saldo = total y sin cobros', [1000, 0], [Number(p16.json?.saldoPendiente), p16.json?.pagos?.length]);
    chk('la mercadería vuelve a estar apartada', [[10, 1], [9, 0]], await estado());
    chk('sale del arqueo', 0, await efectivoVentas());

    tit('17. COBRARLA DE NUEVO, ESTA VEZ CON TRANSFERENCIA');
    const p17 = await a('PUT', `/api/sales/${E2.numero}`, {
      items: [it(V1, 1)], version: p16.json?.version,
      cobrar: { pagos: [{ paymentMethodId: transfer.id, monto: 1000 }] },
    });
    chk('200', 200, p17.status);
    chk('pagada por A', ['pagado', empA.id, false], [p17.json?.estado, p17.json?.cobradoPorEmployeeId, p17.json?.enEspera]);
    chk('V1 salió', [[9, 0], [9, 0]], await estado());
    chk('la transferencia no entra al cajón', 0, await efectivoVentas());

    tit('17b. COBRADA EN EFECTIVO Y CAMBIADA A TRANSFERENCIA: LA CAJA NO QUEDA CON DIFERENCIA');
    const turnoAntes = (await a('GET', '/api/cash/turno-actual')).json?.desglose;
    const s17 = guardar(await a('POST', '/api/sales', {
      tipo: 'venta', estado: 'pagado', items: [it(V2, 1)], pagos: [{ paymentMethodId: efectivo.id, monto: 500 }],
    }));
    chk('cobrada en efectivo', 201, s17.status);
    chk('el cajón espera 500 más', Number(turnoAntes?.montoEsperado) + 500, Number((await a('GET', '/api/cash/turno-actual')).json?.desglose?.montoEsperado));
    const p17b = await a('PUT', `/api/sales/${s17.json?.numero}`, {
      items: [it(V2, 1)], version: s17.json?.updatedAt,
      cobrar: { pagos: [{ paymentMethodId: transfer.id, monto: 500 }] },
    });
    const v17 = p17b.status === 409 ? null : p17b;
    const p17c = v17 || await a('PUT', `/api/sales/${s17.json?.numero}`, {
      items: [it(V2, 1)], version: (await a('GET', `/api/sales/${s17.json?.numero}`)).json?.version,
      cobrar: { pagos: [{ paymentMethodId: transfer.id, monto: 500 }] },
    });
    chk('se cambió a transferencia', [200, 1, 'QA Transferencia'], [p17c.status, p17c.json?.pagos?.length, p17c.json?.pagos?.[0]?.nombre]);
    const turnoDespues = (await a('GET', '/api/cash/turno-actual')).json?.desglose;
    chk('el efectivo esperado vuelve a lo de antes: ni sobra ni falta', [Number(turnoAntes?.montoEsperado), Number(turnoAntes?.efectivoVentas)],
      [Number(turnoDespues?.montoEsperado), Number(turnoDespues?.efectivoVentas)]);
    chk('la venta sigue en el mismo turno (no cambia cuándo se cobró)', s17.json?.cobradoEn, p17c.json?.cobradoEn);
    await a('POST', `/api/sales/${s17.json?.numero}/anular`, { motivo: 'QA' });

    // ─────────────────────────────────────────────────────────────
    tit('18. CON FACTURA NO SE EDITA');
    const s3 = guardar(await a('POST', '/api/sales', {
      tipo: 'venta', estado: 'pagado', items: [it(V2, 1)], pagos: [{ paymentMethodId: efectivo.id, monto: 500 }],
    }));
    chk('la venta S3 entra', 201, s3.status);
    const fac = await Invoice.create({
      businessId: negocio.id, saleId: s3.json.id, numero: `QAESP-${Date.now() % 100000}`,
      tipo: 'B', clase: 'factura', clienteNombre: 'QA Cliente', subtotal: 500, iva: 0, total: 500,
    });
    facturas.push(fac.id);
    const g18 = await a('GET', `/api/sales/${s3.json.numero}`);
    chk('GET dice facturada', [false, 'facturada'], [g18.json?.editable, g18.json?.motivoNoEditable]);
    const p18 = await a('PUT', `/api/sales/${s3.json.numero}`, {
      items: [it(V2, 1)], version: g18.json?.version, cobrar: { pagos: [{ paymentMethodId: efectivo.id, monto: 500 }] },
    });
    chk('409 con el motivo', [409, 'facturada'], [p18.status, p18.json?.motivo]);
    chk('V2 no se tocó', [[9, 0], [8, 0]], await estado());

    tit('19. FIADA NO SE EDITA');
    const s4 = guardar(await a('POST', '/api/sales', {
      tipo: 'venta', estado: 'pagado', items: [it(V2, 1)], pagos: [{ paymentMethodId: efectivo.id, monto: 500 }],
    }));
    await Sale.update({ condicionPago: 'cuenta_corriente' }, { where: { id: s4.json.id } });
    const g19 = await a('GET', `/api/sales/${s4.json.numero}`);
    const p19 = await a('PUT', `/api/sales/${s4.json.numero}`, {
      items: [it(V2, 1)], version: g19.json?.version, cobrar: { pagos: [{ paymentMethodId: efectivo.id, monto: 500 }] },
    });
    chk('409 fiada', [409, 'fiada'], [p19.status, p19.json?.motivo]);
    const p19b = await a('PUT', `/api/sales/${E2.numero}`, {
      items: [it(V1, 1)], version: p17.json?.version, cobrar: { pagos: [{ paymentMethodId: efectivo.id, monto: 1000 }] },
      condicionPago: 'cuenta_corriente',
    });
    chk('y no se pasa a fiada desde la edición', 400, p19b.status);
    chk('stock sin cambios', [[9, 0], [7, 0]], await estado());

    // ─────────────────────────────────────────────────────────────
    tit('20. CAJA CERRADA: LA COBRADA YA NO SE TOCA');
    const turnoA = (await a('GET', '/api/cash/turno-actual')).json;
    const c20 = await a('POST', '/api/cash/cerrar', { montoDeclarado: turnoA.desglose.montoEsperado });
    chk('cierra', 200, c20.status);
    const g20 = await a('GET', `/api/sales/${E2.numero}`);
    chk('GET dice caja cerrada', [false, 'caja cerrada'], [g20.json?.editable, g20.json?.motivoNoEditable]);
    // El empleado ya no tiene turno: igual el motivo de la venta va primero.
    const p20 = await a('PUT', `/api/sales/${E2.numero}`, {
      items: [it(V1, 1)], version: g20.json?.version, cobrar: { pagos: [{ paymentMethodId: efectivo.id, monto: 1000 }] },
    });
    chk('PUT 409 caja cerrada', [409, 'caja cerrada'], [p20.status, p20.json?.motivo]);
    chk('nada cambió', [[9, 0], [7, 0]], await estado());

    // ─────────────────────────────────────────────────────────────
    tit('21. EL DUEÑO: SIN TURNO, SIN ARQUEO');
    const d1 = guardar(await dueno('POST', '/api/sales', { tipo: 'venta', enEspera: true, locationId: L1.id, items: [it(V1, 2)] }));
    chk('en espera sin vendedor', [201, true, null], [d1.status, d1.json?.enEspera, d1.json?.employeeId]);
    chk('apartada', [[9, 2], [7, 0]], await estado());
    const d2 = await dueno('PUT', `/api/sales/${d1.json.numero}`, { items: [it(V1, 3)], version: d1.json.updatedAt });
    chk('edita sin turno', 200, d2.status);
    chk('apartada la diferencia', [[9, 3], [7, 0]], await estado());
    const d3 = await dueno('PUT', `/api/sales/${d1.json.numero}`, {
      items: [it(V1, 3)], version: d2.json?.version, cobrar: { pagos: [{ paymentMethodId: efectivo.id, monto: 3000 }] },
    });
    chk('la cobra', ['pagado', null], [d3.json?.estado, d3.json?.cobradoPorEmployeeId]);
    chk('salió del estante', [[6, 0], [7, 0]], await estado());
    const d4 = await dueno('PUT', `/api/sales/${d1.json.numero}`, {
      items: [it(V1, 1)], version: d3.json?.version, cobrar: { pagos: [{ paymentMethodId: efectivo.id, monto: 1000 }] },
    });
    chk('y la edita cobrada (no hay arqueo)', 200, d4.status);
    chk('el stock sigue cuadrado', [[8, 0], [7, 0]], await estado());

    // ─────────────────────────────────────────────────────────────
    // La prueba dispara más rápido que un cajero: sin la pausa la frena el limitador de ráfagas (60 cada 2 s).
    await new Promise((r) => setTimeout(r, 2500));
    tit('22. LISTADOS');
    const cot = guardar(await dueno('POST', '/api/sales', { tipo: 'cotizacion', locationId: L1.id, items: [it(V1, 1)] }));
    cotizacionId = cot.json?.id;
    chk('la cotización se crea (el back no se rompe)', 201, cot.status);
    chk('y no aparta nada', [[8, 0], [7, 0]], await estado());
    const w1 = guardar(await dueno('POST', '/api/sales', { tipo: 'venta', enEspera: true, locationId: L1.id, items: [it(V1, 1)] }));
    const w2 = guardar(await dueno('POST', '/api/sales', { tipo: 'venta', enEspera: true, locationId: L2.id, items: [it(V1, 1)] }));
    chk('dos en espera en locales distintos', [201, 201], [w1.status, w2.status]);

    const todas = await dueno('GET', '/api/sales?limit=100');
    chk('por defecto no hay cotizaciones', false, todas.json?.data?.some((v) => v.tipo === 'cotizacion'));
    const cots = await dueno('GET', '/api/sales?tipo=cotizacion&limit=100');
    chk('pidiéndolas, sí', true, cots.json?.data?.some((v) => v.id === cotizacionId));
    const esperaL1 = await dueno('GET', `/api/sales?enEspera=1&locationId=${L1.id}&limit=100`);
    chk('en espera de L1: sólo las de L1', [true, true, false],
      [esperaL1.json?.data?.every((v) => v.enEspera && v.locationId === L1.id),
        esperaL1.json?.data?.some((v) => v.id === w1.json.id), esperaL1.json?.data?.some((v) => v.id === w2.json.id)]);
    chk('cada fila dice si se edita y con qué versión',
      true, todas.json?.data?.every((v) => typeof v.editable === 'boolean' && 'motivoNoEditable' in v && v.version));
    const fila = (id) => todas.json?.data?.find((v) => v.id === id);
    chk('la cobrada con la caja cerrada figura no editable', 'caja cerrada', fila(E2.id)?.motivoNoEditable);
    chk('la anulada también', 'cancelada', fila(E1.id)?.motivoNoEditable);

    // ─────────────────────────────────────────────────────────────
    tit('23. LA FOTO DE LAS RESERVAS COINCIDE CON LO APARTADO');
    const enEspera = await Sale.findAll({ where: { businessId: negocio.id, enEspera: true, estado: 'pendiente', id: creadas } });
    const suma = {};
    for (const s of enEspera) for (const [id, n] of Object.entries(JSON.parse(s.reservaStock || '{}'))) suma[id] = (suma[id] || 0) + n;
    const apartado = async (v) => (await VariantStock.findAll({ where: { productVariantId: v.id } }))
      .reduce((s, f) => s + (Number(f.reservado) || 0), 0);
    chk('V1: lo apartado es la suma de las fotos', suma[V1.id] || 0, await apartado(V1));
    chk('V2: nada apartado', suma[V2.id] || 0, await apartado(V2));

    for (const w of [w1, w2]) await dueno('POST', `/api/sales/${w.json.numero}/anular`, { motivo: 'QA' });
    chk('anuladas las que quedaban, nada apartado', [0, 0], [await apartado(V1), await apartado(V2)]);
    // ─────────────────────────────────────────────────────────────
    tit('24. PENDIENTE CON EL STOCK YA DESCONTADO (COTIZACIÓN CONVERTIDA CON EL CÓDIGO VIEJO)');
    const antes24 = await est(V2);
    const l1 = guardar(await dueno('POST', '/api/sales', {
      tipo: 'venta', estado: 'pagado', locationId: L1.id, items: [it(V2, 2)], pagos: [{ paymentMethodId: efectivo.id, monto: 1000 }],
    }));
    await Sale.update({ estado: 'pendiente', saldoPendiente: 1000, totalCobrado: 0, medioPago: null, cobradoEn: null, cobradoPorEmployeeId: null }, { where: { id: l1.json.id } });
    await SalePayment.destroy({ where: { saleId: l1.json.id } });
    const gl = await dueno('GET', `/api/sales/${l1.json.numero}`);
    const pl = await dueno('PUT', `/api/sales/${l1.json.numero}`, { items: [it(V2, 2)], version: gl.json?.version, cobrar: null, enEspera: true });
    chk('200', 200, pl.status);
    chk('sigue pendiente, sin apartar: la mercadería ya salió', ['pendiente', false], [pl.json?.estado, pl.json?.enEspera]);
    chk('el stock sigue descontado: ni sube ni se aparta', [antes24[0] - 2, antes24[1]], await est(V2));
    chk('sigue marcada como descontada', true, (await Sale.findByPk(l1.json.id)).stockDescontado);
    const negativos = await VariantStock.count({
      where: { productVariantId: [V1.id, V2.id], stock: { [require('sequelize').Op.lt]: 0 } },
    });
    chk('ningún stock negativo', 0, negativos);
  } finally {
    tit('Limpieza');
    await L1.update({ abasteceOnline: abastecia });
    await negocio.update({ ventaSinStock: politica });
    const ids = [V1.id, V2.id, K.id];
    // Sólo lo que creó esta corrida, por id exacto.
    const sIds = (await SaleItem.findAll({ where: { productVariantId: ids }, attributes: ['saleId'] })).map((i) => i.saleId);
    const todas = [...new Set([...creadas, ...sIds])];
    await Invoice.destroy({ where: { id: facturas } });
    await SalePayment.destroy({ where: { saleId: todas } });
    await SaleItem.destroy({ where: { saleId: todas } });
    await Sale.destroy({ where: { id: todas } });
    await StockMovement.destroy({ where: { productVariantId: ids } });
    await VariantStock.destroy({ where: { productVariantId: ids } });
    await PackComponente.destroy({ where: { packVariantId: K.id } });
    await ProductVariant.destroy({ where: { id: ids } });
    await Product.destroy({ where: { id: [prod.id, prod2.id, prodPack.id] } });
    await CashMovement.destroy({ where: { cashShiftId: turnos } });
    await CashShift.destroy({ where: { id: turnos } });
    await Employee.destroy({ where: { id: [empA.id, empB.id] } });
    await PaymentMethod.destroy({ where: { id: [efectivo.id, transfer.id] } });
  }

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
