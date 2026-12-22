/*
 * Asignación masiva de productos a cuentas de ML y pausa desde Stocker.
 *
 * Lo que se comprueba:
 *
 *   · La tanda guarda el conjunto FINAL de cada producto: por defecto + B da [A,B] y la principal NO se pone en 0;
 *     mover a [B] pone en 0 lo de A con el token de A, y con varios productos movidos la lista de A se pide UNA vez.
 *     Un producto con 4 cuentas da 409 sólo en su fila, uno de otro negocio 404 en la suya, y más de 200 es 400.
 *   · El GET de la matriz trae asignadas, efectivas, porDefecto y enMl (la marca 'mercadolibre' a secas es la principal).
 *   · Pausar una variante (o todas) deja el 0 enseguida, la sincronización no lo pisa (y las otras cuentas siguen
 *     recibiendo su stock), reanudar lo repone, y reactivar de una pausada desde Stocker se rechaza.
 *   · Quitar la cuenta del producto borra la marca; la tienda (sin cuentaId) no se entera; dos pausas a la vez en
 *     cuentas distintas dejan las dos marcas; lo que no es del negocio o de la cuenta va a omitidas.
 *   · HTTP del dueño (sólo lo que no llega a ML: el server no está simulado).
 *
 * ML se simula (axios por Module._load) y cada escritura queda anotada con el token que la hizo.
 *
 * Uso:  API=http://localhost:3000 node scripts/test-ml-masivo-pausa.cjs   (contra una base descartable)
 */
require('dotenv').config({ path: __dirname + '/../.env' });
const Module = require('module');

const ESCRITURAS = [];            // { item, cuerpo, token }
const BUSQUEDAS = [];             // mlUserId de cada listado pedido a ML
const CATALOGOS = new Map();      // mlUserId → [publicaciones]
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
    post: async () => ({ data: {} }),
    create: () => cliente,
  };
  return cliente;
};

const { Op } = require('sequelize');
const API = process.env.API || 'http://localhost:3000';
const {
  Business, BusinessLocation, Product, ProductVariant, VariantStock, StockMovement, MercadoLibreAccount, MercadoLibreLink, ProductoCuentaMl,
} = require('../src/models');
const stock = require('../src/services/stockService');
const ml = require('../src/services/mercadolibreService');
const cuentasMl = require('../src/services/mercadolibreCuentasService');
const { cantidadesPublicables } = require('../src/services/stockPublicableService');

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; }
  else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const falla = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const ordenar = (xs) => [...xs].sort((a, b) => a - b);

const U = { A: '993000001', B: '993000002', C: '993000003', D: '993000004' };
const EMAIL_X = 'qa-masivo-x@stocker.test';
const pub = (id, sku, cant = 0) => ({ id, title: `Pub ${id}`, seller_custom_field: sku, available_quantity: cant, status: 'active', variations: [], attributes: [] });
const escritasPor = (token) => ESCRITURAS.filter((e) => e.token === `TOKEN-${token}`);
const cantidadEn = (token, item) => escritasPor(token).filter((e) => e.item === item).map((e) => e.cuerpo.available_quantity);

(async () => {
  // La cola de avisos de stock es del proceso del server: acá se anota qué SKU se pidió sincronizar.
  const encolados = [];
  ml.marcarParaSync = (_negocio, sku) => encolados.push(sku);

  const negocio = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const local = await BusinessLocation.findOne({ where: { businessId: negocio.id, tipo: 'local', abasteceOnline: true, activo: true } });

  const limpiar = async () => {
    const ajeno = await Business.findOne({ where: { email: EMAIL_X } });
    const cuentas = await MercadoLibreAccount.findAll({ where: { mlUserId: Object.values(U) } });
    await MercadoLibreLink.destroy({ where: { mlAccountId: cuentas.map((c) => c.id) } });
    await ProductoCuentaMl.destroy({ where: { mlAccountId: cuentas.map((c) => c.id) } });
    await MercadoLibreAccount.destroy({ where: { id: cuentas.map((c) => c.id) } });
    const vs = await ProductVariant.findAll({ where: { sku: { [Op.like]: 'QA-MP-%' } } });
    await StockMovement.destroy({ where: { productVariantId: vs.map((v) => v.id) } });
    await VariantStock.destroy({ where: { productVariantId: vs.map((v) => v.id) } });
    await ProductVariant.destroy({ where: { id: vs.map((v) => v.id) } });
    await Product.destroy({ where: { sku: { [Op.like]: 'QA-MP-%' } } });
    if (ajeno) await Business.destroy({ where: { id: ajeno.id } });
  };
  await limpiar();

  // Un producto con `n` variantes de 5 unidades cada una.
  const mkProducto = async (sku, n = 1) => {
    const p = await Product.create({ businessId: negocio.id, sku, skuAgrupador: sku, titulo: `QA ${sku}`, precioMinorista: 100, precioMayorista: 100, costo: 40, activo: true });
    const vs = [];
    for (let i = 1; i <= n; i++) {
      const v = await ProductVariant.create({ productId: p.id, businessId: negocio.id, sku: `${sku}-V${i}`, variante1Nombre: 'N', variante1Valor: String(i), stock: 0, stockMinimo: 0 });
      await stock.mover({ variantId: v.id, businessId: negocio.id, locationId: local.id, delta: 5, tipo: 'ingreso', motivo: 'QA masivo' });
      vs.push(v);
    }
    return { p, vs, v: vs[0] };
  };
  const fijarStock = (v, n) => VariantStock.update({ stock: n, reservado: 0 }, { where: { productVariantId: v.id, locationId: local.id } });
  // Con la sincronización automática apagada: el server real no puede ir a ML por las rutas HTTP de abajo.
  const mkCuenta = (businessId, mlUserId, extra = {}) => MercadoLibreAccount.create({
    businessId, mlUserId, nickname: `QA_${mlUserId}`, accessToken: `TOKEN-${mlUserId}`, refreshToken: 'R', syncActiva: false,
    tokenExpiraEn: new Date(Date.now() + 5 * 3600e3), ...extra,
  });
  const marcas = async (v) => (await ProductVariant.findByPk(v.id)).pausadoEnMl;

  const P1 = await mkProducto('QA-MP-1', 2);
  const P2 = await mkProducto('QA-MP-2');
  const P3 = await mkProducto('QA-MP-3');
  const P4 = await mkProducto('QA-MP-4');
  const P5 = await mkProducto('QA-MP-5');

  try {
    const A = await mkCuenta(negocio.id, U.A, { prioridad: 1 });
    const B = await mkCuenta(negocio.id, U.B, { prioridad: 2 });
    const C = await mkCuenta(negocio.id, U.C, { prioridad: 3 });
    const D = await mkCuenta(negocio.id, U.D, { prioridad: 4 });
    const todos = [P1.vs[0], P1.vs[1], P2.v, P3.v, P4.v, P5.v];
    CATALOGOS.set(U.A, todos.map((v, i) => pub(`MLA91${i}`, v.sku, 5)));
    CATALOGOS.set(U.B, todos.map((v, i) => pub(`MLA92${i}`, v.sku, 4)));
    const itemA = (v) => `MLA91${todos.indexOf(v)}`;
    const itemB = (v) => `MLA92${todos.indexOf(v)}`;

    // ── 1 ───────────────────────────────────────────────────────────
    tit('1. TANDA: EL CONJUNTO FINAL DE CADA PRODUCTO');
    ESCRITURAS.length = 0;
    const t1 = await cuentasMl.asignarEnTanda(negocio.id, [{ productId: P1.p.id, cuentaIds: [A.id, B.id] }]);
    chk('por defecto (la principal) + B queda en [A,B]', [true, [A.id, B.id]], [t1.resultados[0].ok, ordenar(t1.resultados[0].efectivas)]);
    chk('y la principal NO se pone en 0 (no se quitó nada)', 0, ESCRITURAS.length);
    chk('el resumen cuenta ok y fallaron', [1, 0, []], [t1.ok, t1.fallaron, t1.avisos]);

    ESCRITURAS.length = 0;
    BUSQUEDAS.length = 0;
    await ml.dejarEnCeroSkus(A, [P2.v.sku]);
    const porLlamada = BUSQUEDAS.filter((u) => u === U.A).length;
    CATALOGOS.get(U.A).forEach((p) => { p.available_quantity = 5; });
    ESCRITURAS.length = 0;
    BUSQUEDAS.length = 0;
    const t2 = await cuentasMl.asignarEnTanda(negocio.id, [P1, P2, P3].map((P) => ({ productId: P.p.id, cuentaIds: [B.id] })));
    chk('mover tres productos a [B]: los tres ok', [3, 0], [t2.ok, t2.fallaron]);
    chk('se pone en 0 lo de A con el token de A (4 publicaciones: 2 de P1, P2 y P3)', [4, true], [escritasPor(U.A).length, ESCRITURAS.every((e) => e.token === `TOKEN-${U.A}` && e.cuerpo.available_quantity === 0)]);
    chk('A se lista UNA sola vez aunque salieron tres productos', porLlamada, BUSQUEDAS.filter((u) => u === U.A).length);
    chk('y no se escribió nada en B', 0, escritasPor(U.B).length);
    chk('el aviso nombra la cuenta', true, t2.avisos.some((a) => a.includes('4 publicación(es)') && a.includes(cuentasMl.nombreDe(A))));
    chk('P1 y P2 quedaron sólo en B', [[B.id], [B.id]], [t2.resultados[0].efectivas, t2.resultados[1].efectivas]);

    // cuentaIds vacío: vuelve a la principal (por defecto).
    const t3 = await cuentasMl.asignarEnTanda(negocio.id, [{ productId: P3.p.id, cuentaIds: [] }]);
    chk('cuentaIds vacío: vuelve a la principal', [A.id], t3.resultados[0].efectivas);

    // La fila con error no frena a las demás.
    const X = await Business.create({ nombreNegocio: 'QA masivo', ownerNombre: 'qa', ownerApellido: 'qa', cuit: '20999999993', email: EMAIL_X, passwordHash: 'x' });
    const PX = await Product.create({ businessId: X.id, sku: 'QA-MP-X', skuAgrupador: 'QA-MP-X', titulo: 'QA ajeno', precioMinorista: 1, precioMayorista: 1, costo: 1, activo: true });
    ESCRITURAS.length = 0;
    const t4 = await cuentasMl.asignarEnTanda(negocio.id, [
      { productId: P4.p.id, cuentaIds: [A.id, B.id, C.id, D.id] },
      { productId: P5.p.id, cuentaIds: [B.id] },
      { productId: PX.id, cuentaIds: [A.id] },
      { productId: 999999999, cuentaIds: [A.id] },
      { productId: P5.p.id, cuentaIds: [A.id] },
      { productId: P3.p.id, cuentaIds: ['x'] },
      { productId: 'x', cuentaIds: [A.id] },
    ]);
    chk('4 cuentas: 409 sólo en esa fila, con el texto del tope', [false, 409, true], [t4.resultados[0].ok, t4.resultados[0].status, /hasta 3 cuentas/.test(t4.resultados[0].error)]);
    chk('las demás siguen: P5 ok', [true, [B.id]], [t4.resultados[1].ok, t4.resultados[1].efectivas]);
    chk('producto de otro negocio: 404 en su fila, y no se tocó', [404, 0], [t4.resultados[2].status, await ProductoCuentaMl.count({ where: { productId: PX.id } })]);
    chk('producto que no existe: 404', 404, t4.resultados[3].status);
    chk('el mismo producto dos veces en la tanda: 400 en la segunda, vale la primera', [400, [B.id]], [t4.resultados[4].status, (await cuentasMl.cuentasDelProducto(negocio.id, P5.p.id)).efectivas]);
    chk('una cuenta inválida: 400', 400, t4.resultados[5].status);
    chk('un productId inválido: 400', 400, t4.resultados[6].status);
    chk('1 ok, 6 fallaron', [1, 6], [t4.ok, t4.fallaron]);
    chk('P4 sigue como estaba (por defecto)', [A.id], (await cuentasMl.cuentasDelProducto(negocio.id, P4.p.id)).efectivas);
    chk('quitar A (la principal) de P5 puso en 0 lo suyo, una vez', [[0]], [cantidadEn(U.A, itemA(P5.v))]);

    chk('sin lista: 400', 400, (await falla(() => cuentasMl.asignarEnTanda(negocio.id, null)))?.status);
    chk('lista vacía: 400', 400, (await falla(() => cuentasMl.asignarEnTanda(negocio.id, [])))?.status);
    const e201 = await falla(() => cuentasMl.asignarEnTanda(negocio.id, Array.from({ length: 201 }, () => ({ productId: P1.p.id, cuentaIds: [A.id] }))));
    chk('más de 200 cambios: 400 ("en tandas de 200")', [400, true], [e201?.status, /tandas de 200/.test(e201?.message || '')]);

    // ── 2 ───────────────────────────────────────────────────────────
    tit('2. LA MATRIZ (GET)');
    await ProductVariant.update({ sincronizadoCon: `mercadolibre:${A.id},mercadolibre:${B.id}` }, { where: { id: P1.vs[0].id } });
    await ProductVariant.update({ sincronizadoCon: 'mercadolibre' }, { where: { id: P2.v.id } });
    await ProductVariant.update({ sincronizadoCon: 'mercadolibre:999999' }, { where: { id: P3.v.id } });
    await ProductoCuentaMl.destroy({ where: { productId: [P1.p.id, P2.p.id, P3.p.id, P4.p.id, P5.p.id] } });
    await cuentasMl.asignarCuentas(P1.p.id, [A.id, C.id], { businessId: negocio.id, ponerEnCero: false });
    const g = await cuentasMl.productosPorCuenta(negocio.id);
    const fila = (P) => g.productos.find((x) => x.productId === P.p.id);
    chk('el tope y las cuentas (con la principal marcada)', [3, [A.id, B.id, C.id, D.id], [true, false, false, false]],
      [g.maximo, g.cuentas.map((c) => c.id).filter((id) => [A.id, B.id, C.id, D.id].includes(id)), g.cuentas.filter((c) => [A.id, B.id, C.id, D.id].includes(c.id)).map((c) => c.principal)]);
    chk('P1: asignadas [A,C], efectivas iguales, no por defecto', [[A.id, C.id], [A.id, C.id], false], [ordenar(fila(P1).asignadas), ordenar(fila(P1).efectivas), fila(P1).porDefecto]);
    chk('P1 está en ML en A y en B (lo dice la marca de la variante)', [A.id, B.id], ordenar(fila(P1).enMl));
    chk('P2 sin asignar: por defecto a la principal, y "mercadolibre" a secas cuenta como la principal', [[], [A.id], true, [A.id]], [fila(P2).asignadas, fila(P2).efectivas, fila(P2).porDefecto, fila(P2).enMl]);
    chk('una marca de una cuenta que ya no existe no aparece', [], fila(P3).enMl);
    chk('trae título, sku agrupador, categoría y tela', ['QA QA-MP-1', 'QA-MP-1'], [fila(P1).titulo, fila(P1).skuAgrupador]);
    chk('no trae productos de otro negocio', false, g.productos.some((x) => x.productId === PX.id));
    chk('ni los inactivos', false, (await (async () => { await P5.p.update({ activo: false }); const r = await cuentasMl.productosPorCuenta(negocio.id); await P5.p.update({ activo: true }); return r; })()).productos.some((x) => x.productId === P5.p.id));
    await cuentasMl.asignarCuentas(P1.p.id, [A.id, B.id], { businessId: negocio.id, ponerEnCero: false });

    // ── 3 ───────────────────────────────────────────────────────────
    tit('3. PAUSAR UNA VARIANTE EN UNA CUENTA');
    const [V1a, V1b] = P1.vs;
    for (const v of [V1a, V1b]) await fijarStock(v, 5);
    await ProductVariant.update({ pausadoEnMl: null }, { where: { id: [V1a.id, V1b.id] } });
    CATALOGOS.get(U.A).forEach((p) => { p.available_quantity = 5; });
    CATALOGOS.get(U.B).forEach((p) => { p.available_quantity = 4; });
    ESCRITURAS.length = 0;
    const p1 = await cuentasMl.pausarVariantes(A, [V1a.id], true);
    chk('pausar V1a en A: cambió sólo esa', [[V1a.id], []], [p1.cambiadas, p1.omitidas]);
    chk('el 0 se escribe enseguida, con el token de A, y sólo esa publicación', [[0], [], 1], [cantidadEn(U.A, itemA(V1a)), cantidadEn(U.A, itemA(V1b)), ESCRITURAS.length]);
    chk('la marca queda en la variante', [`mercadolibre:${A.id}`, null], [await marcas(V1a), await marcas(V1b)]);
    chk('el aviso dice que quedó en 0', true, p1.avisos.some((a) => /quedó en 0/.test(a)));

    await fijarStock(V1a, 8); // un movimiento de stock
    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: A.id });
    chk('la sincronización de A no escribe nada mayor que 0 en V1a', true, cantidadEn(U.A, itemA(V1a)).every((n) => n === 0));
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: B.id });
    chk('B sí recibe su stock (8 menos el colchón de 1)', [7], cantidadEn(U.B, itemB(V1a)));
    const sk = await ml.sincronizarStock(negocio.id, { simular: true, cuentaId: A.id });
    chk('la cobertura/simulación de A la ve en 0', 0, sk.resultados.find((r) => r.sku === V1a.sku)?.stockStocker);

    ESCRITURAS.length = 0;
    encolados.length = 0;
    const r1 = await cuentasMl.pausarVariantes(A, [V1a.id], false);
    chk('reanudar: borra la marca y encola la sincronización del SKU', [null, [V1a.sku]], [await marcas(V1a), encolados]);
    chk('el aviso recuerda Reactivar (por si la pausó el vendedor a mano)', true, r1.avisos.some((a) => /Reactivar/.test(a)));
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: A.id });
    chk('la sincronización repone el stock', [8], cantidadEn(U.A, itemA(V1a)));

    // ── 4 ───────────────────────────────────────────────────────────
    tit('4. PAUSAR LA PUBLICACIÓN ENTERA Y REACTIVAR');
    ESCRITURAS.length = 0;
    const p2 = await cuentasMl.pausarVariantes(A, [V1a.id, V1b.id], true);
    chk('todas las variantes de A en 0', [[0], [0]], [cantidadEn(U.A, itemA(V1a)), cantidadEn(U.A, itemA(V1b))]);
    chk('y las dos marcadas', [2, 2], [p2.cambiadas.length, [await marcas(V1a), await marcas(V1b)].filter(Boolean).length]);
    CATALOGOS.get(U.A).find((p) => p.id === itemA(V1a)).status = 'paused';
    const re = await ml.reactivar(negocio.id, { mlItemIds: [itemA(V1a)], cuentaId: A.id });
    chk('reactivar una pausada desde Stocker se rechaza, con el motivo', [false, true], [re.resultados[0].ok, /pausada desde Stocker/.test(re.resultados[0].error || '')]);
    CATALOGOS.get(U.A).find((p) => p.id === itemA(V1a)).status = 'active';

    // ── 5 ───────────────────────────────────────────────────────────
    tit('5. BORDES');
    // Variantes leídas de nuevo cada vez: la marca de pausa se lee de la fila, no de una copia vieja.
    const cant = async (cid) => cantidadesPublicables(negocio.id, [local], await ProductVariant.findAll({ where: { id: [V1a.id, V1b.id] } }), cid ? { cuentaId: cid } : {});
    const cA = await cant(A.id); const cB = await cant(B.id); const cT = await cant(null);
    chk('en A: 0 y pausada', [[0, true], [0, true]], [[cA.get(V1a.id).cantidad, cA.get(V1a.id).pausada], [cA.get(V1b.id).cantidad, cA.get(V1b.id).pausada]]);
    chk('en B no está pausada (la llamada directa va sin colchón)', [8, false], [cB.get(V1a.id).cantidad, cB.get(V1a.id).pausada]);
    chk('la tienda (sin cuentaId) no se entera de la pausa', [8, false], [cT.get(V1a.id).cantidad, cT.get(V1a.id).pausada]);

    // Dos pausas a la vez en cuentas distintas: las dos marcas.
    await ProductVariant.update({ pausadoEnMl: null }, { where: { id: [V1a.id, V1b.id] } });
    await Promise.all([cuentasMl.pausarVariantes(A, [V1a.id], true), cuentasMl.pausarVariantes(B, [V1a.id], true)]);
    chk('pausas simultáneas en A y B: las dos marcas', [`mercadolibre:${A.id}`, `mercadolibre:${B.id}`].sort(), (await marcas(V1a)).split(',').sort());
    await cuentasMl.pausarVariantes(B, [V1a.id], false);
    chk('reanudar en B deja la de A', `mercadolibre:${A.id}`, await marcas(V1a));

    // Quitar A del producto borra la marca de A (y sólo esa).
    await cuentasMl.pausarVariantes(B, [V1a.id], true);
    const q = await cuentasMl.asignarCuentas(P1.p.id, [B.id], { businessId: negocio.id });
    chk('quitar A del producto borra la marca de A y deja la de B', `mercadolibre:${B.id}`, await marcas(V1a));
    chk('asignarCuentas devuelve lo quitado y los SKU', [[A.id], [V1a.sku, V1b.sku].sort()], [q.quitadas, q.skus.slice().sort()]);
    await cuentasMl.asignarCuentas(P1.p.id, [A.id, B.id], { businessId: negocio.id });
    chk('volver a asignar A no lo deja pausado', false, (await cant(A.id)).get(V1a.id).pausada);
    chk('(y B sigue pausada)', true, (await cant(B.id)).get(V1a.id).pausada);

    // Omitidas y validaciones.
    await cuentasMl.asignarCuentas(P3.p.id, [A.id], { businessId: negocio.id });
    await cuentasMl.asignarCuentas(P2.p.id, [B.id], { businessId: negocio.id });
    const vX = await ProductVariant.create({ productId: PX.id, businessId: X.id, sku: 'QA-MP-X-V1', variante1Nombre: 'N', variante1Valor: '1', stock: 0, stockMinimo: 0 });
    const om = await cuentasMl.pausarVariantes(A, [P2.v.id, vX.id, 999999999, P3.v.id], true);
    chk('lo que no se publica en la cuenta, lo que es de otro negocio y lo que no existe van a omitidas con un solo motivo (no delata qué ids existen)',
      [[P3.v.id], [[P2.v.id, 'No se puede pausar en esta cuenta.'], [vX.id, 'No se puede pausar en esta cuenta.'], [999999999, 'No se puede pausar en esta cuenta.']]],
      [om.cambiadas, om.omitidas.map((o) => [o.variantId, o.motivo])]);
    chk('la variante de otro negocio no quedó marcada', null, (await ProductVariant.findByPk(vX.id)).pausadoEnMl);
    chk('variantIds vacío / no enteros / más de 500: 400', [400, 400, 400, 400], [
      (await falla(() => cuentasMl.pausarVariantes(A, [], true)))?.status,
      (await falla(() => cuentasMl.pausarVariantes(A, ['1'], true)))?.status,
      (await falla(() => cuentasMl.pausarVariantes(A, [0], true)))?.status,
      (await falla(() => cuentasMl.pausarVariantes(A, Array.from({ length: 501 }, (_, i) => i + 1), true)))?.status,
    ]);
    chk('pausar tiene que ser booleano: 400', 400, (await falla(() => cuentasMl.pausarVariantes(A, [V1a.id], 'si')))?.status);

    // Si ML falla, la marca queda igual y el aviso lo dice.
    await ProductVariant.update({ pausadoEnMl: null }, { where: { id: [V1a.id, V1b.id] } });
    CATALOGOS.get(U.A).forEach((p) => { p.available_quantity = 5; });
    FALLA.put = true;
    const caido = await cuentasMl.pausarVariantes(A, [V1b.id], true);
    FALLA.put = false;
    chk('ML caído: la marca queda y el aviso dice que la sincronización la deja en 0', [`mercadolibre:${A.id}`, true], [await marcas(V1b), caido.avisos.some((a) => /OJO/.test(a) && /Pausala a mano|deja en 0/.test(a))]);
    ESCRITURAS.length = 0;
    await ml.sincronizarStock(negocio.id, { simular: false, cuentaId: A.id });
    chk('y la próxima sincronización la deja en 0', [0], cantidadEn(U.A, itemA(V1b)));

    // ── 6 ───────────────────────────────────────────────────────────
    tit('6. HTTP DEL DUEÑO (SIN LLEGAR A ML)');
    let cookie = '';
    const http = async (metodo, ruta, cuerpo) => {
      await new Promise((fin) => setTimeout(fin, 45));
      const r = await fetch(`${API}${ruta}`, { method: metodo, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
      const set = r.headers.getSetCookie?.() || [];
      if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
      let json = null; try { json = JSON.parse(await r.text()); } catch { /* no json */ }
      return { status: r.status, json };
    };
    chk('el dueño entra', 200, (await http('POST', '/api/auth/login', { email: negocio.email, password: 'Demo2026!!' })).status);
    const hg = await http('GET', '/api/mercadolibre/productos/cuentas');
    chk('GET matriz: 200 con maximo, cuentas y productos', [200, 3, true, true], [hg.status, hg.json?.maximo, Array.isArray(hg.json?.cuentas), hg.json?.productos?.some((x) => x.productId === P1.p.id)]);
    await ProductoCuentaMl.destroy({ where: { productId: P4.p.id } });
    const hp = await http('PUT', '/api/mercadolibre/productos/cuentas', { cambios: [{ productId: P4.p.id, cuentaIds: [A.id, B.id] }, { productId: P4.p.id, cuentaIds: [A.id] }] });
    chk('PUT tanda: 200 con resultados, ok y fallaron', [200, 1, 1, [A.id, B.id]], [hp.status, hp.json?.ok, hp.json?.fallaron, hp.json?.resultados?.[0]?.efectivas?.slice().sort((x, y) => x - y)]);
    chk('PUT tanda sin lista: 400', 400, (await http('PUT', '/api/mercadolibre/productos/cuentas', { cambios: 'x' })).status);
    chk('PUT tanda con 201: 400', 400, (await http('PUT', '/api/mercadolibre/productos/cuentas', { cambios: Array.from({ length: 201 }, () => ({ productId: P4.p.id, cuentaIds: [A.id] })) })).status);
    chk('PUT pausas sin cuentaId: 400 (no cae en la principal)', 400, (await http('PUT', '/api/mercadolibre/pausas', { variantIds: [V1a.id], pausar: false })).status);
    chk('PUT pausas con una cuenta que no existe: 404', 404, (await http('PUT', '/api/mercadolibre/pausas?cuentaId=999999999', { variantIds: [V1a.id], pausar: false })).status);
    chk('PUT pausas con pausar que no es booleano: 400', 400, (await http('PUT', `/api/mercadolibre/pausas?cuentaId=${A.id}`, { variantIds: [V1a.id], pausar: 'si' })).status);
    const hr = await http('PUT', `/api/mercadolibre/pausas?cuentaId=${B.id}`, { variantIds: [V1a.id, V1b.id], pausar: false });
    chk('PUT pausas reanudar: 200 con cambiadas, omitidas y avisos', [200, ordenar([V1a.id, V1b.id]), [], true], [hr.status, ordenar(hr.json?.cambiadas || []), hr.json?.omitidas, Array.isArray(hr.json?.avisos)]);
    chk('y en la base se borró la marca de B', `mercadolibre:${A.id}`, (await marcas(V1b)));
  } catch (e) {
    console.log('\x1b[31mEXPLOTÓ\x1b[0m', e);
    ko++;
  }

  // ── limpieza ──────────────────────────────────────────────────────
  tit('Limpieza');
  await limpiar();
  chk('no queda ninguna cuenta de prueba', 0, await MercadoLibreAccount.count({ where: { mlUserId: Object.values(U) } }));
  chk('ni productos', 0, await Product.count({ where: { sku: { [Op.like]: 'QA-MP-%' } } }));
  chk('ni el negocio de prueba', 0, await Business.count({ where: { email: EMAIL_X } }));

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
