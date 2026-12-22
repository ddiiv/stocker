import { useEffect, useRef, useState } from "react";
import { Download, Search } from "lucide-react";
import Modal from "../ui/Modal";
import { getLiquidacionMl } from "../../services/mercadolibreService";
import { PERIODOS } from "../../utils/periodos";
import { csvDeLiquidacion } from "../../utils/liquidacion";
import { Alerta, $, mensajeDe } from "./comun";

const fecha = (f) => (f ? new Date(f).toLocaleString("es-AR") : "—");
const mesCorriente = () => PERIODOS.find((p) => p.value === "mes").rango();

/*
 * La liquidación de una cuenta de revendedor: lo que despachó en el período, a precio mayorista, para cobrárselo.
 *
 * Es sólo un reporte. NO carga nada a la cuenta corriente del cliente: es una decisión que el dueño todavía no
 * tomó, y cargarlo como venta descontaría el stock otra vez (ya salió al despachar). Se cobra a mano con este
 * detalle; el CSV es para pasarlo a una planilla o mandárselo.
 */
export default function LiquidacionMl({ cuenta, onClose }) {
  const [desde, setDesde] = useState("");
  const [hasta, setHasta] = useState("");
  const [liq, setLiq] = useState(null);
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState("");

  // Sólo vale la última consulta: una respuesta vieja (otra cuenta, otro período) no puede pisar los números de la que se mira.
  const pedido = useRef(0);

  async function consultar(d = desde, h = hasta) {
    if (!d || !h) return setError("Elegí desde y hasta.");
    const n = ++pedido.current;
    setCargando(true); setError("");
    try {
      const r = await getLiquidacionMl(cuenta.id, d, h);
      if (n === pedido.current) setLiq(r);
    } catch (e) {
      if (n !== pedido.current) return;
      setLiq(null);
      setError(mensajeDe(e, "No se pudo armar la liquidación."));
    } finally { if (n === pedido.current) setCargando(false); }
  }

  // Al abrir, el mes corriente.
  useEffect(() => {
    if (!cuenta) return;
    const r = mesCorriente();
    setDesde(r.desde); setHasta(r.hasta); setLiq(null);
    consultar(r.desde, r.hasta);
  }, [cuenta]); // eslint-disable-line react-hooks/exhaustive-deps

  function exportar() {
    // BOM para que Excel lea las tildes como UTF-8.
    const blob = new Blob(["﻿", csvDeLiquidacion(liq, fecha)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `liquidacion-${String(liq.cuenta.nombre).replace(/[^\w-]+/g, "_")}-${liq.desde}-${liq.hasta}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <Modal open={Boolean(cuenta)} onClose={onClose} title={`Liquidación · ${cuenta?.nombre || ""}`} width="max-w-4xl">
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); consultar(); }}>
        <label className="block">
          <span className="label">Desde</span>
          <input type="date" className="input h-9 w-40 text-sm" value={desde} onChange={(e) => setDesde(e.target.value)} required />
        </label>
        <label className="block">
          <span className="label">Hasta</span>
          <input type="date" className="input h-9 w-40 text-sm" value={hasta} onChange={(e) => setHasta(e.target.value)} required />
        </label>
        <button className="btn-accent" disabled={cargando}><Search size={15} /> {cargando ? "Calculando…" : "Ver"}</button>
        <button type="button" className="btn-ghost sm:ml-auto" onClick={exportar} disabled={!liq || cargando}><Download size={15} /> Exportar CSV</button>
      </form>

      <p className="mt-2 text-xs text-ink-500">
        Cuenta los pedidos despachados en el período, a precio mayorista de hoy. No se carga a la cuenta corriente del cliente
        (el dueño todavía no definió cómo hacerlo): se cobra a mano con este detalle.
      </p>

      <div className="mt-4 space-y-4">
        <Alerta>{error}</Alerta>
        {liq && (
          <>
            <dl className="grid gap-3 sm:grid-cols-3">
              <Resumen titulo="Pedidos" valor={liq.cantidadPedidos} />
              <Resumen titulo="Unidades" valor={liq.unidades} />
              <Resumen titulo="Total a cobrar" valor={$(liq.total)} fuerte />
            </dl>

            {liq.pedidos.length === 0 ? (
              <p className="rounded-md bg-paper-100 px-3 py-6 text-center text-sm text-ink-600">No despachó nada en ese período.</p>
            ) : (
              <div className="max-h-96 overflow-auto rounded-md border border-line">
                <table className="w-full min-w-[640px] text-sm">
                  <thead>
                    <tr className="border-b border-line bg-paper-100 text-left text-xs uppercase tracking-wide text-ink-600">
                      <th className="px-3 py-2 font-medium">Pedido</th>
                      <th className="px-3 py-2 font-medium">Despachado</th>
                      <th className="px-3 py-2 font-medium">Ítems</th>
                      <th className="px-3 py-2 text-right font-medium">Subtotal</th>
                    </tr>
                  </thead>
                  <tbody>
                    {liq.pedidos.map((p) => (
                      <tr key={p.id} className="border-b border-line align-top last:border-0">
                        <td className="px-3 py-2">
                          <p className="font-mono text-xs text-ink-900">{p.pedidoExterno}</p>
                          {p.envioId && <p className="text-[11px] text-ink-500">Envío {p.envioId}</p>}
                        </td>
                        <td className="px-3 py-2 text-xs text-ink-700">{fecha(p.despachadoEn)}</td>
                        <td className="px-3 py-2">
                          {p.items.map((i, n) => (
                            <p key={n} className="text-xs text-ink-800">
                              {i.cantidad} × {i.producto} <span className="font-mono text-ink-500">({i.sku})</span> a {$(i.precioMayorista)} = {$(i.subtotal)}
                            </p>
                          ))}
                        </td>
                        <td className="px-3 py-2 text-right text-ink-900">{$(p.subtotal)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {liq.sinPrecio.length > 0 && (
              <div className="rounded-md border border-brass-500/40 bg-brass-50 px-3 py-2">
                <p className="text-sm font-medium text-brass-700">Sin precio ({liq.sinPrecio.length})</p>
                <p className="text-xs text-brass-700">Su SKU no existe en Stocker, así que no movieron stock ni suman al total. Revisalos a mano.</p>
                <ul className="mt-1 text-xs text-ink-800">
                  {liq.sinPrecio.map((s, n) => {
                    const pedido = liq.pedidos.find((p) => p.id === s.pedidoId);
                    return <li key={n}>{s.cantidad} × <span className="font-mono">{s.sku || "sin SKU"}</span> · pedido {pedido?.pedidoExterno || s.pedidoId}</li>;
                  })}
                </ul>
              </div>
            )}

            {liq.aviso && <Alerta tono="aviso">{liq.aviso}</Alerta>}
          </>
        )}
      </div>
    </Modal>
  );
}

function Resumen({ titulo, valor, fuerte }) {
  return (
    <div className="rounded-md bg-paper-100 px-3 py-2">
      <dt className="text-xs uppercase tracking-wide text-ink-600">{titulo}</dt>
      <dd className={`mt-1 font-display font-semibold ${fuerte ? "text-xl text-ink-950" : "text-lg text-ink-900"}`}>{valor}</dd>
    </div>
  );
}
