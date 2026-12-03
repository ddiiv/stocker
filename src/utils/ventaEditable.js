/*
 * Por qué una venta no se puede editar, dicho para el mostrador.
 *
 * Las claves son las que manda el servidor en `motivoNoEditable`. El servidor
 * tiene la última palabra: esto sólo traduce el motivo a una frase corta para
 * mostrarla al lado del botón que no está.
 */
const MOTIVOS = {
  cotizacion: "Es una cotización.",
  cancelada: "Está anulada.",
  fiada: "Es una venta fiada: anulala y hacela de nuevo.",
  "otro local": "Es de otro local.",
  facturada: "Tiene factura: anulala con una nota de crédito.",
  "caja cerrada": "Su caja ya se cerró.",
};

export const textoMotivo = (motivo) => MOTIVOS[motivo] || "No se puede editar.";

// Lo mismo para cambiar sólo el cliente (`motivoClienteNoEditable`): ahí la caja cerrada no cuenta.
const MOTIVOS_CLIENTE = {
  ...MOTIVOS,
  fiada: "Es una venta fiada: la deuda es de ese cliente.",
  facturada: "Tiene factura: para cambiar el cliente anulala con una nota de crédito.",
};

export const textoMotivoCliente = (motivo) => MOTIVOS_CLIENTE[motivo] || "No se puede cambiar el cliente.";

/** "hace 5 min", "hace 2 h" o la fecha, para la tira de ventas en espera. */
export function haceCuanto(fecha) {
  const min = Math.max(0, Math.round((Date.now() - new Date(fecha).getTime()) / 60000));
  if (!Number.isFinite(min)) return "";
  if (min < 1) return "recién";
  if (min < 60) return `hace ${min} min`;
  if (min < 24 * 60) return `hace ${Math.round(min / 60)} h`;
  return `hace ${Math.round(min / 1440)} d`;
}

/** La ruta del punto de venta en modo edición. */
export const rutaEditar = (numero) => `/ventas/pos?editar=${encodeURIComponent(numero)}`;
