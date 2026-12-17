/*
 * El consolidado ("qué bajar del estante") y el resumen de la jornada, recalculados desde los paquetes que se
 * ven. El servidor los arma con TODOS los paquetes de la jornada; al filtrar por cuenta de ML hay que rehacerlos
 * o los contadores y la lista de picking siguen incluyendo lo de las otras cuentas.
 *
 * Es la misma regla que enviosDelDiaService del backend: un pack se abre en lo que lleva adentro, lo ya despachado
 * no se baja y `locationId` deja sólo las líneas de ese local.
 */
export function consolidarPaquetes(paquetes, locationId) {
  const acumulado = new Map();
  const sumar = (linea, unidades) => {
    const k = `${linea.locationId || 0}::${linea.sku}`;
    if (!acumulado.has(k)) {
      acumulado.set(k, {
        sku: linea.sku, titulo: linea.titulo, modelo: linea.modelo || null, variante: linea.variante,
        variante1Nombre: linea.variante1Nombre || null, variante1Valor: linea.variante1Valor || null,
        variante2Nombre: linea.variante2Nombre || null, variante2Valor: linea.variante2Valor || null,
        codigoBarras: linea.codigoBarras, locationId: linea.locationId, local: linea.local,
        unidades: 0, enPaquetes: 0, sinResolver: linea.sinResolver, sinApartar: linea.sinApartar || false,
        deLosPacks: linea.deLosPacks || null,
      });
    }
    const acc = acumulado.get(k);
    acc.unidades += unidades;
    acc.enPaquetes += 1;
    if (linea.deLosPacks) acc.deLosPacks = [...new Set([...(acc.deLosPacks || []), ...linea.deLosPacks])];
  };
  for (const p of paquetes) {
    if (p.estadoEnvio === "despachado") continue;
    for (const i of p.items || []) {
      if (locationId && i.locationId !== Number(locationId)) continue;
      if (i.esPack && i.componentes?.length) {
        for (const c of i.componentes) {
          sumar({
            ...c, locationId: i.locationId, local: i.local, sinResolver: false, sinApartar: i.sinApartar, deLosPacks: [i.sku],
          }, c.cantidad);
        }
        continue;
      }
      sumar(i, i.cantidad);
    }
  }
  return [...acumulado.values()].sort((a, b) => (
    (a.local || "").localeCompare(b.local || "")
    || (a.titulo || a.sku).localeCompare(b.titulo || b.sku)
    || (a.variante || "").localeCompare(b.variante || "")
  ));
}

export function resumirPaquetes(paquetes, consolidado) {
  return {
    paquetes: paquetes.length,
    ventas: paquetes.reduce((n, p) => n + (p.ventas?.length || 0), 0),
    pendientes: paquetes.filter((p) => p.estadoEnvio === "pendiente").length,
    despachados: paquetes.filter((p) => p.estadoEnvio === "despachado").length,
    conFaltante: paquetes.filter((p) => p.situacion === "con_faltante").length,
    unidades: consolidado.reduce((s, l) => s + l.unidades, 0),
    referencias: consolidado.length,
    flex: paquetes.filter((p) => p.envioTipo === "flex").length,
    atrasados: paquetes.filter((p) => p.atrasado).length,
  };
}
