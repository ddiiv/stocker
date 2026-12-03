/*
 * Catálogo de telas del negocio.
 *
 * Los productos guardan el NOMBRE de la tela (texto), pero siempre el del
 * catálogo: sin esto "Frizado", "frizada" y "FRIZ" serían tres telas y el
 * filtro, los hermanos y el control de Mercado Libre dejarían de servir.
 */
const { Tela } = require('../models');

const error400 = (mensaje) => Object.assign(new Error(mensaje), { status: 400 });

// Sin mayúsculas, acentos ni espacios de más: "Frizada " y "frizada" son la misma.
const clave = (v) => String(v ?? '').trim().normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ');

/** El código del SKU: 2 a 4 letras o números, en mayúsculas. Lanza 400 si no sirve. */
function codigoValido(codigo) {
  const c = String(codigo ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{2,4}$/.test(c)) throw error400('El código de la tela tiene que ser de 2 a 4 letras o números (por ejemplo FR).');
  return c;
}

/** La tela del catálogo (activa o no) que corresponde a un nombre, o null. */
async function porNombre(businessId, nombre, transaction = null) {
  const k = clave(nombre);
  if (!k) return null;
  const telas = await Tela.findAll({ where: { businessId }, transaction });
  return telas.find((t) => clave(t.nombre) === k) || null;
}

/*
 * El nombre con que se guarda en un producto lo que mandó el cliente: el del
 * catálogo, null si lo vació, 400 si no existe. Una tela desactivada no se
 * puede asignar de nuevo, pero un producto que ya la tiene la conserva (el
 * formulario manda el producto entero al guardar).
 */
async function nombreParaProducto(businessId, valor, actual = null) {
  if (!String(valor ?? '').trim()) return null;
  const t = await porNombre(businessId, valor);
  if (!t) throw error400(`La tela "${String(valor).trim()}" no está en el catálogo. Cargala primero en Stock → Telas.`);
  if (!t.activo && clave(actual) !== clave(t.nombre)) throw error400(`La tela "${t.nombre}" está desactivada.`);
  return t.nombre;
}

module.exports = { clave, codigoValido, porNombre, nombreParaProducto };
