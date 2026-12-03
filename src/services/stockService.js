/*
 * El único lugar donde se escribe stock.
 *
 * Desde que cada local tiene el suyo, un movimiento toca dos cosas que no
 * pueden separarse: la fila del local y el total de la variante. Si un
 * controlador actualizara una sola, el total quedaría mintiendo — y un total
 * equivocado no se nota hasta que alguien va a buscar mercadería que el sistema
 * dice tener.
 *
 * Por eso todo pasa por acá: venta, ajuste manual, escaneo, importación de
 * Excel y devoluciones. Ningún otro archivo hace `variant.update({ stock })`.
 */

const { Op, literal, TableHints } = require('sequelize');
const { db, ProductVariant, VariantStock, BusinessLocation, StockMovement, Employee, Product } = require('../models');
const { CON_STOCK } = require('../config/lugares');
const { citar } = require('../utils/sqlHelpers');

/*
 * A qué local va un movimiento que no lo aclara.
 *
 * El primer local activo del negocio. Existe porque hay tres caminos que no
 * siempre saben dónde están parados —el dueño ajustando desde la oficina, una
 * importación de Excel, una venta vieja sin local— y la alternativa sería
 * dejar ese stock fuera de todos los locales, o sea invisible.
 *
 * Un negocio sin locales cargados devuelve null: ahí el stock queda sólo en el
 * total, que es lo que había antes de esta función y sigue siendo correcto.
 */
/*
 * De qué local se trata, comprobando que sea de este negocio.
 *
 * Existe porque el patrón "tomo locationId del cuerpo y si no viene busco uno"
 * estaba copiado en cinco controladores, y en cuatro de ellos el id que mandaba
 * el cliente se usaba tal cual, sin preguntar de quién era. Con eso, un negocio
 * escribía filas de stock contra el local de otro: no leía nada ajeno, pero
 * ensuciaba la contabilidad por local de los dos y podía esconder mercadería en
 * un lugar que su propia pantalla no muestra.
 *
 * El orden de preferencia es el de siempre: lo que se pidió, si no el local del
 * empleado, si no el principal del negocio.
 *
 * @throws si el local pedido no es de este negocio o está inactivo. Es un error
 *   del cliente, no un caso a resolver en silencio eligiendo otro: descartarlo y
 *   seguir con el local por defecto movería stock en un lugar que nadie pidió.
 */
async function resolverLocal({ locationId, businessId, employeeId = null, transaction = null }) {
  if (locationId) {
    const local = await BusinessLocation.findOne({
      where: { id: Number(locationId), businessId, activo: true },
      attributes: ['id'],
      transaction,
    });
    if (!local) {
      throw Object.assign(
        new Error('El local indicado no pertenece a este negocio o está inactivo.'),
        { status: 400 },
      );
    }
    return local.id;
  }

  if (employeeId) {
    const emp = await Employee.findByPk(employeeId, { attributes: ['locationId'], transaction });
    if (emp?.locationId) return emp.locationId;
  }

  return localPorDefecto(businessId, transaction);
}

/*
 * Si la variante pertenece a un producto de feria.
 *
 * Una sola lectura por id de producto. Se usa en el punto más caliente del
 * sistema, así que se piden sólo las dos columnas que hacen falta.
 */
/**
 * Si la variante es un pack.
 *
 * Se lee de la variante y no de la tabla de composición: un pack recién creado
 * o uno al que le borraron los componentes sigue siendo un pack, y darle stock
 * propio en ese hueco sería justamente el error.
 */
async function esVariantePack(variantId, transaction = null) {
  const v = await ProductVariant.findByPk(variantId, {
    attributes: ['id', 'esPack'], transaction,
  });
  return Boolean(v?.esPack);
}

async function esVarianteDeFeria(variantId, transaction = null) {
  const v = await ProductVariant.findByPk(variantId, {
    attributes: ['id', 'productId'],
    include: [{ model: Product, as: 'producto', attributes: ['id', 'esFeria'] }],
    transaction,
  });
  return Boolean(v?.producto?.esFeria);
}

async function localPorDefecto(businessId, transaction = null) {
  /*
   * Se prefiere un local de venta antes que un depósito.
   *
   * Los caminos que caen acá —un ajuste sin local elegido, una importación,
   * una venta vieja— hablan de mercadería que está en el salón. Si el depósito
   * quedó creado con un id más bajo, el orden por id lo elegía a él y el stock
   * aparecía en la bodega. Sólo se cae al depósito cuando no hay otra cosa.
   */
  const local = await BusinessLocation.findOne({
    // Sólo lugares que llevan inventario. Una feria no puede ser el destino por
    // defecto de un movimiento: no anota stock, así que las unidades se
    // perderían sin que nada avise.
    where: { businessId, activo: true, tipo: { [Op.in]: CON_STOCK } },
    order: [['id', 'ASC']],
    transaction,
  });
  if (local) return local.id;

  const cualquiera = await BusinessLocation.findOne({
    where: { businessId, activo: true },
    order: [['id', 'ASC']],
    transaction,
  });
  return cualquiera?.id || null;
}

/*
 * La fila de stock de una variante en un local, creándola si no existe.
 *
 * Se crea en cero: un local que nunca recibió una prenda tiene cero de ella, no
 * "sin dato". Eso permite mostrar la grilla completa de locales sin huecos.
 */
async function filaDe(variantId, locationId, businessId, t) {
  /*
   * Sin transacción de quien llama, se abre una acá y se pasa a findOrCreate.
   *
   * Si no, findOrCreate abre una interna y, cuando dos pedidos crean la misma
   * fila a la vez, relee el ganador FUERA de ella. En SQL Server el INSERT que
   * perdió sigue reteniendo su bloqueo hasta el commit, y esa relectura (otra
   * conexión) espera a una transacción que espera la relectura: se traba hasta
   * el timeout de 15 s del driver, con las lecturas de stock de todo el sistema
   * detrás. Con la transacción propia la relectura corre en la misma conexión.
   */
  if (!t) return db.transaction((tx) => filaDe(variantId, locationId, businessId, tx));
  /*
   * Primero se busca, y sólo si no está se crea.
   *
   * `findOrCreate` abre siempre un SAVEPOINT (SELECT + RELEASE) y cada uno deja
   * un subxid con su lock: con 10.000 líneas eran 10.000 subtransacciones en una
   * sola venta (superlineal, y "out of shared memory" 53200 en Postgres).
   */
  const existente = await VariantStock.findOne({
    where: { productVariantId: variantId, locationId }, transaction: t, lock: t.LOCK.UPDATE,
  });
  if (existente) return existente;
  const [fila] = await VariantStock.findOrCreate({
    where: { productVariantId: variantId, locationId },
    defaults: { productVariantId: variantId, locationId, businessId, stock: 0 },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  return fila;
}

/*
 * Recalcula el total de la variante como la suma de sus locales.
 *
 * Se recalcula en vez de sumar el delta al total anterior. Sumar arrastra
 * cualquier desvío para siempre: si un total quedó mal por una migración a
 * medias o por un bug viejo, el error se propaga a cada movimiento. Recalcular
 * lo corrige solo en el primer movimiento que toque esa variante.
 */
async function recalcularTotal(variantId, t) {
  const filas = await VariantStock.findAll({
    where: { productVariantId: variantId },
    attributes: ['stock'],
    transaction: t,
  });
  const total = filas.reduce((s, f) => s + (Number(f.stock) || 0), 0);
  await ProductVariant.update({ stock: total }, { where: { id: variantId }, transaction: t });
  return total;
}

/**
 * Mueve stock de una variante en un local y deja el movimiento registrado.
 *
 * Una de dos: `delta` (suma o resta) o `fijar` (deja el stock en ese número).
 * Devuelve { stockAnterior, stockNuevo, total, locationId } del LOCAL, no del
 * total: quien llama necesita saber qué pasó donde lo pidió.
 *
 * `permitirNegativo` existe para las devoluciones y correcciones; el resto de
 * los caminos deja que reviente, porque un stock negativo es un dato falso que
 * después nadie sabe de dónde salió.
 */
async function mover({
  variantId, businessId, locationId = null,
  delta = null, fijar = null,
  tipo, motivo = null, employeeId = null, saleItemId = null,
  transaction: t,
  permitirNegativo = false,
  registrarMovimiento = true,
  // Venta en el local: puede llevarse una unidad apartada para otro canal (ver más abajo).
  sobreReservado = false,
}) {
  if (delta === null && fijar === null) throw new Error('mover() necesita delta o fijar.');

  /*
   * Un producto de feria no mueve stock. Nunca.
   *
   * Esta es la garantía, no una validación más: `mover` es el único lugar del
   * sistema que escribe inventario, así que cortando acá ningún camino —venta,
   * anulación, ajuste, escáner, importación, transferencia, reposición— puede
   * dejarle stock a un producto que por definición no lo lleva. Los caminos
   * normales ni siquiera llegan hasta acá: la venta saltea las líneas de feria
   * antes. Esto es lo que atrapa al camino que alguien agregue mañana y se
   * olvide de saltearlas.
   *
   * Corta con error y no en silencio: que un producto de feria llegue hasta acá
   * significa que hay un camino mal escrito, y un no-op lo dejaría escondido
   * hasta que alguien notara números raros meses después.
   */
  const deFeria = await esVarianteDeFeria(variantId, t);
  if (deFeria) {
    const err = new Error('Los productos de evento no llevan stock: no se les puede registrar un movimiento.');
    err.status = 409;
    err.codigo = 'FERIA_SIN_STOCK';
    throw err;
  }

  /*
   * Un pack tampoco lleva stock propio. Nunca.
   *
   * Un pack no es un artículo más del catálogo: es la forma de vender de a N
   * unidades de otra cosa. Lo que hay de un pack no se carga, se calcula —lo
   * que alcance de sus componentes— así que darle stock propio crea un número
   * que ninguna cuenta usa y que contradice al que sí se usa.
   *
   * Va acá por el mismo motivo que la feria: `mover` es el único lugar que
   * escribe inventario. Un ajuste masivo, un escaneo, una importación o una
   * transferencia que incluyan un pack se cortan solas, sin que cada una tenga
   * que acordarse. La venta ya no llega hasta acá con un pack: lo expande en
   * sus componentes antes.
   */
  const esPack = await esVariantePack(variantId, t);
  if (esPack) {
    const err = new Error('Un pack no lleva stock propio: lo que hay se calcula con lo que '
      + 'haya de las prendas que lleva adentro. Cargá o ajustá el stock de esas prendas.');
    err.status = 409;
    err.codigo = 'PACK_SIN_STOCK_PROPIO';
    throw err;
  }

  const local = locationId || await localPorDefecto(businessId, t);
  if (!local) {
    /*
     * Sin locales cargados no hay dónde poner el stock. Antes esto no podía
     * pasar porque el stock no tenía lugar; ahora sí, y hay que decirlo en vez
     * de perder el movimiento en silencio.
     */
    const err = new Error('El negocio no tiene ningún local cargado. Creá al menos uno para poder mover stock.');
    err.status = 409;
    throw err;
  }

  const fila = await filaDe(variantId, local, businessId, t);
  let stockAnterior = Number(fila.stock) || 0;
  let stockNuevo = fijar !== null ? Number(fijar) : stockAnterior + Number(delta);

  if (stockNuevo < 0 && !permitirNegativo) {
    const err = new Error(`Quedaría en ${stockNuevo}: no se puede sacar más de lo que hay en el local.`);
    err.status = 409;
    err.disponible = stockAnterior;
    throw err;
  }

  const saca = fijar === null && Number(delta) < 0 && !permitirNegativo;
  if (saca) {
    /*
     * ── No vender dos veces la misma prenda ──────────────────────
     *
     * La resta se hace en la base y condicionada: bajá tanto, pero sólo si
     * todavía hay tanto. Si no queda, no se actualiza ninguna fila y ahí nos
     * enteramos.
     *
     * Antes esto era leer, restar en JavaScript y escribir. Alcanzaba mientras
     * las ventas entraran de a una, pero con dos entrando juntas —una del salón
     * y una de Mercado Libre, o dos plataformas sobre la última unidad— las dos
     * leían "queda 1", las dos escribían 0, y se despachaban dos prendas que no
     * existían. Se probó con el lock del SELECT y no alcanzó: sirve en un
     * script suelto y no se aplicaba corriendo dentro del servidor.
     *
     * Con la resta condicionada no hay lectura de la que fiarse. Es la base la
     * que decide, en la misma operación en la que escribe, y no hay ventana
     * entre una cosa y la otra. Vale igual en SQL Server que en Postgres y no
     * depende de en qué nivel de aislamiento esté la conexión.
     *
     * `permitirNegativo` sigue por el camino de siempre: ahí bajar de cero es
     * justamente lo que se pidió.
     */
    const pide = -Number(delta);
    /*
     * La condición es sobre lo DISPONIBLE, no sobre el stock.
     *
     * Si hay 3 en el estante y 2 están apartados para un pedido online, el
     * mostrador puede vender 1. Preguntando por `stock` vendería las 3 y el
     * pedido online se quedaría sin la mercadería que ya tenía prometida —que
     * es exactamente el problema que la reserva vino a resolver, mudado de
     * lugar.
     */
    /*
     * Salvo en el mostrador: ahí la prenda está en la mano del cliente y frenar
     * el cobro es perder la venta (lo pidió el dueño). Se exige que esté en el
     * estante; lo apartado queda debiendo una unidad y quien vende recibe el
     * aviso de a quién (ver saleStockService.quienesApartan).
     */
    const [filasTocadas] = await VariantStock.update(
      { stock: literal(`stock - ${pide}`) },
      {
        where: { id: fila.id, [Op.and]: [literal(sobreReservado ? `stock >= ${pide}` : `stock - reservado >= ${pide}`)] },
        transaction: t,
      },
    );

    if (!filasTocadas) {
      await fila.reload({ transaction: t });
      const hay = Number(fila.stock) || 0;
      const apartado = Number(fila.reservado) || 0;
      const libre = Math.max(0, hay - apartado);
      /*
       * El mensaje distingue los dos casos. "No alcanza" cuando hay 1 y se
       * piden 3 es una cosa; cuando hay 3 pero 2 están apartados para pedidos
       * online es otra, y mandan a hacer cosas distintas: en el primero hay que
       * conseguir mercadería, en el segundo hay que mirar los pedidos.
       */
      const err = new Error(apartado > 0
        ? `Quedaría en ${libre - pide}: hay ${hay} en el local pero ${apartado} `
          + 'están apartadas para pedidos online o ventas en espera que todavía no se despacharon.'
        : `Quedaría en ${libre - pide}: no se puede sacar más de lo que hay en el local.`);
      err.status = 409;
      err.disponible = libre;
      err.enElLocal = hay;
      err.reservado = apartado;
      throw err;
    }

    // El movimiento tiene que contar lo que pasó de verdad, no lo que se
    // suponía al leer: entre la lectura y la resta el stock pudo haber cambiado.
    await fila.reload({ transaction: t });
    stockNuevo = Number(fila.stock) || 0;
    stockAnterior = stockNuevo + pide;
  } else {
    /*
     * Un recuento no puede dejar el estante con menos de lo que está apartado.
     *
     * Si el conteo dice 2 y hay 3 comprometidas para pedidos online, el
     * problema no es el número: es que uno de esos pedidos no se va a poder
     * despachar. Ajustar en silencio dejaría la invariante rota y el faltante
     * apareciendo recién cuando el pickeador no encuentre la prenda.
     */
    if (fijar !== null) {
      await fila.reload({ transaction: t });
      const apartado = Number(fila.reservado) || 0;
      if (stockNuevo < apartado) {
        const err = new Error(
          `No se puede dejar el stock en ${stockNuevo}: hay ${apartado} unidad(es) apartadas `
          + 'para pedidos online sin despachar. Resolvé esos pedidos primero.',
        );
        err.status = 409;
        err.reservado = apartado;
        throw err;
      }
    }
    await fila.update({ stock: stockNuevo }, { transaction: t });
  }
  const total = await recalcularTotal(variantId, t);

  if (registrarMovimiento) {
    await StockMovement.create({
      productVariantId: variantId,
      locationId: local,
      employeeId,
      saleItemId,
      tipo,
      cantidad: fijar !== null ? Number(fijar) : Math.abs(Number(delta)),
      stockAnterior, stockNuevo,
      motivo: motivo || '',
      fechaMovimiento: new Date(),
    }, { transaction: t });
  }

  /*
   * MercadoLibre se entera de que este SKU cambió.
   *
   * Va acá porque es el único lugar donde se escribe stock: enganchado en el
   * controlador de ventas se perdería lo que mueven las transferencias, los
   * ingresos y los ajustes, y la publicación quedaría desactualizada
   * justamente cuando entra mercadería nueva.
   *
   * Sin await y con el error atrapado: la venta no puede depender de que
   * MercadoLibre responda. Adentro se agrupa unos segundos y se descarta solo
   * si el negocio no tiene la integración conectada.
   */
  if (registrarMovimiento) {
    try {
      const variante = await ProductVariant.findByPk(variantId, {
        attributes: ['id', 'sku'], transaction: t,
      });
      if (variante?.sku) require('./mercadolibreService').marcarParaSync(businessId, variante.sku);
    } catch { /* avisarle a ML nunca puede tumbar un movimiento de stock */ }
  }

  /*
   * Y a la tienda, que escucha en vivo.
   *
   * Va DENTRO de la transacción a propósito: en Postgres el aviso se entrega
   * recién al commit, así que la tienda nunca pregunta por un número que
   * todavía no se guardó, y un rollback se lleva el aviso con él.
   */
  await avisarCambioDeStock(businessId, variantId, t);

  return { stockAnterior, stockNuevo, total, locationId: local };
}

/*
 * Le avisa a la tienda que una variante cambió.
 *
 * La tienda comparte la base y escucha con LISTEN: junta los avisos de un par
 * de segundos y pide las cantidades nuevas. Se manda el aviso y no el número
 * —el canal no garantiza orden ni entrega— así que lo único que dice es "mirá
 * esta variante de nuevo".
 *
 * En SQL Server no existe LISTEN/NOTIFY y no hace falta: la tienda corre sobre
 * el Postgres compartido. Acá simplemente no se avisa, y el desarrollo local
 * de Stocker sigue andando igual.
 */
async function avisarCambioDeStock(businessId, variantId, t = null) {
  try {
    const db = require('../config/database');
    if (db.getDialect() !== 'postgres') return false;
    await db.query('SELECT pg_notify($1, $2)', {
      bind: ['stock_cambio', `${businessId}:${variantId}`],
      transaction: t,
    });
    return true;
  } catch (e) {
    /*
     * Un aviso que no sale no puede voltear un movimiento de stock: la
     * mercadería ya se movió. La tienda tiene además su conciliación cada diez
     * minutos, que es justamente la red para esto.
     */
    // El logger se pide acá: este archivo no lo tiene arriba.
    const { log } = require('../utils/logger');
    log.warn('stock', 'no se pudo avisar el cambio a la tienda', {
      businessId, variantId, motivo: e.message,
    });
    return false;
  }
}

/** Cuánto hay de una variante en un local. */
/*
 * ── De dónde sale lo que se vende por internet ─────────────────────
 *
 * De los locales marcados como `abasteceOnline`, y de ninguno más.
 *
 * No de la tienda `online`: ésa identifica el CANAL —sirve para saber que una
 * venta vino de internet y no del mostrador— pero en la práctica no lleva
 * inventario. Publicando su stock se ofrecían quince unidades teniendo dos mil
 * ochocientas en los locales.
 *
 * Tampoco del depósito: su mercadería está para reponer los locales y puede
 * salir hacia una sucursal en cualquier momento. Publicarla es ofrecer online
 * algo que quizá ya esté en un camión.
 */
async function localesQueAbastecenOnline(businessId, t = null) {
  const { BusinessLocation } = require('../models');
  return BusinessLocation.findAll({
    where: { businessId, activo: true, abasteceOnline: true },
    attributes: ['id', 'nombre'],
    order: [['id', 'ASC']],
    transaction: t,
  });
}

/**
 * Cuántas unidades de una variante se pueden ofrecer online.
 *
 * Es la SUMA de los locales que abastecen. Publicar sólo el de uno dejaría sin
 * ofrecer lo que hay en el otro, y el negocio pierde ventas que sí podía hacer.
 */
async function stockOnline(variantId, businessId, t = null) {
  const locales = await localesQueAbastecenOnline(businessId, t);
  if (!locales.length) return { total: 0, porLocal: [], sinLocales: true };

  /*
   * Lo DISPONIBLE, no lo que hay en el estante.
   *
   * Este número es el que se publica en Mercado Libre y el que decide si un
   * pedido online se acepta. Las unidades ya apartadas para otro pedido siguen
   * en el estante hasta que alguien las despache, pero no se pueden volver a
   * vender: publicarlas sería ofrecer dos veces la misma prenda.
   */
  const porLocal = [];
  let total = 0;
  for (const l of locales) {
    const n = await disponibleEn(variantId, l.id, t);
    porLocal.push({ locationId: l.id, nombre: l.nombre, stock: n });
    total += n;
  }
  return { total, porLocal, sinLocales: false };
}

/**
 * Reparte un descuento online entre los locales que abastecen.
 *
 * Se saca primero del que MÁS tiene, y se sigue con el siguiente si no alcanza.
 *
 * Por qué del que más tiene y no por un orden fijo: con una prioridad fija, el
 * primer local se vacía mientras el segundo queda intacto, y el vendedor del
 * primero se queda sin nada para ofrecer en el salón. Sacando del más cargado
 * los locales se emparejan solos, sin que nadie tenga que mantener un orden.
 *
 * Devuelve el reparto SIN escribir nada. Quien lo llama decide si mueve.
 *
 * @returns {{alcanza: boolean, falta: number, reparto: Array<{locationId, nombre, unidades}>}}
 */
async function repartirDescuentoOnline(variantId, businessId, cantidad, t = null) {
  const { porLocal } = await stockOnline(variantId, businessId, t);
  const candidatos = porLocal.filter((l) => l.stock > 0).sort((a, b) => b.stock - a.stock);

  const reparto = [];
  let restante = cantidad;
  for (const l of candidatos) {
    if (restante <= 0) break;
    const toma = Math.min(l.stock, restante);
    reparto.push({ locationId: l.locationId, nombre: l.nombre, unidades: toma });
    restante -= toma;
  }
  return { alcanza: restante <= 0, falta: restante, reparto };
}

/*
 * ── Escritura en lote (las ventas grandes) ─────────────────────────
 *
 * Una venta de 10.000 líneas hacía unas 180.000 consultas en serie: `mover`
 * por línea. `moverLote` hace lo mismo con un número fijo de consultas por
 * venta, y deja el MISMO libro: un movimiento por línea, con su saleItemId y
 * la cadena stockAnterior → stockNuevo en el orden de las líneas. Se puede
 * porque las filas quedan trabadas (`filasDe`): nadie más las toca mientras
 * se calcula en memoria, así que lo que hoy se relee tras cada UPDATE ya se
 * sabe. `mover` queda para los caminos de a una prenda (ajustes, Excel,
 * depósito, reposición).
 */
const TRAMO = 1000; // también es el tope de filas por INSERT de SQL Server

/*
 * La opción de lectura que traba hasta el commit.
 *
 * El dialecto mssql de Sequelize ignora `lock` (supports.lock = false): sin esto
 * las "filas trabadas" de un lote se leían sin trabar y una reserva de ML a la vez
 * podía dejar el cálculo en memoria desfasado. En SQL Server el equivalente es el
 * hint UPDLOCK; en Postgres sigue siendo FOR UPDATE / NO KEY UPDATE.
 */
const conLock = (t, nivel = t.LOCK.UPDATE) => (db.getDialect() === 'mssql' ? { tableHint: TableHints.UPDLOCK } : { lock: nivel });

function tramos(arr, n = TRAMO) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

/*
 * Las filas de stock de muchas variantes en un local, trabadas y en orden de variante.
 *
 * Las que faltan se crean en cero, igual que `filaDe` (salvo con `crear: false`). En Postgres se hace en
 * una sentencia (ON CONFLICT DO NOTHING) y se vuelve a leer con lock; SQL Server
 * no tiene `ignoreDuplicates`, ahí se crean de a una con `filaDe`.
 *
 * @returns {Promise<Map<number, {id:number, stock:number, reservado:number}>>} por variante
 */
async function filasDe(variantIds, locationId, businessId, t, { crear = true } = {}) {
  const ids = [...new Set(variantIds)].sort((a, b) => a - b);
  const mapa = new Map();
  if (!ids.length || !locationId) return mapa;

  const leer = async (lista) => {
    for (const tramo of tramos(lista, 5000)) {
      const filas = await VariantStock.findAll({
        where: { productVariantId: tramo, locationId },
        attributes: ['id', 'productVariantId', 'stock', 'reservado'],
        order: [['productVariantId', 'ASC']], ...conLock(t), transaction: t, raw: true,
      });
      for (const f of filas) mapa.set(f.productVariantId, { id: f.id, stock: Number(f.stock) || 0, reservado: Number(f.reservado) || 0 });
    }
  };
  await leer(ids);

  const faltan = ids.filter((id) => !mapa.has(id));
  if (!faltan.length || !crear) return mapa;
  if (db.getDialect() === 'postgres') {
    for (const tramo of tramos(faltan)) {
      await VariantStock.bulkCreate(
        tramo.map((id) => ({ productVariantId: id, locationId, businessId, stock: 0 })),
        { transaction: t, ignoreDuplicates: true },
      );
    }
    await leer(faltan);
  } else {
    for (const id of faltan) {
      const f = await filaDe(id, locationId, businessId, t);
      mapa.set(id, { id: f.id, stock: Number(f.stock) || 0, reservado: Number(f.reservado) || 0 });
    }
  }
  return mapa;
}

/*
 * Un UPDATE por cada valor distinto de `n` en vez de uno por fila: las filas
 * (id de variant_stocks) se agrupan por `n` y la condición la decide la base.
 * Si toca menos filas que las esperadas se tira error y la venta hace rollback:
 * con las filas trabadas no puede pasar, y si pasara no se puede seguir.
 */
async function actualizarPorGrupos(filaIdsPorN, armar, t) {
  for (const [n, filaIds] of filaIdsPorN) {
    for (const tramo of tramos(filaIds)) {
      const { set, condicion } = armar(n);
      const [tocadas] = await VariantStock.update(set, {
        where: { id: tramo, [Op.and]: [literal(condicion)] }, transaction: t,
      });
      if (tocadas !== tramo.length) {
        // Con las filas trabadas no pasa (Postgres, mssql con UPDLOCK); si pasara, 409 reintentable y no un 500 crudo.
        throw Object.assign(
          new Error('El stock cambió mientras se procesaba la operación y no se aplicó nada. Probá de nuevo.'),
          { status: 409, codigo: 'STOCK_CONCURRENTE', detalle: `se esperaba tocar ${tramo.length} filas y se tocaron ${tocadas}` },
        );
      }
    }
  }
}

const agruparPorN = (pares) => {
  const g = new Map();
  for (const [n, id] of pares) { if (!g.has(n)) g.set(n, []); g.get(n).push(id); }
  return g;
};

/*
 * El total de cada variante, recalculado una vez por variante (no por línea) y
 * en una sentencia por tramo. Recalcular y no sumar el delta: ver `recalcularTotal`.
 */
async function recalcularTotales(variantIds, t) {
  const vs = citar('variant_stocks'); const pv = citar('product_variants');
  const suma = literal(`(SELECT COALESCE(SUM(${vs}.${citar('stock')}), 0) FROM ${vs} WHERE ${vs}.${citar('productVariantId')} = ${pv}.${citar('id')})`);
  for (const tramo of tramos([...variantIds])) {
    await ProductVariant.update({ stock: suma }, { where: { id: tramo }, transaction: t });
  }
}

/*
 * Avisos de un lote: Mercado Libre por SKU y la tienda con UNA sentencia
 * (en Postgres; en SQL Server no se avisa, igual que `avisarCambioDeStock`).
 */
async function avisarLote(businessId, variantes, t = null) {
  const lista = [...variantes];
  if (!lista.length) return;
  try {
    const ml = require('./mercadolibreService');
    for (const v of lista) if (v.sku) ml.marcarParaSync(businessId, v.sku);
  } catch { /* avisarle a ML nunca puede tumbar un movimiento de stock */ }
  try {
    if (db.getDialect() !== 'postgres') return;
    await db.query("SELECT pg_notify('stock_cambio', $1::text || ':' || v::text) FROM unnest($2::int[]) v", {
      bind: [String(businessId), lista.map((v) => v.id)], transaction: t,
    });
  } catch (e) {
    const { log } = require('../utils/logger');
    log.warn('stock', 'no se pudo avisar el cambio a la tienda', { businessId, motivo: e.message });
  }
}

/**
 * `mover` para muchas líneas de una vez (ventas y anulaciones).
 *
 * @param {Array<{variantId, delta, saleItemId, motivo}>} lineas  en el orden en que se quieren en el libro
 * @returns {Promise<{movimientos: Array, filas: Map}>} filas = estado final por variante (stock, reservado)
 */
async function moverLote({ businessId, locationId = null, tipo, employeeId = null, lineas, sobreReservado = false, transaction: t }) {
  if (!lineas.length) return { movimientos: [], filas: new Map() };

  const local = locationId || await localPorDefecto(businessId, t);
  if (!local) {
    const err = new Error('El negocio no tiene ningún local cargado. Creá al menos uno para poder mover stock.');
    err.status = 409;
    throw err;
  }

  // Las mismas guardas que `mover` (feria y pack no llevan stock), con la misma prioridad: la primera línea que las rompa.
  const ids = [...new Set(lineas.map((l) => l.variantId))];
  const variantes = new Map();
  for (const tramo of tramos(ids, 5000)) {
    const vs = await ProductVariant.findAll({
      where: { id: tramo }, attributes: ['id', 'sku', 'esPack'],
      include: [{ model: Product, as: 'producto', attributes: ['id', 'esFeria'] }],
      transaction: t, raw: true, nest: true,
    });
    for (const v of vs) variantes.set(v.id, v);
  }
  for (const l of lineas) {
    const v = variantes.get(l.variantId);
    if (v?.producto?.esFeria) {
      const err = new Error('Los productos de evento no llevan stock: no se les puede registrar un movimiento.');
      err.status = 409; err.codigo = 'FERIA_SIN_STOCK';
      throw err;
    }
    if (v?.esPack) {
      const err = new Error('Un pack no lleva stock propio: lo que hay se calcula con lo que '
        + 'haya de las prendas que lleva adentro. Cargá o ajustá el stock de esas prendas.');
      err.status = 409; err.codigo = 'PACK_SIN_STOCK_PROPIO';
      throw err;
    }
  }

  const filas = await filasDe(ids, local, businessId, t);

  // El cálculo en memoria, línea por línea y en orden: es lo que `mover` leería tras el UPDATE de la línea anterior.
  const corriente = new Map([...filas].map(([id, f]) => [id, f.stock]));
  const neto = new Map();
  const movimientos = [];
  const fecha = new Date();
  for (const l of lineas) {
    const delta = Number(l.delta);
    const anterior = corriente.get(l.variantId);
    const nuevo = anterior + delta;
    if (nuevo < 0) {
      const err = new Error(`Quedaría en ${nuevo}: no se puede sacar más de lo que hay en el local.`);
      err.status = 409;
      err.disponible = anterior;
      throw err;
    }
    if (delta < 0) {
      const pide = -delta;
      const f = filas.get(l.variantId);
      if (!sobreReservado && anterior - f.reservado < pide) {
        const libre = Math.max(0, anterior - f.reservado);
        const err = new Error(`Quedaría en ${libre - pide}: hay ${anterior} en el local pero ${f.reservado} `
          + 'están apartadas para pedidos online o ventas en espera que todavía no se despacharon.');
        err.status = 409;
        err.disponible = libre; err.enElLocal = anterior; err.reservado = f.reservado;
        throw err;
      }
    }
    corriente.set(l.variantId, nuevo);
    neto.set(l.variantId, (neto.get(l.variantId) || 0) + delta);
    movimientos.push({
      productVariantId: l.variantId, locationId: local, employeeId, saleItemId: l.saleItemId ?? null, tipo,
      cantidad: Math.abs(delta), stockAnterior: anterior, stockNuevo: nuevo,
      motivo: (l.motivo || '').slice(0, 255), fechaMovimiento: fecha,
    });
  }

  /*
   * La escritura sigue decidiéndola la base (ver el comentario de `mover`): se
   * agrupan las variantes por su delta neto y cada grupo es un UPDATE condicionado.
   */
  const grupos = agruparPorN([...neto].filter(([, d]) => d !== 0).map(([id, d]) => [d, filas.get(id).id]));
  await actualizarPorGrupos(grupos, (d) => ({
    set: { stock: literal(`stock + ${d}`) },
    condicion: d >= 0 ? '1 = 1' : (sobreReservado ? `stock >= ${-d}` : `stock - reservado >= ${-d}`),
  }), t);
  await recalcularTotales(neto.keys(), t);

  // En Postgres se piden los id de vuelta (quien llama puede necesitar corregir los motivos); en SQL Server no hace falta.
  const devolver = db.getDialect() === 'postgres' ? { returning: ['id'] } : {};
  const guardados = [];
  for (const tramo of tramos(movimientos)) guardados.push(...await StockMovement.bulkCreate(tramo, { transaction: t, ...devolver }));

  await avisarLote(businessId, ids.map((id) => ({ id, sku: variantes.get(id)?.sku })), t);

  for (const [id, f] of filas) f.stock = corriente.get(id);
  return { movimientos: guardados, filas };
}

/* ═══════════════════════════════════════════════════════════════════
 * Reservas
 *
 * Una venta online aparta la unidad en el momento en que entra. Nadie más la
 * puede vender, pero sigue en el estante hasta que alguien la pickea: recién
 * ahí la reserva se convierte en egreso.
 *
 * Las tres operaciones se hacen con la MISMA técnica que la resta de `mover`:
 * una sola sentencia condicionada, sin leer antes. No hay ventana entre mirar
 * y escribir, así que dos pedidos simultáneos por la última unidad no pueden
 * reservarla los dos, y no depende del nivel de aislamiento de la conexión.
 *
 * Son el único lugar que escribe `reservado`. La invariante
 * `0 <= reservado <= stock` la sostienen las condiciones de cada UPDATE.
 * ═══════════════════════════════════════════════════════════════════ */

/** Cuánto se puede comprometer en un local: lo que hay menos lo apartado. */
async function disponibleEn(variantId, locationId, t = null) {
  if (!locationId) return 0;
  const fila = await VariantStock.findOne({
    where: { productVariantId: variantId, locationId },
    transaction: t,
  });
  if (!fila) return 0;
  return Math.max(0, (Number(fila.stock) || 0) - (Number(fila.reservado) || 0));
}

/**
 * Aparta unidades. Devuelve true si se pudo, false si no alcanzaba.
 *
 * La condición es sobre lo DISPONIBLE, no sobre el stock: si hay 3 en el
 * estante y 2 ya están apartados para otro pedido, sólo queda 1 para reservar.
 */
/*
 * Avisarle a Mercado Libre que lo disponible de esta variante cambió.
 *
 * Lo publicado es `stock - reservado`, así que apartar unidades lo baja igual
 * que venderlas. Hasta ahora sólo avisaba `mover`, que toca `stock`: entraba
 * una venta de ML, se apartaban 3 unidades, lo disponible pasaba de 10 a 7 y la
 * publicación seguía ofreciendo 10. Ése es el camino por el que se vende algo
 * que ya está comprometido.
 *
 * Sin await y con el error atrapado, igual que en `mover`: avisarle a ML nunca
 * puede tumbar una reserva.
 */
async function avisarAMercadoLibre(variantId, businessId, t = null) {
  try {
    const v = await ProductVariant.findByPk(variantId, {
      attributes: ['id', 'sku'], transaction: t,
    });
    if (v?.sku) require('./mercadolibreService').marcarParaSync(businessId, v.sku);
  } catch { /* no puede tumbar la operación que lo disparó */ }
}

async function reservar(variantId, locationId, businessId, cantidad, t = null) {
  const n = Number(cantidad);
  if (!Number.isInteger(n) || n <= 0) {
    const err = new Error('La cantidad a reservar tiene que ser un entero mayor a cero.');
    err.status = 400;
    throw err;
  }
  const fila = await filaDe(variantId, locationId, businessId, t);
  const [tocadas] = await VariantStock.update(
    { reservado: literal(`reservado + ${n}`) },
    {
      where: { id: fila.id, [Op.and]: [literal(`stock - reservado >= ${n}`)] },
      transaction: t,
    },
  );
  /*
   * Reservar BAJA lo publicable sin tocar `stock`.
   *
   * Lo que se publica es `stock - reservado` (stockPublicableService), así que
   * apartar una prenda para un pedido online cambia lo que tiene que decir la
   * vidriera igual que una venta en el mostrador. Mercado Libre ya se enteraba
   * acá; la tienda no, y quedaba ofreciendo una prenda apartada hasta que algún
   * otro movimiento la despertara.
   */
  if (tocadas > 0) {
    await avisarAMercadoLibre(variantId, businessId, t);
    await avisarCambioDeStock(businessId, variantId, t);
  }
  return tocadas > 0;
}

/**
 * Suelta una reserva sin mover mercadería. Es lo que corresponde cuando el
 * pedido se cancela: la prenda nunca salió, así que vuelve a estar vendible.
 */
async function liberarReserva(variantId, locationId, businessId, cantidad, t = null) {
  const n = Number(cantidad);
  if (!Number.isInteger(n) || n <= 0) return false;
  // Sin crear la fila: si no existe no hay nada apartado, y con una variante ya borrada crearla rompe la clave foránea y traba la cancelación.
  const fila = await VariantStock.findOne({ where: { productVariantId: variantId, locationId }, transaction: t });
  if (!fila) return false;
  const [tocadas] = await VariantStock.update(
    { reservado: literal(`reservado - ${n}`) },
    {
      where: { id: fila.id, reservado: { [Op.gte]: n } },
      transaction: t,
    },
  );
  // Liberar es el mismo cambio al revés: vuelve a haber para vender.
  if (tocadas > 0) {
    await avisarAMercadoLibre(variantId, businessId, t);
    await avisarCambioDeStock(businessId, variantId, t);
  }
  return tocadas > 0;
}

/**
 * La reserva se convierte en salida: baja el stock y suelta el apartado, en la
 * misma sentencia.
 *
 * En dos pasos —liberar y después `mover`— habría un instante en el que la
 * unidad vuelve a estar disponible, y en ese instante el mostrador puede
 * venderla. Es el mismo hueco que la reserva vino a cerrar.
 *
 * El movimiento se registra aparte, con `registrarSalidaReservada`, para que el
 * libro de movimientos siga siendo la única fuente de qué pasó.
 */
async function consumirReserva(
  variantId, locationId, businessId, cantidad, t = null,
  { motivo = null, employeeId = null, registrarMovimiento = true } = {},
) {
  const n = Number(cantidad);
  if (!Number.isInteger(n) || n <= 0) return false;
  // Sin crear la fila: si no existe no hay nada apartado, y con una variante ya borrada crearla rompe la clave foránea y traba la cancelación.
  const fila = await VariantStock.findOne({ where: { productVariantId: variantId, locationId }, transaction: t });
  if (!fila) return false;
  const [tocadas] = await VariantStock.update(
    {
      stock:     literal(`stock - ${n}`),
      reservado: literal(`reservado - ${n}`),
    },
    {
      where: {
        id: fila.id,
        [Op.and]: [literal(`reservado >= ${n}`), literal(`stock >= ${n}`)],
      },
      transaction: t,
    },
  );
  if (!tocadas) return false;

  /*
   * El movimiento se escribe acá y no lo escribe quien llama.
   *
   * Es la misma razón por la que `mover` es el único punto de escritura: si el
   * cambio de stock y su renglón en el libro se hicieran en dos lugares
   * distintos, alcanzaría con un `return` temprano para que la mercadería se
   * mueva sin dejar rastro. Y un egreso sin renglón es inventario que
   * desapareció.
   *
   * Los números salen de la fila releída, no de lo que había antes de la
   * sentencia: entre una cosa y la otra pudo entrar otro movimiento.
   */
  if (registrarMovimiento) {
    await fila.reload({ transaction: t });
    const stockNuevo = Number(fila.stock) || 0;
    await StockMovement.create({
      productVariantId: variantId,
      locationId,
      employeeId,
      tipo: 'egreso',
      cantidad: n,
      stockAnterior: stockNuevo + n,
      stockNuevo,
      motivo: (motivo || 'Salida de mercadería apartada').slice(0, 255),
      fechaMovimiento: new Date(),
    }, { transaction: t });
  }

  await recalcularTotal(variantId, t);
  return true;
}

async function stockEn(variantId, locationId, t = null) {
  if (!locationId) return null;
  const fila = await VariantStock.findOne({
    where: { productVariantId: variantId, locationId },
    transaction: t,
  });
  return Number(fila?.stock) || 0;
}

/**
 * El desglose por local de varias variantes, en una consulta.
 *
 * Una consulta por variante convertiría el listado de un producto de veinte
 * variantes en veinte viajes a la base.
 */
async function desglosePorVariante(variantIds, businessId) {
  if (!variantIds.length) return new Map();
  const filas = await VariantStock.findAll({
    where: { productVariantId: { [Op.in]: variantIds }, businessId },
    include: [{ association: 'local', attributes: ['id', 'nombre', 'activo'] }],
    order: [['locationId', 'ASC']],
  });
  const mapa = new Map();
  for (const f of filas) {
    if (!mapa.has(f.productVariantId)) mapa.set(f.productVariantId, []);
    mapa.get(f.productVariantId).push({
      locationId: f.locationId,
      local: f.local?.nombre || null,
      activo: f.local?.activo ?? true,
      stock: Number(f.stock) || 0,
      stockMinimo: f.stockMinimo,
    });
  }
  return mapa;
}

/*
 * Mueve stock de un local a otro.
 *
 * Son dos movimientos con el mismo motivo, no uno: en el libro tiene que
 * quedar la salida de un local y la entrada en el otro, porque es lo que se
 * mira cuando falta mercadería en el destino.
 */
async function transferir({ variantId, businessId, desde, hacia, cantidad, employeeId = null, motivo = null, transaction: t }) {
  const n = Number(cantidad);
  if (!Number.isFinite(n) || n <= 0) {
    const err = new Error('La cantidad a transferir tiene que ser mayor a cero.'); err.status = 400; throw err;
  }
  if (!desde || !hacia || Number(desde) === Number(hacia)) {
    const err = new Error('Elegí un local de origen y otro de destino distintos.'); err.status = 400; throw err;
  }

  const nota = motivo || 'Transferencia entre locales';
  const salida = await mover({
    variantId, businessId, locationId: desde, delta: -n,
    tipo: 'egreso', motivo: `${nota} (sale)`, employeeId, transaction: t,
  });
  const entrada = await mover({
    variantId, businessId, locationId: hacia, delta: n,
    tipo: 'ingreso', motivo: `${nota} (entra)`, employeeId, transaction: t,
  });
  return { salida, entrada };
}

module.exports = {
  avisarCambioDeStock,
  // Reservas: apartar al vender, consumir al despachar. Ver el bloque de arriba.
  disponibleEn, reservar, liberarReserva, consumirReserva,
  mover, moverLote, filasDe, conLock, avisarLote, actualizarPorGrupos, agruparPorN, tramos, stockEn, desglosePorVariante, transferir, localPorDefecto, resolverLocal,
  recalcularTotal, esVarianteDeFeria, esVariantePack,
  localesQueAbastecenOnline, stockOnline, repartirDescuentoOnline,
};
