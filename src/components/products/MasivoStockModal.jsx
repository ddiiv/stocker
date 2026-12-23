import { useState } from "react";
import Modal from "../ui/Modal";
import { editarVariantesMasivo } from "../../services/productService";
import { enTandas } from "../../utils/tandas";
import { corte } from "../../utils/accionesMasivas";

const entero = (t) => (/^\d{1,6}$/.test(t.trim()) ? Number(t) : null);

/*
 * Mismo stock mínimo y/o margen de Mercado Libre para todas las variantes elegidas. Vacío = no cambia.
 */
export default function MasivoStockModal({ variantes, onClose, onHecho, onError }) {
  const [minimo, setMinimo] = useState("");
  const [margen, setMargen] = useState("");
  const [trabajando, setTrabajando] = useState(false);
  const [error, setError] = useState("");

  async function aplicar() {
    const cambios = {};
    for (const [campo, texto, nombre] of [["stockMinimo", minimo, "El stock mínimo"], ["margenMl", margen, "El margen de ML"]]) {
      if (texto.trim() === "") continue;
      const n = entero(texto);
      if (n === null || n > 100000) return setError(`${nombre} tiene que ser un número entero de 0 a 100.000.`);
      cambios[campo] = n;
    }
    if (!Object.keys(cambios).length) return setError("Poné el stock mínimo, el margen de ML o los dos.");
    const ids = variantes.map((v) => v.id);
    setTrabajando(true); setError("");
    try {
      await enTandas(ids, 500, (tanda) => editarVariantesMasivo(tanda, cambios));
      const dicho = [cambios.stockMinimo !== undefined && `stock mínimo ${cambios.stockMinimo}`, cambios.margenMl !== undefined && `margen de ML ${cambios.margenMl}`].filter(Boolean).join(" y ");
      onClose();
      onHecho(`${ids.length} variante(s) con ${dicho}.`);
    } catch (e) {
      const c = corte(e, ids.length, "No se pudo guardar.");
      if (c.hechas) { onClose(); onError(c.mensaje); } else setError(c.mensaje);
    } finally {
      setTrabajando(false);
    }
  }

  return (
    <Modal open onClose={() => { if (!trabajando) onClose(); }} title="Stock mínimo y margen de ML">
      <div className="space-y-4">
        <p className="text-sm text-ink-600">Se aplica a las {variantes.length} variante(s) elegidas. Lo que dejes vacío no cambia.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="ms-minimo">Stock mínimo</label>
            <input id="ms-minimo" className="input" inputMode="numeric" autoFocus value={minimo} onChange={(e) => setMinimo(e.target.value)} placeholder="Sin cambios" />
          </div>
          <div>
            <label className="label" htmlFor="ms-margen">Margen de Mercado Libre</label>
            <input id="ms-margen" className="input" inputMode="numeric" value={margen} onChange={(e) => setMargen(e.target.value)} placeholder="Sin cambios" />
            <p className="mt-1 text-xs text-ink-500">Unidades que no se publican en ML.</p>
          </div>
        </div>
        {error && <p role="alert" className="text-sm text-brick-500">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose} disabled={trabajando}>Cancelar</button>
          <button type="button" className="btn-accent" onClick={aplicar} disabled={trabajando}>{trabajando ? "Guardando…" : "Aplicar"}</button>
        </div>
      </div>
    </Modal>
  );
}
