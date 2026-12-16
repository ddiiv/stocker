const { Op, literal } = require('sequelize');
const { SaleItem, ProductVariant, Product, Sale, StockMovement, PedidoPlataforma, PedidoPlataformaItem } = require('../models');
const { partesDeItem } = require('../utils/repartoItem');
const stockService = require('./stockService');
const packService = require('./packService');
const { log } = require('../utils/logger');

/*
 * Salida de mercadería de una venta.
 *
 * Antes esto vivía suelto dentro del controlador y se disparaba cuando la
 * venta pasaba a "pagado". Con las ventas fiadas cobrar y entregar dejaron de
 * ser el mismo momento: el cliente puede llevarse la ropa hoy y pagar la
 * semana que viene, o dejarla señada y retirarla al pagar. Por eso ahora la
 * verdad la lleva `sale.stockDescontado` y no el estado de la venta.
 *
 * La función es idempotente: si el stock ya salió, no hace nada. Es lo que
 * evita que cobrar una venta fiada descuente por segunda vez lo mismo.
 *
 * ── Faltantes ──────────────────────────────────────────────────────
 *
 * Éste es el ÚNICO lugar que decide qué pasa cuando la venta pide más de lo
 * que el sistema tiene cargado. Antes la decisión estaba también en
 * createSale, sobre un stock leído sin trabar: dos copias de la misma regla
 * sobre dos lecturas distintas. Acá las filas ya están bloqueadas, así que lo
 * que se ve es lo que va a haber cuando se escriba.
 *
 * La regla es una sola:
 *
 *   · Si no falta nada, se descuenta y listo.
 *   · Si falta y el negocio está en "bloquear", se corta. El dueño pidió
 *     expresamente que no se venda lo que no está cargado.
 *   · Si falta y todavía no lo confirmaron, se corta con la lista de lo que
 *     falta para que la pantalla la muestre y pregunte.
 *   · Si falta y ya lo confirmaron, se da de alta la diferencia y RECIÉN
 *     DESPUÉS se descuenta la venta entera.
 *
 * Ese orden —alta primero, egreso después— es lo que deja el libro de
 * movimientos contando la historia real: entraron 3 que no estaban cargadas,
 * salieron 5 por la venta. Descontar en negativo y "arreglarlo" después
 * cuenta la misma plata pero no la misma historia, y es la que alguien va a
 * leer cuando el conteo no cierre.
 */

const MINIMO = 1;

/*
 * Qué mercadería mueve de verdad cada línea de la venta.
 *
 * Un pack no tiene stock propio: vender "Pack x3 Baby Tee" saca tres remeras
 * del estante, no un pack. Si esto no estuviera, vender un pack en el mostrador
 * intentaría descontar de la variante del pack —que siempre está en cero— y
 * terminaría dando de alta un pack fantasma y dejando las tres remeras en el
 * sistema. El inventario quedaría mal de las dos puntas.
 *
 * Se expande ACÁ y no en cada pantalla por el mismo motivo por el que el
 * faltante y el alta se deciden en este archivo: es el único lugar por el que
 * pasan todos los caminos que sacan mercadería —POS, ventas, una cotización que
 * se factura, una fiada que se cobra—. Puesto en el controlador, el primer
 * camino que alguien agregue mañana se lo saltea.
 *
 * Y agrupa por variante, cosa que antes no hacía. Dos líneas de la misma remera
 * —una suelta y otra adentro de un pack— piden seis unidades entre las dos;
 * comparadas por separado contra el mismo stock, las dos parecían alcanzar y el
 * faltante recién aparecía al escribir.
 *
 * @returns {Promise<Map<number, {variant, pide, origenes: Array}>>}
 */
async function requerimientos(items, t, { trabar = false } = {}) {
  /*
   * Primera pasada sin trabar: sólo para saber QUÉ variantes entran en juego.
   *
   * Trabar en el orden en que vienen las líneas es pedir un abrazo mortal: dos
   * ventas simultáneas con los mismos artículos en distinto orden se quedan
   * cada una esperando la fila que tiene la otra. Con packs deja de ser
   * hipotético —un pack y una prenda suelta comparten variante— así que primero
   * se junta el conjunto y después se traba en orden de id, siempre igual.
   */
  const pedidos = [];
  /*
   * Una consulta por todas las variantes (y otra por todos los packs), no una
   * por línea: con 10.000 líneas eran más de 20.000 consultas en serie.
   */
  const variantes = new Map();
  const ids = [...new Set(items.map((i) => Number(i.productVariantId)).filter(Boolean))];
  for (const tramo of stockService.tramos(ids, 5000)) {
    const vs = await ProductVariant.findAll({
      where: { id: tramo }, attributes: ['id', 'sku', 'esPack'],
      include: [{ model: Product, as: 'producto', attributes: ['id', 'esFeria'] }],
      transaction: t, raw: true, nest: true,
    });
    for (const v of vs) variantes.set(v.id, v);
  }
  const componentes = await packService.componentesDe(
    [...variantes.values()].filter((v) => v.esPack && !v.producto?.esFeria).map((v) => v.id), t,
  );

  for (const item of items) {
    if (!item.productVariantId) continue;
    const variant = variantes.get(Number(item.productVariantId));
    if (!variant) continue;

    /*
     * Las líneas de evento no mueven inventario.
     *
     * Un producto de evento se vende sin llevar stock: lo único que importa es
     * que quede registrado qué salió. Saltear acá es lo que hace que una venta
     * mixta no rompa y, sobre todo, que la venta nunca llegue a
     * `stockService.mover`, que rechaza estas variantes como último resguardo.
     */
    if (variant.producto?.esFeria) continue;

    if (!variant.esPack) {
      pedidos.push({ variantId: variant.id, cantidad: item.cantidad, item, pack: null });
      continue;
    }

    const comps = componentes.get(variant.id) || [];
    /*
     * Un pack sin composición no se puede vender.
     *
     * Podría dejarse pasar como "no descuenta nada", pero eso es exactamente lo
     * que no se quiere: la venta saldría, el cliente se llevaría tres remeras y
     * el inventario no se enteraría. Que reviente acá, con el nombre del pack,
     * es la única forma de que alguien lo arregle.
     */
    if (!comps.length) {
      throw Object.assign(
        new Error(`El pack ${variant.sku} no tiene componentes cargados, así que no se sabe `
          + 'qué mercadería sacar. Cargá su composición en Stock › Packs antes de venderlo.'),
        { status: 409, codigo: 'PACK_SIN_COMPONENTES' },
      );
    }
    for (const c of comps) {
      pedidos.push({
        variantId: c.componenteVariantId,
        cantidad: item.cantidad * c.cantidad,
        item,
        pack: variant,
      });
    }
  }

  // Ahora sí: trabadas en orden de id, el mismo para todas las ventas.
  const porId = await trabarVariantes(pedidos.map((p) => p.variantId), t, trabar);

  const mapa = new Map();
  for (const p of pedidos) {
    const variant = porId.get(p.variantId);
    if (!variant) continue;
    if (!mapa.has(p.variantId)) mapa.set(p.variantId, { variant, pide: 0, origenes: [] });
    const fila = mapa.get(p.variantId);
    fila.pide += p.cantidad;
    fila.origenes.push({ item: p.item, cantidad: p.cantidad, pack: p.pack });
  }
  return mapa;
}

/*
 * Lo que salió de verdad: los egresos del libro de estos ítems.
 *
 * Expandir el pack con su composición de HOY devuelve lo que no salió si después lo redefinieron
 * (y revienta con PACK_SIN_COMPONENTES si lo vaciaron). Cada egreso de venta guarda su ítem, la variante
 * real y la cantidad; la edición borra y recrea los ítems, así que los de los ítems vigentes son la salida
 * vigente. Las ventas sin libro (viejas) se expanden como siempre.
 *
 * @returns {Promise<Array<{variantId, cantidad, item, packSku}>>}
 */
async function salidasDeVenta(items, t) {
  const ids = items.map((i) => i.id).filter(Boolean);
  const movs = [];
  for (const tramo of stockService.tramos(ids)) {
    movs.push(...await StockMovement.findAll({
      where: { saleItemId: tramo, tipo: 'egreso' }, attributes: ['productVariantId', 'cantidad', 'saleItemId'], raw: true, transaction: t,
    }));
  }
  const porItem = new Map(items.map((i) => [i.id, i]));
  const salidas = movs.map((m) => {
    const item = porItem.get(m.saleItemId);
    return {
      variantId: m.productVariantId, cantidad: Number(m.cantidad), item,
      packSku: m.productVariantId !== item.productVariantId ? item.sku : null,
    };
  });
  const conLibro = new Set(movs.map((m) => m.saleItemId));
  const sinLibro = items.filter((i) => !conLibro.has(i.id));
  if (sinLibro.length) {
    for (const f of (await requerimientos(sinLibro, t)).values()) {
      for (const o of f.origenes) salidas.push({ variantId: f.variant.id, cantidad: o.cantidad, item: o.item, packSku: o.pack?.sku || null });
    }
  }
  return salidas;
}

/*
 * Las variantes, en orden de id y (si se pide) trabadas.
 *
 * NO KEY UPDATE y no UPDATE: el ítem de la venta ya tomó KEY SHARE sobre la variante
 * (su clave foránea), y FOR UPDATE choca con eso → deadlock entre dos cajas (40P01).
 * Se exporta porque editar una venta tiene que trabar de una vez las variantes
 * de lo viejo y de lo nuevo, antes de tocar `variant_stocks`: todas las ventas
 * traban `product_variants` primero, y esa es la única forma de no cruzarse.
 */
async function trabarVariantes(ids, t, trabar = true) {
  /*
   * Una consulta por tramo, no por variante. Postgres traba en el orden del
   * ORDER BY (el LockRows va encima del Sort) y los tramos van ascendentes, así
   * que el orden global sigue siendo el de id. Sin include, para no trabar también
   * `products`. Devuelve objetos planos con lo que usan quienes llaman.
   */
  const porId = new Map();
  const orden = [...new Set(ids)].sort((a, b) => a - b);
  for (const tramo of stockService.tramos(orden, 5000)) {
    const vs = await ProductVariant.findAll({
      where: { id: tramo },
      attributes: ['id', 'sku', 'stock', 'esPack', 'productId', 'variante1Valor', 'variante2Valor'],
      order: [['id', 'ASC']], raw: true, transaction: t,
      ...(trabar ? stockService.conLock(t, t.LOCK.NO_KEY_UPDATE) : {}),
    });
    for (const v of vs) porId.set(v.id, v);
  }
  return porId;
}

/*
 * Lo apartado y lo que se va a mover, trabado de una vez y por id.
 *
 * Soltar la reserva primero (que sólo traba la foto) y trabar el resto después
 * cruza el orden con otra caja que vende las mismas prendas: 40P01.
 */
async function trabarVenta(sale, items, t, { devolver = false } = {}) {
  let foto = {};
  try { foto = JSON.parse(sale.reservaStock || '{}') || {}; } catch { /* foto ilegible: como liberarReservaVenta */ }
  const ids = new Set(Object.keys(foto).map(Number));
  // Al devolver, el conjunto es el que salió de verdad (ver salidasDeVenta), no el del pack de hoy.
  if (devolver) for (const x of await salidasDeVenta(items, t)) ids.add(x.variantId);
  else for (const id of (await requerimientos(items, t)).keys()) ids.add(id);
  await trabarVariantes([...ids], t);
}

/*
 * Todo lo que hay que mirar antes de sacar o apartar mercadería de una venta:
 * la política del negocio, el local, las variantes trabadas, el faltante contra
 * el estante y, si lo confirmaron, el alta de la diferencia.
 *
 * Lo comparten el descuento (`descontarStockVenta`) y el apartado de una venta
 * en espera (`reservarStockVenta`): la regla de qué pasa cuando falta stock
 * tiene que ser la misma en los dos, y por eso vive en un solo lugar.
 *
 * @returns {Promise<{lineas: Array, faltantes: Array, local: number, filas: Map, movimientoIds: number[]}>} filas: stock y reservado del local por variante, ya trabadas y con el alta aplicada
 */
async function prepararSalida(sale, t, { employeeId = null, confirmarAltaStock = false, verbo = 'vender' } = {}) {
  const apartando = verbo === 'apartar';
  /*
   * Qué hace el negocio cuando falta stock: se puede dar de alta con
   * confirmación (por defecto) o no se vende. Se lee una vez, no por línea.
   */
  const { Business } = require('../models');
  const negocio = await Business.findByPk(sale.businessId, {
    attributes: ['id', 'ventaSinStock'], transaction: t,
  });
  const politica = negocio?.ventaSinStock === 'bloquear' ? 'bloquear' : 'permitir';

  const items = sale.items?.length
    ? sale.items
    : await SaleItem.findAll({ where: { saleId: sale.id }, transaction: t });

  /*
   * El stock sale del local donde se hizo la venta.
   *
   * Antes se descontaba del total de la variante, que era el único que había.
   * Ahora la mercadería está en algún lado: vender en Palermo tiene que bajar
   * el stock de Palermo, no el del depósito. Sin local en la venta —ventas
   * viejas, o un negocio de un solo punto— cae al local principal.
   */
  const local = sale.locationId || await stockService.localPorDefecto(sale.businessId, t);

  /*
   * ── Primera vuelta: mirar, con las filas trabadas ────────────────
   *
   * Se recorre todo ANTES de escribir nada. Frenar en la mitad dejaría media
   * venta descontada, y sobre todo: la pantalla necesita la lista COMPLETA de
   * lo que falta para preguntarlo de una sola vez. Preguntar prenda por prenda
   * con un cliente adelante no es una opción.
   *
   * El lock se toma acá y se suelta recién en el commit, así que lo que se lee
   * en esta vuelta sigue valiendo en la segunda: dos cajas vendiendo la última
   * unidad a la vez no pueden leer las dos el mismo stock.
   */
  const requerido = await requerimientos(items, t, { trabar: true });

  // Las filas de stock del local, de una vez: trabadas, en orden de variante, y creadas en cero las que no existan.
  const filas = await stockService.filasDe([...requerido.keys()], local, sale.businessId, t);

  const lineas = [];
  for (const fila of requerido.values()) {
    /*
     * Se compara contra el stock DEL LOCAL, no contra el total.
     *
     * Que el total alcance no significa que la prenda esté en este local.
     * Vender lo que está en la otra sucursal deja el stock de acá mal y a un
     * cliente esperando algo que no está.
     */
    const disponible = local ? (filas.get(fila.variant.id)?.stock || 0) : null;
    lineas.push({ ...fila, disponible, falta: fila.pide - disponible });
  }

  const faltantes = lineas.filter((l) => l.falta > 0);
  // Los movimientos que escribió el alta: quien llama puede necesitar corregirles el motivo (ver createSale).
  const movimientoIds = [];

  if (faltantes.length) {
    const puedeConfirmar = politica !== 'bloquear';
    const titulos = new Map((await Product.findAll({
      where: { id: [...new Set(faltantes.map((l) => l.variant.productId))] },
      attributes: ['id', 'titulo'], transaction: t, raw: true,
    }).catch(() => [])).map((p) => [p.id, p.titulo]));
    const detalle = [];
    for (const l of faltantes) detalle.push({
      productVariantId: l.variant.id,
      sku:      l.variant.sku,
      nombre:   nombreDeVariante(l.variant, l.origenes[0].item, titulos.get(l.variant.productId)),
      pide:     l.pide,
      hay:      l.disponible,
      falta:    l.falta,
      enOtrosLocales: Math.max(0, (Number(l.variant.stock) || 0) - l.disponible),
      /*
       * De qué pack viene, si viene de uno.
       *
       * Sin esto el cartel dice que falta una remera que la cajera no ve en la
       * pantalla: en el carrito dice "Pack x3", no "Baby Tee negra M". Nombrar
       * el pack es lo que conecta las dos cosas.
       */
      dentroDePack: [...new Set(l.origenes.map((o) => o.pack?.sku).filter(Boolean))].join(', ') || null,
    });

    if (!puedeConfirmar || !confirmarAltaStock) {
      const nombreLocal = local ? await nombreDeLocal(local, t) : 'este local';
      throw Object.assign(new Error(mensajeFaltantes(detalle, nombreLocal, puedeConfirmar)), {
        status: 409,
        codigo: 'SIN_STOCK',
        /*
         * Viaja plano y también dentro de `detalles`.
         *
         * El manejador de errores del proyecto arma la respuesta desde
         * `detalles`, pero varios lugares leen `error.codigo` directo. Mandar
         * los dos evita que la pantalla reciba un 409 sin saber cuál es.
         */
        puedeConfirmar,
        faltantes: detalle,
        detalles: { codigo: 'SIN_STOCK', puedeConfirmar, faltantes: detalle, local: nombreLocal },
      });
    }

    /*
     * ── El alta, antes que el egreso ─────────────────────────────
     *
     * Sólo se da de alta la DIFERENCIA, calculada acá adentro con la fila
     * trabada. Nunca una cantidad que haya mandado el navegador: si el número
     * viniera de afuera, cualquiera con la sesión abierta podría inventarse
     * inventario mandando un `falta` grande en el cuerpo del pedido.
     */
    const { filas: despues, movimientos } = await stockService.moverLote({
      businessId: sale.businessId,
      locationId: local,
      tipo:       'ingreso',
      employeeId,
      lineas: faltantes.map((l) => ({
        variantId:  l.variant.id,
        delta:      l.falta,
        saleItemId: l.origenes[0].item.id,
        /*
         * El motivo dice que esto lo declaró una persona, no un remito.
         *
         * Es la diferencia entre un ingreso de depósito y esto: acá alguien
         * miró la percha y dijo "está". Que el libro lo distinga es lo que
         * permite, más adelante, preguntarse por qué un producto se declara
         * a mano todas las semanas.
         */
        motivo: apartando
          ? `Alta confirmada al apartar ${sale.numero}: había ${l.disponible} y se apartaron ${l.pide}`
          : `Alta confirmada al vender ${sale.numero}: había ${l.disponible} y se vendieron ${l.pide}`,
      })),
      transaction: t,
    });
    for (const [id, f] of despues) filas.set(id, f);
    movimientoIds.push(...movimientos.map((m) => m.id));
    /*
     * Cuánto se dio de alta, guardado antes de que se pierda.
     *
     * Se anota en un campo aparte en vez de modificar `falta`: la primera
     * versión ponía `falta = 0` después de dar el alta, y el aviso que la
     * pantalla le muestra a la cajera terminaba diciendo "se dieron de alta
     * 0 unidades". El dato que hace falta después no es el estado nuevo,
     * es cuánto entró.
     */
    for (const l of faltantes) l.agregadas = l.falta;
  }

  return { lineas, faltantes, local, filas, movimientoIds };
}

/**
 * Descuenta el stock de la venta si todavía no salió.
 *
 * @param {object}  sale
 * @param {object}  t                       transacción en curso (obligatoria en la práctica)
 * @param {number}  [opts.employeeId]
 * @param {string}  [opts.motivo]
 * @param {boolean} [opts.confirmarAltaStock] la persona ya confirmó dar de alta lo que falta
 * @returns {Promise<{descontado: boolean, altas: Array}>}
 */
async function descontarStockVenta(sale, t, { employeeId = null, motivo = null, confirmarAltaStock = false } = {}) {
  if (sale.stockDescontado) return { descontado: false, altas: [] };

  const { lineas, faltantes, local, movimientoIds } = await prepararSalida(sale, t, { employeeId, confirmarAltaStock });

  /*
   * ── Segunda vuelta: escribir ─────────────────────────────────────
   *
   * Ya no puede faltar nada: o alcanzaba, o se acaba de dar de alta. Por eso
   * `permitirNegativo` no se pasa: si algo quedara en negativo acá sería un
   * error de este archivo, y prefiero que reviente a que lo tape.
   */
  /*
   * Un movimiento por línea de venta, no uno por variante.
   *
   * Se agrupó para MIRAR —ahí importaba el total contra el estante— pero el
   * libro tiene que poder decir de qué línea salió cada unidad. Con un solo
   * movimiento por variante, una venta con un pack y la misma remera suelta
   * dejaría un renglón de 6 sin forma de saber que 3 eran del pack.
   */
  const salidas = [];
  for (const l of lineas) {
    for (const o of l.origenes) {
      salidas.push({
        variantId:  l.variant.id,
        delta:      -o.cantidad,
        saleItemId: o.item.id,
        motivo: (motivo || `Venta ${sale.numero}`)
          + (o.pack ? ` · pack ${o.pack.sku}` : ''),
      });
    }
  }
  const { filas, movimientos } = await stockService.moverLote({
    businessId: sale.businessId, locationId: local, tipo: 'egreso', employeeId,
    lineas: salidas, sobreReservado: true, transaction: t,
  });

  await sale.update({ stockDescontado: true }, { transaction: t });
  const avisos = await avisosDeReserva(lineas, local, sale, t, { filas });

  return {
    descontado: true,
    avisos,
    movimientoIds: [...movimientoIds, ...movimientos.map((m) => m.id)],
    altas: faltantes.map((l) => ({
      sku: l.variant.sku,
      productVariantId: l.variant.id,
      unidades: l.agregadas || 0,
    })),
  };
}

/**
 * Aparta la mercadería de una venta en espera, en el local de la venta.
 *
 * Es lo mismo que hace la cola online al entrar un pedido: sube `reservado`, baja lo
 * publicable en Mercado Libre y en la tienda, y la prenda sigue en el estante
 * hasta que la venta se cobre (se suelta la reserva y se descuenta) o se anule
 * (se suelta). El faltante se decide igual que al vender: ver `prepararSalida`.
 *
 * Lo apartado se guarda en `sale.reservaStock` como foto {variantId: unidades}.
 * Soltar se hace siempre con esa foto y no recalculando desde los ítems: si
 * mientras tanto se redefinió un pack, recalcular soltaría las reservas de
 * otros pedidos.
 *
 * @returns {Promise<{altas: Array}>}
 */
/*
 * Quién tiene apartada una variante en un local: ventas en espera y pedidos
 * online sin despachar. Es lo que hace accionable el aviso: sin el número, la
 * cajera no sabe qué pedido va a quedar sin su prenda.
 */
async function quienesApartanLote(variantIds, locationId, businessId, t, { exceptoSaleId = null } = {}) {
  const ids = [...new Set(variantIds.map(Number))];
  const quienes = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return quienes;

  // Una consulta para todas las prendas (una por prenda eran 20.000 con una venta de 20.000 líneas).
  const ventas = await Sale.findAll({
    where: {
      businessId, locationId, enEspera: true, estado: 'pendiente',
      reservaStock: { [Op.ne]: null },
      ...(exceptoSaleId ? { id: { [Op.ne]: exceptoSaleId } } : {}),
    },
    attributes: ['numero', 'reservaStock'], transaction: t, raw: true,
  });
  for (const v of ventas) {
    let foto = {};
    try { foto = JSON.parse(v.reservaStock) || {}; } catch { continue; }
    for (const k of Object.keys(foto)) quienes.get(Number(k))?.push(`venta en espera ${v.numero}`);
  }

  const items = await PedidoPlataformaItem.findAll({
    where: { productVariantId: ids },
    include: [{
      model: PedidoPlataforma, as: 'pedido', required: true, attributes: ['plataforma', 'pedidoExterno', 'estadoEnvio'],
      where: { businessId, estado: ['aceptado', 'parcial'] },
    }],
    transaction: t,
  });
  const pedidos = new Map(ids.map((id) => [id, new Set()]));
  for (const i of items) {
    if (i.pedido.estadoEnvio === 'despachado' || !partesDeItem(i).some((p) => p.locationId === Number(locationId))) continue;
    pedidos.get(i.productVariantId).add(`pedido ${i.pedido.plataforma === 'mercadolibre' ? 'de Mercado Libre' : i.pedido.plataforma === 'tienda' ? 'de la tienda' : i.pedido.plataforma} ${i.pedido.pedidoExterno}`);
  }
  for (const [id, lista] of quienes) lista.push(...pedidos.get(id));
  return quienes;
}

async function quienesApartan(variantId, locationId, businessId, t, opts = {}) {
  return (await quienesApartanLote([variantId], locationId, businessId, t, opts)).get(Number(variantId));
}

/*
 * Los avisos para quien vendió o apartó: qué prendas quedaron debiéndole una
 * unidad a otra venta o pedido. Sólo nombra las que de verdad quedaron cortas
 * (apartado > estante). Nunca frena: si algo falla acá, se loguea y sigue.
 */
async function avisosDeReserva(lineas, local, sale, t, { apartando = false, filas } = {}) {
  const avisos = [];
  try {
    // Sólo las prendas que de verdad quedaron cortas; y a quién se las debe, de una vez para todas.
    const cortas = lineas.map((l) => {
      const fila = filas.get(l.variant.id);
      const hay = Number(fila?.stock) || 0;
      const libre = hay - (Number(fila?.reservado) || 0); // sin recortar: negativo es lo que quedó debiendo
      return { l, hay, libre };
    }).filter((x) => apartando || x.libre < 0);
    const deQuien = await quienesApartanLote(cortas.map((x) => x.l.variant.id), local, sale.businessId, t, { exceptoSaleId: sale.id });
    for (const { l, hay, libre } of cortas) {
      const quienes = deQuien.get(l.variant.id);
      const para = quienes.length ? quienes.join(', ') : 'otra venta o pedido';
      avisos.push(apartando
        ? `${l.variant.sku}: no quedaba libre para apartarlo (lo tiene ${para}). Al cobrar sale igual del estante.`
        : `${l.variant.sku}: era la unidad apartada para ${para}. Quedan ${hay} en el local y ${hay - libre} apartadas: a esa venta o pedido le va a faltar la prenda.`);
    }
  } catch (e) {
    log.warn('stock', 'no se pudo armar el aviso de reservas', { venta: sale.numero, motivo: e.message?.slice(0, 200) });
  }
  return avisos;
}

async function reservarStockVenta(sale, t, { employeeId = null, confirmarAltaStock = false } = {}) {
  if (sale.reservaStock) {
    throw new Error(`La venta ${sale.numero} ya tiene mercadería apartada: hay que soltarla antes de volver a apartar.`);
  }

  const { lineas, faltantes, local, filas, movimientoIds } = await prepararSalida(sale, t, { employeeId, confirmarAltaStock, verbo: 'apartar' });

  const mapa = {};
  const sinApartar = [];
  const apartadas = [];
  const grupos = new Map();
  // En orden de id para que dos cajas apartando lo mismo no se esperen en cruz.
  for (const l of [...lineas].sort((a, b) => a.variant.id - b.variant.id)) {
    /*
     * Se aparta lo que esté libre, sin frenar: dejar en espera es para no
     * perder al cliente de atrás. Lo que no se pudo apartar se avisa y, al
     * cobrar, sale igual del estante (descontarStockVenta no se frena por
     * reservas). La foto guarda lo apartado de verdad, que es lo que se suelta.
     *
     * Las filas ya están trabadas desde `prepararSalida`: lo libre que se lee
     * es lo que va a haber al escribir, así que no hay reintentos.
     */
    const f = filas.get(l.variant.id);
    const aparta = f ? Math.min(l.pide, Math.max(0, f.stock - f.reservado)) : 0;
    if (aparta > 0) {
      mapa[l.variant.id] = aparta;
      if (!grupos.has(aparta)) grupos.set(aparta, []);
      grupos.get(aparta).push(f.id);
      apartadas.push({ id: l.variant.id, sku: l.variant.sku });
      f.reservado += aparta;
    }
    if (aparta <= 0 || aparta < l.pide) sinApartar.push(l);
  }
  // Un UPDATE por cada cantidad apartada (no por fila); la base vuelve a comprobar que haya libre.
  await stockService.actualizarPorGrupos(grupos, (a) => ({
    set: { reservado: literal(`reservado + ${a}`) },
    condicion: `stock - reservado >= ${a}`,
  }), t);
  await stockService.avisarLote(sale.businessId, apartadas, t);

  await sale.update({ reservaStock: JSON.stringify(mapa) }, { transaction: t });
  const avisos = await avisosDeReserva(sinApartar, local, sale, t, { apartando: true, filas });

  return {
    avisos,
    movimientoIds,
    altas: faltantes.map((l) => ({
      sku: l.variant.sku,
      productVariantId: l.variant.id,
      unidades: l.agregadas || 0,
    })),
  };
}

/**
 * Suelta lo que la venta tenía apartado. Devuelve true si había algo.
 *
 * Si alguna fila ya no tiene esa reserva (alguien corrigió el stock a mano) se
 * avisa en el log y se sigue: una venta que se cobra o se anula en el mostrador
 * no se puede trabar por eso.
 */
async function liberarReservaVenta(sale, t) {
  if (!sale.reservaStock) return false;

  let mapa = {};
  try { mapa = JSON.parse(sale.reservaStock) || {}; } catch { /* foto ilegible: se limpia igual */ }
  const ids = Object.keys(mapa).map(Number);
  const local = sale.locationId || await stockService.localPorDefecto(sale.businessId, t);

  const variantes = await trabarVariantes(ids, t);
  // Sin crear filas: si no existe no hay nada apartado (y con una variante ya borrada crearla rompe la clave foránea).
  const filas = await stockService.filasDe(ids, local, sale.businessId, t, { crear: false });
  const grupos = new Map();
  const liberadas = [];
  for (const id of ids.sort((a, b) => a - b)) {
    const n = Number(mapa[id]);
    const f = filas.get(id);
    if (!Number.isInteger(n) || n <= 0 || !f || f.reservado < n) {
      log.warn('venta', 'no se pudo soltar una reserva de venta en espera', { venta: sale.numero, variante: id });
      continue;
    }
    if (!grupos.has(n)) grupos.set(n, []);
    grupos.get(n).push(f.id);
    liberadas.push(variantes.get(id) || { id });
  }
  await stockService.actualizarPorGrupos(grupos, (n) => ({
    set: { reservado: literal(`reservado - ${n}`) },
    condicion: `reservado >= ${n}`,
  }), t);
  // Liberar es el mismo cambio al revés: vuelve a haber para vender.
  await stockService.avisarLote(sale.businessId, liberadas, t);

  await sale.update({ reservaStock: null }, { transaction: t });
  return true;
}

/**
 * Devuelve al inventario la mercadería de una venta anulada.
 * Igual de idempotente: si el stock nunca salió, no entra nada.
 *
 * Se devuelve lo que se descontó, sin mirar si en su momento hubo que darlo de
 * alta: la prenda que el cliente trae de vuelta existe, y el alta de entonces
 * ya quedó registrada aparte. Restarla acá sería cobrarle dos veces al
 * inventario el mismo faltante.
 */
async function devolverStockVenta(sale, t, { employeeId = null, motivo = null } = {}) {
  if (!sale.stockDescontado) return false;

  const items = sale.items?.length
    ? sale.items
    : await SaleItem.findAll({ where: { saleId: sale.id }, transaction: t });

  // Vuelve al mismo local del que salió: es donde el cliente devuelve la prenda.
  const local = sale.locationId || await stockService.localPorDefecto(sale.businessId, t);

  /*
   * Se devuelve lo que salió de verdad, leído del libro (salidasDeVenta).
   *
   * Anular la venta de un pack tiene que devolver las tres remeras al estante,
   * no un pack: es la mercadería que el cliente trae de vuelta. Y si después de
   * vender redefinieron el pack, vuelven las que salieron, no las de la composición nueva.
   */
  const salidas = await salidasDeVenta(items, t);
  // Trabadas en orden de id: sin esto, anular mientras otra caja vende las mismas prendas se cruza (40P01).
  const porId = await trabarVariantes(salidas.map((x) => x.variantId), t);

  // Una variante que ya no existe no se puede reponer (clave foránea): se saltea.
  const entradas = salidas.filter((x) => porId.has(x.variantId)).map((x) => ({
    variantId: x.variantId,
    delta: x.cantidad,
    saleItemId: x.item.id,
    motivo: (motivo || `Anulación venta ${sale.numero}`) + (x.packSku ? ` · pack ${x.packSku}` : ''),
  }));
  await stockService.moverLote({
    businessId: sale.businessId, locationId: local, tipo: 'ingreso', employeeId,
    lineas: entradas, transaction: t,
  });

  await sale.update({ stockDescontado: false }, { transaction: t });
  return true;
}

/*
 * El texto del faltante.
 *
 * Dice qué falta, dónde, y qué se puede hacer. Las dos variantes son distintas
 * a propósito: cuando se puede confirmar, la frase termina en una pregunta que
 * la pantalla va a hacer; cuando el negocio lo bloqueó, termina en la única
 * salida que queda, que es cargar el stock.
 */
function mensajeFaltantes(detalle, nombreLocal, puedeConfirmar) {
  const lista = detalle
    .map((f) => `${f.nombre || f.sku} (${f.sku})`
      + (f.dentroDePack ? `, que va dentro del pack ${f.dentroDePack},` : '')
      + `: ${f.hay === 0 ? 'no hay ninguna' : `hay ${f.hay}`} y se venden ${f.pide}`)
    .join('; ');
  const enOtros = detalle.some((f) => f.enOtrosLocales > 0);

  if (!puedeConfirmar) {
    return `Falta stock en ${nombreLocal}. ${lista}. `
      + (enOtros ? 'Hay unidades en otros locales: transferilas desde Stock. ' : '')
      + 'El negocio está configurado para no vender sin stock cargado.';
  }
  return `Falta stock en ${nombreLocal}. ${lista}.`;
}

/*
 * El nombre de la prenda, para el mensaje.
 *
 * Se arma con el título del producto y los valores de variante. Si el producto
 * no se pudo leer se cae al título que quedó grabado en la línea de venta:
 * peor nombre, pero nunca "undefined" en un cartel que mira una persona.
 */
function nombreDeVariante(variant, item, titulo) {
  const partes = [titulo || item.titulo, variant.variante1Valor, variant.variante2Valor].filter(Boolean);
  return partes.join(' · ') || item.titulo || variant.sku;
}

/*
 * El nombre del local, sólo para el mensaje de error.
 *
 * Decir "no hay stock" sin decir dónde obliga a adivinar en cuál de las
 * sucursales falta.
 */
async function nombreDeLocal(locationId, t) {
  const { BusinessLocation } = require('../models');
  const l = await BusinessLocation.findByPk(locationId, { attributes: ['nombre'], transaction: t });
  return l?.nombre || 'este local';
}

module.exports = {
  quienesApartan,
  descontarStockVenta, devolverStockVenta, reservarStockVenta, liberarReservaVenta,
  trabarVariantes, trabarVenta, requerimientos, salidasDeVenta, MINIMO,
};
