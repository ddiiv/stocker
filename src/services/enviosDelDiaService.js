/*
 * La jornada del depósito: qué sale hoy y qué hay que ir a buscar.
 *
 * Un pedido online entra por la cola y APARTA la mercadería (ver
 * colaVentasOnlineService y el bloque de reservas de stockService). La prenda
 * sigue en el estante, comprometida, hasta que alguien la pickea y la despacha.
 * Este servicio es esa segunda mitad: convierte la reserva en salida.
 *
 * ── Por qué una consolidación y no una lista de pedidos ───────────
 *
 * Quien arma los paquetes no camina el depósito una vez por pedido. Con veinte
 * pedidos que comparten la misma remera negra talle M, recorrer el pasillo
 * veinte veces es la diferencia entre despachar a las 14 y despachar a las 18 —
 * y con Flex, que tiene corte horario, esa diferencia se paga en reputación.
 *
 * Por eso salen dos vistas de los mismos datos:
 *
 *   · El CONSOLIDADO: cuántas unidades de cada SKU hay que bajar del estante,
 *     ordenado por local, para hacer un solo recorrido.
 *   · Los PAQUETES: qué lleva cada pedido, para armarlos con lo que se bajó.
 *
 * ── Qué NO hace ──────────────────────────────────────────────────
 *
 * No cancela nada en la plataforma. Cuando el pickeador no encuentra una
 * prenda, el pedido queda marcado y el stock no se toca: el egreso nunca
 * ocurrió, así que el estante sigue diciendo la verdad y la diferencia se
 * resuelve con un recuento. Cancelar una venta tiene costo de reputación y lo
 * decide una persona, no un sistema.
 */

const { Op } = require('sequelize');
const db = require('../config/database');
const {
  PedidoPlataforma, PedidoPlataformaItem, ProductVariant, Product, BusinessLocation, Employee, VariantStock,
} = require('../models');
const stockService = require('./stockService');
const packService = require('./packService');
const { partesDeItem } = require('../utils/repartoItem');
const { log } = require('../utils/logger');

const error = (mensaje, status = 400, extra = {}) =>
  Object.assign(new Error(mensaje), { status, ...extra });

/*
 * Los estados del paquete dentro de la jornada.
 *
 * `pendiente` es el implícito: un pedido aceptado que todavía no se despachó.
 * Se guarda en null y se interpreta acá, para no tener que escribirle un estado
 * a cada pedido que entra sólo para decir que no pasó nada todavía.
 */
const ESTADOS = ['pendiente', 'despachado', 'con_faltante'];

/*
 * Qué pedidos entran en la jornada.
 *
 * Los aceptados y los parciales: un parcial tiene líneas que sí se apartaron y
 * hay que despachar igual — dejarlo afuera sería no mandar lo que sí está.
 * Los rechazados no, porque no apartaron nada.
 */
const DESPACHABLES = ['aceptado', 'parcial'];

/** El día en horario local, de 00:00 a 23:59:59.999. */
function limitesDelDia(fecha) {
  /*
   * "2026-09-04" es un DÍA, no un instante en UTC.
   *
   * `new Date('2026-09-04')` lo interpreta como medianoche UTC, que en
   * Argentina —UTC-3— son las 21 del día ANTERIOR. Después se le pide el
   * comienzo del día local a esa fecha y sale el 3, no el 4: pedir la jornada
   * del jueves devolvía la del miércoles, entera y sin ningún error a la
   * vista. La pantalla mandaba la fecha del selector en ese formato, así que
   * pasaba siempre que alguien tocara el día.
   *
   * Se parte a mano y se arma con el constructor de fecha local, que es la
   * única forma de que un día calendario signifique ese día acá.
   */
  const soloDia = typeof fecha === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fecha.trim())
    ? fecha.trim().split('-').map(Number)
    : null;
  const base = soloDia
    ? new Date(soloDia[0], soloDia[1] - 1, soloDia[2], 12, 0, 0, 0)
    : (fecha ? new Date(fecha) : new Date());
  if (Number.isNaN(base.getTime())) throw error('La fecha no es válida.', 400);
  const desde = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 0, 0, 0, 0);
  const hasta = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 23, 59, 59, 999);
  return { desde, hasta };
}

/*
 * ── Los estados que se ven, y de dónde salen ──────────────────────
 *
 * Son dos preguntas distintas y hacen falta las dos:
 *
 *   · `estadoEnvio` es lo que hizo el DEPÓSITO: si el paquete se armó y salió.
 *     Lo escribimos nosotros y es lo único que mueve stock.
 *   · `estadoEnvioMl` es lo que pasó DESPUÉS: si el transportista lo levantó,
 *     si llegó, si el comprador lo canceló. Lo informa Mercado Libre.
 *
 * Con uno solo no se puede contestar "¿qué me falta despachar?" y "¿qué está en
 * camino?" al mismo tiempo, que son las dos preguntas de la jornada.
 *
 * Los filtros de esta lista mezclan los dos a propósito, porque quien mira la
 * pantalla no piensa en dos campos: piensa en "para enviar", "en camino",
 * "entregado", "cancelado".
 */
/*
 * Un pedido que entró con la plata sin cobrar.
 *
 * Sólo lo informan los canales que apartan antes de cobrar (hoy la tienda
 * minorista). En Mercado Libre, en Jumpseller y en todo lo anterior a esto la
 * columna está en NULL, que significa "este canal no gestiona pago" y se
 * despacha como siempre. Por eso se pregunta por el valor y no por su ausencia:
 * un `pagoEstado !== 'pagado'` dejaría la pantalla del depósito vacía para
 * todos.
 */
const esperandoPago = (p) => p.pagoEstado === 'pendiente';

const FILTROS = {
  /*
   * Lo que todavía hay que armar y sacar. Es la vista por defecto.
   *
   * Excluye lo que ML ya dio por entregado aunque acá nunca se haya tocado el
   * botón de despachar: si el comprador ya lo recibió no queda nada "para
   * enviar" — lo que queda es la alerta de que el stock sigue apartado, y esa
   * se ve en la pestaña Entregados y en el Historial, no acá. Sin esta
   * exclusión, el mismo envío aparecía duplicado en dos pestañas a la vez.
   */
  para_enviar: (p) => p.estadoEnvio !== 'despachado' && !esCancelado(p)
    && p.estadoEnvio !== 'con_faltante' && !esEntregado(p) && !esperandoPago(p),
  /*
   * Apartado y sin pagar.
   *
   * Tiene pestaña propia porque si no, un pedido impago es invisible: no está
   * en "para enviar" —que es justo lo que queremos— y no está en ninguna otra.
   * Y mientras está acá la mercadería SÍ está apartada: lo publicable es
   * stock - reservado, así que la prenda ya desapareció de la vidriera, de
   * Mercado Libre y de Jumpseller. Un pedido que retiene stock sin aparecer en
   * ninguna pantalla es peor que el problema que la retención resuelve.
   */
  sin_pagar: (p) => esperandoPago(p) && !esCancelado(p) && p.estadoEnvio !== 'despachado',
  // Salió de acá y todavía no llegó.
  en_camino:   (p) => p.estadoEnvio === 'despachado' && !esEntregado(p) && !esCancelado(p),
  entregado:   (p) => esEntregado(p),
  cancelado:   (p) => esCancelado(p),
  // Lo que el depósito no encontró: no mueve stock y hay que resolverlo.
  con_faltante: (p) => p.estadoEnvio === 'con_faltante',
  /*
   * Para comparar lo que dice cada uno: todo lo que YA salió, según cualquiera
   * de los dos lados. Incluye lo que despachamos nosotros y lo que Mercado
   * Libre ya dio por salido, aunque acá todavía no se haya tocado el botón —
   * es justo la diferencia que esta vista existe para mostrar.
   */
  historial: (p) => p.estadoEnvio === 'despachado' || ['shipped', 'delivered'].includes(p.estadoEnvioMl),
  todos: () => true,
};

/*
 * Los estados de ML se agrupan en los tres que le importan a quien mira.
 *
 * ML tiene una decena —`pending`, `handling`, `ready_to_ship`, `shipped`,
 * `delivered`, `not_delivered`, `cancelled`…— y mostrarlos crudos obliga a
 * traducir mentalmente cada vez. Acá se contesta lo único que se pregunta:
 * ¿llegó?, ¿se canceló?
 */
const esEntregado = (p) => p.estadoEnvioMl === 'delivered';
// Cancelada por la plataforma —la venta— o por el envío. Antes sólo miraba el
// envío, y una orden cancelada cuyo envío todavía decía `ready_to_ship` se
// seguía mostrando en "Para enviar".
const esCancelado = (p) => p.estado === 'cancelado' || ['cancelled', 'not_delivered'].includes(p.estadoEnvioMl);

/*
 * El alcance de la vista: siempre 30 días para atrás, como mínimo.
 *
 * Antes arrancaba en el día elegido, así que la pantalla mostraba el día y
 * nada más: un envío despachado la semana pasada, uno entregado hace diez días
 * o uno que Mercado Libre canceló hace tres no aparecían en ningún lado salvo
 * que alguien supiera mover el filtro. Para el depósito eso es un registro que
 * no existe.
 *
 * El piso es del servidor y no de la pantalla: si llega un pedido con menos
 * días —una pantalla vieja, un link guardado— se sube igual a 30.
 */
const DIAS_ATRAS_MINIMO = 30;
const DIAS_ATRAS_MAXIMO = 365;
const DIAS_ADELANTE_MAXIMO = 30;

function limitesDelRango(fecha, diasAdelante, diasAtras) {
  const { desde: base } = limitesDelDia(fecha);
  const atras = Math.min(
    DIAS_ATRAS_MAXIMO,
    Math.max(DIAS_ATRAS_MINIMO, Math.trunc(Number(diasAtras) || 0) || DIAS_ATRAS_MINIMO),
  );
  const dias = Math.max(0, Math.min(Math.trunc(Number(diasAdelante) || 0), DIAS_ADELANTE_MAXIMO));

  const desde = new Date(base);
  desde.setDate(desde.getDate() - atras);
  desde.setHours(0, 0, 0, 0);

  const hasta = new Date(base);
  hasta.setDate(hasta.getDate() + dias);
  hasta.setHours(23, 59, 59, 999);
  // `dia` es el día que se está mirando: el alcance hacia atrás no lo corre.
  return { desde, hasta, dias, diasAtras: atras, dia: base };
}

/**
 * Los envíos de la jornada, con su consolidado de picking.
 *
 * @param {number} businessId
 * @param {object} opts
 * @param {string} [opts.fecha]       qué día. Por defecto hoy.
 * @param {number} [opts.locationId]  sólo lo que sale de este local.
 * @param {string} [opts.envioTipo]   'flex' para ver sólo los que tienen reloj.
 * @param {boolean} [opts.incluirDespachados] para ver la jornada completa al cierre.
 * @param {number[]} [opts.mlAccountIds] sólo los pedidos de esas cuentas de ML (el alcance de un revendedor).
 * @param {number} [opts.diasAtras]   cuántos días para atrás. Nunca menos de 30.
 */
async function delDia(businessId, {
  fecha = null, locationId = null, envioTipo = null,
  incluirDespachados = false, diasAdelante = 0, diasAtras = null, filtro = null,
  // Un revendedor: sólo los pedidos de SUS cuentas de ML (nada de otras cuentas ni de pedidos sin cuenta). Null = todos.
  mlAccountIds = null,
} = {}) {
  const { desde, hasta, dias, diasAtras: atras, dia } = limitesDelRango(fecha, diasAdelante, diasAtras);

  /*
   * El corte es por `despacharAntesDe` cuando la plataforma lo dijo, y por
   * cuándo llegó el pedido cuando no.
   *
   * Sin ese respaldo, un pedido de una plataforma que no manda fecha límite no
   * aparecería en ninguna jornada y se quedaría sin despachar sin que nadie lo
   * note. Es preferible que aparezca el día que entró: como mucho se adelanta
   * un día, y eso se ve.
   */
  /*
   * ── Lo que quedó de días anteriores viene con ─────────────────────
   *
   * Un envío que había que despachar ayer y no salió sigue habiendo que
   * despacharlo. Acotado sólo al día elegido, desaparecía de la pantalla al
   * cambiar la fecha: la mercadería seguía apartada, el comprador esperando, y
   * en Stocker no quedaba ninguna pantalla donde eso se viera. La única forma
   * de encontrarlo era acordarse de mirar el día anterior.
   *
   * Esto es una bandeja de trabajo pendiente, no un diario: una caja sale de la
   * lista cuando se despacha, se entrega o se cancela — no porque pasó un día.
   *
   * Sólo arrastra lo que sigue pendiente. Las vistas históricas —entregados,
   * cancelados, en camino— mantienen el corte por fecha, porque ahí sí se está
   * mirando un día y no una tarea.
   */
  const ATRASO_MAXIMO_DIAS = 60;
  const arrastreDesde = new Date(desde);
  arrastreDesde.setDate(arrastreDesde.getDate() - ATRASO_MAXIMO_DIAS);

  const sigueSinSalir = {
    [Op.or]: [
      { estadoEnvio: null },
      { estadoEnvio: { [Op.in]: ['pendiente', 'con_faltante'] } },
    ],
  };

  const delDiaOEntradoHoy = {
    [Op.or]: [
      { despacharAntesDe: { [Op.between]: [desde, hasta] } },
      {
        [Op.and]: [
          { despacharAntesDe: null },
          { recibidoEn: { [Op.between]: [desde, hasta] } },
        ],
      },
      /*
       * Vencido y sin despachar: se arrastra al día que se esté mirando.
       *
       * El tope de 60 días no es una regla de negocio, es un freno: sin él, la
       * primera vez que alguien abre la pantalla en un negocio con años de
       * pedidos mal cerrados se trae media tabla. Lo más viejo que eso es un
       * problema de datos y se resuelve cancelando, no despachando.
       */
      {
        [Op.and]: [
          sigueSinSalir,
          { despacharAntesDe: { [Op.between]: [arrastreDesde, desde] } },
        ],
      },
      // Lo mismo para las plataformas que no mandan fecha de corte.
      {
        [Op.and]: [
          sigueSinSalir,
          { despacharAntesDe: null },
          { recibidoEn: { [Op.between]: [arrastreDesde, desde] } },
        ],
      },
    ],
  };

  /*
   * ── Las canceladas también ────────────────────────────────────────
   *
   * La consulta pedía `estado IN ('aceptado','parcial')`, y una venta que la
   * plataforma cancela deja de estar en ese estado. Resultado: la pestaña
   * Cancelados filtraba en memoria sobre un conjunto que ya venía sin ninguna
   * cancelada, y quedaba vacía siempre — ni siquiera "Todos" las contaba.
   *
   * Una cancelada se ubica en la jornada por el día en que Stocker se enteró
   * de la cancelación, o por el día en que había que despacharla. El primero
   * es el que importa para el depósito: "hoy se cancelaron dos" es lo que hay
   * que saber para no armar esos paquetes, aunque la venta haya entrado hace
   * tres días. Es también lo que muestra Mercado Libre en "Envíos de hoy" como
   * "Canceladas. No despachar".
   */
  const canceladaEnElRango = {
    estado: 'cancelado',
    [Op.or]: [
      { canceladoEn: { [Op.between]: [desde, hasta] } },
      { despacharAntesDe: { [Op.between]: [desde, hasta] } },
    ],
  };

  const where = {
    businessId,
    [Op.or]: [
      { estado: { [Op.in]: DESPACHABLES }, [Op.and]: [delDiaOEntradoHoy] },
      canceladaEnElRango,
    ],
  };
  if (envioTipo) where.envioTipo = String(envioTipo);
  if (mlAccountIds) where.mlAccountId = { [Op.in]: mlAccountIds.length ? mlAccountIds : [-1] };

  /*
   * El filtro por estado se aplica en memoria y no en el `where`.
   *
   * Mezcla dos campos —el nuestro y el de ML— con reglas que no son un simple
   * igual: "en camino" es despachado por nosotros Y todavía no entregado por
   * ML. Escribirlo en SQL serían condiciones anidadas repetidas en cada
   * consulta, y el conjunto ya viene acotado a un rango de días y a un negocio:
   * son decenas de filas, no miles.
   *
   * `incluirDespachados` se mantiene por compatibilidad: es el mismo pedido que
   * `filtro: 'todos'` y así una pantalla vieja sigue andando.
   */
  const cual = filtro && FILTROS[filtro] ? filtro : (incluirDespachados ? 'todos' : 'para_enviar');

  const pedidos = await PedidoPlataforma.findAll({
    where,
    /*
     * Primero lo que vence antes, no lo que llegó antes.
     *
     * Con Flex el orden de llegada no sirve: un pedido de las 9 con corte a las
     * 18 puede esperar, y uno de las 11 con corte a las 13 no. Ordenar por
     * llegada hace que el que apura quede sepultado en el medio de la lista.
     */
    order: [['despacharAntesDe', 'ASC'], ['recibidoEn', 'ASC']],
    limit: 500,
  });

  if (!pedidos.length) {
    /*
     * Con `porEstado` en cero y no ausente. Sin él, una jornada vacía dejaba
     * las pestañas sin número —la pantalla lo lee de acá—, que es justo lo que
     * el conteo de más abajo existe para evitar: una pestaña sin número obliga
     * a entrar para descubrir que está vacía.
     */
    return {
      fecha: desde, hasta, dias, diasAtras: atras, filtro: cual,
      porEstado: {
        para_enviar: 0, sin_pagar: 0, en_camino: 0, entregado: 0, cancelado: 0, con_faltante: 0, historial: 0, todos: 0,
      },
      pedidos: [], paquetes: [], consolidado: [], resumen: vacio(),
    };
  }

  /*
   * Los ítems, las variantes y los locales en tres consultas, no en tres por
   * pedido. Con ochenta paquetes eso son doscientas cuarenta idas a la base
   * para dibujar una pantalla que se mira cada diez minutos.
   */
  const items = await PedidoPlataformaItem.findAll({
    where: { pedidoId: pedidos.map((p) => p.id) },
    order: [['id', 'ASC']],
  });

  /*
   * ── Las líneas que quedaron sin resolver ────────────────────────
   *
   * `productVariantId` se escribe UNA vez, cuando el pedido entra a la cola. Si
   * en ese momento el SKU no existía —el pack se armó después, o la venta vino
   * del backfill de pedidos viejos— la línea queda apuntando a nada para
   * siempre, aunque el SKU exista hoy.
   *
   * Se vio en producción: dos líneas de un pack marcadas "sin cargar en
   * Stocker" mientras el pack estaba ahí, con sus nueve combinaciones. Y no era
   * sólo un cartel equivocado: al despachar, esas líneas se saltean, así que el
   * paquete salía sin descontar una sola prenda.
   *
   * Así que se vuelve a buscar por SKU al leer. El SKU es la clave durable; el
   * id guardado es una foto del momento en que entró. Lo que se muestra
   * distingue los dos casos, porque se arreglan distinto: el que no existe hay
   * que darlo de alta, y el que existe hay que reprocesarlo para que aparte.
   */
  const skusSinResolver = [...new Set(
    items.filter((i) => !i.productVariantId).map((i) => i.sku).filter(Boolean),
  )];
  const rescatadas = skusSinResolver.length
    ? await ProductVariant.findAll({
      where: { businessId, sku: skusSinResolver },
      attributes: ['id', 'sku', 'codigoBarras', 'esPack', 'variante1Nombre', 'variante1Valor',
        'variante2Nombre', 'variante2Valor'],
      include: [{
        model: Product, as: 'producto',
        attributes: ['id', 'titulo', 'skuAgrupador', 'modelo'],
      }],
    })
    : [];
  const porSkuRescatado = new Map(rescatadas.map((v) => [v.sku, v]));

  const idsVariante = [...new Set([
    ...items.map((i) => i.productVariantId).filter(Boolean),
    ...rescatadas.map((v) => v.id),
  ])];
  const variantes = idsVariante.length
    ? await ProductVariant.findAll({
      where: { id: idsVariante },
      attributes: ['id', 'sku', 'codigoBarras', 'esPack', 'variante1Nombre', 'variante1Valor',
        'variante2Nombre', 'variante2Valor'],
      include: [{
        model: Product, as: 'producto',
        attributes: ['id', 'titulo', 'skuAgrupador', 'modelo'],
      }],
    })
    : [];
  const porVariante = new Map(variantes.map((v) => [v.id, v]));

  /*
   * ── Un pack se pide como uno y se busca como tres ───────────────
   *
   * El comprador pidió "1 pack de 3 remeras". Quien va al estante no busca un
   * pack: busca tres remeras negras talle M. Mostrar la línea del pack y nada
   * más deja al pickeador dando vueltas por un artículo que no existe en
   * ninguna percha.
   *
   * Por eso cada línea de pack viene con lo que lleva adentro, y las cantidades
   * ya multiplicadas: 2 packs de 3 remeras son 6 remeras, no "2 × 3".
   *
   * Las dos consultas se hacen para todos los packs de la jornada a la vez.
   */
  const idsPacks = variantes.filter((v) => v.esPack).map((v) => v.id);
  const composiciones = idsPacks.length ? await packService.componentesDe(idsPacks) : new Map();
  const idsComponentes = [...new Set([...composiciones.values()].flat()
    .map((c) => c.componenteVariantId))];
  const variantesComponente = idsComponentes.length
    ? await ProductVariant.findAll({
      where: { id: idsComponentes },
      attributes: ['id', 'sku', 'codigoBarras', 'variante1Nombre', 'variante1Valor',
        'variante2Nombre', 'variante2Valor'],
      include: [{ model: Product, as: 'producto', attributes: ['titulo', 'modelo'] }],
    })
    : [];
  const porComponente = new Map(variantesComponente.map((v) => [v.id, v]));

  const idsLocal = [...new Set(items.map((i) => i.locationId).filter(Boolean))];
  const locales = idsLocal.length
    ? await BusinessLocation.findAll({ where: { id: idsLocal }, attributes: ['id', 'nombre'] })
    : [];
  const nombreLocal = new Map(locales.map((l) => [l.id, l.nombre]));

  const itemsPorPedido = new Map();
  for (const i of items) {
    if (!itemsPorPedido.has(i.pedidoId)) itemsPorPedido.set(i.pedidoId, []);
    itemsPorPedido.get(i.pedidoId).push(i);
  }

  const describir = (v) => [v?.variante1Valor, v?.variante2Valor].filter(Boolean).join(' · ');

  /*
   * El motivo del pedido, releído contra lo que existe hoy.
   *
   * Si el motivo guardado sólo hablaba de SKU que ya se pueden resolver, deja
   * de tener sentido y se reemplaza por lo que sí pasa: que la venta no apartó
   * mercadería. Si todavía hay SKU que no existen, se los nombra a ellos.
   */
  const motivoVigente = (pedido, lineas) => {
    const rescatados = lineas.filter((i) => !i.productVariantId && porSkuRescatado.has(i.sku));
    if (!rescatados.length) return pedido.motivo;

    const siguenSinExistir = lineas
      .filter((i) => !i.productVariantId && !porSkuRescatado.has(i.sku))
      .map((i) => i.sku);

    const partes = [
      `Ya están en Stocker pero esta venta no apartó su stock: ${
        [...new Set(rescatados.map((i) => i.sku))].join(', ')}.`,
    ];
    if (siguenSinExistir.length) {
      partes.push(`No están en Stocker y no se descontaron: ${
        [...new Set(siguenSinExistir)].join(', ')}.`);
    }
    return partes.join(' ');
  };

  /*
   * Los atributos con su nombre: "Color: Negro · Talle: M".
   *
   * Sólo los valores —"Negro · M"— alcanzan cuando quien arma conoce el
   * producto de memoria, y no alcanzan cuando no. "38" puede ser un talle o un
   * color de una carta de colores numerada, y con dos ejes iguales —"S / M"
   * sobre un producto de Talle y Largo— no hay forma de saber cuál es cuál.
   * Quien está en el depósito con la caja abierta necesita las dos cosas.
   */
  const atributos = (v) => ({
    variante1Nombre: v?.variante1Nombre || null,
    variante1Valor: v?.variante1Valor || null,
    variante2Nombre: v?.variante2Nombre || null,
    variante2Valor: v?.variante2Valor || null,
  });

  /*
   * Filtrar por local se hace acá y no en el `where` de arriba: el local vive
   * en el ítem, no en el pedido, y un pedido puede salir de dos locales. Se
   * muestra el pedido entero y se marca qué línea sale de dónde — mandar medio
   * paquete porque la otra mitad está en la otra sucursal es peor que verlo.
   */
  /*
   * Se cuentan TODOS antes de filtrar.
   *
   * Las pestañas tienen que decir cuántos hay en cada estado aunque se esté
   * mirando otro: una pestaña "Cancelados" sin número al lado obliga a entrar
   * para descubrir que está vacía.
   */
  const porEstado = {
    para_enviar: 0, sin_pagar: 0, en_camino: 0, entregado: 0, cancelado: 0, con_faltante: 0, historial: 0, todos: 0,
  };
  for (const p of pedidos) {
    porEstado.todos += 1;
    for (const clave of ['para_enviar', 'sin_pagar', 'en_camino', 'entregado', 'cancelado', 'con_faltante', 'historial']) {
      if (FILTROS[clave](p)) porEstado[clave] += 1;
    }
  }

  const armados = [];
  for (const p of pedidos) {
    if (!FILTROS[cual](p)) continue;
    const suyos = itemsPorPedido.get(p.id) || [];
    if (locationId && !suyos.some((i) => i.locationId === Number(locationId))) continue;

    armados.push({
      /*
       * La clave con la que se agrupa: el número de ENVÍO.
       *
       * Mercado Libre junta varias ventas del mismo comprador en un solo
       * paquete. Agrupando por venta, el depósito prepararía tres bultos donde
       * en realidad va uno: tres etiquetas, tres cajas y un comprador que
       * recibe su compra partida en pedazos.
       *
       * Sin número de envío —una plataforma que no lo manda, o una venta cuyo
       * envío todavía no llegó— cada venta es su propio paquete. Es lo correcto
       * mientras no se sepa lo contrario, y se corrige solo cuando llega la
       * notificación del envío.
       */
      claveEnvio: p.envioId ? `envio:${p.envioId}` : `pedido:${p.id}`,
      id: p.id,
      plataforma: p.plataforma,
      mlAccountId: p.mlAccountId ?? null,
      pedidoExterno: p.pedidoExterno,
      /*
       * El pago, como campos propios y NO dentro de `motivo`.
       *
       * `motivoVigente` reescribe `motivo` entero cuando un SKU del pedido se
       * resolvió después, así que el texto del pago desaparecería justo en los
       * pedidos parciales, que son los que más se miran.
       */
      pagoEstado: p.pagoEstado || null,
      pagoDetalle: p.pagoDetalle || null,
      // El número de la etiqueta, para que el depósito no tenga que buscarlo.
      seguimiento: p.seguimiento || null,
      envioId: p.envioId,
      envioTipo: p.envioTipo,
      despacharAntesDe: p.despacharAntesDe,
      estadoEnvio: p.estadoEnvio || 'pendiente',
      // El estado que informa ML, y la lectura en una palabra: la pantalla no
      // tiene por qué saber que `not_delivered` también es una cancelación.
      estadoEnvioMl: p.estadoEnvioMl || null,
      // Cuándo y quién lo despachó de este lado, para el historial de la
      // sección 3: sin esto no hay forma de decir "salió el martes a las 10".
      despachadoEn: p.despachadoEn || null,
      despachadoPorEmployeeId: p.despachadoPorEmployeeId || null,
      situacion: esCancelado(p) ? 'cancelado'
        : esEntregado(p) ? 'entregado'
          : p.estadoEnvio === 'despachado' ? 'en_camino'
            : p.estadoEnvio === 'con_faltante' ? 'con_faltante' : 'para_enviar',
      estado: p.estado,
      /*
       * El motivo guardado puede haber quedado viejo.
       *
       * Se escribió cuando el pedido entró: "no están en Stocker" era cierto
       * ese día y dejó de serlo cuando alguien cargó el artículo. Mostrarlo tal
       * cual deja la pantalla diciendo dos cosas opuestas a la vez —el cartel
       * rojo dice que el SKU no existe, y arriba está el artículo con su nombre
       * y su composición—.
       *
       * Se recalcula sobre lo que resolvió AHORA: sólo se nombran los SKU que
       * de verdad siguen sin existir.
       */
      motivo: motivoVigente(p, suyos),
      comprador: p.compradorNombre,
      recibidoEn: p.recibidoEn,
      items: suyos.map((i) => {
        const rescatada = i.productVariantId ? null : porSkuRescatado.get(i.sku);
        const v = porVariante.get(i.productVariantId) || rescatada || null;
        /*
         * Lo que hay que juntar por esta línea. Para una variante suelta es
         * ella misma; para un pack, lo que lleva adentro con las cantidades ya
         * multiplicadas.
         */
        const componentes = v?.esPack
          ? (composiciones.get(v.id) || []).map((c) => {
            const cv = porComponente.get(c.componenteVariantId);
            return {
              sku: cv?.sku || `#${c.componenteVariantId}`,
              titulo: cv?.producto?.titulo || null,
              modelo: cv?.producto?.modelo || null,
              variante: describir(cv),
              ...atributos(cv),
              codigoBarras: cv?.codigoBarras || null,
              cantidad: c.cantidad * i.cantidad,
              porPack: c.cantidad,
            };
          })
          : null;

        return {
          sku: i.sku,
          cantidad: i.cantidad,
          titulo: v?.producto?.titulo || null,
          modelo: v?.producto?.modelo || null,
          variante: describir(v),
          ...atributos(v),
          codigoBarras: v?.codigoBarras || null,
          esPack: Boolean(v?.esPack),
          /*
           * Cuántas unidades lleva cada pack, para poder decirlo sin que la
           * pantalla tenga que sumar los componentes: "PACK · 3 unidades".
           */
          unidadesPorPack: componentes
            ? componentes.reduce((n, c) => n + (c.porPack || 0), 0)
            : null,
          componentes,
          locationId: i.locationId,
          local: nombreLocal.get(i.locationId) || null,
          /*
           * El SKU no existe en Stocker. Se muestra igual y marcado: quien
           * pickea tiene que saber que ese renglón no lo va a encontrar en el
           * sistema, y alguien tiene que darlo de alta o cancelar la venta.
           */
          sinResolver: !i.productVariantId && !rescatada,
          /*
           * El SKU SÍ existe, pero esta línea nunca apartó mercadería: entró
           * antes de que el artículo estuviera cargado. Es otro problema y se
           * arregla distinto —reprocesando el pedido— así que se dice aparte.
           * Despachar así saltearía la línea y el stock nunca bajaría.
           */
          sinApartar: Boolean(rescatada),
        };
      }),
    });
  }

  /*
   * ── Un paquete por envío, no por venta ──────────────────────────
   *
   * Lo que el depósito arma es una caja, y en esa caja puede ir más de una
   * venta. La lista tiene que mostrar lo que va adentro de cada caja, todo
   * junto: si sale partido por venta, quien arma no tiene forma de saber que
   * esas tres líneas van al mismo bulto.
   */
  const paquetes = [];
  const porClave = new Map();
  for (const p of armados) {
    if (!porClave.has(p.claveEnvio)) {
      const nuevo = {
        claveEnvio: p.claveEnvio,
        envioId: p.envioId,
        envioTipo: p.envioTipo,
        despacharAntesDe: p.despacharAntesDe,
        plataforma: p.plataforma,
        mlAccountId: p.mlAccountId ?? null,
        estadoEnvio: p.estadoEnvio,
        estadoEnvioMl: p.estadoEnvioMl,
        despachadoEn: p.despachadoEn,
        despachadoPorEmployeeId: p.despachadoPorEmployeeId,
        situacion: p.situacion,
        /*
         * ── ¿Va tarde? ─────────────────────────────────────────
         *
         * Flex tiene hora de corte: pasada esa hora el envío se cae del día y
         * hay que reprogramarlo con el comprador. Hasta ahora la pantalla
         * mostraba la hora —"hasta 20:34"— y nada más, así que a las 21:00
         * seguía viéndose igual que a las 15:00 y sólo se notaba haciendo la
         * cuenta mentalmente, envío por envío, en la hoja impresa.
         *
         * Se calcula al leer y no se guarda: es una comparación contra el reloj
         * y un campo guardado quedaría viejo al minuto siguiente.
         *
         * Sólo cuenta para lo que todavía no salió. Un paquete despachado a las
         * 21 salió tarde, sí, pero ya no hay nada que hacer con eso hoy y
         * pintarlo de rojo tapa los que sí se pueden salvar.
         */
        atrasado: Boolean(
          p.despacharAntesDe
          /*
           * También el que está marcado como faltante: tampoco salió, y el
           * reloj le corre igual. Dejarlo afuera escondería justo el que más
           * urge, porque además hay que conseguir la mercadería.
           */
          && ['para_enviar', 'con_faltante'].includes(p.situacion)
          && new Date(p.despacharAntesDe).getTime() < Date.now(),
        ),
        /*
         * Cuántos minutos faltan (o sobran, en negativo). La pantalla decide
         * cómo decirlo —"en 40 min", "vencido hace 2 h"— sin volver a parsear
         * la fecha ni discrepar con este cálculo.
         */
        minutosParaElCorte: p.despacharAntesDe
          ? Math.round((new Date(p.despacharAntesDe).getTime() - Date.now()) / 60000)
          : null,
        /*
         * Viene arrastrado de un día anterior.
         *
         * No es lo mismo que `atrasado`: una plataforma que no manda hora de
         * corte deja pedidos sin reloj, así que uno de hace tres días no está
         * "atrasado" —nunca tuvo hora— pero tampoco es de hoy. Sin decirlo, en
         * la lista se mezcla con los del día y parece que entró recién.
         */
        // Contra el día que se mira, no contra el inicio del alcance: con 30
        // días de registro, "anterior a hoy" sigue siendo anterior a HOY.
        deDiasAnteriores: new Date(p.despacharAntesDe || p.recibidoEn).getTime() < dia.getTime(),
        /*
         * Mercado Libre ya la dio por despachada, pero acá todavía no salió.
         *
         * En Flex, ML pone el envío en `shipped` apenas se imprime la etiqueta:
         * la mercadería puede seguir en el estante. Sigue estando "para
         * enviar" —hay que bajarla, ponerla en la caja y descontar el stock—
         * pero quien la mira tiene que saber que del lado de ML el reloj ya
         * corrió, porque el comprador ya recibió el aviso de que salió.
         */
        mlYaDespacho: p.estadoEnvioMl === 'shipped' && p.estadoEnvio !== 'despachado',
        comprador: p.comprador,
        recibidoEn: p.recibidoEn,
        // Las ventas que van en esta caja. Casi siempre una; cuando son varias,
        // hay que verlo: es lo que explica por qué el bulto lleva de todo.
        ventas: [],
        // Sobre cuál se acciona. Despachar una despacha la caja entera: ver
        // `despachar`.
        id: p.id,
        items: [],
        motivo: null,
      };
      porClave.set(p.claveEnvio, nuevo);
      paquetes.push(nuevo);
    }
    const caja = porClave.get(p.claveEnvio);
    caja.ventas.push({ id: p.id, pedidoExterno: p.pedidoExterno, estado: p.estado });
    caja.items.push(...p.items);
    if (p.motivo) caja.motivo = [caja.motivo, p.motivo].filter(Boolean).join(' ');
    /*
     * El estado de la caja es el del peor de sus ventas: si una tiene faltante,
     * la caja no se puede despachar entera y eso es lo que hay que ver.
     */
    if (p.situacion === 'con_faltante') caja.situacion = 'con_faltante';
  }

  /*
   * Quién despachó cada paquete, para el historial de la sección 3.
   *
   * Se resuelve en una sola consulta y no una por paquete: son los mismos
   * pocos empleados de siempre despachando, no uno distinto por caja.
   */
  const idsEmpleados = [...new Set(paquetes.map((p) => p.despachadoPorEmployeeId).filter(Boolean))];
  const empleados = idsEmpleados.length
    ? await Employee.findAll({ where: { id: idsEmpleados }, attributes: ['id', 'nombre', 'apellido'] })
    : [];
  const nombreEmpleado = new Map(
    empleados.map((e) => [e.id, `${e.nombre} ${e.apellido}`.trim()]),
  );
  for (const p of paquetes) {
    p.despachadoPor = p.despachadoPorEmployeeId
      ? (nombreEmpleado.get(p.despachadoPorEmployeeId) || null) : null;
    delete p.despachadoPorEmployeeId;
  }

  /*
   * ── El consolidado ───────────────────────────────────────────
   *
   * La misma mercadería agrupada por SKU y local: un recorrido, no uno por
   * pedido. Es la lista con la que se camina el depósito.
   */
  const clave = (locId, sku) => `${locId || 0}::${sku}`;
  const acumulado = new Map();

  /*
   * El recorrido se hace sobre MERCADERÍA, no sobre líneas de pedido.
   *
   * Un pack se pide como uno y se busca como tres: si el consolidado dijera
   * "1 pack", el pickeador saldría a buscar un artículo que no está en ninguna
   * percha. Por eso cada pack se abre en lo que lleva adentro, y sus unidades
   * se suman con las de las remeras sueltas del mismo SKU que pidieron otros
   * pedidos — que es justamente el punto de consolidar: se baja todo junto una
   * sola vez.
   */
  const sumar = (linea, unidades) => {
    const k = clave(linea.locationId, linea.sku);
    if (!acumulado.has(k)) {
      acumulado.set(k, {
        sku: linea.sku,
        titulo: linea.titulo,
        modelo: linea.modelo || null,
        variante: linea.variante,
        // Los atributos con su nombre: ver `atributos` más arriba.
        variante1Nombre: linea.variante1Nombre || null,
        variante1Valor: linea.variante1Valor || null,
        variante2Nombre: linea.variante2Nombre || null,
        variante2Valor: linea.variante2Valor || null,
        codigoBarras: linea.codigoBarras,
        locationId: linea.locationId,
        local: linea.local,
        unidades: 0,
        // En cuántos paquetes distintos aparece: dice si conviene contar de
        // una y repartir, o buscarlo de a uno.
        enPaquetes: 0,
        sinResolver: linea.sinResolver,
        // El SKU existe pero la línea no apartó nada: hay que reprocesar el
        // pedido antes de despachar, o el stock no va a bajar.
        sinApartar: linea.sinApartar || false,
        // De qué packs viene, para que el que baja 9 remeras entienda por qué
        // son nueve cuando ningún pedido pidió nueve.
        deLosPacks: linea.deLosPacks || null,
      });
    }
    const acc = acumulado.get(k);
    acc.unidades += unidades;
    acc.enPaquetes += 1;
    if (linea.deLosPacks) {
      acc.deLosPacks = [...new Set([...(acc.deLosPacks || []), ...linea.deLosPacks])];
    }
  };

  for (const p of paquetes) {
    if (p.estadoEnvio === 'despachado') continue;   // ya salió: no hay que buscarlo
    for (const i of p.items) {
      if (locationId && i.locationId !== Number(locationId)) continue;

      if (i.esPack && i.componentes?.length) {
        for (const c of i.componentes) {
          sumar({
            sku: c.sku, titulo: c.titulo, modelo: c.modelo, variante: c.variante,
            variante1Nombre: c.variante1Nombre, variante1Valor: c.variante1Valor,
            variante2Nombre: c.variante2Nombre, variante2Valor: c.variante2Valor,
            codigoBarras: c.codigoBarras, locationId: i.locationId, local: i.local,
            sinResolver: false, sinApartar: i.sinApartar, deLosPacks: [i.sku],
          }, c.cantidad);
        }
        continue;
      }

      sumar(i, i.cantidad);
    }
  }

  const consolidado = [...acumulado.values()].sort((a, b) => (
    (a.local || '').localeCompare(b.local || '')
    || (a.titulo || a.sku).localeCompare(b.titulo || b.sku)
    || (a.variante || '').localeCompare(b.variante || '')
  ));

  return {
    fecha: desde,
    hasta,
    dias,
    diasAtras: atras,
    filtro: cual,
    // Cuántos hay en cada estado, para poder numerar las pestañas.
    porEstado,
    // `pedidos` sigue nombrando la lista principal por compatibilidad, pero cada
    // entrada es un PAQUETE: puede llevar más de una venta adentro.
    pedidos: paquetes,
    paquetes,
    consolidado,
    resumen: {
      paquetes: paquetes.length,
      // Cuántas ventas hay en total: con envíos que juntan varias, no es lo
      // mismo que la cantidad de cajas, y las dos cosas se miran.
      ventas: paquetes.reduce((n, p) => n + p.ventas.length, 0),
      pendientes: paquetes.filter((p) => p.estadoEnvio === 'pendiente').length,
      despachados: paquetes.filter((p) => p.estadoEnvio === 'despachado').length,
      conFaltante: paquetes.filter((p) => p.situacion === 'con_faltante').length,
      unidades: consolidado.reduce((s, l) => s + l.unidades, 0),
      referencias: consolidado.length,
      flex: paquetes.filter((p) => p.envioTipo === 'flex').length,
      /*
       * Cuántos ya se pasaron de la hora de corte y siguen sin salir.
       *
       * Va en el resumen y no sólo en cada tarjeta porque es el número que
       * decide cómo se trabaja la jornada: con tres atrasados se empieza por
       * ésos, y eso hay que verlo al abrir la pantalla, no scrolleando.
       */
      atrasados: paquetes.filter((p) => p.atrasado).length,
    },
  };
}

const vacio = () => ({
  paquetes: 0, ventas: 0, pendientes: 0, despachados: 0, conFaltante: 0,
  unidades: 0, referencias: 0, flex: 0,
});

/**
 * El paquete salió: la reserva se convierte en egreso.
 *
 * Es el único lugar donde la mercadería de un pedido online baja del estante.
 * Todo en una transacción: o sale entero o no sale, porque medio paquete
 * despachado deja al depósito descuadrado y al comprador esperando algo que
 * nadie sabe si salió.
 */
/**
 * Despacha varios paquetes de una.
 *
 * Es el pedido más repetido del depósito: con quince cajas armadas, tocar
 * quince botones y esperar quince respuestas es la mitad del tiempo de cerrar
 * la jornada.
 *
 * Cada paquete va en SU PROPIA transacción, no todos en una sola. Parece menos
 * prolijo y es lo correcto: si el paquete doce falla porque alguien le ajustó
 * el stock por otro lado, con una transacción común se caen los once que ya
 * habían salido bien y la persona no sabe cuáles rehacer. Así, once salieron,
 * uno falla, y el resultado dice exactamente cuál y por qué.
 *
 * @returns {Promise<{despachados:Array, fallaron:Array, unidades:number}>}
 */
async function despacharVarios({ pedidoIds, businessId, employeeId = null }) {
  const ids = [...new Set((pedidoIds || []).map(Number).filter(Number.isFinite))];
  if (!ids.length) throw error('No elegiste ningún envío para despachar.', 400);
  if (ids.length > 100) throw error('Son demasiados envíos de una: elegí hasta 100.', 400);

  const despachados = [];
  const fallaron = [];
  const ajustes = [];
  let unidades = 0;

  for (const pedidoId of ids) {
    try {
      const r = await despachar({ pedidoId, businessId, employeeId, completar: true });
      unidades += r.movidas || 0;
      ajustes.push(...(r.ajustes || []).map((a) => ({ ...a, pedido: r.pedido?.pedidoExterno })));
      despachados.push({
        pedidoId,
        repetido: Boolean(r.repetido),
        unidades: r.movidas || 0,
        ventas: r.ventas || 1,
      });
    } catch (e) {
      fallaron.push({ pedidoId, motivo: e.message, codigo: e.codigo || null });
    }
  }

  return { despachados, fallaron, unidades, ajustes };
}

/**
 * Deja stock y reserva suficientes para despachar las líneas del paquete.
 *
 * Por cada variante y local suma lo que se pide, y da de alta lo que falta de
 * stock (ingreso con motivo) y de reserva. Después el consumo normal las baja.
 * La cantidad sale de las líneas del pedido y de la fila trabajada, nunca del
 * navegador.
 *
 * @returns {Promise<Array<{sku, variante, local, pide, habia, reservado, altaStock, altaReserva}>>}
 */
async function completarFaltantes({ items, paquetesQueSonPack, pedido, businessId, employeeId, t }) {
  const grupos = new Map();
  for (const i of items) {
    if (!i.productVariantId || paquetesQueSonPack.has(i.productVariantId)) continue;
    for (const p of partesDeItem(i)) {
      const clave = `${i.productVariantId}|${p.locationId}`;
      const g = grupos.get(clave) || { variantId: i.productVariantId, locationId: p.locationId, sku: i.sku, n: 0 };
      g.n += p.unidades;
      grupos.set(clave, g);
    }
  }

  const ajustes = [];
  for (const g of grupos.values()) {
    const fila = await VariantStock.findOne({
      where: { productVariantId: g.variantId, locationId: g.locationId },
      transaction: t, lock: t.LOCK.UPDATE,
    });
    const stock = Number(fila?.stock) || 0;
    const reservado = Number(fila?.reservado) || 0;
    const altaStock = Math.max(0, g.n - stock);
    const altaReserva = Math.max(0, g.n - reservado);
    if (!altaStock && !altaReserva) continue;

    if (altaStock) {
      await stockService.moverLote({
        businessId, locationId: g.locationId, tipo: 'ingreso', employeeId, transaction: t,
        lineas: [{
          variantId: g.variantId,
          delta: altaStock,
          motivo: `Alta confirmada al despachar ${pedido.plataforma} ${pedido.pedidoExterno}: `
            + `había ${stock} y se despacharon ${g.n}`,
        }],
      });
    }
    if (altaReserva && !await stockService.reservar(g.variantId, g.locationId, businessId, altaReserva, t)) {
      throw error(`No se pudo apartar ${g.sku} para despacharlo.`, 409, { codigo: 'RESERVA_PERDIDA', sku: g.sku });
    }

    const [v, local] = await Promise.all([
      ProductVariant.findByPk(g.variantId, { attributes: ['sku', 'variante1Valor', 'variante2Valor'], transaction: t }),
      BusinessLocation.findByPk(g.locationId, { attributes: ['nombre'], transaction: t }),
    ]);
    ajustes.push({
      sku: g.sku,
      variante: [v?.variante1Valor, v?.variante2Valor].filter(Boolean).join(' · ') || null,
      local: local?.nombre || null,
      pide: g.n, habia: stock, reservado, altaStock, altaReserva,
    });
  }
  return ajustes;
}

async function despachar({ pedidoId, businessId, employeeId = null, completar = false }) {
  const t = await db.transaction();
  try {
    const pedido = await PedidoPlataforma.findOne({
      where: { id: pedidoId, businessId }, transaction: t, lock: t.LOCK.UPDATE,
    });
    if (!pedido) { await t.rollback(); throw error('Ese envío no existe.', 404); }
    if (!DESPACHABLES.includes(pedido.estado)) {
      await t.rollback();
      throw error(`Este pedido está ${pedido.estado} y no hay nada que despachar.`, 409);
    }
    /*
     * La puerta del pago va ACÁ, no en el filtro de la lista.
     *
     * Las rutas de despachar toman el id del cuerpo y nunca pasan por `delDia`:
     * sacar el pedido de la lista es una comodidad para el depósito, no una
     * garantía. Alguien con el id —un reintento viejo, un link guardado, la
     * pantalla abierta de antes— despacharía mercadería impaga.
     */
    if (esperandoPago(pedido)) {
      await t.rollback();
      throw Object.assign(
        new Error(`Este pedido todavía no está pagado${pedido.pagoDetalle ? ` (${pedido.pagoDetalle})` : ''} y no se puede despachar.`),
        { status: 409, codigo: 'SIN_PAGAR', detalles: { codigo: 'SIN_PAGAR' } },
      );
    }
    if (pedido.estadoEnvio === 'despachado') {
      /*
       * Idempotente a propósito. El botón se toca dos veces, la conexión del
       * depósito se corta y se reintenta: descontar de nuevo sería sacar del
       * estante mercadería que ya salió.
       */
      await t.rollback();
      return { pedido, repetido: true, movidas: 0 };
    }

    /*
     * ── Se despacha la CAJA, no la venta ────────────────────────
     *
     * Mercado Libre junta varias ventas del mismo comprador en un solo envío.
     * La caja sale una vez: despachar sólo una de sus ventas dejaría a las
     * otras con la mercadería apartada para siempre, esperando un despacho que
     * ya ocurrió y que nadie va a repetir.
     *
     * Por eso se buscan todas las ventas del mismo número de envío y salen
     * juntas, en la misma transacción. Sin número de envío, la venta es su
     * propia caja y esto se reduce al caso de siempre.
     */
    const delMismoEnvio = pedido.envioId
      ? await PedidoPlataforma.findAll({
        where: {
          businessId,
          plataforma: pedido.plataforma,
          envioId: pedido.envioId,
          estado: { [Op.in]: DESPACHABLES },
        },
        transaction: t, lock: t.LOCK.UPDATE,
      })
      : [pedido];

    const aDespachar = delMismoEnvio.filter((p) => p.estadoEnvio !== 'despachado');

    const items = await PedidoPlataformaItem.findAll({
      where: { pedidoId: aDespachar.map((p) => p.id) }, transaction: t,
    });

    // Cuáles de estas líneas son packs, en una consulta y no una por línea.
    const variantes = await ProductVariant.findAll({
      where: { id: items.map((i) => i.productVariantId).filter(Boolean) },
      attributes: ['id', 'esPack'],
      transaction: t,
    });
    const paquetesQueSonPack = new Set(variantes.filter((v) => v.esPack).map((v) => v.id));
    // La composición de todos los packs de esta caja, para poder contar prendas.
    const componentesPorPack = paquetesQueSonPack.size
      ? await packService.componentesDe([...paquetesQueSonPack], t)
      : new Map();

    /*
     * ── Antes de mover nada: ¿alguna línea existe pero no apartó? ────
     *
     * Una línea sin variante se saltea más abajo, y eso está bien cuando el SKU
     * de verdad no existe: no hay nada que descontar. Pero cuando el SKU SÍ
     * está en Stocker —el pack se armó después de que entrara el pedido— ese
     * salteo es el peor resultado posible: el paquete se marca despachado, sale
     * por la puerta, y el inventario no baja una sola prenda.
     *
     * Pasó en producción con un pack de Mercado Libre. Así que se corta acá y
     * se dice qué hacer, en vez de dejar que salga en silencio.
     */
    const sinVariante = items.filter((i) => !i.productVariantId && i.sku);
    if (sinVariante.length) {
      const existen = await ProductVariant.findAll({
        where: { businessId, sku: [...new Set(sinVariante.map((i) => i.sku))] },
        attributes: ['sku'],
        transaction: t,
      });
      if (existen.length) {
        await t.rollback();
        throw error(
          `${existen.map((v) => v.sku).join(', ')} ya está en Stocker, pero esta venta entró `
          + 'antes de que estuviera cargado, así que no apartó mercadería. '
          + 'Reprocesá el pedido para que aparte el stock y volvé a despachar: '
          + 'si lo despachás así, el paquete sale y el inventario no baja.',
          409,
          { codigo: 'SIN_APARTAR', skus: existen.map((v) => v.sku) },
        );
      }
    }

    /*
     * Despachar es la palabra de quien ya miró el estante: si el sistema cree
     * que falta algo, el sistema está mal. Se da de alta la diferencia (con el
     * motivo en el libro) y se aparta, para que el egreso de abajo deje todo en
     * cero. Los packs no entran: sus prendas se cuentan aparte y siguen fallando.
     */
    // Sólo si una persona tocó el botón: el despacho automático de ML sigue frenando ante un faltante.
    const ajustes = completar
      ? await completarFaltantes({ items, paquetesQueSonPack, pedido, businessId, employeeId, t })
      : [];

    let movidas = 0;
    for (const i of items) {
      // Las líneas sin variante nunca apartaron nada, y acabamos de comprobar
      // que su SKU tampoco existe: no hay reserva que consumir ni stock que
      // mover.
      if (!i.productVariantId) continue;

      /*
       * Por parte del reparto, no por ítem. Si la reserva se partió entre
       * locales —2 en Palermo, 1 en Belgrano— hay que consumir 2 de uno y 1 del
       * otro. Consumir las 3 del primero fallaba con "la reserva ya no está"
       * aunque la mercadería estuviera apartada, sólo que en dos lugares.
       */
      const partes = partesDeItem(i);
      if (!partes.length) continue;

      /*
       * Una sola llamada baja el stock, suelta la reserva y deja el renglón en
       * el libro. Separarlo en dos —descontar acá y registrar allá— es lo que
       * permite que un `return` temprano mueva mercadería sin rastro.
       */
      /*
       * Un pack no baja del estante: bajan las prendas que lleva adentro. El
       * movimiento queda por componente y no por pack, porque el libro tiene
       * que hablar de mercadería que se puede contar: "salieron 3 remeras
       * negras M" se cuenta en el estante, "salió 1 pack" no se cuenta en
       * ningún lado.
       */
      const esPack = paquetesQueSonPack.has(i.productVariantId);
      const motivo = `Despacho ${pedido.plataforma} ${pedido.pedidoExterno}`
        + (esPack ? ` (pack ${i.sku})` : '');

      for (const parte of partes) {
        const pudo = esPack
          ? await packService.consumirPack(
            i.productVariantId, parte.locationId, businessId, parte.unidades, t,
            { motivo, employeeId },
          )
          : await stockService.consumirReserva(
            i.productVariantId, parte.locationId, businessId, parte.unidades, t,
            { motivo, employeeId },
          );
        if (!pudo) {
          await t.rollback();
          throw error(
            `No se pudo despachar ${i.sku}: la reserva ya no está. `
            + 'Puede que el pedido se haya cancelado o que alguien ajustara el stock.',
            409,
            /*
             * Plano y adentro de `detalles`: el manejador de errores arma el
             * cuerpo de la respuesta desde `detalles` —es lo que llega a la
             * pantalla—, pero varios lugares del servidor leen `error.codigo`
             * directo. Mandando uno solo, la pantalla recibe un 409 sin saber
             * cuál es y muestra el cartel genérico.
             */
            {
              codigo: 'RESERVA_PERDIDA',
              sku: i.sku,
              detalles: { codigo: 'RESERVA_PERDIDA', sku: i.sku },
            },
          );
        }
      }

      /*
       * Se cuenta lo que salió del estante, no las líneas del pedido. Dos packs
       * de tres remeras son seis prendas: decir "salieron 2 unidades" al que
       * acaba de bajar seis es contarle otra cosa de la que hizo.
       */
      movidas += esPack
        ? (componentesPorPack.get(i.productVariantId) || [])
          .reduce((n, c) => n + c.cantidad * i.cantidad, 0)
        : i.cantidad;
    }

    for (const p of aDespachar) {
      await p.update({
        estadoEnvio: 'despachado',
        // La novedad, para que la plataforma pueda avisarle al cliente.
        novedadEn: new Date(),
        despachadoEn: new Date(),
        despachadoPorEmployeeId: employeeId,
      }, { transaction: t });
    }

    await t.commit();
    log.info('envios', 'paquete despachado', {
      pedido: pedido.id, plataforma: pedido.plataforma,
      ventas: aDespachar.length, unidades: movidas,
    });
    return { pedido, repetido: false, movidas, ventas: aDespachar.length, ajustes };
  } catch (e) {
    await t.rollback().catch(() => {});
    throw e;
  }
}

/**
 * El pickeador no encontró la mercadería.
 *
 * NO toca el stock, y es deliberado: el egreso nunca ocurrió, así que el
 * estante sigue diciendo la verdad. Lo que hay es una diferencia entre lo que
 * el sistema cree que hay y lo que se encontró, y eso se resuelve con un
 * recuento, no desde la pantalla de picking.
 *
 * La reserva tampoco se suelta. Soltarla dejaría la unidad disponible para
 * venderse otra vez, cuando lo que se sabe es justamente que no está.
 */
async function marcarFaltante({ pedidoId, businessId, nota = null, employeeId = null }) {
  const pedido = await PedidoPlataforma.findOne({ where: { id: pedidoId, businessId } });
  if (!pedido) throw error('Ese envío no existe.', 404);
  if (pedido.estadoEnvio === 'despachado') {
    throw error('Este paquete ya se despachó: no se puede marcar como faltante.', 409);
  }

  const texto = String(nota || '').trim().slice(0, 400);
  await pedido.update({
    estadoEnvio: 'con_faltante',
    /*
     * También acá, y es el que más fácil se olvida: un faltante no tiene fecha
     * propia, así que sin esta marca el único cambio que la plataforma necesita
     * para avisarle al cliente que su pedido no salió quedaría invisible.
     */
    novedadEn: new Date(),
    motivo: [pedido.motivo, texto ? `Faltante en depósito: ${texto}` : 'Faltante en depósito.']
      .filter(Boolean).join(' ').slice(0, 500),
  });

  log.warn('envios', 'faltante marcado en el depósito', {
    pedido: pedido.id, plataforma: pedido.plataforma, empleado: employeeId,
  });
  return pedido;
}

module.exports = {
  delDia, despachar, despacharVarios, marcarFaltante, ESTADOS, DESPACHABLES, limitesDelDia,
};
