import { useEffect, useState } from "react";
import { fetchTelas, createTela } from "../../services/telaService";

/*
 * La tela de un producto, elegida del catálogo de telas del negocio (así no hay
 * "Frizado", "frizada" y "FRIZ"). Con alta rápida: "Nueva tela…" pide nombre y
 * código (2 a 4 letras, el que lleva el SKU de los productos nuevos) y la deja
 * elegida. Controlado: `value` es el nombre de la tela y `onChange` recibe el
 * nombre ("" = sin tela). `excluir` saca una tela de la lista (la del original,
 * al crear otra versión). Sin permiso de edición no se ofrece el alta.
 */
export default function SelectDeTela({ value = "", onChange, excluir = "", puedeCrear = true, label = "Tela", id }) {
  const [telas, setTelas] = useState([]);
  const [alta, setAlta] = useState(false);
  const [nuevo, setNuevo] = useState({ nombre: "", codigo: "" });
  const [error, setError] = useState("");
  const [guardando, setGuardando] = useState(false);

  useEffect(() => { fetchTelas().then(setTelas).catch(() => {}); }, []);

  // La que ya tiene el producto se ofrece aunque se haya desactivado: editar no la tiene que borrar.
  const opciones = telas.filter((t) => t.nombre !== excluir);
  const faltaActual = value && !opciones.some((t) => t.nombre === value);

  async function crear() {
    setError("");
    setGuardando(true);
    try {
      const t = await createTela({ nombre: nuevo.nombre, codigo: nuevo.codigo });
      setTelas((prev) => [...prev, t].sort((a, b) => a.nombre.localeCompare(b.nombre, "es")));
      setAlta(false);
      setNuevo({ nombre: "", codigo: "" });
      onChange(t.nombre);
    } catch (e) {
      setError(e.response?.data?.message || "No se pudo crear la tela.");
    } finally { setGuardando(false); }
  }

  return (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      <select id={id} className="input" value={alta ? "__nueva__" : value}
        onChange={(e) => (e.target.value === "__nueva__" ? setAlta(true) : (setAlta(false), onChange(e.target.value)))}>
        <option value="">—</option>
        {faltaActual && <option value={value}>{value}</option>}
        {opciones.map((t) => <option key={t.id} value={t.nombre}>{t.nombre} ({t.codigo})</option>)}
        {puedeCrear && <option value="__nueva__">＋ Nueva tela…</option>}
      </select>
      {alta && (
        <div className="mt-2 rounded-md border border-line bg-paper-100 p-3">
          <div className="grid grid-cols-3 gap-2">
            <input className="input col-span-2" placeholder="Nombre (Frizado)" maxLength={60} value={nuevo.nombre}
              onChange={(e) => setNuevo((n) => ({ ...n, nombre: e.target.value }))} />
            <input className="input font-mono uppercase" placeholder="FR" maxLength={4} value={nuevo.codigo}
              onChange={(e) => setNuevo((n) => ({ ...n, codigo: e.target.value }))} />
          </div>
          <p className="mt-1 text-xs text-ink-500">El código (2 a 4 letras) va en el SKU de los productos nuevos.</p>
          {error && <p className="field-error">{error}</p>}
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" className="btn-ghost px-3 py-1 text-xs" onClick={() => { setAlta(false); setError(""); }}>Cancelar</button>
            <button type="button" className="btn-accent px-3 py-1 text-xs" disabled={guardando || !nuevo.nombre.trim() || !nuevo.codigo.trim()} onClick={crear}>
              {guardando ? "Creando…" : "Crear tela"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
