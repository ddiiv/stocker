/*
 * El revendedor de Mercado Libre: precio por defecto, liquidación y usuario con alcance de cuentas.
 *
 * Lo que se comprueba:
 *
 *   · Una cuenta de revendedor parte del precio MAYORISTA: le queda mayorista + min(40 %, $15.000) por prenda
 *     (10.000 → +4.000; 60.000 → +15.000), parámetros editables, y el precio que el revendedor ponga en su
 *     publicación no se pisa al sincronizar el stock.
 *   · El reporte de liquidación (lo despachado en el período × precio mayorista) cuenta lo que debe y aísla cuentas.
 *     No existe la carga automática a cuenta corriente: ver el aviso del reporte.
 *   · Un empleado con `mlAccountIds` (HTTP real, contra el server) sólo ve y opera SUS cuentas: lo de otras cuentas
 *     da 404, lo que no es de Mercado Libre ni de sus envíos da 403, no ve costos, y el dueño y los empleados sin
 *     alcance se comportan como siempre. El alcance se lee en cada pedido (no hace falta volver a entrar).
 *
 * ML se simula sólo en el proceso del test (la sincronización de stock); el server no habla con ML: las rutas que
 * lo harían se prueban hasta donde cortan antes (cuenta ajena, ruta cerrada).
 *
 * Uso:  API=http://localhost:3000 node scripts/test-revendedor-ml.cjs   (contra una base descartable)
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const Module = require('module');

const ESCRITURAS = [];
const CATALOGOS = new Map();
const tokenDe = (cfg) => String(cfg?.headers?.Authorization || '').replace('Bearer ', '');

const originalLoad = Module._load;
Module._load = function (pedido) {
  if (pedido !== 'axios') return originalLoad.apply(this, arguments);
  const todas = () => [...CATALOGOS.values()].flat();
  const cliente = {
    get: async (url, cfg) => {
      const params = cfg?.params || {};
      const buscar = url.match(/\/users\/([^/]+)\/items\/search/);
      if (buscar) {
        const delEstado = (CATALOGOS.get(buscar[1]) || []).filter((p) => !params.status || (p.status || 'active') === params.status);
        return { data: { results: delEstado.map((p) => p.id), paging: { total: delEstado.length }, scroll_id: null } };
      }
      if (/\/items(\/bulk)?$/.test(url) && params.ids) {
        const bulk = /bulk$/.test(url);
        return { data: String(params.ids).split(',').map((id) => {
          const p = todas().find((x) => x.id === id);
          if (bulk) return p ? { id, status_code: 200, body: p } : { id, status_code: 404 };
          return p ? { code: 200, body: p } : { code: 404, body: null };
        }) };
      }
      const e = new Error(`404 simulado para ${url}`); e.response = { status: 404 }; throw e;
    },
    put: async (url, cuerpo, cfg) => {
      const item = (url.match(/\/items\/([^/?]+)/) || [])[1];
      ESCRITURAS.push({ item, cuerpo, token: tokenDe(cfg) });
      const pub = todas().find((p) => p.id === item);
      if (pub && cuerpo.available_quantity !== undefined) pub.available_quantity = cuerpo.available_quantity;
      return { data: pub || {} };
    },
    post: async () => ({ data: {} }),
    create: () => cliente,
  };
  return cliente;
};

const { Op } = require('sequelize');
const API = process.env.API || 'http://localhost:3000';
const {
  Business, BusinessLocation, Client, Employee, Role, Sale, Product, ProductVariant, VariantStock, StockMovement,
  MercadoLibreAccount, MercadoLibreLink, MercadoLibreMensaje, MercadoLibreReclamo, PedidoPlataforma, PedidoPlataformaItem,
  ProductoCuentaMl,
} = require('../src/models');
const stock = require('../src/services/stockService');
const ml = require('../src/services/mercadolibreService');
const pub = require('../src/services/mercadolibrePublicarService');
const cuentasMl = require('../src/services/mercadolibreCuentasService');
const { rutaPermitida } = require('../src/config/alcanceRevendedor');
const { sanitizarPermisos } = require('../src/config/permisos');

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; }
  else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const falla = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

function sesion() {
  let cookie = '';
  const llamar = async (metodo, ruta, cuerpo) => {
    // El limitador de ráfagas corta a las 60 por persona cada 2 s: se va por debajo.
    await new Promise((fin) => setTimeout(fin, 45));
    const r = await fetch(`${API}${ruta}`, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    const set = r.headers.getSetCookie?.() || [];
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
    const texto = await r.text();
    let json = null; try { json = JSON.parse(texto); } catch { /* no json */ }
    return { status: r.status, json, cabeceras: r.headers };
  };
  return llamar;
}

const U = { A: '992000001', R1: '992000002', R2: '992000003', Z: '992000004', X: '992000099' };
const EMAIL_X = 'qa-revendedor-x@stocker.test';
const CLAVE = 'RevQa2026!!';
const EMAILS = { e1: 'uno.rv@test.local', e2: 'dos.rv@test.local', e3: 'tres.rv@test.local' };
const pubItem = (id, sku, cant = 0, price = 0) => ({ id, title: `Pub ${id}`, seller_custom_field: sku, available_quantity: cant, price, status: 'active', variations: [], attributes: [] });
const idsDe = (jornada) => (jornada?.paquetes || []).flatMap((p) => p.ventas.map((v) => v.pedidoExterno)).filter((x) => x.startsWith('9920')).sort();

(async () => {
  const sinAvisos = ml.marcarParaSync;
  ml.marcarParaSync = () => {};

  const negocio = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const local = await BusinessLocation.findOne({ where: { businessId: negocio.id, tipo: 'local', abasteceOnline: true, activo: true } });

  const limpiar = async () => {
    const ajeno = await Business.findOne({ where: { email: EMAIL_X } });
    const cuentas = await MercadoLibreAccount.findAll({ where: { [Op.or]: [{ mlUserId: Object.values(U) }, { businessId: ajeno?.id || 0 }] } });
    const pedidos = await PedidoPlataforma.findAll({ where: { pedidoExterno: { [Op.like]: '9920%' } } });
    await PedidoPlataformaItem.destroy({ where: { pedidoId: pedidos.map((p) => p.id) } });
    await PedidoPlataforma.destroy({ where: { id: pedidos.map((p) => p.id) } });
    await MercadoLibreLink.destroy({ where: { [Op.or]: [{ sku: { [Op.like]: 'QA-RV-%' } }, { mlAccountId: cuentas.map((c) => c.id) }] } });
    await MercadoLibreMensaje.destroy({ where: { packId: { [Op.like]: '9920%' } } });
    await MercadoLibreReclamo.destroy({ where: { reclamoIdMl: { [Op.like]: '9920%' } } });
    await ProductoCuentaMl.destroy({ where: { mlAccountId: cuentas.map((c) => c.id) } });
    await MercadoLibreAccount.destroy({ where: { id: cuentas.map((c) => c.id) } });
    await Employee.destroy({ where: { email: { [Op.like]: '%.rv@test.local' } } });
    await Role.destroy({ where: { nombre: { [Op.like]: 'QA revendedor%' } } });
    await Client.destroy({ where: { businessId: negocio.id, nombre: 'QA Reventa' } });
    const vs = await ProductVariant.findAll({ where: { sku: { [Op.like]: 'QA-RV-%' } } });
    await StockMovement.destroy({ where: { productVariantId: vs.map((v) => v.id) } });
    await VariantStock.destroy({ where: { productVariantId: vs.map((v) => v.id) } });
    await ProductVariant.destroy({ where: { id: vs.map((v) => v.id) } });
    await Product.destroy({ where: { sku: { [Op.like]: 'QA-RV-%' } } });
    if (ajeno) await Business.destroy({ where: { id: ajeno.id } });
  };
  await limpiar();

  const mkProducto = async (sku, { minorista, mayorista, costo }, varianteMayorista = null) => {
    const p = await Product.create({ businessId: negocio.id, sku, skuAgrupador: sku, titulo: `QA ${sku}`, precioMinorista: minorista, precioMayorista: mayorista, costo, activo: true });
    const v = await ProductVariant.create({
      productId: p.id, businessId: negocio.id, sku: `${sku}-V`, variante1Nombre: 'Talle', variante1Valor: 'M', stock: 0, stockMinimo: 0,
      ...(varianteMayorista != null ? { precioMayorista: varianteMayorista } : {}),
    });
    await stock.mover({ variantId: v.id, businessId: negocio.id, locationId: local.id, delta: 5, tipo: 'ingreso', motivo: 'QA revendedor' });
    await VariantStock.update({ stock: 5, reservado: 0 }, { where: { productVariantId: v.id, locationId: local.id } });
    return { p, v };
  };
  const mkCuenta = (businessId, mlUserId, extra = {}) => MercadoLibreAccount.create({
    businessId, mlUserId, nickname: `QA_${mlUserId}`, accessToken: `TOKEN-${mlUserId}`, refreshToken: 'R',
    tokenExpiraEn: new Date(Date.now() + 5 * 3600e3), ...extra,
  });

  const P1 = await mkProducto('QA-RV-1', { minorista: 20000, mayorista: 10000, costo: 3000 });
  // El mayorista de la variante manda sobre el del producto.
  const P2 = await mkProducto('QA-RV-2', { minorista: 90000, mayorista: 40000, costo: 20000 }, 60000);
  const dueno = sesion();
  const emp1 = sesion(); const emp2 = sesion(); const emp3 = sesion();

  try {
    const A = await mkCuenta(negocio.id, U.A, { prioridad: 1 });
    const cliente = await Client.create({ businessId: negocio.id, nombre: 'QA Reventa', tipo: 'mayorista' });
    const R1 = await mkCuenta(negocio.id, U.R1, { prioridad: 3, tipo: 'revendedor', clientId: cliente.id, etiqueta: 'Revendedor uno' });
    const R2 = await mkCuenta(negocio.id, U.R2, { prioridad: 4, tipo: 'revendedor', etiqueta: 'Revendedor dos' });
    await ProductoCuentaMl.bulkCreate([
      { businessId: negocio.id, productId: P1.p.id, mlAccountId: R1.id }, { businessId: negocio.id, productId: P2.p.id, mlAccountId: R1.id },
      { businessId: negocio.id, productId: P1.p.id, mlAccountId: R2.id },
    ]);

    // ── 1 ───────────────────────────────────────────────────────────
    tit('1. EL PRECIO POR DEFECTO: MAYORISTA + min(40 %, $15.000)');
    const rev = { ...pub.PARAMETROS_POR_DEFECTO, revendedor: true };
    chk('los parámetros de fábrica son 40 % y $15.000', [40, 15000], [pub.PARAMETROS_POR_DEFECTO.gananciaPct, pub.PARAMETROS_POR_DEFECTO.gananciaTope]);
    chk('mayorista 10.000: gana 4.000 (el 40 %, sin tope)', 14000, pub.netoObjetivo(10000, rev));
    chk('mayorista 60.000: gana 15.000 (el tope, no los 24.000 del 40 %)', 75000, pub.netoObjetivo(60000, rev));
    chk('justo en el cruce (37.500): 15.000', 52500, pub.netoObjetivo(37500, rev));
    chk('con otros parámetros (20 %, tope 5.000): 10.000 → 12.000 y 60.000 → 65.000', [12000, 65000],
      [pub.netoObjetivo(10000, { ...rev, gananciaPct: 20, gananciaTope: 5000 }), pub.netoObjetivo(60000, { ...rev, gananciaPct: 20, gananciaTope: 5000 })]);
    chk('sin mayorista no hay ganancia', 0, pub.netoObjetivo(0, rev));
    chk('la cuenta propia sigue con costo × multiplicador + packing', 21500, pub.netoObjetivo(10000, pub.PARAMETROS_POR_DEFECTO));
    const pr1 = pub.precioMl(10000, rev);
    const pr2 = pub.precioMl(60000, rev);
    chk('el precio publicado deja el neto después de comisión (10.000)', [14000, true], [pr1.neto, pr1.leQueda >= 14000 - 0.01 && pr1.leQueda < 14000 + 5]);
    chk('y con envío gratis y cuotas sobre el umbral (60.000)', [75000, true, true], [pr2.neto, pr2.llevaEnvio, pr2.leQueda >= 75000 - 0.01 && pr2.leQueda < 75000 + 5]);
    chk('la fórmula de la cuenta propia no cambió', pub.precioMl(10000).neto, pub.precioMl(10000, pub.PARAMETROS_POR_DEFECTO).neto);

    // ── 2 ───────────────────────────────────────────────────────────
    tit('2. LA BASE ES EL PRECIO MAYORISTA, NUNCA EL COSTO DEL DUEÑO');
    chk('la cuenta del revendedor sabe que lo es (y la propia no)', [true, false], [(await pub.parametros(negocio.id, R1.id)).revendedor, (await pub.parametros(negocio.id, A.id)).revendedor]);
    chk('con 40 % y $15.000 por defecto', [40, 15000], [(await pub.parametros(negocio.id, R1.id)).gananciaPct, (await pub.parametros(negocio.id, R1.id)).gananciaTope]);
    const dR = await pub.datosDeStocker(negocio.id, ['QA-RV-1', 'QA-RV-2'], R1);
    chk('revendedor: costo del producto = mayorista (variante primero)', [10000, 40000], [dR.get('QA-RV-1').costo, dR.get('QA-RV-2').costo]);
    chk('y el de la variante: el suyo, o el del producto', [10000, 60000], [dR.get('QA-RV-1').variantes[0].costo, dR.get('QA-RV-2').variantes[0].costo]);
    const dA = await pub.datosDeStocker(negocio.id, ['QA-RV-1', 'QA-RV-2'], A);
    chk('la cuenta propia sigue con el costo', [3000, 20000], [Number(dA.get('QA-RV-1').costo), Number(dA.get('QA-RV-2').costo)]);
    await pub.guardarParametros(negocio.id, { gananciaPct: 25 }, R1.id);
    const cfg = JSON.parse((await R1.reload()).publicarConfig);
    chk('guardar los parámetros de la cuenta no guarda el tipo', [25, undefined], [cfg.gananciaPct, cfg.revendedor]);
    chk('un porcentaje negativo se rechaza', 400, (await falla(() => pub.guardarParametros(negocio.id, { gananciaPct: -1 }, R1.id)))?.status);
    chk('un tope que no es número, también', 400, (await falla(() => pub.guardarParametros(negocio.id, { gananciaTope: 'mucho' }, R1.id)))?.status);
    await R1.update({ publicarConfig: null });
    chk('un revendedor nunca es la principal ni lleva colchón 0', [false, 1], [await cuentasMl.esPrincipal(R1), await cuentasMl.colchonDe(R1)]);

    // ── 3 ───────────────────────────────────────────────────────────
    tit('3. EL PRECIO QUE PUSO EL REVENDEDOR NO SE PISA AL SINCRONIZAR');
    CATALOGOS.set(U.R1, [pubItem('MLA9921', P1.v.sku, 9, 12345)]);
    await ml.guardarVinculo(R1, P1.v.sku, { mlItemId: 'MLA9921', mlVariationId: null, titulo: 'vinculada' });
    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: R1.id });
    chk('la sincronización escribió el stock (5 − colchón 1)', [4], ESCRITURAS.filter((e) => e.item === 'MLA9921').map((e) => e.cuerpo.available_quantity));
    chk('y no mandó ningún precio', true, ESCRITURAS.every((e) => !('price' in e.cuerpo)));
    chk('el precio de la publicación sigue siendo el suyo', 12345, CATALOGOS.get(U.R1)[0].price);

    // ── 4 ───────────────────────────────────────────────────────────
    tit('4. EL DUEÑO ENTRA Y AJUSTA LA GANANCIA DE LA CUENTA');
    const lg = await dueno('POST', '/api/auth/login', { email: negocio.email, password: 'Demo2026!!' });
    chk('el dueño entra', 200, lg.status);
    const pa = await dueno('PATCH', `/api/mercadolibre/cuentas/${R1.id}`, { gananciaPct: 30, gananciaTope: 8000 });
    chk('PATCH de la cuenta: gananciaPct y gananciaTope', [200, 30, 8000], [pa.status, pa.json?.cuenta?.gananciaPct, pa.json?.cuenta?.gananciaTope]);
    chk('y rigen en los parámetros de publicación', [30, 8000], [(await pub.parametros(negocio.id, R1.id)).gananciaPct, (await pub.parametros(negocio.id, R1.id)).gananciaTope]);
    chk('un valor inválido: 400', 400, (await dueno('PATCH', `/api/mercadolibre/cuentas/${R1.id}`, { gananciaPct: -5 })).status);
    chk('un tope pasado de rango: 400', 400, (await dueno('PATCH', `/api/mercadolibre/cuentas/${R1.id}`, { gananciaTope: 1e9 })).status);
    const pn = await dueno('PATCH', `/api/mercadolibre/cuentas/${R1.id}`, { gananciaPct: null, gananciaTope: null });
    chk('null vuelve a los valores de fábrica', [40, 15000], [pn.json?.cuenta?.gananciaPct, pn.json?.cuenta?.gananciaTope]);
    chk('las cuentas propias no tienen regla de ganancia', [null, null], [(await dueno('GET', '/api/mercadolibre/cuentas')).json.cuentas.find((c) => c.id === A.id).gananciaPct, null]);

    // ── 5 ───────────────────────────────────────────────────────────
    tit('5. LA LIQUIDACIÓN: LO DESPACHADO DEL PERÍODO × PRECIO MAYORISTA');
    let n = 0;
    const pedido = async (cuenta, estadoEnvio, despachadoEn, items, extra = {}) => {
      n += 1;
      const p = await PedidoPlataforma.create({
        businessId: negocio.id, plataforma: 'mercadolibre', mlAccountId: cuenta?.id ?? null, pedidoExterno: `99200${String(n).padStart(3, '0')}`,
        estado: 'aceptado', estadoEnvio, despachadoEn, envioId: `99200${String(n).padStart(3, '0')}0`,
        recibidoEn: new Date(), despacharAntesDe: new Date(Date.now() + 3600e3), ...extra,
      });
      for (const [v, cantidad, sku] of items) await PedidoPlataformaItem.create({ pedidoId: p.id, sku: sku || v.sku, cantidad, productVariantId: v?.id ?? null, locationId: local.id });
      return p;
    };
    // Las horas son UTC; el período es de Argentina (UTC-3): 2026-12-01 00:00 AR = 03:00Z y 2026-12-07 23:59 AR = 12-08 02:59Z.
    const L1 = await pedido(R1, 'despachado', new Date('2026-12-02T15:00:00Z'), [[P1.v, 2], [P2.v, 1], [null, 1, 'QA-RV-NOEXISTE']]);
    await pedido(R1, 'despachado', new Date('2026-12-07T01:30:00Z'), [[P1.v, 1]]);
    await pedido(R1, 'despachado', new Date('2026-12-08T02:00:00Z'), [[P1.v, 1]]);        // 7/12 23:00 en Argentina: entra
    await pedido(R1, 'despachado', new Date('2026-12-08T03:30:00Z'), [[P1.v, 5]]);        // 8/12 00:30 en Argentina: no
    await pedido(R1, 'despachado', new Date('2026-11-30T20:00:00Z'), [[P1.v, 5]]);        // antes del período
    await pedido(R1, 'pendiente', null, [[P1.v, 5]]);                                      // todavía no salió
    await pedido(R1, 'despachado', new Date('2026-12-03T15:00:00Z'), [[P1.v, 5]], { estado: 'cancelado' });
    await pedido(R2, 'despachado', new Date('2026-12-03T15:00:00Z'), [[P1.v, 3]]);        // de otro revendedor
    const q = '?desde=2026-12-01&hasta=2026-12-07';
    const lq = await dueno('GET', `/api/mercadolibre/cuentas/${R1.id}/liquidacion${q}`);
    chk('el reporte responde', 200, lq.status);
    chk('3 pedidos, 5 unidades (la línea sin SKU en Stocker no cuenta)', [3, 5], [lq.json?.cantidadPedidos, lq.json?.unidades]);
    chk('total: 2×10.000 + 60.000 (variante) + 10.000 + 10.000 = 100.000', 100000, lq.json?.total);
    chk('el primer pedido: 80.000, con sus renglones al mayorista', [80000, [10000, 60000]],
      [lq.json?.pedidos?.[0]?.subtotal, lq.json?.pedidos?.[0]?.items?.map((i) => i.precioMayorista)]);
    chk('lo despachado del 7 a las 23:00 (ya 8 en UTC) entra, lo de las 00:30 del 8 no', ['99200003', false],
      [lq.json?.pedidos?.[2]?.pedidoExterno, lq.json?.pedidos?.some((p) => p.pedidoExterno === 'x')]);
    chk('la línea de un SKU que no existe va aparte, sin precio', [[{ pedidoId: L1.id, sku: 'QA-RV-NOEXISTE', cantidad: 1 }]], [lq.json?.sinPrecio]);
    chk('dice de quién es la cuenta y quién es su cliente', ['Revendedor uno', 'QA Reventa'], [lq.json?.cuenta?.nombre, lq.json?.cuenta?.cliente?.nombre]);
    chk('avisa que es sólo un reporte (el stock ya salió)', true, /ya salió/.test(lq.json?.aviso || ''));
    const lq2 = await dueno('GET', `/api/mercadolibre/cuentas/${R2.id}/liquidacion${q}`);
    chk('la otra cuenta ve sólo lo suyo (3 × 10.000)', [1, 30000], [lq2.json?.cantidadPedidos, lq2.json?.total]);
    const cambio = await dueno('GET', `/api/mercadolibre/cuentas/${R1.id}/liquidacion?desde=2026-12-02&hasta=2026-12-02`);
    chk('un período de un día: sólo ese día', [1, 80000], [cambio.json?.cantidadPedidos, cambio.json?.total]);
    await P1.v.update({ precioMayorista: 11000 });
    chk('usa el precio mayorista VIGENTE al armar el reporte', 104000, (await dueno('GET', `/api/mercadolibre/cuentas/${R1.id}/liquidacion${q}`)).json?.total);
    await P1.v.update({ precioMayorista: null });
    chk('una cuenta propia no se liquida: 409', 409, (await dueno('GET', `/api/mercadolibre/cuentas/${A.id}/liquidacion${q}`)).status);
    chk('sin fechas: 400', 400, (await dueno('GET', `/api/mercadolibre/cuentas/${R1.id}/liquidacion`)).status);
    chk('"hasta" anterior a "desde": 400', 400, (await dueno('GET', `/api/mercadolibre/cuentas/${R1.id}/liquidacion?desde=2026-12-07&hasta=2026-12-01`)).status);
    chk('una fecha que no es un día: 400', 400, (await dueno('GET', `/api/mercadolibre/cuentas/${R1.id}/liquidacion?desde=ayer&hasta=hoy`)).status);
    chk('más de un año: 400', 400, (await dueno('GET', `/api/mercadolibre/cuentas/${R1.id}/liquidacion?desde=2025-01-01&hasta=2026-12-07`)).status);
    const X = await Business.create({ nombreNegocio: 'QA revendedor', ownerNombre: 'qa', ownerApellido: 'qa', cuit: '20999999992', email: EMAIL_X, passwordHash: 'x' });
    const cuentaX = await mkCuenta(X.id, U.X, { tipo: 'revendedor' });
    chk('la cuenta de otro negocio: 404', 404, (await dueno('GET', `/api/mercadolibre/cuentas/${cuentaX.id}/liquidacion${q}`)).status);
    const ventas0 = await Sale.count({ where: { businessId: negocio.id } });
    chk('cargarla a cuenta corriente no existe (no se inventó): 404', 404, (await dueno('POST', `/api/mercadolibre/cuentas/${R1.id}/liquidacion/cargar`, { desde: '2026-12-01', hasta: '2026-12-07' })).status);
    chk('y no se creó ninguna venta', ventas0, await Sale.count({ where: { businessId: negocio.id } }));

    // ── 6 ───────────────────────────────────────────────────────────
    tit('6. EL DUEÑO MARCA A UN EMPLEADO COMO REVENDEDOR');
    const permisosOk = { stock: 'ver', integraciones: 'editar', dashboard: 'ninguno', ventas: 'ninguno', cotizaciones: 'ninguno', clientes: 'ninguno', facturacion: 'ninguno', pagos: 'ninguno', caja: 'ninguno', empleados: 'ninguno', deposito: 'ninguno', reposicion: 'ninguno', aprobaciones: 'ninguno' };
    const rolOk = (await dueno('POST', '/api/roles', { nombre: 'QA revendedor ok', permisos: permisosOk })).json;
    const rolDeMas = (await dueno('POST', '/api/roles', { nombre: 'QA revendedor de más', permisos: { ...permisosOk, ventas: 'editar', caja: 'editar' } })).json;
    const alta = (dni, email, extra) => dueno('POST', '/api/employees', { nombre: 'Rev', apellido: 'QA', dni, email, password: CLAVE, roleId: rolOk.id, ...extra });
    const deMas = await alta('39888100', 'mas.rv@test.local', { roleId: rolDeMas.id, mlAccountIds: [R1.id] });
    chk('un cargo con ventas y caja no sirve para un revendedor: 400', [400, true], [deMas.status, /ventas, caja/.test(deMas.json?.message || '')]);
    chk('y no se creó el empleado', 0, await Employee.count({ where: { email: 'mas.rv@test.local' } }));
    chk('una cuenta de otro negocio: 400', 400, (await alta('39888100', 'ajena.rv@test.local', { mlAccountIds: [cuentaX.id] })).status);
    chk('una lista vacía: 400 (para quitar el alcance se manda null)', 400, (await alta('39888100', 'vacia.rv@test.local', { mlAccountIds: [] })).status);
    chk('algo que no es una lista: 400', 400, (await alta('39888100', 'texto.rv@test.local', { mlAccountIds: 'todas' })).status);
    const a1 = await alta('39888101', EMAILS.e1, { mlAccountIds: [R1.id] });
    const a2 = await alta('39888102', EMAILS.e2, { mlAccountIds: [R2.id] });
    const a3 = await alta('39888103', EMAILS.e3, {});
    chk('revendedor 1, revendedor 2 y un empleado común: 201', [201, 201, 201], [a1.status, a2.status, a3.status]);
    chk('el revendedor vuelve con sus cuentas (y el común, sin alcance)', [[R1.id], [R2.id], null], [a1.json?.mlAccountIds, a2.json?.mlAccountIds, a3.json?.mlAccountIds ?? null]);
    chk('en la base queda un JSON', JSON.stringify([R1.id]), (await Employee.findByPk(a1.json.id)).getDataValue('mlAccountIds'));
    const camb = await dueno('PUT', `/api/employees/${a2.json.id}`, { roleId: rolDeMas.id });
    chk('cambiarle el cargo a uno con permisos de más: 400', 400, camb.status);
    chk('subirle permisos al cargo que usa un revendedor: 409', 409, (await dueno('PUT', `/api/roles/${rolOk.id}`, { permisos: { ...permisosOk, ventas: 'editar' } })).status);
    chk('y el cargo quedó como estaba', 'ninguno', (await Role.findByPk(rolOk.id)).permisos.ventas);
    chk('GET /employees trae el alcance', [R1.id], (await dueno('GET', '/api/employees')).json.find((e) => e.id === a1.json.id)?.mlAccountIds);
    for (const [s, e] of [[emp1, EMAILS.e1], [emp2, EMAILS.e2], [emp3, EMAILS.e3]]) {
      const r = await s('POST', '/api/auth/employee-login', { email: e, password: CLAVE });
      if (r.status !== 200) console.log('  login falló', e, r.status);
    }

    // ── 7 ───────────────────────────────────────────────────────────
    tit('7. UN REVENDEDOR SÓLO VE SUS CUENTAS (HTTP REAL)');
    const nombresDe = (r) => (r.json?.cuentas || []).map((c) => c.id).sort((x, y) => x - y);
    const todas = [A.id, R1.id, R2.id].sort((x, y) => x - y);
    const cDueno = nombresDe(await dueno('GET', '/api/mercadolibre/cuentas'));
    chk('el dueño ve las tres cuentas', true, todas.every((id) => cDueno.includes(id)));
    chk('el revendedor 1 ve sólo la suya', [R1.id], nombresDe(await emp1('GET', '/api/mercadolibre/cuentas')));
    chk('el revendedor 2 ve sólo la suya', [R2.id], nombresDe(await emp2('GET', '/api/mercadolibre/cuentas')));
    const cEmp3 = nombresDe(await emp3('GET', '/api/mercadolibre/cuentas'));
    chk('un empleado sin alcance se comporta como hoy: ve todas', true, todas.every((id) => cEmp3.includes(id)));
    const st = await emp1('GET', '/api/mercadolibre/status');
    chk('status: sólo su cuenta, y los datos de arriba son los de ella', [[R1.id], R1.nickname], [(st.json?.cuentas || []).map((c) => c.id), st.json?.nickname]);
    const suya = (await emp1('GET', '/api/mercadolibre/cuentas')).json.cuentas[0];
    chk('no ve el cliente mayorista ni el colchón del dueño', [null, null], [suya.clientId, suya.colchon]);
    const par = await emp1('GET', '/api/mercadolibre/publicar/parametros');
    chk('los parámetros de su cuenta salen sin el colchón del dueño (y con su regla de ganancia)', [200, null, 40, 15000], [par.status, par.json?.colchon, par.json?.gananciaPct, par.json?.gananciaTope]);
    chk('pedir la cuenta de otro: 404 (como si no existiera)', [404, 404, 404], [
      (await emp1('GET', `/api/mercadolibre/links?cuentaId=${R2.id}`)).status,
      (await emp1('GET', `/api/mercadolibre/mensajes?cuentaId=${A.id}`)).status,
      (await emp1('GET', `/api/mercadolibre/admin/publicaciones?cuentaId=${R2.id}`)).status,
    ]);
    chk('lo mismo con preview, parámetros y reclamos', [404, 404, 404], [
      (await emp1('GET', `/api/mercadolibre/preview?cuentaId=${R2.id}`)).status,
      (await emp1('GET', `/api/mercadolibre/publicar/parametros?cuentaId=${A.id}`)).status,
      (await emp1('GET', `/api/mercadolibre/reclamos?cuentaId=${R2.id}`)).status,
    ]);
    chk('y una cuenta que no existe, igual', 404, (await emp1('GET', '/api/mercadolibre/links?cuentaId=999999999')).status);

    // El vínculo de R1 (MLA9921) lo dejó la sección 3.
    await MercadoLibreLink.create({ businessId: negocio.id, sku: 'QA-RV-2-V', mlItemId: 'MLA9922', mlAccountId: R2.id });
    const links = await emp1('GET', '/api/mercadolibre/links');
    chk('sin pedir cuenta, los vínculos son los de SU cuenta (no los de la principal del dueño)', [['MLA9921']], [links.json.map((l) => l.mlItemId)]);
    const linkAjeno = await MercadoLibreLink.findOne({ where: { mlItemId: 'MLA9922' } });
    chk('borrar un vínculo de otra cuenta: 404 y sigue ahí', [404, 1], [(await emp1('DELETE', `/api/mercadolibre/links/${linkAjeno.id}`)).status, await MercadoLibreLink.count({ where: { id: linkAjeno.id } })]);
    chk('el dueño sí lo puede borrar', 204, (await dueno('DELETE', `/api/mercadolibre/links/${linkAjeno.id}`)).status);

    const mensaje = (cuenta, pack) => ({ businessId: negocio.id, mlAccountId: cuenta.id, mensajeIdMl: `${pack}-m`, packId: pack, pedidoExterno: pack, deQuien: 'comprador', texto: 'hola', enviadoEn: new Date() });
    await MercadoLibreMensaje.bulkCreate([mensaje(R1, '99200901'), mensaje(R2, '99200902')]);
    const recl = (cuenta, id) => ({ businessId: negocio.id, mlAccountId: cuenta.id, reclamoIdMl: id, pedidoExterno: id, estadoMl: 'opened', abiertoEn: new Date() });
    const [rc1, rc2] = await MercadoLibreReclamo.bulkCreate([recl(R1, '99200911'), recl(R2, '99200912')]);
    chk('mensajes: sólo las conversaciones de su cuenta', ['99200901'], (await emp1('GET', '/api/mercadolibre/mensajes')).json.conversaciones.map((c) => c.packId));
    chk('reclamos: sólo los de su cuenta', ['99200911'], (await emp1('GET', '/api/mercadolibre/reclamos')).json.reclamos.map((c) => c.pedidoExterno));
    chk('marcar leída una conversación de otra cuenta no marca nada', [0, null], [(await emp1('POST', '/api/mercadolibre/mensajes/99200902/leido')).json?.marcados, (await MercadoLibreMensaje.findOne({ where: { packId: '99200902' } })).leidoEn]);
    chk('la suya sí', 1, (await emp1('POST', '/api/mercadolibre/mensajes/99200901/leido')).json?.marcados);
    chk('seguir un reclamo de otra cuenta: 404', 404, (await emp1('PATCH', `/api/mercadolibre/reclamos/${rc2.id}`, { nota: 'x' })).status);
    chk('el suyo: 200', 200, (await emp1('PATCH', `/api/mercadolibre/reclamos/${rc1.id}`, { nota: 'x' })).status);

    // ── 8 ───────────────────────────────────────────────────────────
    tit('8. ENVÍOS DEL DÍA Y ETIQUETAS: SÓLO LOS DE SUS CUENTAS');
    const L6 = (await PedidoPlataforma.findAll({ where: { mlAccountId: R1.id, estadoEnvio: 'pendiente' } }))[0];
    const pA = await pedido(A, 'pendiente', null, [[P1.v, 1]]);
    const pR1 = await pedido(R1, 'pendiente', null, [[P1.v, 1]]);
    const pR2 = await pedido(R2, 'pendiente', null, [[P1.v, 1]]);
    const pNull = await pedido(null, 'pendiente', null, [[P1.v, 1]]);
    const todos = [pA, pR1, pR2, pNull].map((p) => p.pedidoExterno).sort();
    const jornada = (s) => s('GET', '/api/envios/del-dia?filtro=para_enviar&diasAdelante=2');
    const jd = (await jornada(dueno)).json;
    const delDueno = idsDe(jd);
    const cuentaDelPedido = Object.fromEntries(jd.paquetes.flatMap((p) => p.ventas.map((x) => [x.pedidoExterno, p.mlAccountId ?? null])));
    chk('el dueño ve los envíos de TODAS las cuentas y los sin cuenta, cada uno con la suya', [true, [A.id, R1.id, R2.id, null]],
      [todos.every((x) => delDueno.includes(x)), [pA, pR1, pR2, pNull].map((p) => cuentaDelPedido[p.pedidoExterno] ?? null)]);
    chk('el revendedor 1: sólo los pedidos de su cuenta (el de antes y el nuevo)', [L6.pedidoExterno, pR1.pedidoExterno].sort(), idsDe((await jornada(emp1)).json));
    chk('el revendedor 2: sólo el suyo', [pR2.pedidoExterno], idsDe((await jornada(emp2)).json));
    const j3 = idsDe((await jornada(emp3)).json);
    chk('un empleado sin alcance ve todo', true, todos.every((x) => j3.includes(x)));
    chk('el PDF de la jornada también sale filtrado (200)', 200, (await emp1('GET', '/api/envios/del-dia/pdf?filtro=para_enviar')).status);
    const etq = (s, ids, extra = '') => s('GET', `/api/envios/etiquetas?envioIds=${ids.join(',')}${extra}`);
    chk('etiquetas de un envío de OTRA cuenta: 404, sin llegar a ML', 404, (await etq(emp1, [pR2.envioId])).status);
    chk('y de uno sin cuenta o de la principal del dueño, también', [404, 404], [(await etq(emp1, [pNull.envioId])).status, (await etq(emp1, [pA.envioId])).status]);
    chk('pidiendo la cuenta de otro: 404', 404, (await etq(emp1, [pR1.envioId], `&cuentaId=${R2.id}`)).status);
    const v = await etq(dueno, [pR1.envioId, pR2.envioId]);
    chk('el dueño con envíos de dos cuentas: 409 con el reparto por cuenta', [409, 'VARIAS_CUENTAS'], [v.status, v.json?.codigo]);
    chk('sincronizar los envíos de la cuenta de otro: 404', 404, (await emp1('POST', `/api/envios/sincronizar?cuentaId=${R2.id}`)).status);

    // ── 9 ───────────────────────────────────────────────────────────
    tit('9. EL STOCK QUE VE: CANTIDADES Y SU MAYORISTA, NUNCA COSTOS');
    const sk = await emp1('GET', '/api/mercadolibre/stock');
    chk('lista lo de su cuenta', [200, ['QA-RV-1-V', 'QA-RV-2-V']], [sk.status, (sk.json?.variantes || []).filter((x) => x.sku.startsWith('QA-RV-')).map((x) => x.sku).sort()]);
    const f1 = sk.json?.variantes?.find((x) => x.sku === 'QA-RV-1-V');
    chk('lo disponible para su cuenta (5 menos el colchón de 1) y su precio mayorista', [4, 10000], [f1?.disponible, f1?.precioMayorista]);
    chk('la variante con mayorista propio: 60.000', 60000, sk.json?.variantes?.find((x) => x.sku === 'QA-RV-2-V')?.precioMayorista);
    chk('sin costo ni precio minorista en ningún renglón', true, (sk.json?.variantes || []).every((x) => !('costo' in x) && !('precioMinorista' in x) && !('stock' in x)));
    chk('el revendedor 2 sólo ve lo asignado a su cuenta', ['QA-RV-1-V'], ((await emp2('GET', '/api/mercadolibre/stock')).json?.variantes || []).filter((x) => x.sku.startsWith('QA-RV-')).map((x) => x.sku));
    chk('el stock de la cuenta de otro: 404', 404, (await emp1('GET', `/api/mercadolibre/stock?cuentaId=${R2.id}`)).status);
    chk('buscar filtra', ['QA-RV-2-V'], ((await emp1('GET', '/api/mercadolibre/stock?buscar=QA-RV-2')).json?.variantes || []).map((x) => x.sku));

    // ── 9b ──────────────────────────────────────────────────────────
    tit('9b. PAUSAR DESDE STOCKER: SÓLO EN SUS CUENTAS');
    // La escritura contra ML va en este proceso (simulado). El server no está simulado: sus rutas se prueban con R1 sin
    // forma de hablar con ML (sin refresh token y vencido), así la pausa responde igual y avisa que ML no se tocó.
    CATALOGOS.get(U.R1).push(pubItem('MLA9930', P2.v.sku, 7));   // suya, mismo SKU que P2 y SIN vincular
    ESCRITURAS.length = 0;
    const pz = await cuentasMl.pausarVariantes(R1, [P1.v.id, P2.v.id], true);
    chk('pausar en R1: cambian las dos variantes que se publican en R1', [ [P1.v.id, P2.v.id].sort((x, y) => x - y), []], [pz.cambiadas.slice().sort((x, y) => x - y), pz.omitidas]);
    chk('el 0 se escribe con el token de R1 en la publicación vinculada', [[0], true], [ESCRITURAS.filter((e) => e.item === 'MLA9921').map((e) => e.cuerpo.available_quantity), ESCRITURAS.every((e) => e.token === `TOKEN-${U.R1}`)]);
    chk('la publicación suya NO vinculada con el mismo SKU no se toca', [], ESCRITURAS.filter((e) => e.item === 'MLA9930'));
    await R1.update({ refreshToken: null, tokenExpiraEn: new Date(Date.now() - 3600e3) });
    const sp = await emp1('GET', '/api/mercadolibre/stock');
    const fp = (sp.json?.variantes || []).find((x) => x.sku === P1.v.sku);
    chk('GET /mercadolibre/stock del revendedor: pausada true, disponible 0 y el id de la variante', [true, 0, P1.v.id], [fp?.pausada, fp?.disponible, fp?.variantId]);
    chk('la cuenta del revendedor 2 no se ve afectada (sigue publicando)', [false, 4], [(await emp2('GET', '/api/mercadolibre/stock')).json?.variantes?.find((x) => x.sku === P1.v.sku)?.pausada, (await emp2('GET', '/api/mercadolibre/stock')).json?.variantes?.find((x) => x.sku === P1.v.sku)?.disponible]);
    const h1 = await emp1('PUT', `/api/mercadolibre/pausas?cuentaId=${R1.id}`, { variantIds: [P1.v.id], pausar: true });
    chk('HTTP: el revendedor pausa en su cuenta: 200 (con ML sin conexión avisa y deja la marca)', [200, [P1.v.id], true], [h1.status, h1.json?.cambiadas, (h1.json?.avisos || []).some((x) => /OJO/.test(x))]);
    chk('HTTP: con la cuenta del dueño: 404', 404, (await emp1('PUT', `/api/mercadolibre/pausas?cuentaId=${A.id}`, { variantIds: [P1.v.id], pausar: true })).status);
    chk('HTTP: con la cuenta del otro revendedor: 404', 404, (await emp1('PUT', `/api/mercadolibre/pausas?cuentaId=${R2.id}`, { variantIds: [P1.v.id], pausar: true })).status);
    chk('HTTP: sin cuentaId: 400 (no cae en la suya ni en la principal)', 400, (await emp1('PUT', '/api/mercadolibre/pausas', { variantIds: [P1.v.id], pausar: true })).status);
    const ho = await emp2('PUT', `/api/mercadolibre/pausas?cuentaId=${R2.id}`, { variantIds: [P2.v.id], pausar: true });
    chk('HTTP: una variante de un producto que no se publica en su cuenta va a omitidas, no se marca', [200, [], [P2.v.id], null], [ho.status, ho.json?.cambiadas, ho.json?.omitidas?.map((o) => o.variantId), (await ProductVariant.findByPk(P2.v.id)).pausadoEnMl?.split(',').filter((x) => x === `mercadolibre:${R2.id}`)[0] ?? null]);
    chk('HTTP: variantIds vacío, o pausar que no es booleano: 400', [400, 400], [
      (await emp1('PUT', `/api/mercadolibre/pausas?cuentaId=${R1.id}`, { variantIds: [], pausar: true })).status,
      (await emp1('PUT', `/api/mercadolibre/pausas?cuentaId=${R1.id}`, { variantIds: [P1.v.id], pausar: 1 })).status]);
    chk('la asignación de productos a cuentas sigue siendo del dueño: GET y PUT dan 403', [403, 403], [
      (await emp1('GET', '/api/mercadolibre/productos/cuentas')).status, (await emp1('PUT', '/api/mercadolibre/productos/cuentas', { cambios: [{ productId: P1.p.id, cuentaIds: [R1.id] }] })).status]);
    chk('y la lista blanca lo dice: pausas sí, la matriz no', [true, false, false], [rutaPermitida('PUT', '/mercadolibre/pausas'), rutaPermitida('GET', '/mercadolibre/productos/cuentas'), rutaPermitida('PUT', '/mercadolibre/productos/cuentas')]);
    // (Pausar, no reanudar: reanudar encola la sincronización del server, que sí llegaría a ML.)
    const hd = await dueno('PUT', `/api/mercadolibre/pausas?cuentaId=${R1.id}`, { variantIds: [P2.v.id], pausar: true });
    chk('el dueño sí puede operar la cuenta del revendedor: pausa P2', [200, [P2.v.id]], [hd.status, hd.json?.cambiadas]);
    await R1.update({ refreshToken: 'R', tokenExpiraEn: new Date(Date.now() + 5 * 3600e3) });
    await cuentasMl.pausarVariantes(R1, [P1.v.id, P2.v.id], false);
    chk('reanudar deja las variantes sin marca', [null, null], [(await ProductVariant.findByPk(P1.v.id)).pausadoEnMl, (await ProductVariant.findByPk(P2.v.id)).pausadoEnMl]);

    // ── 10 ──────────────────────────────────────────────────────────
    tit('10. LO QUE NO ES SUYO ESTÁ CERRADO (403)');
    const cerradas = [
      ['GET', '/api/products'], ['GET', '/api/products/export'], ['GET', '/api/stock/por-local'], ['GET', '/api/stock/movimientos'], ['GET', '/api/sales'],
      ['POST', '/api/sales'], ['GET', '/api/clients'], ['GET', '/api/deposito/lugares'], ['GET', '/api/feria/productos'], ['GET', '/api/employees'], ['GET', '/api/roles'], ['GET', '/api/locations'],
      ['GET', '/api/metrics/products'], ['GET', '/api/payment-methods'], ['POST', `/api/envios/${pR1.id}/despachar`], ['POST', '/api/envios/despachar-varios'],
      ['GET', '/api/online/pedidos'], ['GET', '/api/billing/suscripcion'],
    ];
    const respuestas = [];
    for (const [m, ruta] of cerradas) respuestas.push([m, ruta, (await emp1(m, ruta, m === 'POST' ? {} : undefined)).status]);
    chk('productos, stock, ventas, clientes, depósito, feria (que el cargo de stock sí dejaría), empleados, locales, métricas, despacho y cola: todo 403', [], respuestas.filter(([, , s]) => s !== 403));
    const delMl = [
      ['GET', '/api/mercadolibre/auth-url'], ['DELETE', '/api/mercadolibre/disconnect'], ['PATCH', `/api/mercadolibre/cuentas/${R1.id}`], ['DELETE', `/api/mercadolibre/cuentas/${R1.id}`],
      ['GET', `/api/mercadolibre/cuentas/${R1.id}/liquidacion?desde=2026-12-01&hasta=2026-12-07`], ['GET', `/api/mercadolibre/productos/${P1.p.id}/cuentas`], ['PUT', `/api/mercadolibre/productos/${P1.p.id}/cuentas`],
      ['GET', '/api/mercadolibre/locales'], ['PUT', '/api/mercadolibre/locales'], ['POST', '/api/mercadolibre/importar-pedidos'],
      ['PUT', '/api/mercadolibre/publicar/parametros'], ['PUT', '/api/mercadolibre/publicar/ficha/QA-RV-1'],
      ['GET', '/api/MercadoLibre/Auth-Url'], ['PATCH', `/api/MERCADOLIBRE/cuentas/${R1.id}/`],
    ];
    const rML = [];
    for (const [m, ruta] of delMl) rML.push([m, ruta, (await emp1(m, ruta, m === 'GET' || m === 'DELETE' ? undefined : {})).status]);
    chk('lo de Mercado Libre que es del negocio entero (conectar, desconectar, tipos, liquidación, locales, colchón, fichas): 403, también con otras mayúsculas', [], rML.filter(([, , s]) => s !== 403));
    chk('su cuenta y la del otro siguen conectadas', 2, await MercadoLibreAccount.count({ where: { id: [R1.id, R2.id] } }));
    const yo = await emp1('GET', '/api/auth/me');
    chk('pero se conoce a sí mismo: /auth/me con su alcance', [200, [R1.id]], [yo.status, yo.json?.data?.mlAccountIds]);
    chk('y ve sus sesiones', 200, (await emp1('GET', '/api/account/sesiones')).status);
    chk('el empleado común, con el mismo cargo, entra a lo de siempre (locales de ML)', 200, (await emp3('GET', '/api/mercadolibre/locales')).status);
    chk('y el dueño también', 200, (await dueno('GET', '/api/mercadolibre/locales')).status);

    // ── 11 ──────────────────────────────────────────────────────────
    tit('11. EL ALCANCE SE LEE EN CADA PEDIDO');
    chk('antes: el revendedor 1 ve la cuenta 1', [R1.id], nombresDe(await emp1('GET', '/api/mercadolibre/cuentas')));
    await dueno('PUT', `/api/employees/${a1.json.id}`, { mlAccountIds: [R2.id] });
    chk('el dueño se la cambia y ya ve la otra, sin volver a entrar', [R2.id], nombresDe(await emp1('GET', '/api/mercadolibre/cuentas')));
    chk('y la anterior le da 404', 404, (await emp1('GET', `/api/mercadolibre/links?cuentaId=${R1.id}`)).status);
    await dueno('PUT', `/api/employees/${a1.json.id}`, { mlAccountIds: null });
    const cLibre = nombresDe(await emp1('GET', '/api/mercadolibre/cuentas'));
    chk('sin alcance vuelve a ser un empleado común: ve todas', true, todas.every((id) => cLibre.includes(id)));
    chk('(este cargo sólo ve stock: /products ahora sí)', 200, (await emp1('GET', '/api/products?limit=1')).status);
    await dueno('PUT', `/api/employees/${a1.json.id}`, { mlAccountIds: [R1.id] });
    chk('con el alcance puesto de nuevo vuelve el 403', 403, (await emp1('GET', '/api/products?limit=1')).status);
    chk('el dueño no puede asignarle una cuenta que no existe: 400', 400, (await dueno('PUT', `/api/employees/${a1.json.id}`, { mlAccountIds: [999999999] })).status);
    // Una cuenta que se desconectó después de asignarla queda colgada en la lista: se simula directo en la base.
    await (await Employee.findByPk(a1.json.id)).update({ mlAccountIds: [999999999] });
    chk('una cuenta que ya no existe en la lista: no ve nada (falla cerrado)', [], nombresDe(await emp1('GET', '/api/mercadolibre/cuentas')));
    chk('y tampoco recibe pedidos de otras', [], idsDe((await jornada(emp1)).json));
    chk('/mercadolibre/stock sin cuentas: 404, no la principal del dueño', 404, (await emp1('GET', '/api/mercadolibre/stock')).status);

    // ── 12 ──────────────────────────────────────────────────────────
    tit('12. LA LISTA BLANCA, CÓMO LA LEE EL CANDADO');
    chk('rutas del revendedor', [true, true, true, true], [rutaPermitida('GET', '/mercadolibre/links'), rutaPermitida('POST', '/mercadolibre/publicar'), rutaPermitida('GET', '/envios/del-dia'), rutaPermitida('GET', '/auth/me')]);
    chk('ventas, productos, despachar y cualquier cosa nueva: cerradas', [false, false, false, false], [rutaPermitida('GET', '/sales'), rutaPermitida('GET', '/products'), rutaPermitida('POST', '/envios/5/despachar'), rutaPermitida('GET', '/lo-que-venga')]);
    chk('la ficha se lee pero no se escribe', [true, false], [rutaPermitida('GET', '/mercadolibre/publicar/ficha/X'), rutaPermitida('PUT', '/mercadolibre/publicar/ficha/X')]);
    chk('los vínculos se leen y se borran, pero no se crean a mano (POST /links no valida de quién es el ítem)', [true, false, true], [rutaPermitida('GET', '/mercadolibre/links'), rutaPermitida('POST', '/mercadolibre/links'), rutaPermitida('DELETE', '/mercadolibre/links/5')]);
    chk('un nivel de permiso inventado queda en ninguno (y la herencia sigue andando)', ['ninguno', 'ninguno', 'ver', 'ver'],
      [sanitizarPermisos({ ventas: 'admin' }).ventas, sanitizarPermisos({ ventas: 'admin' }).clientes, sanitizarPermisos({ stock: 'ver' }).stock, sanitizarPermisos({ stock: 'ver' }).deposito]);

    // ── 13 ──────────────────────────────────────────────────────────
    tit('13. RONDA DE PRUEBAS: COLCHÓN, PRINCIPAL, ETIQUETAS, MENSAJES, FICHA Y /LINKS');
    const cuentasDueno = async () => (await dueno('GET', '/api/mercadolibre/cuentas')).json.cuentas;
    const deLaLista = async (id) => (await cuentasDueno()).find((c) => c.id === id);
    // colchon = lo que fijó el dueño (null = de fábrica); colchonEfectivo = lo que rige. El formulario edita el primero.
    chk('de fábrica: sin override, y el efectivo es 0 en la principal y 1 en la del revendedor', [[null, 0], [null, 1]],
      [[(await deLaLista(A.id)).colchon, (await deLaLista(A.id)).colchonEfectivo], [(await deLaLista(R1.id)).colchon, (await deLaLista(R1.id)).colchonEfectivo]]);
    await dueno('PATCH', `/api/mercadolibre/cuentas/${R1.id}`, { colchon: 3 });
    chk('con un colchón fijado: el override y el efectivo coinciden', [3, 3], [(await deLaLista(R1.id)).colchon, (await deLaLista(R1.id)).colchonEfectivo]);
    await dueno('PATCH', `/api/mercadolibre/cuentas/${R1.id}`, { etiqueta: 'Revendedor uno' });
    chk('editar otro dato no toca el override', 3, (await deLaLista(R1.id)).colchon);
    await dueno('PATCH', `/api/mercadolibre/cuentas/${R1.id}`, { colchon: null });
    chk('colchon null vuelve al de fábrica', [null, 1], [(await deLaLista(R1.id)).colchon, (await deLaLista(R1.id)).colchonEfectivo]);
    const deEmp2 = (await emp2('GET', '/api/mercadolibre/cuentas')).json.cuentas[0];
    chk('el revendedor no ve ni el override ni el efectivo', [null, null], [deEmp2.colchon, deEmp2.colchonEfectivo]);

    // Mensajes y reclamos: con ?cuentaId= sólo cuenta esa cuenta (el dueño no tiene alcance que lo limite).
    chk('marcar leída con la cuenta equivocada no marca nada', [0, null], [(await dueno('POST', `/api/mercadolibre/mensajes/99200902/leido?cuentaId=${R1.id}`)).json?.marcados, (await MercadoLibreMensaje.findOne({ where: { packId: '99200902' } })).leidoEn]);
    chk('con la cuenta de la conversación sí', 1, (await dueno('POST', `/api/mercadolibre/mensajes/99200902/leido?cuentaId=${R2.id}`)).json?.marcados);
    chk('seguir un reclamo con la cuenta equivocada: 404; con la suya: 200', [404, 200], [
      (await dueno('PATCH', `/api/mercadolibre/reclamos/${rc2.id}?cuentaId=${R1.id}`, { nota: 'y' })).status,
      (await dueno('PATCH', `/api/mercadolibre/reclamos/${rc2.id}?cuentaId=${R2.id}`, { nota: 'y' })).status]);

    // Un id que no es un número es un producto que no existe, no un 500; y la lista de cuentas no admite listas anidadas.
    chk('productos/abc y productos/0: 404', [404, 404, 404, 404], [
      (await dueno('GET', '/api/mercadolibre/productos/abc/cuentas')).status, (await dueno('GET', '/api/mercadolibre/productos/0/cuentas')).status,
      (await dueno('PUT', '/api/mercadolibre/productos/abc/cuentas', { cuentaIds: [A.id] })).status, (await dueno('PUT', '/api/mercadolibre/productos/0/cuentas', { cuentaIds: [A.id] })).status]);
    chk('cuentaIds con una lista adentro: 400, y no se asignó nada', [400, 0], [
      (await dueno('PUT', `/api/mercadolibre/productos/${P1.p.id}/cuentas`, { cuentaIds: [[A.id]] })).status, await ProductoCuentaMl.count({ where: { productId: P1.p.id, mlAccountId: A.id } })]);

    // /auth/me y la ficha (S-10): el revendedor 2 sólo tiene asignado QA-RV-1.
    const yo2 = (await emp2('GET', '/api/auth/me')).json;
    chk('/auth/me del revendedor: del negocio sólo el nombre (ni CUIT, ni teléfono, ni emisor)', [['id', 'nombreNegocio']], [Object.keys(yo2?.negocio || {}).sort()]);
    chk('/auth/me del empleado común sigue trayendo el CUIT', true, 'cuit' in ((await emp3('GET', '/api/auth/me')).json?.negocio || {}));
    chk('la ficha de un producto asignado se lee; la de uno que no es de su cuenta, 404 (igual que uno inexistente: no confirma qué SKU existen)', [200, 404, 404], [
      (await emp2('GET', '/api/mercadolibre/publicar/ficha/QA-RV-1')).status, (await emp2('GET', '/api/mercadolibre/publicar/ficha/QA-RV-2')).status,
      (await emp2('GET', '/api/mercadolibre/publicar/ficha/QA-RV-NO-EXISTE')).status]);

    // S-02/S-04: el revendedor no crea vínculos con POST /links (su camino validado es /admin/vinculo).
    await (await Employee.findByPk(a1.json.id)).update({ mlAccountIds: [R1.id] });
    chk('POST /links del revendedor: 403 y no se creó nada', [403, 0], [
      (await emp1('POST', '/api/mercadolibre/links', { sku: 'QA-RV-1-V', mlItemId: 'MLA99239' })).status, await MercadoLibreLink.count({ where: { mlItemId: 'MLA99239' } })]);
    chk('el dueño sí puede', 201, (await dueno('POST', '/api/mercadolibre/links', { sku: 'QA-RV-1-V', mlItemId: 'MLA99239' })).status);

    // A1-02: una cuenta de revendedor con la prioridad más baja no es la principal.
    await dueno('PATCH', `/api/mercadolibre/cuentas/${A.id}`, { prioridad: 5 });
    await dueno('PATCH', `/api/mercadolibre/cuentas/${R1.id}`, { prioridad: 1 });
    const flags = (await cuentasDueno()).filter((c) => [A.id, R1.id].includes(c.id)).map((c) => [c.id, c.principal]).sort((x, y) => x[0] - y[0]);
    chk('con el revendedor en prioridad 1, la principal sigue siendo la propia', [[A.id, true], [R1.id, false]].sort((x, y) => x[0] - y[0]), flags);
    chk('y cuentaPrincipal también (las rutas del dueño sin cuentaId operan la suya)', A.id, (await cuentasMl.cuentaPrincipal(negocio.id)).id);
    chk('/status trae arriba los datos de la principal', A.nickname, (await dueno('GET', '/api/mercadolibre/status')).json?.nickname);
    await dueno('PATCH', `/api/mercadolibre/cuentas/${A.id}`, { prioridad: 1 });
    await dueno('PATCH', `/api/mercadolibre/cuentas/${R1.id}`, { prioridad: 3 });

    // A1-04 / A1-05: etiquetas.
    chk('?cuentaId=abc y ?cuentaId=0 no son "no mandé nada": 404', [404, 404], [
      (await etq(dueno, [pR1.envioId], '&cuentaId=abc')).status, (await etq(dueno, [pR1.envioId], '&cuentaId=0')).status]);
    const Z = await mkCuenta(negocio.id, U.Z, { prioridad: 9 });
    const pZ = await pedido(Z, 'pendiente', null, [[P1.v, 1]]);
    await cuentasMl.desconectar(negocio.id, Z.id, { forzar: true });
    const eZ = await etq(dueno, [pZ.envioId]);
    chk('etiquetas de un envío de una cuenta que ya se desconectó: 409, no 500', [409, true], [eZ.status, /ya no está conectada/.test(eZ.json?.message || '')]);

    // S-01: desconectar la cuenta del revendedor sin editar antes al empleado.
    const A0 = await MercadoLibreAccount.findByPk(A.id);
    chk('antes de desconectar, el revendedor 1 ve su cuenta', [R1.id], nombresDe(await emp1('GET', '/api/mercadolibre/cuentas')));
    chk('con pedidos sin despachar la desconexión se corta (409): su reserva no se puede perder de vista', 409, (await dueno('DELETE', `/api/mercadolibre/cuentas/${R1.id}`)).status);
    await PedidoPlataforma.update({ estadoEnvio: 'despachado' }, { where: { mlAccountId: R1.id } });
    chk('despachados sus pedidos, el dueño desconecta la cuenta del revendedor', 200, (await dueno('DELETE', `/api/mercadolibre/cuentas/${R1.id}`)).status);
    chk('su alcance queda en [] (nunca null: lo volvería un empleado común), y el del otro revendedor, intacto', ['[]', JSON.stringify([R2.id])], [
      (await Employee.findByPk(a1.json.id)).getDataValue('mlAccountIds'), (await Employee.findByPk(a2.json.id)).getDataValue('mlAccountIds')]);
    chk('GET /employees lo dice igual', [[], [R2.id]], [(await dueno('GET', '/api/employees')).json.find((e) => e.id === a1.json.id)?.mlAccountIds, (await dueno('GET', '/api/employees')).json.find((e) => e.id === a2.json.id)?.mlAccountIds]);
    const tras = {
      links: (await emp1('GET', '/api/mercadolibre/links')).status,
      sync: (await emp1('POST', '/api/mercadolibre/sync', {})).status,
      estado: (await emp1('POST', '/api/mercadolibre/admin/estado', { mlItemIds: ['MLA9921'], estado: 'paused' })).status,
      publicar: (await emp1('POST', '/api/mercadolibre/publicar', { productos: [{ skuAgrupador: 'QA-RV-1' }] })).status,
      stock: (await emp1('GET', '/api/mercadolibre/stock')).status,
    };
    chk('sin cuenta, /links, /sync, /admin/estado, /publicar y /stock: 404 (no caen en la principal del dueño)', { links: 404, sync: 404, estado: 404, publicar: 404, stock: 404 }, tras);
    const A1 = await MercadoLibreAccount.findByPk(A.id);
    chk('la cuenta del dueño ni se enteró (ni sincronizó ni anotó un error: el server no habla con ML en estas pruebas, así que el 404 es lo que prueba que no llegó a la principal)', [A0.ultimaSync?.getTime?.() ?? null, A0.ultimoError], [A1.ultimaSync?.getTime?.() ?? null, A1.ultimoError]);
    chk('y el otro revendedor sigue viendo la suya', [R2.id], nombresDe(await emp2('GET', '/api/mercadolibre/cuentas')));
  } finally {
    tit('Limpieza');
    await limpiar();
    chk('no queda ninguna cuenta de prueba', 0, await MercadoLibreAccount.count({ where: { mlUserId: Object.values(U) } }));
    chk('ni sus pedidos', 0, await PedidoPlataforma.count({ where: { pedidoExterno: { [Op.like]: '9920%' } } }));
    chk('ni los empleados', 0, await Employee.count({ where: { email: { [Op.like]: '%.rv@test.local' } } }));
    chk('ni el negocio de prueba', 0, await Business.count({ where: { email: EMAIL_X } }));
    ml.marcarParaSync = sinAvisos;
  }

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
