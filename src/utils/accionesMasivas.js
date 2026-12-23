/*
 * Cuentas de las acciones masivas del listado de Stock. Puras y sin imports, para probarlas sin el navegador.
 */

/*
 * Misma cuenta que `nuevoPrecio` de `preciosPorcentaje` (back): en centavos y redondeando antes del techo, porque
 * 1000 × 1,10 da 1100.0000000000002 en coma flotante y el techo lo subiría a 1101. Devuelve null si el precio no se
 * puede ajustar (base 0) o quedaría en 0 o menos.
 */
export function precioAjustado(actual, pct, redondeo) {
  if (!(actual > 0)) return null;
  const bruto = Math.round(actual * (100 + pct)) / 100;
  let despues = Math.ceil(Math.round(bruto * 100) / 100 / redondeo) * redondeo;
  // Bajando, el redondeo hacia arriba no puede terminar subiendo el precio.
  if (pct < 0) despues = Math.min(despues, actual);
  return despues > 0 ? despues : null;
}

/*
 * Los ítems de `precios-masivo` para estas variantes. `modo` "fijar" (el valor tal cual) o "porcentaje". Un precio vacío
 * no va en el ítem. Si el nuevo valor es igual al del producto se manda null: la variante vuelve a heredar en vez de
 * copiar el número. En porcentaje, la variante sin precio base no se toca y suma en `salteadas`.
 */
export function itemsDePrecio(variantes, { modo, minorista, mayorista, redondeo = 1 }) {
  const campos = [
    ["precioMinorista", "precio", minorista],
    ["precioMayorista", "precioMayorista", mayorista],
  ].filter(([, , valor]) => valor !== "" && valor !== null && valor !== undefined);
  const items = [];
  let salteadas = 0;
  for (const v of variantes) {
    const item = { variantId: v.id };
    let salteo = false;
    for (const [campo, efectivo, valor] of campos) {
      const nuevo = modo === "porcentaje" ? precioAjustado(Number(v[efectivo]), Number(valor), redondeo) : Number(valor);
      if (nuevo === null) { salteo = true; continue; }
      item[campo] = nuevo === Number(v.precioPadre?.[campo]) ? null : nuevo;
    }
    if (Object.keys(item).length > 1) items.push(item);
    else if (salteo) salteadas++;
  }
  return { items, salteadas };
}

/*
 * El conjunto FINAL de cuentas de ML de un producto: las que tiene hoy, más `agregar`, menos `quitar`. Devuelve null si
 * queda vacío (el back lo leería como "va a la principal") o pasa el tope: ese producto no se manda.
 */
export function cuentasFinales(efectivas, { agregar = [], quitar = [] }, maximo) {
  const finales = [...new Set([...efectivas, ...agregar])].filter((id) => !quitar.includes(id));
  return finales.length && finales.length <= maximo ? finales : null;
}

/*
 * Cuando una acción por tandas se corta (`enTandas` deja en `e.sinMandar` lo que no se mandó): cuántas se hicieron
 * y el mensaje para mostrar. Con alguna hecha hay que recargar el listado; con ninguna, el error se queda en el modal.
 */
export function corte(e, total, porDefecto) {
  const motivo = e.response?.data?.message || porDefecto;
  const hechas = total - (e.sinMandar?.length ?? total);
  return { hechas, mensaje: hechas ? `Se cortó: se hicieron ${hechas} de ${total}. ${motivo}` : motivo };
}

// "12.500" es doce mil quinientos: el punto con grupos de 3 es de miles, no decimal.
export function numero(texto) {
  let t = texto.trim();
  if (t === "") return "";
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) t = t.replace(/\./g, "");
  return Number(t.replace(",", "."));
}
