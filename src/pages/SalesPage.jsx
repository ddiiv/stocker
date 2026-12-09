import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Plus, ShoppingCart, CheckCircle2, NotebookPen, Split, Filter, X, Pencil, Clock } from "lucide-react";
import { fetchSales, cobrarSale, nuevaClave } from "../services/salesService";
import { mensajeDeError } from "../utils/errores";
import { fetchPaymentMethods } from "../services/paymentMethodService";
import PaymentSplit, { lineasParaApi, calcularTotales } from "../components/sales/PaymentSplit";
import { formatCurrency, formatDateTime } from "../utils/formatters";
import { PageHeader, EmptyState } from "../components/ui/Layout";
import Modal from "../components/ui/Modal";
import { medioPagoBadge } from "../utils/paymentBadge";
import { rangoDe } from "../utils/periodos";
import { textoMotivo, rutaEditar } from "../utils/ventaEditable";
import { useAuth } from "../context/AuthContext";
import { canEdit } from "../utils/permissions";
import { FiltroPeriodo, GrupoFiltro, OpcionFiltro, ResumenFiltro, DatoResumen } from "../components/ui/Filtros";

// Las cotizaciones ya no se usan: no hay filtro para verlas.
const FILTERS = [
  { value: "", label: "Todas" },
  { value: "espera", label: "En espera" },
];


const POR_PAGINA = 50;

const ESTADO_BADGE = {
  pagado: "badge-ok",
  pendiente: "badge-low",
  cancelado: "badge-out",
  vencida: "badge-out",
};

export default function SalesPage() {
  const { user } = useAuth();
  const puedeEditar = canEdit(user, "ventas");
  const [sales, setSales] = useState([]);
  const [resumen, setResumen] = useState(null);
  const [loading, setLoading] = useState(true);
  const [tipo, setTipo] = useState("");
  const [periodo, setPeriodo] = useState("");
  // "" todos · un id de medio · "combinado" · "fiado"
  const [medioPago, setMedioPago] = useState("");
  const [payingSale, setPayingSale] = useState(null);
  // Una clave por apertura del cobro: un reintento con la misma no cobra dos veces.
  const claveCobro = useRef(null);
  const [metodos, setMetodos] = useState([]);
  const [pagos, setPagos] = useState([]);
  const [payError, setPayError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [page, setPage] = useState(1);
  const [paginacion, setPaginacion] = useState({ total: 0, totalPages: 0 });

  /*
   * Cambiar un filtro vuelve a la página 1, en el mismo render: con un efecto
   * aparte se pedía primero la página vieja con el filtro nuevo (que puede no
   * existir) y después la 1.
   */
  const claveFiltro = `${tipo}|${periodo}|${medioPago}`;
  const [filtroVisto, setFiltroVisto] = useState(claveFiltro);
  if (filtroVisto !== claveFiltro) { setFiltroVisto(claveFiltro); setPage(1); }

  // Lo que falta cobrar de la venta abierta, que no siempre es su total: el
  // cliente pudo haber pagado una parte a cuenta desde su ficha.
  const aCobrar = Number(payingSale?.saldoPendiente) || Number(payingSale?.total) || 0;

  /*
   * Sin el `finally`, cualquier error acá dejaba el listado en esqueleto para
   * siempre y sin explicación. Un filtro que devuelve error se veía igual que
   * una consulta que nunca termina.
   */
  async function load() {
    setLoading(true);
    setLoadError("");
    try {
      const { desde, hasta } = rangoDe(periodo);
      const r = await fetchSales({
        enEspera: tipo === "espera",
        medioPago: medioPago || undefined,
        desde, hasta, page, limit: POR_PAGINA,
      });
      setSales(r.ventas);
      setPaginacion({ total: r.total, totalPages: r.totalPages });
      setResumen(r.resumen);
    } catch (e) {
      setLoadError(mensajeDeError(e, "No se pudieron cargar las ventas."));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); /* eslint-disable-next-line */ }, [tipo, periodo, medioPago, page]);

  // Los medios se piden una vez: alimentan el filtro y el modal de cobro.
  useEffect(() => {
    fetchPaymentMethods({ soloActivos: true }).then(setMetodos).catch(() => {});
  }, []);

  const hayFiltro = Boolean(periodo || medioPago || tipo);
  const nombreMedio = medioPago === "combinado" ? "pago combinado"
    : medioPago === "fiado" ? "fiadas"
    : metodos.find((m) => String(m.id) === String(medioPago))?.nombre;

  function abrirCobro(venta) {
    setPayError("");
    claveCobro.current = nuevaClave();
    setPayingSale(venta);
    const pendiente = Number(venta.saldoPendiente) || Number(venta.total) || 0;
    // Los medios ya están cargados desde el montaje, así que el modal abre sin
    // esperar una petición.
    if (!metodos.length) return setPayError("No hay medios de pago cargados.");
    setPagos([{ paymentMethodId: metodos[0].id, monto: pendiente, ajusteManual: "" }]);
  }

  /*
   * Cobrar desde el listado.
   *
   * Va el NÚMERO, no el id: desde que la ruta identifica la venta por su
   * comprobante, mandar el id apuntaba a /sales/123/cobrar y el backend
   * buscaba una venta numerada "123", que no existe. Cobrar desde acá tiraba
   * 404 mientras que desde el detalle funcionaba.
   *
   * Y el refresco va fuera del try: si la plata entra y la recarga falla, el
   * cajero no puede leer "No se pudo cobrar" sobre una venta ya cobrada — es
   * la forma más directa de que le cobre dos veces al cliente.
   */
  async function handleCobro() {
    if (!payingSale) return;
    setBusy(true); setPayError("");
    let cobrado = false;
    try {
      const cobrada = await cobrarSale(payingSale.numero, lineasParaApi(pagos, metodos, aCobrar), { claveOperacion: claveCobro.current });
      // La prenda era la apartada de otra venta o pedido: se cobró igual, pero hay que avisar.
      if (cobrada?.avisosStock?.length) window.alert(cobrada.avisosStock.join("\n\n"));
      cobrado = true;
      setPayingSale(null);
    } catch (e) {
      setPayError(mensajeDeError(e, "No se pudo cobrar la venta."));
    } finally {
      setBusy(false);
    }
    if (cobrado) await load();
  }

  return (
    <div>
      <PageHeader
        title="Ventas"
        subtitle="Historial de operaciones con clientes"
        actions={
          <Link to="/ventas/nueva" className="btn-accent">
            <Plus size={15} /> Nueva venta
          </Link>
        }
      />

      {/* ── Filtros ──────────────────────────────────────── */}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <GrupoFiltro>
          {FILTERS.map((f) => (
            <OpcionFiltro key={f.value} activa={tipo === f.value} onClick={() => setTipo(f.value)}>
              {f.label}
            </OpcionFiltro>
          ))}
        </GrupoFiltro>

        <FiltroPeriodo valor={periodo} onChange={setPeriodo} />

        {/*
          Los medios van en un desplegable y no en botones: son cinco o más y en
          línea empujarían el resto de los filtros fuera de la pantalla.

          "Pago combinado" es UNA opción a propósito. Enumerar cada combinación
          —efectivo+transferencia, efectivo+débito, los tres juntos— serían
          decenas de entradas para un caso que se consulta como uno solo.
        */}
        <div className="flex items-center gap-2">
          <Filter size={14} className="text-ink-400" />
          {/* El ícono de embudo dice "filtro" a quien lo ve, y nada a quien no
              lo ve: el desplegable se anunciaba como "combo, Cualquier medio de
              pago", sin decir qué filtra. */}
          <select
            className="input h-8 w-auto py-0 text-xs"
            aria-label="Filtrar por medio de pago"
            value={medioPago}
            onChange={(e) => setMedioPago(e.target.value)}
          >
            <option value="">Cualquier medio de pago</option>
            {metodos.map((m) => (
              <option key={m.id} value={m.id}>Sólo {m.nombre}</option>
            ))}
            <option value="combinado">Pago combinado</option>
            <option value="fiado">Fiadas (cuenta corriente)</option>
          </select>
        </div>

        {hayFiltro && (
          <button
            className="btn-ghost px-2 py-1 text-xs"
            onClick={() => { setTipo(""); setPeriodo(""); setMedioPago(""); }}
          >
            <X size={12} /> Limpiar
          </button>
        )}
      </div>

      {/*
        Totales del filtro completo, no de las filas visibles.
        Es la razón de filtrar: "cuánto entró este mes en efectivo" se responde
        acá y no sumando a mano la tabla.
      */}
      {resumen && (
        <ResumenFiltro>
          <DatoResumen rotulo="Ventas" valor={resumen.cantidad} />
          <DatoResumen rotulo="Cobradas" valor={resumen.cobradas} />
          <DatoResumen
            rotulo="Cobrado"
            valor={formatCurrency(resumen.totalCobrado)}
            destacado
            nota={resumen.totalCobrado !== resumen.totalNeto
              ? `${formatCurrency(resumen.totalNeto)} de mercadería + recargos`
              : null}
          />
          {/*
            Lo que falta cobrar. Sólo aparece si hay algo pendiente, y en rojo:
            filtrando por fiado es EL número que se está buscando, y sin él el
            panel decía "cobrado $0" como si no hubiera nada.
          */}
          {resumen.pendienteDeCobro > 0 && (
            <DatoResumen
              rotulo="Por cobrar"
              valor={<span className="text-brick-500">{formatCurrency(resumen.pendienteDeCobro)}</span>}
              destacado
              nota={`en ${resumen.porCobrar} venta${resumen.porCobrar === 1 ? "" : "s"}`}
            />
          )}
          {medioPago === "combinado" && (
            <p className="flex items-center gap-1.5 text-xs text-ink-500">
              <Split size={13} /> Todas las combinaciones de medios, sin importar cuáles
            </p>
          )}
        </ResumenFiltro>
      )}

      {loading ? (
        <div className="card p-0">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-16 animate-pulse border-b border-line last:border-0" />
          ))}
        </div>
      ) : loadError ? (
        /* "No cargó" no es lo mismo que "no hay ventas": la segunda manda a
           revisar los filtros, la primera a reintentar. */
        <div className="card">
          <p className="text-sm text-brick-500">{loadError}</p>
          <button className="btn-ghost mt-3" onClick={load}>Reintentar</button>
        </div>
      ) : sales.length === 0 ? (
        /* El vacío dice si es "no hay nada" o "no hay nada CON ESTE FILTRO":
           son dos situaciones distintas y la segunda tiene una salida. */
        hayFiltro ? (
          <EmptyState
            icon={Filter}
            title="Ninguna venta con estos filtros"
            description={
              nombreMedio
                ? `No hay ventas de ${nombreMedio} en el período elegido.`
                : "Probá ampliando el período."
            }
            action={
              <button
                className="btn-ghost"
                onClick={() => { setTipo(""); setPeriodo(""); setMedioPago(""); }}
              >
                Ver todas
              </button>
            }
          />
        ) : (
          <EmptyState icon={ShoppingCart} title="Sin ventas todavía" description="Registrá tu primera venta." />
        )
      ) : (
        <>
        <div className="card overflow-x-auto p-0">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="border-b border-line bg-paper-100 text-left text-xs uppercase tracking-wide text-ink-600">
                <th className="px-3 py-3 font-medium">N°</th>
                <th className="px-3 py-3 font-medium">Fecha</th>
                <th className="px-3 py-3 font-medium">Cliente</th>
                <th className="px-3 py-3 font-medium">Empleado</th>
                <th className="hidden px-3 py-3 font-medium xl:table-cell">Ítems</th>
                <th className="px-3 py-3 font-medium">Total</th>
                <th className="px-3 py-3 font-medium">Pago</th>
                <th className="px-3 py-3 font-medium">Estado</th>
                <th className="px-3 py-3 font-medium" />
              </tr>
            </thead>
            <tbody>
              {sales.map((s) => (
                <tr key={s.id} className="border-b border-line last:border-0 hover:bg-paper-100/70">
                  <td className="px-3 py-3">
                    <Link to={`/ventas/${encodeURIComponent(s.numero)}`} className="whitespace-nowrap font-mono text-xs text-brass-600 hover:underline">
                      {s.numero}
                    </Link>
                  </td>
                  <td className="px-3 py-3 text-ink-700">{formatDateTime(s.createdAt || s.fecha)}</td>
                  <td className="px-3 py-3 text-ink-900">{s.cliente ? `${s.cliente.nombre} ${s.cliente.apellido || ""}`.trim() : "—"}</td>
                  <td className="px-3 py-3 text-ink-700">{s.empleado ? `${s.empleado.nombre} ${s.empleado.apellido || ""}`.trim() : "—"}</td>
                  <td className="hidden px-3 py-3 text-ink-700 xl:table-cell">{s.cantidadItems ?? 0}</td>
                  <td className="px-3 py-3 font-medium text-ink-900">
                    {/* Con recargo, lo cobrado difiere del neto: se muestran los
                        dos para que el número no parezca un error de cálculo. */}
                    {/* Number(): en Postgres los DECIMAL vuelven como texto, y "0.00" es
                        truthy. Sin esto una cotización —que nunca se cobró— figuraba
                        en $ 0 en la lista y con su total real en el detalle. */}
                    {formatCurrency(Number(s.totalCobrado) || Number(s.total))}
                    {Number(s.recargoPagos) !== 0 && (
                      <span className="ml-1 block text-xs font-normal text-ink-500">
                        neto {formatCurrency(s.total)}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    {s.medioPago ? (
                      <span className={`badge ${medioPagoBadge(s.medioPago)}`}>{s.medioPago}</span>
                    ) : s.condicionPago === "cuenta_corriente" ? (
                      /* Fiada: todavía no hay medio, pero sí hay alguien que debe. */
                      <span className="badge badge-low"><NotebookPen size={12} /> Fiada</span>
                    ) : (
                      <span className="text-ink-400">—</span>
                    )}
                    {Number(s.recargoPagos) !== 0 && (
                      <span className={`ml-1 block text-xs ${Number(s.recargoPagos) > 0 ? "text-brick-500" : "text-teal-600"}`}>
                        {Number(s.recargoPagos) > 0 ? "+" : "−"}{formatCurrency(Math.abs(Number(s.recargoPagos)))}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    <span className={`badge ${ESTADO_BADGE[s.estado] || "badge-low"}`}>{s.estado}</span>
                    {s.enEspera && <span className="badge badge-low ml-1"><Clock size={12} /> En espera</span>}
                  </td>
                  <td className="px-3 py-3 text-right">
                    <div className="flex flex-wrap items-center justify-end gap-1">
                    {/* Editable: abre el POS con esa venta. Si no, el motivo, para que
                        nadie tenga que adivinar por qué falta el botón. */}
                    {puedeEditar && s.editable && (
                      <Link to={rutaEditar(s.numero)} className="btn-ghost px-2 py-1.5 text-xs">
                        <Pencil size={14} /> Editar
                      </Link>
                    )}
                    {puedeEditar && !s.editable && s.estado !== "cancelado" && s.motivoNoEditable && (
                      <span className="block max-w-[160px] text-xs text-ink-500" title={textoMotivo(s.motivoNoEditable)}>
                        {textoMotivo(s.motivoNoEditable)}
                      </span>
                    )}
                    {s.tipo === "venta" && s.estado === "pendiente" && (
                      <button
                        className="btn-ghost px-2 py-1.5 text-xs"
                        title="Marcar como cobrada"
                        onClick={() => abrirCobro(s)}
                      >
                        <CheckCircle2 size={14} /> Cobrar
                      </button>
                    )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {/* Sin esto la tabla mostraba las primeras cien y nada decía que había más. */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm">
          <p className="text-ink-600">
            Mostrando {(page - 1) * POR_PAGINA + 1}–{(page - 1) * POR_PAGINA + sales.length} de {paginacion.total}
          </p>
          {paginacion.totalPages > 1 && (
            <div className="flex gap-2">
              <button className="btn-ghost" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Anterior</button>
              <button className="btn-ghost" disabled={page >= paginacion.totalPages} onClick={() => setPage((p) => p + 1)}>Siguiente</button>
            </div>
          )}
        </div>
        </>
      )}

      <Modal open={!!payingSale} onClose={() => setPayingSale(null)} title={`Cobrar venta ${payingSale?.numero || ""}`}>
        <div className="space-y-4">
          {payError && <p className="rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{payError}</p>}

          <p className="text-sm text-ink-600">
            A cobrar: <span className="font-medium text-ink-950">{formatCurrency(aCobrar)}</span>
            {!payingSale?.stockDescontado && ". Al confirmar sale el stock de los productos vendidos."}
          </p>

          {payingSale?.condicionPago === "cuenta_corriente" && payingSale?.cliente && (
            <p className="rounded-md bg-paper-100 px-3 py-2 text-xs text-ink-700">
              Cancela la deuda de {payingSale.cliente.nombre} {payingSale.cliente.apellido || ""}.
            </p>
          )}

          {metodos.length === 0 ? (
            <p className="text-sm text-ink-500">No hay medios de pago cargados.</p>
          ) : (
            <PaymentSplit metodos={metodos} total={aCobrar} lineas={pagos} onChange={setPagos} />
          )}

          <div className="flex justify-end gap-2">
            <button className="btn-ghost" onClick={() => setPayingSale(null)}>Cancelar</button>
            <button className="btn-accent" onClick={handleCobro} disabled={busy || metodos.length === 0}>
              {busy ? "Cobrando…" : `Cobrar ${formatCurrency(calcularTotales(pagos, metodos, aCobrar).totalCobro)}`}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
