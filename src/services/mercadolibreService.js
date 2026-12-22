import { http as base } from "../lib/http";

/*
 * La cuenta de Mercado Libre con la que se opera.
 *
 * Un negocio puede tener varias. Casi todas las rutas de /mercadolibre aceptan
 * `?cuentaId=` (sin él, la principal): en vez de pasarlo por cada pantalla y
 * cada llamada, las de acá abajo lo agregan solas con la cuenta elegida en el
 * selector. Se recuerda en el navegador: la última que se usó. `null` es la
 * principal, así que con una sola cuenta nada cambia.
 *
 * Las del listado de cuentas, el estado y la conexión usan `base`: no son "de
 * una cuenta" (o, como auth-url, `cuentaId` quiere decir otra cosa).
 */
const CLAVE_CUENTA = "stocker.ml.cuentaId";
let cuentaActual = null;
try {
  const n = Number(globalThis.localStorage?.getItem(CLAVE_CUENTA));
  cuentaActual = Number.isInteger(n) && n > 0 ? n : null;
} catch { /* sin almacenamiento: queda la principal */ }

export const getCuentaMl = () => cuentaActual;

export function setCuentaMl(id) {
  cuentaActual = id ? Number(id) : null;
  try {
    if (cuentaActual) globalThis.localStorage?.setItem(CLAVE_CUENTA, String(cuentaActual));
    else globalThis.localStorage?.removeItem(CLAVE_CUENTA);
  } catch { /* idem */ }
}

const conCuenta = (config = {}) => (cuentaActual
  ? { ...config, params: { cuentaId: cuentaActual, ...config.params } }
  : config);

const http = {
  get: (url, config) => base.get(url, conCuenta(config)),
  post: (url, data, config) => base.post(url, data, conCuenta(config)),
  put: (url, data, config) => base.put(url, data, conCuenta(config)),
  patch: (url, data, config) => base.patch(url, data, conCuenta(config)),
  delete: (url, config) => base.delete(url, conCuenta(config)),
};

/** Las cuentas conectadas y el estado de la principal (como siempre) más `cuentas` y `maximo`. */
export async function getMlStatus() {
  const { data } = await base.get("/mercadolibre/status");
  return data;
}

/** Cuentas del negocio, la principal primero: { cuentas, maximo }. */
export async function getMlCuentas() {
  const { data } = await base.get("/mercadolibre/cuentas");
  return data;
}

/**
 * La URL para autorizar en ML. Con `cuentaId` reconecta esa cuenta; sin él SUMA
 * una (409 si el negocio ya está en el tope).
 */
export async function getMlAuthUrl(cuentaId, mover) {
  // `mover` es el pase firmado que devolvió el callback (ml_mover) en el segundo viaje de "pasar la cuenta a este negocio".
  const { data } = await base.get("/mercadolibre/auth-url", { params: cuentaId ? { cuentaId } : (mover ? { mover } : undefined) });
  return data.url;
}

/**
 * Cambia etiqueta, prioridad, tipo, clientId, activa, syncActiva o colchon. En una cuenta de revendedor, también
 * gananciaPct y gananciaTope (null = el valor de fábrica). Devuelve { cuenta, cuentas }.
 */
export async function actualizarCuentaMl(id, cambios) {
  const { data } = await base.patch(`/mercadolibre/cuentas/${id}`, cambios);
  return data;
}

/**
 * Lo despachado de una cuenta de revendedor entre dos días (AAAA-MM-DD), a precio mayorista. Sólo del dueño.
 * { cuenta, desde, hasta, pedidos, cantidadPedidos, unidades, total, sinPrecio, aviso }.
 */
export async function getLiquidacionMl(cuentaId, desde, hasta) {
  const { data } = await base.get(`/mercadolibre/cuentas/${cuentaId}/liquidacion`, { params: { desde, hasta } });
  return data;
}

/**
 * Lo que la cuenta elegida puede vender, con su precio mayorista (nunca costos): { total, pagina, porPagina, variantes }.
 * Es el stock del revendedor. Con `http` (y no `base`) para que viaje `?cuentaId=` de la cuenta elegida.
 */
export async function getMlStock({ buscar = "", pagina = 1, porPagina = 50 } = {}) {
  const { data } = await http.get("/mercadolibre/stock", { params: { buscar: buscar || undefined, pagina, porPagina } });
  return data;
}

export async function desconectarCuentaMl(id) {
  return base.delete(`/mercadolibre/cuentas/${id}`);
}

/** En qué cuentas se publica un producto: { asignadas, efectivas, porDefecto, maximo, cuentas }. */
export async function getCuentasDeProductoMl(productId) {
  const { data } = await base.get(`/mercadolibre/productos/${productId}/cuentas`);
  return data;
}

/** Fija las cuentas del producto (hasta `maximo`; 409 con el motivo si no). Devuelve lo mismo que el GET más `avisos`. */
export async function setCuentasDeProductoMl(productId, cuentaIds) {
  const { data } = await base.put(`/mercadolibre/productos/${productId}/cuentas`, { cuentaIds });
  return data;
}

/**
 * La matriz producto × cuenta (del dueño): { maximo, cuentas, productos: [{ productId, skuAgrupador, titulo, categoria, tela,
 * asignadas, efectivas, porDefecto, enMl }] }. Sin paginar.
 */
export async function getProductosPorCuentaMl() {
  const { data } = await base.get("/mercadolibre/productos/cuentas");
  return data;
}

/**
 * Guarda en tanda (hasta 200) el conjunto FINAL de cuentas de cada producto: cambios = [{ productId, cuentaIds }].
 * Un producto que falla (tope, otro negocio) queda en su fila y el resto sigue: { resultados, ok, fallaron, avisos }.
 */
export async function setProductosPorCuentaMl(cambios) {
  const { data } = await base.put("/mercadolibre/productos/cuentas", { cambios });
  return data;
}

/**
 * Pausa (o reanuda) variantes en UNA cuenta: queda en 0 y la sincronización lo respeta. `cuentaId` va siempre, sin él
 * el back da 400. { cuentaId, pausar, cambiadas, omitidas: [{ variantId, motivo }], avisos }.
 */
export async function pausarMl(cuentaId, variantIds, pausar) {
  const { data } = await base.put("/mercadolibre/pausas", { variantIds, pausar }, { params: { cuentaId } });
  return data;
}

/** Los ids de cuenta de una marca como 'mercadolibre:3,mercadolibre:7'; 'mercadolibre' a secas es la principal. */
export function cuentasDeMarca(texto, principalId) {
  return String(texto || "").split(",").map((m) => m.trim())
    .filter((m) => m === "mercadolibre" || m.startsWith("mercadolibre:"))
    .map((m) => (m === "mercadolibre" ? principalId : Number(m.slice(13))))
    .filter((id) => Number.isInteger(id) && id >= 0);
}

/** Simula la sincronización: devuelve qué cambiaría sin tocar ML. */
export async function previewMlSync() {
  const { data } = await http.get("/mercadolibre/preview");
  return data;
}

/** Sincroniza de verdad. Si se pasan SKUs, solo esos. */
/*
 * El checklist: qué productos tienen su stock puesto en ML y cuáles no. Va
 * aparte de la previa porque mira también las publicaciones finalizadas y es
 * una búsqueda más cara: se pide cuando la persona la abre.
 */
export async function getMlCobertura() {
  const { data } = await http.get("/mercadolibre/cobertura");
  return data;
}

/*
 * Republica una publicación finalizada: ML no deja ponerle stock, sólo volver
 * a publicarla, y eso crea otra publicación con otro código.
 */
export async function republicarMl(mlItemId) {
  const { data } = await http.post("/mercadolibre/republicar", { mlItemId });
  return data;
}

/*
 * Despausa publicaciones que el vendedor pausó a mano: ML no las reactiva
 * sola, hace falta pedírselo.
 */
export async function reactivarMl(mlItemIds) {
  const { data } = await http.post("/mercadolibre/reactivar", { mlItemIds });
  return data;
}

export async function runMlSync(skus) {
  const { data } = await http.post("/mercadolibre/sync", skus?.length ? { skus } : {});
  return data;
}

/*
 * Qué locales abastecen las ventas online.
 *
 * Es la misma marca que se ve en Empleados → Locales, no una copia: se
 * configura desde acá porque es donde se la mira cuando el número que ML
 * publica no cierra.
 */
/*
 * Traer las ventas anteriores a que se configuraran las notificaciones.
 *
 * El webhook sólo avisa de lo que pasa desde que está tildado: las ventas de
 * antes no llegan nunca por ahí. Es idempotente, así que se puede repetir.
 */
/*
 * Arranca la importación y vuelve: un año de ventas son miles de órdenes y
 * varios minutos. `getMlImportEstado` dice cómo viene.
 */
export async function importarPedidosMl(dias) {
  const { data } = await http.post("/mercadolibre/importar-pedidos", { dias });
  return data;
}

export async function getMlImportEstado() {
  const { data } = await http.get("/mercadolibre/importar-pedidos/estado");
  return data;
}

export async function getMlLocales() {
  const { data } = await http.get("/mercadolibre/locales");
  return data;
}

export async function setMlLocales(locationIds) {
  const { data } = await http.put("/mercadolibre/locales", { locationIds });
  return data;
}

export async function getMlLinks() {
  const { data } = await http.get("/mercadolibre/links");
  return data;
}

export async function saveMlLink(payload) {
  const { data } = await http.post("/mercadolibre/links", payload);
  return data;
}

export async function deleteMlLink(id) {
  return http.delete(`/mercadolibre/links/${id}`);
}

/* ── Posventa: mensajes y reclamos ──────────────────────────────
 *
 * Lo que pasa después de la venta. Se lee de Stocker y no de ML: acá hace falta
 * un estado propio —qué está sin leer, qué reclamo tomó alguien y qué anotó—
 * que ML no tiene dónde guardar.
 */

/** Las conversaciones, agrupadas. `sinLeer` filtra a las que esperan respuesta. */
export async function getMlMensajes({ sinLeer = false } = {}) {
  const { data } = await http.get("/mercadolibre/mensajes", {
    params: sinLeer ? { sinLeer: 1 } : undefined,
  });
  return data;
}

/** Marca leída la conversación entera: se lee de una, no mensaje por mensaje. */
export async function marcarConversacionLeida(packId) {
  const { data } = await http.post(`/mercadolibre/mensajes/${encodeURIComponent(packId)}/leido`);
  return data;
}

/** Los reclamos. Los abiertos primero y, entre ésos, el que vence antes. */
export async function getMlReclamos({ abiertos = false } = {}) {
  const { data } = await http.get("/mercadolibre/reclamos", {
    params: abiertos ? { abiertos: 1 } : undefined,
  });
  return data;
}

/** El seguimiento de acá: quién lo tomó y qué se hizo. */
export async function seguirReclamo(id, { atendido, nota } = {}) {
  const { data } = await http.patch(`/mercadolibre/reclamos/${id}`, { atendido, nota });
  return data;
}

/** Trae mensajes y reclamos de ML ahora, sin esperar al barrido. */
export async function sincronizarPostventa() {
  const { data } = await http.post("/mercadolibre/postventa/sincronizar");
  return data;
}

/*
 * Publicar productos de Stocker en Mercado Libre, en tanda. Todas las rutas
 * piden permiso de integraciones; los parámetros son los márgenes del negocio.
 */
export async function getMlPublicarParametros() {
  const { data } = await http.get("/mercadolibre/publicar/parametros");
  return data;
}

export async function setMlPublicarParametros(parametros) {
  const { data } = await http.put("/mercadolibre/publicar/parametros", parametros);
  return data;
}

export async function vistaPreviaMlPublicar(cuerpo) {
  const { data } = await http.post("/mercadolibre/publicar/vista-previa", cuerpo);
  return data;
}

/** Unifica los colores repetidos (mismo color de Stocker con distinto nombre en ML) de las publicaciones de los productos elegidos. */
export async function unificarColoresMl(cuerpo) {
  const { data } = await http.post("/mercadolibre/publicar/unificar-colores", cuerpo, { timeout: 600000 });
  return data;
}

/** Pone el descuento (el extra de cada producto) a las variantes ya publicadas de los productos elegidos. */
export async function descontarMlPublicadas(cuerpo) {
  const { data } = await http.post("/mercadolibre/publicar/descuento", cuerpo, { timeout: 600000 });
  return data;
}

/** Valida contra ML sin publicar. Sincrónico, de a un ítem: puede tardar. */
export async function validarMlPublicar(cuerpo) {
  const { data } = await http.post("/mercadolibre/publicar/validar", cuerpo, { timeout: 600000 });
  return data;
}

export async function publicarMl(cuerpo) {
  const { data } = await http.post("/mercadolibre/publicar", cuerpo);
  return data;
}

/** Fotos de la tienda en todas las publicaciones de la cuenta. Arranca un trabajo; `simular` sólo cuenta. */
export async function sincronizarFotosMl(simular) {
  const { data } = await http.post("/mercadolibre/publicar/fotos", { simular });
  return data;
}

/** Guía de talles de ML en todas las publicaciones de la cuenta. Arranca un trabajo; `simular` no crea ni escribe nada. */
export async function asignarGuiasMl(simular) {
  const { data } = await http.post("/mercadolibre/publicar/guias", { simular });
  return data;
}

export async function getMlGuiasEstado() {
  const { data } = await http.get("/mercadolibre/publicar/guias/estado");
  return data;
}

export async function getMlFotosEstado() {
  const { data } = await http.get("/mercadolibre/publicar/fotos/estado");
  return data;
}

/** Tipo de producto y ficha de Mercado Libre de cada producto (categoría, atributos obligatorios, ejes). */
export async function buscarCategoriasMl(q) {
  const { data } = await http.get("/mercadolibre/publicar/categorias", { params: { q } });
  return data;
}

export async function getCategoriaMl(categoriaId) {
  const { data } = await http.get(`/mercadolibre/publicar/categorias/${encodeURIComponent(categoriaId)}`);
  return data;
}

export async function getFichaMl(skuAgrupador) {
  const { data } = await http.get(`/mercadolibre/publicar/ficha/${encodeURIComponent(skuAgrupador)}`);
  return data;
}

export async function guardarFichaMl(skuAgrupador, ficha) {
  const { data } = await http.put(`/mercadolibre/publicar/ficha/${encodeURIComponent(skuAgrupador)}`, ficha);
  return data;
}

export async function getMlPublicarEstado() {
  const { data } = await http.get("/mercadolibre/publicar/estado");
  return data;
}

/*
 * "Mis publicaciones" y la calculadora de precios. Las escrituras de muchos
 * ítems y la vista previa se mandan en tandas desde la pantalla: el proxy corta
 * a los 30 segundos.
 */
const ADMIN = "/mercadolibre/admin";

/** Dice a qué variante de Stocker corresponde una publicación; con escribirEnMl le escribe el SKU en ML. */
export async function vincularPublicacionMl(cuerpo) {
  const { data } = await http.post(`${ADMIN}/vinculo`, cuerpo, { timeout: 120000 });
  return data;
}

export async function desvincularPublicacionMl(cuerpo) {
  const { data } = await http.delete(`${ADMIN}/vinculo`, { data: cuerpo, timeout: 120000 });
  return data;
}

export async function getMlPublicaciones(params) {
  const { data } = await http.get(`${ADMIN}/publicaciones`, { params });
  return data;
}

export async function getMlDescripcion(itemId) {
  const { data } = await http.get(`${ADMIN}/descripcion/${encodeURIComponent(itemId)}`);
  return data;
}

export async function setMlDescripcion(itemIds, texto) {
  const { data } = await http.put(`${ADMIN}/descripcion`, { itemIds, texto });
  return data;
}

export async function renombrarMl(itemIds, nombre) {
  const { data } = await http.put(`${ADMIN}/nombre`, { itemIds, nombre });
  return data;
}

export async function setMlEstadoPublicaciones(itemIds, estado) {
  const { data } = await http.post(`${ADMIN}/estado`, { itemIds, estado });
  return data;
}

export async function unificarColoresPublicacionesMl(itemIds) {
  const { data } = await http.post(`${ADMIN}/unificar-colores`, { itemIds });
  return data;
}

export async function calcularPrecioMl(cuerpo) {
  const { data } = await http.post(`${ADMIN}/calcular`, cuerpo);
  return data;
}

export async function vistaPreviaPreciosMl(cuerpo) {
  const { data } = await http.post(`${ADMIN}/precios/vista-previa`, cuerpo);
  return data;
}

export async function aplicarPreciosMl(cambios) {
  const { data } = await http.post(`${ADMIN}/precios/aplicar`, { cambios });
  return data;
}

export async function getMlPreciosEstado() {
  const { data } = await http.get(`${ADMIN}/precios/estado`);
  return data;
}
