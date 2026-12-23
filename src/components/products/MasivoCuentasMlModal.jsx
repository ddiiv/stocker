import { useEffect, useMemo, useState } from "react";
import Modal from "../ui/Modal";
import { getProductosPorCuentaMl, setProductosPorCuentaMl } from "../../services/mercadolibreService";
import { enTandas } from "../../utils/tandas";
import { cuentasFinales, corte } from "../../utils/accionesMasivas";

/*
 * Agregar o quitar cuentas de Mercado Libre. La cuenta es del PRODUCTO: la selección de variantes se traduce a sus
 * productos. El back recibe el conjunto final de cada uno, y la cuenta quitada deja lo publicado ahí en 0.
 */
export default function MasivoCuentasMlModal({ variantes, onClose, onHecho, onError }) {
  const [datos, setDatos] = useState(null);
  const [accion, setAccion] = useState({}); // cuentaId → "agregar" | "quitar"; sin clave = no tocar
  const [trabajando, setTrabajando] = useState(false);
  const [error, setError] = useState("");
  const [resultado, setResultado] = useState(null); // { ok, fallos, avisos }

  useEffect(() => {
    getProductosPorCuentaMl().then(setDatos).catch((e) => setError(e.response?.data?.message || "No se pudieron leer las cuentas de Mercado Libre."));
  }, []);

  const productos = useMemo(() => {
    const ids = new Set(variantes.map((v) => v.productId));
    return (datos?.productos || []).filter((p) => ids.has(p.productId));
  }, [datos, variantes]);

  const agregar = Object.keys(accion).filter((id) => accion[id] === "agregar").map(Number);
  const quitar = Object.keys(accion).filter((id) => accion[id] === "quitar").map(Number);
  const { cambios, salteados } = useMemo(() => {
    if (!datos || (!agregar.length && !quitar.length)) return { cambios: [], salteados: 0 };
    const cambios = [];
    let salteados = 0;
    for (const p of productos) {
      const finales = cuentasFinales(p.efectivas, { agregar, quitar }, datos.maximo);
      // Sin cuentas finales: pasa el tope, o es su única cuenta.
      if (!finales) { salteados++; continue; }
      if (finales.length !== p.efectivas.length || finales.some((id) => !p.efectivas.includes(id))) cambios.push({ productId: p.productId, cuentaIds: finales });
    }
    return { cambios, salteados };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datos, productos, accion]);

  async function aplicar() {
    if (!cambios.length) return setError("No hay nada para cambiar con lo elegido.");
    const nombres = (datos.cuentas || []).filter((c) => quitar.includes(c.id)).map((c) => c.nombre).join(", ");
    if (quitar.length && !confirm(`Quitar ${nombres}: lo que esos productos tengan publicado ahí queda en 0 (pausado). ¿Seguir?`)) return;
    setTrabajando(true); setError("");
    const resultados = [], avisos = [];
    try {
      await enTandas(cambios, 200, async (tanda) => {
        const r = await setProductosPorCuentaMl(tanda);
        resultados.push(...(r.resultados || []));
        avisos.push(...(r.avisos || []));
        return r;
      });
      const titulo = new Map(productos.map((p) => [p.productId, p.titulo]));
      setResultado({
        ok: resultados.filter((r) => r.ok).length,
        fallos: resultados.filter((r) => !r.ok).map((r) => `${titulo.get(r.productId) || r.productId}: ${r.error}`),
        avisos: [...new Set(avisos)],
      });
    } catch (e) {
      const c = corte(e, cambios.length, "No se pudieron guardar las cuentas.");
      if (c.hechas) { onClose(); onError(c.mensaje); } else setError(c.mensaje);
    } finally {
      setTrabajando(false);
    }
  }

  function cerrar() {
    if (trabajando) return;
    if (!resultado) return onClose();
    const { ok, fallos, avisos } = resultado;
    onHecho(`Cuentas de Mercado Libre: ${ok} producto(s) cambiado(s)${fallos.length ? `, ${fallos.length} sin cambiar` : ""}.${avisos.length ? `\n${avisos.join("\n")}` : ""}`);
  }

  return (
    <Modal open onClose={cerrar} title="Cuentas de Mercado Libre" width="max-w-xl">
      <div className="space-y-4">
        {resultado ? (
          <>
            <p className="text-sm font-medium text-ink-900">Se cambiaron {resultado.ok} producto(s).</p>
            {resultado.fallos.length > 0 && (
              <div className="text-sm text-brick-500">
                <p>No se pudo en:</p>
                <ul className="list-inside list-disc">{resultado.fallos.map((f) => <li key={f}>{f}</li>)}</ul>
              </div>
            )}
            {resultado.avisos.map((a) => <p key={a} className="text-sm text-ink-700">{a}</p>)}
            <div className="flex justify-end"><button type="button" className="btn-accent" onClick={cerrar}>Cerrar</button></div>
          </>
        ) : (
          <>
            <p className="text-sm text-ink-600">
              Se aplica al producto entero ({productos.length} producto(s)), no sólo a las variantes marcadas. Hasta {datos?.maximo ?? 3} cuentas por producto.
            </p>
            {!datos && !error && <p className="text-sm text-ink-500">Cargando…</p>}
            {datos && (
              <div className="space-y-2">
                {datos.cuentas.map((c) => {
                  const hoy = productos.filter((p) => p.efectivas.includes(c.id)).length;
                  return (
                    <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line px-3 py-2">
                      <div>
                        <p className="text-sm font-medium text-ink-900">{c.nombre}{c.principal ? " (principal)" : ""}</p>
                        <p className="text-xs text-ink-500">Hoy en {hoy} de {productos.length}</p>
                      </div>
                      <select className="input w-auto" aria-label={`Qué hacer con ${c.nombre}`} value={accion[c.id] || ""}
                        onChange={(e) => setAccion((a) => { const n = { ...a }; if (e.target.value) n[c.id] = e.target.value; else delete n[c.id]; return n; })}>
                        <option value="">No tocar</option>
                        <option value="agregar">Agregar</option>
                        <option value="quitar">Quitar</option>
                      </select>
                    </div>
                  );
                })}
                {(agregar.length > 0 || quitar.length > 0) && (
                  <p className="text-sm text-ink-700" aria-live="polite">
                    Cambian {cambios.length} producto(s){salteados ? `; ${salteados} no: pasarían el tope o se quedarían sin cuenta` : ""}.
                  </p>
                )}
              </div>
            )}
            {error && <p role="alert" className="text-sm text-brick-500">{error}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-ghost" onClick={onClose} disabled={trabajando}>Cancelar</button>
              <button type="button" className="btn-accent" onClick={aplicar} disabled={trabajando || !cambios.length}>{trabajando ? "Guardando…" : "Aplicar"}</button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
