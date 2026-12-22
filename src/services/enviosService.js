import { http } from "../lib/http";

/* ── Envíos del Día ─────────────────────────────────────────────
 *
 * La jornada del depósito: qué sale hoy, qué hay que bajar del estante, y el
 * despacho — que es el único momento en que la mercadería de un pedido online
 * baja de verdad del inventario.
 */

/**
 * @param {object} filtros
 * @param {string} [filtros.fecha]              qué día. Por defecto hoy.
 * @param {number} [filtros.locationId]         sólo lo que sale de este local.
 * @param {string} [filtros.envioTipo]          'flex' para ver sólo los que tienen corte.
 * @param {number} [filtros.diasAdelante]      0 = sólo hoy; 7 = la semana que viene.
 * @param {number} [filtros.diasAtras]         cuántos días para atrás. Mínimo 30.
 * @param {string} [filtros.filtro]             para_enviar | en_camino | entregado |
 *                                              cancelado | con_faltante | todos
 */
export async function fetchJornada(filtros = {}) {
  const params = {};
  if (filtros.fecha) params.fecha = filtros.fecha;
  if (filtros.locationId) params.locationId = filtros.locationId;
  if (filtros.envioTipo) params.envioTipo = filtros.envioTipo;
  if (filtros.diasAdelante) params.diasAdelante = filtros.diasAdelante;
  // El alcance hacia atrás: el servidor nunca lo baja de 30 días.
  if (filtros.diasAtras) params.diasAtras = filtros.diasAtras;
  if (filtros.filtro) params.filtro = filtros.filtro;
  const { data } = await http.get("/envios/del-dia", { params });
  return data;
}

/**
 * El PDF de la jornada, para imprimir.
 *
 * Se pide como blob y se abre en una pestaña: bajarlo al disco obliga a
 * buscarlo en Descargas y abrirlo a mano, y esto se imprime en el momento.
 */
export async function abrirPdfJornada(filtros = {}) {
  const params = {};
  if (filtros.fecha) params.fecha = filtros.fecha;
  if (filtros.locationId) params.locationId = filtros.locationId;
  if (filtros.envioTipo) params.envioTipo = filtros.envioTipo;
  if (filtros.diasAdelante) params.diasAdelante = filtros.diasAdelante;
  // El alcance hacia atrás: el servidor nunca lo baja de 30 días.
  if (filtros.diasAtras) params.diasAtras = filtros.diasAtras;
  if (filtros.filtro) params.filtro = filtros.filtro;

  const { data } = await http.get("/envios/del-dia/pdf", { params, responseType: "blob" });
  const url = URL.createObjectURL(new Blob([data], { type: "application/pdf" }));
  window.open(url, "_blank", "noopener");
  /*
   * Se libera después de que el navegador lo abrió. Revocarlo enseguida deja
   * la pestaña con un visor vacío; un minuto alcanza y no acumula memoria.
   */
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/**
 * Las etiquetas de despacho de Mercado Libre, en un PDF.
 *
 * Viene todo en UN solo archivo: imprimir veinte es una impresión, no veinte.
 * Se abre en una pestaña en vez de bajarlo, por lo mismo que la hoja de
 * picking: bajarlo obliga a buscarlo en Descargas y esto se imprime en el acto.
 *
 * Con varias cuentas de ML el servidor no junta los PDF: si los envíos son de más de una contesta 409
 * `VARIAS_CUENTAS` con el reparto ({ cuentas: [{ cuentaId, nombre, envioIds }] }) y se pide uno por cuenta.
 *
 * @param {string[]} envioIds  números de envío de ML.
 * @param {number} [cuentaId]  la cuenta de la que son esos envíos.
 * @returns {Promise<{abierta: boolean, etiquetas: number|null}>}  `abierta` es false si el navegador bloqueó la
 *   ventana; `etiquetas` es cuántas trae el PDF (el servidor deja afuera las que no son de la cuenta), o null si no lo dijo.
 */
export async function abrirEtiquetas(envioIds, cuentaId) {
  // La ventana se abre ANTES del await: pasados unos segundos el navegador ya no la cuenta como salida de un clic
  // y bloquea el popup (un PDF de ML puede tardar bastante más).
  const ventana = window.open("", "_blank");
  if (!ventana) return { abierta: false, etiquetas: null };
  ventana.opener = null;
  ventana.document.title = "Etiquetas";
  ventana.document.body.textContent = "Trayendo las etiquetas…";
  let respuesta;
  try {
    respuesta = await http.get("/envios/etiquetas", {
      params: { envioIds: envioIds.join(","), ...(cuentaId ? { cuentaId } : {}) },
      responseType: "blob",
    });
  } catch (e) {
    ventana.close();
    // Pedido como blob, hasta el error JSON llega como blob: se lo lee para que `response.data` sea el de siempre.
    if (e.response?.data instanceof Blob) {
      try { e.response.data = JSON.parse(await e.response.data.text()); } catch { /* no era JSON */ }
    }
    throw e;
  }
  const url = URL.createObjectURL(new Blob([respuesta.data], { type: "application/pdf" }));
  ventana.location.href = url;
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  const n = Number(respuesta.headers?.["x-etiquetas"]);
  return { abierta: true, etiquetas: Number.isFinite(n) && n > 0 ? n : null };
}

/**
 * Despacha varios paquetes de una.
 *
 * Devuelve qué salió y qué no: cada paquete va por separado del lado del
 * servidor, así que un fallo en el doceavo no voltea los once anteriores.
 */
export async function despacharVarios(pedidoIds) {
  const { data } = await http.post("/envios/despachar-varios", { pedidoIds });
  return data;
}

/**
 * Pone la jornada al día con lo que dice Mercado Libre.
 *
 * Los avisos de ML (webhooks) se pueden perder o llegar tarde, y la pantalla
 * no tiene cómo saberlo: sin esta reconciliación al abrir, un envío que ML ya
 * despachó sigue apareciendo en "Para enviar" y uno que el comprador canceló
 * no aparece nunca como cancelado — y alguien arma una caja que no tiene que
 * salir.
 *
 * El servidor decide si vale la pena: si se sincronizó hace menos de un
 * minuto contesta `omitido: true` sin tocar nada, así que abrir y cerrar la
 * pantalla diez veces no son diez rondas contra la API de ML.
 *
 * @returns {Promise<{ sincronizadoEn?: string, omitido: boolean,
 *   motivo?: "reciente" | "sin_cuenta",
 *   cambios?: { actualizados: number, cancelados: number, despachados: number, nuevos: number } }>}
 */
export async function sincronizarConMl({ forzar = false } = {}) {
  // `forzar` es el botón: baja el freno del servidor de un minuto a diez
  // segundos. Sin esto, apretarlo recién abierta la pantalla no hacía nada.
  /*
   * El cuerpo va vacío pero como objeto, no como `null`.
   *
   * El cliente manda todo con Content-Type JSON, así que un `null` viaja como
   * el texto "null", y para el parser del servidor —en modo estricto— eso no es
   * un cuerpo: contestaba 400 y la pantalla mostraba "Unexpected token 'n'…"
   * en vez de sincronizar. Los envíos no cargaban por esto.
   */
  const { data } = await http.post("/envios/sincronizar", {}, {
    params: forzar ? { forzar: 1 } : {},
  });
  return data;
}

/** El paquete salió: la reserva se convierte en egreso. */
export async function despacharPaquete(id) {
  const { data } = await http.post(`/envios/${id}/despachar`);
  return data;
}

/**
 * Vuelve a intentar las líneas de un pedido cuyo SKU no existía cuando entró.
 *
 * El caso típico: la venta llegó de Mercado Libre con el SKU de un pack que se
 * armó después. La línea quedó apuntando a nada y no apartó mercadería, así que
 * despachar el paquete no descontaría una sola prenda.
 */
export async function reprocesarPedido(id) {
  const { data } = await http.post(`/online/pedidos/${id}/reprocesar`);
  return data;
}

/** No se encontró la mercadería. No toca el stock: ver el servicio. */
export async function marcarFaltante(id, nota) {
  const { data } = await http.post(`/envios/${id}/faltante`, { nota });
  return data;
}
