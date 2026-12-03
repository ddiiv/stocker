import { useEffect, useState } from "react";
import Modal from "../ui/Modal";
import SelectDeTela from "./SelectDeTela";
import { crearVersionOtraTela } from "../../services/telaService";

/*
 * "Crear versión en otra tela": duplica el producto (modelo, categoría, género,
 * descripción, precios y variantes) en otra tela, con stock 0, sin publicación
 * de Mercado Libre y con el código de la tela en el SKU. El stock del original
 * no se toca ni se migra. El título y el SKU se pueden dejar en blanco: salen
 * solos; si algún SKU ya existe el servidor lo dice (409) y no crea nada.
 */
export default function OtraTelaModal({ open, onClose, productId, telaActual, onCreada }) {
  const [tela, setTela] = useState("");
  const [titulo, setTitulo] = useState("");
  const [sku, setSku] = useState("");
  const [error, setError] = useState("");
  const [creando, setCreando] = useState(false);

  useEffect(() => { if (open) { setTela(""); setTitulo(""); setSku(""); setError(""); } }, [open]);

  async function crear(e) {
    e.preventDefault();
    setError(""); setCreando(true);
    try {
      const nuevo = await crearVersionOtraTela(productId, {
        tela, ...(titulo.trim() ? { titulo: titulo.trim() } : {}), ...(sku.trim() ? { sku: sku.trim().toUpperCase() } : {}),
      });
      onCreada(nuevo);
    } catch (err) {
      setError(err.response?.data?.message || "No se pudo crear la versión.");
    } finally { setCreando(false); }
  }

  return (
    <Modal open={open} onClose={onClose} title="Crear versión en otra tela">
      <form onSubmit={crear} className="space-y-4">
        {error && <p className="rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{error}</p>}
        <SelectDeTela label="Tela de la nueva versión *" value={tela} onChange={setTela} excluir={telaActual || ""} />
        <div>
          <label className="label">Título (opcional)</label>
          <input className="input" maxLength={200} value={titulo} onChange={(e) => setTitulo(e.target.value)} placeholder="Sale del original, con la tela nueva" />
        </div>
        <div>
          <label className="label">SKU padre (opcional)</label>
          <input className="input font-mono uppercase" maxLength={80} value={sku} onChange={(e) => setSku(e.target.value)} placeholder="Sale del original, con el código de la tela" />
        </div>
        <p className="rounded-md bg-paper-100 px-3 py-2 text-xs text-ink-600">
          Se copian las variantes (color y talle) con stock 0 en todos los locales y sin publicación en Mercado Libre.
          El stock de este producto no se mueve: la versión nueva arranca con sus propios ingresos.
        </p>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>Cancelar</button>
          <button type="submit" className="btn-accent" disabled={!tela || creando}>{creando ? "Creando…" : "Crear versión"}</button>
        </div>
      </form>
    </Modal>
  );
}
