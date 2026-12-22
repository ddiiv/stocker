/*
 * Las cuentas de Mercado Libre de un negocio.
 *
 * Un negocio puede tener varias (la propia más otras propias o las de un revendedor que vende sobre el mismo
 * stock). Todo el código de ML que antes hacía `findOne({ businessId })` pide la cuenta acá: sin `cuentaId` es la
 * PRINCIPAL (prioridad más baja, y a igual prioridad la más vieja), así que con una sola cuenta nada cambia.
 *
 * Vive aparte de mercadolibreService para que lo usen los modelos de stock (qué se publica en cada cuenta) sin
 * dar la vuelta por el cliente HTTP de ML. No habla con ML: sólo lee y escribe la base.
 */

const { Op, TableHints } = require('sequelize');
const {
  db, Employee, MercadoLibreAccount, MercadoLibreLink, MercadoLibreGuia, MercadoLibreMensaje, MercadoLibreReclamo,
  PedidoPlataforma, ProductoCuentaMl, Product, ProductVariant,
} = require('../models');
const { log, sinDatos } = require('../utils/logger');
const { NO_ES_FERIA } = require('../utils/feria');

// Decididos por el dueño (2026-12-16). Son constantes y no un plan: si cambian, se cambian acá.
const MAX_CUENTAS_NEGOCIO = 5;
const MAX_CUENTAS_PRODUCTO = 3;

const ORDEN = [['prioridad', 'ASC'], ['id', 'ASC']];
const error = (status, mensaje) => Object.assign(new Error(mensaje), { status });
// Un id: un entero positivo, o un texto de sólo dígitos. Number() deja pasar true, [1], '0x2', '1e0' y ' 2'.
const idDe = (v) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : (typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : 0));

/*
 * El alcance de quien pide: null = todas las cuentas del negocio; una lista = un revendedor, que sólo ve y opera
 * esas. Sale de `req.auth.mlAccountIds`, que requireAuth escribe desde la fila del empleado (nunca del token).
 */
const alcanceDe = (auth) => (Array.isArray(auth?.mlAccountIds) ? auth.mlAccountIds : null);

/*
 * El filtro de alcance para lo que se busca por id de la fila (reclamos, mensajes, vínculos, pedidos): sin alcance
 * no filtra; con él, sólo filas de sus cuentas (las que quedaron sin cuenta no son de nadie del alcance).
 */
const filtroDeAlcance = (auth, campo = 'mlAccountId') => {
  const ids = alcanceDe(auth);
  return ids ? { [campo]: { [Op.in]: ids.length ? ids : [-1] } } : {};
};

/** Las cuentas del negocio, la principal primero. Con `alcance`, sólo esas (un revendedor). */
function cuentasDelNegocio(businessId, { soloActivas = false, alcance = null } = {}) {
  const where = { businessId };
  if (soloActivas) where.activa = { [Op.ne]: false };
  if (alcance) where.id = { [Op.in]: alcance.length ? alcance : [-1] };
  return MercadoLibreAccount.findAll({ where, order: ORDEN });
}

/*
 * Lo que es del dueño y no del revendedor en las respuestas compartidas (nombres del personal y de los locales, el
 * margen de seguridad de cada variante). Con alcance se sacan; sin alcance la respuesta pasa tal cual.
 */
const CLAVES_DEL_DUENO = new Set(['lugares', 'lugar', 'margenMl', 'despachadoPor', 'local']);
const paraElAlcance = (auth, datos) => (alcanceDe(auth) ? JSON.parse(JSON.stringify(datos), (k, v) => (CLAVES_DEL_DUENO.has(k) ? undefined : v)) : datos);

/** Las cuentas que puede ver quien hace el pedido. */
const cuentasDelAlcance = (req) => cuentasDelNegocio(req.auth.businessId, { alcance: alcanceDe(req.auth) });

/*
 * La principal: la propia de prioridad más baja y, a igual prioridad, la más vieja. Una cuenta de revendedor nunca
 * lo es (la prioridad es del dueño): si no, un revendedor con prioridad 1 dejaba sin sincronizar lo que no está
 * asignado a nadie. Null si no hay ninguna cuenta propia.
 */
function cuentaPrincipal(businessId, { transaction } = {}) {
  return MercadoLibreAccount.findOne({ where: { businessId, tipo: { [Op.ne]: 'revendedor' } }, order: ORDEN, transaction });
}

/*
 * La cuenta pedida, o la principal si no se pide ninguna.
 *
 * Una cuenta que no es de este negocio es un 404 y no un "no hay": la ruta recibe el id del navegador, y
 * contestar distinto según exista en otro negocio le diría a un negocio qué ids usa otro.
 * Null si el negocio no tiene ninguna cuenta (quien llama decide el mensaje).
 */
async function cuentaDe(businessId, cuentaId = null, { alcance = null } = {}) {
  if (cuentaId === null || cuentaId === undefined || cuentaId === '') {
    if (!alcance) return cuentaPrincipal(businessId);
    // Un revendedor sin pedir ninguna recibe la primera de SUS cuentas. Si ninguna existe más (la desconectaron) es un
    // 404, nunca null: null haría que quien llama use la principal del dueño con su token.
    const propia = (await cuentasDelNegocio(businessId, { alcance }))[0];
    if (!propia) throw error(404, 'Esa cuenta de Mercado Libre no existe en tu negocio.');
    return propia;
  }
  const id = Number(cuentaId);
  // Fuera del alcance es igual que no existir: el revendedor no se entera de qué otras cuentas hay.
  const cuenta = Number.isInteger(id) && id > 0 && (!alcance || alcance.includes(id))
    ? await MercadoLibreAccount.findOne({ where: { id, businessId } })
    : null;
  if (!cuenta) throw error(404, 'Esa cuenta de Mercado Libre no existe en tu negocio.');
  return cuenta;
}

/** La cuenta que pide una ruta: `?cuentaId=` (validada contra el negocio y el alcance de la sesión) o la principal. */
function cuentaDePedido(req) {
  return cuentaDe(req.auth.businessId, req.query?.cuentaId ?? null, { alcance: alcanceDe(req.auth) });
}

// Una cuenta de revendedor nunca es "la principal": la prioridad es siempre del dueño (ni aunque sea la única).
async function esPrincipal(cuenta) {
  if (cuenta.tipo === 'revendedor') return false;
  const p = await cuentaPrincipal(cuenta.businessId);
  return Boolean(p) && p.id === cuenta.id;
}

/*
 * El filtro de lo que es de una cuenta, para links, guías, mensajes, reclamos y pedidos.
 *
 * Lo que quedó sin cuenta (nulo) es de la principal: así lo anterior a las cuentas múltiples sigue siendo de
 * "la cuenta" aunque el relleno del arranque no haya pasado todavía.
 */
async function filtroDeCuenta(cuenta, campo = 'mlAccountId') {
  return { [campo]: (await esPrincipal(cuenta)) ? { [Op.or]: [cuenta.id, null] } : cuenta.id };
}

const nombreDe = (cuenta) => cuenta.etiqueta || cuenta.nickname || `cuenta ${cuenta.id}`;

function configDe(cuenta) {
  try { return JSON.parse(cuenta?.publicarConfig || '{}') || {}; } catch { return {}; }
}

/*
 * Cuántas unidades se le guardan a la principal antes de ofrecerlas en esta cuenta. La principal publica todo
 * lo disponible (0) y las demás dejan 1: la última unidad sólo se ofrece donde gana el dueño.
 */
async function colchonDe(cuenta) {
  const crudo = configDe(cuenta).colchon;
  const guardado = crudo === null || crudo === undefined || crudo === '' ? NaN : Number(crudo);
  if (Number.isFinite(guardado) && guardado >= 0) return Math.trunc(guardado);
  return (await esPrincipal(cuenta)) ? 0 : 1;
}

// ── Qué producto va a qué cuenta ──────────────────────────────────

/*
 * Una función que dice si un producto se publica en esta cuenta.
 *
 * Sin asignaciones, el producto va sólo a la principal (así el catálogo de antes sigue igual); con asignaciones,
 * a las asignadas. Una sola lectura por llamada: el filtro se aplica sobre cientos de variantes.
 */
async function productosDeLaCuenta(cuenta) {
  if (!cuenta) return () => true;
  const filas = await ProductoCuentaMl.findAll({ where: { businessId: cuenta.businessId }, attributes: ['productId', 'mlAccountId'] });
  const conAsignacion = new Set(filas.map((f) => f.productId));
  const propios = new Set(filas.filter((f) => f.mlAccountId === cuenta.id).map((f) => f.productId));
  const principal = await esPrincipal(cuenta);
  return (productId) => propios.has(productId) || (principal && !conAsignacion.has(productId));
}

/** Los ids de cuenta en los que se publica de verdad un producto (las asignadas, o la principal). */
async function cuentasEfectivas(businessId, productId, { transaction } = {}) {
  const filas = await ProductoCuentaMl.findAll({ where: { businessId, productId }, attributes: ['mlAccountId'], transaction });
  if (filas.length) return filas.map((f) => f.mlAccountId);
  // Con la misma transacción: pedir otra conexión mientras se tiene el bloqueo del producto agota el pool.
  const principal = await cuentaPrincipal(businessId, { transaction });
  return principal ? [principal.id] : [];
}

/** GET de la asignación: las asignadas y, si no hay ninguna, a cuál va por defecto. */
async function cuentasDelProducto(businessId, productId) {
  const producto = await Product.findOne({ where: { id: productId, businessId }, attributes: ['id'] });
  if (!producto) throw error(404, 'Producto no encontrado.');
  const filas = await ProductoCuentaMl.findAll({ where: { businessId, productId }, attributes: ['mlAccountId'] });
  const cuentas = await cuentasDelNegocio(businessId);
  const asignadas = filas.map((f) => f.mlAccountId);
  const principal = await cuentaPrincipal(businessId);
  const efectivas = asignadas.length ? asignadas : (principal ? [principal.id] : []);
  return {
    productId: producto.id,
    asignadas,
    efectivas,
    porDefecto: !asignadas.length,
    maximo: MAX_CUENTAS_PRODUCTO,
    cuentas: cuentas.map((c) => ({ id: c.id, nombre: nombreDe(c), tipo: c.tipo, principal: c.id === principal?.id })),
  };
}

const conBloqueo = (t) => (db.getDialect() === 'mssql' ? { tableHint: TableHints.UPDLOCK } : { lock: t.LOCK.UPDATE });

/*
 * Deja una marca de UNA cuenta ('mercadolibre:<id>', separadas por coma) en una columna de unas variantes:
 * `pausadoEnMl` (la pausa) o `sincronizadoCon` (dónde está publicada). Lee con bloqueo y reescribe por grupos de
 * igual valor (pocas consultas aunque sean cientos). Sólo toca esa columna. Con `desnuda`, saca también el
 * 'mercadolibre' a secas (lo anterior a las cuentas múltiples, que era de la principal).
 */
async function escribirMarca(campo, variantIds, cuentaId, poner, { transaction, desnuda = false }) {
  const mia = `mercadolibre:${cuentaId}`;
  for (let i = 0; i < variantIds.length; i += 1000) {
    const filas = await ProductVariant.findAll({
      where: { id: variantIds.slice(i, i + 1000) }, attributes: ['id', campo], order: [['id', 'ASC']], transaction, ...conBloqueo(transaction),
    });
    const grupos = new Map();
    for (const f of filas) {
      const marcas = new Set(String(f[campo] || '').split(',').map((x) => x.trim()).filter(Boolean));
      if (poner) marcas.add(mia); else { marcas.delete(mia); if (desnuda) marcas.delete('mercadolibre'); }
      const valor = [...marcas].join(',') || null;
      if (valor === (f[campo] || null)) continue;
      if (!grupos.has(valor)) grupos.set(valor, []);
      grupos.get(valor).push(f.id);
    }
    for (const [valor, lista] of grupos) await ProductVariant.update({ [campo]: valor }, { where: { id: lista }, transaction });
  }
}
const escribirPausa = (variantIds, cuentaId, pausar, opciones) => escribirMarca('pausadoEnMl', variantIds, cuentaId, pausar, opciones);

/*
 * Fija las cuentas de un producto. ÚNICO camino para escribir la asignación (la pantalla, la importación y la
 * publicación en tanda pasan por acá), así el tope vive en un solo lugar.
 *
 * La fila del producto se traba (FOR UPDATE) mientras se cuenta y se escribe: dos pedidos que suman cada uno una
 * cuenta no pueden dejar al producto con cuatro. Las cuentas tienen que ser del negocio del producto.
 *
 * Una cuenta que deja de publicar el producto queda con su publicación en 0 (pausada), no borrada: el vendedor la
 * puede volver a activar. Eso es contra ML y puede fallar sin deshacer la asignación; los avisos vuelven.
 * Con `ponerEnCero: false` (la tanda) no se llama a ML: devuelve `quitadas` y `skus` y quien llama los junta.
 *
 * Si la cuenta quitada tenía pausado el producto, la marca se borra: volver a asignarla no lo deja pausado y
 * Stock no muestra pausas en una cuenta que ya no lo publica.
 */
async function asignarCuentas(productId, ids, { businessId = null, ponerEnCero = true } = {}) {
  if (!Array.isArray(ids)) throw error(400, 'Mandá la lista de cuentas.');
  const pedidas = [...new Set(ids.map(idDe))];
  if (pedidas.some((n) => !n)) throw error(400, 'Hay un id de cuenta que no es válido.');
  if (pedidas.length > MAX_CUENTAS_PRODUCTO) {
    throw error(409, `Un producto se publica en hasta ${MAX_CUENTAS_PRODUCTO} cuentas de Mercado Libre: elegiste ${pedidas.length}.`);
  }

  const t = await db.transaction();
  let antes; let despues; let producto; let quitadas; let skus = [];
  try {
    producto = await Product.findOne({ where: { id: productId }, transaction: t, ...conBloqueo(t) });
    if (!producto || (businessId && producto.businessId !== businessId)) throw error(404, 'Producto no encontrado.');
    const negocio = producto.businessId;

    const propias = await MercadoLibreAccount.findAll({ where: { businessId: negocio, id: pedidas }, attributes: ['id'], transaction: t });
    if (propias.length !== pedidas.length) throw error(400, 'Alguna de las cuentas no es de este negocio.');

    antes = await cuentasEfectivas(negocio, producto.id, { transaction: t });
    const actuales = await ProductoCuentaMl.findAll({ where: { productId: producto.id }, transaction: t });
    const sobran = actuales.filter((f) => !pedidas.includes(f.mlAccountId));
    if (sobran.length) await ProductoCuentaMl.destroy({ where: { id: sobran.map((f) => f.id) }, transaction: t });
    const yaEstan = new Set(actuales.map((f) => f.mlAccountId));
    for (const id of pedidas.filter((x) => !yaEstan.has(x))) {
      await ProductoCuentaMl.create({ businessId: negocio, productId: producto.id, mlAccountId: id }, { transaction: t });
    }
    despues = await cuentasEfectivas(negocio, producto.id, { transaction: t });
    quitadas = antes.filter((id) => !despues.includes(id));
    if (quitadas.length || despues.some((id) => !antes.includes(id))) {
      const variantes = await ProductVariant.findAll({ where: { productId: producto.id }, attributes: ['id', 'sku', 'activo'], transaction: t });
      skus = variantes.filter((v) => v.activo && v.sku).map((v) => v.sku);
      const principal = await cuentaPrincipal(negocio, { transaction: t });
      for (const id of quitadas) {
        await escribirPausa(variantes.map((v) => v.id), id, false, { transaction: t });
        // Ya no se publica ahí: no puede seguir figurando como sincronizada (chip falso, y las marcas viejas desbordan la columna).
        await escribirMarca('sincronizadoCon', variantes.map((v) => v.id), id, false, { transaction: t, desnuda: principal?.id === id });
      }
    }
    await t.commit();
  } catch (e) {
    await t.rollback().catch(() => {});
    if (e.name === 'SequelizeUniqueConstraintError') throw error(409, 'Otra operación acaba de cambiar las cuentas de este producto: reintentá.');
    throw e;
  }

  const avisos = [];
  const ml = require('./mercadolibreService');
  if (ponerEnCero) {
    for (const id of quitadas) {
      try {
        const cuenta = await MercadoLibreAccount.findOne({ where: { id, businessId: producto.businessId } });
        if (cuenta && skus.length) avisos.push(...await ml.dejarEnCeroSkus(cuenta, skus));
      } catch (e) {
        avisos.push(`OJO: no se pudo poner en 0 lo publicado en la cuenta ${id} (${String(e.message).slice(0, 120)}). Pausalo a mano.`);
        log.warn('ml-cuentas', 'no se pudo poner en cero al quitar una cuenta del producto', { productId: producto.id, cuenta: id });
      }
    }
  }
  // Las cuentas nuevas reciben el stock enseguida y no en el próximo barrido.
  for (const sku of skus) ml.marcarParaSync(producto.businessId, sku);
  return { productId: producto.id, asignadas: pedidas, efectivas: despues, avisos, quitadas, skus };
}

const TANDA_PRODUCTOS = 200;

/*
 * GET de la matriz producto × cuenta: todos los productos activos que no son de feria, con sus cuentas asignadas
 * y efectivas, y en cuáles ya están publicados (`sincronizadoCon` de sus variantes: 'mercadolibre' a secas es la
 * principal). Tres lecturas y nada de ML. shortcut: sin paginar, filtra el front; paginar si el catálogo pasa de
 * ~10k productos.
 */
async function productosPorCuenta(businessId) {
  const [cuentas, principal, productos, filas, variantes] = await Promise.all([
    cuentasDelNegocio(businessId),
    cuentaPrincipal(businessId),
    Product.findAll({
      where: { businessId, activo: true, ...NO_ES_FERIA },
      attributes: ['id', 'skuAgrupador', 'titulo', 'categoria', 'tela'], order: [['titulo', 'ASC'], ['id', 'ASC']],
    }),
    ProductoCuentaMl.findAll({ where: { businessId }, attributes: ['productId', 'mlAccountId'] }),
    ProductVariant.findAll({ where: { businessId, activo: true }, attributes: ['productId', 'sincronizadoCon'] }),
  ]);
  const existentes = new Set(cuentas.map((c) => c.id));
  const asignadasDe = new Map();
  for (const f of filas) asignadasDe.set(f.productId, [...(asignadasDe.get(f.productId) || []), f.mlAccountId]);
  const enMlDe = new Map();
  for (const v of variantes) {
    for (const marca of String(v.sincronizadoCon || '').split(',')) {
      const m = marca.trim();
      const id = m === 'mercadolibre' ? principal?.id : Number((m.match(/^mercadolibre:(\d+)$/) || [])[1]);
      if (!existentes.has(id)) continue;
      if (!enMlDe.has(v.productId)) enMlDe.set(v.productId, new Set());
      enMlDe.get(v.productId).add(id);
    }
  }
  return {
    maximo: MAX_CUENTAS_PRODUCTO,
    cuentas: cuentas.map((c) => ({ id: c.id, nombre: nombreDe(c), tipo: c.tipo, principal: c.id === principal?.id })),
    productos: productos.map((p) => {
      const asignadas = asignadasDe.get(p.id) || [];
      return {
        productId: p.id, skuAgrupador: p.skuAgrupador, titulo: p.titulo, categoria: p.categoria, tela: p.tela,
        asignadas, efectivas: asignadas.length ? asignadas : (principal ? [principal.id] : []), porDefecto: !asignadas.length,
        enMl: [...(enMlDe.get(p.id) || [])],
      };
    }),
  };
}

/*
 * PUT en tanda de la matriz: `cambios` = [{ productId, cuentaIds }], el conjunto FINAL de cada producto (no
 * "agregar/quitar": sin filas un producto va a la principal, y el resultado dependería del orden). Cada uno pasa por
 * asignarCuentas en su propia transacción; un error queda en su fila y se sigue con el próximo. Al final, cada cuenta
 * que perdió productos se pone en 0 UNA sola vez (una lista de ML por cuenta, no por producto).
 */
async function asignarEnTanda(businessId, cambios) {
  if (!Array.isArray(cambios) || !cambios.length) throw error(400, 'Mandá los cambios (productId y cuentaIds de cada producto).');
  if (cambios.length > TANDA_PRODUCTOS) throw error(400, `Son demasiados cambios juntos: mandalo en tandas de ${TANDA_PRODUCTOS}.`);
  const resultados = [];
  const quitados = new Map(); // cuentaId → SKU que dejó de publicar
  const vistos = new Set();
  for (const c of cambios) {
    const productId = idDe(c?.productId);
    if (!productId) { resultados.push({ productId: c?.productId ?? null, ok: false, status: 400, error: 'Falta el producto.' }); continue; }
    // Dos cambios del mismo producto en una tanda: valdría el último y la cuenta quitada del primero se pondría en 0 de más.
    if (vistos.has(productId)) { resultados.push({ productId, ok: false, status: 400, error: 'El producto viene repetido en la tanda.' }); continue; }
    vistos.add(productId);
    try {
      const r = await asignarCuentas(productId, c.cuentaIds, { businessId, ponerEnCero: false });
      for (const id of r.quitadas) quitados.set(id, new Set([...(quitados.get(id) || []), ...r.skus]));
      resultados.push({ productId, ok: true, efectivas: r.efectivas, asignadas: r.asignadas });
    } catch (e) {
      if (!e.status) log.warn('ml-cuentas', 'falló un producto en la asignación en tanda', { productId, error: sinDatos(e.message, 200) });
      resultados.push({ productId, ok: false, status: e.status || 500, error: e.status ? e.message : 'No se pudo guardar este producto.' });
    }
  }
  const avisos = [];
  const ml = require('./mercadolibreService');
  for (const [id, skus] of quitados) {
    try {
      const cuenta = await MercadoLibreAccount.findOne({ where: { id, businessId } });
      if (cuenta && skus.size) avisos.push(...await ml.dejarEnCeroSkus(cuenta, [...skus], { nombrar: true }));
    } catch (e) {
      avisos.push(`OJO: no se pudo poner en 0 lo publicado en la cuenta ${id} (${String(e.message).slice(0, 120)}). Pausalo a mano.`);
      log.warn('ml-cuentas', 'no se pudo poner en cero al quitar cuentas en tanda', { businessId, cuenta: id });
    }
  }
  const ok = resultados.filter((r) => r.ok).length;
  return { resultados, ok, fallaron: resultados.length - ok, avisos };
}

/*
 * Pausa o reanuda variantes en UNA cuenta. ML no tiene un estado por variación y la sincronización pisaría un 0
 * que no esté guardado: por eso la pausa se guarda (`pausadoEnMl`) y cantidadesPublicables la respeta. Las
 * variantes que no son del negocio, o cuyo producto no se publica en esta cuenta, van a `omitidas` con su motivo.
 *
 * Pausar manda el 0 enseguida; si ML falla, la marca queda y la próxima sincronización lo deja en 0. Reanudar
 * encola la sincronización, que repone el stock (y ML reactiva sola lo que pausó por falta de stock).
 */
async function pausarVariantes(cuenta, variantIds, pausar) {
  if (!Array.isArray(variantIds) || !variantIds.length || variantIds.length > 500
    || variantIds.some((n) => !Number.isInteger(n) || n <= 0)) {
    throw error(400, 'variantIds: mandá de 1 a 500 ids de variante.');
  }
  if (typeof pausar !== 'boolean') throw error(400, 'pausar tiene que ser true o false.');
  const ids = [...new Set(variantIds)];
  const encontradas = await ProductVariant.findAll({
    where: { id: ids, activo: true }, attributes: ['id', 'sku'],
    include: [{ model: Product, as: 'producto', required: true, attributes: ['id'], where: { businessId: cuenta.businessId, activo: true, ...NO_ES_FERIA } }],
  });
  const seDePublica = await productosDeLaCuenta(cuenta);
  // Reanudar vale aunque el producto ya no se publique acá (lo reasignaron): si no, la marca quedaba para siempre.
  const buenas = encontradas.filter((v) => !pausar || seDePublica(v.producto.id));
  const buenasIds = new Set(buenas.map((v) => v.id));
  // Un solo motivo: dos distintos le dirían a un revendedor qué ids de variante existen en el negocio.
  const omitidas = ids.filter((id) => !buenasIds.has(id)).map((variantId) => ({ variantId, motivo: 'No se puede pausar en esta cuenta.' }));

  await db.transaction((transaction) => escribirPausa(buenas.map((v) => v.id), cuenta.id, pausar, { transaction }));

  const skus = buenas.map((v) => v.sku).filter(Boolean);
  const avisos = [];
  const ml = require('./mercadolibreService');
  if (pausar) {
    try {
      if (skus.length) avisos.push(...await ml.dejarEnCeroSkus(cuenta, skus));
    } catch (e) {
      avisos.push(`OJO: no se pudo poner en 0 en Mercado Libre (${sinDatos(e.message, 120)}). Quedó pausada en Stocker: la próxima sincronización la deja en 0.`);
      log.warn('ml-cuentas', 'no se pudo poner en cero al pausar', { cuenta: cuenta.id, error: sinDatos(e.message, 200) });
    }
    // Una sincronización que ya leyó "no pausada" (o un Reanudar que llegó en el medio) puede pisar el 0: la que se
    // encola corre después y lee la marca de ahora.
    for (const sku of skus) ml.marcarParaSync(cuenta.businessId, sku);
  } else if (skus.length) {
    for (const sku of skus) ml.marcarParaSync(cuenta.businessId, sku);
    avisos.push('Se repone el stock en la próxima sincronización. Si la habías pausado vos en Mercado Libre, usá Reactivar.');
  }
  return { cuentaId: cuenta.id, pausar, cambiadas: buenas.map((v) => v.id), omitidas, avisos };
}

// ── Desconectar ───────────────────────────────────────────────────

// Lo que lleva `mlAccountId`: al desconectar la última cuenta pasa a ser "de la cuenta" que se conecte después.
const CON_CUENTA = [MercadoLibreLink, MercadoLibreGuia, MercadoLibreMensaje, MercadoLibreReclamo, PedidoPlataforma];

/*
 * Desconecta una cuenta. Las demás siguen como están.
 *
 * Si era la ÚLTIMA, sus vínculos, guías, mensajes, reclamos y pedidos quedan sin cuenta (nulo = la principal):
 * volver a conectar —la misma u otra— sigue encontrándolos, igual que antes de las cuentas múltiples. Si quedan
 * otras, los vínculos y las guías de ésta se borran (apuntan a publicaciones de ese vendedor, que a las demás
 * no les sirven) y el historial queda como estaba.
 */
async function desconectar(businessId, cuentaId, { forzar = false } = {}) {
  const cuenta = await cuentaDe(businessId, cuentaId);
  if (!cuenta) return { desconectadas: 0 };
  const quedan = (await cuentasDelNegocio(businessId)).filter((c) => c.id !== cuenta.id).length;
  // Con filas NULL (de antes de las cuentas múltiples), la principal que se va se lleva también las suyas: si no,
  // la que pase a ser principal heredaría vínculos y guías de otro vendedor.
  const deEsta = await filtroDeCuenta(cuenta);
  /*
   * Si quedan otras cuentas, los pedidos de ésta pierden a su dueña: ninguna otra los reconcilia, así que no se
   * cancelan ni se despachan solos y su reserva queda apartada para siempre. Por eso se corta (409) hasta que se
   * despachen o cancelen; el pase a otro negocio (`forzar`) sigue y lo cuenta para el registro.
   */
  const pedidosAbiertos = quedan
    ? await PedidoPlataforma.count({
      where: {
        businessId, plataforma: 'mercadolibre', mlAccountId: cuenta.id, estado: { [Op.in]: ['pendiente', 'aceptado', 'parcial'] },
        // Mismo criterio que reconciliar: no cuentan los entregados/cancelados, los de Full ni los de más de 30 días.
        createdAt: { [Op.gte]: new Date(Date.now() - 30 * 86400000) },
        [Op.and]: [
          { [Op.or]: [{ estadoEnvio: null }, { estadoEnvio: { [Op.ne]: 'despachado' } }] },
          { [Op.or]: [{ estadoEnvioMl: null }, { estadoEnvioMl: { [Op.notIn]: ['delivered', 'not_delivered', 'cancelled'] } }] },
          { [Op.or]: [{ envioTipo: null }, { envioTipo: { [Op.ne]: 'full' } }] },
        ],
      },
    })
    : 0;
  if (pedidosAbiertos && !forzar) {
    throw error(409, `La cuenta tiene ${pedidosAbiertos} pedido(s) sin despachar: despachalos o cancelalos antes de desconectarla.`);
  }
  // Los productos que sólo iban a esta cuenta vuelven a "sin asignación", que es la principal.
  const propios = await ProductoCuentaMl.findAll({ where: { businessId, mlAccountId: cuenta.id }, attributes: ['productId'] });
  const otros = propios.length
    ? new Set((await ProductoCuentaMl.findAll({ where: { businessId, productId: propios.map((f) => f.productId), mlAccountId: { [Op.ne]: cuenta.id } }, attributes: ['productId'] })).map((f) => f.productId))
    : new Set();
  const alPrincipal = quedan ? propios.filter((f) => !otros.has(f.productId)).length : 0;
  const principal = await esPrincipal(cuenta);
  await db.transaction(async (transaction) => {
    await ProductoCuentaMl.destroy({ where: { businessId, mlAccountId: cuenta.id }, transaction });
    /*
     * Las marcas de esta cuenta salen de las variantes: si no, quedaban chips de una cuenta que ya no existe, el
     * texto crecía hasta desbordar la columna y, al reconectar el mismo vendedor (con otro id), la pausa vieja no valía.
     */
    for (const campo of ['sincronizadoCon', 'pausadoEnMl']) {
      const patron = campo === 'sincronizadoCon' && principal ? '%mercadolibre%' : `%mercadolibre:${cuenta.id}%`;
      const ids = (await ProductVariant.findAll({ where: { businessId, [campo]: { [Op.like]: patron } }, attributes: ['id'], transaction })).map((v) => v.id);
      await escribirMarca(campo, ids, cuenta.id, false, { transaction, desnuda: campo === 'sincronizadoCon' && principal });
    }
    /*
     * La cuenta no puede quedar en el alcance de ningún revendedor: con la lista colgada, las rutas sin `cuentaId`
     * caían en la principal del dueño. Se deja [] y nunca null: null lo volvería un empleado común con todo lo que
     * su cargo permite; con [] sigue bloqueado.
     */
    const revendedores = await Employee.findAll({ where: { businessId, mlAccountIds: { [Op.ne]: null } }, transaction });
    for (const e of revendedores) {
      if (e.mlAccountIds.includes(cuenta.id)) await e.update({ mlAccountIds: e.mlAccountIds.filter((x) => x !== cuenta.id) }, { transaction });
    }
    if (quedan) {
      await MercadoLibreLink.destroy({ where: { businessId, ...deEsta }, transaction });
      await MercadoLibreGuia.destroy({ where: { businessId, ...deEsta }, transaction });
    } else {
      for (const Modelo of CON_CUENTA) {
        await Modelo.update({ mlAccountId: null }, { where: { businessId, mlAccountId: cuenta.id }, transaction });
      }
    }
    await MercadoLibreAccount.destroy({ where: { id: cuenta.id, businessId }, transaction });
  });
  return { desconectadas: 1, pedidosAbiertos, alPrincipal };
}

module.exports = {
  MAX_CUENTAS_NEGOCIO, MAX_CUENTAS_PRODUCTO,
  alcanceDe, filtroDeAlcance, cuentasDelAlcance, paraElAlcance,
  cuentasDelNegocio, cuentaPrincipal, cuentaDe, cuentaDePedido, esPrincipal, filtroDeCuenta, nombreDe, configDe, colchonDe,
  productosDeLaCuenta, cuentasEfectivas, cuentasDelProducto, asignarCuentas, productosPorCuenta, asignarEnTanda, pausarVariantes, desconectar,
};
