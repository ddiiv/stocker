import { useState } from "react";
import { pausarVariantes, pausarProductos, eliminarVariantes } from "../../services/productService";
import { enTandas } from "../../utils/tandas";
import { planPausa } from "../../utils/accionesMasivas";
import MasivoPrecioModal from "./MasivoPrecioModal";
import MasivoStockModal from "./MasivoStockModal";
import MasivoCuentasMlModal from "./MasivoCuentasMlModal";

// Lo que dura un pedido de bajas: cada una revisa Mercado Libre y el proxy corta a los 30 s.
const TANDA_BAJAS = 100;

/*
 * Acciones sobre las variantes marcadas en el listado de Stock. `variantes` son las que se ven en la página
 * (con su `productId`, `pausado` y `productoPausado`); `completos`, los productos marcados con todas sus variantes. Cada acción avisa al terminar con `onHecho(mensaje)`, o con
 * `onError(mensaje)` si se cortó, y la página recarga en los dos casos.
 */
export default function BarraAccionesStock({ variantes, completos, puedeCuentas, onLimpiar, onHecho, onError }) {
  const [modal, setModal] = useState(null); // "precio" | "stock" | "cuentas"
  const [trabajando, setTrabajando] = useState(false);
  const productos = new Set(variantes.map((v) => v.productId)).size;

  async function pausar(pausar) {
    const { productIds, variantIds, siguenEnCero } = planPausa(variantes, completos, pausar);
    const enCero = siguenEnCero ? `${siguenEnCero} variante(s) siguen en 0 porque su producto está pausado entero: marcalo completo y reactivá, o reactivalo desde su ficha.` : "";
    if (!productIds.length && !variantIds.length) return onHecho([pausar ? "Ya estaban pausadas." : "Ya estaban activas.", enCero].filter(Boolean).join("\n"));
    const que = [productIds.length && `${productIds.length} producto(s)`, variantIds.length && `${variantIds.length} variante(s)`].filter(Boolean).join(" y ");
    if (pausar && !confirm(`¿Pausar ${que}?\n\nSalen con 0 en todos los canales aunque tengan stock, hasta que los reactives.`)) return;
    setTrabajando(true);
    const avisos = [];
    let hechas = 0;
    try {
      await enTandas(productIds, 500, async (tanda) => { const r = await pausarProductos(tanda, pausar); hechas += r.cambiados; avisos.push(...(r?.avisos || [])); });
      await enTandas(variantIds, 500, async (tanda) => { const r = await pausarVariantes(tanda, pausar); hechas += r.cambiadas; avisos.push(...(r?.avisos || [])); });
      onHecho([
        `${que} ${pausar ? "pausado(s)" : "reactivado(s)"}.`,
        hechas < productIds.length + variantIds.length && "Alguno ya no existía y no se tocó.",
        enCero,
        ...new Set(avisos),
      ].filter(Boolean).join("\n"));
    } catch (e) {
      const total = productIds.length + variantIds.length, motivo = e.response?.data?.message || "No se pudo cambiar la pausa.";
      onError(hechas ? `Se cortó: se hicieron ${hechas} de ${total}. ${motivo}` : motivo);
    } finally {
      setTrabajando(false);
    }
  }

  async function eliminar() {
    if (!confirm(`¿Eliminar ${variantes.length} variante(s) de ${productos} producto(s)?\n\nSu stock queda en 0 (lo apartado para pedidos online se conserva) y lo publicado en Mercado Libre también. El historial no se borra. No se puede deshacer.`)) return;
    setTrabajando(true);
    const ids = variantes.map((v) => v.id);
    let eliminadas = 0;
    const fallidas = [], avisos = [];
    try {
      await enTandas(ids, TANDA_BAJAS, async (tanda) => {
        const r = await eliminarVariantes(tanda);
        eliminadas += r.eliminadas;
        fallidas.push(...(r.fallidas || []));
        avisos.push(...(r.avisos || []));
      });
      onHecho([
        `Se eliminaron ${eliminadas}.`,
        fallidas.length && `No se eliminaron ${fallidas.length}:\n${fallidas.map((f) => `${f.sku}: ${f.motivo}`).join("\n")}`,
        ...new Set(avisos),
      ].filter(Boolean).join("\n"));
    } catch (e) {
      // Lo ya eliminado se cuenta aparte de `corte`: sus tandas no devuelven una cantidad pareja.
      const motivo = e.response?.data?.message || "No se pudo eliminar.";
      onError(eliminadas ? `Se cortó: se eliminaron ${eliminadas} de ${ids.length}. ${motivo}` : motivo);
    } finally {
      setTrabajando(false);
    }
  }

  return (
    <>
      <div className="card sticky bottom-3 z-10 mt-3 flex flex-wrap items-center gap-2 px-4 py-2 text-sm">
        <span className="mr-2 font-medium text-ink-900">{variantes.length} variante(s) de {productos} producto(s)</span>
        <button type="button" className="btn-ghost px-3 py-1.5 text-xs" disabled={trabajando} onClick={() => pausar(true)}>Pausar</button>
        <button type="button" className="btn-ghost px-3 py-1.5 text-xs" disabled={trabajando} onClick={() => pausar(false)}>Reactivar</button>
        <button type="button" className="btn-ghost px-3 py-1.5 text-xs" disabled={trabajando} onClick={() => setModal("precio")}>Precio</button>
        <button type="button" className="btn-ghost px-3 py-1.5 text-xs" disabled={trabajando} onClick={() => setModal("stock")}>Stock mín. y margen</button>
        {puedeCuentas && <button type="button" className="btn-ghost px-3 py-1.5 text-xs" disabled={trabajando} onClick={() => setModal("cuentas")}>Cuentas de ML</button>}
        <button type="button" className="btn-ghost px-3 py-1.5 text-xs text-brick-500" disabled={trabajando} onClick={eliminar}>{trabajando ? "Trabajando…" : "Eliminar"}</button>
        <button type="button" className="btn-ghost ml-auto px-3 py-1.5 text-xs" disabled={trabajando} onClick={onLimpiar}>Limpiar</button>
      </div>
      {modal === "precio" && <MasivoPrecioModal variantes={variantes} onClose={() => setModal(null)} onHecho={onHecho} onError={onError} />}
      {modal === "stock" && <MasivoStockModal variantes={variantes} onClose={() => setModal(null)} onHecho={onHecho} onError={onError} />}
      {modal === "cuentas" && <MasivoCuentasMlModal variantes={variantes} onClose={() => setModal(null)} onHecho={onHecho} onError={onError} />}
    </>
  );
}
