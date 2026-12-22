import { useEffect, useRef, useState } from "react";
import { Boxes, Search } from "lucide-react";
import { getMlStock, getMlCuentas, getCuentaMl, pausarMl } from "../services/mercadolibreService";
import { useAuth } from "../context/AuthContext";
import { canEdit } from "../utils/permissions";
import ConCuentaMl from "../components/mercadolibre/CuentaMl";
import { PageHeader, Card, EmptyState } from "../components/ui/Layout";
import { Alerta, $, mensajeDe } from "../components/mercadolibre/comun";

const POR_PAGINA = 50;

/*
 * El stock del revendedor: lo que su cuenta puede vender, variante por variante, con su precio mayorista.
 * Es lo que publica Stocker en su cuenta (disponible menos margen y colchón), no lo que hay en los locales, y sin
 * costos. Con varias cuentas, el selector de arriba decide cuál se mira.
 */
export default function StockDisponiblePage() {
  return <ConCuentaMl><StockDisponibleContenido /></ConCuentaMl>;
}

function StockDisponibleContenido() {
  const [texto, setTexto] = useState("");
  const [filtro, setFiltro] = useState({ buscar: "", pagina: 1 });
  const [datos, setDatos] = useState(null);
  const [cargando, setCargando] = useState(true);
  const [error, setError] = useState("");
  const [aviso, setAviso] = useState("");
  const [ocupada, setOcupada] = useState(null);
  const [cuentaId, setCuentaId] = useState(getCuentaMl);
  const { user } = useAuth();
  const puedePausar = canEdit(user, "integraciones");
  const pedido = useRef(0);

  // Sin cuenta elegida el servidor usa la primera de las suyas (la principal, para el dueño); pausar necesita el id explícito.
  useEffect(() => {
    if (cuentaId === null && puedePausar) getMlCuentas().then((r) => setCuentaId(r.cuentas[0]?.id ?? null)).catch(() => {});
  }, [cuentaId, puedePausar]);

  // Una variante pausada queda en 0 y la sincronización no la repone hasta que se reanude (viene de ahí el `disponible` en 0).
  async function pausar(v) {
    setOcupada(v.variantId); setError(""); setAviso("");
    try {
      const r = await pausarMl(cuentaId, [v.variantId], !v.pausada);
      const dicho = [...(r.avisos || []), ...(r.omitidas || []).map((o) => o.motivo)];
      if (dicho.length) setAviso(dicho.join(" "));
      setFiltro((f) => ({ ...f }));
    } catch (e) {
      setError(mensajeDe(e, "No se pudo cambiar la pausa."));
    } finally { setOcupada(null); }
  }

  useEffect(() => {
    const n = ++pedido.current;
    setCargando(true); setError("");
    getMlStock({ buscar: filtro.buscar, pagina: filtro.pagina, porPagina: POR_PAGINA })
      // Con búsquedas que se cambian rápido, una respuesta vieja no puede pisar a la nueva.
      .then((r) => { if (n === pedido.current) setDatos(r); })
      .catch((e) => { if (n === pedido.current) { setDatos(null); setError(mensajeDe(e, "No se pudo traer el stock.")); } })
      .finally(() => { if (n === pedido.current) setCargando(false); });
  }, [filtro]);

  const paginas = datos ? Math.max(1, Math.ceil(datos.total / datos.porPagina)) : 1;

  return (
    <div>
      <PageHeader title="Stock disponible" subtitle="Lo que tu cuenta puede vender hoy y a qué precio mayorista" />

      <form className="mb-4 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); setFiltro({ buscar: texto.trim(), pagina: 1 }); }}>
        <input className="input !w-full sm:!w-72" placeholder="Buscar por SKU, producto, color o talle…" aria-label="Buscar en el stock"
          value={texto} onChange={(e) => setTexto(e.target.value)} />
        <button className="btn-ghost min-h-11 sm:min-h-0" disabled={cargando}><Search size={15} /> Buscar</button>
      </form>

      <Alerta>{error}</Alerta>
      <Alerta tono="aviso">{aviso}</Alerta>

      {cargando && !datos && !error && <div className="card h-48 animate-pulse bg-paper-200/60" />}

      {datos && datos.variantes.length === 0 && (
        <EmptyState icon={Boxes} title="No hay nada para mostrar" description={filtro.buscar ? "Ninguna variante coincide con la búsqueda." : "Por ahora no hay mercadería disponible para tu cuenta."} />
      )}

      {datos && datos.variantes.length > 0 && (
        <Card className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-sm">
              <thead>
                <tr className="border-b border-line bg-paper-100 text-left text-xs uppercase tracking-wide text-ink-600">
                  <th className="px-3 py-3 font-medium">Producto</th>
                  <th className="px-3 py-3 font-medium">SKU</th>
                  <th className="px-3 py-3 font-medium">Color</th>
                  <th className="px-3 py-3 font-medium">Talle</th>
                  <th className="px-3 py-3 text-right font-medium">Disponible</th>
                  <th className="px-3 py-3 text-right font-medium">Precio mayorista</th>
                  {puedePausar && <th className="px-3 py-3 font-medium"><span className="sr-only">Pausa</span></th>}
                </tr>
              </thead>
              <tbody>
                {datos.variantes.map((v) => (
                  <tr key={v.variantId ?? v.sku} className="border-b border-line last:border-0">
                    <td className="px-3 py-2.5 text-ink-900">{v.producto}</td>
                    <td className="px-3 py-2.5 font-mono text-xs text-ink-600">{v.sku}</td>
                    <td className="px-3 py-2.5 text-ink-700">{v.color || "—"}</td>
                    <td className="px-3 py-2.5 text-ink-700">{v.talle || "—"}</td>
                    <td className={`px-3 py-2.5 text-right font-medium ${v.disponible > 0 ? "text-ink-900" : "text-brick-500"}`}>
                      {v.disponible}
                      {v.pausada && <span className="ml-2 rounded-full bg-paper-200 px-2 py-0.5 text-[11px] font-medium text-ink-600" title="Pausada desde Stocker: queda en 0 hasta que la reanudes">Pausada</span>}
                    </td>
                    <td className="px-3 py-2.5 text-right text-ink-900">{$(v.precioMayorista)}</td>
                    {puedePausar && (
                      <td className="px-3 py-2.5 text-right">
                        <button type="button" className="btn-ghost min-h-11 px-3 py-1.5 text-xs sm:min-h-0" disabled={!cuentaId || ocupada === v.variantId} onClick={() => pausar(v)}>
                          {v.pausada ? "Reanudar" : "Pausar"}
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {datos && datos.total > 0 && (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-3 text-sm text-ink-700">
          <button type="button" className="btn-ghost min-h-11 sm:min-h-0" disabled={cargando || datos.pagina <= 1} onClick={() => setFiltro((f) => ({ ...f, pagina: datos.pagina - 1 }))}>Anterior</button>
          <span>Página {datos.pagina} de {paginas} · {datos.total} variante(s)</span>
          <button type="button" className="btn-ghost min-h-11 sm:min-h-0" disabled={cargando || datos.pagina >= paginas} onClick={() => setFiltro((f) => ({ ...f, pagina: datos.pagina + 1 }))}>Siguiente</button>
        </div>
      )}
    </div>
  );
}
