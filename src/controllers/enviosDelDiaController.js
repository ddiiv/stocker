/*
 * Envíos del Día, por HTTP.
 *
 *   GET  /api/envios/del-dia       → la jornada: paquetes + consolidado de picking
 *   GET  /api/envios/del-dia/pdf   → la misma jornada en A4, para llevar al depósito
 *   POST /api/envios/:id/despachar → el paquete salió: la reserva se hace egreso
 *   POST /api/envios/:id/faltante  → no se encontró la mercadería
 *
 * El negocio SIEMPRE sale de la sesión, nunca del pedido: si viniera de afuera,
 * cualquiera con una cuenta podría leer los envíos —y los datos del comprador—
 * de otro negocio.
 */

const { Op } = require('sequelize');
const envios = require('../services/enviosDelDiaService');
const { generarPickingPdf } = require('../services/pickingPdfService');
const mlPedidos = require('../services/mercadolibrePedidosService');
const {
  Business, BusinessLocation, PedidoPlataforma,
} = require('../models');
const cuentasMl = require('../services/mercadolibreCuentasService');

const getDelDia = async (req, res, next) => {
  try {
    const jornada = await envios.delDia(req.auth.businessId, {
      fecha: req.query.fecha || null,
      locationId: req.query.locationId ? Number(req.query.locationId) : null,
      envioTipo: req.query.envioTipo || null,
      incluirDespachados: req.query.incluirDespachados === '1',
      // Cuántos días hacia adelante: 0 es sólo hoy. El servicio lo acota a 30.
      diasAdelante: req.query.diasAdelante ? Number(req.query.diasAdelante) : 0,
      // Cuántos días hacia atrás. El servicio nunca baja de 30.
      diasAtras: req.query.diasAtras ? Number(req.query.diasAtras) : null,
      filtro: req.query.filtro || null,
      mlAccountIds: cuentasMl.alcanceDe(req.auth),
    });
    res.json(cuentasMl.paraElAlcance(req.auth, jornada));
  } catch (e) { next(e); }
};

/*
 * La jornada impresa.
 *
 * Va en A4 y no en ticket: esto se lleva en la mano por el depósito, se apoya
 * en una mesa y se tacha con birome. Un rollo térmico de 80mm no entra en una
 * tablilla y se borra con el calor de la camioneta.
 */
const getPdf = async (req, res, next) => {
  try {
    const jornada = await envios.delDia(req.auth.businessId, {
      fecha: req.query.fecha || null,
      locationId: req.query.locationId ? Number(req.query.locationId) : null,
      envioTipo: req.query.envioTipo || null,
      incluirDespachados: req.query.incluirDespachados === '1',
      // Cuántos días hacia adelante: 0 es sólo hoy. El servicio lo acota a 30.
      diasAdelante: req.query.diasAdelante ? Number(req.query.diasAdelante) : 0,
      // Cuántos días hacia atrás. El servicio nunca baja de 30.
      diasAtras: req.query.diasAtras ? Number(req.query.diasAtras) : null,
      filtro: req.query.filtro || null,
      mlAccountIds: cuentasMl.alcanceDe(req.auth),
    });

    const negocio = await Business.findByPk(req.auth.businessId, {
      attributes: ['id', 'nombreNegocio'],
    });
    const local = req.query.locationId
      ? await BusinessLocation.findOne({
        where: { id: Number(req.query.locationId), businessId: req.auth.businessId },
        attributes: ['id', 'nombre'],
      })
      : null;

    const pdf = await generarPickingPdf(jornada, {
      nombreNegocio: negocio?.nombreNegocio || 'Stocker',
      local: local?.nombre || null,
    });

    /*
     * Se sirve desde memoria y no desde disco: en Railway el filesystem es
     * efímero y un archivo escrito hace dos deploys ya no está. Es lo mismo que
     * hace la lista de precios de evento.
     */
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition',
      `inline; filename="picking-${new Date(jornada.fecha).toISOString().slice(0, 10)}.pdf"`);
    // Para que la pantalla pueda decir cuántos paquetes trae sin abrirlo.
    res.setHeader('X-Paquetes', String(jornada.resumen.paquetes));
    res.setHeader('X-Unidades', String(jornada.resumen.unidades));
    res.send(pdf);
  } catch (e) { next(e); }
};

const postDespachar = async (req, res, next) => {
  try {
    const r = await envios.despachar({
      pedidoId: Number(req.params.id),
      businessId: req.auth.businessId,
      employeeId: req.auth.employeeId || null,
      completar: true,
    });
    res.json({
      ok: true,
      ajustes: r.ajustes || [],
      repetido: r.repetido,
      unidades: r.movidas,
      ventas: r.ventas,
      mensaje: r.repetido
        ? 'Este paquete ya estaba despachado.'
        : `Paquete despachado: salieron ${r.movidas} unidad(es) del stock`
          + (r.ventas > 1 ? `, de ${r.ventas} ventas que van en el mismo envío.` : '.'),
    });
  } catch (e) { next(e); }
};

const postFaltante = async (req, res, next) => {
  try {
    const pedido = await envios.marcarFaltante({
      pedidoId: Number(req.params.id),
      businessId: req.auth.businessId,
      nota: req.body?.nota || null,
      employeeId: req.auth.employeeId || null,
    });
    res.json({
      ok: true,
      pedido,
      /*
       * Se dice explícitamente que el stock no se tocó. Quien marca el faltante
       * necesita saber que el sistema sigue creyendo que la prenda está: si no,
       * asume que quedó ajustado y nadie hace el recuento.
       */
      mensaje: 'Quedó marcado como faltante. El stock no se modificó: '
        + 'la mercadería nunca salió, así que la diferencia se resuelve con un recuento.',
    });
  } catch (e) { next(e); }
};

/*
 * POST /api/envios/despachar-varios
 *
 * Body: { pedidoIds: [1, 2, 3] }
 *
 * Con quince cajas armadas, tocar quince botones y esperar quince respuestas es
 * la mitad del tiempo de cerrar la jornada.
 *
 * Se contesta 200 aunque alguno falle, con la lista de cuáles: un 500 haría
 * pensar que no salió ninguno cuando en realidad salieron catorce, y rehacerlos
 * todos descontaría stock de nuevo.
 */
const postDespacharVarios = async (req, res, next) => {
  try {
    const r = await envios.despacharVarios({
      pedidoIds: Array.isArray(req.body?.pedidoIds) ? req.body.pedidoIds : [],
      businessId: req.auth.businessId,
      employeeId: req.auth.employeeId || null,
    });

    const salieron = r.despachados.filter((d) => !d.repetido).length;
    const repetidos = r.despachados.filter((d) => d.repetido).length;
    const partes = [];
    if (salieron) partes.push(`${salieron} paquete(s) despachado(s), ${r.unidades} unidad(es)`);
    if (repetidos) partes.push(`${repetidos} ya estaba(n) despachado(s)`);
    if (r.fallaron.length) partes.push(`${r.fallaron.length} no se pudo(ieron)`);
    if (r.ajustes.length) {
      partes.push(`Se corrigió el stock de ${r.ajustes.length} línea(s): `
        + r.ajustes.map((a) => `${a.sku}${a.variante ? ` (${a.variante})` : ''} en ${a.local || 'el local'}: `
          + `había ${a.habia}, pedían ${a.pide}`).join('; '));
    }

    return res.json({
      ok: r.fallaron.length === 0,
      ...r,
      mensaje: partes.join(' · ') || 'No había nada para despachar.',
    });
  } catch (e) { return next(e); }
};

/*
 * GET /api/envios/etiquetas?envioIds=1,2,3
 *
 * Las etiquetas de despacho de Mercado Libre, en un PDF.
 *
 * Los ids se comprueban contra los pedidos DE ESTE NEGOCIO antes de pedírselos
 * a ML. El token es nuestro: sin ese filtro, mandar el id de envío de otro
 * vendedor de la misma cuenta imprimiría una etiqueta que no corresponde, y con
 * los datos del comprador adentro.
 */
const getEtiquetas = async (req, res, next) => {
  try {
    const pedidos = String(req.query.envioIds || '')
      .split(',').map((x) => x.trim()).filter(Boolean);
    if (!pedidos.length) {
      return res.status(400).json({ message: 'Elegí al menos un envío.' });
    }

    // Un revendedor sólo ve (y pide etiquetas de) sus cuentas.
    const cuentas = await cuentasMl.cuentasDelAlcance(req);
    if (!cuentas.some((c) => c.refreshToken)) {
      return res.status(409).json({
        message: 'No hay ninguna cuenta de Mercado Libre conectada. Conectala en Integraciones.',
      });
    }

    const propios = await PedidoPlataforma.findAll({
      where: {
        businessId: req.auth.businessId,
        plataforma: 'mercadolibre',
        envioId: { [Op.in]: pedidos },
        ...cuentasMl.filtroDeAlcance(req.auth),
      },
      attributes: ['envioId', 'mlAccountId'],
    });
    if (!propios.some((p) => p.envioId)) {
      return res.status(404).json({
        message: 'Ninguno de esos envíos es de este negocio.',
      });
    }

    /*
     * Un PDF por cuenta: la etiqueta se pide con el token del vendedor de esa venta, y no hay forma de unir
     * PDF de cuentas distintas sin sumar una librería. Lo que quedó sin cuenta (de antes de las cuentas
     * múltiples) es de la principal. Con `?cuentaId=` sale el de esa cuenta; sin él, si los envíos son de
     * una sola cuenta sale ése y, si son de varias, un 409 con el reparto para pedir uno por cuenta.
     */
    const principalId = (await cuentasMl.cuentaPrincipal(req.auth.businessId))?.id ?? null;
    const porCuenta = new Map();
    let huerfanos = 0;
    for (const p of propios) {
      if (!p.envioId) continue;
      // Sólo cuentas que siguen conectadas: la de un envío viejo puede haberse desconectado (y sin cuenta = la principal).
      const id = p.mlAccountId || principalId;
      if (!cuentas.some((c) => c.id === id)) { huerfanos += 1; continue; }
      if (!porCuenta.has(id)) porCuenta.set(id, new Set());
      porCuenta.get(id).add(p.envioId);
    }
    if (!porCuenta.size && huerfanos) {
      return res.status(409).json({ message: 'Esos envíos son de una cuenta de Mercado Libre que ya no está conectada.' });
    }
    // `?cuentaId=abc` o `0` no es "no mandé nada": es una cuenta que no existe.
    const crudo = req.query.cuentaId;
    let elegida = crudo === undefined || crudo === '' ? null : Number(crudo);
    if (elegida !== null && !cuentas.some((c) => c.id === elegida)) {
      return res.status(404).json({ message: 'Esa cuenta de Mercado Libre no existe en tu negocio.' });
    }
    if (elegida === null) {
      if (porCuenta.size > 1) {
        return res.status(409).json({
          message: 'Esos envíos son de varias cuentas de Mercado Libre: pedí las etiquetas de a una cuenta.',
          codigo: 'VARIAS_CUENTAS',
          cuentas: [...porCuenta].map(([id, envios]) => ({
            cuentaId: id, nombre: cuentasMl.nombreDe(cuentas.find((c) => c.id === id)), envioIds: [...envios],
          })),
        });
      }
      [elegida] = [...porCuenta.keys()];
    }
    const cuenta = cuentas.find((c) => c.id === elegida);
    const ids = [...(porCuenta.get(elegida) || [])];
    if (!ids.length) {
      return res.status(404).json({ message: 'Ninguno de esos envíos es de esa cuenta.' });
    }
    if (!cuenta.refreshToken) {
      return res.status(409).json({
        message: 'No hay ninguna cuenta de Mercado Libre conectada. Conectala en Integraciones.',
      });
    }

    const pdf = await mlPedidos.traerEtiquetas(cuenta, ids);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition',
      `inline; filename="etiquetas-${ids.length}.pdf"`);
    // Para que la pantalla pueda avisar si alguno quedó afuera sin abrir el PDF.
    res.setHeader('X-Etiquetas', String(ids.length));
    res.setHeader('X-Cuenta', String(cuenta.id));
    return res.send(pdf);
  } catch (e) {
    if (e.status) return res.status(e.status).json({ message: e.message });
    return next(e);
  }
};


/*
 * POST /api/envios/sincronizar
 *
 * Reconcilia los envíos con Mercado Libre. La pantalla lo pide cada vez que se
 * abre, y el servidor decide si vale la pena: si se hizo hace menos de un
 * minuto contesta `omitido` sin tocar nada. `forzar` —el botón— baja ese freno
 * a diez segundos, sin sacarlo: apretarlo diez veces seguidas no son diez
 * rondas contra la API de ML.
 *
 * Un error de ML vuelve con su mensaje y un 502, no como 500: "venció el acceso
 * a Mercado Libre, reconectá la cuenta" dice qué hacer, y la pantalla lo
 * muestra tal cual sin tapar la jornada.
 */
const postSincronizar = async (req, res, next) => {
  try {
    const forzar = req.query.forzar === '1' || req.body?.forzar === true;
    // Se reconcilia una cuenta (`?cuentaId=`) o, sin pedirla, todas las del negocio: la jornada las mezcla.
    // `?cuentaId=` se valida contra el negocio y el alcance (un revendedor sólo puede pedir las suyas).
    const cuentaId = req.query.cuentaId ? (await cuentasMl.cuentaDePedido(req)).id : null;
    if (cuentaId) return res.json(await mlPedidos.reconciliarEnvios(req.auth.businessId, { forzar, cuentaId }));
    const todas = await cuentasMl.cuentasDelAlcance(req);
    if (!todas.length && cuentasMl.alcanceDe(req.auth)) return res.json({ omitido: true, motivo: 'sin_cuentas' });
    // Con una sola cuenta se la pide por id: sin él se tomaría la principal del negocio, que para un revendedor es ajena.
    if (todas.length < 2) return res.json(await mlPedidos.reconciliarEnvios(req.auth.businessId, { forzar, ...(todas[0] ? { cuentaId: todas[0].id } : {}) }));
    const resultados = [];
    for (const c of todas) resultados.push(await mlPedidos.reconciliarEnvios(req.auth.businessId, { forzar, cuentaId: c.id }).catch((e) => ({ omitido: true, motivo: 'error', error: e.message })));
    // Un solo contestar: los cambios se suman y, si alguna cuenta falló, se dice.
    const hechas = resultados.filter((r) => !r.omitido);
    const cambios = {};
    for (const r of hechas) for (const [k, v] of Object.entries(r.cambios || {})) cambios[k] = (cambios[k] || 0) + (Number(v) || 0);
    return res.json({
      omitido: !hechas.length, motivo: hechas.length ? undefined : resultados[0]?.motivo,
      sincronizadoEn: hechas[0]?.sincronizadoEn, cambios, errores: hechas.reduce((n, r) => n + (r.errores || 0), 0),
      cuentas: resultados.length,
    });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ message: e.message });
    next(e);
  }
};

module.exports = {
  getDelDia, getPdf, postDespachar, postDespacharVarios, postFaltante, getEtiquetas, postSincronizar };
