/*
 * Lo del revendedor de Mercado Libre que se calcula en el navegador: el precio de su cuenta y el CSV de la
 * liquidación.
 */

// Los valores de fábrica de la ganancia. Tienen que coincidir con PARAMETROS_POR_DEFECTO del backend
// (mercadolibrePublicarService): sólo sirven para el placeholder y el ejemplo; lo que manda es lo que guarda el servidor.
export const GANANCIA_PCT_FABRICA = 40;
export const GANANCIA_TOPE_FABRICA = 15000;

/*
 * Lo que le queda a la cuenta por prenda, ANTES de las comisiones de ML (el precio publicado las suma aparte):
 * mayorista + min(pct % del mayorista, tope). La misma regla que netoObjetivo del backend para un revendedor.
 * `pct` y `tope` vacíos usan los de fábrica.
 */
export function netoRevendedor(mayorista, pct, tope) {
  const m = Number(mayorista) || 0;
  // Vacío o a medio tipear ("." suelto) = el de fábrica.
  const p = pct === "" || pct == null || Number.isNaN(Number(pct)) ? GANANCIA_PCT_FABRICA : Number(pct);
  const t = tope === "" || tope == null || Number.isNaN(Number(tope)) ? GANANCIA_TOPE_FABRICA : Number(tope);
  return m + Math.min((m * p) / 100, t);
}

// Celda de CSV: entre comillas si trae separador, comilla o salto de línea. Los números con coma decimal (Excel es-AR).
// Un texto que empieza con = + - @ (o tab/CR) Excel lo ejecuta como fórmula: los títulos y SKU vienen de ML, se les antepone '.
const celda = (v) => {
  let t = typeof v === "number" ? String(v).replace(".", ",") : String(v ?? "");
  if (typeof v !== "number" && /^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return /[;"\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

/*
 * El CSV de la liquidación: una fila por ítem, las líneas sin precio al final (con el precio vacío) y el total.
 * Separado por ";" como espera Excel en español.
 */
export function csvDeLiquidacion(liq, formatoFecha = (f) => f) {
  const filas = [["Pedido", "Envío", "Despachado", "SKU", "Producto", "Cantidad", "Precio mayorista", "Subtotal"]];
  for (const p of liq.pedidos || []) {
    for (const i of p.items) {
      filas.push([p.pedidoExterno, p.envioId || "", formatoFecha(p.despachadoEn), i.sku, i.producto, i.cantidad, i.precioMayorista, i.subtotal]);
    }
  }
  for (const s of liq.sinPrecio || []) {
    const p = (liq.pedidos || []).find((x) => x.id === s.pedidoId);
    filas.push([p?.pedidoExterno || s.pedidoId, p?.envioId || "", formatoFecha(p?.despachadoEn), s.sku, "SIN PRECIO (no está en Stocker)", s.cantidad, "", ""]);
  }
  filas.push(["", "", "", "", "TOTAL", liq.unidades, "", liq.total]);
  return filas.map((f) => f.map(celda).join(";")).join("\r\n");
}
