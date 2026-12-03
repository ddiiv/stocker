import { http } from "../lib/http";

/**
 * Listado de ventas con filtros.
 *
 * Devuelve el objeto completo y no sólo el array: `resumen` trae los totales de
 * TODO el filtro, que es el dato que se busca al filtrar. Sumar las filas
 * visibles daría el total de la página, no del mes.
 *
 * @param {object} f
 * @param {string} [f.medioPago] id de un medio, "combinado" o "fiado"
 * @param {string} [f.desde] y [f.hasta] en formato YYYY-MM-DD
 * @param {boolean|number} [f.enEspera] sólo las ventas dejadas en espera
 * @param {number|string} [f.locationId] sólo las de ese local
 */
export async function fetchSales({ tipo, estado, medioPago, desde, hasta, enEspera, locationId, page = 1, limit = 50 } = {}) {
  const params = { page, limit };
  if (tipo)       params.tipo       = tipo;
  if (estado)     params.estado     = estado;
  if (medioPago)  params.medioPago  = medioPago;
  if (desde)      params.desde      = desde;
  if (hasta)      params.hasta      = hasta;
  if (enEspera)   params.enEspera   = 1;
  if (locationId) params.locationId = locationId;
  const { data } = await http.get("/sales", { params });
  return {
    ventas: data.data || [],
    total: data.total || 0,
    totalPages: data.totalPages || 0,
    resumen: data.resumen || { cantidad: 0, cobradas: 0, totalCobrado: 0, totalNeto: 0 },
  };
}

/*
 * Las ventas se piden por su NÚMERO de comprobante, no por el id de la base.
 *
 * El número ya es único dentro del negocio y es el que el cliente tiene
 * impreso en el ticket; el id, en cambio, es un contador global de la
 * plataforma y no tiene por qué salir a la URL.
 */
const ref = (venta) => encodeURIComponent(
  typeof venta === 'object' ? venta.numero : venta,
);

export async function getSale(numero) {
  const { data } = await http.get(`/sales/${ref(numero)}`);
  return data;
}

/**
 * Una clave nueva para una operación de venta.
 *
 * El servidor la usa para no aplicar dos veces un pedido que se reintentó (el
 * corte de red o el timeout del proxy no dicen si la venta se guardó). Se crea
 * una vez por carrito, por entrada a la edición o por apertura del cobro, y se
 * reenvía igual en cada reintento. `randomUUID` sólo existe en https o
 * localhost: en la red local por IP se arma a mano (16 bytes en hexa).
 */
export function nuevaClave() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return Array.from(c.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

// A los 1,5 s y a los 4 s: dos reintentos, con el mismo pedido y la misma clave.
const ESPERAS_REINTENTO = [1500, 4000];
// Ante un 502/504 el servidor puede seguir trabajando en el primer pedido: cada reintento
// ocupa otra conexión de la base hasta que aquél termina, así que se espera bastante más.
const ESPERAS_PROXY = [10000, 20000];

/*
 * Reintenta sólo lo que no se sabe si llegó: sin respuesta, 502 (el proxy corta
 * a los 30 s), 503/504, o el 409 REINTENTAR de un abrazo mortal en la base. Los
 * demás 4xx y el 500 se muestran tal cual. Sin clave NO se reintenta: sin ella
 * un reintento duplicaría la venta.
 */
async function conReintento(pedir, claveOperacion) {
  for (let i = 0; ; i++) {
    try {
      return await pedir();
    } catch (e) {
      const status = e.response?.status;
      const dudoso = !e.response || status === 502 || status === 504;
      const reintentable = dudoso || status === 503 || (status === 409 && e.response?.data?.codigo === "REINTENTAR");
      if (!claveOperacion || !reintentable) throw e;
      const esperas = status === 502 || status === 504 ? ESPERAS_PROXY : ESPERAS_REINTENTO;
      if (i >= esperas.length) {
        // Las pantallas muestran `response.data.message`; sin respuesta no hay ninguno.
        if (dudoso) {
          e.response = { ...e.response, data: { ...e.response?.data, message: "No sabemos si se guardó: tocá de nuevo, no se cobra dos veces." } };
        }
        throw e;
      }
      await new Promise((r) => setTimeout(r, esperas[i]));
    }
  }
}

export async function createSale(payload) {
  const { data } = await conReintento(() => http.post("/sales", payload), payload.claveOperacion);
  return data;
}

/**
 * Edita una venta: ítems, cliente, descuento, notas y cobro. El número, el
 * vendedor y el local no cambian. `payload.version` es la que trajo la venta al
 * leerla: si otra caja la tocó mientras tanto, el servidor responde 409.
 */
export async function editarSale(numero, payload) {
  const { data } = await conReintento(() => http.put(`/sales/${ref(numero)}`, payload), payload.claveOperacion);
  return data;
}

/**
 * Cambia SOLO el cliente de una venta (null = consumidor final), también con la caja
 * cerrada; el servidor deja constancia. `version` es la que trajo la venta al leerla.
 */
export async function cambiarClienteSale(numero, clientId, version) {
  const { data } = await http.patch(`/sales/${ref(numero)}/cliente`, { clientId, version });
  return data;
}

export async function updateSaleStatus(numero, estado, medioPago) {
  const { data } = await http.patch(`/sales/${ref(numero)}/estado`, { estado, medioPago });
  return data;
}

/**
 * Cobra una venta que quedó abierta (fiada o pendiente).
 *
 * Va por su propio endpoint y no por el cambio de estado porque acá sí se
 * registra con qué se pagó: el reparto entre medios, sus recargos, y la
 * cancelación de la deuda si la venta era fiada.
 */
export async function cobrarSale(numero, pagos, { confirmarAltaStock = false, claveOperacion } = {}) {
  /*
   * `confirmarAltaStock` hace falta también acá.
   *
   * Una fiada que quedó señada descuenta el stock recién al cobrarla, y en el
   * medio la mercadería pudo haberse vendido en otra caja. Sin poder confirmar
   * desde esta pantalla, esa venta quedaba trabada sin salida.
   */
  const { data } = await conReintento(
    () => http.post(`/sales/${ref(numero)}/cobrar`, { pagos, confirmarAltaStock, claveOperacion }),
    claveOperacion,
  );
  return data;
}



// Descarga el PDF del ticket 80mm y lo abre en una nueva pestaña (para imprimir)
export async function printSaleTicket(sale) {
  const { data } = await http.get(`/sales/${ref(sale)}/ticket`, { responseType: "blob" });
  const url = window.URL.createObjectURL(new Blob([data], { type: "application/pdf" }));
  const win = window.open(url, "_blank");
  // Si el navegador bloquea popups, forzamos descarga
  if (!win) {
    const a = document.createElement("a");
    a.href = url;
    a.download = `ticket-${sale.numero.replace(/\//g, "-")}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  setTimeout(() => window.URL.revokeObjectURL(url), 5000);
}

/*
 * Anula una venta: devuelve el stock al local del que salió, cancela la deuda
 * si estaba fiada y deja de contarla como cobrada.
 *
 * Exige motivo. No es burocracia: es lo que después explica un ingreso de
 * stock que nadie recuerda haber hecho.
 */
export async function anularSale(numero, motivo) {
  const { data } = await http.post(`/sales/${ref(numero)}/anular`, { motivo });
  return data;
}
