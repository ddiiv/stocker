import { permisosVacios } from "./permissions.js";

/*
 * Lo que ve el revendedor de Mercado Libre (empleado con cuentas asignadas).
 *
 * Tiene que coincidir con la lista blanca del backend (config/alcanceRevendedor): lo que no está ahí es un 403, y
 * un 403 abre el modal global de permisos. Por eso estas son las ÚNICAS pantallas que se le montan: cualquier otra
 * dirección vuelve a la de entrada antes de dibujarse y de pedir nada.
 */
export const ENTRADA_REVENDEDOR = "/envios";

// Prefijos de dirección (la propia o una subpágina).
const RUTAS_REVENDEDOR = ["/envios", "/stock-disponible", "/ml/publicar", "/ml/publicaciones", "/ml/postventa", "/cuenta/sesiones"];

export const rutaDeRevendedor = (pathname) =>
  RUTAS_REVENDEDOR.some((r) => pathname === r || pathname.startsWith(`${r}/`));

/** Dónde queda Mercado Libre para quien lo mira: el panel del dueño o la carpeta propia del revendedor. */
export const baseMl = (esRevendedor) => (esRevendedor ? "/ml" : "/plataformas/mercadolibre");

/*
 * El cargo de un revendedor: stock sólo "ver" e integraciones hasta "editar", el resto sin acceso. Es el tope que
 * acepta el backend (TOPE_DEL_CARGO de mercadolibreRevendedorService); con algo más, guardar al empleado da 400.
 */
export const NOMBRE_CARGO_REVENDEDOR = "Revendedor Mercado Libre";
export const PERMISOS_REVENDEDOR = { ...permisosVacios(), stock: "ver", integraciones: "editar" };

/** ¿Este cargo es exactamente el de revendedor (ni más ni menos)? */
export const esCargoRevendedor = (permisos) =>
  Object.entries(PERMISOS_REVENDEDOR).every(([k, nivel]) => (permisos?.[k] || "ninguno") === nivel);
