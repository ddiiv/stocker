/*
 * Correcciones de la auditoría de varias cuentas de ML (v4.40 a v4.46).
 *
 * Lo que se comprueba, por hallazgo:
 *   · A-2/A-3/A-1: lo que una cuenta tiene publicado y no le toca (de un SKU del negocio) se pone en 0 en su próxima
 *     sincronización, y no se cuenta como "huérfano"; al quitarle un producto con ML caído, el próximo barrido lo
 *     corrige; al cambiar la principal, la cuenta que perdió productos los deja en 0. Con la sincronización de la cuenta
 *     apagada o en simulación no se escribe nada.
 *   · A-6: una venta de un SKU que no es de la cuenta no recorre su catálogo.
 *   · A-7/P-1: dejarEnCeroSkus manda en paralelo y avisa que Full sigue vendiendo.
 *   · A-8/P-3/P-4: pausar encola la sincronización; reanudar vale aunque el producto ya no se publique ahí.
 *   · A-4/A-11/A-12: desconectar con pedidos abiertos es 409 (el pase a otro negocio sigue), cuenta los productos que
 *     pasan a la principal y limpia las marcas de la cuenta.
 *   · K-1/A-5: el callback sólo vale en el navegador que pidió la autorización (cookie + hash en el state); el pase de
 *     cuenta (`mover`) sólo sale de un 409 real, firmado y para este negocio; el rechazo no lleva pistas del otro negocio.
 *   · K-2: 15 asignaciones a la vez sobre el mismo producto no agotan el pool de conexiones.
 *   · A-9: borrar un producto pone en 0 sus publicaciones en todas las cuentas.
 *   · K-4/K-5: las fotos se cargan sólo con Mercado Libre o tienda propia; la tienda no puede apuntar a la red interna.
 *   · A-10: un vendedor repetido entre negocios no mete pedidos en uno cualquiera.
 *   · A-13/A-14/A-19/A-20 y las validaciones chicas.
 *
 * ML se simula (axios por Module._load). Uso: API=http://localhost:3000 node scripts/test-ml-auditoria.cjs (base descartable).
 */
require('dotenv').config({ path: __dirname + '/../.env' });
process.env.ML_BARRIDO = 'off'; // nada automático hacia ML: lo que se prueba se llama a mano
const Module = require('module');

const ESCRITURAS = [];            // { item, cuerpo, token }
const ESCRITURAS_UP = [];         // user-products
const BUSQUEDAS = [];             // mlUserId de cada listado pedido a ML
const CATALOGOS = new Map();      // mlUserId → [publicaciones]
const PERFILES = new Map();       // code → { user_id, nickname }
const FALLA = { put: false };
const DEMORA = { put: 0 };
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
      if (url.endsWith('/users/me')) {
        const perfil = PERFILES.get(tokenDe(cfg).replace('tk-', ''));
        return { data: { id: perfil?.user_id, nickname: perfil?.nickname } };
      }
      if (url.includes('/user-products/')) {
        return { data: { locations: [{ type: 'selling_address', quantity: 12 }, { type: 'meli_facility', quantity: 10 }] }, headers: { 'x-version': '3' } };
      }
      const e = new Error(`404 simulado para ${url}`); e.response = { status: 404 }; throw e;
    },
    put: async (url, cuerpo, cfg) => {
      if (DEMORA.put) await new Promise((fin) => setTimeout(fin, DEMORA.put));
      if (FALLA.put) { const e = new Error('ML caído'); e.response = { status: 500, data: {} }; throw e; }
      if (url.includes('/user-products/')) { ESCRITURAS_UP.push({ up: (url.match(/user-products\/([^/]+)/) || [])[1], cuerpo }); return { data: {} }; }
      const item = (url.match(/\/items\/([^/?]+)/) || [])[1];
      ESCRITURAS.push({ item, cuerpo, token: tokenDe(cfg) });
      const pub = todas().find((p) => p.id === item);
      if (pub && cuerpo.available_quantity !== undefined) pub.available_quantity = cuerpo.available_quantity;
      return { data: pub || {} };
    },
    post: async (url, cuerpo) => {
      if (url.endsWith('/oauth/token')) {
        const code = new URLSearchParams(cuerpo).get('code');
        const perfil = PERFILES.get(code);
        if (!perfil) { const e = new Error('code inválido'); e.response = { status: 400, data: {} }; throw e; }
        return { data: { access_token: `tk-${code}`, refresh_token: `rf-${code}`, expires_in: 21600, user_id: perfil.user_id } };
      }
      return { data: {} };
    },
    create: () => cliente,
  };
  return cliente;
};

const { Op } = require('sequelize');
const {
  Business, BusinessLocation, Product, ProductVariant, VariantStock, StockMovement, MercadoLibreAccount, MercadoLibreLink,
  ProductoCuentaMl, PedidoPlataforma,
} = require('../src/models');
const stock = require('../src/services/stockService');
const ml = require('../src/services/mercadolibreService');
const cuentasMl = require('../src/services/mercadolibreCuentasService');
const publicar = require('../src/services/mercadolibrePublicarService');
const revendedor = require('../src/services/mercadolibreRevendedorService');
const pedidos = require('../src/services/mercadolibrePedidosService');
const mlCtrl = require('../src/controllers/mercadolibreController');
const productCtrl = require('../src/controllers/productController');
const { verifyToken, signToken } = require('../src/utils/jwt');
const { requireFeature } = require('../src/middleware/plan');
const { FEATURES } = require('../src/config/planes');
const routes = require('../src/routes');
const db = require('../src/config/database');

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; }
  else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const falla = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

const U = { A: '994000001', B: '994000002', C: '994000003', D: '994000004', N: '994000007', X: '994000009', X2: '994000010', R: '994000011' };
const EMAIL_X = 'qa-auditoria-x@stocker.test';
const pub = (id, sku, cant = 0, extra = {}) => ({ id, title: `Pub ${id}`, seller_custom_field: sku, available_quantity: cant, status: 'active', variations: [], attributes: [], ...extra });
const escritasPor = (token) => ESCRITURAS.filter((e) => e.token === `TOKEN-${token}`);
const cantidadEn = (token, item) => escritasPor(token).filter((e) => e.item === item).map((e) => e.cuerpo.available_quantity);

// Llama a un controlador como lo haría express y devuelve lo que contestó.
const llamar = async (handler, req) => {
  const salida = { status: 200, json: null, redirect: null, cookies: [], borradas: [] };
  const res = {
    status(n) { salida.status = n; return this; },
    json(x) { salida.json = x; return this; },
    send() { return this; },
    redirect(u) { salida.redirect = u; return this; },
    cookie(n, v, o) { salida.cookies.push({ n, v, o }); return this; },
    clearCookie(n, o) { salida.borradas.push({ n, o }); return this; },
  };
  let error = null;
  await handler({ query: {}, params: {}, body: {}, cookies: {}, secure: true, ...req }, res, (e) => { error = e; });
  return { ...salida, error };
};
const paramsDe = (u) => new URL(u, 'http://x').searchParams;

(async () => {
  const encolados = [];
  const marcarOriginal = ml.marcarParaSync;
  ml.marcarParaSync = (_negocio, sku) => encolados.push(sku);

  const negocio = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const local = await BusinessLocation.findOne({ where: { businessId: negocio.id, tipo: 'local', abasteceOnline: true, activo: true } });
  let X = null;

  const limpiar = async () => {
    const ajeno = await Business.findOne({ where: { email: EMAIL_X } });
    const cuentas = await MercadoLibreAccount.findAll({ where: { mlUserId: Object.values(U) } });
    const ids = cuentas.map((c) => c.id);
    await PedidoPlataforma.destroy({ where: { pedidoExterno: { [Op.like]: 'QA-AUD-%' } } });
    await MercadoLibreLink.destroy({ where: { mlAccountId: ids } });
    await ProductoCuentaMl.destroy({ where: { mlAccountId: ids } });
    await MercadoLibreAccount.destroy({ where: { id: ids } });
    const vs = await ProductVariant.findAll({ where: { sku: { [Op.like]: 'QA-AUD-%' } } });
    await StockMovement.destroy({ where: { productVariantId: vs.map((v) => v.id) } });
    await VariantStock.destroy({ where: { productVariantId: vs.map((v) => v.id) } });
    await ProductVariant.destroy({ where: { id: vs.map((v) => v.id) } });
    await Product.destroy({ where: { sku: { [Op.like]: 'QA-AUD-%' } } });
    if (ajeno) await Business.destroy({ where: { id: ajeno.id } });
  };
  await limpiar();

  const mkProducto = async (sku, n = 1) => {
    const p = await Product.create({ businessId: negocio.id, sku, skuAgrupador: sku, titulo: `QA ${sku}`, precioMinorista: 100, precioMayorista: 100, costo: 40, activo: true });
    const vs = [];
    for (let i = 1; i <= n; i++) {
      const v = await ProductVariant.create({ productId: p.id, businessId: negocio.id, sku: `${sku}-V${i}`, variante1Nombre: 'N', variante1Valor: String(i), stock: 0, stockMinimo: 0 });
      await stock.mover({ variantId: v.id, businessId: negocio.id, locationId: local.id, delta: 5, tipo: 'ingreso', motivo: 'QA auditoría' });
      vs.push(v);
    }
    return { p, vs, v: vs[0] };
  };
  const mkCuenta = (businessId, mlUserId, extra = {}) => MercadoLibreAccount.create({
    businessId, mlUserId, nickname: `QA_${mlUserId}`, accessToken: `TOKEN-${mlUserId}`, refreshToken: 'R',
    tokenExpiraEn: new Date(Date.now() + 5 * 3600e3), ...extra,
  });
  const marcasDe = async (v, campo) => (await ProductVariant.findByPk(v.id))[campo];

  const P1 = await mkProducto('QA-AUD-1', 2);
  const P2 = await mkProducto('QA-AUD-2');
  const P3 = await mkProducto('QA-AUD-3');
  const P4 = await mkProducto('QA-AUD-4');
  const P5 = await mkProducto('QA-AUD-5');

  try {
    const A = await mkCuenta(negocio.id, U.A, { prioridad: 1 });
    const B = await mkCuenta(negocio.id, U.B, { prioridad: 2 });
    const reponer = () => {
      CATALOGOS.set(U.A, [pub('MLA941', P1.v.sku, 5), pub('MLA942', P2.v.sku, 5), pub('MLA945', P5.v.sku, 5)]);
      CATALOGOS.set(U.B, [pub('MLB941', P1.v.sku, 7), pub('MLB942', P2.v.sku, 7), pub('MLB945', P5.v.sku, 7)]);
    };
    reponer();

    // ── 1 ───────────────────────────────────────────────────────────
    tit('1. LO PUBLICADO EN UNA CUENTA QUE NO LE TOCA SE PONE EN 0 (A-2, A-3, A-1)');
    ESCRITURAS.length = 0;
    const sim = await ml.sincronizarStock(negocio.id, { simular: true, cuentaId: B.id });
    chk('en simulación no se escribe nada, pero se lista como "no asignado"', [0, 3, 0], [ESCRITURAS.length, sim.noAsignadosMl.length, sim.huerfanosMl.length]);
    await B.update({ syncActiva: false });
    await ml.sincronizarStock(negocio.id, { cuentaId: B.id });
    chk('con la sincronización de la cuenta apagada tampoco se escribe', 0, ESCRITURAS.length);
    await B.update({ syncActiva: true });
    const r1 = await ml.sincronizarStock(negocio.id, { cuentaId: B.id });
    chk('B publica SKU del negocio que van a la principal: quedan en 0, con el token de B', [[0], [0], [0]], [cantidadEn(U.B, 'MLB941'), cantidadEn(U.B, 'MLB942'), cantidadEn(U.B, 'MLB945')]);
    chk('no son huérfanos (el SKU existe en Stocker) y el resumen y el aviso lo dicen', [0, 3, 3, true], [r1.huerfanosMl.length, r1.noAsignadosMl.length, r1.resumen.noAsignadosACero, r1.avisos.some((a) => a.includes('Puse en 0 3'))]);
    chk('las duplicadas siguen contando aparte', 0, r1.resumen.duplicadasACero);
    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { cuentaId: B.id });
    chk('la siguiente pasada no escribe nada (ya está en 0)', 0, ESCRITURAS.length);
    // un SKU que no existe en Stocker sigue siendo huérfano y no se toca
    CATALOGOS.get(U.B).push(pub('MLB999', 'SKU-AJENO-QA', 4));
    const r1b = await ml.sincronizarStock(negocio.id, { cuentaId: B.id });
    chk('un SKU que no existe en Stocker sigue siendo huérfano y no se toca', [['SKU-AJENO-QA'], []], [r1b.huerfanosMl.map((h) => h.sku), cantidadEn(U.B, 'MLB999')]);
    CATALOGOS.get(U.B).pop();

    tit('2. UNA VENTA NO RECORRE EL CATÁLOGO DE LAS CUENTAS QUE NO PUBLICAN ESE SKU (A-6)');
    reponer();
    BUSQUEDAS.length = 0; ESCRITURAS.length = 0;
    const rv = await ml.sincronizarStock(negocio.id, { cuentaId: B.id, skus: [P1.v.sku] });
    chk('B no publica P1: no se pidió nada a ML y el resultado vuelve vacío', [0, 0, 0], [BUSQUEDAS.filter((u) => u === U.B).length, ESCRITURAS.length, rv.resultados.length]);
    await cuentasMl.asignarCuentas(P1.p.id, [A.id, B.id], { businessId: negocio.id, ponerEnCero: false });
    const rv2 = await ml.sincronizarStock(negocio.id, { cuentaId: B.id, skus: [P1.v.sku] });
    chk('con P1 asignado a B sí se recorre, y B recibe 4 (5 menos el colchón de 1)', [true, [4], 1], [BUSQUEDAS.filter((u) => u === U.B).length > 0, cantidadEn(U.B, 'MLB941'), rv2.resultados.length]);
    chk('queda anotada la marca de B en la variante', true, String(await marcasDe(P1.v, 'sincronizadoCon')).includes(`mercadolibre:${B.id}`));

    tit('3. SI ML FALLA AL QUITAR LA CUENTA, EL PRÓXIMO BARRIDO LA PONE EN 0 (A-3, A-12)');
    FALLA.put = true;
    const q = await cuentasMl.asignarCuentas(P1.p.id, [A.id], { businessId: negocio.id });
    FALLA.put = false;
    chk('el aviso dice que no se pudo y la publicación de B sigue con stock', [true, 4], [q.avisos.some((a) => /OJO/.test(a)), CATALOGOS.get(U.B).find((p) => p.id === 'MLB941').available_quantity]);
    chk('quitar la cuenta saca su marca de "sincronizado con" (no queda un chip falso)', false, String(await marcasDe(P1.v, 'sincronizadoCon')).includes(`mercadolibre:${B.id}`));
    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { cuentaId: B.id });
    chk('el barrido de B deja en 0 lo que ya no es suyo', [0], cantidadEn(U.B, 'MLB941'));

    tit('4. CAMBIAR LA PRINCIPAL DEJA A LA ANTERIOR EN 0 EN LO QUE PERDIÓ (A-1)');
    reponer();
    await A.update({ prioridad: 5 }); await B.update({ prioridad: 1 });
    ESCRITURAS.length = 0;
    await ml.sincronizarCuentasEnSegundoPlano(negocio.id);
    chk('P2 (sin asignar) ahora es de B: A lo deja en 0 y B lo publica entero (es la principal)', [[0], [5]], [cantidadEn(U.A, 'MLA942'), cantidadEn(U.B, 'MLB942')]);
    chk('P1 sigue asignado a A: A lo publica con colchón (ya no es la principal)', [4], cantidadEn(U.A, 'MLA941'));
    // por HTTP (el controlador): sin el interruptor de lo automático no sincroniza; con activa:false avisa
    const cA = (cambios) => llamar(mlCtrl.actualizarCuenta, { auth: { businessId: negocio.id }, params: { id: A.id }, body: cambios });
    ESCRITURAS.length = 0;
    const pr = await cA({ prioridad: 1 });
    chk('PATCH prioridad: 200 (y con ML_BARRIDO=off no sincroniza solo)', [200, 0], [pr.status, ESCRITURAS.length]);
    await B.update({ prioridad: 2 });
    const pa = await cA({ activa: false });
    chk('PATCH activa:false avisa que sus publicaciones siguen con el último stock', [200, 1, true], [pa.status, pa.json?.avisos?.length, /siguen con el último stock/.test(pa.json?.avisos?.[0] || '')]);
    await cA({ activa: true });

    tit('5. VALIDACIONES DE PATCH /cuentas/:id (A-19)');
    chk('clientId no numérico: 400 (no 500)', 400, (await cA({ clientId: 'abc' })).error?.status);
    chk('clientId objeto: 400', 400, (await cA({ clientId: { a: 1 } })).error?.status);
    chk('etiqueta objeto: 400 (no se guarda "[object Object]")', [400, null], [(await cA({ etiqueta: { x: 1 } })).error?.status, (await MercadoLibreAccount.findByPk(A.id)).etiqueta]);
    chk('prioridad arreglo [5]: 400', 400, (await cA({ prioridad: [5] })).error?.status);
    chk('ganancia objeto: 400', 400, (await cA({ gananciaPct: {} })).error?.status);
    await A.update({ publicarConfig: '{roto' });
    const rota = await cA({ colchon: 2 });
    chk('un publicarConfig corrupto no da 500: se pisa con lo nuevo', [200, true], [rota.status, JSON.parse((await MercadoLibreAccount.findByPk(A.id)).publicarConfig).colchon === 2]);
    await A.update({ publicarConfig: null });

    // ── 6 ───────────────────────────────────────────────────────────
    tit('6. PAUSAR Y PONER EN 0 EN TANDA (A-7, A-8, P-1, P-3, P-4)');
    const P6 = await mkProducto('QA-AUD-6', 20);
    CATALOGOS.set(U.A, [...CATALOGOS.get(U.A), ...P6.vs.map((v, i) => pub(`MLA96${i}`, v.sku, 5))]);
    DEMORA.put = 100;
    const t0 = Date.now();
    await ml.dejarEnCeroSkus(A, P6.vs.map((v) => v.sku));
    const dur = Date.now() - t0;
    DEMORA.put = 0;
    chk('20 PUT de 100 ms salen en paralelo (en serie serían 2 s)', [true, 20], [dur < 1400, escritasPor(U.A).filter((e) => e.item.startsWith('MLA96') && e.cuerpo.available_quantity === 0).length]);

    CATALOGOS.get(U.A).push(pub('MLA970', 'QA-AUD-FULL', 12, { user_product_id: 'MLAU970', shipping: { logistic_type: 'fulfillment', tags: ['self_service_in'] } }));
    ESCRITURAS_UP.length = 0;
    const av = await ml.dejarEnCeroSkus(A, ['QA-AUD-FULL']);
    chk('Full + Flex: se pone en 0 Flex y se AVISA que Full sigue vendiendo', [[0], true], [ESCRITURAS_UP.map((e) => e.cuerpo.quantity), av.some((a) => /Full/.test(a) && /sigue vendiendo/.test(a))]);
    CATALOGOS.get(U.A).pop();

    encolados.length = 0;
    await cuentasMl.pausarVariantes(A, [P2.v.id], true);
    chk('pausar también encola la sincronización del SKU (una sync en vuelo no puede dejar el 0 pisado)', [P2.v.sku], encolados);
    // Se lo sacamos a A (borra su marca) y se la devolvemos a mano: la marca huérfana que dejaba una carrera.
    await cuentasMl.asignarCuentas(P2.p.id, [B.id], { businessId: negocio.id, ponerEnCero: false });
    await ProductVariant.update({ pausadoEnMl: `mercadolibre:${A.id}` }, { where: { id: P2.v.id } });
    const reanudo = await cuentasMl.pausarVariantes(A, [P2.v.id], false);
    chk('reanudar vale aunque el producto ya no se publique en esa cuenta: la marca se borra', [[P2.v.id], null], [reanudo.cambiadas, await marcasDe(P2.v, 'pausadoEnMl')]);
    const noPausa = await cuentasMl.pausarVariantes(A, [P2.v.id], true);
    chk('pero pausar en una cuenta donde no se publica sigue siendo una omitida', [[], [P2.v.id]], [noPausa.cambiadas, noPausa.omitidas.map((o) => o.variantId)]);
    await cuentasMl.asignarCuentas(P2.p.id, [], { businessId: negocio.id, ponerEnCero: false });

    // ── 7 ───────────────────────────────────────────────────────────
    tit('7. DESCONECTAR UNA CUENTA CON OTRAS QUEDANDO (A-4, A-11, A-12)');
    const C = await mkCuenta(negocio.id, U.C, { prioridad: 3 });
    await cuentasMl.asignarCuentas(P4.p.id, [C.id], { businessId: negocio.id, ponerEnCero: false });
    await ProductVariant.update({ sincronizadoCon: `mercadolibre:${C.id},mercadolibre:${A.id}`, pausadoEnMl: `mercadolibre:${C.id}` }, { where: { id: P4.v.id } });
    await PedidoPlataforma.create({ businessId: negocio.id, plataforma: 'mercadolibre', mlAccountId: C.id, pedidoExterno: 'QA-AUD-1', estado: 'aceptado' });
    const e409 = await falla(() => cuentasMl.desconectar(negocio.id, C.id));
    chk('con un pedido sin despachar: 409 y la cuenta sigue', [409, true, 1], [e409?.status, /1 pedido\(s\) sin despachar/.test(e409?.message || ''), await MercadoLibreAccount.count({ where: { id: C.id } })]);
    const forzada = await cuentasMl.desconectar(negocio.id, C.id, { forzar: true });
    chk('forzada (el pase a otro negocio): sigue y cuenta lo abierto y los productos que van a la principal', [1, 1, 1], [forzada.desconectadas, forzada.pedidosAbiertos, forzada.alPrincipal]);
    chk('las marcas de la cuenta salen de la variante (queda la de A) y no queda pausa', [`mercadolibre:${A.id}`, null], [await marcasDe(P4.v, 'sincronizadoCon'), await marcasDe(P4.v, 'pausadoEnMl')]);
    const D = await mkCuenta(negocio.id, U.D, { prioridad: 4 });
    await PedidoPlataforma.create({ businessId: negocio.id, plataforma: 'mercadolibre', mlAccountId: D.id, pedidoExterno: 'QA-AUD-2', estado: 'aceptado', estadoEnvio: 'despachado' });
    chk('un pedido ya despachado no frena', [1, 0], await (async () => { const r = await cuentasMl.desconectar(negocio.id, D.id); return [r.desconectadas, r.pedidosAbiertos]; })());

    // ── 8 ───────────────────────────────────────────────────────────
    tit('8. EL OAUTH SÓLO VALE EN EL NAVEGADOR QUE LO PIDIÓ, Y EL PASE ES UN 409 REAL (K-1, A-5, A-15)');
    X = await Business.create({ nombreNegocio: 'QA auditoría', ownerNombre: 'qa', ownerApellido: 'qa', cuit: '20999999994', email: EMAIL_X, passwordHash: 'x' });
    const xA = await mkCuenta(X.id, U.X, { prioridad: 1 });
    await mkCuenta(X.id, U.X2, { prioridad: 2 });
    for (const [code, user] of [['cN', U.N], ['cX', U.X]]) PERFILES.set(code, { user_id: user, nickname: `NICK_${user}` });
    const stateDe = (opciones) => new URL(ml.urlAutorizacion(negocio.id, { intencion: 'nueva', ...opciones })).searchParams.get('state');
    chk('el state lleva el hash del nonce (y no el nonce); sin nonce no lleva nada', [ml.huellaDeNonce('abc'), null], [ml.leerState(stateDe({ nonce: 'abc' })).n, ml.leerState(stateDe({})).n]);
    const cb = (code, state, cookie) => llamar(mlCtrl.callback, { query: { code, state }, cookies: cookie ? { ml_oauth: cookie } : {} });
    const motivo = (r) => paramsDe(r.redirect).get('ml_error') || '';
    const antesN = await MercadoLibreAccount.count({ where: { businessId: negocio.id } });
    const sinCookie = await cb('cN', stateDe({ nonce: 'n1' }), null);
    chk('un state válido SIN la cookie (el link se lo mandaron a otro): rechazado', [true, antesN], [/no salió de este navegador/.test(motivo(sinCookie)), await MercadoLibreAccount.count({ where: { businessId: negocio.id } })]);
    chk('y el callback borra la cookie igual', true, sinCookie.borradas.some((c) => c.n === 'ml_oauth'));
    chk('con la cookie de otro pedido: rechazado', true, /no salió de este navegador/.test(motivo(await cb('cN', stateDe({ nonce: 'n1' }), 'otra'))));
    chk('un state sin nonce (anterior a este arreglo) con cualquier cookie: rechazado', true, /no salió de este navegador/.test(motivo(await cb('cN', stateDe({}), 'n1'))));
    const bien = await cb('cN', stateDe({ nonce: 'n2' }), 'n2');
    chk('con su cookie: conecta el vendedor nuevo', [true, antesN + 1], [paramsDe(bien.redirect).get('ml_ok') === '1', await MercadoLibreAccount.count({ where: { businessId: negocio.id } })]);

    const rechazo = await cb('cX', stateDe({ nonce: 'n3' }), 'n3');
    const pq = paramsDe(rechazo.redirect);
    const pase = pq.get('ml_mover');
    const pasePayload = pase ? verifyToken(pase) : null;
    chk('la cuenta de otro negocio vuelve con un pase FIRMADO para este negocio y ese vendedor, y el nick', [U.X, negocio.id, 'ml_mover', `NICK_${U.X}`], [pasePayload?.mlUserId, pasePayload?.businessId, pasePayload?.tipo, pq.get('nick')]);
    chk('y sin ninguna pista del nombre del otro negocio', [false, false], [pq.has('pista'), rechazo.redirect.includes('QA')]);

    const urlCon = (query, negocioId = negocio.id) => llamar(mlCtrl.authUrl, { auth: { businessId: negocioId }, query });
    const inventado = await urlCon({ mover: U.X });
    chk('?mover=<un mlUserId inventado>: 400 y no se firma nada', [400, 0], [inventado.status, inventado.cookies.length]);
    const ajeno = await urlCon({ mover: signToken({ tipo: 'ml_mover', businessId: X.id, mlUserId: U.X }, { expiresIn: '10m' }) });
    chk('un pase firmado para OTRO negocio: 400', 400, ajeno.status);
    const otroTipo = await urlCon({ mover: signToken({ tipo: 'ml_oauth', businessId: negocio.id, mlUserId: U.X }, { expiresIn: '10m' }) });
    chk('un token de otro tipo (un state) no sirve de pase: 400', 400, otroTipo.status);
    const conPase = await urlCon({ mover: pase });
    const cookieOauth = conPase.cookies.find((c) => c.n === 'ml_oauth');
    const stateConPase = paramsDe(conPase.json.url).get('state');
    chk('con el pase del callback: devuelve la URL, el state firma `mover` y el hash del nonce', [U.X, ml.huellaDeNonce(cookieOauth?.v)], [ml.leerState(stateConPase)?.mover, ml.leerState(stateConPase)?.n]);
    chk('la cookie es httpOnly, Lax, con path al callback y de 10 minutos', [true, 'lax', '/api/mercadolibre/callback', 600000], [cookieOauth?.o?.httpOnly, cookieOauth?.o?.sameSite, cookieOauth?.o?.path, cookieOauth?.o?.maxAge]);

    // el pase de verdad: X tiene un pedido abierto en esa cuenta y otra cuenta más (quedan): el pase no se frena
    await PedidoPlataforma.create({ businessId: X.id, plataforma: 'mercadolibre', mlAccountId: xA.id, pedidoExterno: 'QA-AUD-3', estado: 'aceptado' });
    const pasado = await cb('cX', stateConPase, cookieOauth.v);
    chk('con el pase y la cookie la cuenta pasa a este negocio aunque el otro tenga pedidos abiertos', [true, negocio.id], [paramsDe(pasado.redirect).get('ml_ok') === '1', (await MercadoLibreAccount.findOne({ where: { mlUserId: U.X } }))?.businessId]);

    // ── 9 ───────────────────────────────────────────────────────────
    tit('9. 15 ASIGNACIONES A LA VEZ NO AGOTAN EL POOL (K-2)');
    const P7 = await mkProducto('QA-AUD-7');
    const t1 = Date.now();
    const lote = await Promise.allSettled(Array.from({ length: 15 }, (_, i) => cuentasMl.asignarCuentas(P7.p.id, i % 2 ? [A.id] : [A.id, B.id], { businessId: negocio.id, ponerEnCero: false })));
    chk('todas terminan rápido y sin error (antes: 30 s y 503 por el pool)', [true, 0], [Date.now() - t1 < 15000, lote.filter((r) => r.status === 'rejected').length]);

    // ── 10 ──────────────────────────────────────────────────────────
    tit('10. BORRAR UN PRODUCTO PONE EN 0 SUS PUBLICACIONES EN TODAS LAS CUENTAS (A-9)');
    reponer();
    await cuentasMl.asignarCuentas(P5.p.id, [A.id, B.id], { businessId: negocio.id, ponerEnCero: false });
    ESCRITURAS.length = 0;
    const del = await llamar(productCtrl.deleteProduct, { params: { id: P5.p.id }, auth: { businessId: negocio.id } });
    chk('borrar P5: en A y en B queda en 0, y el 200 trae los avisos', [null, [0], [0], true], [del.error, cantidadEn(U.A, 'MLA945'), cantidadEn(U.B, 'MLB945'), Array.isArray(del.json?.avisos)]);
    chk('y el producto quedó inactivo', false, (await Product.findByPk(P5.p.id)).activo);

    // ── 11 ──────────────────────────────────────────────────────────
    tit('11. LAS FOTOS PIDEN MERCADO LIBRE O TIENDA PROPIA, Y LA TIENDA NO PUEDE SER LA RED INTERNA (K-4, K-5)');
    const capa = { auth: { businessId: negocio.id }, method: 'POST' };
    const pasa = async (claves) => { let siguio = false; let corto = null; await requireFeature(claves)(capa, { status: (n) => ({ json: () => { corto = n; } }) }, () => { siguio = true; }); return siguio ? 'pasa' : corto; };
    chk('requireFeature acepta una lista: alcanza con una; con ninguna, 402', ['pasa', 402], [await pasa(['no_existe', FEATURES.ECOMMERCE]), await pasa(['no_existe', 'tampoco'])]);
    const capaPost = routes.stack.find((l) => l.route?.path === '/products/:id/fotos' && l.route.methods.post);
    const capaGet = routes.stack.find((l) => l.route?.path === '/products/:id/fotos' && l.route.methods.get);
    chk('subir, ordenar y cambiar fotos tienen el candado de plan de más; listar no', [true, true, true, false], [
      capaPost.route.stack.length === 6,
      routes.stack.find((l) => l.route?.path === '/products/:id/fotos/orden' && l.route.methods.put).route.stack.length === 4,
      routes.stack.find((l) => l.route?.path === '/products/:id/fotos/:fotoId' && l.route.methods.patch).route.stack.length === 4,
      capaGet.route.stack.length > 3,
    ]);
    for (const url of ['https://127.0.0.1:5432', 'https://localhost', 'https://postgres.railway.internal:5432', 'https://169.254.169.254', 'https://[::1]', 'https://10.0.0.5', 'https://192.168.1.10', 'https://intranet', 'https://172.16.0.1', 'https://[::ffff:127.0.0.1]']) {
      const e = await falla(() => publicar.validarParametros({ tiendaUrl: url, fuenteFotos: 'tienda' }));
      chk(`la tienda ${url} se rechaza (400)`, 400, e?.status);
    }
    chk('una tienda pública sigue valiendo', 'https://apiisu.up.railway.app', publicar.validarParametros({ tiendaUrl: 'https://apiisu.up.railway.app', fuenteFotos: 'tienda' }).tiendaUrl);
    let pedidoAHttp = 0;
    const eLect = await falla(() => publicar.indiceDeFotos('https://postgres.railway.internal:5432', 'https://x.test/f', { http: { get: async () => { pedidoAHttp += 1; return { data: [] }; } } }));
    chk('una dirección interna ya guardada tampoco se lee: 400 y ni se intenta la conexión', [400, 0], [eLect?.status, pedidoAHttp]);
    const eCon = await falla(() => publicar.indiceDeFotos('https://tienda.publica.test', 'https://x.test/f2', { http: { get: async () => { throw new Error('connect ECONNREFUSED 10.1.2.3:5432'); } }, esperar: async () => {} }));
    chk('un fallo de conexión no devuelve el texto del error (no sirve de escáner)', [502, false], [eCon?.status, /ECONNREFUSED|10\.1\.2\.3/.test(eCon?.message || '')]);

    // ── 12 ──────────────────────────────────────────────────────────
    tit('12. UN VENDEDOR REPETIDO ENTRE NEGOCIOS NO META PEDIDOS EN UNO CUALQUIERA (A-10, K-22)');
    await db.query('DROP INDEX IF EXISTS uq_ml_accounts_mluser');
    const dupA = await mkCuenta(negocio.id, U.R, { prioridad: 6 });
    const dupB = await mkCuenta(X.id, U.R, { prioridad: 6 });
    const r12 = await pedidos.procesarNotificacion({ topic: 'orders_v2', resource: '/orders/1', userId: U.R });
    chk('con el mismo user_id en dos negocios la notificación se ignora', 'vendedor repetido entre negocios', r12?.ignorado);
    await MercadoLibreAccount.destroy({ where: { id: [dupA.id, dupB.id] } });
    await db.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_ml_accounts_mluser ON mercadolibre_accounts ("mlUserId") WHERE "mlUserId" IS NOT NULL');

    // ── 13 ──────────────────────────────────────────────────────────
    tit('13. LIQUIDACIÓN, IDS Y REVENDEDOR (A-20, K-15, A-13)');
    const R = await mkCuenta(negocio.id, U.R, { prioridad: 7, tipo: 'revendedor' });
    chk('desde el año 0 y un 30 de febrero: 400, no 500', [400, 400, 400], [
      (await falla(() => revendedor.liquidacion(R, { desde: '0000-01-01', hasta: '2026-12-01' })))?.status,
      (await falla(() => revendedor.liquidacion(R, { desde: '2026-02-30', hasta: '2026-03-01' })))?.status,
      (await falla(() => revendedor.liquidacion(R, { desde: '2026-13-01', hasta: '2026-12-01' })))?.status]);
    chk('un día real sigue andando', true, Boolean(await revendedor.liquidacion(R, { desde: '2026-12-01', hasta: '2026-12-02' })));
    const raros = await cuentasMl.asignarEnTanda(negocio.id, [
      { productId: true, cuentaIds: [A.id] }, { productId: [P7.p.id], cuentaIds: [A.id] }, { productId: '0x2', cuentaIds: [A.id] }, { productId: ' 2', cuentaIds: [A.id] },
    ]);
    chk('productId true, [id], "0x2" o " 2": 400 en su fila', [400, 400, 400, 400], raros.resultados.map((r) => r.status));
    chk('cuentaIds con "0x2", "1e0" o " 2": 400', [400, 400, 400], [
      (await falla(() => cuentasMl.asignarCuentas(P7.p.id, ['0x2'], { businessId: negocio.id })))?.status,
      (await falla(() => cuentasMl.asignarCuentas(P7.p.id, ['1e0'], { businessId: negocio.id })))?.status,
      (await falla(() => cuentasMl.asignarCuentas(P7.p.id, [' 2'], { businessId: negocio.id })))?.status]);
    const conAlcance = cuentasMl.paraElAlcance({ mlAccountIds: [R.id] }, { lugares: [{ nombre: 'Depósito Central' }], resultados: [{ sku: 'a', lugar: 'Depósito', margenMl: 2, despachadoPor: 'Camila', local: 'X', stockStocker: 3 }] });
    chk('para un revendedor se sacan los nombres del personal y de los locales y el margen', [{ resultados: [{ sku: 'a', stockStocker: 3 }] }], [conAlcance]);
    chk('para el dueño la respuesta pasa tal cual', true, cuentasMl.paraElAlcance({}, { lugares: [1] }).lugares.length === 1);
    chk('GET sync con skus que no es una lista: 400 (no sincroniza todo)', 400, (await llamar(mlCtrl.sync, { auth: { businessId: negocio.id }, body: { skus: 'todo' } })).status);
    chk('preview con ML que contesta 401: 409 "reconectá" y no un 500', [409, true], await (async () => {
      const e = Object.assign(new Error('401'), { isAxiosError: true, response: { status: 401 } });
      const orig = ml.sincronizarStock; ml.sincronizarStock = async () => { throw e; };
      const r = await llamar(mlCtrl.preview, { auth: { businessId: negocio.id } });
      ml.sincronizarStock = orig;
      return [r.error?.status, /Reconectá/.test(r.error?.message || '')];
    })());
  } catch (e) {
    console.log('\x1b[31mEXPLOTÓ\x1b[0m', e);
    ko++;
  }

  // ── limpieza ──────────────────────────────────────────────────────
  tit('Limpieza');
  ml.marcarParaSync = marcarOriginal;
  await db.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_ml_accounts_mluser ON mercadolibre_accounts ("mlUserId") WHERE "mlUserId" IS NOT NULL').catch(() => {});
  await limpiar();
  chk('no queda ninguna cuenta de prueba', 0, await MercadoLibreAccount.count({ where: { mlUserId: Object.values(U) } }));
  chk('ni productos', 0, await Product.count({ where: { sku: { [Op.like]: 'QA-AUD-%' } } }));
  chk('ni el negocio de prueba', 0, await Business.count({ where: { email: EMAIL_X } }));

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
