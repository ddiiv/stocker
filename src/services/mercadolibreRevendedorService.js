/*
 * El revendedor de Mercado Libre: un usuario del negocio con alcance de cuentas (Employee.mlAccountIds).
 *
 * Tres cosas:
 *   · validar a quién se le puede dar ese alcance (cuentas del negocio, cargo sin permisos de más);
 *   · el stock que ve (cantidades de lo que puede vender, nunca costos);
 *   · el reporte de liquidación de una cuenta: lo que el dueño le cobra por lo despachado, a precio mayorista.
 *
 * El candado que corta todo lo demás está en middleware/auth (config/alcanceRevendedor).
 */

const { Op } = require('sequelize');
const {
  MercadoLibreAccount, PedidoPlataforma, PedidoPlataformaItem, ProductVariant, Product, Role, Client,
} = require('../models');
const { CLAVES, NIVELES, nivelDe } = require('../config/permisos');
const cuentasMl = require('./mercadolibreCuentasService');
const stockService = require('./stockService');
const { variantesPublicables, cantidadesPublicables } = require('./stockPublicableService');
const precios = require('./precioService');
const { ejesDe } = require('./tiendaService');

const error = (status, mensaje) => Object.assign(new Error(mensaje), { status });

// ── A quién se le da el alcance ───────────────────────────────────

/*
 * Lo más que puede tener el cargo de un revendedor. Stock y depósito/reposición (que heredan de stock) sólo en
 * ver: el candado de requireAuth igual le cierra esas rutas, pero un cargo con ventas, caja o costos no es el
 * cargo de un revendedor y se rechaza acá en vez de quedar "protegido por el candado".
 */
const TOPE_DEL_CARGO = { stock: 'ver', integraciones: 'editar', deposito: 'ver', reposicion: 'ver' };

/** Los módulos en que el cargo da más de lo que corresponde a un revendedor. */
function permisosDeMas(permisos) {
  return CLAVES.filter((k) => NIVELES[nivelDe(permisos, k)] > NIVELES[TOPE_DEL_CARGO[k] || 'ninguno']);
}

/** El cargo del empleado no puede tener permisos de más. Sin cargo no tiene ninguno: se acepta. */
async function exigirCargoDeRevendedor(roleId, businessId) {
  if (!roleId) return;
  const rol = await Role.findOne({ where: { id: roleId, businessId }, attributes: ['id', 'nombre', 'permisos'] });
  if (!rol) throw error(400, 'El cargo indicado no pertenece a este negocio.');
  const demas = permisosDeMas(rol.permisos);
  if (demas.length) {
    throw error(400, `El cargo "${rol.nombre}" tiene permisos que un revendedor no puede tener (${demas.join(', ')}). `
      + 'Un revendedor sólo puede tener stock (ver) e integraciones.');
  }
}

/** Las cuentas pedidas, validadas contra el negocio. Devuelve los ids sin repetir; una lista vacía no vale. */
async function validarCuentas(businessId, ids) {
  if (!Array.isArray(ids) || !ids.length) throw error(400, 'Elegí al menos una cuenta de Mercado Libre (o mandá null para quitarle el alcance).');
  const pedidas = [...new Set(ids.map(Number))];
  if (pedidas.some((n) => !Number.isInteger(n) || n <= 0)) throw error(400, 'Hay un id de cuenta que no es válido.');
  const propias = await MercadoLibreAccount.count({ where: { businessId, id: { [Op.in]: pedidas } } });
  if (propias !== pedidas.length) throw error(400, 'Alguna de las cuentas no es de este negocio.');
  return pedidas;
}

/*
 * El `mlAccountIds` que queda al crear o editar a un empleado, validado.
 *
 *   body.mlAccountIds  indefinido = no se toca · null = vuelve a ver todo · [ids] = revendedor de esas cuentas
 *   actual             el empleado que se edita (null al crearlo)
 *
 * El cargo que va a quedar se mira siempre que el resultado sea un revendedor: cambiarle el cargo a uno que ya lo
 * es también pasa por acá.
 */
async function alcanceDeEmpleado(body, businessId, actual = null) {
  const patch = {};
  let resultante = actual?.mlAccountIds ?? null;
  if (body?.mlAccountIds !== undefined) {
    resultante = body.mlAccountIds === null ? null : await validarCuentas(businessId, body.mlAccountIds);
    patch.mlAccountIds = resultante;
  }
  if (resultante) {
    const roleId = body?.roleId !== undefined ? (body.roleId || null) : actual?.roleId ?? null;
    await exigirCargoDeRevendedor(roleId, businessId);
  }
  return patch;
}

// ── El stock que ve ───────────────────────────────────────────────

/*
 * Lo que la cuenta puede vender, variante por variante: lo disponible en los locales que abastecen online menos
 * el margen y el colchón de la cuenta (el mismo número que se le publica en ML). Con su precio mayorista, que es
 * su base de precio. Nunca el costo ni el stock de los locales.
 */
async function stockDeLaCuenta(cuenta, { buscar = '', pagina = 1, porPagina = 100 } = {}) {
  const locales = await stockService.localesQueAbastecenOnline(cuenta.businessId);
  const variantes = await variantesPublicables(cuenta.businessId, { soloActivas: true, cuenta });
  const q = String(buscar || '').trim().toLowerCase();
  // Se filtra, se ordena y se corta la página ANTES de contar el stock: no depende de él y con 30.000 variantes es el costo.
  const todas = variantes
    .map((v) => ({ v, ...ejesDe(v) }))
    .filter(({ v, color, talle }) => !q || [v.sku, v.producto.titulo, v.producto.skuAgrupador, color, talle].some((x) => String(x || '').toLowerCase().includes(q)))
    .sort((a, b) => String(a.v.producto.titulo).localeCompare(String(b.v.producto.titulo)) || String(a.v.sku).localeCompare(String(b.v.sku)));
  const por = Math.min(Math.max(Number(porPagina) || 100, 1), 500);
  const pag = Math.max(Number(pagina) || 1, 1);
  const deLaPagina = todas.slice((pag - 1) * por, pag * por);
  const cantidades = locales.length
    ? await cantidadesPublicables(cuenta.businessId, locales, deLaPagina.map((x) => x.v), { colchon: await cuentasMl.colchonDe(cuenta), cuentaId: cuenta.id })
    : new Map();
  const filas = deLaPagina.map(({ v, color, talle }) => ({
    sku: v.sku, producto: v.producto.titulo, skuAgrupador: v.producto.skuAgrupador, color, talle,
    disponible: cantidades.get(v.id)?.cantidad || 0,
    variantId: v.id, pausada: Boolean(cantidades.get(v.id)?.pausada),
    precioMayorista: precios.precioMayorista(v, v.producto),
  }));
  return { cuentaId: cuenta.id, total: todas.length, pagina: pag, porPagina: por, variantes: filas };
}

// ── La liquidación ────────────────────────────────────────────────

const DIA = /^\d{4}-\d{2}-\d{2}$/;
const TOPE_DIAS = 366;
const redondear = (n) => Math.round(n * 100) / 100;

/** Un día AAAA-MM-DD de Argentina (UTC-3, sin horario de verano) como instante. */
function inicioDelDia(texto) {
  const d = DIA.test(String(texto || '')) ? new Date(`${texto}T00:00:00-03:00`) : null;
  // Que el día exista (el 30 de febrero corre a marzo) y sea razonable (el año 0 desborda la base).
  const existe = d && !Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 2000
    && d.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }) === texto;
  return existe ? d : null;
}

/*
 * Lo que el dueño le cobra a la cuenta por lo que despachó en el período: por ítem, cantidad × precio mayorista.
 *
 * El pedido no guarda un precio mayorista (su `precioUnitario` es el de venta en ML): se usa el VIGENTE al armar el
 * reporte. Cuenta los pedidos despachados en el período (`despachadoEn`, días de Argentina, `hasta` incluido) y
 * todavía vivos (aceptados o parciales); los cancelados no. Una línea cuyo SKU no existe en Stocker no movió
 * stock: va aparte, sin precio.
 *
 * Es sólo el reporte. NO crea ninguna venta: ver el aviso de la respuesta.
 */
async function liquidacion(cuenta, { desde, hasta } = {}) {
  if (cuenta.tipo !== 'revendedor') throw error(409, 'La liquidación es sólo para las cuentas de un revendedor.');
  const d = inicioDelDia(desde);
  const h = inicioDelDia(hasta);
  if (!d || !h) throw error(400, 'Mandá "desde" y "hasta" como días (AAAA-MM-DD).');
  if (h < d) throw error(400, '"hasta" no puede ser anterior a "desde".');
  if ((h - d) / 86400000 + 1 > TOPE_DIAS) throw error(400, `El período no puede pasar de ${TOPE_DIAS} días.`);
  const fin = new Date(h.getTime() + 86400000); // exclusivo: el día "hasta" entero

  const pedidos = await PedidoPlataforma.findAll({
    where: {
      businessId: cuenta.businessId, plataforma: 'mercadolibre', mlAccountId: cuenta.id,
      estadoEnvio: 'despachado', estado: { [Op.in]: ['aceptado', 'parcial'] },
      despachadoEn: { [Op.gte]: d, [Op.lt]: fin },
    },
    order: [['despachadoEn', 'ASC'], ['id', 'ASC']],
  });
  const items = pedidos.length ? await PedidoPlataformaItem.findAll({ where: { pedidoId: pedidos.map((p) => p.id) }, order: [['id', 'ASC']] }) : [];
  const ids = [...new Set(items.map((i) => i.productVariantId).filter(Boolean))];
  const variantes = ids.length
    ? await ProductVariant.findAll({ where: { id: ids }, include: [{ model: Product, as: 'producto', required: true }] })
    : [];
  const porId = new Map(variantes.map((v) => [v.id, v]));

  const sinPrecio = [];
  let total = 0;
  let unidades = 0;
  const lista = pedidos.map((p) => {
    const lineas = [];
    for (const i of items.filter((x) => x.pedidoId === p.id)) {
      const v = porId.get(i.productVariantId);
      if (!v) { sinPrecio.push({ pedidoId: p.id, sku: i.sku, cantidad: i.cantidad }); continue; }
      const precio = precios.precioMayorista(v, v.producto);
      const subtotal = redondear(precio * i.cantidad);
      total += subtotal;
      unidades += i.cantidad;
      lineas.push({ sku: i.sku, producto: v.producto.titulo, cantidad: i.cantidad, precioMayorista: precio, subtotal });
    }
    return {
      id: p.id, pedidoExterno: p.pedidoExterno, envioId: p.envioId, despachadoEn: p.despachadoEn,
      items: lineas, subtotal: redondear(lineas.reduce((n, l) => n + l.subtotal, 0)),
    };
  });

  const cliente = cuenta.clientId
    ? await Client.findOne({ where: { id: cuenta.clientId, businessId: cuenta.businessId }, attributes: ['id', 'nombre', 'apellido'] })
    : null;
  return {
    cuenta: { id: cuenta.id, nombre: cuentasMl.nombreDe(cuenta), clientId: cuenta.clientId || null, cliente: cliente ? { id: cliente.id, nombre: [cliente.nombre, cliente.apellido].filter(Boolean).join(' ') } : null },
    desde, hasta,
    pedidos: lista, cantidadPedidos: lista.length, unidades, total: redondear(total), sinPrecio,
    aviso: 'Es sólo un reporte: no carga nada a la cuenta corriente. El stock de estos pedidos ya salió al despacharlos; '
      + 'cargarlos como una venta común lo descontaría de nuevo.',
  };
}

module.exports = {
  TOPE_DEL_CARGO, permisosDeMas, exigirCargoDeRevendedor, validarCuentas, alcanceDeEmpleado, stockDeLaCuenta, liquidacion,
};
