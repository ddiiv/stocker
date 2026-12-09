/*
 * Tanda 1 del POS: ventas, cobros y ediciones que llegan a la vez.
 *
 * Cada sección es un ítem del QA y lo prueba con su caso concurrente real
 * (pedidos simultáneos con Promise.all, o una transacción abierta por el propio
 * test que frena a la venta a mitad de camino, que es lo único determinista):
 *
 *   1. El pool no se traba con más cajas que conexiones.
 *   2. Idempotencia: un reintento con la misma clave no duplica.
 *   3. Cerrar la caja mientras se vende, se deja en espera o se cobra.
 *   4. Una venta anulada no se reabre con PATCH /estado.
 *   5. Un empleado de otro local no cobra, anula ni cambia el estado.
 *   6. Los abrazos mortales (40P01) no terminan en 500.
 *   7. Dejar en espera contra un pedido online sobre la última unidad.
 *
 * Es independiente (no importa qa-concurrencia-lib: esa aborta si la base no es
 * stocker_tmp_ y la CI usa otra) y no carga dotenv: sin DATABASE_URL no corre,
 * para no tocar nunca la base del .env.
 *
 * Uso:  PUERTO=3992 bash <runner>/correr-qa.sh ventas-concurrencia
 */
if (!process.env.DATABASE_URL) {
  console.error('ABORTA: falta DATABASE_URL (usar el runner de base descartable o la CI).');
  process.exit(2);
}

const bcrypt = require('bcryptjs');
const API = process.env.API || 'http://localhost:3000';
const sequelize = require('../src/config/database');
const {
  Business, BusinessLocation, Product, ProductVariant, VariantStock, PaymentMethod, Employee, Role,
  Sale, SaleItem, SalePayment, StockMovement, CashShift, CashMovement, Client, ClientAccountEntry,
  Subscription, Plan,
} = require('../src/models');
const stock = require('../src/services/stockService');
const { errorHandler } = require('../src/middleware/errorHandler');

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; }
  else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const it = (v, cantidad = 1) => ({ productVariantId: v.id, cantidad });
const resumen = (r) => `${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`;

// Una caja = una sesión con su propia IP (trust proxy=1): los frenos por IP no tapan lo que se prueba.
function sesion(ip) {
  let cookie = '';
  return async (m, ruta, cuerpo) => {
    const r = await fetch(`${API}${ruta}`, {
      method: m,
      headers: { 'Content-Type': 'application/json', ...(ip ? { 'X-Forwarded-For': ip } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    const set = r.headers.getSetCookie?.() || [];
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
    let json = null; try { json = JSON.parse(await r.text()); } catch { /* no json */ }
    return { status: r.status, json };
  };
}

// Una clave de operación válida (16 a 64 letras, números o guiones), distinta cada vez.
let nClave = 0;
const clave = () => `qa-vc-${Date.now().toString(36)}-${(nClave++).toString(36)}-0123456789`;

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
  const politica = negocio.ventaSinStock;
  await negocio.update({ ventaSinStock: 'permitir' });
  const sub = await Subscription.findOne({ where: { businessId: negocio.id } });
  const planOriginal = sub?.planId;
  const enterprise = await Plan.findOne({ where: { codigo: 'enterprise' } });

  const rol = await Role.findOne({ where: { businessId: negocio.id, nombre: 'Administrador' } })
    || await Role.findOne({ where: { businessId: negocio.id } });
  const pass = 'QaVentasConc2026!';
  const hash = await bcrypt.hash(pass, 8);
  const efectivo = await PaymentMethod.create({
    businessId: negocio.id, nombre: 'QA VC Efectivo', tipo: 'efectivo', esEfectivo: true, ajustePct: 0, activo: true,
  });
  // Precio único (minorista = mayorista): esto prueba concurrencia, no la regla mayorista.
  const prod = await Product.create({
    businessId: negocio.id, sku: 'QA-VC', skuAgrupador: 'QA-VC', titulo: 'QA ventas concurrencia',
    precioMinorista: 100, precioMayorista: 100, costo: 40, activo: true,
  });

  const empleados = [];
  const variantesCreadas = [];
  const clientes = [];
  let nCaja = 0;
  let nVar = 0;

  // Una caja con su turno abierto, en el local dado.
  const nuevaCaja = async (loc) => {
    const n = ++nCaja;
    const email = `qa.vc.${n}@stocker.test`;
    const emp = await Employee.create({
      businessId: negocio.id, roleId: rol.id, locationId: loc.id, dni: `9966${String(n).padStart(4, '0')}`,
      nombre: 'QA', apellido: `VentasConc${n}`, email, passwordHash: hash, activo: true,
    });
    empleados.push(emp.id);
    const api = sesion(`10.66.${Math.floor(n / 250)}.${(n % 250) + 1}`);
    const l = await api('POST', '/api/auth/employee-login', { email, password: pass });
    if (l.status !== 200) throw new Error(`login ${email}: ${resumen(l)}`);
    const a = await api('POST', '/api/cash/abrir', { montoInicial: 0 });
    if (a.status !== 201) throw new Error(`abrir ${email}: ${resumen(a)}`);
    return { emp, api, loc };
  };

  // n variantes con `st` unidades en el local dado.
  const variantes = async (n, st = 100, loc = L1) => {
    const vars = [];
    for (let i = 0; i < n; i++) {
      const v = await ProductVariant.create({
        productId: prod.id, businessId: negocio.id, sku: `QA-VC-${++nVar}`,
        variante1Nombre: 'Talle', variante1Valor: `T${nVar}`, stock: 0, stockMinimo: 0, activo: true,
      });
      variantesCreadas.push(v.id);
      await stock.mover({ variantId: v.id, businessId: negocio.id, locationId: loc.id, delta: st, tipo: 'ingreso', motivo: 'QA ventas concurrencia' });
      vars.push(v);
    }
    return vars;
  };

  const est = async (v, loc = L1) => {
    const f = await VariantStock.findOne({ where: { productVariantId: v.id, locationId: loc.id } });
    return [Number(f?.stock) || 0, Number(f?.reservado) || 0];
  };
  const pagada = (items, extra = {}) => ({
    tipo: 'venta', estado: 'pagado', items,
    pagos: [{ paymentMethodId: efectivo.id, monto: items.reduce((s, i) => s + i.cantidad, 0) * 100 }], ...extra,
  });
  const espera = (items, extra = {}) => ({ tipo: 'venta', enEspera: true, items, ...extra });
  const pagos = (n) => [{ paymentMethodId: efectivo.id, monto: n * 100 }];
  const efectivoVentas = async (caja) => (await caja.api('GET', '/api/cash/turno-actual')).json?.desglose?.efectivoVentas;
  const deadlocks = async () => {
    await dormir(1500); // las estadísticas de Postgres se publican con un pequeño retraso
    const [r] = await sequelize.query('SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()');
    return r[0].n;
  };
  // Una transacción del test que traba la variante igual que una venta (NO KEY UPDATE): la venta que la necesita queda frenada a mitad de camino.
  const trabarVariante = async (v) => {
    const tv = await sequelize.transaction();
    await ProductVariant.findByPk(v.id, { transaction: tv, lock: tv.LOCK.NO_KEY_UPDATE });
    return tv;
  };

  try {
    // ───────────────────────────────────────────────────────────────
    tit('0. EL ÍNDICE DE LA CLAVE EXISTE');
    const [ind] = await sequelize.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_sales_biz_clave'");
    chk('índice único parcial sobre (businessId, claveOperacion)', true,
      /UNIQUE/i.test(ind[0]?.indexdef || '') && /claveOperacion/.test(ind[0]?.indexdef || '') && /IS NOT NULL/i.test(ind[0]?.indexdef || ''));

    // ───────────────────────────────────────────────────────────────
    tit('1. POOL: MÁS CAJAS QUE CONEXIONES, TODO 2xx RÁPIDO');
    {
      const N = 12; // el pool es de 10: con lecturas fuera de la transacción, 10 pedidos se esperaban entre sí 30 s
      const cajas = [];
      for (let i = 0; i < N; i++) cajas.push(await nuevaCaja(L1));
      const V = await variantes(3, 500);

      let t0 = Date.now();
      const r1 = await Promise.all(cajas.map((c, i) => c.api('POST', '/api/sales', pagada([it(V[i % 3])]))));
      chk('12 ventas pagadas a la vez: todas 201', Array(N).fill(201), r1.map((r) => r.status));
      chk('en menos de 5 s', true, Date.now() - t0 < 5000);

      const esperas = [];
      for (const c of cajas) esperas.push(await c.api('POST', '/api/sales', espera([it(V[0])])));
      chk('12 esperas entran', Array(N).fill(201), esperas.map((r) => r.status));
      t0 = Date.now();
      const r2 = await Promise.all(cajas.map((c, i) => c.api('POST', `/api/sales/${esperas[i].json.numero}/cobrar`, { pagos: pagos(1) })));
      chk('12 cobros a la vez: todos 200', Array(N).fill(200), r2.map((r) => r.status));
      chk('en menos de 5 s', true, Date.now() - t0 < 5000);

      const esperas2 = [];
      for (const c of cajas) esperas2.push(await c.api('POST', '/api/sales', espera([it(V[1])])));
      t0 = Date.now();
      const r3 = await Promise.all(cajas.map((c, i) => c.api('PUT', `/api/sales/${esperas2[i].json.numero}`, {
        items: [it(V[1])], version: esperas2[i].json.updatedAt, cobrar: { pagos: pagos(1) },
      })));
      chk('12 ediciones que cobran a la vez: todas 200', Array(N).fill(200), r3.map((r) => r.status));
      chk('en menos de 5 s', true, Date.now() - t0 < 5000);

      // Fiadas: además del turno y los pagos, el plan se mira antes de abrir la transacción.
      if (sub && enterprise) await sub.update({ planId: enterprise.id });
      const cli = await Client.create({ businessId: negocio.id, nombre: 'QA', apellido: 'Fiada VC', cuentaHabilitada: true, limiteCredito: 9999999 });
      clientes.push(cli.id);
      t0 = Date.now();
      const r4 = await Promise.all(cajas.slice(0, 10).map((c, i) => c.api('POST', '/api/sales', {
        tipo: 'venta', condicionPago: 'cuenta_corriente', clientId: cli.id, items: [it(V[2])],
      })));
      chk('10 fiadas a la vez: todas 201', Array(10).fill(201), r4.map((r) => r.status));
      chk('en menos de 5 s', true, Date.now() - t0 < 5000);
      chk('el cliente debe las diez', 1000, Number((await Client.findByPk(cli.id)).saldoCuenta));
    }

    // ───────────────────────────────────────────────────────────────
    tit('2. IDEMPOTENCIA');
    {
      const c = await nuevaCaja(L1);
      const [v] = await variantes(1, 50);
      const cuenta = (k) => Sale.count({ where: { businessId: negocio.id, claveOperacion: { [require('sequelize').Op.endsWith]: k } } });

      const k1 = clave();
      const a1 = await c.api('POST', '/api/sales', pagada([it(v)], { claveOperacion: k1 }));
      const a2 = await c.api('POST', '/api/sales', pagada([it(v)], { claveOperacion: k1 }));
      chk('el primero es 201 y el reintento 200', [201, 200], [a1.status, a2.status]);
      chk('misma venta', [a1.json?.id, a1.json?.numero], [a2.json?.id, a2.json?.numero]);
      chk('el reintento dice que es repetida y el alta no', [true, undefined], [a2.json?.repetida, a1.json?.repetida]);
      chk('el reintento trae los ítems y el empleado', [1, c.emp.id], [a2.json?.items?.length, a2.json?.empleado?.id]);
      chk('una sola venta con esa clave', 1, await cuenta(k1));
      chk('un solo pago', 1, await SalePayment.count({ where: { saleId: a1.json.id } }));
      chk('el stock se descontó una sola vez', [49, 0], await est(v));
      chk('la caja cuenta el efectivo una sola vez', 100, await efectivoVentas(c));

      // Superpuestos a la fuerza: el test frena la variante y suelta los dos pedidos a la vez.
      const k2 = clave();
      const tv = await trabarVariante(v);
      const pa = c.api('POST', '/api/sales', pagada([it(v)], { claveOperacion: k2 }));
      const pb = c.api('POST', '/api/sales', pagada([it(v)], { claveOperacion: k2 }));
      await dormir(700);
      await tv.commit();
      const [sa, sb] = await Promise.all([pa, pb]);
      chk('dos pedidos superpuestos con la misma clave: un 201 y un 200', [200, 201], [sa.status, sb.status].sort());
      chk('los dos hablan de la misma venta', sa.json?.numero, sb.json?.numero);
      chk('una sola venta con esa clave', 1, await cuenta(k2));
      chk('stock bajó una sola vez más', [48, 0], await est(v));
      chk('un solo pago', 1, await SalePayment.count({ where: { saleId: sa.json.id } }));

      // PUT: el reintento no se aplica dos veces.
      const e = await c.api('POST', '/api/sales', espera([it(v)]));
      const kp = clave();
      const cuerpoPut = { items: [it(v, 2)], version: e.json.updatedAt, claveOperacion: kp };
      const p1 = await c.api('PUT', `/api/sales/${e.json.numero}`, cuerpoPut);
      const p2 = await c.api('PUT', `/api/sales/${e.json.numero}`, cuerpoPut);
      chk('PUT: 200 y el reintento 200', [200, 200], [p1.status, p2.status]);
      chk('PUT: el reintento es repetida', [undefined, true], [p1.json?.repetida, p2.json?.repetida]);
      chk('PUT: vecesEditada sube una sola vez', [1, 1], [p1.json?.vecesEditada, p2.json?.vecesEditada]);
      chk('PUT: lo apartado no se duplicó', [48, 2], await est(v));
      const p3 = await c.api('PUT', `/api/sales/${e.json.numero}`, { ...cuerpoPut, claveOperacion: clave() });
      chk('PUT con otra clave y la versión vieja sigue siendo 409', [409, 'VENTA_CAMBIO'], [p3.status, p3.json?.codigo]);

      // Cobrar: el reintento no cobra dos veces.
      const kc = clave();
      const cob1 = await c.api('POST', `/api/sales/${e.json.numero}/cobrar`, { pagos: pagos(2), claveOperacion: kc });
      const cob2 = await c.api('POST', `/api/sales/${e.json.numero}/cobrar`, { pagos: pagos(2), claveOperacion: kc });
      chk('cobrar: 200 y el reintento 200', [200, 200], [cob1.status, cob2.status]);
      chk('cobrar: el reintento es repetida y está pagada', [true, 'pagado'], [cob2.json?.repetida, cob2.json?.estado]);
      chk('cobrar: un solo juego de pagos', 1, await SalePayment.count({ where: { saleId: e.json.id } }));
      chk('cobrar: salió del estante una sola vez', [46, 0], await est(v));
      const cob3 = await c.api('POST', `/api/sales/${e.json.numero}/cobrar`, { pagos: pagos(2), claveOperacion: clave() });
      chk('cobrar con otra clave sigue diciendo que ya está cobrada', 409, cob3.status);

      // El PUT pisa la clave del último cambio, no la del alta: el reintento tardío del POST sigue encontrando la venta.
      const kalta = clave();
      const al = await c.api('POST', '/api/sales', espera([it(v)], { claveOperacion: kalta }));
      const pu = await c.api('PUT', `/api/sales/${al.json.numero}`, { items: [it(v, 2)], version: al.json.updatedAt, claveOperacion: clave() });
      const tarde = await c.api('POST', '/api/sales', espera([it(v)], { claveOperacion: kalta }));
      chk('POST, PUT con otra clave, y el reintento tardío del POST: 201, 200, 200', [201, 200, 200], [al.status, pu.status, tarde.status]);
      chk('el reintento tardío es la misma venta y no hay duplicado', [al.json.id, 1], [tarde.json?.id, await cuenta(kalta)]);

      // Claves inválidas: 400 y no se crea nada.
      const antes = await Sale.count({ where: { employeeId: c.emp.id } });
      const malas = ['abc', 'a'.repeat(65), 'una clave con espacios y simbolos!!'];
      for (const m of malas) {
        const r = await c.api('POST', '/api/sales', pagada([it(v)], { claveOperacion: m }));
        chk(`POST con la clave "${m.slice(0, 12)}…": 400`, 400, r.status);
      }
      chk('PUT con clave inválida: 400', 400, (await c.api('PUT', `/api/sales/${al.json.numero}`, { items: [it(v)], version: pu.json?.version, claveOperacion: 'abc' })).status);
      chk('cobrar con clave inválida: 400', 400, (await c.api('POST', `/api/sales/${al.json.numero}/cobrar`, { pagos: pagos(2), claveOperacion: 'abc' })).status);
      chk('no se creó ninguna venta', antes, await Sale.count({ where: { employeeId: c.emp.id } }));

      // Sin clave todo sigue como siempre (puente mayorista, scripts).
      const s1 = await c.api('POST', '/api/sales', pagada([it(v)]));
      const s2 = await c.api('POST', '/api/sales', pagada([it(v)]));
      chk('sin clave: dos ventas distintas', [201, 201, true], [s1.status, s2.status, s1.json?.numero !== s2.json?.numero]);
    }

    // ───────────────────────────────────────────────────────────────
    tit('3. CERRAR LA CAJA MIENTRAS SE VENDE, SE DEJA EN ESPERA O SE COBRA');
    {
      // (a) El cierre le gana a la venta: la venta no encuentra turno abierto y da 409, sin dejar nada.
      const c = await nuevaCaja(L1);
      const [v] = await variantes(1, 50);
      const tt = await sequelize.transaction();
      const turno = await CashShift.findOne({ where: { employeeId: c.emp.id, estado: 'abierto' }, transaction: tt, lock: tt.LOCK.UPDATE });
      let respondio = false;
      const pVenta = c.api('POST', '/api/sales', pagada([it(v)])).then((r) => { respondio = true; return r; });
      await dormir(300);
      chk('(a) la venta espera el turno mientras el cierre lo tiene', false, respondio);
      await turno.update({ estado: 'cerrado', cerradoEn: new Date() }, { transaction: tt });
      await tt.commit();
      const ra = await pVenta;
      chk('(a) la venta da 409 "turno de caja"', [409, true], [ra.status, /turno de caja/.test(ra.json?.message || '')]);
      chk('(a) no quedó ninguna venta ni se tocó el stock', [0, [50, 0]], [await Sale.count({ where: { employeeId: c.emp.id } }), await est(v)]);

      // (b) La venta va primero: el cierre espera a que termine y la cuenta.
      const cb = await nuevaCaja(L1);
      const [vb] = await variantes(1, 50);
      let tv = await trabarVariante(vb);
      const pVb = cb.api('POST', '/api/sales', pagada([it(vb)]));
      await dormir(500);
      let cerro = false;
      const pCb = cb.api('POST', '/api/cash/cerrar', { montoDeclarado: 0 }).then((r) => { cerro = true; return r; });
      await dormir(500);
      chk('(b) el cierre espera a la venta que está en curso', false, cerro);
      await tv.commit();
      const [rvb, rcb] = await Promise.all([pVb, pCb]);
      chk('(b) la venta da 201 y el cierre 200', [201, 200], [rvb.status, rcb.status]);
      chk('(b) el cierre cuenta la venta', 100, Number(rcb.json?.desglose?.efectivoVentas));

      // (c) Dejar en espera: el cierre espera y después ve la espera viva.
      const cc = await nuevaCaja(L1);
      const [vc] = await variantes(1, 50);
      tv = await trabarVariante(vc);
      const pVc = cc.api('POST', '/api/sales', espera([it(vc)]));
      await dormir(500);
      cerro = false;
      const pCc = cc.api('POST', '/api/cash/cerrar', { montoDeclarado: 0 }).then((r) => { cerro = true; return r; });
      await dormir(500);
      chk('(c) el cierre espera a la espera que se está armando', false, cerro);
      await tv.commit();
      const [rvc, rcc] = await Promise.all([pVc, pCc]);
      chk('(c) la espera da 201 y el cierre 409 TURNO_CON_VENTAS_EN_ESPERA', [201, 409, 'TURNO_CON_VENTAS_EN_ESPERA'], [rvc.status, rcc.status, rcc.json?.codigo]);

      // (d) Cobrar una espera: igual.
      const cd = await nuevaCaja(L1);
      const [vd] = await variantes(1, 50);
      const ed = await cd.api('POST', '/api/sales', espera([it(vd)]));
      tv = await trabarVariante(vd);
      const pVd = cd.api('POST', `/api/sales/${ed.json.numero}/cobrar`, { pagos: pagos(1) });
      await dormir(500);
      cerro = false;
      const pCd = cd.api('POST', '/api/cash/cerrar', { montoDeclarado: 0 }).then((r) => { cerro = true; return r; });
      await dormir(500);
      chk('(d) el cierre espera al cobro que está en curso', false, cerro);
      await tv.commit();
      const [rvd, rcd] = await Promise.all([pVd, pCd]);
      chk('(d) el cobro da 200 y el cierre 200', [200, 200], [rvd.status, rcd.status]);
      chk('(d) el cierre cuenta el cobro', 100, Number(rcd.json?.desglose?.efectivoVentas));
    }

    // ───────────────────────────────────────────────────────────────
    tit('4. UNA VENTA ANULADA NO SE REABRE');
    {
      const c = await nuevaCaja(L1);
      const [v] = await variantes(1, 10);
      const venta = await c.api('POST', '/api/sales', pagada([it(v)]));
      await c.api('POST', `/api/sales/${venta.json.numero}/anular`, { motivo: 'QA' });
      const antes = await est(v);
      const p = await c.api('PATCH', `/api/sales/${venta.json.numero}/estado`, { estado: 'pendiente' });
      chk('PATCH sobre una anulada: 409', [409, true], [p.status, /anulada/.test(p.json?.message || '')]);
      chk('sigue anulada', 'cancelado', (await Sale.findByPk(venta.json.id)).estado);
      const cob = await c.api('POST', `/api/sales/${venta.json.numero}/cobrar`, { pagos: pagos(1) });
      chk('y no se puede cobrar', 400, cob.status);
      chk('los pagos y el stock no cambiaron', [1, antes], [await SalePayment.count({ where: { saleId: venta.json.id } }), await est(v)]);
    }

    // ───────────────────────────────────────────────────────────────
    tit('5. EL EMPLEADO DE OTRO LOCAL NO COBRA, ANULA NI CAMBIA EL ESTADO');
    {
      const a = await nuevaCaja(L1);
      const b = await nuevaCaja(L2);
      const [v] = await variantes(1, 10);
      const ea = await a.api('POST', '/api/sales', espera([it(v)]));
      const foto = async () => {
        const s = await Sale.findByPk(ea.json.id);
        return [s.estado, s.enEspera, s.locationId, s.cobradoPorEmployeeId, s.reservaStock, await est(v), await efectivoVentas(b), await SalePayment.count({ where: { saleId: s.id } })];
      };
      const antes = await foto();
      const rb = await Promise.all([
        b.api('POST', `/api/sales/${ea.json.numero}/cobrar`, { pagos: pagos(1) }),
        b.api('POST', `/api/sales/${ea.json.numero}/anular`, { motivo: 'QA' }),
        b.api('PATCH', `/api/sales/${ea.json.numero}/estado`, { estado: 'pendiente' }),
      ]);
      chk('cobrar, anular y PATCH desde otro local: 403 los tres', [403, 403, 403], rb.map((r) => r.status));
      chk('con el motivo "otro local"', ['otro local', 'otro local', 'otro local'], rb.map((r) => r.json?.motivo));
      chk('la venta, la caja y el stock quedan iguales', antes, await foto());
      const dueno = sesion('10.66.200.1');
      await dueno('POST', '/api/auth/login', { email: negocio.email, password: 'Demo2026!!' });
      const an = await dueno('POST', `/api/sales/${ea.json.numero}/anular`, { motivo: 'QA' });
      chk('el dueño sí la anula', 200, an.status);
      chk('lo apartado volvió', [10, 0], await est(v));
      const ec = await a.api('POST', '/api/sales', espera([it(v)]));
      chk('y el empleado del mismo local la cobra', 200, (await a.api('POST', `/api/sales/${ec.json.numero}/cobrar`, { pagos: pagos(1) })).status);

      // Una fiada ya entregada (el stock salió) se cobra desde cualquier local: sólo entra plata a la caja de quien cobra.
      const cliF = await Client.create({ businessId: negocio.id, nombre: 'QA', apellido: 'Fiada otro local', cuentaHabilitada: true, limiteCredito: 9999999 });
      clientes.push(cliF.id);
      const fi = await a.api('POST', '/api/sales', { tipo: 'venta', condicionPago: 'cuenta_corriente', clientId: cliF.id, items: [it(v)] });
      const efB0 = Number(await efectivoVentas(b));
      const cf = await b.api('POST', `/api/sales/${fi.json.numero}/cobrar`, { pagos: pagos(1) });
      chk('fiada entregada de L1 la cobra B desde L2: 200, a su caja', [201, 200, 100], [fi.status, cf.status, Number(await efectivoVentas(b)) - efB0]);
    }

    // ───────────────────────────────────────────────────────────────
    tit('6. ABRAZOS MORTALES: NI 500 NI DEADLOCKS');
    {
      // El error de Postgres (40P01 / 40001) se traduce a un 409 que dice que se reintente.
      for (const code of ['40P01', '40001']) {
        const res = { status(c) { this.codigo = c; return this; }, json(b) { this.cuerpo = b; return this; } };
        errorHandler({ name: 'SequelizeDatabaseError', original: { code } }, { method: 'POST', path: '/api/sales' }, res, () => {});
        chk(`errorHandler: ${code} es 409 REINTENTAR`, [409, 'REINTENTAR', true], [res.codigo, res.cuerpo?.codigo, /no se guardó nada/.test(res.cuerpo?.message || '')]);
      }

      const c1 = await nuevaCaja(L1);
      const c2 = await nuevaCaja(L1);
      const base = await deadlocks();

      // Anular (líneas en orden descendente) contra vender las mismas (ascendente).
      let cincos = 0, reint = 0;
      for (let k = 0; k < 10; k++) {
        const vars = await variantes(6, 50);
        const desc = [...vars].sort((a, b) => b.id - a.id);
        const v = await c1.api('POST', '/api/sales', pagada(desc.map((x) => it(x))));
        const [an, ve] = await Promise.all([
          c1.api('POST', `/api/sales/${v.json.numero}/anular`, { motivo: 'qa' }),
          c2.api('POST', '/api/sales', pagada(vars.map((x) => it(x)), { confirmarAltaStock: true })),
        ]);
        for (const r of [an, ve]) { if (r.status >= 500) cincos++; if (r.json?.codigo === 'REINTENTAR') reint++; }
      }
      chk('anular contra vender, 10 rondas: ninguna respuesta 500', 0, cincos);
      chk('...ni un solo REINTENTAR: el orden de trabas ya no se cruza', 0, reint);

      // Cobrar una espera con reserva parcial contra vender A+B.
      cincos = 0; reint = 0;
      for (let k = 0; k < 20; k++) {
        const [A, B] = await variantes(2, 1);
        await stock.mover({ variantId: B.id, businessId: negocio.id, locationId: L1.id, delta: 4, tipo: 'ingreso', motivo: 'QA' });
        // A tiene una unidad y ya está apartada: la espera de abajo sólo logra apartar B (reserva parcial).
        await c2.api('POST', '/api/sales', espera([it(A)]));
        const s = await c1.api('POST', '/api/sales', espera([it(A), it(B)]));
        const [co, ve] = await Promise.all([
          c1.api('POST', `/api/sales/${s.json.numero}/cobrar`, { pagos: pagos(2), confirmarAltaStock: true }),
          c2.api('POST', '/api/sales', pagada([it(A), it(B)], { confirmarAltaStock: true })),
        ]);
        for (const r of [co, ve]) { if (r.status >= 500) cincos++; if (r.json?.codigo === 'REINTENTAR') reint++; }
      }
      chk('cobrar una espera parcial contra vender A+B, 20 rondas: ninguna respuesta 500', 0, cincos);
      chk('...ni un solo REINTENTAR', 0, reint);
      chk('el contador de deadlocks de Postgres no se movió', 0, (await deadlocks()) - base);
    }

    // ───────────────────────────────────────────────────────────────
    tit('7. DEJAR EN ESPERA CONTRA UN PEDIDO ONLINE SOBRE LA ÚLTIMA UNIDAD');
    {
      const c = await nuevaCaja(L1);
      const [v] = await variantes(1, 1);
      // El "pedido online": aparta la última unidad en otra transacción que todavía no confirmó.
      const to = await sequelize.transaction();
      await VariantStock.update(
        { reservado: sequelize.literal('reservado + 1') },
        { where: { productVariantId: v.id, locationId: L1.id }, transaction: to },
      );
      const pEspera = c.api('POST', '/api/sales', espera([it(v)]));
      await dormir(300);
      await to.commit();
      const r = await pEspera;
      chk('la espera entra: 201, nunca 500', 201, r.status);
      chk('avisa que no quedaba libre', true, (r.json?.avisosStock || []).some((x) => /no quedaba libre/.test(x)));
      const s = await Sale.findByPk(r.json?.id);
      chk('la foto no tiene la variante', {}, JSON.parse(s?.reservaStock || '{}'));
      chk('sólo queda apartada la unidad del pedido online', [1, 1], await est(v));
    }
  } finally {
    tit('Limpieza');
    if (sub && planOriginal) await sub.update({ planId: planOriginal });
    await negocio.update({ ventaSinStock: politica });
    // Sólo lo que creó esta corrida, por id exacto.
    const sIds = (await SaleItem.findAll({ where: { productVariantId: variantesCreadas }, attributes: ['saleId'] })).map((i) => i.saleId);
    const propias = (await Sale.findAll({ where: { employeeId: empleados }, attributes: ['id'] })).map((s) => s.id);
    const todas = [...new Set([...sIds, ...propias])];
    const turnos = (await CashShift.findAll({ where: { employeeId: empleados }, attributes: ['id'] })).map((t) => t.id);
    await ClientAccountEntry.destroy({ where: { clientId: clientes } });
    await SalePayment.destroy({ where: { saleId: todas } });
    await SaleItem.destroy({ where: { saleId: todas } });
    await Sale.destroy({ where: { id: todas } });
    await Client.destroy({ where: { id: clientes } });
    await StockMovement.destroy({ where: { productVariantId: variantesCreadas } });
    await VariantStock.destroy({ where: { productVariantId: variantesCreadas } });
    await ProductVariant.destroy({ where: { id: variantesCreadas } });
    await Product.destroy({ where: { id: prod.id } });
    await CashMovement.destroy({ where: { cashShiftId: turnos } });
    await CashShift.destroy({ where: { id: turnos } });
    await Employee.destroy({ where: { id: empleados } });
    await PaymentMethod.destroy({ where: { id: efectivo.id } });
  }

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
