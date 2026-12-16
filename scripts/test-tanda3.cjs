/*
 * Tanda 3 del QA del POS (puntos 1 a 6): límites por persona, venta de $0, variantes dadas de baja,
 * packs redefinidos, doble apertura de caja y el "hoy" de Argentina.
 * Necesita la base descartable del runner (correr-qa.sh tanda3), nunca la real.
 */
const jwt = require('jsonwebtoken');
const L = require('./qa-flujo-pos-lib.cjs');
const { chk, nota, secc, it, EF } = L;
const { CashShift, Employee, Invoice, Product, SalePayment, SaleItem, Sale, StockMovement, PackComponente } = L.M;

const dormir = L.sleep;
const rapido = { rapido: true };

// Una sesión de verdad (cookie) para disparar ráfagas con una IP elegida (X-Forwarded-For).
async function login(email, ip) {
  const r = await fetch(`${L.API}/api/auth/employee-login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
    body: JSON.stringify({ email, password: 'QaPos2026!' }),
  });
  if (r.status !== 200) throw new Error(`login ${email}: ${r.status}`);
  return (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
}
// n pedidos a la vez; devuelve cuántos dieron 429.
async function rafaga(n, ip, headers = {}) {
  const rs = await Promise.all(Array.from({ length: n }, () => fetch(`${L.API}/api/cash/turno-actual`, {
    headers: { 'X-Forwarded-For': ip, ...headers },
  }).then((r) => r.status)));
  return rs.filter((s) => s === 429).length;
}

(async () => {
  const ctx = await L.setup('t3');
  const A = await L.empleado(ctx, 'A', ctx.L1, { caja: 0 });
  const efec = [EF(ctx)];
  const total0 = { total: 0 };

  // ─────────────────────────────────────────────────────────────
  secc('1. Límite de ráfagas por persona, con techo por IP');
  {
    const emps = [];
    for (let i = 0; i < 6; i++) {
      const e = await L.empleado(ctx, `R${i}`, ctx.L1, { caja: null });
      emps.push({ e, cookie: await login(e.emp.email, '10.31.0.1') });
    }
    await dormir(2300);
    const ipLocal = '10.31.1.1';
    const cuatro = await Promise.all(emps.slice(0, 4).map((x) => rafaga(50, ipLocal, { Cookie: x.cookie })));
    chk('4 cajeros de la misma IP, 50 pedidos cada uno en 2 s: ningún 429', 0, cuatro.reduce((a, b) => a + b, 0));

    await dormir(2300);
    chk('1 sesión con 80 pedidos en 2 s: aparece 429', true, (await rafaga(80, '10.31.1.2', { Cookie: emps[0].cookie })) > 0);

    await dormir(2300);
    chk('anónimo con 80 pedidos en 2 s desde una IP: aparece 429', true, (await rafaga(80, '10.31.1.3')) > 0);

    await dormir(2300);
    const seis = await Promise.all(emps.map((x) => rafaga(55, '10.31.1.4', { Cookie: x.cookie })));
    chk('6 sesiones x 55 desde una IP (330 > techo 300): aparece 429 por el techo', true, seis.reduce((a, b) => a + b, 0) > 0);

    // Un token con firma falsa y los mismos ids que una sesión real cuenta como IP: no le gasta el cupo a la persona real.
    await dormir(2300);
    const real = jwt.decode(emps[1].cookie.split('=').slice(1).join('='));
    const falso = jwt.sign({ type: 'employee', businessId: real.businessId, employeeId: real.employeeId, sid: real.sid }, 'otro-secreto-que-no-es-el-del-servidor-0123456789');
    await rafaga(50, '10.31.1.5', { Authorization: `Bearer ${falso}` });
    chk('token con firma falsa: no cuenta contra la persona real (50 pedidos reales después, 0 x 429)', 0,
      await rafaga(50, '10.31.1.6', { Cookie: emps[1].cookie }));
    await dormir(2300);
  }

  // ─────────────────────────────────────────────────────────────
  secc('2. Descuento del 100 % (total 0)');
  {
    const set = await L.mkSet(ctx, 'cero');
    const ini = await L.est3(set, ctx.L1);
    const ef0 = await L.efectivoVentas(A.api);

    const r = await A.api('POST', '/api/sales', L.cuerpoCobrar({ items: [it(set.V1, 1)], pagos: efec, ...total0, desc: { descuentoPct: 100 } }));
    chk('pagada al 100 % con pago monto 0: 201', 201, r.status); if (r.status !== 201) nota('cuerpo', r.txt);
    const db = await L.ventaDB(r.json?.numero);
    chk('total 0, cero SalePayment, medioPago "Sin cargo", pagada y con stock descontado', [0, [], 'Sin cargo', 'pagado', true],
      [db?.total, db?.pagos, db?.medioPago, db?.estado, db?.stockDescontado]);
    chk('stock descontado', [[4, 0], [5, 0], [5, 0]], await L.est3(set, ctx.L1));
    chk('el efectivo del turno no cambia', ef0, await L.efectivoVentas(A.api));

    const tk = await A.api('GET', `/api/sales/${r.json?.numero}/ticket`);
    chk('el ticket de la venta de $0: 200 PDF', [200, true], [tk.status, tk.txt.startsWith('%PDF')]);

    const inv = await A.api('POST', '/api/invoices', { saleId: r.json?.id });
    chk('facturar la venta de $0: 400', 400, inv.status); nota('mensaje', inv.json?.message);
    chk('no quedó factura', 0, await Invoice.count({ where: { saleId: r.json?.id } }));

    const an = await A.api('POST', `/api/sales/${r.json?.numero}/anular`, { motivo: 'QA tanda 3' });
    chk('anular la venta de $0: 200', 200, an.status); if (an.status !== 200) nota('cuerpo', an.txt);
    chk('anular devuelve el stock', ini, await L.est3(set, ctx.L1));

    // Espera al 100 %, después /cobrar con monto 0.
    const e = await A.api('POST', '/api/sales', L.cuerpoEspera({ items: [it(set.V1, 1)], desc: { descuentoPct: 100 } }));
    chk('espera al 100 %: 201', 201, e.status);
    const c = await A.api('POST', `/api/sales/${e.json?.numero}/cobrar`, { pagos: [{ paymentMethodId: ctx.ef.id, nombre: 'Efectivo', monto: 0 }] });
    chk('/cobrar con monto 0: 200', 200, c.status); if (c.status !== 200) nota('cuerpo', c.txt);
    chk('quedó pagada, total 0', ['pagado', 0], [(await L.ventaDB(e.json?.numero))?.estado, (await L.ventaDB(e.json?.numero))?.total]);

    // descuentoMonto igual al subtotal.
    const m = await A.api('POST', '/api/sales', L.cuerpoCobrar({ items: [it(set.V1, 1)], pagos: efec, ...total0, desc: { descuentoMonto: 1000 } }));
    chk('descuentoMonto igual al subtotal: 201', 201, m.status); if (m.status !== 201) nota('cuerpo', m.txt);

    // Un pago mayor a 0 sobre una venta de $0.
    const p = await A.api('POST', '/api/sales', { ...L.cuerpoCobrar({ items: [it(set.V1, 1)], pagos: efec, total: 1000, desc: { descuentoPct: 100 } }) });
    chk('venta de $0 con un pago de 1000: 400', 400, p.status); nota('mensaje', p.json?.message);
    const p2 = await A.api('POST', '/api/sales', { ...L.cuerpoCobrar({ items: [it(set.V1, 1)], pagos: efec, total: 50, desc: { descuentoPct: 100 } }) });
    chk('venta de $0 con un pago de 50: 400', 400, p2.status);

    // Fiada al 100 %.
    const cli = await L.M.Client.create({ businessId: ctx.negocio.id, nombre: 'QA tanda3', apellido: 'Fiado', cuentaHabilitada: true, limiteCredito: 100000 });
    const f = await A.api('POST', '/api/sales', { tipo: 'venta', fecha: L.hoy(), condicionPago: 'cuenta_corriente', clientId: cli.id, items: [it(set.V1, 1)], descuentoPct: 100 });
    chk('fiada al 100 %: 201, queda pagada sin cargo y como contado (no hay deuda)', [201, 'pagado', 'contado', 0], [f.status, f.json?.estado, f.json?.condicionPago, Number(f.json?.total)]);
    if (f.status !== 201) nota('cuerpo', f.txt);
    chk('y no le anota nada a la cuenta corriente del cliente', 0, await L.M.CreditMovement?.count?.({ where: { clientId: cli.id } }) ?? 0);
    await L.inv(ctx, set, 'tanda3-cero');
  }

  // ─────────────────────────────────────────────────────────────
  secc('3. Variante dada de baja (y producto inactivo): no se agrega a una venta; la que ya estaba se puede cobrar');
  {
    const set = await L.mkSet(ctx, 'baja');
    const ini = await L.est3(set, ctx.L1);
    const r = await A.api('POST', '/api/sales', L.cuerpoCobrar({ items: [it(set.V1, 1)], pagos: efec, total: 1000 }));
    chk('venta con la variante vigente: 201', 201, r.status);
    await set.V1.update({ activo: false });
    const n = await A.api('POST', '/api/sales', L.cuerpoCobrar({ items: [it(set.V1, 1)], pagos: efec, total: 1000 }));
    chk('venta nueva con la variante dada de baja: 409 VARIANTE_DE_BAJA', [409, 'VARIANTE_DE_BAJA'], [n.status, n.json?.codigo]);
    chk('no se descontó nada de más', [[4, 0], [5, 0], [5, 0]], await L.est3(set, ctx.L1));
    // scan/lote la sigue devolviendo (retomar una espera la necesita) pero marcada.
    const lote = await A.api('POST', '/api/products/scan/lote', { ids: [set.V1.id, set.V2.id], locationId: ctx.L1.id });
    const fila = (id) => (lote.json?.data || []).find((x) => x.id === id);
    chk('scan/lote marca la dada de baja y no marca la vigente', [true, undefined], [fila(set.V1.id)?.dadaDeBaja, fila(set.V2.id)?.dadaDeBaja]);

    // La que ya estaba en la venta se puede seguir editando y cobrando (con aviso).
    const g = await L.retomar(A.api, r.json?.numero);
    const p = await A.api('PUT', `/api/sales/${r.json?.numero}`, L.cuerpoGuardar({ version: g.json.version, items: [it(set.V1, 2)], modo: 'cobrar', pagos: efec, total: 2000 }));
    chk('PUT que conserva la prenda que ya tenía: 200 con aviso', [200, true], [p.status, (p.json?.avisosStock || []).some((a) => /dada de baja/.test(a))]);
    if (p.status !== 200) nota('cuerpo', p.txt);
    chk('stock tras editar', [[3, 0], [5, 0], [5, 0]], await L.est3(set, ctx.L1));

    // En una venta que no la tenía, agregarla se rechaza.
    const r3 = await A.api('POST', '/api/sales', L.cuerpoCobrar({ items: [it(set.V2, 1)], pagos: efec, total: 500 }));
    const g3 = await L.retomar(A.api, r3.json?.numero);
    const p3 = await A.api('PUT', `/api/sales/${r3.json?.numero}`, L.cuerpoGuardar({ version: g3.json.version, items: [it(set.V1, 1)], modo: 'cobrar', pagos: efec, total: 1000 }));
    chk('PUT que agrega la dada de baja: 409', [409, 'VARIANTE_DE_BAJA'], [p3.status, p3.json?.codigo]); if (p3.status !== 409) nota('cuerpo', p3.txt);
    const an = await A.api('POST', `/api/sales/${r.json?.numero}/anular`, { motivo: 'QA tanda 3' });
    await A.api('POST', `/api/sales/${r3.json?.numero}/anular`, { motivo: 'QA tanda 3' });
    chk('anular: 200 y vuelve todo', [200, ini], [an.status, await L.est3(set, ctx.L1)]);

    // Producto inactivo, variante activa.
    await set.V1.update({ activo: true });
    await Product.update({ activo: false }, { where: { id: set.V1.productId } });
    const r2 = await A.api('POST', '/api/sales', L.cuerpoCobrar({ items: [it(set.V1, 1)], pagos: efec, total: 1000 }));
    chk('producto inactivo: 409 VARIANTE_DE_BAJA', [409, 'VARIANTE_DE_BAJA'], [r2.status, r2.json?.codigo]);
    await L.inv(ctx, set, 'tanda3-baja');
  }

  // ─────────────────────────────────────────────────────────────
  secc('4. Packs redefinidos: se devuelve lo que salió de verdad');
  {
    const redefinir = (set) => L.packs.definirComponentes(set.K.id, ctx.negocio.id, [{ componenteVariantId: set.V3.id, cantidad: 1 }]);

    // a) cobrada; K = V3; anular.
    let set = await L.mkSet(ctx, 'packa');
    let ini = await L.est3(set, ctx.L1);
    let r = await A.api('POST', '/api/sales', L.cuerpoCobrar({ items: [it(set.K, 2)], pagos: efec, total: 4400 }));
    chk('a) K x2 cobrada: 201', 201, r.status);
    chk('a) salió V1 x4, V2 x2', [[1, 0], [3, 0], [5, 0]], await L.est3(set, ctx.L1));
    await redefinir(set);
    let an = await A.api('POST', `/api/sales/${r.json?.numero}/anular`, { motivo: 'QA tanda 3' });
    chk('a) anular: 200', 200, an.status); if (an.status !== 200) nota('cuerpo', an.txt);
    chk('a) V1 y V2 vuelven, V3 no se mueve', ini, await L.est3(set, ctx.L1));
    chk('a) movimiento de V3: ninguno', 0, await StockMovement.count({ where: { productVariantId: set.V3.id, tipo: 'egreso' } }));
    await L.inv(ctx, set, 'tanda3-a');

    // b) cobrada; K = V3; editar la venta sin K.
    set = await L.mkSet(ctx, 'packb');
    ini = await L.est3(set, ctx.L1);
    r = await A.api('POST', '/api/sales', L.cuerpoCobrar({ items: [it(set.K, 1)], pagos: efec, total: 2200 }));
    await redefinir(set);
    const g = await L.retomar(A.api, r.json?.numero);
    const p = await A.api('PUT', `/api/sales/${r.json?.numero}`, L.cuerpoGuardar({ version: g.json.version, items: [it(set.V1, 1)], modo: 'cobrar', pagos: efec, total: 1000 }));
    chk('b) editar sin K: 200', 200, p.status); if (p.status !== 200) nota('cuerpo', p.txt);
    chk('b) queda sólo V1 x1 afuera: V2 vuelve, V3 intacta', [[4, 0], [5, 0], [5, 0]], await L.est3(set, ctx.L1));
    an = await A.api('POST', `/api/sales/${r.json?.numero}/anular`, { motivo: 'QA tanda 3' });
    chk('b) anular: 200 y todo vuelve', [200, ini], [an.status, await L.est3(set, ctx.L1)]);
    await L.inv(ctx, set, 'tanda3-b');

    // c) K vaciado después de vender: anular da 200 y repone.
    set = await L.mkSet(ctx, 'packc');
    ini = await L.est3(set, ctx.L1);
    r = await A.api('POST', '/api/sales', L.cuerpoCobrar({ items: [it(set.K, 1)], pagos: efec, total: 2200 }));
    await PackComponente.destroy({ where: { packVariantId: set.K.id } });
    an = await A.api('POST', `/api/sales/${r.json?.numero}/anular`, { motivo: 'QA tanda 3' });
    chk('c) K vaciado: anular 200', 200, an.status); if (an.status !== 200) nota('cuerpo', an.txt);
    chk('c) repone lo que salió', ini, await L.est3(set, ctx.L1));
    await L.inv(ctx, set, 'tanda3-c');

    // d) venta sin libro (movimientos borrados por id exacto): repone con la expansión de siempre.
    set = await L.mkSet(ctx, 'packd');
    ini = await L.est3(set, ctx.L1);
    r = await A.api('POST', '/api/sales', L.cuerpoCobrar({ items: [it(set.K, 1)], pagos: efec, total: 2200 }));
    const itemIds = (await SaleItem.findAll({ where: { saleId: r.json?.id }, attributes: ['id'] })).map((x) => x.id);
    const movIds = (await StockMovement.findAll({ where: { saleItemId: itemIds, tipo: 'egreso' }, attributes: ['id'] })).map((x) => x.id);
    chk('d) la venta tenía 2 egresos en el libro (V1 y V2)', 2, movIds.length);
    await StockMovement.destroy({ where: { id: movIds } });
    an = await A.api('POST', `/api/sales/${r.json?.numero}/anular`, { motivo: 'QA tanda 3' });
    chk('d) sin libro: anular 200', 200, an.status); if (an.status !== 200) nota('cuerpo', an.txt);
    chk('d) sin libro: repone con la expansión (el stock ya estaba descontado)', ini, await L.est3(set, ctx.L1));
  }

  // ─────────────────────────────────────────────────────────────
  secc('5. Doble apertura de caja');
  {
    const emps = [];
    for (let i = 0; i < 6; i++) emps.push(await L.empleado(ctx, `C${i}`, ctx.L1, { caja: null }));
    const res = await Promise.all(emps.map((e) => Promise.all([
      e.api('POST', '/api/cash/abrir', { montoInicial: 0 }, rapido), e.api('POST', '/api/cash/abrir', { montoInicial: 0 }, rapido),
    ])));
    for (const [i, par] of res.entries()) {
      chk(`empleado ${i}: un 201 y un 409`, [201, 409], par.map((r) => r.status).sort());
      chk(`empleado ${i}: un solo turno abierto`, 1, await CashShift.count({ where: { employeeId: emps[i].emp.id, estado: 'abierto' } }));
    }
    const dos = res[0].find((r) => r.status === 409);
    chk('el 409 trae el turno pendiente', true, Boolean(dos?.json?.detalles?.turnoPendiente || dos?.json?.turnoPendiente));
  }

  // ─────────────────────────────────────────────────────────────
  secc('6. El "hoy" es el de Argentina (a las 22:30 del 15, no el 16)');
  {
    const Real = Date;
    const FIJO = Real.parse('2026-12-16T01:30:00Z'); // 22:30 del 15/12 en Argentina
    class Falso extends Real {
      constructor(...a) { if (a.length === 0) super(FIJO); else super(...a); }
      static now() { return FIJO; }
    }
    const conFecha = async (fn) => { global.Date = Falso; try { return await fn(); } finally { global.Date = Real; } };
    const llamar = async (ctrl, query) => {
      let salida; let falla;
      await ctrl({ auth: { businessId: ctx.negocio.id, type: 'business' }, query }, { json: (x) => { salida = x; }, status() { return this; } }, (e) => { falla = e; });
      if (falla) throw falla;
      return salida;
    };

    const metricas = require('../src/controllers/metricsController');
    const panel = await conFecha(() => llamar(metricas.panel, {}));
    chk('panel sin parámetros: periodo.hasta 2026-12-15', '2026-12-15', panel?.periodo?.hasta);
    chk('panel sin parámetros: periodo.desde 2025-12-15', '2025-12-15', panel?.periodo?.desde);

    const sequelize = require('../src/config/database');
    const original = sequelize.query.bind(sequelize);
    const vistos = [];
    sequelize.query = (sql, opts) => { if (opts?.replacements?.desde) vistos.push(opts.replacements.desde); return original(sql, opts); };
    try {
      const { getDashboard } = require('../src/controllers/otherControllers');
      await conFecha(() => llamar(getDashboard, { rangeDays: '30' }));
    } finally { sequelize.query = original; }
    chk('dashboard rangeDays=30: desde 2026-11-15', true, vistos.length > 0 && vistos.every((d) => d === '2026-11-15'));

    const { getIngresosDelDia } = require('../src/controllers/productController');
    const buscar = StockMovement.findAll;
    let where;
    StockMovement.findAll = async (o) => { where = o.where; return []; };
    try { await conFecha(() => llamar(getIngresosDelDia, {})); } finally { StockMovement.findAll = buscar; }
    const { Op } = L;
    chk('ingresos del día sin fecha: del 15/12 03:00Z al 16/12 02:59:59Z', ['2026-12-15T03:00:00.000Z', '2026-12-16T02:59:59.999Z'],
      [where?.fechaMovimiento?.[Op.gte]?.toISOString(), where?.fechaMovimiento?.[Op.lte]?.toISOString()]);
  }

  chk('retiros con una fecha imposible: 400 y no 500', 400, (await ctx.dueno('GET', '/api/cash/retiros?hasta=9999-99-99')).status);
  chk('libro de stock con una fecha imposible: 400', 400, (await ctx.dueno('GET', '/api/stock/movimientos?desde=0000-00-00')).status);
  // Un filtro vacío es un filtro que falta: antes tiraba TypeError (500).
  chk('retiros con desde= vacío y hasta con valor: 200', 200, (await ctx.dueno('GET', '/api/cash/retiros?desde=&hasta=2026-12-01')).status);
  chk('retiros con desde con valor y hasta= vacío: 200', 200, (await ctx.dueno('GET', '/api/cash/retiros?desde=2026-12-01&hasta=')).status);
  chk('libro de stock con desde= vacío y hasta con valor: 200', 200, (await ctx.dueno('GET', '/api/stock/movimientos?desde=&hasta=2026-12-01')).status);
  chk('libro de stock con desde con valor y hasta= vacío: 200', 200, (await ctx.dueno('GET', '/api/stock/movimientos?desde=2026-12-01&hasta=')).status);
  chk('libro de stock con los dos vacíos: 200', 200, (await ctx.dueno('GET', '/api/stock/movimientos?desde=&hasta=')).status);

  L.resumen();
  process.exit(L.fallas.length ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
