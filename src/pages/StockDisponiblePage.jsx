import { useEffect, useRef, useState } from "react";
import { Boxes, Search } from "lucide-react";
import { getMlStock } from "../services/mercadolibreService";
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
  const pedido = useRef(0);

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

      {cargando && !datos && !error && <div className="card h-48 animate-pulse bg-paper-200/60" />}

      {datos && datos.variantes.length === 0 && (
        <EmptyState icon={Boxes} title="No hay nada para mostrar" description={filtro.buscar ? "Ninguna variante coincide con la búsqueda." : "Por ahora no hay mercadería disponible para tu cuenta."} />
      )}

      {datos && datos.variantes.length > 0 && (
        <Card className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-b border-line bg-paper-100 text-left text-xs uppercase tracking-wide text-ink-600">
                  <th className="px-3 py-3 font-medium">Producto</th>
                  <th className="px-3 py-3 font-medium">SKU</th>
                  <th className="px-3 py-3 font-medium">Color</th>
                  <th className="px-3 py-3 font-medium">Talle</th>
                  <th className="px-3 py-3 text-right font-medium">Disponible</th>
                  <th className="px-3 py-3 text-right font-medium">Precio mayorista</th>
                </tr>
              </thead>
              <tbody>
                {datos.variantes.map((v) => (
                  <tr key={v.sku} className="border-b border-line last:border-0">
                    <td className="px-3 py-2.5 text-ink-900">{v.producto}</td>
                    <td className="px-3 py-2.5 font-mono text-xs text-ink-600">{v.sku}</td>
                    <td className="px-3 py-2.5 text-ink-700">{v.color || "—"}</td>
                    <td className="px-3 py-2.5 text-ink-700">{v.talle || "—"}</td>
                    <td className={`px-3 py-2.5 text-right font-medium ${v.disponible > 0 ? "text-ink-900" : "text-brick-500"}`}>{v.disponible}</td>
                    <td className="px-3 py-2.5 text-right text-ink-900">{$(v.precioMayorista)}</td>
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
