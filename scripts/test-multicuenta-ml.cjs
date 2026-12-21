/*
 * Varias cuentas de Mercado Libre por negocio.
 *
 * Lo que se comprueba:
 *
 *   · Con UNA cuenta todo anda como antes (cantidades completas, sin colchón).
 *   · Cada cuenta es de un vendedor distinto: la sincronización de una no toca las publicaciones de otra, y
 *     cada pedido entra a la cuenta que lo recibió (la notificación trae el user_id).
 *   · El colchón le saca las últimas unidades a las cuentas secundarias, y si dos cuentas se pelean la última
 *     unidad se acepta una y la otra se rechaza con el motivo "cancelar en la cuenta X".
 *   · Un producto va a hasta 3 cuentas, aun con dos pedidos que lo asignan a la vez; sin asignación va sólo a
 *     la principal; al sacarlo de una cuenta, esa publicación queda en 0.
 *   · Una cuenta de revendedor sólo toca lo vinculado a mano: lo detectado por SKU, nunca.
 *   · OAuth: suma cuentas (tope de 5), reconecta la misma, y a un vendedor de otro negocio lo rechaza con
 *     ML_EN_OTRO_NEGOCIO hasta que el usuario acepta pasarlo (`mover` firmado en el state); si ese negocio ya no existe, pasa sola.
 *   · Un negocio no ve ni toca las cuentas de otro; el relleno del arranque completa lo anterior.
 *
 * ML se simula (axios por Module._load): dos vendedores con su propio catálogo, y cada escritura queda anotada
 * con el token que la hizo, que es lo que dice QUÉ cuenta la mandó.
 *
 * Uso:  node scripts/test-multicuenta-ml.cjs   (con ML_CLIENT_ID/SECRET/REDIRECT_URI cargados)
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const Module = require('module');

const ESCRITURAS = [];            // { item, cuerpo, token }
const CATALOGOS = new Map();      // mlUserId → [publicaciones]
const ORDENES = new Map();        // id de orden → orden
const PERFILES = new Map();       // code → { user_id, nickname }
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
      if (url.includes('/users/me')) return { data: PERFILES.get(tokenDe(cfg)) || {} };
      const orden = url.match(/\/orders\/(\d+)/);
      if (orden && ORDENES.has(orden[1])) return { data: ORDENES.get(orden[1]) };
      const e = new Error(`404 simulado para ${url}`); e.response = { status: 404 }; throw e;
    },
    put: async (url, cuerpo, cfg) => {
      const item = (url.match(/\/items\/([^/?]+)/) || [])[1];
      ESCRITURAS.push({ item, cuerpo, token: tokenDe(cfg) });
      const pub = todas().find((p) => p.id === item);
      if (pub && cuerpo.available_quantity !== undefined) pub.available_quantity = cuerpo.available_quantity;
      return { data: pub || {} };
    },
    post: async (url, cuerpo) => {
      if (url.includes('/oauth/token')) {
        const code = cuerpo.get('code');
        const perfil = PERFILES.get(code);
        if (!perfil) { const e = new Error('invalid_grant'); e.response = { status: 400, data: {} }; throw e; }
        PERFILES.set(`tk-${code}`, perfil);
        return { data: { access_token: `tk-${code}`, refresh_token: `rf-${code}`, user_id: perfil.user_id, expires_in: 21600 } };
      }
      return { data: {} };
    },
    create: () => cliente,
  };
  return cliente;
};

const { Op } = require('sequelize');
const {
  Business, BusinessLocation, Product, ProductVariant, VariantStock, StockMovement,
  Employee, MercadoLibreAccount, MercadoLibreLink, MercadoLibreGuia, PedidoPlataforma, PedidoPlataformaItem, ProductoCuentaMl,
} = require('../src/models');
const db = require('../src/config/database');
const stock = require('../src/services/stockService');
const ml = require('../src/services/mercadolibreService');
const cuentasMl = require('../src/services/mercadolibreCuentasService');
const mlPedidos = require('../src/services/mercadolibrePedidosService');
const { ensureColumns } = require('../src/database/ensureColumns');

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; }
  else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const falla = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

const U = { A: '991000001', B: '991000002', C: '991000003', D: '991000004', E: '991000005', F: '991000006', G: '991000007', H: '991000008', X: '991000099' };
const EMAIL_X = 'qa-multicuenta-x@stocker.test';
const EMAIL_Y = 'qa-multicuenta-y@stocker.test';
const EMAIL_REV = 'qa-multicuenta-rev@stocker.test';
const pub = (id, sku, cant = 0) => ({ id, title: `Pub ${id}`, seller_custom_field: sku, available_quantity: cant, status: 'active', variations: [], attributes: [] });
const escritasPor = (token) => ESCRITURAS.filter((e) => e.token === `TOKEN-${token}`);
const cantidadEn = (token, item) => escritasPor(token).filter((e) => e.item === item).map((e) => e.cuerpo.available_quantity);

(async () => {
  // El token no se renueva contra ML: cada cuenta se crea con uno vigente que dice de quién es.
  const sinAvisos = ml.marcarParaSync;
  ml.marcarParaSync = () => {};

  const negocio = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const local = await BusinessLocation.findOne({ where: { businessId: negocio.id, tipo: 'local', abasteceOnline: true, activo: true } });

  const limpiar = async () => {
    const ajeno = await Business.findOne({ where: { email: EMAIL_X } });
    const destino = await Business.findOne({ where: { email: EMAIL_Y } });
    await Employee.destroy({ where: { email: EMAIL_REV } });
    const ids = [negocio.id, ajeno?.id].filter(Boolean);
    const cuentas = await MercadoLibreAccount.findAll({ where: { [Op.or]: [{ mlUserId: Object.values(U) }, { businessId: ajeno?.id || 0 }, { businessId: destino?.id || 0 }] } });
    const pedidos = await PedidoPlataforma.findAll({ where: { [Op.or]: [{ pedidoExterno: { [Op.like]: '9910%' } }, { businessId: ajeno?.id || 0 }, { businessId: destino?.id || 0 }] } });
    await PedidoPlataformaItem.destroy({ where: { pedidoId: pedidos.map((p) => p.id) } });
    await PedidoPlataforma.destroy({ where: { id: pedidos.map((p) => p.id) } });
    await MercadoLibreLink.destroy({ where: { businessId: ids, sku: { [Op.like]: 'QA-MC-%' } } });
    await MercadoLibreLink.destroy({ where: { mlAccountId: cuentas.map((c) => c.id) } });
    await MercadoLibreGuia.destroy({ where: { [Op.or]: [{ mlAccountId: cuentas.map((c) => c.id) }, { hash: { [Op.like]: 'qa-mc-%' } }] } });
    await ProductoCuentaMl.destroy({ where: { mlAccountId: cuentas.map((c) => c.id) } });
    await MercadoLibreAccount.destroy({ where: { id: cuentas.map((c) => c.id) } });
    const vs = await ProductVariant.findAll({ where: { sku: { [Op.like]: 'QA-MC-%' } } });
    await StockMovement.destroy({ where: { productVariantId: vs.map((v) => v.id) } });
    await VariantStock.destroy({ where: { productVariantId: vs.map((v) => v.id) } });
    await ProductVariant.destroy({ where: { id: vs.map((v) => v.id) } });
    await Product.destroy({ where: { sku: { [Op.like]: 'QA-MC-%' } } });
    if (ajeno) await Business.destroy({ where: { id: ajeno.id } });
    if (destino) await Business.destroy({ where: { id: destino.id } });
  };
  await limpiar();

  const mkProducto = async (sku, cant) => {
    const p = await Product.create({ businessId: negocio.id, sku, skuAgrupador: sku, titulo: `QA ${sku}`, precioMinorista: 100, precioMayorista: 100, costo: 40, activo: true });
    const v = await ProductVariant.create({ productId: p.id, businessId: negocio.id, sku: `${sku}-V`, variante1Nombre: 'N', variante1Valor: '1', stock: 0, stockMinimo: 0 });
    await stock.mover({ variantId: v.id, businessId: negocio.id, locationId: local.id, delta: cant, tipo: 'ingreso', motivo: 'QA multicuenta' });
    return { p, v };
  };
  const fijarStock = (v, n) => VariantStock.update({ stock: n, reservado: 0 }, { where: { productVariantId: v.id, locationId: local.id } });
  const mkCuenta = (businessId, mlUserId, extra = {}) => MercadoLibreAccount.create({
    businessId, mlUserId, nickname: `QA_${mlUserId}`, accessToken: `TOKEN-${mlUserId}`, refreshToken: 'R',
    tokenExpiraEn: new Date(Date.now() + 5 * 3600e3), ...extra,
  });

  const P1 = await mkProducto('QA-MC-1', 5);
  const P2 = await mkProducto('QA-MC-2', 5);
  const P3 = await mkProducto('QA-MC-3', 1);

  try {
    // ── 1 ───────────────────────────────────────────────────────────
    tit('1. CON UNA SOLA CUENTA TODO ANDA COMO ANTES');
    const A = await mkCuenta(negocio.id, U.A, { prioridad: 1 });
    CATALOGOS.set(U.A, [pub('MLA9101', P1.v.sku), pub('MLA9102', P2.v.sku)]);
    chk('la principal es la única', [A.id], (await cuentasMl.cuentasDelNegocio(negocio.id)).map((c) => c.id));
    chk('sin pedir cuenta, se usa la principal', A.id, (await ml.cuentaDe(negocio.id)).id);
    const r1 = await ml.sincronizarStock(negocio.id, { simular: false });
    chk('publica todo lo disponible (sin colchón)', [[5], [5]], [cantidadEn(U.A, 'MLA9101'), cantidadEn(U.A, 'MLA9102')]);
    chk('y lo dice por cuenta', A.id, r1.cuentaId);
    const marca = (await ProductVariant.findByPk(P1.v.id)).sincronizadoCon;
    chk('la variante queda marcada con la cuenta', `mercadolibre:${A.id}`, marca);
    await falla(() => Promise.resolve());

    // ── 2 ───────────────────────────────────────────────────────────
    tit('2. DOS VENDEDORES: CADA CUENTA ES DE LO SUYO');
    const B = await mkCuenta(negocio.id, U.B, { prioridad: 2 });
    CATALOGOS.set(U.B, [pub('MLA9201', P1.v.sku), pub('MLA9202', P2.v.sku), pub('MLA9203', 'AJENO-SIN-STOCKER', 7)]);
    chk('la principal sigue siendo la de menor prioridad', [A.id, B.id], (await cuentasMl.cuentasDelNegocio(negocio.id)).map((c) => c.id));
    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: A.id });
    chk('sincronizar A no toca ni una publicación de B', 0, escritasPor(U.B).length);
    chk('y todo lo que escribió lo escribió con el token de A', true, ESCRITURAS.every((e) => e.token === `TOKEN-${U.A}`));

    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: B.id });
    chk('un producto sin asignar NO se publica en la secundaria', 0, ESCRITURAS.length);
    chk('ni se toca la publicación de otro (sin SKU de Stocker)', [], cantidadEn(U.B, 'MLA9203'));

    // ── 3 ───────────────────────────────────────────────────────────
    tit('3. ASIGNAR PRODUCTOS A CUENTAS Y EL COLCHÓN');
    const as1 = await cuentasMl.asignarCuentas(P1.p.id, [A.id, B.id], { businessId: negocio.id });
    chk('queda asignado a las dos', [A.id, B.id], as1.efectivas.slice().sort((x, y) => x - y));
    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: B.id });
    chk('la secundaria publica con colchón de 1 (5 → 4)', [4], cantidadEn(U.B, 'MLA9201'));
    chk('y lo que no se le asignó sigue sin publicarse', [], cantidadEn(U.B, 'MLA9202'));
    const mArca = (await ProductVariant.findByPk(P1.v.id)).sincronizadoCon.split(',').sort();
    chk('la marca suma las dos cuentas sin pisarse', [`mercadolibre:${A.id}`, `mercadolibre:${B.id}`].sort(), mArca);

    await fijarStock(P1.v, 1);
    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: A.id });
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: B.id });
    chk('la última unidad se ofrece sólo en la principal', [[1], [0]], [cantidadEn(U.A, 'MLA9101'), cantidadEn(U.B, 'MLA9201')]);
    await cuentasMl.asignarCuentas(P1.p.id, [A.id, B.id], { businessId: negocio.id });
    await B.update({ publicarConfig: JSON.stringify({ colchon: 0 }) });
    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: B.id });
    chk('con el colchón en 0 la secundaria la ofrece también', [1], cantidadEn(U.B, 'MLA9201'));
    await B.update({ publicarConfig: null });
    await fijarStock(P1.v, 5);

    // ── 4 ───────────────────────────────────────────────────────────
    tit('4. EL TOPE DE 3 CUENTAS POR PRODUCTO, TAMBIÉN EN PARALELO');
    const C = await mkCuenta(negocio.id, U.C, { prioridad: 3, tipo: 'revendedor' });
    const D = await mkCuenta(negocio.id, U.D, { prioridad: 4 });
    const e4 = await falla(() => cuentasMl.asignarCuentas(P2.p.id, [A.id, B.id, C.id, D.id], { businessId: negocio.id }));
    chk('cuatro cuentas: 409 con un mensaje que dice el tope', [409, true], [e4?.status, /hasta 3 cuentas/.test(e4?.message || '')]);
    chk('y no se guardó nada', 0, await ProductoCuentaMl.count({ where: { productId: P2.p.id } }));
    const rs = await Promise.allSettled([
      cuentasMl.asignarCuentas(P2.p.id, [A.id, B.id, C.id], { businessId: negocio.id }),
      cuentasMl.asignarCuentas(P2.p.id, [A.id, B.id, D.id], { businessId: negocio.id }),
    ]);
    const quedaron = (await ProductoCuentaMl.findAll({ where: { productId: P2.p.id } })).map((f) => f.mlAccountId).sort((x, y) => x - y);
    chk('dos asignaciones a la vez: nunca más de 3', true, quedaron.length <= 3);
    chk('y queda una de las dos listas completa, no una mezcla', true,
      [[A.id, B.id, C.id], [A.id, B.id, D.id]].some((l) => JSON.stringify(l) === JSON.stringify(quedaron)));
    chk('ninguna de las dos reventó', 0, rs.filter((r) => r.status === 'rejected' && r.reason?.status !== 409).length);
    await cuentasMl.asignarCuentas(P2.p.id, [A.id], { businessId: negocio.id });

    // ── 5 ───────────────────────────────────────────────────────────
    tit('5. SACAR UNA CUENTA DEJA SU PUBLICACIÓN EN 0');
    ESCRITURAS.length = 0;
    const quita = await cuentasMl.asignarCuentas(P1.p.id, [A.id], { businessId: negocio.id });
    chk('la publicación de la cuenta que se fue queda en 0 (no se borra)', [0], cantidadEn(U.B, 'MLA9201'));
    chk('y la de la principal ni se toca', 0, escritasPor(U.A).length);
    chk('sin avisos de error', [], quita.avisos.filter((a) => /OJO/.test(a)));
    const e5 = await falla(() => cuentasMl.asignarCuentas(P1.p.id, [999999999], { businessId: negocio.id }));
    chk('una cuenta que no es del negocio: 400', 400, e5?.status);
    chk('una lista adentro de la lista ([[id]]) no se acepta como un id: 400', 400, (await falla(() => cuentasMl.asignarCuentas(P1.p.id, [[A.id]], { businessId: negocio.id })))?.status);

    // ── 6 ───────────────────────────────────────────────────────────
    tit('6. REVENDEDOR: SÓLO LO VINCULADO A MANO');
    CATALOGOS.set(U.C, [pub('MLA9301', P1.v.sku, 9), pub('MLA9302', P2.v.sku, 9), pub('MLA9303', P1.v.sku, 9)]);
    await cuentasMl.asignarCuentas(P1.p.id, [A.id, C.id], { businessId: negocio.id });
    await cuentasMl.asignarCuentas(P2.p.id, [A.id, C.id], { businessId: negocio.id });
    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: C.id });
    chk('un SKU que coincide con el de otro vendedor NO se toca', 0, ESCRITURAS.length);
    await ml.guardarVinculo(C, P1.v.sku, { mlItemId: 'MLA9301', mlVariationId: null, titulo: 'vinculada' });
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: C.id });
    chk('lo vinculado a mano sí se sincroniza (con colchón)', [4], cantidadEn(U.C, 'MLA9301'));
    chk('y las otras con el mismo SKU, ni se tocan ni se ponen en 0', [[], []], [cantidadEn(U.C, 'MLA9302'), cantidadEn(U.C, 'MLA9303')]);
    ESCRITURAS.length = 0;
    await cuentasMl.asignarCuentas(P1.p.id, [A.id], { businessId: negocio.id });
    chk('al sacarla de la cuenta, sólo se baja la vinculada', [[0], []], [cantidadEn(U.C, 'MLA9301'), cantidadEn(U.C, 'MLA9303')]);
    await cuentasMl.asignarCuentas(P2.p.id, [A.id], { businessId: negocio.id });

    // ── 7 ───────────────────────────────────────────────────────────
    tit('7. CADA PEDIDO ENTRA A LA CUENTA QUE LO RECIBIÓ');
    const orden = (id, sku, extra = {}) => ({
      id: Number(id), status: 'paid', total_amount: 100,
      buyer: { first_name: 'Ana', last_name: 'Gómez', nickname: 'ANAG', email: 'ana@test.local' },
      order_items: [{ quantity: 1, unit_price: 100, item: { id: 'MLA1', seller_sku: sku } }], ...extra,
    });
    ORDENES.set('99100001', orden(99100001, P1.v.sku));
    ORDENES.set('99100002', orden(99100002, P1.v.sku));
    const rA = await mlPedidos.procesarNotificacion({ topic: 'orders_v2', resource: '/orders/99100001', userId: U.A });
    const rB = await mlPedidos.procesarNotificacion({ topic: 'orders_v2', resource: '/orders/99100002', userId: U.B });
    const pA = await PedidoPlataforma.findByPk(rA.pedidoId);
    const pB = await PedidoPlataforma.findByPk(rB.pedidoId);
    chk('el pedido de A queda en la cuenta A', [negocio.id, A.id], [pA.businessId, pA.mlAccountId]);
    chk('el pedido de B queda en la cuenta B', [negocio.id, B.id], [pB.businessId, pB.mlAccountId]);
    chk('un vendedor que no está conectado se ignora', true, Boolean((await mlPedidos.procesarNotificacion({ topic: 'orders_v2', resource: '/orders/99100001', userId: '000' })).ignorado));

    // ── 8 ───────────────────────────────────────────────────────────
    tit('8. LA ÚLTIMA UNIDAD, PEDIDA EN DOS CUENTAS A LA VEZ');
    ORDENES.set('99100011', orden(99100011, P3.v.sku));
    ORDENES.set('99100012', orden(99100012, P3.v.sku));
    await Promise.all([
      mlPedidos.procesarNotificacion({ topic: 'orders_v2', resource: '/orders/99100011', userId: U.A }),
      mlPedidos.procesarNotificacion({ topic: 'orders_v2', resource: '/orders/99100012', userId: U.B }),
    ]);
    const carrera = await PedidoPlataforma.findAll({ where: { pedidoExterno: ['99100011', '99100012'] } });
    const aceptado = carrera.filter((p) => p.estado === 'aceptado');
    const rechazado = carrera.filter((p) => p.estado === 'rechazado');
    chk('uno se acepta y el otro se rechaza', [1, 1], [aceptado.length, rechazado.length]);
    const cuentaRech = rechazado[0] && [A, B].find((c) => c.id === rechazado[0].mlAccountId);
    chk('el rechazado dice en qué cuenta hay que cancelar', true,
      Boolean(cuentaRech) && rechazado[0].motivo.includes(`Cancelar en la cuenta ${cuentaRech.nickname}`));
    const fila = await VariantStock.findOne({ where: { productVariantId: P3.v.id, locationId: local.id } });
    chk('y la unidad se apartó una sola vez', 1, Number(fila.reservado));

    // ── 9 ───────────────────────────────────────────────────────────
    tit('9. CONECTAR CUENTAS (OAUTH)');
    const estado = ml.leerState(new URL(ml.urlAutorizacion(negocio.id, { intencion: 'nueva' })).searchParams.get('state'));
    chk('el state firmado lleva la intención', ['nueva', negocio.id], [estado.intencion, estado.businessId]);
    const estadoR = ml.leerState(new URL(ml.urlAutorizacion(negocio.id, { intencion: D.id })).searchParams.get('state'));
    chk('o la cuenta que se reconecta', D.id, estadoR.intencion);
    for (const [code, user] of [['cD', U.D], ['cE', U.E], ['cF', U.F], ['cG', U.G], ['cX', U.X]]) PERFILES.set(code, { user_id: user, nickname: `NICK_${user}` });
    const moverDe = (m) => ml.leerState(new URL(ml.urlAutorizacion(negocio.id, { intencion: 'nueva', mover: m })).searchParams.get('state')).mover;
    chk('el state firmado con mover lo devuelve; sin mover o con algo que no son dígitos, null', ['123', null, null],
      [moverDe('123'), estado.mover, moverDe('12a;')]);
    const antes = await MercadoLibreAccount.count({ where: { businessId: negocio.id } });
    const rec = await ml.conectarConCodigo({ businessId: negocio.id, code: 'cD', intencion: D.id });
    chk('reconectar la misma no crea otra fila', [D.id, antes], [rec.id, await MercadoLibreAccount.count({ where: { businessId: negocio.id } })]);
    chk('y le renueva los tokens', 'tk-cD', (await MercadoLibreAccount.findByPk(D.id)).accessToken);
    const nueva = await ml.conectarConCodigo({ businessId: negocio.id, code: 'cE', intencion: 'nueva' });
    chk('un vendedor nuevo suma una cuenta, no reemplaza', [antes + 1, 'propia'], [await MercadoLibreAccount.count({ where: { businessId: negocio.id } }), nueva.tipo]);
    const eOtra = await falla(() => ml.conectarConCodigo({ businessId: negocio.id, code: 'cD', intencion: A.id }));
    chk('reconectar A autorizando al vendedor de D: 409, no "ok" con D', 409, eOtra?.status);
    const eTope = await falla(() => ml.conectarConCodigo({ businessId: negocio.id, code: 'cF', intencion: 'nueva' }));
    chk('la sexta cuenta: 409 por el tope de 5', [409, 5], [eTope?.status, await MercadoLibreAccount.count({ where: { businessId: negocio.id } })]);

    // ── 10 ──────────────────────────────────────────────────────────
    tit('10. UN NEGOCIO NO TOCA LAS CUENTAS DE OTRO');
    const X = await Business.create({ nombreNegocio: 'QA multicuenta', ownerNombre: 'qa', ownerApellido: 'qa', cuit: '20999999991', email: EMAIL_X, passwordHash: 'x' });
    const cuentaX = await mkCuenta(X.id, U.X);
    const eOtro = await falla(() => ml.conectarConCodigo({ businessId: negocio.id, code: 'cX', intencion: 'nueva' }));
    chk('el vendedor de otro negocio no se puede conectar acá', 409, eOtro?.status);
    chk('y la cuenta de X sigue siendo de X', X.id, (await MercadoLibreAccount.findByPk(cuentaX.id)).businessId);
    chk('el rechazo trae el código, el nick y una pista que no es el nombre entero', ['ML_EN_OTRO_NEGOCIO', `NICK_${U.X}`, U.X, true],
      [eOtro?.codigo, eOtro?.nickname, eOtro?.mlUserId, Boolean(eOtro?.pista) && eOtro.pista !== 'QA multicuenta' && 'QA multicuenta'.startsWith(eOtro.pista.replace('…', ''))]);
    const eOtroVend = await falla(() => ml.conectarConCodigo({ businessId: negocio.id, code: 'cX', intencion: 'nueva', mover: U.D }));
    chk('con mover de OTRO vendedor sigue rechazando', ['ML_EN_OTRO_NEGOCIO', X.id], [eOtroVend?.codigo, (await MercadoLibreAccount.findByPk(cuentaX.id)).businessId]);
    const ePase = await falla(() => ml.conectarConCodigo({ businessId: negocio.id, code: 'cX', intencion: A.id, mover: U.X }));
    chk('pasarla mientras se reconecta otra: 409 "Autorizaste otra cuenta" y sigue en X', [409, true, X.id],
      [ePase?.status, String(ePase?.message).startsWith('Autorizaste otra cuenta'), (await MercadoLibreAccount.findByPk(cuentaX.id)).businessId]);
    const eTopePase = await falla(() => ml.conectarConCodigo({ businessId: negocio.id, code: 'cX', intencion: 'nueva', mover: U.X }));
    chk('con el negocio en el tope: 409 y la cuenta SIGUE en X (el tope se mira antes de sacarla)', [409, true, X.id],
      [eTopePase?.status, String(eTopePase?.message).includes('hasta 5 cuentas') && !eTopePase?.codigo, (await MercadoLibreAccount.findByPk(cuentaX.id)).businessId]);
    chk('pedir la cuenta de otro negocio: 404', 404, (await falla(() => cuentasMl.cuentaDe(negocio.id, cuentaX.id)))?.status);
    chk('desconectarla desde acá: 404 y sigue ahí', [404, 1],
      [(await falla(() => cuentasMl.desconectar(negocio.id, cuentaX.id)))?.status, await MercadoLibreAccount.count({ where: { id: cuentaX.id } })]);
    chk('asignarle un producto de este negocio: 400', 400, (await falla(() => cuentasMl.asignarCuentas(P1.p.id, [cuentaX.id], { businessId: negocio.id })))?.status);
    chk('sincronizar con la cuenta de otro: 404', 404, (await falla(() => ml.sincronizarStock(negocio.id, { simular: true, cuentaId: cuentaX.id })))?.status);
    chk('un producto de otro negocio: 404', 404, (await falla(() => cuentasMl.asignarCuentas(P1.p.id, [cuentaX.id], { businessId: X.id })))?.status);
    ORDENES.set('99100021', orden(99100021, P1.v.sku));
    const antesX = Number((await VariantStock.findOne({ where: { productVariantId: P1.v.id, locationId: local.id } })).reservado);
    await falla(() => mlPedidos.procesarNotificacion({ topic: 'orders_v2', resource: '/orders/99100021', userId: U.X }));
    const delX = await PedidoPlataforma.findOne({ where: { pedidoExterno: '99100021' } });
    chk('una venta del vendedor de X nunca baja stock de este negocio', [true, antesX],
      [!delX || delX.businessId === X.id, Number((await VariantStock.findOne({ where: { productVariantId: P1.v.id, locationId: local.id } })).reservado)]);

    // ── 11 ──────────────────────────────────────────────────────────
    tit('11. EL RELLENO DEL ARRANQUE COMPLETA LO ANTERIOR');
    const lX = await MercadoLibreLink.create({ businessId: X.id, sku: 'QA-MC-VIEJO', mlItemId: 'MLA9901' });
    const gX = await MercadoLibreGuia.create({ businessId: X.id, hash: 'qa-mc-hash', dominio: 'D', chartId: '1' });
    const pX = await PedidoPlataforma.create({ businessId: X.id, plataforma: 'mercadolibre', pedidoExterno: '99100031', estado: 'aceptado' });
    const lSolo = await MercadoLibreLink.create({ businessId: negocio.id, sku: 'QA-MC-VARIAS', mlItemId: 'MLA9902' });
    await ensureColumns(db);
    chk('con una sola cuenta, todo pasa a ser de esa cuenta', [cuentaX.id, cuentaX.id, cuentaX.id],
      [(await lX.reload()).mlAccountId, (await gX.reload()).mlAccountId, (await pX.reload()).mlAccountId]);
    chk('con varias cuentas no se adivina: queda sin cuenta (= la principal)', null, (await lSolo.reload()).mlAccountId);
    await ensureColumns(db);
    chk('correrlo de nuevo no cambia nada', cuentaX.id, (await lX.reload()).mlAccountId);

    // ── 12 ──────────────────────────────────────────────────────────
    tit('12. DESCONECTAR UNA CUENTA DEJA LAS OTRAS');
    const antesDes = (await cuentasMl.cuentasDelNegocio(negocio.id)).length;
    await cuentasMl.desconectar(negocio.id, B.id);
    chk('sólo se va esa cuenta', [antesDes - 1, 0], [(await cuentasMl.cuentasDelNegocio(negocio.id)).length, await MercadoLibreAccount.count({ where: { id: B.id } })]);
    chk('y sus asignaciones', 0, await ProductoCuentaMl.count({ where: { mlAccountId: B.id } }));
    chk('la principal sigue siendo A', A.id, (await cuentasMl.cuentaPrincipal(negocio.id)).id);
    chk('y el historial de pedidos de B queda', 1, await PedidoPlataforma.count({ where: { id: pB.id } }));

    // La carrera del tope de 5: con 4 cuentas, dos autorizaciones a la vez no pueden sumar 6.
    const hay4 = await MercadoLibreAccount.count({ where: { businessId: negocio.id } });
    const carreraOauth = await Promise.allSettled([
      ml.conectarConCodigo({ businessId: negocio.id, code: 'cF', intencion: 'nueva' }),
      ml.conectarConCodigo({ businessId: negocio.id, code: 'cG', intencion: 'nueva' }),
    ]);
    chk('dos autorizaciones a la vez con una sola plaza: queda una cuenta más, no dos', [hay4 + 1, 1],
      [await MercadoLibreAccount.count({ where: { businessId: negocio.id } }), carreraOauth.filter((r) => r.status === 'rejected' && r.reason?.status === 409).length]);

    // ── 13 ──────────────────────────────────────────────────────────
    tit('13. LA PRINCIPAL NUNCA ES LA CUENTA DE UN REVENDEDOR');
    // C es revendedor: con la prioridad más baja de todas seguía siendo "la primera", y lo sin asignar no iba a ninguna cuenta.
    await A.update({ prioridad: 2 });
    await C.update({ prioridad: 1 });
    chk('la principal es la propia aunque el revendedor tenga la prioridad 1', [A.id, true, false], [(await cuentasMl.cuentaPrincipal(negocio.id)).id, await cuentasMl.esPrincipal(A), await cuentasMl.esPrincipal(C)]);
    chk('lo que no se asignó a nadie va a la principal y no al revendedor', [[A.id], [true, false]],
      [await cuentasMl.cuentasEfectivas(negocio.id, P3.p.id), [(await cuentasMl.productosDeLaCuenta(A))(P3.p.id), (await cuentasMl.productosDeLaCuenta(C))(P3.p.id)]]);
    const delProd = await cuentasMl.cuentasDelProducto(negocio.id, P3.p.id);
    chk('GET de la asignación: efectivas = la principal, y sólo ella lleva la marca', [[A.id], [A.id]], [delProd.efectivas, delProd.cuentas.filter((c) => c.principal).map((c) => c.id)]);
    CATALOGOS.get(U.A).push(pub('MLA9103', P3.v.sku, 9));
    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: A.id });
    chk('la sincronización de la principal escribe el producto sin asignar (no queda congelado en ML)', true, cantidadEn(U.A, 'MLA9103').length > 0);
    await A.update({ prioridad: 1 });
    await C.update({ prioridad: 3 });

    // ── 14 ──────────────────────────────────────────────────────────
    tit('14. DESCONECTAR LA PRINCIPAL CON OTRAS CUENTAS NO LE PASA SUS LÍNEAS SIN CUENTA A LA NUEVA');
    const lNull = await MercadoLibreLink.create({ businessId: negocio.id, sku: 'QA-MC-NULL', mlItemId: 'MLA9910', mlAccountId: null });
    const gNull = await MercadoLibreGuia.create({ businessId: negocio.id, hash: 'qa-mc-nullhash', dominio: 'D', chartId: '1', mlAccountId: null });
    await cuentasMl.desconectar(negocio.id, A.id);
    chk('la nueva principal es otra cuenta propia', true, (await cuentasMl.cuentaPrincipal(negocio.id)).id !== A.id);
    chk('los vínculos y guías que eran de la principal se van con ella (no los hereda otro vendedor)', [0, 0],
      [await MercadoLibreLink.count({ where: { id: lNull.id } }), await MercadoLibreGuia.count({ where: { id: gNull.id } })]);

    // ── 15 ──────────────────────────────────────────────────────────
    tit('15. PASAR UNA CUENTA A OTRO NEGOCIO (CONFIRMADO POR EL USUARIO)');
    const Y = await Business.create({ nombreNegocio: 'QA destino', ownerNombre: 'qa', ownerApellido: 'qa', cuit: '20999999992', email: EMAIL_Y, passwordHash: 'x' });
    // La cuenta de X (y lo que cuelga de ella) pasa a Y: X deja de sincronizarla y sus revendedores quedan bloqueados.
    const cuentaXDe = (await MercadoLibreAccount.findOne({ where: { mlUserId: U.X } }));
    await ProductoCuentaMl.create({ businessId: X.id, productId: P1.p.id, mlAccountId: cuentaXDe.id });
    const rev = await Employee.create({ businessId: X.id, dni: '99999991', nombre: 'Rev', apellido: 'QA', email: EMAIL_REV, mlAccountIds: [cuentaXDe.id] });
    const pedX = await PedidoPlataforma.create({ businessId: X.id, plataforma: 'mercadolibre', pedidoExterno: '99100041', estado: 'aceptado', mlAccountId: cuentaXDe.id });
    const pasada = await ml.conectarConCodigo({ businessId: Y.id, code: 'cX', intencion: 'nueva', mover: U.X });
    chk('la cuenta queda en Y: propia, prioridad 1, y no queda ninguna fila de ese vendedor en X', [Y.id, 'propia', 1, [Y.id]],
      [pasada.businessId, pasada.tipo, pasada.prioridad, (await MercadoLibreAccount.findAll({ where: { mlUserId: U.X } })).map((c) => c.businessId)]);
    chk('las asignaciones de producto de la cuenta en X se borraron', 0, await ProductoCuentaMl.count({ where: { mlAccountId: cuentaXDe.id } }));
    chk('el revendedor de X quedó con [] (bloqueado), no con null', '[]', (await Employee.findByPk(rev.id)).getDataValue('mlAccountIds'));
    await pedX.reload();
    chk('el pedido histórico sigue en X, sin cuenta', [X.id, null], [pedX.businessId, pedX.mlAccountId]);
    ORDENES.set('99100042', orden(99100042, P1.v.sku));
    const rY = await mlPedidos.procesarNotificacion({ topic: 'orders_v2', resource: '/orders/99100042', userId: U.X });
    chk('desde ahora las notificaciones de ese vendedor van a Y', Y.id, (await PedidoPlataforma.findByPk(rY.pedidoId))?.businessId);

    // La fila de un negocio que ya no existe no frena a nadie: pasa sola, sin preguntar.
    const sinNegocio = ((await Business.max('id')) || 0) + 1000;
    await MercadoLibreAccount.create({ businessId: sinNegocio, mlUserId: U.H, nickname: 'HUERFANA', accessToken: 'x', refreshToken: 'x', tokenExpiraEn: new Date() });
    PERFILES.set('cH', { user_id: U.H, nickname: `NICK_${U.H}` });
    const huerfana = await ml.conectarConCodigo({ businessId: Y.id, code: 'cH', intencion: 'nueva' });
    chk('una cuenta de un negocio que no existe pasa sola: queda una fila, en Y', [[Y.id], Y.id],
      [(await MercadoLibreAccount.findAll({ where: { mlUserId: U.H } })).map((c) => c.businessId), huerfana.businessId]);
  } finally {
    tit('Limpieza');
    await limpiar();
    chk('no queda ninguna cuenta de prueba', 0, await MercadoLibreAccount.count({ where: { mlUserId: Object.values(U) } }));
    chk('ni sus pedidos', 0, await PedidoPlataforma.count({ where: { pedidoExterno: { [Op.like]: '9910%' } } }));
    chk('ni el negocio de prueba', 0, await Business.count({ where: { email: [EMAIL_X, EMAIL_Y] } }));
    chk('ni el revendedor', 0, await Employee.count({ where: { email: EMAIL_REV } }));
    ml.marcarParaSync = sinAvisos;
  }

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
