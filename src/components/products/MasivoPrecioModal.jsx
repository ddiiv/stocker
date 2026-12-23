import { useMemo, useState } from "react";
import Modal from "../ui/Modal";
import { preciosMasivo } from "../../services/productService";
import { enTandas } from "../../utils/tandas";
import { itemsDePrecio, corte, numero } from "../../utils/accionesMasivas";

const REDONDEOS = [[1, "$1"], [10, "$10"], [100, "$100"], [1000, "$1.000"]];
const MAX_PRECIO = 9999999999.99;
const plata = (n) => `$ ${Number(n).toLocaleString("es-AR", { maximumFractionDigits: 2 })}`;

/*
 * Precio minorista y/o mayorista de las variantes elegidas: un valor fijo o un ajuste en %. El % se calcula acá y viaja
 * como importe final, así lo que se ve en la vista previa es lo que se graba. Un precio vacío no cambia.
 */
export default function MasivoPrecioModal({ variantes, onClose, onHecho, onError }) {
  const [modo, setModo] = useState("fijar");
  const [minorista, setMinorista] = useState("");
  const [mayorista, setMayorista] = useState("");
  const [redondeo, setRedondeo] = useState(1);
  const [trabajando, setTrabajando] = useState(false);
  const [error, setError] = useState("");

  // Lo que está mal en lo escrito (o null): sin eso no hay vista previa.
  const problema = useMemo(() => {
    const valores = [numero(minorista), numero(mayorista)];
    if (valores.every((x) => x === "")) return "Poné el precio minorista, el mayorista o los dos.";
    for (const x of valores.filter((y) => y !== "")) {
      if (!Number.isFinite(x)) return "Poné números, por ejemplo 12500 o 8,5.";
      if (modo === "fijar") {
        if (!(x > 0)) return "El precio tiene que ser mayor que 0.";
        if (x > MAX_PRECIO) return "El precio pasa el máximo permitido.";
        if (Math.abs(x * 100 - Math.round(x * 100)) > 1e-6) return "El precio lleva hasta 2 decimales.";
      } else if (x === 0 || x < -50 || x > 200) return "El ajuste va de -50 a 200 %, y distinto de 0.";
    }
    return null;
  }, [modo, minorista, mayorista]);

  const vista = useMemo(
    () => (problema ? null : itemsDePrecio(variantes, { modo, minorista: numero(minorista), mayorista: numero(mayorista), redondeo: Number(redondeo) })),
    [problema, variantes, modo, minorista, mayorista, redondeo],
  );
  const porId = useMemo(() => new Map(variantes.map((v) => [v.id, v])), [variantes]);
  const demasiado = vista?.items.some((i) => [i.precioMinorista, i.precioMayorista].some((p) => p > MAX_PRECIO));

  async function aplicar() {
    if (problema) return setError(problema);
    if (!vista.items.length) return setError("Ninguna variante cambiaría de precio.");
    if (demasiado) return setError("Algún precio pasaría el máximo permitido.");
    setTrabajando(true); setError("");
    try {
      await enTandas(vista.items, 500, (tanda) => preciosMasivo(tanda));
      onClose();
      onHecho(`Se cambió el precio de ${vista.items.length} variante(s).${vista.salteadas ? ` ${vista.salteadas} sin precio base: no cambiaron.` : ""}`);
    } catch (e) {
      const c = corte(e, vista.items.length, "No se pudieron cambiar los precios.");
      if (c.hechas) { onClose(); onError(c.mensaje); } else setError(c.mensaje);
    } finally {
      setTrabajando(false);
    }
  }

  const unidad = modo === "fijar" ? "$" : "%";
  return (
    <Modal open onClose={() => { if (!trabajando) onClose(); }} title="Cambiar precio" width="max-w-2xl">
      <div className="space-y-4">
        <p className="text-sm text-ink-600">
          Se aplica a las {variantes.length} variante(s) elegidas. Lo que dejes vacío no cambia. Quedan con precio propio: si después cambiás el precio del producto, éstas no lo siguen (salvo que quede igual).
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="mp-modo">Cómo</label>
            <select id="mp-modo" className="input" value={modo} onChange={(e) => setModo(e.target.value)}>
              <option value="fijar">Fijar valor ($)</option>
              <option value="porcentaje">Ajustar en %</option>
            </select>
          </div>
          {modo === "porcentaje" && (
            <div>
              <label className="label" htmlFor="mp-redondeo">Redondear a</label>
              <select id="mp-redondeo" className="input" value={redondeo} onChange={(e) => setRedondeo(e.target.value)}>
                {REDONDEOS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
              </select>
            </div>
          )}
          <div>
            <label className="label" htmlFor="mp-min">Minorista ({unidad})</label>
            <input id="mp-min" className="input" inputMode="decimal" autoFocus value={minorista} onChange={(e) => setMinorista(e.target.value)}
              placeholder={modo === "fijar" ? "Sin cambios" : "Con signo: 8 sube, -5 baja"} />
          </div>
          <div>
            <label className="label" htmlFor="mp-may">Mayorista ({unidad})</label>
            <input id="mp-may" className="input" inputMode="decimal" value={mayorista} onChange={(e) => setMayorista(e.target.value)}
              placeholder={modo === "fijar" ? "Sin cambios" : "Con signo: 8 sube, -5 baja"} />
          </div>
        </div>

        {error && <p role="alert" className="text-sm text-brick-500">{error}</p>}
        {problema && (minorista.trim() || mayorista.trim()) && <p className="text-sm text-ink-600">{problema}</p>}

        {vista && (
          <div>
            <p className="mb-2 text-sm font-medium text-ink-900" aria-live="polite">
              Cambian {vista.items.length} variante(s){vista.salteadas ? `; ${vista.salteadas} sin precio base: no cambian` : ""}
            </p>
            {vista.items.length > 0 && (
              <div className="max-h-64 overflow-y-auto rounded-md border border-line">
                <table className="w-full text-sm">
                  <thead className="bg-paper-200 text-left text-xs text-ink-600">
                    <tr><th className="px-3 py-2">SKU</th><th className="px-3 py-2">Precio</th><th className="px-3 py-2 text-right">Antes</th><th className="px-3 py-2 text-right">Después</th></tr>
                  </thead>
                  <tbody>
                    {vista.items.slice(0, 20).flatMap((i) => {
                      const v = porId.get(i.variantId);
                      return [["precioMinorista", "precio", "Minorista"], ["precioMayorista", "precioMayorista", "Mayorista"]]
                        .filter(([campo]) => campo in i)
                        .map(([campo, efectivo, nombre]) => (
                          <tr key={`${i.variantId}-${campo}`} className="border-t border-line">
                            <td className="px-3 py-2">{v.sku}</td>
                            <td className="px-3 py-2 text-ink-600">{nombre}</td>
                            <td className="px-3 py-2 text-right">{plata(v[efectivo])}</td>
                            <td className="px-3 py-2 text-right">{plata(i[campo] ?? v.precioPadre[campo])}</td>
                          </tr>
                        ));
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {vista.items.length > 20 && <p className="mt-1 text-xs text-ink-500">Se muestran las primeras 20.</p>}
          </div>
        )}

        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose} disabled={trabajando}>Cancelar</button>
          <button type="button" className="btn-accent" onClick={aplicar} disabled={trabajando || !vista || !vista.items.length || demasiado}>
            {trabajando ? "Guardando…" : "Aplicar"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
