import { useEffect, useState } from "react";
import { Plus, PencilLine, Shirt } from "lucide-react";
import { fetchTelas, createTela, updateTela } from "../services/telaService";
import { EmptyState, PageHeader } from "../components/ui/Layout";
import Modal from "../components/ui/Modal";
import StockTabs from "../components/stock/StockTabs";

/*
 * El catálogo de telas. Una misma prenda en dos telas son dos productos, y la
 * tela se elige de acá para que no haya "Frizado", "frizada" y "FRIZ". No se
 * borran: se desactivan (los productos y los SKU ya la nombran).
 */
export default function TelasPage() {
  const [telas, setTelas] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // null = cerrado; {} = nueva; { id, ... } = editando.
  const [form, setForm] = useState(null);
  const [errorForm, setErrorForm] = useState("");

  async function load() {
    setLoading(true); setError("");
    try { setTelas(await fetchTelas({ todas: true })); }
    catch (e) { setError(e.response?.data?.message || "Error al cargar las telas"); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  async function guardar(e) {
    e.preventDefault();
    setErrorForm("");
    try {
      if (form.id) await updateTela(form.id, { nombre: form.nombre, codigo: form.codigo });
      else await createTela({ nombre: form.nombre, codigo: form.codigo });
      setForm(null);
      await load();
    } catch (err) { setErrorForm(err.response?.data?.message || "No se pudo guardar."); }
  }

  async function alternar(t) {
    try { await updateTela(t.id, { activo: !t.activo }); await load(); }
    catch (err) { alert(err.response?.data?.message || "No se pudo cambiar."); }
  }

  return (
    <div>
      <PageHeader title="Stock" subtitle="Telas de los productos" />
      <StockTabs />
      <div className="mb-4 flex items-center justify-between">
        <div>
          <h3 className="font-display text-lg font-semibold text-ink-950">Telas</h3>
          <p className="text-sm text-ink-600">
            Un mismo modelo en otra tela es otro producto, con su stock y su publicación. El código (2 a 4 letras) va en el SKU de los productos nuevos.
          </p>
        </div>
        <button className="btn-accent" onClick={() => { setErrorForm(""); setForm({ nombre: "", codigo: "" }); }}>
          <Plus size={15} /> Nueva tela
        </button>
      </div>

      {error && <p className="mb-4 rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{error}</p>}

      {loading ? (
        <div className="card h-32 animate-pulse bg-paper-200/60" />
      ) : telas.length === 0 ? (
        <EmptyState icon={Shirt} title="Sin telas cargadas" description='Cargá la primera (ej. "Frizado", código FR).' />
      ) : (
        <div className="card overflow-x-auto p-0">
          <table className="w-full min-w-[420px] text-sm">
            <thead>
              <tr className="border-b border-line bg-paper-100 text-left text-xs uppercase tracking-wide text-ink-600">
                <th className="px-4 py-3 font-medium">Tela</th>
                <th className="px-4 py-3 font-medium">Código en el SKU</th>
                <th className="px-4 py-3 font-medium">Estado</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {telas.map((t) => (
                <tr key={t.id} className="border-b border-line last:border-0">
                  <td className={`px-4 py-3 font-medium ${t.activo ? "text-ink-900" : "text-ink-400"}`}>{t.nombre}</td>
                  <td className="px-4 py-3"><span className="tag-chip">{t.codigo}</span></td>
                  <td className="px-4 py-3 text-ink-700">{t.activo ? "Activa" : "Desactivada"}</td>
                  <td className="px-4 py-3 text-right">
                    <button className="btn-ghost px-2 py-1.5 text-xs" onClick={() => { setErrorForm(""); setForm({ ...t }); }}><PencilLine size={14} /> Editar</button>
                    <button className="btn-ghost px-2 py-1.5 text-xs" onClick={() => alternar(t)}>{t.activo ? "Desactivar" : "Activar"}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={!!form} onClose={() => setForm(null)} title={form?.id ? "Editar tela" : "Nueva tela"}>
        {form && (
          <form onSubmit={guardar} className="space-y-4">
            {errorForm && <p className="rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{errorForm}</p>}
            <div>
              <label className="label">Nombre *</label>
              <input className="input" maxLength={60} required value={form.nombre} onChange={(e) => setForm({ ...form, nombre: e.target.value })} />
              {form.id && <p className="mt-1 text-xs text-ink-500">Si lo cambiás, los productos de esta tela pasan a llevar el nombre nuevo.</p>}
            </div>
            <div>
              <label className="label">Código para el SKU *</label>
              <input className="input font-mono uppercase" maxLength={4} required value={form.codigo} onChange={(e) => setForm({ ...form, codigo: e.target.value })} />
              {form.id && <p className="mt-1 text-xs text-ink-500">Los SKU que ya existen no cambian.</p>}
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-ghost" onClick={() => setForm(null)}>Cancelar</button>
              <button type="submit" className="btn-accent">Guardar</button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
