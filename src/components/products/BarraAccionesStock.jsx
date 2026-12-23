import { useState } from "react";
import { pausarVariantes, eliminarVariantes } from "../../services/productService";
import { enTandas } from "../../utils/tandas";
import { corte } from "../../utils/accionesMasivas";
import MasivoPrecioModal from "./MasivoPrecioModal";
import MasivoStockModal from "./MasivoStockModal";
import MasivoCuentasMlModal from "./MasivoCuentasMlModal";

// Lo que dura un pedido de bajas: cada una revisa Mercado Libre y el proxy corta a los 30 s.
const TANDA_BAJAS = 100;

/*
 * Acciones sobre las variantes marcadas en el listado de Stock. `variantes` son las que se ven en la página
 * (con su `productId`, `pausado` y `productoPausado`). Cada acción avisa al terminar con `onHecho(mensaje)`, o con
 * `onError(mensaje)` si se cortó, y la página recarga en los dos casos.
 */
export default function BarraAccionesStock({ variantes, puedeCuentas, onLimpiar, onHecho, onError }) {
  const [modal, setModal] = useState(null); // "precio" | "stock" | "cuentas"
  const [trabajando, setTrabajando] = useState(false);
  const productos = new Set(variantes.map((v) => v.productId)).size;

  async function pausar(pausar) {
    // Sólo las que cambian: reactivar algo que no estaba pausado avisaría en falso que quedó en 0 en las cuentas sin sincronización.
    const ids = variantes.filter((v) => v.pausado !== pausar).map((v) => v.id);
    if (!ids.length) return onHecho(pausar ? "Ya estaban pausadas." : "Ya estaban activas.");
    if (pausar && !confirm(`¿Pausar ${ids.length} variante(s)?\n\nSalen con 0 en todos los canales aunque tengan stock, hasta que las reactives.`)) return;
    setTrabajando(true);
    const avisos = [];
    try {
      await enTandas(ids, 500, async (tanda) => { const r = await pausarVariantes(tanda, pausar); avisos.push(...(r?.avisos || [])); });
      const enProductoPausado = pausar ? 0 : variantes.filter((v) => v.pausado && v.productoPausado).length;
      onHecho([
        `${ids.length} variante(s) ${pausar ? "pausada(s)" : "reactivada(s)"}.`,
        enProductoPausado && `${enProductoPausado} siguen en 0 porque su producto está pausado entero: reactivalo desde su ficha.`,
        ...new Set(avisos),
      ].filter(Boolean).join("\n"));
    } catch (e) {
      onError(corte(e, ids.length, "No se pudo cambiar la pausa.").mensaje);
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
