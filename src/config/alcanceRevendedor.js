/*
 * Qué puede tocar un usuario con alcance de cuentas de ML (Employee.mlAccountIds), el del revendedor.
 *
 * Lista blanca y no negra: lo que no está acá es un 403 aunque el cargo diga otra cosa. Un revendedor entra a
 * Stocker para operar SUS cuentas de Mercado Libre y ver el stock y los envíos de ellas; ventas, caja, clientes,
 * costos, empleados y el resto del negocio son del dueño. Lo valida requireAuth, antes de cualquier ruta, así que
 * una ruta nueva queda cerrada para él hasta que alguien la agregue acá.
 *
 * Cada ruta de lo permitido igual filtra por cuenta (cuentaDePedido / filtroDeAlcance): esto es la primera
 * barrera, no la única.
 */

// Rutas exactas ([método, ruta]) fuera de /mercadolibre.
const LIBRES = [
  ['GET', '/auth/me'],
  // Sus propias sesiones.
  ['GET', '/account/sesiones'],
  ['POST', '/account/sesiones/cerrar'],
  // Envíos del Día: los pedidos salen filtrados por sus cuentas (enviosDelDiaController).
  ['GET', '/envios/del-dia'],
  ['GET', '/envios/del-dia/pdf'],
  ['GET', '/envios/etiquetas'],
  ['POST', '/envios/sincronizar'],
];

// Dentro de /mercadolibre todo se permite salvo lo que cambia el negocio entero o cuentas ajenas.
const PROHIBIDAS_ML = [
  /^\/mercadolibre\/auth-url$/,
  /^\/mercadolibre\/disconnect$/,
  // PATCH/DELETE de una cuenta y la liquidación (precios mayoristas): del dueño. La lista (GET /cuentas) sí.
  /^\/mercadolibre\/cuentas\/.+/,
  // En qué cuentas se publica cada producto, qué locales abastecen online y traer pedidos viejos: del negocio.
  /^\/mercadolibre\/productos\//,
  /^\/mercadolibre\/locales$/,
  /^\/mercadolibre\/importar-pedidos/,
];
// Guardar los parámetros (incluye el colchón: la prioridad es del dueño), la ficha del producto (compartida) y vincular a mano.
const PROHIBIDAS_ML_ESCRITURA = [
  // POST /links vincula cualquier SKU con cualquier ítem sin mirar de quién es: para vincular tiene /admin/vinculo, que valida.
  /^\/mercadolibre\/links$/,
  /^\/mercadolibre\/publicar\/parametros$/,
  /^\/mercadolibre\/publicar\/ficha\//,
];

function rutaPermitida(metodo, ruta) {
  const m = String(metodo || '').toUpperCase();
  // En minúsculas: Express enruta sin distinguir mayúsculas, y /MercadoLibre/Auth-Url llega a la misma ruta.
  const p = String(ruta || '').toLowerCase().replace(/\/+$/, '') || '/';
  if (/^\/account\/sesiones\/\d+\/cerrar$/.test(p) && m === 'POST') return true;
  if (LIBRES.some(([mm, r]) => mm === m && r === p)) return true;
  if (!p.startsWith('/mercadolibre/')) return false;
  if (PROHIBIDAS_ML.some((re) => re.test(p))) return false;
  if (m !== 'GET' && PROHIBIDAS_ML_ESCRITURA.some((re) => re.test(p))) return false;
  return true;
}

module.exports = { rutaPermitida };
