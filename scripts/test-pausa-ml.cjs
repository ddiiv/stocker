/*
 * Pausa manual (productos y variantes) hacia Mercado Libre, con ML simulado.
 *
 * Lo que se comprueba, pasando por los controladores reales (productController.pausar*) y la cola de avisos real:
 *   · pausar producto / variante / masivo encola los SKU (la masiva avisa UNA vez con todos), y al vaciar la cola la
 *     cuenta con sincronización prendida recibe el 0 con available_quantity en 0, sin tocar lo ajeno;
 *   · una cuenta con la sincronización apagada también queda en 0 (no se entera por la cola ni por el barrido);
 *   · reanudar repone el stock de AHORA (incluida una venta de mostrador hecha mientras estaba pausada);
 *   · la pausa global y la de la cuenta (pausadoEnMl) conviven: levantar una no levanta la otra, en los dos sentidos;
 *   · producto pausado + variante pausada: reactivar sólo el producto deja la variante en 0;
 *   · reactivar y republicar no sueltan lo pausado; publicar una variante pausada se frena con su motivo;
 *   · un pack con un componente pausado sale en 0 y vuelve al reanudar (y un pack ajeno no se toca);
 *   · el mostrador sigue vendiendo lo pausado.
 *
 * Uso (base descartable): correr-qa-ml.sh pausa-ml
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const Module = require('module');
// La cola de avisos real, sin disparar sola durante la prueba: se vacía a mano.
process.env.ML_SYNC_DEMORA_MS = '3600000';
process.env.AVISO_STOCK_MAX_ESPERA_MS = '3600000';

const ESCRITURAS = [];            // { item, cuerpo, token }
const CATALOGOS = new Map();      // mlUserId → [publicaciones]
const FALLA = { put: false };
const POSTS = [];                 // POST a ML (republicar / publicar)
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
      if (FALLA.put) { const e = new Error('ML caído'); e.response = { status: 500, data: {} }; throw e; }
      const item = (url.match(/\/items\/([^/?]+)/) || [])[1];
      ESCRITURAS.push({ item, cuerpo, token: tokenDe(cfg) });
      const pub = todas().find((p) => p.id === item);
      if (pub && cuerpo.available_quantity !== undefined) pub.available_quantity = cuerpo.available_quantity;
      return { data: pub || {} };
    },
    post: async (url, cuerpo) => { POSTS.push({ url, cuerpo }); return { data: { id: 'MLA-NUEVA', title: 'x' } }; },
    create: () => cliente,
  };
  return cliente;
};

const { Op } = require('sequelize');
const {
  Business, BusinessLocation, Product, ProductVariant, VariantStock, StockMovement, MercadoLibreAccount, MercadoLibreLink, ProductoCuentaMl, PackComponente,
} = require('../src/models');
const stock = require('../src/services/stockService');
const ml = require('../src/services/mercadolibreService');
const cuentasMl = require('../src/services/mercadolibreCuentasService');
const aviso = require('../src/services/avisoStockService');
const publicar = require('../src/services/mercadolibrePublicarService');
const { cantidadesPublicables } = require('../src/services/stockPublicableService');
const ctrl = require('../src/controllers/productController');

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; }
  else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

const U = { A: '994000001', B: '994000002' };
const pub = (id, sku, cant = 0, extra = {}) => ({ id, title: `Pub ${id}`, seller_custom_field: sku, available_quantity: cant, status: 'active', variations: [], attributes: [], ...extra });

(async () => {
  // Cada llamada a la cola real se anota (y sigue su camino): sirve para contar los avisos.
  const encolados = [];
  const marcarReal = aviso.marcar;
  aviso.marcar = (negocio, sku) => { encolados.push(sku); return marcarReal(negocio, sku); };
  let lotes = 0;
  const avisarLoteReal = stock.avisarLote;
  stock.avisarLote = (...a) => { lotes++; return avisarLoteReal(...a); };
  // La cola espera 6 s: se vacía a mano.
  const vaciar = () => aviso.correrPendiente(negocio.id);

  const negocio = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const local = await BusinessLocation.findOne({ where: { businessId: negocio.id, tipo: 'local', abasteceOnline: true, activo: true } });

  const limpiar = async () => {
    const cuentas = await MercadoLibreAccount.findAll({ where: { mlUserId: Object.values(U) } });
    await MercadoLibreLink.destroy({ where: { mlAccountId: cuentas.map((c) => c.id) } });
    await ProductoCuentaMl.destroy({ where: { mlAccountId: cuentas.map((c) => c.id) } });
    await MercadoLibreAccount.destroy({ where: { id: cuentas.map((c) => c.id) } });
    const vs = await ProductVariant.findAll({ where: { sku: { [Op.like]: 'QA-PM-%' } } });
    await PackComponente.destroy({ where: { packVariantId: vs.map((v) => v.id) } });
    await StockMovement.destroy({ where: { productVariantId: vs.map((v) => v.id) } });
    await VariantStock.destroy({ where: { productVariantId: vs.map((v) => v.id) } });
    await ProductVariant.destroy({ where: { id: vs.map((v) => v.id) } });
    await Product.destroy({ where: { sku: { [Op.like]: 'QA-PM-%' } } });
  };
  await limpiar();

  const mkProducto = async (sku, n = 1) => {
    const p = await Product.create({ businessId: negocio.id, sku, skuAgrupador: sku, titulo: `QA ${sku}`, precioMinorista: 100, precioMayorista: 100, costo: 40, activo: true });
    const vs = [];
    for (let i = 1; i <= n; i++) {
      const v = await ProductVariant.create({ productId: p.id, businessId: negocio.id, sku: `${sku}-V${i}`, variante1Nombre: 'N', variante1Valor: String(i), stock: 0, stockMinimo: 0 });
      await stock.mover({ variantId: v.id, businessId: negocio.id, locationId: local.id, delta: 5, tipo: 'ingreso', motivo: 'QA pausa ML' });
      vs.push(v);
    }
    return { p, vs, v: vs[0] };
  };
  const mkCuenta = (mlUserId, extra = {}) => MercadoLibreAccount.create({
    businessId: negocio.id, mlUserId, nickname: `QA_${mlUserId}`, accessToken: `TOKEN-${mlUserId}`, refreshToken: 'R',
    tokenExpiraEn: new Date(Date.now() + 5 * 3600e3), ...extra,
  });
  // Llama a un controlador como lo haría express y devuelve lo que contestó.
  const llamar = async (fn, { params = {}, body = {} } = {}) => {
    let status = 200, json;
    const res = { status(c) { status = c; return res; }, json(j) { json = j; return res; } };
    await fn({ auth: { businessId: negocio.id }, params, body }, res, (e) => { throw e; });
    return { status, json };
  };
  const cantidadEn = (token, item) => ESCRITURAS.filter((e) => e.token === `TOKEN-${token}` && e.item === item).map((e) => e.cuerpo.available_quantity);
  const fijarStock = (v, n) => VariantStock.update({ stock: n, reservado: 0 }, { where: { productVariantId: v.id, locationId: local.id } });
  const empezar = () => { ESCRITURAS.length = 0; encolados.length = 0; lotes = 0; };

  const P1 = await mkProducto('QA-PM-1', 2);
  const P2 = await mkProducto('QA-PM-2');
  const P3 = await mkProducto('QA-PM-3', 2);
  const todos = [...P1.vs, P2.v, ...P3.vs];

  try {
    // A: la principal, con la sincronización prendida. B: con la sincronización apagada (el valor por defecto de las demás).
    const A = await mkCuenta(U.A, { prioridad: 1, syncActiva: true });
    const B = await mkCuenta(U.B, { prioridad: 2, syncActiva: false });
    await cuentasMl.asignarCuentas(P1.p.id, [A.id, B.id], { businessId: negocio.id, ponerEnCero: false });
    await cuentasMl.asignarCuentas(P2.p.id, [A.id, B.id], { businessId: negocio.id, ponerEnCero: false });
    await cuentasMl.asignarCuentas(P3.p.id, [A.id, B.id], { businessId: negocio.id, ponerEnCero: false });
    CATALOGOS.set(U.A, todos.map((v, i) => pub(`MLA94${i}`, v.sku, 5)));
    CATALOGOS.set(U.B, todos.map((v, i) => pub(`MLA95${i}`, v.sku, 4)));
    const itemA = (v) => `MLA94${todos.indexOf(v)}`;
    const itemB = (v) => `MLA95${todos.indexOf(v)}`;
    const restaurar = () => { CATALOGOS.get(U.A).forEach((p) => { p.available_quantity = 5; }); CATALOGOS.get(U.B).forEach((p) => { p.available_quantity = 4; }); };
    chk('la cuenta A sincroniza sola y la B no (el caso de las cuentas que no son la primera)', [true, false], [A.syncActiva, B.syncActiva]);

    // ── 1 ───────────────────────────────────────────────────────────
    tit('1. PAUSAR UN PRODUCTO ENTERO');
    empezar();
    const r1 = await llamar(ctrl.pausarProducto, { params: { id: P1.p.id }, body: { pausado: true } });
    chk('contesta ok', [200, true], [r1.status, r1.json.pausado]);
    chk('se encolan los SKU de sus dos variantes y nada más', [P1.vs[0].sku, P1.vs[1].sku].sort(), [...encolados].sort());
    await vaciar();
    chk('A: las dos publicaciones del producto salen en 0', [[0], [0]], [cantidadEn(U.A, itemA(P1.vs[0])), cantidadEn(U.A, itemA(P1.vs[1]))]);
    chk('A: lo de otros productos no se toca', [[], []], [cantidadEn(U.A, itemA(P2.v)), cantidadEn(U.A, itemA(P3.vs[0]))]);
    chk('B (sincronización apagada): también queda en 0 por la pausa', [[0], [0]], [cantidadEn(U.B, itemB(P1.vs[0])), cantidadEn(U.B, itemB(P1.vs[1]))]);
    chk('B: lo de otros productos no se toca', [], ESCRITURAS.filter((e) => e.token === `TOKEN-${U.B}` && [itemB(P2.v), itemB(P3.vs[0])].includes(e.item)));
    chk('el aviso de la pausa nombra la cuenta que quedó en 0', true, (r1.json.avisos || []).some((a) => /quedó en 0/.test(a)));

    // ── 2 ───────────────────────────────────────────────────────────
    tit('2. REANUDAR: VUELVE EL STOCK DE AHORA');
    // Una venta de mostrador mientras estaba pausada: 5 → 3.
    await stock.mover({ variantId: P1.vs[0].id, businessId: negocio.id, locationId: local.id, delta: -2, tipo: 'venta', motivo: 'QA mostrador pausada' });
    chk('el mostrador vendió lo pausado (hay stock en el estante)', 3, (await VariantStock.findOne({ where: { productVariantId: P1.vs[0].id, locationId: local.id } })).stock);
    empezar();
    const r2 = await llamar(ctrl.pausarProducto, { params: { id: P1.p.id }, body: { pausado: false } });
    await vaciar();
    chk('reanudar avisa que la cuenta sin sincronización (B) quedó en 0 y no se repone sola', [true, false], [(r2.json.avisos || []).some((a) => a.includes(`QA_${U.B}`) && /sincronización apagada/.test(a)), (r2.json.avisos || []).some((a) => a.includes(`QA_${U.A}`))]);
    chk('A recibe el stock actual de cada una (3 y 5), no el de antes', [[3], [5]], [cantidadEn(U.A, itemA(P1.vs[0])), cantidadEn(U.A, itemA(P1.vs[1]))]);
    chk('B no se repone sola (su sincronización está apagada): no recibe nada al reanudar', [], ESCRITURAS.filter((e) => e.token === `TOKEN-${U.B}`));
    await fijarStock(P1.vs[0], 5);
    restaurar();

    // ── 3 ───────────────────────────────────────────────────────────
    tit('3. PAUSAR UNA VARIANTE');
    empezar();
    const r3 = await llamar(ctrl.pausarVariante, { params: { variantId: P1.vs[0].id }, body: { pausado: true } });
    chk('contesta ok y encola sólo su SKU', [200, [P1.vs[0].sku]], [r3.status, encolados]);
    await vaciar();
    chk('A: sólo esa en 0, su hermana no se toca', [[0], []], [cantidadEn(U.A, itemA(P1.vs[0])), cantidadEn(U.A, itemA(P1.vs[1]))]);
    chk('B: sólo esa en 0', [[0], []], [cantidadEn(U.B, itemB(P1.vs[0])), cantidadEn(U.B, itemB(P1.vs[1]))]);
    empezar();
    await llamar(ctrl.pausarVariante, { params: { variantId: P1.vs[0].id }, body: { pausado: false } });
    await vaciar();
    chk('reanudar la variante: A repone sus 5', [[5]], [cantidadEn(U.A, itemA(P1.vs[0]))]);
    restaurar();

    // ── 4 ───────────────────────────────────────────────────────────
    tit('4. PAUSA MASIVA: UN SOLO AVISO CON TODOS LOS SKU');
    empezar();
    const ids = [P2.v.id, ...P3.vs.map((v) => v.id)];
    const r4 = await llamar(ctrl.pausarVariantes, { body: { variantIds: ids, pausado: true } });
    chk('cambió las tres', [200, 3, 0], [r4.status, r4.json.cambiadas, r4.json.ignoradas]);
    chk('avisarLote se llamó UNA vez', 1, lotes);
    chk('con los tres SKU', [P2.v.sku, ...P3.vs.map((v) => v.sku)].sort(), [...encolados].sort());
    await vaciar();
    chk('A: las tres en 0 y P1 intacto', [[0], [0], [0], []], [cantidadEn(U.A, itemA(P2.v)), cantidadEn(U.A, itemA(P3.vs[0])), cantidadEn(U.A, itemA(P3.vs[1])), cantidadEn(U.A, itemA(P1.vs[0]))]);
    chk('B: las tres en 0', [[0], [0], [0]], [cantidadEn(U.B, itemB(P2.v)), cantidadEn(U.B, itemB(P3.vs[0])), cantidadEn(U.B, itemB(P3.vs[1]))]);
    chk('un id ajeno se ignora y se cuenta', [2, 1], await (async () => { const r = await llamar(ctrl.pausarVariantes, { body: { variantIds: [P3.vs[0].id, P3.vs[1].id, 999999999], pausado: true } }); return [r.json.cambiadas, r.json.ignoradas]; })());
    await llamar(ctrl.pausarVariantes, { body: { variantIds: ids, pausado: false } });
    restaurar();

    // ── 5 ───────────────────────────────────────────────────────────
    tit('5. CONVIVENCIA CON LA PAUSA DE LA CUENTA (pausadoEnMl)');
    const V = P2.v;
    const cant = async (cid) => (await cantidadesPublicables(negocio.id, [local], await ProductVariant.findAll({ where: { id: V.id } }), { cuentaId: cid })).get(V.id);
    // Primero la de la cuenta, después la global.
    await cuentasMl.pausarVariantes(A, [V.id], true);
    await llamar(ctrl.pausarVariante, { params: { variantId: V.id }, body: { pausado: true } });
    await llamar(ctrl.pausarVariante, { params: { variantId: V.id }, body: { pausado: false } });
    chk('reanudar la global con la de la cuenta puesta: en A sigue en 0', [0, true], [(await cant(A.id)).cantidad, (await cant(A.id)).pausada]);
    chk('y en B (otra cuenta) vuelve el stock', true, (await cant(B.id)).cantidad > 0);
    // Al revés: la global primero, después la de la cuenta.
    await llamar(ctrl.pausarVariante, { params: { variantId: V.id }, body: { pausado: true } });
    await cuentasMl.pausarVariantes(A, [V.id], false);
    chk('reanudar la de la cuenta con la global puesta: en A sigue en 0', [0, true], [(await cant(A.id)).cantidad, (await cant(A.id)).pausada]);
    await llamar(ctrl.pausarVariante, { params: { variantId: V.id }, body: { pausado: false } });
    chk('levantadas las dos: vuelve el stock', true, (await cant(A.id)).cantidad > 0);
    await cuentasMl.pausarVariantes(A, [V.id], false);

    // Producto y variante pausados a la vez: reactivar sólo el producto deja la variante en 0.
    const prod3 = P3.p;
    await llamar(ctrl.pausarVariante, { params: { variantId: P3.vs[0].id }, body: { pausado: true } });
    await llamar(ctrl.pausarProducto, { params: { id: prod3.id }, body: { pausado: true } });
    await llamar(ctrl.pausarProducto, { params: { id: prod3.id }, body: { pausado: false } });
    const c3 = await cantidadesPublicables(negocio.id, [local], await ProductVariant.findAll({ where: { id: P3.vs.map((v) => v.id) } }), { cuentaId: A.id });
    chk('reactivar sólo el producto: la variante pausada sigue en 0 y su hermana vuelve', [0, true, true], [c3.get(P3.vs[0].id).cantidad, c3.get(P3.vs[0].id).pausada, c3.get(P3.vs[1].id).cantidad > 0]);
    await llamar(ctrl.pausarVariante, { params: { variantId: P3.vs[0].id }, body: { pausado: false } });
    restaurar();

    // ── 6 ───────────────────────────────────────────────────────────
    tit('6. REACTIVAR, REPUBLICAR Y PUBLICAR');
    await llamar(ctrl.pausarProducto, { params: { id: P1.p.id }, body: { pausado: true } });
    CATALOGOS.get(U.A).find((p) => p.id === itemA(P1.vs[0])).status = 'paused';
    const re = await ml.reactivar(negocio.id, { mlItemIds: [itemA(P1.vs[0])], cuentaId: A.id });
    chk('reactivar una pausada desde Stocker se rechaza, con el motivo', [false, true], [re.resultados[0].ok, /pausada desde Stocker/.test(re.resultados[0].error || '')]);
    CATALOGOS.get(U.A).find((p) => p.id === itemA(P1.vs[0])).status = 'active';

    // Una finalizada con dos variaciones: una de producto pausado, otra de un producto a la venta.
    CATALOGOS.get(U.A).push(pub('MLA94R', null, 0, {
      status: 'closed', price: 100, listing_type_id: 'gold_special',
      variations: [
        { id: 1, price: 100, seller_custom_field: P1.vs[0].sku, available_quantity: 0 },
        { id: 2, price: 100, seller_custom_field: P3.vs[1].sku, available_quantity: 0 },
      ],
    }));
    POSTS.length = 0;
    await ml.republicar(negocio.id, { mlItemId: 'MLA94R', cuentaId: A.id });
    const rel = POSTS.find((p) => /relist/.test(p.url));
    chk('republicar manda sólo la variación a la venta, no la pausada', [1, 2], [rel?.cuerpo.variations.length, rel?.cuerpo.variations[0].id]);
    CATALOGOS.get(U.A).find((p) => p.id === 'MLA94R').variations = [{ id: 1, price: 100, seller_custom_field: P1.vs[0].sku, available_quantity: 0 }];
    const sinNada = await ml.republicar(negocio.id, { mlItemId: 'MLA94R', cuentaId: A.id }).catch((e) => e);
    chk('republicar con todo pausado: se rechaza (400) y no hay POST nuevo', [400, 1], [sinNada.status, POSTS.filter((p) => /relist/.test(p.url)).length]);

    // Publicar una variante pausada: los datos la marcan y la vista previa la deja fuera con su motivo.
    const datos = await publicar.datosDeStocker(negocio.id, [P1.p.skuAgrupador, P3.p.skuAgrupador], A);
    chk('datosDeStocker marca como pausada la variante del producto pausado', [true, false], [datos.get(P1.p.skuAgrupador).variantes[0].pausada, datos.get(P3.p.skuAgrupador).variantes[0].pausada]);
    const vista = publicar.armarVista({
      productos: [{ skuAgrupador: P1.p.skuAgrupador }], datos,
      parametros: { ...publicar.PARAMETROS_POR_DEFECTO }, modelo: { tipo: 'gold_special', maxFotos: 6, genero: null, envio: { mode: 'me2' }, saleTerms: [], atributos: [] },
      fotos: new Map(P1.vs.map((v) => [v.sku, { urls: ['https://x/f.jpg'], autos: 0 }])), publicados: new Map(),
      guias: new Map([[P1.p.skuAgrupador, { problemas: [], filas: {}, nombres: {} }]]), fuente: 'stocker',
    });
    const vv = vista[0].variantes[0];
    chk('la vista previa no la deja publicar y dice que está pausada', [false, true], [vv.publicable, vv.problemas.some((p) => p.codigo === 'PAUSADA')]);
    await llamar(ctrl.pausarProducto, { params: { id: P1.p.id }, body: { pausado: false } });
    restaurar();

    // ── 7 ───────────────────────────────────────────────────────────
    tit('7. PACKS CON UN COMPONENTE PAUSADO');
    const pack = await ProductVariant.create({ productId: P2.p.id, businessId: negocio.id, sku: 'QA-PM-PACK', variante1Nombre: 'Pack', variante1Valor: '2', esPack: true, stock: 0, stockMinimo: 0 });
    const ajeno = await ProductVariant.create({ productId: P2.p.id, businessId: negocio.id, sku: 'QA-PM-PACK2', variante1Nombre: 'Pack', variante1Valor: '3', esPack: true, stock: 0, stockMinimo: 0 });
    await PackComponente.create({ businessId: negocio.id, packVariantId: pack.id, componenteVariantId: P3.vs[0].id, cantidad: 1 });
    await PackComponente.create({ businessId: negocio.id, packVariantId: pack.id, componenteVariantId: P3.vs[1].id, cantidad: 1 });
    await PackComponente.create({ businessId: negocio.id, packVariantId: ajeno.id, componenteVariantId: P1.vs[1].id, cantidad: 1 });
    const cp = async () => {
      const m = await cantidadesPublicables(negocio.id, [local], await ProductVariant.findAll({ where: { id: [pack.id, ajeno.id] } }), { cuentaId: A.id });
      return [m.get(pack.id), m.get(ajeno.id)];
    };
    let [cPack, cAjeno] = await cp();
    chk('sin pausas: el pack se arma (5) y no está pausado', [5, false], [cPack.cantidad, cPack.pausada]);
    await llamar(ctrl.pausarVariante, { params: { variantId: P3.vs[0].id }, body: { pausado: true } });
    [cPack, cAjeno] = await cp();
    chk('un componente pausado: el pack sale en 0 y pausado', [0, true], [cPack.cantidad, cPack.pausada]);
    chk('el pack de otra prenda no se toca', [5, false], [cAjeno.cantidad, cAjeno.pausada]);
    await llamar(ctrl.pausarVariante, { params: { variantId: P3.vs[0].id }, body: { pausado: false } });
    await llamar(ctrl.pausarProducto, { params: { id: P3.p.id }, body: { pausado: true } });
    [cPack] = await cp();
    chk('o el producto del componente pausado: también en 0', [0, true], [cPack.cantidad, cPack.pausada]);
    await llamar(ctrl.pausarProducto, { params: { id: P3.p.id }, body: { pausado: false } });
    [cPack, cAjeno] = await cp();
    chk('al reanudar vuelve el pack', [5, false], [cPack.cantidad, cPack.pausada]);
    // La reserva y la venta de packs ya hechos no miran la pausa: disponibleDePack no cambia.
    const packService = require('../src/services/packService');
    await llamar(ctrl.pausarVariante, { params: { variantId: P3.vs[0].id }, body: { pausado: true } });
    chk('el mostrador arma el pack aunque esté pausado (disponibleDePack no mira la pausa)', 5, await packService.disponibleDePack(pack.id, local.id));
    await llamar(ctrl.pausarVariante, { params: { variantId: P3.vs[0].id }, body: { pausado: false } });

    // ── 8 ───────────────────────────────────────────────────────────
    tit('8. EL MOSTRADOR SIGUE VENDIENDO LO PAUSADO');
    await llamar(ctrl.pausarProducto, { params: { id: P2.p.id }, body: { pausado: true } });
    const antes = (await VariantStock.findOne({ where: { productVariantId: P2.v.id, locationId: local.id } })).stock;
    await stock.mover({ variantId: P2.v.id, businessId: negocio.id, locationId: local.id, delta: -1, tipo: 'venta', motivo: 'QA venta física de lo pausado' });
    chk('vender por mostrador una variante pausada descuenta del estante', antes - 1, (await VariantStock.findOne({ where: { productVariantId: P2.v.id, locationId: local.id } })).stock);
    await llamar(ctrl.pausarProducto, { params: { id: P2.p.id }, body: { pausado: false } });

    // ── 9 ───────────────────────────────────────────────────────────
    tit('9. LA CUENTA SIN SINCRONIZACIÓN CAÍDA NO TUMBA LA PAUSA');
    restaurar();
    FALLA.put = true;
    const rCaida = await llamar(ctrl.pausarVariante, { params: { variantId: P2.v.id }, body: { pausado: true } });
    FALLA.put = false;
    chk('si ML falla al poner en 0 la cuenta apagada: la pausa queda guardada y avisa', [200, true, true], [rCaida.status, rCaida.json.pausado, (rCaida.json.avisos || []).some((a) => /OJO/.test(a))]);
    await llamar(ctrl.pausarVariante, { params: { variantId: P2.v.id }, body: { pausado: false } });
  } catch (e) {
    console.log('\x1b[31mEXPLOTÓ\x1b[0m', e);
    ko++;
  }

  tit('Limpieza');
  await limpiar();
  chk('no queda ninguna cuenta ni producto de prueba', [0, 0], [await MercadoLibreAccount.count({ where: { mlUserId: Object.values(U) } }), await Product.count({ where: { sku: { [Op.like]: 'QA-PM-%' } } })]);

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
