/*
 * Eliminar una variante es darla de BAJA, nunca borrar la fila.
 *
 * El DELETE de antes se llevaba en cascada su historial de movimientos y su
 * stock, dejaba las ventas sin ítem y un pedido online pendiente sin nada que
 * despachar ni cancelar. Con la baja la fila queda (activo = false), así que el
 * pedido se puede seguir despachando o cancelando por id.
 */
const sequelize = require('../config/database');
const { ProductVariant, VariantStock, PackComponente } = require('../models');
const stockService = require('./stockService');
const ml = require('./mercadolibreService');
const { codigoDeBaja, LARGO } = require('../utils/codigoDeBaja');
const { log } = require('../utils/logger');

const ESPERA_ML_MS = 20_000;

/** La baja en la base, en una transacción. `variant` viene con su producto. Devuelve las unidades apartadas que conserva. */
async function bajaEnBase(variant, { businessId, employeeId = null }) {
  const sku = variant.sku;
  let apartadas = 0;
  await sequelize.transaction(async (t) => {
    // Un pack activo que la lleva adentro seguiría vendiendo una prenda eliminada.
    const usos = await PackComponente.findAll({ where: { componenteVariantId: variant.id }, transaction: t });
    const pack = usos.length && await ProductVariant.findOne({ where: { id: usos.map((u) => u.packVariantId), activo: true }, transaction: t });
    if (pack) {
      throw Object.assign(new Error(`Esta variante es parte del pack ${pack.sku}. Sacala del pack (o eliminá el pack) y volvé a intentar.`), { status: 409 });
    }
    // Lo apartado para un pedido online se queda; el resto sale con su movimiento, para que ningún total lo siga contando.
    // Los packs y los productos de evento no llevan stock propio.
    if (!variant.esPack && !variant.producto.esFeria) {
      const filas = await VariantStock.findAll({ where: { productVariantId: variant.id }, transaction: t, lock: t.LOCK.UPDATE });
      for (const f of filas) {
        const reservado = Number(f.reservado) || 0;
        apartadas += reservado;
        if (Number(f.stock) !== reservado) {
          await stockService.mover({
            variantId: variant.id, businessId, locationId: f.locationId, fijar: reservado,
            tipo: 'ajuste', motivo: `Baja de la variante ${sku}`, employeeId, transaction: t, permitirNegativo: true,
          });
        }
      }
    }
    await variant.update({
      activo: false, sku: codigoDeBaja(sku, variant.id, LARGO.variante), codigoBarras: null,
      sincronizadoCon: null, sincronizadoEn: null, pausadoEnMl: null,
    }, { transaction: t });
  });
  return apartadas;
}

const avisoApartadas = (n) => `Tenía ${n} unidad(es) apartada(s) para pedidos online: el pedido sigue en Envíos del Día para despacharlo o cancelarlo.`;

/** `variant` viene con su producto. Devuelve { apartadas, avisos }. */
async function darDeBaja(variant, { businessId, employeeId = null }) {
  const sku = variant.sku;
  const apartadas = await bajaEnBase(variant, { businessId, employeeId });

  // Sin importar si había stock que mover: la tienda (isu) tiene que enterarse ya y no en su próxima revisión.
  await stockService.avisarCambioDeStock(businessId, variant.id);

  const avisos = [];
  if (apartadas) avisos.push(avisoApartadas(apartadas));
  // Ya no está en Stocker, así que la sincronización no la va a tocar más: el cero se manda ahora.
  avisos.push(...await cerosEnMl(businessId, sku));
  return { apartadas, avisos };
}

/*
 * Varias bajas de una: una transacción por variante (la que está en un pack no frena a las demás) y, al final, UN aviso
 * a los canales y UN recorrido de ML para todo el lote. `darDeBaja` en bucle listaría la cuenta de ML una vez por variante.
 */
async function darDeBajaLote(variantes, { businessId, employeeId = null }) {
  const hechas = [];
  const fallidas = [];
  let apartadas = 0;
  // Los packs primero: si el componente sale antes, la baja del pack lo encontraría en uso.
  for (const v of [...variantes].sort((a, b) => Number(b.esPack) - Number(a.esPack))) {
    const sku = v.sku; // la baja se lo cambia, y es con éste que está publicado en ML
    try {
      apartadas += await bajaEnBase(v, { businessId, employeeId });
      hechas.push({ id: v.id, sku });
    } catch (e) {
      if (!e.status) log.error('baja-variante', 'falló una baja del lote', { businessId, variantId: v.id, motivo: e.message?.slice(0, 200) });
      fallidas.push({ variantId: v.id, sku, motivo: e.status ? e.message : 'No se pudo eliminar.' });
    }
  }
  // Sin sku: ese SKU ya no existe (la baja lo cambió) y a ML se le avisa con el cero de abajo.
  await stockService.avisarLote(businessId, hechas.map(({ id }) => ({ id })));
  const avisos = [];
  if (apartadas) avisos.push(avisoApartadas(apartadas));
  const skus = hechas.map((h) => h.sku).filter(Boolean);
  if (skus.length) avisos.push(...await cerosEnMl(businessId, skus));
  return { eliminadas: hechas.length, fallidas, apartadas, avisos };
}

/*
 * Pone en 0 en ML (en todas las cuentas) lo publicado de unos SKU que ya no se sincronizan. Devuelve los avisos.
 * El proxy del front corta a los 30 s: si ML demora, se contesta igual y el cero termina solo.
 */
async function cerosEnMl(businessId, skus) {
  const lista = [].concat(skus);
  const avisos = [];
  try {
    const enMl = ml.dejarEnCero(businessId, lista);
    let reloj;
    const demora = new Promise((listo) => { reloj = setTimeout(listo, ESPERA_ML_MS, null); });
    const r = await Promise.race([enMl, demora]).finally(() => clearTimeout(reloj));
    if (r) avisos.push(...r);
    else {
      enMl.then((a) => log.warn('baja-variante', 'cero en ML terminado tarde', { businessId, skus: lista.length, avisos: a.join(' · ').slice(0, 400) }))
        .catch((e) => log.error('baja-variante', 'no se pudo poner en cero en ML', { businessId, skus: lista.length, motivo: e.message?.slice(0, 300) }));
      avisos.push('Mercado Libre está demorando: revisá en unos minutos que haya quedado en 0 (si no, pausalo a mano).');
    }
  } catch (e) {
    avisos.push(`Se eliminó, pero no se pudo revisar Mercado Libre (${e.message}). Si está publicado, pausalo a mano.`);
  }
  return avisos;
}

module.exports = { darDeBaja, darDeBajaLote, cerosEnMl };
