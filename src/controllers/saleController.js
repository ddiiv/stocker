const path = require('path');
const crypto = require('crypto');
const { Op } = require('sequelize');
const { isoArgentina } = require('../utils/fechaFiscal');
const sequelize = require('../config/database');
const { Sale, SaleItem, SaleCambio, SalePayment, PaymentMethod, ProductVariant, Product, Employee, BusinessLocation, Business, BusinessCuit, Client, Invoice, CashShift } = require('../models');
const { citar } = require('../utils/sqlHelpers');
const { nextSaleNumber, crearConNumero, choqueDeClaveOperacion } = require('../services/invoiceNumberService');
const { calcularPagos } = require('../services/paymentService');
const { cargarVenta, registrarMovimiento, redondear } = require('../services/creditService');
const {
  descontarStockVenta, devolverStockVenta, reservarStockVenta, liberarReservaVenta, trabarVariantes, trabarVenta, requerimientos, salidasDeVenta,
} = require('../services/saleStockService');
const { turnoAbierto } = require('../services/cashService');
const { esAdministradorTotal } = require('../middleware/auth');
const { alcanza: alcanzaNivel } = require('../config/permisos');
const stockService = require('../services/stockService');
const { precioDeVenta } = require('../services/precioService');
const reglaMayorista = require('../services/reglaMayoristaService');
const precioService = require('../services/precioService');
const { generateSalePdf, generateSaleTicketPdf } = require('../services/pdfService');
const fse = require('fs-extra');
const { sendSaleReceiptToCustomer } = require('../services/emailService');
const { sendSaleWhatsapp } = require('../services/whatsappService');
const { log, sinDatos } = require('../utils/logger');

/*
 * Le manda al CLIENTE su comprobante (mail con el PDF y WhatsApp), sin bloquear
 * la venta.
 *
 * Al negocio no se le avisa nada: la venta ya está registrada en Stocker y se
 * ve ahí. Antes salían un mail y un WhatsApp al dueño por CADA venta; un local
 * con doscientas ventas por día recibía cuatrocientos mensajes, y cada uno es
 * un envío que cuesta (el mail tiene cupo diario y el WhatsApp de Meta se
 * cobra). Lo decidió el dueño de Stocker. La copia de cada FACTURA al mail
 * del negocio sigue saliendo (ver invoiceController): es su comprobante fiscal.
 */
async function notifySaleAsync(saleId, businessId) {
  try {
    const sale = await Sale.findByPk(saleId, {
      include: [
        { model: SaleItem, as: 'items', separate: true, order: [['id', 'ASC']] },
        { association: 'cliente' },
        // Los pagos, porque el PDF imprime a qué CUIT entró cada cobro que no
        // fue al cajón. Sin esto el que recibe el mail no ve el destinatario.
        { association: 'pagos', separate: true, order: [['id', 'ASC']] },
      ],
    });
    // Una venta en espera todavía no es una venta: se avisa recién al cobrarla.
    if (!sale || sale.tipo === 'cotizacion' || sale.enEspera) return;

    const business = await Business.findByPk(businessId);
    const emisor   = await BusinessCuit.findOne({ where: { businessId, esPrincipal: true } })
                  || await BusinessCuit.findOne({ where: { businessId } });

    // El PDF sólo existe para adjuntarse al mail del cliente: sin mail, no se arma.
    const pdfPath = !sale.cliente?.email ? null : await generateSalePdf(sale.toJSON(), sale.items.map((i) => i.toJSON()), business.toJSON(), {
      cliente: sale.cliente?.toJSON() || null,
      emisor:  emisor?.toJSON()       || null,
    }).catch((err) => { log.error('venta', 'no se pudo generar el PDF', { motivo: sinDatos(err.message, 160) }); return null; });

    const absPdf = pdfPath ? path.resolve(pdfPath) : null;

    /*
     * El PDF se borra cuando terminaron de salir los mails.
     *
     * Existe sólo para adjuntarse: los endpoints que entregan comprobantes lo
     * regeneran desde la base, así que el archivo no se vuelve a leer nunca.
     * Dejándolo, el contenedor junta un PDF por venta hasta el próximo deploy
     * —en Railway el disco es efímero y se borra ahí, pero mientras tanto ocupa
     * y no sirve para nada.
     *
     * Se cuentan los envíos y se borra al terminar el último: borrarlo antes
     * dejaría a nodemailer sin el adjunto a mitad de camino.
     */
    let pendientes = 0;
    const limpiar = async () => {
      if (--pendientes > 0 || !absPdf) return;
      await fse.remove(absPdf).catch(() => {});
    };

    // Mail al cliente si tiene email
    if (sale.cliente?.email) {
      pendientes++;
      sendSaleReceiptToCustomer({
        to: sale.cliente.email,
        cliente: sale.cliente.toJSON(),
        sale: sale.toJSON(),
        items: sale.items.map((i) => i.toJSON()),
        business: business.toJSON(),
        emisor: emisor?.toJSON() || null,
        pdfPath: absPdf,
      })
        .catch((err) => log.error('venta', 'no se pudo avisar al cliente por email', { motivo: sinDatos(err.message, 160) }))
        .finally(limpiar);
    }
    // Nadie va a adjuntarlo: se borra ya.
    if (absPdf && pendientes === 0) await fse.remove(absPdf).catch(() => {});
    // WhatsApp al cliente (prefiere whatsapp, cae en telefono)
    const wpTo = sale.cliente?.whatsapp || sale.cliente?.telefono;
    if (wpTo) {
      sendSaleWhatsapp({
        telefono: wpTo,
        cliente:  sale.cliente?.toJSON() || null,
        sale:     sale.toJSON(),
        business: business.toJSON(),
        emisor:   emisor?.toJSON() || null,
      }).catch((err) => log.error('venta', 'no se pudo avisar al cliente por WhatsApp', { motivo: sinDatos(err.message, 160) }));
    }

  } catch (err) {
    log.error('venta', 'falló el aviso de la venta', { motivo: sinDatos(err.message, 160) });
  }
}

/*
 * Precio según mayorista (>= 3 prendas totales en la venta).
 *
 * La variante puede tener precio propio —un talle grande que sale más caro— y
 * en ese caso manda sobre el del producto. Lo resuelve precioService, que es el
 * único lugar donde vive esa regla.
 */
function calcPrecio(variant, esMayorista) {
  return precioDeVenta(variant, esMayorista);
}

/*
 * Filtro por medio de pago.
 *
 * Devuelve la condición SQL, o null si no hay filtro. Tres formas:
 *
 *   <id>        → cobrada SÓLO con ese medio. Una venta mitad efectivo mitad
 *                 transferencia no aparece en "efectivo": no fue una venta en
 *                 efectivo, fue una venta combinada.
 *   combinado   → dos o más medios, cualquiera sea la combinación. Una opción y
 *                 no una por cada par posible, que serían decenas.
 *   fiado       → sin medio todavía: se cobra después.
 *
 * Se escribe a mano con subconsultas en vez de un include con GROUP BY porque
 * agrupar rompe la paginación: el count de findAndCountAll pasa a contar filas
 * de pagos en lugar de ventas.
 */
async function condicionMedioPago(valor, businessId) {
  if (!valor) return null;

  const sp        = citar('sale_payments');
  const saleId    = citar('saleId');
  const metodoId  = citar('paymentMethodId');
  // El alias que Sequelize le da a la tabla principal en el SELECT.
  const venta     = `${citar('Sale')}.${citar('id')}`;
  const cuantos   = `(SELECT COUNT(*) FROM ${sp} WHERE ${sp}.${saleId} = ${venta})`;

  if (valor === 'combinado') {
    return sequelize.literal(`${cuantos} >= 2`);
  }

  if (valor === 'fiado') {
    // No es un medio de pago sino una condición de la venta, pero en la
    // pantalla convive con los medios: es una respuesta más a "cómo se pagó".
    return { condicionPago: 'cuenta_corriente' };
  }

  const id = Number(valor);
  if (!Number.isInteger(id)) return null;

  /*
   * Las ventas anteriores al detalle de pagos no tienen filas en sale_payments:
   * sólo el texto en `medioPago`. Se las incluye comparando por nombre, si no el
   * filtro daría por inexistente todo el historial previo.
   */
  const metodo = await PaymentMethod.findOne({ where: { id, businessId }, attributes: ['nombre'] });
  const porNombre = metodo?.nombre
    ? ` OR (${cuantos} = 0 AND ${citar('Sale')}.${citar('medioPago')} = ${sequelize.escape(metodo.nombre)})`
    : '';

  return sequelize.literal(
    `((${cuantos} = 1 AND EXISTS (SELECT 1 FROM ${sp} ` +
    `WHERE ${sp}.${saleId} = ${venta} AND ${sp}.${metodoId} = ${id}))${porNombre})`
  );
}

/*
 * ── Editar una venta: qué se puede y qué no ──────────────────────
 *
 * Una venta pendiente (en espera o vieja) siempre se puede editar. Una cobrada
 * sólo mientras su plata siga en una caja abierta y sin comprobante fiscal:
 * cambiarla después descuadraría un arqueo ya cerrado o dejaría una factura
 * de ARCA que no dice lo que la venta dice.
 *
 * El contexto se trae en LOTE —facturas y turnos de toda la página— para no
 * hacer una consulta por fila del listado.
 */
async function contextoEditabilidad(ventas, auth, t = null, { trabarTurnos = false } = {}) {
  const opt = t ? { transaction: t } : {};
  const ids = ventas.map((v) => v.id);
  const facturas = ids.length
    ? await Invoice.findAll({
      where: { saleId: ids, businessId: auth.businessId, clase: 'factura' },
      attributes: ['saleId', 'numero'], ...opt,
    })
    : [];

  const cobradores = [...new Set(ventas
    .filter((v) => v.estado === 'pagado' && v.cobradoPorEmployeeId)
    .map((v) => v.cobradoPorEmployeeId))];
  const turnos = cobradores.length
    ? await CashShift.findAll({
      where: { businessId: auth.businessId, employeeId: cobradores, estado: 'abierto' },
      order: [['abiertoEn', 'DESC']],
      // SHARE y no UPDATE: entre ventas no se frenan, y el cierre (UPDATE) espera a las que están en curso.
      ...opt, ...(t && trabarTurnos ? { lock: t.LOCK.SHARE } : {}),
    })
    : [];
  const turnoDe = new Map();
  for (const tu of turnos) if (!turnoDe.has(tu.employeeId)) turnoDe.set(tu.employeeId, tu);

  const empleado = auth.employeeId
    ? await Employee.findOne({
      where: { id: auth.employeeId, businessId: auth.businessId }, attributes: ['id', 'locationId'], ...opt,
    })
    : null;

  return {
    facturaDe: new Map(facturas.map((f) => [f.saleId, f.numero])),
    turnoDe,
    esEmpleado: Boolean(auth.employeeId),
    localDelEmpleado: empleado?.locationId || null,
  };
}

/** Por qué una venta NO se puede editar, o null si se puede. Pura: sólo mira el contexto. */
function motivoNoEditable(venta, ctx) {
  if (venta.tipo === 'cotizacion') return 'cotizacion';
  if (venta.estado === 'cancelado') return 'cancelada';
  if (venta.condicionPago === 'cuenta_corriente') return 'fiada';
  // Un empleado sólo toca ventas de SU local; sin local no hay de dónde recalcular.
  if (!venta.locationId || (ctx.esEmpleado && ctx.localDelEmpleado !== venta.locationId)) return 'otro local';
  if (venta.estado !== 'pagado') return null;
  if (ctx.facturaDe.has(venta.id)) return 'facturada';
  if (venta.cobradoPorEmployeeId) {
    const turno = ctx.turnoDe.get(venta.cobradoPorEmployeeId);
    if (!turno || !venta.cobradoEn || new Date(venta.cobradoEn) < new Date(turno.abiertoEn)) return 'caja cerrada';
  }
  return null;
}

/** Los tres campos que el detalle y el listado agregan a cada venta. */
function camposEditables(venta, ctx) {
  const motivo = motivoNoEditable(venta, ctx);
  return {
    editable: !motivo,
    motivoNoEditable: motivo,
    // Lo que la pantalla devuelve al editar: si cambió mientras tanto, 409.
    version: venta.updatedAt ? new Date(venta.updatedAt).toISOString() : null,
  };
}

/** El error de una venta que no se puede editar, con el motivo para la pantalla. */
function errorNoEditable(motivo, venta, ctx) {
  const mensajes = {
    cotizacion: 'Las cotizaciones ya no se usan y no se editan.',
    cancelada: 'Esta venta está anulada: no se puede editar.',
    fiada: 'Una venta fiada no se edita: anulala y hacela de nuevo.',
    'otro local': 'Esta venta es de otro local: sólo se edita desde el local que la hizo.',
    facturada: `Esta venta ya tiene la factura ${ctx.facturaDe.get(venta.id)}: anulala con una nota de crédito y hacela de nuevo.`,
    'caja cerrada': 'La caja en la que se cobró esta venta ya se cerró: no se puede modificar.',
  };
  const status = motivo === 'otro local' ? 403 : motivo === 'cotizacion' ? 400 : 409;
  return Object.assign(new Error(mensajes[motivo]), {
    status, detalles: { codigo: 'VENTA_NO_EDITABLE', motivo },
  });
}

/*
 * Cambiar SOLO el cliente de una venta: se permite aunque la caja ya esté cerrada, porque
 * en el mostrador no se carga al vender y no toca plata, stock ni arqueo. Por eso no mira caja
 * ni turno. Sí se rechaza donde cambiar de cliente mueve algo: la fiada (la deuda es de ese
 * cliente) y la facturada (el comprobante lleva sus datos; se corrige con nota de crédito).
 */
function motivoClienteNoEditable(venta, ctx) {
  if (venta.tipo === 'cotizacion') return 'cotizacion';
  if (venta.estado === 'cancelado') return 'cancelada';
  if (venta.condicionPago === 'cuenta_corriente') return 'fiada';
  // Igual que exigirMismoLocal: una venta vieja sin local no se bloquea.
  if (ctx.esEmpleado && venta.locationId && ctx.localDelEmpleado !== venta.locationId) return 'otro local';
  if (ctx.facturaDe.has(venta.id)) return 'facturada';
  return null;
}

function errorClienteNoEditable(motivo, venta, ctx) {
  const mensajes = {
    cotizacion: 'Las cotizaciones ya no se usan y no se editan.',
    cancelada: 'Esta venta está anulada: no se puede cambiar el cliente.',
    fiada: 'Esta venta es fiada: la deuda es del cliente que tiene. Anulala y hacela de nuevo.',
    'otro local': 'Esta venta es de otro local: sólo se cambia el cliente desde el local que la hizo.',
    facturada: `Esta venta ya tiene la factura ${ctx.facturaDe.get(venta.id)}: para cambiar el cliente anulala con una nota de crédito y hacela de nuevo.`,
  };
  const status = motivo === 'otro local' ? 403 : motivo === 'cotizacion' ? 400 : 409;
  return Object.assign(new Error(mensajes[motivo]), { status, detalles: { codigo: 'VENTA_NO_EDITABLE', motivo } });
}

/*
 * Cobrar o anular una venta es cosa del local que la hizo, como editarla: la plata
 * entraría a la caja de este empleado y el stock saldría de otro local.
 *
 * No usa `errorNoEditable`: ese arma sus mensajes con el contexto de la edición
 * (`ctx.facturaDe`) y acá no hay. Una venta vieja sin local no se bloquea (a
 * diferencia de editarSale) para no trabar las fiadas de antes; el dueño no tiene local.
 */
async function exigirMismoLocal(sale, auth, t) {
  if (!auth.employeeId || !sale.locationId) return;
  const emp = await Employee.findOne({
    where: { id: auth.employeeId, businessId: auth.businessId }, attributes: ['locationId'], transaction: t,
  });
  if (emp?.locationId !== sale.locationId) {
    throw Object.assign(
      new Error('Esta venta es de otro local: sólo se cobra o se anula desde el local que la hizo.'),
      { status: 403, detalles: { codigo: 'VENTA_NO_EDITABLE', motivo: 'otro local' } },
    );
  }
}

/*
 * La clave de idempotencia que manda el POS (opcional: sin ella todo funciona como
 * siempre, que es lo que hacen el puente mayorista y los scripts). Va en el cuerpo y
 * no en un header porque el puente llama a createSale con un req armado a mano.
 */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function codigoCorto(texto, largo) {
  const h = crypto.createHmac('sha256', String(process.env.JWT_SECRET || 'stocker')).update(texto).digest();
  return Array.from(h.subarray(0, largo), (b) => B32[b % 32]).join('');
}
/*
 * El código público de quien opera: negocio y caja (empleado; el dueño es la caja 0), derivados con un secreto del
 * servidor. No es el id de la base ni se puede adivinar desde él. Toda clave de operación lleva este prefijo, así
 * dos cajas o dos negocios nunca comparten clave aunque generen el mismo azar.
 */
const PREFIJO_CLAVE = /^[A-Z2-7]{5}-[A-Z2-7]{4}-/;
const prefijoClave = (auth) => `${codigoCorto(`neg:${auth.businessId}`, 5)}-${codigoCorto(`caja:${auth.businessId}:${auth.employeeId || 0}`, 4)}`;

function claveDe(body, auth) {
  const clave = body?.claveOperacion;
  if (clave === undefined || clave === null) return null;
  if (typeof clave !== 'string' || !/^[A-Za-z0-9-]{16,64}$/.test(clave)) {
    throw Object.assign(new Error('La clave de operación no es válida: 16 a 64 letras, números o guiones.'), { status: 400 });
  }
  const prefijo = prefijoClave(auth);
  if (PREFIJO_CLAVE.test(clave)) {
    if (!clave.startsWith(`${prefijo}-`)) {
      throw Object.assign(new Error('La clave de operación es de otra caja o de otro negocio.'), { status: 400, detalles: { codigo: 'CLAVE_AJENA' } });
    }
    return clave;
  }
  // Una clave sin código (el POS actual): el servidor se lo pone, para que quede atada a esta caja.
  return `${prefijo}-${clave}`.slice(0, 64);
}

// La venta tal como la devuelve el alta.
/*
 * `separate` en los ítems: con el JOIN, cada fila de ítem repite TODAS las columnas de la venta, y una
 * venta en espera lleva su foto de lo apartado (`reservaStock`, ~150 KB con 10.000 prendas): 10.000 filas
 * × 150 KB eran ~1,5 GB leídos por pedido.
 */
const ventaDeAlta = (id) => Sale.findByPk(id, {
  include: [
    { model: SaleItem, as: 'items', separate: true, order: [['id', 'ASC']] },
    { association: 'cliente' },
    { association: 'empleado', attributes: ['id', 'nombre', 'apellido'] },
  ],
});

// La venta tal como la devuelve el cobro.
const ventaDeCobro = (id) => Sale.findByPk(id, {
  include: [
    { model: SaleItem, as: 'items', separate: true, order: [['id', 'ASC']] },
    { association: 'pagos', separate: true, order: [['id', 'ASC']] },
    { association: 'cliente' },
    { association: 'empleado', attributes: ['id', 'nombre', 'apellido'] },
  ],
});

// La venta con todo lo que muestra el detalle, más lo que dice si se puede editar.
async function detalleDeVenta(where, auth) {
  const sale = await Sale.findOne({
    where,
    include: [
      // `separate`: con dos hasMany en el mismo JOIN salen items × pagos filas (producto cartesiano).
      { model: SaleItem, as: 'items', separate: true, order: [['id', 'ASC']] },
      { association: 'pagos', separate: true, order: [['id', 'ASC']] },
      { association: 'cliente' },
      { association: 'empleado', attributes: ['id', 'nombre', 'apellido'] },
      { association: 'local', attributes: ['id', 'nombre', 'direccion'] },
      { association: 'factura' },
    ],
  });
  if (!sale) return null;
  const ctx = await contextoEditabilidad([sale], auth);
  const motivoCliente = motivoClienteNoEditable(sale, ctx);
  return {
    ...sale.toJSON(), ...camposEditables(sale, ctx),
    clienteEditable: !motivoCliente, motivoClienteNoEditable: motivoCliente,
    cambios: await cambiosDeVenta(sale.id),
  };
}

// El historial de la venta, lo último primero. Consulta aparte: un include sumaría filas a items y pagos.
async function cambiosDeVenta(saleId, t = null) {
  const filas = await SaleCambio.findAll({
    where: { saleId },
    include: [{ association: 'empleado', attributes: ['id', 'nombre', 'apellido'] }],
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    ...(t ? { transaction: t } : {}),
  });
  return filas.map((f) => ({
    ...f.toJSON(), antes: JSON.parse(f.antes), despues: JSON.parse(f.despues),
  }));
}

// GET /api/sales
const getSales = async (req, res, next) => {
  try {
    const { tipo, estado, condicionPago, medioPago, desde, hasta, clientId, enEspera, locationId, page = 1, limit = 30 } = req.query;
    const { Op } = require('sequelize');
    const where = { businessId: req.auth.businessId };
    // Las cotizaciones ya no se usan: no aparecen salvo que se pidan.
    where.tipo = tipo || { [Op.ne]: 'cotizacion' };
    if (enEspera === '1' || enEspera === 'true') where.enEspera = true;
    if (locationId) where.locationId = Number(locationId) || -1;
    if (estado)   where.estado = estado;
    if (clientId) where.clientId = clientId;
    // Permite listar sólo lo fiado sin traerse todas las ventas al frontend.
    if (condicionPago) where.condicionPago = condicionPago;
    if (desde || hasta) {
      where.fecha = {};
      if (desde) where.fecha[Op.gte] = desde;
      if (hasta) where.fecha[Op.lte] = hasta;
    }

    const porMedio = await condicionMedioPago(medioPago, req.auth.businessId);
    if (porMedio) {
      // Un literal no es una clave: va en Op.and para que conviva con el resto.
      if (porMedio.condicionPago) Object.assign(where, porMedio);
      else where[Op.and] = [...(where[Op.and] || []), porMedio];
    }

    const tope = Math.min(Math.max(1, Number(limit) || 30), 100);
    const pagina = Math.max(1, Number(page) || 1);
    const offset = (pagina - 1) * tope;
    /*
     * La lista no lleva los ítems ni los pagos, sólo cuántos ítems hay.
     *
     * Es lo único que la tabla muestra de ellos, y traerlos completos eran
     * ~116 KB de JSON cada cien ventas. El detalle de la venta los trae todos.
     */
    const si = citar('sale_items');
    const cantidadItems = sequelize.literal(
      // El CAST porque Postgres devuelve COUNT como bigint, que llega como texto.
      `CAST((SELECT COUNT(*) FROM ${si} WHERE ${si}.${citar('saleId')} = ${citar('Sale')}.${citar('id')}) AS INTEGER)`
    );
    const { count, rows } = await Sale.findAndCountAll({
      where, offset, limit: tope,
      // Sin `notas`: es texto libre (hasta 500 caracteres por venta) y la tabla no lo muestra; el detalle sí lo trae.
      attributes: { include: [[cantidadItems, 'cantidadItems']], exclude: ['notas'] },
      include: [
        { association: 'cliente', attributes: ['id', 'nombre', 'apellido', 'cuit'] },
        { association: 'empleado', attributes: ['id', 'nombre', 'apellido'] },
        { association: 'local',   attributes: ['id', 'nombre'] },
      ],
      order: [['createdAt', 'DESC']],
    });

    /*
     * Totales de TODO el filtro, no de la página que se está viendo.
     *
     * Es el motivo de filtrar: "cuánto entró este mes en efectivo" no se
     * responde sumando las treinta filas visibles. Se calcula aparte con el
     * mismo where.
     */
    const soloCobradas = { ...where, estado: 'pagado' };
    const [totalCobrado, totalNeto, cantidadCobradas, pendienteDeCobro, cantidadPorCobrar] = await Promise.all([
      Sale.sum('totalCobrado', { where: soloCobradas }),
      Sale.sum('total',        { where: soloCobradas }),
      Sale.count({ where: soloCobradas }),
      /*
       * Lo que falta cobrar del filtro.
       *
       * Sin este número, filtrar por fiado mostraba "cobrado $0" — cierto y
       * completamente inútil: lo que se quiere saber al mirar las fiadas es
       * cuánto se debe, no cuánto ya entró. El $0 se leía como "acá no hay
       * nada" aunque la tabla debajo tuviera ventas.
       *
       * Va sin filtrar por estado: una venta al contado que quedó pendiente
       * también es plata por cobrar.
       */
      Sale.sum('saldoPendiente', { where: { ...where, saldoPendiente: { [Op.gt]: 0 } } }),
      Sale.count({ where: { ...where, saldoPendiente: { [Op.gt]: 0 } } }),
    ]);

    // Un solo contexto para toda la página: facturas y turnos en lote.
    const ctx = await contextoEditabilidad(rows, req.auth);
    const data = rows.map((r) => ({ ...r.toJSON(), ...camposEditables(r, ctx) }));

    res.json({
      total: count,
      page: pagina,
      totalPages: Math.ceil(count / tope),
      data,
      resumen: {
        cantidad: count,
        cobradas: cantidadCobradas,
        // Lo que entró de verdad, con recargos. `neto` es la mercadería.
        totalCobrado: Number(totalCobrado) || 0,
        totalNeto: Number(totalNeto) || 0,
        // Lo que falta entrar, y en cuántas ventas.
        pendienteDeCobro: Number(pendienteDeCobro) || 0,
        porCobrar: cantidadPorCobrar,
      },
    });
  } catch (error) { next(error); }
};

/*
 * La venta que pide la URL, ubicada por su número.
 *
 * El id de la base dejó de viajar en la ruta. Un id autoincremental es
 * información del sistema, no del negocio: numera TODAS las ventas de TODOS
 * los negocios de la plataforma, así que dos ventas consecutivas dicen cuánto
 * se vendió en el medio, y probar /sales/1, /sales/2… recorre la tabla.
 *
 * El número de comprobante ya es único por negocio —lo garantiza
 * uq_sales_biz_numero— y es el que el cliente tiene impreso en el ticket, así
 * que además es el que alguien va a querer escribir en la barra de direcciones.
 *
 * Se normaliza a mayúsculas porque Postgres compara texto con
 * distinción de mayúsculas y el número se emite siempre en mayúscula.
 */
const dondeVenta = (req, extra = {}) => ({
  numero: String(req.params.numero || '').trim().toUpperCase(),
  businessId: req.auth.businessId,
  ...extra,
});

// GET /api/sales/:numero
const getSale = async (req, res, next) => {
  try {
    const sale = await detalleDeVenta(dondeVenta(req), req.auth);
    if (!sale) return res.status(404).json({ message: 'Venta no encontrada.' });
    res.json(sale);
  } catch (error) { next(error); }
};

  /*
   * El cliente también tiene que ser de este negocio.
   *
   * Se comprobaba para la variante y para el local, pero no para el cliente,
   * y el id viene del cuerpo. Con un clientId ajeno la venta se creaba igual
   * y la respuesta devolvía la ficha entera del cliente del otro inquilino
   * —nombre, mail, teléfono, CUIT, DNI, límite de crédito y saldo—, porque
   * la asociación `cliente` se incluye sin filtro. Probando ids de corrido se
   * leía la cartera de clientes de toda la plataforma.
   *
   * Peor todavía en una venta de verdad: `notifySaleAsync` le manda a esa
   * persona el comprobante en PDF y un WhatsApp por una compra que nunca hizo.
   *
   * La comprobación existía, pero sólo en el camino fiado —dentro de
   * creditService— y una venta de contado no pasa por ahí.
   */
async function clienteDelNegocio(clientId, businessId, t) {
  const cliente = await Client.findOne({
    where: { id: clientId, businessId },
    attributes: ['id'],
    transaction: t,
  });
  if (!cliente) {
    throw Object.assign(new Error('El cliente no pertenece a este negocio.'), { status: 404 });
  }
}

/*
 * Valida las líneas y arma la venta: precios, descuento y total.
 *
 * Es lo que comparten vender (`createSale`) y editar (`editarSale`): los dos
 * tienen que calcular lo mismo, con las mismas reglas y sin aceptar nunca un
 * precio que venga del cuerpo del pedido.
 *
 * `locationId` ya tiene que estar decidido y validado por quien llama.
 *
 * @returns {Promise<{enrichedItems: Array, subtotal: number, descuento: number,
 *                    pctFinal: number, total: number, esMayorista: boolean}>}
 */
async function armarVenta({ businessId, locationId, items, descuentoPct = 0, descuentoMonto, yaEnLaVenta = new Set() }, t) {
  if (!Array.isArray(items) || !items.length) {
    throw Object.assign(new Error('La venta necesita al menos un ítem.'), { status: 400 });
  }

  /*
   * Las cantidades y el precio se validan ANTES de calcular nada.
   *
   * Sin esto entraba cualquier cosa y la venta se guardaba igual:
   *
   *   cantidad -5      → total -$59.500, y al descontar stock lo SUMABA.
   *   cantidad 2,7     → la columna es entera y guardaba 2, pero el subtotal
   *                      se calculaba con 2,7: se cobraba una unidad que no
   *                      salía del inventario.
   *   precio negativo  → total negativo.
   *
   * Un total negativo no es un caso raro de laboratorio: entra en las
   * métricas, en el arqueo de caja y en la cuenta corriente del cliente, y
   * ahí ya no hay forma de distinguirlo de una devolución real.
   */
  for (const item of items) {
    const cant = Number(item.cantidad);
    if (!Number.isInteger(cant) || cant <= 0) {
      throw Object.assign(
        new Error(`La cantidad de cada artículo tiene que ser un número entero mayor a cero (llegó ${item.cantidad}).`),
        { status: 400 },
      );
    }
    /*
     * Un precio en la línea se ignora y se avisa.
     *
     * Se responde con un error en vez de descartarlo en silencio: quien lo
     * manda cree que está fijando el precio, y dejarlo pasar sin decir nada
     * haría que se entere recién al leer el total cobrado.
     */
    if (item.precioUnitario !== undefined && item.precioUnitario !== null) {
      throw Object.assign(
        new Error('El precio de cada artículo lo calcula el servidor según la lista y la regla del local. '
          + 'Para vender por menos, usá el descuento de la venta.'),
        { status: 400 },
      );
    }
  }

  /*
   * ── El descuento: en porcentaje o en plata ───────────────────
   *
   * En el mostrador se regatea de las dos maneras. "Te hago el 10%" y "te lo
   * dejo en 45.000" son la misma conversación, y hasta ahora sólo entraba la
   * primera: para la segunda había que sacar la cuenta a mano, redondear, y
   * cargar un porcentaje que casi nunca daba el número prometido.
   *
   * Se manda uno de los dos, nunca los dos. Aceptar ambos obligaría a decidir
   * cuál gana, y esa decisión —tomada en silencio— es la que después hace que
   * el ticket diga una cosa y la caja otra.
   *
   * Los dos se guardan igual: el importe porque es lo que se descontó de
   * verdad, y el porcentaje porque es como se lee un descuento de un vistazo.
   * Cuando se pide por plata, el porcentaje se deriva; cuando se pide por
   * porcentaje, el importe. El que manda a la hora de cobrar es siempre el
   * importe.
   */
  const pidePorMonto = descuentoMonto !== undefined && descuentoMonto !== null && descuentoMonto !== '';
  const pidePorPct = Number(descuentoPct) > 0;
  if (pidePorMonto && pidePorPct) {
    throw Object.assign(
      new Error('Elegí una sola forma de descuento: por porcentaje o por importe, no las dos.'),
      { status: 400 },
    );
  }

  /*
   * Con 150 el total quedaba negativo; con -50 el descuento sumaba en vez de
   * restar y la venta salía más cara que la suma de sus artículos.
   */
  const pct = Number(descuentoPct) || 0;
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
    throw Object.assign(new Error('El descuento tiene que estar entre 0 y 100.'), { status: 400 });
  }

  const montoDesc = pidePorMonto ? Number(descuentoMonto) : 0;
  if (pidePorMonto && (!Number.isFinite(montoDesc) || montoDesc < 0)) {
    throw Object.assign(new Error('El descuento en pesos no puede ser negativo.'), { status: 400 });
  }

  // Las unidades hacen falta para la regla del local, que se evalúa más abajo
  // —cuando ya se sabe de qué local sale y cuánto suma la venta en lista.
  const totalUnidades = items.reduce((s, i) => s + Number(i.cantidad), 0);

  /*
   * Si se está vendiendo en un puesto de feria.
   *
   * Se resuelve una vez, acá, y no dentro del bucle de líneas: el lugar es el
   * mismo para toda la venta y son decenas de líneas. Va después de que
   * `locationId` quedó decidido —lo elige el empleado, el dueño o el sistema
   * cuando hay uno solo—, que es el único momento en que se sabe cuál es.
   */
  const localDeLaVenta = await BusinessLocation.findByPk(locationId, { transaction: t });
  const esLocalDeFeria = localDeLaVenta?.tipo === 'feria';

  /*
   * Las variantes, de UNA consulta.
   *
   * Antes se pedía una por línea dentro del bucle: una venta de veinte
   * artículos hacía veinte viajes a la base sosteniendo la transacción. Y
   * ahora hace falta tenerlas todas antes de empezar, porque el umbral por
   * monto necesita el total en lista para decidir si la venta es mayorista, y
   * ese total no se sabe hasta haber mirado todos los precios.
   */
  const idsPedidos = [...new Set(items.map((i) => Number(i.productVariantId)).filter(Boolean))];
  const variantesEncontradas = await ProductVariant.findAll({
    where: { id: idsPedidos },
    include: [{ model: Product, as: 'producto', required: true }],
    transaction: t,
  });
  const porId = new Map(
    variantesEncontradas
      .filter((v) => v.producto?.businessId === businessId)
      .map((v) => [v.id, v]),
  );
  // El id de variante viene del cliente: sin esta comprobación se puede
  // vender el producto de otro negocio, leyendo su título y su precio y
  // descontándole el stock.
  const ajena = idsPedidos.find((id) => !porId.has(id));
  if (ajena) {
    throw Object.assign(new Error(`Variante ${ajena} no encontrada.`), { status: 404 });
  }

  /*
   * Mayorista o minorista, según la regla DEL LOCAL.
   *
   * El umbral por monto se mide en lista: el precio depende del total y el
   * total del precio, así que hay que cortar el círculo por algún lado.
   * Midiendo a precio minorista, el número contra el que se compara es el
   * mismo que el cajero ve mientras arma la venta.
   */
  const totalEnLista = items.reduce((suma, i) => {
    const v = porId.get(Number(i.productVariantId));
    return suma + (v ? calcPrecio(v, false) * Number(i.cantidad) : 0);
  }, 0);
  const esMayorista = reglaMayorista.esMayorista(localDeLaVenta, totalUnidades, totalEnLista);

  // Construir sale items
  const enrichedItems = [];
  // Mostrador nunca frena: una prenda dada de baja que está en el mostrador se vende igual, y se avisa.
  const avisos = [];
  for (const item of items) {
    const variant = porId.get(Number(item.productVariantId));
    if (variant.activo === false || variant.producto.activo === false) {
      // Una prenda dada de baja no se agrega a una venta. La que ya estaba (una espera armada) se puede cobrar igual.
      if (!yaEnLaVenta.has(variant.id)) {
        throw Object.assign(new Error(`${variant.producto.titulo} (${variant.sku}) está dada de baja: sacala del carrito.`), { status: 409, detalles: { codigo: 'VARIANTE_DE_BAJA', productVariantId: variant.id } });
      }
      avisos.push(`${variant.producto.titulo} (${variant.sku}) está dada de baja: la venta sale igual. Si la seguís vendiendo, volvé a cargarla.`);
      log.info('venta', 'venta de una variante dada de baja', { variantId: variant.id, businessId });
    }

    /*
     * Stock disponible.
     *
     * Al descontar se hacía Math.max(0, stock - cantidad), que recorta a cero
     * en silencio: vender 5 unidades teniendo 2 dejaba la venta hecha y el
     * stock en 0, sin que nadie se enterara. A partir de ahí el inventario
     * miente y la diferencia sólo aparece al contar a mano.
     *
     * Se exige cuando la mercadería sale ahora, esté cobrada o fiada: lo que
     * importa es que salga del depósito, no que haya entrado la plata.
     */
    /*
     * Feria y catálogo normal no se mezclan.
     *
     * Un producto de feria tiene su propio precio y no lleva stock; uno
     * normal lleva stock y tiene el precio del local. Venderlos en el lugar
     * equivocado sería cobrar el precio de otro mundo, y en el caso del de
     * feria en un local normal, además, sacar mercadería que nadie contó.
     *
     * Se comprueba por línea y no una sola vez: alcanza con que UNA línea
     * esté cruzada para que la venta entera esté mal.
     */
    const productoEsFeria = Boolean(variant.producto?.esFeria);
    if (productoEsFeria && !esLocalDeFeria) {
      throw Object.assign(new Error(
        `"${variant.producto.titulo}" es un producto de evento y sólo se vende en un local de evento.`,
      ), { status: 400, codigo: 'FERIA_LOCAL_EQUIVOCADO' });
    }
    if (!productoEsFeria && esLocalDeFeria) {
      throw Object.assign(new Error(
        `En un local de evento sólo se venden productos de evento. "${variant.producto.titulo}" es del catálogo normal.`,
      ), { status: 400, codigo: 'FERIA_LOCAL_EQUIVOCADO' });
    }

    /*
     * El stock NO se comprueba acá.
     *
     * Estaba comprobado en dos lugares —esta vuelta y `descontarStockVenta`—
     * sobre dos lecturas distintas: ésta sin trabar la fila, la otra con la
     * fila trabada. Dos copias de la misma regla que podían no coincidir, y
     * la que decidía de verdad era siempre la segunda.
     *
     * Ahora la decisión vive en un solo lado, el que tiene las filas
     * bloqueadas y puede dar de alta lo que falte antes de descontar. Acá
     * sólo se arman las líneas.
     */

    /*
     * El precio lo pone el servidor. Siempre.
     *
     * Antes esto era `item.precioUnitario ?? calcPrecio(...)`: si el cliente
     * mandaba un precio, se cobraba ese. Ninguna de nuestras dos pantallas lo
     * manda —las dos mandan sólo variante y cantidad— así que la rama existía
     * únicamente para quien armara el pedido a mano. Con un token válido y un
     * `precioUnitario: 0` se llevaba la mercadería, con la venta registrada y
     * el stock descontado como si todo estuviera bien. La caja cerraba y el
     * inventario también; el agujero sólo se veía en la plata.
     *
     * El descuento legítimo tiene su lugar: `descuentoPct` y `descuentoMonto`
     * se aplican sobre la venta, quedan escritos y se ven en el detalle. Un
     * precio de línea inventado no dejaba ningún rastro de que hubo descuento.
     */
    const precioUnitario = calcPrecio(variant, esMayorista);
    const subtotal = precioUnitario * item.cantidad;

    enrichedItems.push({
      productVariantId: variant.id,
      titulo:           variant.producto.titulo,
      sku:              variant.sku,
      skuAgrupador:     variant.producto.skuAgrupador,
      variante1Nombre:  variant.variante1Nombre,
      variante1Valor:   variant.variante1Valor,
      variante2Nombre:  variant.variante2Nombre,
      variante2Valor:   variant.variante2Valor,
      cantidad:         item.cantidad,
      precioUnitario,
      /*
       * El costo del día, congelado en la línea.
       *
       * Es lo que después permite decir qué margen dejó ESTA venta. Leerlo
       * del producto al analizar hace que una suba del proveedor cambie los
       * márgenes de todos los meses anteriores.
       */
      costoUnitario:    precioService.costo(variant, variant.producto),
      subtotal,
      esMayorista,
    });
  }

  const subtotal  = enrichedItems.reduce((s, i) => s + i.subtotal, 0);

  /*
   * El descuento no puede pasarse del subtotal: más allá de ahí el total se
   * va a negativo y la venta pasa a ser una devolución que nadie pidió.
   */
  if (pidePorMonto && montoDesc > subtotal) {
    throw Object.assign(
      new Error(`El descuento ($ ${montoDesc.toLocaleString('es-AR')}) es mayor que la venta `
        + `($ ${subtotal.toLocaleString('es-AR')}).`),
      { status: 400 },
    );
  }

  const descuento = pidePorMonto
    ? Math.round(montoDesc * 100) / 100
    : Math.round(subtotal * pct / 100 * 100) / 100;

  /*
   * El porcentaje que ese importe representa, para que el detalle pueda
   * decirlo. Con subtotal cero no hay porcentaje que calcular —dividir daría
   * infinito— y el descuento tampoco tiene sobre qué aplicarse.
   */
  const pctFinal = pidePorMonto
    ? (subtotal > 0 ? Math.round(descuento / subtotal * 100 * 100) / 100 : 0)
    : pct;

  const total = Math.round((subtotal - descuento) * 100) / 100; // sin restos de coma flotante (4e-17)

  return { enrichedItems, subtotal, descuento, pctFinal, total, esMayorista, avisos };
}

// POST /api/sales
const createSale = async (req, res, next) => {
  /*
   * Fiar es la función que separa al Enterprise: se controla acá y no en la
   * ruta porque POST /sales sirve para los dos tipos de venta.
   *
   * Va ANTES de abrir la transacción: `tieneFeature` lee (y puede escribir: fin del
   * trial, plan pendiente) con su propia conexión, y pedirla con la de la venta
   * ocupada es lo que deja el pool trabado cuando varias cajas venden a la vez.
   */
  if (req.body?.condicionPago === 'cuenta_corriente' && req.body?.tipo !== 'cotizacion') {
    try {
      const { tieneFeature } = require('../services/planService');
      const { FEATURES } = require('../config/planes');
      if (!(await tieneFeature(req.auth.businessId, FEATURES.CUENTAS_CORRIENTES))) {
        throw Object.assign(
          new Error('Las ventas en cuenta corriente están incluidas en el Plan Enterprise.'),
          { status: 402, motivo: 'plan', feature: FEATURES.CUENTAS_CORRIENTES }
        );
      }
    } catch (e) { return next(e); }
  }

  const t = await sequelize.transaction();
  try {
    // Un reintento (corte de red, timeout del proxy) devuelve la venta que ya se registró, sin tocar nada más.
    const clave = claveDe(req.body, req.auth);
    const previa = clave && await Sale.findOne({
      where: { businessId: req.auth.businessId, claveOperacion: clave }, attributes: ['id'], transaction: t,
    });
    if (previa) {
      await t.rollback();
      return res.json({ ...(await ventaDeAlta(previa.id)).toJSON(), repetida: true });
    }

    const {
      tipo = 'venta', fecha, clientId, locationId: locationIdPedido, items = [],
      descuentoPct = 0, descuentoMonto, estado, medioPago, notas, cotizacionId,
      // Detalle de cobro: una línea por medio de pago usado.
      pagos,
      // 'contado' (se cobra ahora) o 'cuenta_corriente' (se fía).
      condicionPago: condicionPedida,
      // Sólo para las fiadas: si el cliente se lleva la mercadería ahora.
      descontarStock,
      // Si no hay clientId registrado, datos ad-hoc del cliente
      clienteAdHoc,
      /*
       * La persona ya vio qué falta y confirmó darlo de alta.
       *
       * Es un sí/no y nada más: las cantidades las calcula el servidor con las
       * filas trabadas. Si vinieran de acá, cualquiera con la sesión abierta
       * podría inventarse inventario mandando el número que quiera.
       */
      confirmarAltaStock = false,
      // La venta queda esperando: sin cobrar, con la mercadería apartada.
      enEspera = false,
    } = req.body;
    if (fecha && (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(Date.parse(fecha)))) {
      throw Object.assign(new Error("La fecha de la venta tiene que ser un día válido (AAAA-MM-DD)."), { status: 400 });
    }

    if (!items.length) throw Object.assign(new Error('La venta necesita al menos un ítem.'), { status: 400 });

    // Una venta en espera es de contado: ni presupuesto ni fiado.
    const enEsperaPedida = enEspera === true;
    if (enEsperaPedida && (tipo === 'cotizacion' || condicionPedida === 'cuenta_corriente')) {
      throw Object.assign(new Error('Una venta en espera es de contado.'), { status: 400 });
    }

    /*
     * Emitir un presupuesto es un permiso aparte.
     *
     * El módulo `cotizaciones` existía desde siempre y no gateaba nada: primero
     * porque ninguna ruta lo pedía, después porque lo único que pedía era la
     * conversión en venta, que ya no existe. Un permiso que aparece en la
     * pantalla de cargos, que el dueño tilda y destilda, y que no cambia nada,
     * es peor que no tenerlo.
     *
     * Va acá y no en la ruta porque ventas y cotizaciones entran por el mismo
     * POST y se distinguen recién por el cuerpo. Hereda de `ventas`, así que
     * ningún cargo que ya venía cotizando se queda afuera al desplegar esto.
     */
    if (tipo === 'cotizacion'
      && !esAdministradorTotal(req.auth)
      && !alcanzaNivel(req.auth.permisos, 'cotizaciones', 'editar')) {
      throw Object.assign(new Error('Sin permiso para emitir cotizaciones.'), { status: 403 });
    }

    /*
     * Venta fiada.
     *
     * Fiar es una condición de la venta, no un medio de pago: al registrarla
     * todavía no se sabe con qué va a pagar el cliente, así que no se pide
     * medio de pago. Queda pendiente, con el total anotado como deuda suya, y
     * al cobrarla recién ahí entran los medios y sus combinaciones.
     *
     * Una cotización no fía nada: todavía no hay venta.
     */
    let condicionPago = condicionPedida === 'cuenta_corriente' && tipo !== 'cotizacion'
      ? 'cuenta_corriente'
      : 'contado';
    let esFiado = condicionPago === 'cuenta_corriente';

    if (esFiado && !clientId) {
      throw Object.assign(
        new Error('Para fiar hay que elegir un cliente: no se puede vender en cuenta corriente a consumidor final.'),
        { status: 400 }
      );
    }

    if (clientId) await clienteDelNegocio(clientId, req.auth.businessId, t);

    /*
     * Estado y salida de mercadería, que dejaron de ir juntos.
     *
     *   contado pagado   → cobrada y entregada en el acto (mostrador).
     *   contado pendiente→ ni cobrada ni entregada; sale al cobrarla.
     *   fiada            → pendiente, pero la mercadería sale ahora salvo que
     *                      el vendedor destilde "se la lleva": una seña que
     *                      queda en el local no puede descontar stock.
     */
    // En espera: nunca cobrada ni entregada, lo que llegue en `estado` o `pagos` se ignora.
    let finalEstado = tipo === 'cotizacion' || esFiado || enEsperaPedida ? 'pendiente' : (estado || 'pendiente');
    let sacaMercaderia = tipo === 'cotizacion' || enEsperaPedida
      ? false
      : (esFiado ? descontarStock !== false : finalEstado === 'pagado');

    /*
     * Quién vendió.
     *
     * Un empleado no puede registrar una venta a nombre de otro: es siempre el
     * que está logueado, y eso no se negocia — de ahí sale la comisión y el
     * arqueo de su turno.
     *
     * El dueño no tiene employeeId propio, así que sí puede decir quién
     * atendió. El punto de venta ya ofrecía ese desplegable y lo mandaba, pero
     * acá se descartaba: el comentario decía "salvo que lo mande" y el código
     * no lo miraba. Elegir vendedor no hacía nada y la venta quedaba sin
     * atribuir.
     *
     * Va validado contra el negocio: un id de empleado ajeno atribuiría la
     * venta a alguien de otra cuenta.
     */
    let employeeId = req.auth.employeeId || null;
    if (!employeeId && req.body?.employeeId) {
      const vendedor = await Employee.findOne({
        where: { id: Number(req.body.employeeId), businessId: req.auth.businessId },
        attributes: ['id'],
        transaction: t,
      });
      if (!vendedor) {
        throw Object.assign(new Error('El vendedor indicado no pertenece a este negocio.'), { status: 400 });
      }
      employeeId = vendedor.id;
    }

    // El local también se fija solo para los empleados, con el que tienen
    // asignado. Lo que llegue en el body se ignora: la restricción es del
    // servidor, no de que el frontend deshabilite el desplegable.
    /*
     * De qué local sale la mercadería.
     *
     * Desde que cada local tiene su propio stock, esto dejó de ser un dato
     * informativo: es de dónde se descuenta. Un `null` acá significa que el
     * stock sale del local principal sin que nadie lo haya decidido, y eso
     * descuadra el inventario de dos locales a la vez — el que pierde stock que
     * no vendió y el que vendió y no lo pierde.
     *
     * Por eso ninguna de las dos ramas puede terminar en null.
     */
    let locationId = locationIdPedido || null;
    if (req.auth.employeeId) {
      const empleado = await Employee.findOne({
        where: { id: req.auth.employeeId, businessId: req.auth.businessId },
        transaction: t,
      });
      locationId = empleado?.locationId || null;

      // Un empleado sin local asignado no puede vender: no hay de dónde sacar
      // la mercadería. Es un error de configuración y hay que decirlo, no
      // taparlo descontando del principal.
      /*
       * Un empleado asignado a un depósito no vende.
       *
       * Es el caso del chico que cuenta bultos: tiene local asignado, así que
       * la comprobación de abajo lo dejaba pasar, y la venta le descontaba
       * mercadería a la bodega. Se corta acá con el motivo dicho.
       */
      if (locationId) {
        const suyo = await BusinessLocation.findByPk(locationId, { transaction: t });
        if (suyo?.tipo === 'deposito') {
          throw Object.assign(
            new Error(`Estás asignado a "${suyo.nombre}", que es un depósito, y desde un depósito no se vende.`),
            { status: 409 },
          );
        }
      }

      if (!locationId) {
        throw Object.assign(
          new Error('Tu usuario no tiene un local asignado, así que no se puede saber de dónde sale la mercadería. Pedile al dueño que te asigne uno desde Empleados.'),
          { status: 409 }
        );
      }

      // Sin turno abierto la venta no tiene contra qué arquearse: el efectivo
      // entraría a una caja que nadie rinde. Las cotizaciones no cobran, así
      // que no lo necesitan.
      // Se traba en compartido hasta el commit: el cierre de esta caja espera a que la venta
      // termine (y la cuente), o si gana él, la venta no encuentra turno abierto y da 409.
      if (tipo !== 'cotizacion') {
        const turno = await turnoAbierto(req.auth.employeeId, req.auth.businessId, t, { trabar: 'compartido' });
        if (!turno) {
          throw Object.assign(
            new Error('Necesitás abrir tu turno de caja antes de vender.'),
            { status: 409 }
          );
        }
      }
    } else {
      // Dueño: elige, pero sólo entre los locales de su negocio.
      if (locationId) {
        const local = await BusinessLocation.findOne({
          where: { id: locationId, businessId: req.auth.businessId, activo: true },
          transaction: t,
        });
        if (!local) throw Object.assign(new Error('El local indicado no pertenece a este negocio o está inactivo.'), { status: 400 });
        if (local.tipo === 'deposito') {
          throw Object.assign(
            new Error(`"${local.nombre}" es un depósito y de un depósito no se vende. La mercadería sale por transferencia a un local.`),
            { status: 400 },
          );
        }
      } else {
        /*
         * Sin elegir: con un solo local no hay ambigüedad y se usa ése. Con
         * varios hay que decidir, porque el sistema no puede adivinar de cuál
         * salió la prenda y elegir mal descuadra dos inventarios.
         */
        /*
         * Sólo locales de venta: de un depósito no se vende.
         *
         * Incluirlos acá hacía que un negocio con un local y un depósito
         * cayera en la rama de "elegí cuál" para una decisión que en realidad
         * no existe, y peor, con un solo depósito y ningún local habría
         * elegido la bodega en silencio.
         */
        const activos = await BusinessLocation.findAll({
          where: { businessId: req.auth.businessId, activo: true, tipo: { [Op.ne]: 'deposito' } },
          order: [['id', 'ASC']], transaction: t,
        });
        if (activos.length === 1) locationId = activos[0].id;
        else if (activos.length === 0) {
          throw Object.assign(
            new Error('No hay ningún local de venta cargado. Un depósito no vende: creá al menos un local.'),
            { status: 409 }
          );
        } else {
          throw Object.assign(
            new Error('Elegí de qué local sale la mercadería: el stock se descuenta de ese local.'),
            { status: 400 }
          );
        }
      }
    }

    const { enrichedItems, subtotal, descuento, pctFinal, total, esMayorista, avisos: avisosBaja } = await armarVenta({
      businessId: req.auth.businessId, locationId, items, descuentoPct, descuentoMonto,
    }, t);


    // Los recargos y descuentos por medio de pago se calculan sobre el total
    // de mercadería. `total` no se toca: sobre él se apoyan la facturación y
    // las métricas, y el costo financiero del medio de pago no es venta.
    //
    // En una venta fiada no hay medios que calcular: se ignora lo que llegue
    // en `pagos` para que el frontend no pueda dejar un cobro anotado sobre
    // plata que todavía no entró.
    // Una cotización tampoco cobra: es un presupuesto. Si llegaran `pagos`
    // se guardarían líneas de cobro sobre plata que nadie entregó.
    // Fiada de $0 (un regalo, un descuento del 100 %): no hay deuda que anotar, así que sale como venta pagada sin cargo.
    const sinCargoFiado = esFiado && tipo !== 'cotizacion' && total <= 0;
    if (sinCargoFiado) {
      esFiado = false;
      condicionPago = 'contado';
      finalEstado = enEsperaPedida ? 'pendiente' : 'pagado';
      sacaMercaderia = !enEsperaPedida;
    }
    const { lineas, recargoPagos, totalCobrado, resumen } =
      await calcularPagos(sinCargoFiado || esFiado || tipo === 'cotizacion' || enEsperaPedida ? null : pagos, total, req.auth.businessId, t);

    /*
     * El número de verdad se toma AL FINAL, justo antes del commit.
     *
     * Antes se tomaba acá, y el índice único (negocio, número) quedaba retenido
     * hasta el commit: una caja que llegaba después esperaba, sin poder avanzar,
     * a que esta venta terminara de esperar sus variantes y escribir su stock.
     * Con ventas grandes, las demás cajas se quedaban paradas segundos, y con
     * varias cajas vendiendo las mismas prendas el choque se encadenaba hasta
     * agotar los reintentos (409 NUMERO_OCUPADO).
     *
     * Mientras tanto la venta lleva un número provisional: no empieza con V- ni
     * COT-, así que `ultimoCorrelativo` no lo cuenta, y es único para el índice.
     * Los motivos de stock que lo nombran se corrigen al final, ver abajo.
     */
    const provisorio = `TMP-${crypto.randomBytes(6).toString('hex')}`;
    /*
     * Una fiada traba al cliente ANTES de crear la venta.
     *
     * El INSERT de la venta toma KEY SHARE sobre la fila del cliente (clave foránea) y `cargarVenta` la
     * pide después FOR UPDATE: con varias fiadas al mismo cliente a la vez, cada una espera el KEY SHARE
     * de las demás (40P01). Antes lo evitaba el índice del número, que las hacía esperar en fila.
     */
    if (esFiado && clientId) {
      await Client.findOne({ where: { id: clientId, businessId: req.auth.businessId }, attributes: ['id'], lock: t.LOCK.UPDATE, transaction: t });
    }
    const sale = await Sale.create({
      businessId:  req.auth.businessId,
      locationId:  locationId || null,
      employeeId,
      clientId:    clientId || null,
      numero: provisorio, tipo,
      claveOperacion: clave,
      /*
       * Una cotización ya NO aparta un número de venta.
       *
       * Durante un tiempo lo hizo, porque las cotizaciones se convertían en
       * venta y había que garantizarles el número. Desde que la cotización es
       * sólo un presupuesto —no se convierte— reservar sería sacar de la serie
       * un número que nadie va a usar, y dejar un hueco que después nadie sabe
       * explicar. La columna queda porque hay filas viejas que la tienen.
       */
      numeroVenta: null,
      estado:      finalEstado,
      condicionPago,
      esMayorista,
      subtotal, descuentoPct: pctFinal, descuento, total,
      medioPago:   finalEstado === 'pagado' ? (resumen || medioPago || null) : null,
      recargoPagos: finalEstado === 'pagado' ? recargoPagos : 0,
      // Lo cobrado sólo tiene sentido cuando efectivamente se cobró. Una venta
      // pendiente con `totalCobrado` cargado hacía figurar plata que no entró.
      totalCobrado: finalEstado === 'pagado' ? totalCobrado : 0,
      // Lo que falta cobrar: nada si se cobró en el acto, todo si quedó abierta.
      saldoPendiente: tipo === 'cotizacion' || finalEstado === 'pagado' ? 0 : total,
      // Lo pone `descontarStockVenta` unas líneas más abajo; arranca en false
      // para que el helper sepa que todavía no salió.
      stockDescontado: false,
      enEspera:    enEsperaPedida,
      cobradoEn:            finalEstado === 'pagado' ? new Date() : null,
      cobradoPorEmployeeId: finalEstado === 'pagado' ? employeeId : null,
      notas,
      cotizacionId: cotizacionId || null,
      // El día en Argentina: en UTC, lo vendido después de las 21 h quedaba con fecha de mañana.
      fecha:       fecha || isoArgentina(new Date()),
    }, { transaction: t });
    const numero = provisorio;

    await SaleItem.bulkCreate(enrichedItems.map((i) => ({ ...i, saleId: sale.id })), { transaction: t });

    if (lineas.length) {
      await SalePayment.bulkCreate(
        lineas.map((l) => ({ ...l, saleId: sale.id })),
        { transaction: t }
      );
    }

    /*
     * Deuda de la venta fiada.
     *
     * Va dentro de la misma transacción que la venta para que no pueda existir
     * una sin la otra, y el servicio valida ahí adentro que el cliente tenga
     * cuenta habilitada y crédito disponible: si no lo tiene, la venta entera
     * se cae antes de descontar stock.
     */
    let cargo = null;
    if (esFiado) {
      ({ movimiento: cargo } = await cargarVenta({
        saleId:     sale.id,
        clientId,
        businessId: req.auth.businessId,
        employeeId,
        monto:      total,
        numero,
      }, t));
    }

    /*
      * La comprobación de stock la hace el helper, con la fila bloqueada.
      *
      * Es el único que decide: si falta y nadie lo confirmó, corta con 409
      * SIN_STOCK y la lista de lo que falta; si lo confirmaron, da de alta la
      * diferencia y recién ahí descuenta. Como todo pasa dentro de esta misma
      * transacción, o queda el alta Y la venta, o no queda ninguna de las dos.
      */
    let altas = [];
    let avisosStock = [];
    let movimientoIds = [];
    if (sacaMercaderia) {
      const r = await descontarStockVenta(sale, t, {
        employeeId,
        motivo: `Venta ${numero}`,
        confirmarAltaStock,
      });
      altas = r.altas || [];
      avisosStock = r.avisos || [];
      movimientoIds = r.movimientoIds || [];
    } else if (enEsperaPedida) {
      // Apartada, no descontada: sale del estante recién al cobrarla.
      const r = await reservarStockVenta(sale, t, { employeeId, confirmarAltaStock });
      altas = r.altas || [];
      avisosStock = r.avisos || [];
      movimientoIds = r.movimientoIds || [];
    }

    /*
     * Ahora sí, el número de verdad: lo último antes del commit, cuando la
     * transacción ya tiene todos sus otros locks y el índice queda retenido sólo
     * lo que tarda el commit. Quien espera ese índice no tiene nada que esta venta
     * necesite, así que no puede haber un ciclo. Si algo falla, rollback: un
     * provisorio nunca queda guardado.
     */
    let numeroReal;
    await crearConNumero(
      (saltar) => nextSaleNumber(req.auth.businessId, tipo, saltar, t),
      async (n, sp) => {
        await Sale.update({ numero: n }, { where: { id: sale.id }, transaction: sp });
        numeroReal = n;
      },
      { transaction: t },
    );
    sale.setDataValue('numero', numeroReal);
    // Los motivos del libro llevan el número: se corrigen por id (un UPDATE por tramo, sin recorrer la tabla).
    for (const ids of stockService.tramos(movimientoIds)) {
      await sequelize.query(
        `UPDATE ${citar('stock_movements')} SET ${citar('motivo')} = REPLACE(${citar('motivo')}, :tmp, :n) WHERE ${citar('id')} IN (:ids)`,
        { replacements: { tmp: provisorio, n: numeroReal, ids }, transaction: t },
      );
    }
    if (cargo) await cargo.update({ notas: `Venta ${numeroReal} fiada` }, { transaction: t });

    await t.commit();

    const full = await ventaDeAlta(sale.id);
    // Notificaciones (asíncrono, no bloquea la respuesta). Una venta en espera
    // todavía no se vendió: el aviso sale cuando se cobra.
    if (!enEsperaPedida) notifySaleAsync(sale.id, req.auth.businessId);

    /*
     * El aviso de lo que hubo que dar de alta.
     *
     * Va en la respuesta de la venta y no en un endpoint aparte: el momento en
     * que sirve es justo después de cobrar, con la persona todavía en la
     * pantalla. Un aviso que hay que ir a buscar no lo ve nadie.
     *
     * Antes este aviso decía que el stock había quedado en negativo. Ya no
     * puede pasar: o se confirmó el alta y quedó en cero, o la venta no se
     * hizo.
     */
    res.status(201).json({
      ...full.toJSON(),
      ...(avisosStock.length || avisosBaja.length ? { avisosStock: [...avisosStock, ...avisosBaja] } : {}),
      ...(altas.length ? {
        altaStock: {
          codigo: 'STOCK_DADO_DE_ALTA',
          mensaje: altas.length === 1
            ? `Se dieron de alta ${altas[0].unidades} unidad(es) de ${altas[0].sku} que no estaban cargadas.`
            : `Se dieron de alta unidades de ${altas.length} artículos que no estaban cargados.`,
          altas,
        },
      } : {}),
    });
  } catch (error) {
    /*
     * El rollback no puede tumbar el servidor.
     *
     * Si la transacción ya murió —un error de SQL la aborta sola—, este
     * rollback falla, y como Express no espera al handler la promesa queda sin
     * manejar y el proceso se cae entero. Un pedido que falla tiene que
     * devolver 500, no dejar sin servicio a todos los negocios.
     */
    await t.rollback().catch(() => {});
    /*
     * Dos pedidos con la misma clave a la vez: el segundo esperó en el índice a que el
     * primero confirmara y chocó. Es la misma venta, no un error.
     */
    if (choqueDeClaveOperacion(error)) {
      try {
        const ya = await Sale.findOne({
          where: { businessId: req.auth.businessId, claveOperacion: claveDe(req.body, req.auth) }, attributes: ['id'],
        });
        if (ya) return res.json({ ...(await ventaDeAlta(ya.id)).toJSON(), repetida: true });
      } catch (e) { return next(e); }
    }
    next(error);
  }
};

/*
 * POST /api/sales/:id/cobrar
 *
 * Cobra una venta que quedó abierta — fiada o simplemente pendiente. Es acá
 * donde aparecen los medios de pago y sus combinaciones: al registrarla no se
 * sabía con qué iba a pagar el cliente.
 *
 * Hace, en una sola transacción: guarda el detalle del cobro, saca la
 * mercadería si todavía no había salido, y cancela la deuda del cliente si la
 * venta era fiada.
 */
const cobrarSale = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const clave = claveDe(req.body, req.auth);

    // Mismo criterio que al vender: si cobra un empleado, la plata entra a su
    // caja. El turno es lo primero que se traba (en compartido, hasta el commit): el
    // cierre de esa caja espera a este cobro, o si gana él, el turno ya no está abierto.
    // Orden de trabas: turno → venta → cliente → variantes → filas de stock, igual que al
    // vender. El 409 de "sin turno" se da más abajo, donde siempre estuvo, para no cambiar
    // qué error se ve primero.
    const turno = req.auth.employeeId
      ? await turnoAbierto(req.auth.employeeId, req.auth.businessId, t, { trabar: 'compartido' })
      : null;

    // Sin `include`: el lock de fila no se lleva bien con el LEFT JOIN de los
    // ítems. El helper de stock los busca por su cuenta dentro de la misma
    // transacción.
    const sale = await Sale.findOne({
      where: dondeVenta(req),
      transaction: t, lock: t.LOCK.UPDATE,
    });
    if (!sale) throw Object.assign(new Error('Venta no encontrada.'), { status: 404 });
    // Si la mercadería ya salió (una fiada de otro local), cobrar sólo mueve plata a la caja de
    // quien cobra: se puede desde cualquier local. Si falta descontarla, sale de ESTE local.
    if (!sale.stockDescontado) await exigirMismoLocal(sale, req.auth, t);

    // Reintento de un cobro que ya se aplicó: se devuelve lo que quedó, sin cobrar dos veces.
    if (clave && sale.claveUltimoCambio === clave) {
      await t.rollback();
      return res.json({ ...(await ventaDeCobro(sale.id)).toJSON(), repetida: true });
    }

    if (sale.tipo === 'cotizacion') {
      throw Object.assign(new Error('Una cotización no se cobra: convertila en venta primero.'), { status: 400 });
    }
    if (sale.estado === 'pagado')    throw Object.assign(new Error('Esta venta ya está cobrada.'), { status: 409 });
    if (sale.estado === 'cancelado') throw Object.assign(new Error('Esta venta está cancelada.'), { status: 400 });

    // Lo que falta cobrar, que no siempre es el total: el cliente pudo haber
    // pagado una parte a cuenta desde su ficha.
    const aCobrar = redondear(Number(sale.saldoPendiente) || Number(sale.total));
    // Una venta sin cargo ($0) se cierra cobrándola sin líneas de pago; lo que no tiene saldo es una ya saldada.
    if (aCobrar <= 0 && Number(sale.total) > 0) throw Object.assign(new Error('Esta venta no tiene saldo pendiente.'), { status: 409 });

    // Sin turno abierto no hay caja contra la cual rendir el efectivo.
    if (req.auth.employeeId && !turno) {
      throw Object.assign(new Error('Necesitás abrir tu turno de caja antes de cobrar.'), { status: 409 });
    }

    const { lineas, recargoPagos, resumen } =
      await calcularPagos(req.body?.pagos, aCobrar, req.auth.businessId, t);

    if (lineas.length) {
      await SalePayment.bulkCreate(lineas.map((l) => ({ ...l, saleId: sale.id })), { transaction: t });
    }

    await sale.update({
      estado: 'pagado',
      saldoPendiente: 0,
      medioPago: resumen || req.body?.medioPago || sale.medioPago,
      recargoPagos,
      // El recargo del medio de pago se suma al neto de mercadería; `total`
      // sigue siendo lo vendido, que es de donde salen métricas y facturación.
      totalCobrado: redondear(Number(sale.total) + recargoPagos),
      cobradoEn: new Date(),
      // Quién lo cobró, que no siempre es quien vendió: lo fiado lo puede
      // cobrar otro empleado, y el efectivo va a la caja de ese otro.
      cobradoPorEmployeeId: req.auth.employeeId || null,
      enEspera: false,
      ...(clave ? { claveUltimoCambio: clave } : {}),
    }, { transaction: t });

    // Venta fiada: cobrarla cancela la deuda que había nacido con ella. Va antes que el
    // stock porque el cliente se traba antes que las variantes (como al vender y al anular).
    if (sale.condicionPago === 'cuenta_corriente' && sale.clientId) {
      await registrarMovimiento({
        businessId: req.auth.businessId,
        clientId:   sale.clientId,
        saleId:     sale.id,
        employeeId: req.auth.employeeId || null,
        tipo:       'pago',
        monto:      aCobrar,
        paymentMethodId: lineas.length === 1 ? lineas[0].paymentMethodId : null,
        medioPago:  resumen || null,
        notas:      `Cobro venta ${sale.numero}`,
      }, t);
    }

    // Lo apartado y lo que se va a descontar, trabado de una vez y por id: soltar primero
    // y trabar después cruza el orden con otra caja que vende las mismas prendas (40P01).
    await trabarVenta(sale, sale.stockDescontado ? [] : await SaleItem.findAll({ where: { saleId: sale.id }, transaction: t }), t);

    // Una venta en espera tiene la mercadería apartada: se suelta justo antes de
    // descontarla, dentro de la misma transacción. El UPDATE que libera traba la
    // fila hasta el commit, así que ninguna otra caja puede colarse en el medio.
    await liberarReservaVenta(sale, t);

    // Si la mercadería quedó en el local (una seña, por ejemplo), sale recién
    // ahora. Si ya se la había llevado, el helper no vuelve a descontarla.
    /*
     * Cobrar también puede toparse con que falte stock.
     *
     * Pasa con las fiadas que quedaron señadas: la mercadería no salió al
     * venderla y sale recién ahora, y en el medio pudo haberse vendido en otra
     * caja. Se acepta la misma confirmación que en el punto de venta, porque
     * la situación es idéntica —alguien está mirando la percha— y porque sin
     * esto la venta quedaría cobrada a medias, sin forma de destrabarla desde
     * la pantalla.
     */
    const { avisos: avisosStock = [] } = await descontarStockVenta(sale, t, {
      employeeId: req.auth.employeeId || null,
      motivo: `Cobro venta ${sale.numero}`,
      confirmarAltaStock: req.body?.confirmarAltaStock === true,
    });

    await t.commit();

    const full = await ventaDeCobro(sale.id);
    notifySaleAsync(sale.id, req.auth.businessId);
    res.json(avisosStock.length ? { ...(full.toJSON ? full.toJSON() : full), avisosStock } : full);
  } catch (error) {
    /*
     * El rollback no puede tumbar el servidor.
     *
     * Si la transacción ya murió —un error de SQL la aborta sola—, este
     * rollback falla, y como Express no espera al handler la promesa queda sin
     * manejar y el proceso se cae entero. Un pedido que falla tiene que
     * devolver 500, no dejar sin servicio a todos los negocios.
     */
    await t.rollback().catch(() => {});
    next(error);
  }
};

/*
 * PATCH /api/sales/:id/estado
 *
 * Cambios de estado que no son el cobro. Marcar "pagado" desde acá quedaría
 * sin detalle de medios de pago y sin cancelar la deuda del cliente, así que
 * ese camino es sólo el de arriba.
 */
/*
 * POST /api/sales/:numero/anular
 *
 * Anula una venta y deshace todo lo que dejó: la mercadería vuelve al local
 * del que salió, la plata deja de figurar como cobrada y la deuda del cliente
 * se cancela.
 *
 * Antes esto se hacía con un PATCH de estado. Devolvía el stock, pero dejaba
 * `totalCobrado` con el importe: la venta figuraba anulada y cobrada a la vez,
 * y ese número lo leen las métricas.
 *
 * Dos cosas que NO hace, a propósito:
 *
 *   - No anula una venta facturada con CAE. Ese comprobante ya está en AFIP y
 *     borrarlo de este lado no lo borra de allá: lo que corresponde es una nota
 *     de crédito. Anular en silencio deja al negocio declarando una venta que
 *     su propio sistema dice que no existió.
 *   - No saca la plata de la caja por su cuenta. El arqueo cuenta las ventas
 *     en estado 'pagado', así que al anularla sale sola del turno; si el
 *     efectivo ya se entregó al cliente, eso es un egreso de caja que registra
 *     quien lo entrega.
 */
const anularSale = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const motivo = String(req.body?.motivo || '').trim();
    if (!motivo) {
      throw Object.assign(
        new Error('Poné el motivo de la anulación: es lo que explica la devolución de stock en el historial.'),
        { status: 400 },
      );
    }

    /*
     * Sin `include`: Postgres rechaza `FOR UPDATE` sobre el lado nulo de un
     * LEFT JOIN ("FOR UPDATE cannot be applied to the nullable side of an
     * outer join"), y traer los ítems asociados arma exactamente ese join. En
     * SQL Server pasa sin chistar, así que el error sólo aparece en
     * producción. Los ítems se cargan aparte, dentro de la misma transacción.
     */
    const sale = await Sale.findOne({
      where: dondeVenta(req),
      transaction: t, lock: t.LOCK.UPDATE,
    });
    if (!sale) throw Object.assign(new Error('Venta no encontrada.'), { status: 404 });
    await exigirMismoLocal(sale, req.auth, t);
    if (sale.estado === 'cancelado') {
      throw Object.assign(new Error('Esta venta ya está anulada.'), { status: 409 });
    }

    /*
     * Facturada con CAE: no se toca.
     *
     * El comprobante está autorizado por AFIP y sigue existiendo aunque acá se
     * marque otra cosa. La salida es la nota de crédito.
     */
    const { Invoice } = require('../models');
    // La FACTURA, explícitamente: la venta también puede tener notas de crédito.
    const factura = await Invoice.findOne({
      where: { saleId: sale.id, businessId: req.auth.businessId, clase: 'factura' },
      transaction: t,
    });
    /*
     * Una factura revertida por notas de crédito ya no frena la anulación.
     *
     * El comprobante sigue existiendo en AFIP —eso no cambia— pero su efecto
     * está compensado, que es justamente lo que el mensaje de abajo pedía
     * hacer. Seguir bloqueando después de haber emitido la nota sería mandar a
     * hacer algo y no reconocerlo cuando está hecho.
     */
    let acreditadoDeLaFactura = 0;
    if (factura && factura.cae) {
      const notas = await Invoice.findAll({
        where: { facturaAsociadaId: factura.id, clase: 'nota_credito', cae: { [Op.ne]: null } },
        attributes: ['total'],
        transaction: t,
      });
      acreditadoDeLaFactura = notas.reduce((acc, n) => acc + Number(n.total), 0);
    }
    const revertida = factura && Number(factura.total) - acreditadoDeLaFactura <= 0.01;

    if (factura && factura.cae && !revertida) {
      throw Object.assign(
        new Error(
          `La venta ${sale.numero} está facturada (${factura.numero}, CAE ${factura.cae}). `
          + 'Ese comprobante ya está autorizado en ARCA: para revertirlo hace falta una nota de crédito, '
          + 'no alcanza con anular la venta acá.'
          + (acreditadoDeLaFactura > 0 ? ` Ya tiene notas por ${acreditadoDeLaFactura} de ${factura.total}.` : ''),
        ),
        {
          status: 409,
          detalles: {
            codigo: 'VENTA_FACTURADA', factura: factura.numero, cae: factura.cae,
            facturaId: factura.id, total: Number(factura.total), acreditado: acreditadoDeLaFactura,
          },
        },
      );
    }

    // La deuda de una venta fiada se cancela: el cliente no se llevó nada.
    const pendiente = redondear(sale.saldoPendiente);
    if (sale.condicionPago === 'cuenta_corriente' && sale.clientId && pendiente > 0) {
      await registrarMovimiento({
        businessId: req.auth.businessId,
        clientId:   sale.clientId,
        saleId:     sale.id,
        employeeId: req.auth.employeeId || null,
        tipo:       'pago',
        monto:      pendiente,
        notas:      `Anulación venta ${sale.numero}: ${motivo}`.slice(0, 255),
      }, t);
    }

    // Lo apartado y lo que se va a devolver, trabado de una vez y por id (ver cobrarSale).
    await trabarVenta(sale, sale.stockDescontado ? await SaleItem.findAll({ where: { saleId: sale.id }, transaction: t }) : [], t, { devolver: true });

    // Si estaba en espera, lo apartado vuelve a estar vendible.
    const libero = await liberarReservaVenta(sale, t);

    const devolvio = await devolverStockVenta(sale, t, {
      employeeId: req.auth.employeeId || null,
      motivo: `Anulación venta ${sale.numero}: ${motivo}`.slice(0, 255),
    });

    await sale.update({
      estado: 'cancelado',
      enEspera: false,
      saldoPendiente: 0,
      /*
       * La plata deja de figurar como cobrada. Si el arqueo del turno ya se
       * cerró con ese efectivo adentro, el ajuste es un egreso de caja hecho
       * por quien devuelve el dinero, no un número que se cambie por atrás.
       */
      totalCobrado: 0,
      recargoPagos: 0,
      /*
       * Si era una cotización vieja con número apartado, se suelta.
       *
       * Las cotizaciones nuevas ya no reservan nada, así que esto sólo alcanza
       * a las que quedaron de antes. Se deja porque anular es justamente el
       * momento en que alguien mira una de ésas.
       */
      numeroVenta: sale.tipo === 'cotizacion' ? null : sale.numeroVenta,
      notas: [sale.notas, `ANULADA: ${motivo}`].filter(Boolean).join(' · ').slice(0, 500),
    }, { transaction: t });

    await t.commit();

    const full = await Sale.findByPk(sale.id, {
      include: [{ model: SaleItem, as: 'items', separate: true, order: [['id', 'ASC']] }, { association: 'empleado', attributes: ['id', 'nombre', 'apellido'] }],
    });
    res.json({
      ok: true,
      venta: full,
      devolvioStock: devolvio,
      mensaje: libero
        ? `Venta ${sale.numero} anulada. La mercadería apartada quedó libre.`
        : devolvio
        ? `Venta ${sale.numero} anulada. La mercadería volvió al stock.`
        : `Venta ${sale.numero} anulada. No había stock que devolver: nunca llegó a descontarse.`,
    });
  } catch (error) {
    await t.rollback().catch(() => {});
    next(error);
  }
};

/*
 * PUT /api/sales/:numero
 *
 * Edita una venta: ítems, cliente, descuento, notas y cobro. El número, el
 * empleado que vendió y el local NO cambian. Es lo que permite dejar una venta
 * en espera, retomarla y completarla, y corregir una venta recién cobrada
 * mientras su caja siga abierta.
 *
 * Todo pasa en una transacción, con la venta trabada. El stock no se ajusta con
 * una cuenta de diferencias sino DESHACIENDO y REHACIENDO con las mismas
 * funciones de siempre: se suelta lo apartado (o se devuelve lo descontado) y
 * después se aparta o se descuenta lo nuevo. Como cada paso toma las filas de
 * stock hasta el commit, nadie puede colarse en el medio, y se reusa tal cual
 * la regla de faltantes, los packs y los movimientos por línea.
 *
 * Los precios los calcula siempre el servidor (`armarVenta`).
 */
const editarSale = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const {
      items, clientId, descuentoPct = 0, descuentoMonto, notas, cobrar, enEspera,
      confirmarAltaStock = false, version, condicionPago,
    } = req.body || {};

    if (!version || !Number.isFinite(new Date(version).getTime())) {
      throw Object.assign(new Error('Falta la versión de la venta que estabas viendo: recargala y volvé a intentar.'), { status: 400 });
    }
    if (condicionPago === 'cuenta_corriente') {
      throw Object.assign(new Error('Una venta no se pasa a fiada desde la edición: anulala y hacela de nuevo.'), { status: 400 });
    }

    const clave = claveDe(req.body, req.auth);
    const editor = req.auth.employeeId || null;

    // Mismo criterio que al vender o cobrar: la plata y el stock de un empleado van con su turno.
    // Es lo primero que se traba, en compartido: ver cobrarSale.
    const turnoEditor = editor ? await turnoAbierto(editor, req.auth.businessId, t, { trabar: 'compartido' }) : null;

    // Sin `include`: FOR UPDATE no se lleva bien con el LEFT JOIN (ver anularSale).
    const sale = await Sale.findOne({ where: dondeVenta(req), transaction: t, lock: t.LOCK.UPDATE });
    if (!sale) throw Object.assign(new Error('Venta no encontrada.'), { status: 404 });

    // Reintento de una edición que ya se aplicó: se devuelve lo que quedó, sin editar dos veces.
    if (clave && sale.claveUltimoCambio === clave) {
      await t.rollback();
      return res.json({ ...(await detalleDeVenta({ id: sale.id }, req.auth)), repetida: true });
    }

    // Trabar (en compartido) el turno de quien cobró serializa esta edición contra el cierre de esa caja.
    // Recién se sabe cuál es después de leer la venta; es seguro porque FOR SHARE no se cruza con otra venta.
    const ctx = await contextoEditabilidad([sale], req.auth, t, { trabarTurnos: true });
    const motivo = motivoNoEditable(sale, ctx);
    if (motivo) throw errorNoEditable(motivo, sale, ctx);

    if (new Date(version).getTime() !== new Date(sale.updatedAt).getTime()) {
      throw Object.assign(
        new Error('La venta cambió desde que la abriste (otra caja la modificó). Recargala para ver los datos actuales.'),
        { status: 409, detalles: { codigo: 'VENTA_CAMBIO', version: new Date(sale.updatedAt).toISOString() } },
      );
    }

    if (editor && !turnoEditor) {
      throw Object.assign(new Error('Necesitás abrir tu turno de caja antes de editar ventas.'), { status: 409 });
    }

    const eraCobrada = sale.estado === 'pagado';
    const quedaCobrada = cobrar !== undefined && cobrar !== null;
    if (eraCobrada && cobrar === undefined) {
      throw Object.assign(
        new Error('Decí si la venta sigue cobrada: mandá `cobrar` con los pagos, o `cobrar: null` para dejarla sin cobrar.'),
        { status: 400 },
      );
    }
    if (quedaCobrada && (typeof cobrar !== 'object' || !Array.isArray(cobrar.pagos) || !cobrar.pagos.length)) {
      throw Object.assign(new Error('Para cobrar la venta indicá con qué se paga.'), { status: 400 });
    }
    /*
     * Una pendiente vieja (sin reserva) sigue sin apartar nada salvo que lo pidan.
     * Una cobrada que se deja sin cobrar vuelve a espera: la mercadería queda apartada.
     */
    // Pendiente con el stock ya descontado (cotización convertida con el código viejo): la mercadería salió, no se aparta.
    const yaSalio = sale.stockDescontado && !eraCobrada;
    const quedaEnEspera = !quedaCobrada && !yaSalio && (Boolean(sale.enEspera) || eraCobrada || enEspera === true);

    if (clientId) await clienteDelNegocio(clientId, req.auth.businessId, t);

    const yaEnLaVenta = new Set((await SaleItem.findAll({ where: { saleId: sale.id }, attributes: ['productVariantId'], transaction: t })).map((i) => i.productVariantId));
    const calc = await armarVenta({
      businessId: req.auth.businessId, locationId: sale.locationId, items, descuentoPct, descuentoMonto, yaEnLaVenta,
    }, t);

    const itemsViejos = await SaleItem.findAll({ where: { saleId: sale.id }, transaction: t });

    /*
     * Todas las variantes que se van a tocar, trabadas de una vez y en orden de id.
     *
     * Cualquier venta traba `product_variants` antes que `variant_stocks`. Si acá
     * se soltara primero lo viejo y se trabara lo nuevo a medida que aparece,
     * dos cajas con las mismas prendas se esperarían en cruz.
     */
    const ids = new Set(Object.keys(sale.reservaStock ? JSON.parse(sale.reservaStock) : {}).map(Number));
    if (sale.stockDescontado) for (const x of await salidasDeVenta(itemsViejos, t)) ids.add(x.variantId);
    if (quedaCobrada || quedaEnEspera || yaSalio) for (const id of (await requerimientos(calc.enrichedItems, t)).keys()) ids.add(id);
    await trabarVariantes([...ids], t);

    const motivoStock = `Edición venta ${sale.numero}`;
    await liberarReservaVenta(sale, t);
    if (sale.stockDescontado) await devolverStockVenta(sale, t, { employeeId: editor, motivo: motivoStock });

    // Los movimientos viejos quedan apuntando a líneas que ya no existen: no hay clave foránea y el libro se conserva.
    await SaleItem.destroy({ where: { saleId: sale.id }, transaction: t });
    await SaleItem.bulkCreate(calc.enrichedItems.map((i) => ({ ...i, saleId: sale.id })), { transaction: t });

    await SalePayment.destroy({ where: { saleId: sale.id }, transaction: t });
    const pagos = quedaCobrada ? await calcularPagos(cobrar.pagos, calc.total, req.auth.businessId, t) : null;
    if (pagos?.lineas.length) {
      await SalePayment.bulkCreate(pagos.lineas.map((l) => ({ ...l, saleId: sale.id })), { transaction: t });
    }

    const ahora = new Date();
    await sale.update({
      clientId: clientId === undefined ? sale.clientId : (clientId || null),
      notas: notas === undefined ? sale.notas : notas,
      esMayorista: calc.esMayorista,
      subtotal: calc.subtotal, descuentoPct: calc.pctFinal, descuento: calc.descuento, total: calc.total,
      estado: quedaCobrada ? 'pagado' : 'pendiente',
      saldoPendiente: quedaCobrada ? 0 : calc.total,
      medioPago: quedaCobrada ? (pagos.resumen || null) : null,
      recargoPagos: quedaCobrada ? pagos.recargoPagos : 0,
      totalCobrado: quedaCobrada ? pagos.totalCobrado : 0,
      // Si ya estaba cobrada se queda en el MISMO arqueo: ni la hora ni la caja cambian.
      ...(eraCobrada && quedaCobrada ? {} : {
        cobradoEn: quedaCobrada ? ahora : null,
        cobradoPorEmployeeId: quedaCobrada ? editor : null,
      }),
      enEspera: quedaEnEspera,
      editadaEn: ahora,
      vecesEditada: (Number(sale.vecesEditada) || 0) + 1,
      ...(clave ? { claveUltimoCambio: clave } : {}),
    }, { transaction: t });

    let altas = [];
    let avisosStock = [];
    if (quedaCobrada || yaSalio) {
      ({ altas, avisos: avisosStock = [] } = await descontarStockVenta(sale, t, {
        employeeId: editor, motivo: eraCobrada || yaSalio ? motivoStock : `Cobro venta ${sale.numero}`, confirmarAltaStock,
      }));
    } else if (quedaEnEspera) {
      ({ altas, avisos: avisosStock = [] } = await reservarStockVenta(sale, t, { employeeId: editor, confirmarAltaStock }));
    }

    await t.commit();

    if (!eraCobrada && quedaCobrada) notifySaleAsync(sale.id, req.auth.businessId);

    const full = await detalleDeVenta({ id: sale.id }, req.auth);
    res.json({
      ...full,
      ...(avisosStock.length || calc.avisos.length ? { avisosStock: [...avisosStock, ...calc.avisos] } : {}),
      ...(altas?.length ? {
        altaStock: {
          codigo: 'STOCK_DADO_DE_ALTA',
          mensaje: altas.length === 1
            ? `Se dieron de alta ${altas[0].unidades} unidad(es) de ${altas[0].sku} que no estaban cargadas.`
            : `Se dieron de alta unidades de ${altas.length} artículos que no estaban cargados.`,
          altas,
        },
      } : {}),
    });
  } catch (error) {
    await t.rollback().catch(() => {});
    next(error);
  }
};

/*
 * PATCH /api/sales/:numero/cliente   { clientId: number|null, version }
 *
 * Cambia sólo el cliente, y deja constancia en `sale_cambios`. No toca ítems, pagos,
 * totales, stock ni caja, ni cuenta como edición (vecesEditada/editadaEn). Cambiarlo
 * dos veces seguidas es inocuo, así que no usa clave de operación.
 */
const cambiarClienteSale = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const { clientId, version } = req.body || {};
    if (!version || !Number.isFinite(new Date(version).getTime())) {
      throw Object.assign(new Error('Falta la versión de la venta que estabas viendo: recargala y volvé a intentar.'), { status: 400 });
    }
    if (clientId !== null && !(Number.isInteger(clientId) && clientId > 0)) {
      throw Object.assign(new Error('Indicá el cliente, o null para dejar la venta sin cliente.'), { status: 400 });
    }

    // Sin `include`: FOR UPDATE no se lleva bien con el LEFT JOIN (ver anularSale).
    const sale = await Sale.findOne({ where: dondeVenta(req), transaction: t, lock: t.LOCK.UPDATE });
    if (!sale) throw Object.assign(new Error('Venta no encontrada.'), { status: 404 });

    const ctx = await contextoEditabilidad([sale], req.auth, t);
    const motivo = motivoClienteNoEditable(sale, ctx);
    if (motivo) throw errorClienteNoEditable(motivo, sale, ctx);

    if (new Date(version).getTime() !== new Date(sale.updatedAt).getTime()) {
      throw Object.assign(
        new Error('La venta cambió desde que la abriste (otra caja la modificó). Recargala para ver los datos actuales.'),
        { status: 409, detalles: { codigo: 'VENTA_CAMBIO', version: new Date(sale.updatedAt).toISOString() } },
      );
    }

    if ((sale.clientId || null) === clientId) {
      await t.rollback();
      return res.json(await detalleDeVenta({ id: sale.id }, req.auth));
    }

    // El nombre se guarda en el registro: si después borran al cliente, el historial sigue diciendo quién era.
    const datosDe = async (id) => {
      if (!id) return { id: null, nombre: null };
      const c = await Client.findOne({ where: { id, businessId: req.auth.businessId }, attributes: ['id', 'nombre', 'apellido'], transaction: t });
      return c ? { id: c.id, nombre: [c.nombre, c.apellido].filter(Boolean).join(' ') } : null;
    };
    const despues = await datosDe(clientId);
    if (!despues) throw Object.assign(new Error('El cliente no pertenece a este negocio.'), { status: 400 });
    const antes = (await datosDe(sale.clientId)) || { id: sale.clientId, nombre: null };

    await sale.update({ clientId }, { transaction: t });
    await SaleCambio.create({
      saleId: sale.id, businessId: sale.businessId, employeeId: req.auth.employeeId || null, campo: 'cliente',
      antes: JSON.stringify(antes), despues: JSON.stringify(despues),
    }, { transaction: t });
    await t.commit();

    res.json(await detalleDeVenta({ id: sale.id }, req.auth));
  } catch (error) {
    await t.rollback().catch(() => {});
    next(error);
  }
};

/*
 * Los únicos estados que una venta puede tener.
 *
 * Sin esta lista se guardaba cualquier texto: un PATCH con estado "banana"
 * devolvía 200 y dejaba la venta en un estado que ninguna pantalla sabe
 * dibujar y que ningún filtro encuentra. Peor todavía, salía del arqueo de
 * caja —que busca 'pagado'— sin quedar como cancelada.
 */
const ESTADOS_VENTA = ['pendiente', 'pagado', 'cancelado'];

const updateSaleStatus = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const { estado } = req.body;
    if (!ESTADOS_VENTA.includes(estado)) {
      throw Object.assign(
        new Error(`Estado inválido. Los posibles son: ${ESTADOS_VENTA.join(', ')}.`),
        { status: 400 }
      );
    }
    if (estado === 'pagado') {
      throw Object.assign(
        new Error('Para cobrar una venta usá el cobro, que registra con qué se pagó.'),
        { status: 400 }
      );
    }
    if (estado === 'cancelado') {
      throw Object.assign(
        new Error('Para anular una venta usá la anulación, que pide el motivo y devuelve el stock.'),
        { status: 400 }
      );
    }

    const sale = await Sale.findOne({
      where: dondeVenta(req),
      transaction: t, lock: t.LOCK.UPDATE,
    });
    if (!sale) throw Object.assign(new Error('Venta no encontrada.'), { status: 404 });
    await exigirMismoLocal(sale, req.auth, t);

    // Una anulada ya devolvió el stock y dejó sus pagos: pasarla a pendiente y cobrarla de nuevo duplicaría los pagos y el arqueo.
    if (sale.estado === 'cancelado') {
      throw Object.assign(new Error('Una venta anulada no se reabre: hacela de nuevo.'), { status: 409 });
    }

    /*
     * Una venta cobrada no se reabre por acá.
     *
     * Este endpoint bloquea pasar A 'pagado' y A 'cancelado', pero dejaba
     * salir DE 'pagado' hacia 'pendiente' sin tocar nada más. La venta quedaba
     * pendiente con saldoPendiente en cero, y como el cobro calcula
     * `saldoPendiente || total`, volvía a cobrar el total entero y agregaba
     * otra tanda de líneas de pago sobre las que ya estaban: el arqueo contaba
     * la misma plata dos veces.
     *
     * Si el cobro estuvo mal, lo que corresponde es anular —que devuelve el
     * stock, cancela la deuda y deja constancia del motivo—, no dejar la venta
     * a mitad de camino entre cobrada y pendiente.
     */
    if (sale.estado === 'pagado') {
      throw Object.assign(
        new Error('Esta venta ya está cobrada. Si el cobro estuvo mal, anulala: cambiarle el estado a mano dejaría la plata contada dos veces.'),
        { status: 409 },
      );
    }

    await sale.update({ estado }, { transaction: t });
    await t.commit();

    const full = await Sale.findByPk(sale.id, {
      include: [{ model: SaleItem, as: 'items' }, { association: 'empleado', attributes: ['id', 'nombre', 'apellido'] }],
    });
    res.json(full);
  } catch (error) {
    /*
     * El rollback no puede tumbar el servidor.
     *
     * Si la transacción ya murió —un error de SQL la aborta sola—, este
     * rollback falla, y como Express no espera al handler la promesa queda sin
     * manejar y el proceso se cae entero. Un pedido que falla tiene que
     * devolver 500, no dejar sin servicio a todos los negocios.
     */
    await t.rollback().catch(() => {});
    next(error);
  }
};

// POST /api/sales/cotizacion/:numero/convertir
// Convierte una cotización en venta sin facturar
/*
 * POST /api/sales/cotizacion/:numero/convertir
 *
 * Pasa un presupuesto a venta: comprueba el stock, lo descuenta y le da número
 * de venta.
 *
 * Antes esto sólo cambiaba `tipo` de cotizacion a venta. Nada más. La
 * cotización se puede hacer sin stock —es justamente para lo que sirve, cotizar
 * algo que todavía no llegó—, así que convertirla sin mirar dejaba la venta
 * hecha, la mercadería sin descontar y el inventario diciendo que había una
 * prenda que ya se había entregado. La diferencia recién aparecía contando a
 * mano.
 *
 * El stock sale acá y no al cobrar: convertir un presupuesto en venta es el
 * momento en que el cliente se lleva la mercadería, aunque pague después.
 */
/*
 * POST /api/sales/cotizacion/:numero/convertir  →  410 Gone
 *
 * Las cotizaciones ya no se convierten en venta.
 *
 * Se dejó la ruta respondiendo en vez de borrarla porque la pantalla vieja
 * puede seguir abierta en el navegador de alguien: sin esto le llegaría un 404
 * "cotización no encontrada", que manda a buscar el problema en el lugar
 * equivocado. Esto le dice qué cambió y qué hacer en su lugar.
 *
 * Cuando ya no queden pestañas viejas dando vueltas, esto se borra.
 */
const convertQuoteToSale = async (req, res) => {
  res.status(410).json({
    message: 'Las cotizaciones ya no se convierten en venta: son sólo presupuestos. '
      + 'Cargá la venta desde el punto de venta.',
    codigo: 'CONVERSION_DISCONTINUADA',
  });
};

// GET /api/sales/:numero/ticket → devuelve PDF de ticket 80mm inline
const downloadTicket = async (req, res, next) => {
  try {
    const sale = await Sale.findOne({
      where: dondeVenta(req),
      // `pagos` alimenta el desglose por medio de pago del ticket.
      include: [
        { model: SaleItem, as: 'items', separate: true, order: [['id', 'ASC']] },
        { association: 'cliente' },
        { association: 'pagos', separate: true, order: [['id', 'ASC']] },
      ],
    });
    if (!sale) return res.status(404).json({ message: 'Venta no encontrada.' });

    const business = await Business.findByPk(req.auth.businessId);
    const emisor   = await BusinessCuit.findOne({ where: { businessId: req.auth.businessId, esPrincipal: true } })
                  || await BusinessCuit.findOne({ where: { businessId: req.auth.businessId } });

    const pdfPath = await generateSaleTicketPdf(sale.toJSON(), sale.items.map(i => i.toJSON()), business.toJSON(), {
      cliente: sale.cliente?.toJSON() || null,
      emisor:  emisor?.toJSON()       || null,
    });
    const abs = path.resolve(pdfPath);
    res.download(abs, `ticket-${sale.numero.replace(/\//g, '-')}.pdf`);
  } catch (error) { next(error); }
};

module.exports = { getSales, getSale, createSale, editarSale, cambiarClienteSale, cobrarSale, updateSaleStatus, anularSale, convertQuoteToSale, downloadTicket,
  // Para scripts/test-avisos-venta.cjs.
  notifySaleAsync };
