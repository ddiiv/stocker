import { useEffect, useState } from "react";
import { Link2, Plus, Pause, Play, Pencil, Unlink, Receipt } from "lucide-react";
import {
  getMlAuthUrl, actualizarCuentaMl, desconectarCuentaMl, getCuentaMl, setCuentaMl,
} from "../../services/mercadolibreService";
import { Card } from "../ui/Layout";
import Modal from "../ui/Modal";
import { haceCuanto } from "../../utils/cuenta";
import { GANANCIA_PCT_FABRICA, GANANCIA_TOPE_FABRICA, netoRevendedor } from "../../utils/liquidacion";
import LiquidacionMl from "./LiquidacionMl";
import { $ } from "./comun";

const cuando = (f) => (f ? haceCuanto(f) : "nunca");
const msg = (e, base) => e.response?.data?.message || base;
// Lo que se tipea en un campo decimal: la coma vale como punto y sólo queda un número (sin letras ni un segundo punto).
const decimal = (v) => v.replace(",", ".").match(/^\d*\.?\d*/)[0];

/*
 * Las cuentas de Mercado Libre del negocio: estado de cada una y lo que se
 * hace con ella (conectar otra, reconectar, desconectar, pausar el stock,
 * editar). La principal —prioridad más baja— es la que gana la última unidad.
 */
export default function CuentasMl({ cuentas, maximo, resaltada, onCuentas, onRecargar, onError, onAviso }) {
  const [editando, setEditando] = useState(null);
  const [liquidando, setLiquidando] = useState(null);
  const [ocupada, setOcupada] = useState(null);
  const enTope = Boolean(maximo) && cuentas.length >= maximo;

  async function ir(cuentaId) {
    onError("");
    try {
      window.location.href = await getMlAuthUrl(cuentaId);
    } catch (e) {
      onError(msg(e, "No se pudo iniciar la conexión"));
    }
  }

  async function pausar(c) {
    setOcupada(c.id); onError(""); onAviso("");
    try {
      const r = await actualizarCuentaMl(c.id, { syncActiva: !c.syncActiva });
      onCuentas(r.cuentas);
    } catch (e) {
      onError(msg(e, "No se pudo cambiar la sincronización de la cuenta."));
    } finally { setOcupada(null); }
  }

  async function desconectar(c) {
    const otras = cuentas.length > 1;
    if (!confirm(
      `¿Desconectar "${c.nombre}"? Vas a tener que autorizarla de nuevo para sincronizar.`
      + (otras ? "\n\nSe borran sus vínculos manuales y sus guías de talles; los pedidos quedan." : "")
      + (c.tipo === "revendedor" ? "\n\nAntes exportá la liquidación: después no se puede pedir." : ""),
    )) return;
    setOcupada(c.id); onError(""); onAviso("");
    try {
      const r = await desconectarCuentaMl(c.id);
      if (getCuentaMl() === c.id) setCuentaMl(null);
      await onRecargar();
      if (r?.data?.avisos?.length) onAviso(r.data.avisos.join(" "));
    } catch (e) {
      onError(msg(e, "No se pudo desconectar la cuenta."));
    } finally { setOcupada(null); }
  }

  return (
    <Card className="mb-5">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-display text-sm font-semibold text-ink-950">Cuentas de Mercado Libre</p>
          <p className="mt-0.5 text-xs text-ink-500">
            {cuentas.length}{maximo ? ` de ${maximo}` : ""}. La principal es la de prioridad más baja: es la que se queda
            con la última unidad.
            {cuentas.length > 1 && " Asigná los productos de cada cuenta antes de prender su stock: lo que esté publicado en una cuenta y no le toque se pone en 0."}
          </p>
        </div>
        <button className="btn-ghost" onClick={() => ir()} disabled={enTope}>
          <Plus size={15} /> Conectar otra cuenta
        </button>
      </div>
      {enTope && (
        <p className="mb-3 rounded-md bg-brass-50 px-3 py-2 text-xs text-brass-700">
          Llegaste al máximo de {maximo} cuentas. Desconectá una para sumar otra.
        </p>
      )}

      <ul className="divide-y divide-line">
        {cuentas.map((c) => (
          <li key={c.id} className={`py-3 first:pt-0 last:pb-0 ${resaltada === c.id ? "rounded-md bg-teal-50/60 px-2" : ""}`}>
            <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-1.5 text-sm font-semibold text-ink-950">
                  <span className="min-w-0 break-all">{c.nombre}</span>
                  {c.principal && <span className="badge badge-ok">Principal</span>}
                  <span className="badge bg-paper-200 text-ink-700">{c.tipo === "revendedor" ? "Revendedor" : "Propia"}</span>
                  {!c.conectado
                    ? <span className="badge badge-out">Sin conectar</span>
                    : c.ultimoError
                      ? <span className="badge badge-low">Con error</span>
                      : <span className="badge badge-ok">Conectada</span>}
                  {!c.syncActiva && <span className="badge badge-low">Stock en pausa</span>}
                  {!c.activa && <span className="badge badge-out">Inactiva</span>}
                </p>
                <p className="mt-0.5 break-all text-xs text-ink-500">
                  {c.nickname ? `@${c.nickname}` : "Sin nombre de usuario"}
                  {c.mlUserId ? ` · ID ${c.mlUserId}` : ""}
                  {` · Prioridad ${c.prioridad}`}
                </p>
                <p className="mt-0.5 text-xs text-ink-500">
                  Stock sincronizado: {cuando(c.ultimaSync)} · Envíos sincronizados: {cuando(c.ultimaSyncEnvios)}
                </p>
                {c.ultimoError && <p className="mt-1 break-all text-xs text-brick-500">{c.ultimoError}</p>}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button className="btn-ghost gap-1 px-2 py-1 text-xs min-h-11 sm:min-h-0" onClick={() => setEditando(c)}>
                  <Pencil size={13} /> Editar
                </button>
                {c.tipo === "revendedor" && (
                  <button className="btn-ghost gap-1 px-2 py-1 text-xs min-h-11 sm:min-h-0" onClick={() => setLiquidando(c)}>
                    <Receipt size={13} /> Liquidación
                  </button>
                )}
                <button className="btn-ghost gap-1 px-2 py-1 text-xs min-h-11 sm:min-h-0" onClick={() => pausar(c)} disabled={ocupada === c.id}>
                  {c.syncActiva ? <><Pause size={13} /> Pausar stock</> : <><Play size={13} /> Reanudar stock</>}
                </button>
                <button
                  className={`${c.conectado ? "btn-ghost" : "btn-accent"} min-h-11 gap-1 px-2 py-1 text-xs sm:min-h-0`}
                  onClick={() => ir(c.id)}
                >
                  <Link2 size={13} /> Reconectar
                </button>
                <button className="btn-ghost gap-1 px-2 py-1 text-xs text-brick-500 min-h-11 sm:min-h-0" onClick={() => desconectar(c)} disabled={ocupada === c.id}>
                  <Unlink size={13} /> Desconectar
                </button>
              </div>
            </div>
          </li>
        ))}
      </ul>

      <LiquidacionMl cuenta={liquidando} onClose={() => setLiquidando(null)} />
      <EditarCuentaModal
        cuenta={editando}
        cuentas={cuentas}
        onClose={() => setEditando(null)}
        onGuardada={(lista, avisos) => { setEditando(null); onCuentas(lista); if (avisos?.length) onAviso(avisos.join(" ")); }}
      />
    </Card>
  );
}

// El colchón sin override: el que rige hoy si no hay uno elegido; con override, el de fábrica de la regla (0 la principal, 1 las demás).
const fabricaDelColchon = (c) => (c?.colchon == null ? c?.colchonEfectivo : null) ?? (c?.principal ? 0 : 1);

function EditarCuentaModal({ cuenta, cuentas, onClose, onGuardada }) {
  const [form, setForm] = useState({});
  const [guardando, setGuardando] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!cuenta) return;
    setForm({
      etiqueta: cuenta.etiqueta || "",
      prioridad: cuenta.prioridad,
      // `colchon` es sólo el override que se eligió; vacío = el de fábrica (el que rige se ve en el placeholder).
      colchon: cuenta.colchon ?? "",
      tipo: cuenta.tipo,
      activa: cuenta.activa,
      // El servidor manda el valor que rige; si es el de fábrica queda vacío (se ve en el placeholder y sigue la fábrica).
      gananciaPct: cuenta.gananciaPct == null || cuenta.gananciaPct === GANANCIA_PCT_FABRICA ? "" : cuenta.gananciaPct,
      gananciaTope: cuenta.gananciaTope == null || cuenta.gananciaTope === GANANCIA_TOPE_FABRICA ? "" : cuenta.gananciaTope,
    });
    setErr("");
  }, [cuenta]);

  const empatadas = (cuentas || []).filter((c) => c.id !== cuenta?.id && String(c.prioridad) === String(form.prioridad));

  async function guardar(e) {
    e.preventDefault();
    setGuardando(true); setErr("");
    const cambios = { etiqueta: form.etiqueta, prioridad: Number(form.prioridad), tipo: form.tipo, activa: form.activa };
    // Siempre se manda: null borra el override y vuelve al de fábrica.
    cambios.colchon = form.colchon === "" || form.colchon == null ? null : Number(form.colchon);
    // Vacío = el valor de fábrica (null). Sólo en un revendedor: en una propia no se manda.
    if (form.tipo === "revendedor") {
      cambios.gananciaPct = form.gananciaPct === "" || form.gananciaPct === "." ? null : Number(form.gananciaPct);
      cambios.gananciaTope = form.gananciaTope === "" || form.gananciaTope === "." ? null : Number(form.gananciaTope);
    }
    try {
      const r = await actualizarCuentaMl(cuenta.id, cambios);
      onGuardada(r.cuentas, r.avisos);
    } catch (e2) {
      setErr(msg(e2, "No se pudo guardar la cuenta."));
    } finally { setGuardando(false); }
  }

  return (
    <Modal open={Boolean(cuenta)} onClose={onClose} title={`Editar ${cuenta?.nombre || "cuenta"}`}>
      <form onSubmit={guardar} className="space-y-4">
        {err && <p role="alert" className="rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{err}</p>}
        <div>
          <label className="label" htmlFor="ml-etiqueta">Etiqueta</label>
          <input id="ml-etiqueta" className="input" maxLength={60} value={form.etiqueta ?? ""}
            onChange={(e) => setForm({ ...form, etiqueta: e.target.value })} placeholder={cuenta?.nickname || "Cuenta principal"} />
          <p className="mt-1 text-xs text-ink-500">Con este nombre la ves en los selectores y en Envíos del día. Vacía usa el usuario de ML.</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="ml-prioridad">Prioridad (1 a 99)</label>
            <input id="ml-prioridad" type="number" min={1} max={99} step={1} required className="input" value={form.prioridad ?? ""}
              onChange={(e) => setForm({ ...form, prioridad: e.target.value })} />
            <p className="mt-1 text-xs text-ink-500">La más baja es la principal.</p>
            {empatadas.length > 0 && (
              <p role="status" className="mt-1 text-xs text-brass-700">
                {empatadas.map((c) => c.nombre).join(", ")} ya tiene{empatadas.length > 1 ? "n" : ""} esta prioridad: desempata la cuenta conectada primero.
              </p>
            )}
          </div>
          <div>
            <label className="label" htmlFor="ml-colchon">Colchón (unidades)</label>
            <input id="ml-colchon" type="number" min={0} max={1000} step={1} className="input" value={form.colchon ?? ""}
              onChange={(e) => setForm({ ...form, colchon: e.target.value })} placeholder={`De fábrica (${fabricaDelColchon(cuenta)})`} />
            <p className="mt-1 text-xs text-ink-500">Lo que se le guarda a la principal antes de ofrecerlo acá. Vacío usa el de fábrica: 0 en la principal, 1 en las demás.</p>
          </div>
        </div>
        <div>
          <label className="label" htmlFor="ml-tipo">Tipo</label>
          <select id="ml-tipo" className="input" value={form.tipo ?? "propia"} onChange={(e) => setForm({ ...form, tipo: e.target.value })}>
            <option value="propia">Propia</option>
            <option value="revendedor">De un revendedor</option>
          </select>
        </div>
        {form.tipo === "revendedor" && (
          <div className="space-y-3 rounded-md border border-line bg-paper-100 p-3">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="label" htmlFor="ml-ganancia-pct">Ganancia (%)</label>
                <input id="ml-ganancia-pct" type="text" inputMode="decimal" className="input" value={form.gananciaPct ?? ""}
                  onChange={(e) => setForm({ ...form, gananciaPct: decimal(e.target.value) })} placeholder={String(GANANCIA_PCT_FABRICA)} />
              </div>
              <div>
                <label className="label" htmlFor="ml-ganancia-tope">Tope por prenda ($)</label>
                <input id="ml-ganancia-tope" type="text" inputMode="numeric" className="input" value={form.gananciaTope ?? ""}
                  onChange={(e) => setForm({ ...form, gananciaTope: e.target.value.replace(/\D/g, "") })} placeholder={String(GANANCIA_TOPE_FABRICA)} />
              </div>
            </div>
            <p className="text-xs text-ink-600">
              Su precio parte del mayorista: le queda el mayorista más el menor entre el porcentaje y el tope, por prenda.
              {" "}Mayorista {$(10000)} → {$(netoRevendedor(10000, form.gananciaPct, form.gananciaTope))};
              {" "}mayorista {$(60000)} → {$(netoRevendedor(60000, form.gananciaPct, form.gananciaTope))}
              {" "}(antes de las comisiones de ML, que el precio publicado suma aparte).
            </p>
            <button type="button" className="btn-ghost min-h-11 px-2 py-1 text-xs sm:min-h-0" onClick={() => setForm({ ...form, gananciaPct: "", gananciaTope: "" })}>
              Restablecer a {GANANCIA_PCT_FABRICA} % y {$(GANANCIA_TOPE_FABRICA)}
            </button>
          </div>
        )}
        <label className="flex items-start gap-2 text-sm text-ink-700">
          <input type="checkbox" className="mt-1" checked={Boolean(form.activa)} onChange={(e) => setForm({ ...form, activa: e.target.checked })} />
          <span>
            Cuenta activa
            <span className="block text-xs text-ink-500">Desactivada, sale de los barridos y de la sincronización automática; las ventas se siguen tomando.</span>
          </span>
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>Cancelar</button>
          <button type="submit" className="btn-accent" disabled={guardando}>{guardando ? "Guardando…" : "Guardar"}</button>
        </div>
      </form>
    </Modal>
  );
}
