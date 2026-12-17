import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { getCuentasDeProductoMl, setCuentasDeProductoMl } from "../../services/mercadolibreService";
import { useAuth } from "../../context/AuthContext";
import { canView, canEdit } from "../../utils/permissions";
import { Card } from "../ui/Layout";

/*
 * En qué cuentas de Mercado Libre se publica un producto (hasta el tope que
 * diga el servidor). Sin elegir ninguna va sólo a la principal, como siempre.
 *
 * Sólo se ve con dos o más cuentas conectadas: con una no hay nada que elegir.
 * El tope y el resto de las reglas son del servidor; acá se muestra su mensaje.
 */
export default function CuentasMlProducto({ productId }) {
  const { user } = useAuth();
  const puedeVer = canView(user, "integraciones");
  const puedeEditar = canEdit(user, "integraciones");
  const [d, setD] = useState(null);
  const [elegidas, setElegidas] = useState(new Set());
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState("");
  const [avisos, setAvisos] = useState([]);
  const [guardado, setGuardado] = useState(false);

  function recibir(datos) {
    setD(datos);
    setElegidas(new Set(datos.porDefecto ? datos.efectivas : datos.asignadas));
  }

  useEffect(() => {
    if (!puedeVer) return undefined;
    let vivo = true;
    // Sin la lista no hay sección: un fallo acá no debe tapar el resto del producto.
    getCuentasDeProductoMl(productId).then((r) => { if (vivo) recibir(r); }).catch(() => {});
    return () => { vivo = false; };
  }, [productId, puedeVer]);

  if (!d || d.cuentas.length < 2) return null;

  const actuales = new Set(d.porDefecto ? d.efectivas : d.asignadas);
  // Ninguna tildada = "sin asignación" (sólo la principal, como antes de elegir): si ya estaba así no hay cambio.
  const sinAsignar = elegidas.size === 0;
  const cambio = sinAsignar ? !d.porDefecto : elegidas.size !== actuales.size || [...elegidas].some((id) => !actuales.has(id));
  const quita = sinAsignar ? !d.porDefecto : [...actuales].some((id) => !elegidas.has(id));

  function alternar(id) {
    setGuardado(false); setError("");
    setElegidas((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id); else n.add(id);
      return n;
    });
  }

  async function guardar() {
    if (quita && !confirm(sinAsignar
      ? "Sin cuentas elegidas el producto se publica sólo en la principal: lo que tiene publicado en las demás queda en 0 (pausado). ¿Continuar?"
      : "Las cuentas que saques dejan de publicar este producto: lo que tiene publicado en ellas queda en 0 (pausado). ¿Continuar?")) return;
    setGuardando(true); setError(""); setAvisos([]); setGuardado(false);
    try {
      const r = await setCuentasDeProductoMl(productId, [...elegidas]);
      recibir(r);
      setAvisos(r.avisos || []);
      setGuardado(true);
    } catch (e) {
      // El 409 trae el motivo (el tope, o que otra persona acaba de cambiarlo).
      setError(e.response?.data?.message || "No se pudieron guardar las cuentas.");
    } finally { setGuardando(false); }
  }

  return (
    <Card className="mb-5">
      <p className="font-display text-sm font-semibold text-ink-950">Cuentas de ML que lo publican</p>
      <p className="mt-0.5 text-xs text-ink-500">
        Hasta {d.maximo}.{" "}
        {d.porDefecto
          ? "Todavía no elegiste ninguna: se publica sólo en la principal."
          : "Lo que sacás de una cuenta queda en 0 (pausado) ahí. Sin ninguna tildada vuelve a la principal."}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {d.cuentas.map((c) => {
          const activa = elegidas.has(c.id);
          const bloqueada = !activa && elegidas.size >= d.maximo;
          return (
            <label
              key={c.id}
              className={`flex min-h-11 min-w-0 max-w-full items-center gap-2 rounded-md sm:min-h-0 border px-3 py-1.5 text-sm ${
                activa ? "border-teal-400 bg-teal-50 text-teal-600" : "border-line bg-paper-50 text-ink-600"
              } ${puedeEditar && !bloqueada ? "cursor-pointer" : "opacity-60"}`}
            >
              <input
                type="checkbox"
                checked={activa}
                disabled={!puedeEditar || guardando || bloqueada}
                onChange={() => alternar(c.id)}
              />
              <span className="min-w-0 break-all">
                {c.nombre}
                {c.principal && <span className="ml-1 text-xs text-ink-500">(principal)</span>}
                {c.tipo === "revendedor" && <span className="ml-1 text-xs text-ink-500">· revendedor</span>}
              </span>
            </label>
          );
        })}
      </div>
      {error && <p role="alert" className="mt-3 break-words rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{error}</p>}
      {avisos.map((a) => <p key={a} role="status" className="mt-3 break-words rounded-md bg-brass-50 px-3 py-2 text-sm text-brass-700">{a}</p>)}
      {puedeEditar && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button className="btn-accent" onClick={guardar} disabled={guardando || !cambio}>
            {guardando ? "Guardando…" : "Guardar cuentas"}
          </button>
          <span className="text-xs text-ink-500">{elegidas.size} de {d.maximo}</span>
          {guardado && <span className="flex items-center gap-1 text-xs text-teal-600"><Check size={13} /> Guardado</span>}
        </div>
      )}
    </Card>
  );
}
