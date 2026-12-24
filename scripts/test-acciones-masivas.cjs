/*
 * Acciones masivas sobre variantes del listado de Stock: stock mínimo / margen ML, eliminar varias y precios masivo,
 * con ML simulado y pasando por los controladores reales (más la ruta por HTTP para el orden de rutas, la sesión y el permiso).
 *
 * Uso (base descartable): correr-qa-ml.sh acciones-masivas
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const Module = require('module');
process.env.ML_SYNC_DEMORA_MS = '3600000';
process.env.AVISO_STOCK_MAX_ESPERA_MS = '3600000';

const ESCRITURAS = [];            // { item, cuerpo, token }
const CATALOGOS = new Map();      // mlUserId → [publicaciones]
const BUSQUEDAS = [];             // mlUserId de cada listado de la cuenta
const FALLA = { put: false };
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
        BUSQUEDAS.push(buscar[1]);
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
      if (FALLA.put) { const e = new Error('ML caído'); e.response = { status: 500, data: {} }; throw e; }
      const item = (url.match(/\/items\/([^/?]+)/) || [])[1];
      ESCRITURAS.push({ item, cuerpo, token: tokenDe(cfg) });
      const pub = todas().find((p) => p.id === item);
      if (pub && cuerpo.available_quantity !== undefined) pub.available_quantity = cuerpo.available_quantity;
      return { data: pub || {} };
    },
    post: async () => ({ data: { id: 'MLA-NUEVA', title: 'x' } }),
    create: () => cliente,
  };
  return cliente;
};

const { Op } = require('sequelize');
const {
  Business, BusinessLocation, Product, ProductVariant, VariantStock, StockMovement, MercadoLibreAccount, MercadoLibreLink, ProductoCuentaMl,
  PackComponente, Role, Employee, PrecioCambio, PrecioCambioDetalle,
} = require('../src/models');
const stock = require('../src/services/stockService');
const cuentasMl = require('../src/services/mercadolibreCuentasService');
const sesiones = require('../src/services/sesionesService');
const ctrl = require('../src/controllers/productController');

const API = process.env.API || 'http://localhost:3000';
let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; }
  else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

const U = { A: '995000001', B: '995000002' };
const PREFIJO = 'QA-AM-';
const pub = (id, sku, cant = 0) => ({ id, title: `Pub ${id}`, seller_custom_field: sku, available_quantity: cant, status: 'active', variations: [], attributes: [] });

(async () => {
  let lotes = 0;
  const avisarLoteReal = stock.avisarLote;
  stock.avisarLote = (...a) => { lotes++; return avisarLoteReal(...a); };

  const negocio = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const local = await BusinessLocation.findOne({ where: { businessId: negocio.id, tipo: 'local', abasteceOnline: true, activo: true } });
  const SUF = Date.now();
  const roles = [], empleados = [];
  const cabeceras = [];

  const limpiar = async () => {
    const cuentas = await MercadoLibreAccount.findAll({ where: { mlUserId: Object.values(U) } });
    await MercadoLibreLink.destroy({ where: { mlAccountId: cuentas.map((c) => c.id) } });
    await ProductoCuentaMl.destroy({ where: { mlAccountId: cuentas.map((c) => c.id) } });
    await MercadoLibreAccount.destroy({ where: { id: cuentas.map((c) => c.id) } });
    const vs = await ProductVariant.findAll({ where: { sku: { [Op.like]: `${PREFIJO}%` } } });
    const ids = vs.map((v) => v.id);
    await PackComponente.destroy({ where: { [Op.or]: [{ packVariantId: ids }, { componenteVariantId: ids }] } });
    await StockMovement.destroy({ where: { productVariantId: ids } });
    await VariantStock.destroy({ where: { productVariantId: ids } });
    await PrecioCambioDetalle.destroy({ where: { precioCambioId: cabeceras } });
    await PrecioCambio.destroy({ where: { id: cabeceras } });
    await ProductVariant.destroy({ where: { id: ids } });
    await Product.destroy({ where: { sku: { [Op.like]: `${PREFIJO}%` } } });
    await Employee.destroy({ where: { id: empleados } });
    await Role.destroy({ where: { id: roles } });
  };
  await limpiar();

  const mkProducto = async (sku, n = 1) => {
    const p = await Product.create({ businessId: negocio.id, sku, skuAgrupador: sku, titulo: `QA ${sku}`, precioMinorista: 100, precioMayorista: 80, costo: 40, activo: true });
    const vs = [];
    for (let i = 1; i <= n; i++) {
      const v = await ProductVariant.create({ productId: p.id, businessId: negocio.id, sku: `${sku}-V${i}`, variante1Nombre: 'N', variante1Valor: String(i), stock: 0, stockMinimo: 1, margenMl: 0 });
      await stock.mover({ variantId: v.id, businessId: negocio.id, locationId: local.id, delta: 5, tipo: 'ingreso', motivo: 'QA acciones masivas' });
      vs.push(v);
    }
    return { p, vs, v: vs[0] };
  };
  const mkCuenta = (mlUserId, extra = {}) => MercadoLibreAccount.create({
    businessId: negocio.id, mlUserId, nickname: `QA_${mlUserId}`, accessToken: `TOKEN-${mlUserId}`, refreshToken: 'R',
    tokenExpiraEn: new Date(Date.now() + 5 * 3600e3), ...extra,
  });
  const llamar = async (fn, body, businessId = negocio.id) => {
    let status = 200, json;
    const res = { status(c) { status = c; return res; }, json(j) { json = j; return res; } };
    await fn({ auth: { businessId }, params: {}, body }, res, (e) => { throw e; });
    return { status, json };
  };
  const fila = (v) => ProductVariant.findByPk(v.id);
  const empezar = () => { ESCRITURAS.length = 0; BUSQUEDAS.length = 0; lotes = 0; };
  const cantidadEn = (token, item) => ESCRITURAS.filter((e) => e.token === `TOKEN-${token}` && e.item === item).map((e) => e.cuerpo.available_quantity);

  try {
    const P1 = await mkProducto(`${PREFIJO}1`, 2);
    const P2 = await mkProducto(`${PREFIJO}2`, 2);
    const P3 = await mkProducto(`${PREFIJO}3`, 2);
    const P4 = await mkProducto(`${PREFIJO}4`, 2);
    const todos = [...P1.vs, ...P2.vs, ...P3.vs, ...P4.vs];

    tit('1. STOCK MÍNIMO Y MARGEN ML');
    empezar();
    const elegidas = [P1.vs[0], P1.vs[1], P2.vs[0]];
    const r1 = await llamar(ctrl.editarVariantesMasivo, { variantIds: elegidas.map((v) => v.id), stockMinimo: 7, margenMl: 3 });
    chk('contesta 200 con lo cambiado', [200, 3, 0], [r1.status, r1.json.cambiadas, r1.json.ignoradas]);
    chk('las elegidas (de 2 productos) quedan con los dos valores', [[7, 3], [7, 3], [7, 3]], await Promise.all(elegidas.map(async (v) => { const f = await fila(v); return [f.stockMinimo, f.margenMl]; })));
    chk('las no elegidas no cambian', [[1, 0], [1, 0], [1, 0]], await Promise.all([P2.vs[1], P3.vs[0], P4.vs[0]].map(async (v) => { const f = await fila(v); return [f.stockMinimo, f.margenMl]; })));
    chk('con margenMl: una sola avisarLote', 1, lotes);

    empezar();
    const r2 = await llamar(ctrl.editarVariantesMasivo, { variantIds: [P1.vs[0].id], stockMinimo: 9 });
    const f2 = await fila(P1.vs[0]);
    chk('con sólo stockMinimo: el margen no cambia', [9, 3], [f2.stockMinimo, f2.margenMl]);
    chk('con sólo stockMinimo: no se avisa a los canales', [200, 0], [r2.status, lotes]);
    await llamar(ctrl.editarVariantesMasivo, { variantIds: [P1.vs[0].id], margenMl: 0 });
    chk('sólo margenMl (0 vale): el stock mínimo no cambia', [9, 0], [(await fila(P1.vs[0])).stockMinimo, (await fila(P1.vs[0])).margenMl]);

    tit('2. MASIVO: ENTRADAS INVÁLIDAS (400)');
    const id1 = P1.vs[0].id;
    const malos = {
      'sin campos': { variantIds: [id1] },
      'stockMinimo negativo': { variantIds: [id1], stockMinimo: -1 },
      'margenMl decimal': { variantIds: [id1], margenMl: 1.5 },
      'stockMinimo texto': { variantIds: [id1], stockMinimo: '5' },
      'margenMl null': { variantIds: [id1], margenMl: null },
      'stockMinimo pasa el tope': { variantIds: [id1], stockMinimo: 100001 },
      'lista vacía': { variantIds: [], stockMinimo: 1 },
      '501 ids': { variantIds: Array.from({ length: 501 }, (_, i) => i + 1), stockMinimo: 1 },
      'id no entero': { variantIds: [1.5], stockMinimo: 1 },
      'id texto': { variantIds: ['1; DROP'], stockMinimo: 1 },
      'id más grande que un INTEGER': { variantIds: [99999999999], stockMinimo: 1 },
      'sin variantIds': { stockMinimo: 1 },
    };
    for (const [nombre, body] of Object.entries(malos)) chk(`${nombre} → 400`, 400, (await llamar(ctrl.editarVariantesMasivo, body)).status);
    chk('eliminar: lista vacía, 501 ids, id enorme y texto → 400', [400, 400, 400, 400], [
      (await llamar(ctrl.eliminarVariantes, { variantIds: [] })).status,
      (await llamar(ctrl.eliminarVariantes, { variantIds: malos['501 ids'].variantIds })).status,
      (await llamar(ctrl.eliminarVariantes, { variantIds: [99999999999] })).status,
      (await llamar(ctrl.eliminarVariantes, { variantIds: ['3'] })).status,
    ]);
    chk('nada de eso tocó la variante', [9, 0], [(await fila(P1.vs[0])).stockMinimo, (await fila(P1.vs[0])).margenMl]);

    tit('3. OTRO NEGOCIO: NADA CAMBIA');
    const aj1 = await llamar(ctrl.editarVariantesMasivo, { variantIds: [P2.vs[0].id], stockMinimo: 55 }, -1);
    chk('masivo: 0 cambiadas y 1 ignorada', [0, 1], [aj1.json.cambiadas, aj1.json.ignoradas]);
    const aj2 = await llamar(ctrl.eliminarVariantes, { variantIds: [P2.vs[0].id] }, -1);
    chk('eliminar: 0 eliminadas y 1 ignorada', [0, 1], [aj2.json.eliminadas, aj2.json.ignoradas]);
    const f3 = await fila(P2.vs[0]);
    chk('la variante sigue activa, con su SKU y su stock mínimo', [true, `${PREFIJO}2-V1`, 7], [f3.activo, f3.sku, f3.stockMinimo]);

    tit('4. PRECIOS MASIVO (el existente) CON VARIANTES DE DOS PRODUCTOS');
    const antes = await PrecioCambio.count({ where: { businessId: negocio.id } });
    const ultima = (await PrecioCambio.max('id')) || 0; // la limpieza borra sólo lo que crea este test
    const rp = await llamar(ctrl.preciosMasivo, { items: [{ variantId: P3.vs[0].id, precioMinorista: 150 }, { variantId: P4.vs[0].id, precioMinorista: 150, precioMayorista: 120 }] });
    const nuevas = await PrecioCambio.findAll({ where: { businessId: negocio.id, origen: 'variantes' }, order: [['id', 'DESC']], limit: 1 });
    cabeceras.push(...nuevas.map((c) => c.id));
    chk('aplica las dos', [200, 2], [rp.status, rp.json.aplicadas]);
    chk('deja UNA cabecera de historial', antes + 1, await PrecioCambio.count({ where: { businessId: negocio.id } }));
    chk('con tres filas de detalle', 3, await PrecioCambioDetalle.count({ where: { precioCambioId: nuevas[0].id } }));
    await llamar(ctrl.preciosMasivo, { items: [{ variantId: P3.vs[0].id, precioMinorista: null }] });
    cabeceras.push(...(await PrecioCambio.findAll({ where: { businessId: negocio.id, origen: 'variantes', id: { [Op.gt]: ultima } }, attributes: ['id'] })).map((c) => c.id));
    chk('null vuelve a heredar', [null, 150], [(await fila(P3.vs[0])).precioMinorista, Number((await fila(P4.vs[0])).precioMinorista)]);

    tit('5. ELIMINAR VARIAS, CON MERCADO LIBRE');
    const A = await mkCuenta(U.A, { prioridad: 1, syncActiva: true });
    const B = await mkCuenta(U.B, { prioridad: 2, syncActiva: false });
    for (const P of [P1, P2, P3, P4]) await cuentasMl.asignarCuentas(P.p.id, [A.id, B.id], { businessId: negocio.id, ponerEnCero: false });
    CATALOGOS.set(U.A, todos.map((v, i) => pub(`MLA96${i}`, v.sku, 5)));
    CATALOGOS.set(U.B, todos.map((v, i) => pub(`MLA97${i}`, v.sku, 4)));
    const itemA = (v) => `MLA96${todos.indexOf(v)}`;
    const itemB = (v) => `MLA97${todos.indexOf(v)}`;

    // Una sola variante: es la vara para saber cuántos listados hace un recorrido de ML.
    empezar();
    const uno = await llamar(ctrl.eliminarVariantes, { variantIds: [P4.vs[1].id] });
    const listadosDeUna = BUSQUEDAS.length;
    chk('una sola: se elimina', [1, 0, 0], [uno.json.eliminadas, uno.json.fallidas.length, uno.json.ignoradas]);

    empezar();
    const trio = [P1.vs[0], P1.vs[1], P2.vs[0]];
    const ante = await Promise.all(trio.map(async (v) => (await VariantStock.findOne({ where: { productVariantId: v.id, locationId: local.id } })).stock));
    const movs = await StockMovement.count({ where: { productVariantId: trio.map((v) => v.id) } });
    const r5 = await llamar(ctrl.eliminarVariantes, { variantIds: trio.map((v) => v.id) });
    chk('elimina las 3 de 2 productos', [3, [], 0, 0], [r5.json.eliminadas, r5.json.fallidas, r5.json.apartadas, r5.json.ignoradas]);
    const despues = await Promise.all(trio.map(fila));
    chk('quedan inactivas, con SKU de baja y stock 0', [[false, false, false], [true, true, true], [0, 0, 0]],
      [despues.map((v) => v.activo), despues.map((v, i) => v.sku === `${trio[i].sku}-BAJA${v.id}`), despues.map((v) => v.stock)]);
    chk('conserva sus movimientos (y suma el de la baja)', true, (await StockMovement.count({ where: { productVariantId: trio.map((v) => v.id) } })) > movs && ante.every((n) => n === 5));
    chk('las no elegidas siguen activas', [true, true], [(await fila(P2.vs[1])).activo, (await fila(P3.vs[0])).activo]);
    chk('A y B: lo publicado de las 3 queda en 0', [[0], [0], [0], [0], [0], [0]],
      [...trio.map((v) => cantidadEn(U.A, itemA(v))), ...trio.map((v) => cantidadEn(U.B, itemB(v)))]);
    chk('A y B: lo de las demás no se toca', [], ESCRITURAS.filter((e) => [P2.vs[1], P3.vs[0], P3.vs[1], P4.vs[0]].some((v) => [itemA(v), itemB(v)].includes(e.item))));
    chk('un recorrido de ML para las 3 (los mismos listados que para 1)', listadosDeUna, BUSQUEDAS.length);
    chk('una sola avisarLote para todo el lote', 1, lotes);

    tit('6. ELIMINAR: PACK ACTIVO Y UNIDADES APARTADAS');
    const pack = await ProductVariant.create({ productId: P3.p.id, businessId: negocio.id, sku: `${PREFIJO}3-PACK`, esPack: true, stock: 0 });
    await PackComponente.create({ businessId: negocio.id, packVariantId: pack.id, componenteVariantId: P3.vs[0].id, cantidad: 2 });
    CATALOGOS.get(U.A).pop();
    chk('reserva 2 unidades de una variante', true, await stock.reservar(P3.vs[1].id, local.id, negocio.id, 2));
    empezar();
    const r6 = await llamar(ctrl.eliminarVariantes, { variantIds: [P3.vs[0].id, P3.vs[1].id] });
    chk('la del pack va a fallidas con su motivo y la otra se elimina', [1, 1, `${PREFIJO}3-V1`, true], [r6.json.eliminadas, r6.json.fallidas.length, r6.json.fallidas[0]?.sku, /parte del pack/.test(r6.json.fallidas[0]?.motivo || '')]);
    chk('la del pack sigue activa', true, (await fila(P3.vs[0])).activo);
    chk('conserva lo apartado y lo avisa', [2, true, 2], [r6.json.apartadas, r6.json.avisos.some((a) => /2 unidad/.test(a)), (await fila(P3.vs[1])).stock]);
    await stock.liberarReserva(P3.vs[1].id, local.id, negocio.id, 2);

    tit('7. ELIMINAR: REPETIDO Y ML CAÍDO');
    const rep = await llamar(ctrl.eliminarVariantes, { variantIds: trio.map((v) => v.id) });
    chk('repetir el pedido: todas ignoradas', [0, 3], [rep.json.eliminadas, rep.json.ignoradas]);
    FALLA.put = true;
    const caida = await llamar(ctrl.eliminarVariantes, { variantIds: [P2.vs[1].id] });
    FALLA.put = false;
    chk('con ML caído elimina igual y avisa', [1, false, true], [caida.json.eliminadas, (await fila(P2.vs[1])).activo, caida.json.avisos.some((a) => /OJO/.test(a))]);

    tit('8. POR HTTP: ORDEN DE RUTAS, SESIÓN Y PERMISO');
    const reqFalso = { headers: { 'user-agent': 'qa-acciones-masivas' }, ip: '127.0.0.1' };
    const bearer = (tok) => ({ Authorization: `Bearer ${tok}` });
    const duenio = bearer(await sesiones.abrir(reqFalso, { type: 'business', businessId: negocio.id }));
    const empleado = async (nombre, permisos) => {
      const cargo = await Role.create({ businessId: negocio.id, nombre: `QA am ${nombre} ${SUF}`, permisos });
      const emp = await Employee.create({
        businessId: negocio.id, roleId: cargo.id, dni: `${SUF}`.slice(-7) + nombre.length, nombre, apellido: 'AM',
        email: `qa.am.${nombre}.${SUF}@stocker.test`, passwordHash: 'x', activo: true,
      });
      roles.push(cargo.id); empleados.push(emp.id);
      return bearer(await sesiones.abrir(reqFalso, { type: 'employee', businessId: negocio.id, employeeId: emp.id, roleId: cargo.id }));
    };
    const soloVer = await empleado('Ver', { stock: 'ver' });
    const api = async (auth, metodo, ruta, cuerpo) => {
      await new Promise((r) => setTimeout(r, 60));
      const r = await fetch(`${API}/api${ruta}`, { method: metodo, headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(cuerpo) });
      let json = null; try { json = await r.json(); } catch { /* sin cuerpo */ }
      return { status: r.status, json };
    };
    const vacio = await api(duenio, 'PUT', '/products/variants/masivo', {});
    chk('PUT masivo con cuerpo vacío da el 400 de "entre 1 y 500", no el 404 de :variantId', [400, 'Mandá entre 1 y 500 variantes.'], [vacio.status, vacio.json?.message]);
    chk('sin sesión: 401 en las dos rutas', [401, 401], [(await api({}, 'PUT', '/products/variants/masivo', { variantIds: [1], stockMinimo: 1 })).status, (await api({}, 'POST', '/products/variants/eliminar', { variantIds: [1] })).status]);
    chk('con sólo "ver" stock: 403 en las dos rutas', [403, 403], [(await api(soloVer, 'PUT', '/products/variants/masivo', { variantIds: [1], stockMinimo: 1 })).status, (await api(soloVer, 'POST', '/products/variants/eliminar', { variantIds: [1] })).status]);
    const real = await api(duenio, 'PUT', '/products/variants/masivo', { variantIds: [P4.vs[0].id], stockMinimo: 4 });
    chk('el dueño lo hace de verdad', [200, 1, 4], [real.status, real.json?.cambiadas, (await fila(P4.vs[0])).stockMinimo]);

    tit('9. PRODUCTO ENTERO MARCADO (todas sus variantes): PAUSAR, REACTIVAR, STOCK MÍNIMO Y ELIMINAR');
    const P5 = await mkProducto(`${PREFIJO}5`, 3);
    const P6 = await mkProducto(`${PREFIJO}6`, 1);
    const ids5 = P5.vs.map((v) => v.id);
    const prod = async (P) => (await Product.findByPk(P.p.id)).pausado;
    const pausadas = async (P) => (await Promise.all(P.vs.map(fila))).map((v) => v.pausado);
    const r9 = await api(duenio, 'PUT', '/products/pausa', { productIds: [P5.p.id, 999999999], pausado: true });
    chk('PUT /products/pausa por HTTP: 200 (no lo toma /products/:id) y cuenta la ignorada', [200, 1, 1], [r9.status, r9.json?.cambiados, r9.json?.ignorados]);
    chk('el producto marcado queda pausado y no los otros', [true, false], [await prod(P5), await prod(P6)]);
    chk('sus variantes no se tocan (la pausa del producto las pone en 0 en los canales)', [false, false, false], await pausadas(P5));
    const r9b = await api(duenio, 'PUT', '/products/pausa', { productIds: [P5.p.id], pausado: false });
    chk('reactivar el producto: vuelve a no estar pausado', [200, false], [r9b.status, await prod(P5)]);
    chk('sin "pausado": 400', 400, (await api(duenio, 'PUT', '/products/pausa', { productIds: [P5.p.id] })).status);
    chk('lista vacía: 400', 400, (await api(duenio, 'PUT', '/products/pausa', { productIds: [], pausado: true })).status);
    chk('ids no numéricos: 400', 400, (await api(duenio, 'PUT', '/products/pausa', { productIds: ['1; DROP'], pausado: true })).status);
    chk('sin sesión: 401; con sólo "ver": 403', [401, 403], [(await api({}, 'PUT', '/products/pausa', { productIds: [1], pausado: true })).status, (await api(soloVer, 'PUT', '/products/pausa', { productIds: [1], pausado: true })).status]);
    const ajeno = await llamar(ctrl.pausarProductos, { productIds: [P5.p.id], pausado: true }, -1);
    chk('otro negocio: no toca nada', [0, 1, false], [ajeno.json.cambiados, ajeno.json.ignorados, await prod(P5)]);
    // Reactivar un producto pausado entero junto con sus variantes pausadas a mano (lo que manda la barra).
    await P5.p.update({ pausado: true }); await ProductVariant.update({ pausado: true }, { where: { id: ids5[0] } });
    await llamar(ctrl.pausarProductos, { productIds: [P5.p.id], pausado: false });
    await llamar(ctrl.pausarVariantes, { variantIds: ids5, pausado: false });
    chk('reactivar todo el producto: se levantan la pausa del producto y la de sus variantes', [false, [false, false, false]], [await prod(P5), await pausadas(P5)]);
    const r9c = await llamar(ctrl.editarVariantesMasivo, { variantIds: ids5, stockMinimo: 6 });
    chk('stock mínimo a las 3 variantes del producto', [3, [6, 6, 6]], [r9c.json.cambiadas, (await Promise.all(P5.vs.map(fila))).map((v) => v.stockMinimo)]);
    const r9d = await llamar(ctrl.eliminarVariantes, { variantIds: ids5 });
    chk('eliminar las 3 variantes del producto', [3, 0, [false, false, false]], [r9d.json.eliminadas, r9d.json.fallidas.length, (await Promise.all(P5.vs.map(fila))).map((v) => v.activo)]);
  } catch (e) {
    console.log('\x1b[31mEXPLOTÓ\x1b[0m', e);
    ko++;
  }

  tit('Limpieza');
  await limpiar();
  chk('no queda ninguna cuenta ni producto de prueba', [0, 0], [await MercadoLibreAccount.count({ where: { mlUserId: Object.values(U) } }), await Product.count({ where: { sku: { [Op.like]: `${PREFIJO}%` } } })]);

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
