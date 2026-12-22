import { useMemo, useState } from "react";
import { Search, ChevronDown, ChevronRight } from "lucide-react";
import { getProductosPorCuentaMl, setProductosPorCuentaMl } from "../../services/mercadolibreService";
import { Card } from "../ui/Layout";
import { Alerta, mensajeDe } from "./comun";

// Filas que se dibujan a la vez y productos por pedido (el tope del servidor): "todo lo filtrado" aplica a todas, se vean o no.
const MAX_FILAS = 200;
const TANDA = 200;

const igual = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));

/*
 * Qué publica cada cuenta de Mercado Libre, en masa.
 *
 * Una matriz producto × cuenta (un SKU agrupador por fila: el cambio llega a todos sus productos). Se tilda en
 * borrador, se ve cuánto entra y cuánto sale de cada cuenta y recién ahí se guarda. Se manda el conjunto FINAL de
 * cada producto —no "agregar/quitar"—: un producto sin cuentas va a la principal y el resultado de un quitar dependería
 * del orden. Lo que sale de una cuenta queda en 0 ahí. Se carga al abrirlo: son todos los productos del negocio.
 */
export default function ProductosPorCuentaMl() {
  const [abierto, setAbierto] = useState(false);
  const [d, setD] = useState(null);
  const [error, setError] = useState("");
  // SKU agrupador → Set de cuentas, sólo de los que se apartan de lo guardado.
  const [borrador, setBorrador] = useState({});
  const [texto, setTexto] = useState("");
  const [categoria, setCategoria] = useState("");
  const [nota, setNota] = useState("");
  const [guardando, setGuardando] = useState("");
  const [resultado, setResultado] = useState(null);

  async function cargar() {
    setError("");
    try { setD(await getProductosPorCuentaMl()); } catch (e) { setError(mensajeDe(e, "No se pudo traer la lista de productos.")); }
  }

  function alternar() {
    setAbierto((a) => !a);
    if (!d) cargar();
  }

  const grupos = useMemo(() => {
    const m = new Map();
    for (const p of d?.productos || []) {
      const sku = p.skuAgrupador || `#${p.productId}`;
      if (!m.has(sku)) m.set(sku, { sku, titulo: p.titulo, categoria: p.categoria, tela: p.tela, ids: [], base: new Set(), enMl: new Set() });
      const g = m.get(sku);
      g.ids.push(p.productId);
      p.efectivas.forEach((c) => g.base.add(c));
      p.enMl.forEach((c) => g.enMl.add(c));
    }
    return [...m.values()];
  }, [d]);

  const categorias = useMemo(() => [...new Set(grupos.map((g) => g.categoria).filter(Boolean))].sort(), [grupos]);
  const filtrados = useMemo(() => {
    const q = texto.trim().toLowerCase();
    return grupos.filter((g) => (!categoria || g.categoria === categoria)
      && (!q || [g.titulo, g.sku, g.tela].some((x) => String(x || "").toLowerCase().includes(q))));
  }, [grupos, texto, categoria]);

  if (!abierto) {
    return (
      <Card className="mb-5">
        <button type="button" className="flex w-full items-center gap-2 text-left" onClick={alternar}>
          <ChevronRight size={16} />
          <span className="font-display text-sm font-semibold text-ink-950">Qué publica cada cuenta</span>
          <span className="text-xs text-ink-500">Elegí en masa los productos de cada cuenta</span>
        </button>
      </Card>
    );
  }

  const maximo = d?.maximo || 3;
  const cuentas = d?.cuentas || [];
  const actual = (g) => borrador[g.sku] ?? g.base;

  function poner(nuevo, g, set) {
    if (igual(set, g.base)) delete nuevo[g.sku]; else nuevo[g.sku] = set;
  }

  function alternarUna(g, id) {
    const set = new Set(actual(g));
    if (!set.delete(id)) set.add(id);
    const nuevo = { ...borrador };
    poner(nuevo, g, set);
    setBorrador(nuevo); setNota(""); setResultado(null);
  }

  // Marcar o desmarcar una cuenta en todo lo filtrado, salteando lo que no se puede (tope de cuentas / última cuenta).
  function masivo(id, marcar) {
    const nuevo = { ...borrador };
    let salteados = 0;
    for (const g of filtrados) {
      const set = new Set(actual(g));
      if (set.has(id) === marcar) continue;
      if (marcar ? set.size >= maximo : set.size <= 1) { salteados += 1; continue; }
      if (marcar) set.add(id); else set.delete(id);
      poner(nuevo, g, set);
    }
    setBorrador(nuevo); setResultado(null);
    setNota(salteados
      ? `${salteados} ${marcar ? `no entran (tope de ${maximo} cuentas)` : "se quedaron: es su única cuenta (un producto sin cuentas va a la principal)"}.`
      : "");
  }

  // Cuántos productos entran y salen de cada cuenta con lo tildado.
  const cambiados = grupos.filter((g) => borrador[g.sku]);
  const delta = new Map(cuentas.map((c) => [c.id, { mas: 0, menos: 0 }]));
  for (const g of cambiados) {
    for (const c of cuentas) {
      const antes = g.base.has(c.id); const ahora = borrador[g.sku].has(c.id);
      if (!antes && ahora) delta.get(c.id).mas += g.ids.length;
      if (antes && !ahora) delta.get(c.id).menos += g.ids.length;
    }
  }
  const hayQuitas = [...delta.values()].some((x) => x.menos > 0);

  async function guardar() {
    if (hayQuitas && !confirm("Lo que está publicado en las cuentas de las que sacás productos queda en 0 (pausado) ahí. ¿Guardar?")) return;
    const cambios = cambiados.flatMap((g) => g.ids.map((productId) => ({ productId, cuentaIds: [...borrador[g.sku]] })));
    const titulos = new Map((d?.productos || []).map((p) => [p.productId, p.titulo]));
    const fallas = []; const avisos = []; let ok = 0; let hecho = 0; let cortado = false;
    setError(""); setResultado(null); setNota("");
    try {
      // De a una tanda, una detrás de otra: cada producto va en su transacción y un error queda en su fila.
      for (let i = 0; i < cambios.length; i += TANDA) {
        setGuardando(`${Math.min(i + TANDA, cambios.length)}/${cambios.length}`);
        const r = await setProductosPorCuentaMl(cambios.slice(i, i + TANDA));
        ok += r.ok; avisos.push(...(r.avisos || []));
        fallas.push(...r.resultados.filter((x) => !x.ok).map((x) => ({ ...x, titulo: titulos.get(x.productId) })));
        hecho = Math.min(i + TANDA, cambios.length);
      }
    } catch (e) {
      cortado = true;
      setError(mensajeDe(e, "Se cortó el guardado: lo de las tandas anteriores quedó hecho; lo que falta sigue tildado para guardarlo de nuevo."));
    } finally { setGuardando(""); }
    setResultado({ ok, fallas, avisos });
    // Cortado a mitad: sólo se descarta lo ya mandado; el resto queda tildado en vez de perderse sin decir cuáles eran.
    if (cortado) {
      const mandados = new Set(cambios.slice(0, hecho).map((c) => c.productId));
      setBorrador(Object.fromEntries(cambiados.filter((g) => g.ids.some((id) => !mandados.has(id))).map((g) => [g.sku, borrador[g.sku]])));
    } else setBorrador({});
    await cargar();
  }

  return (
    <Card className="mb-5">
      <button type="button" className="flex w-full items-center gap-2 text-left" onClick={alternar}>
        <ChevronDown size={16} />
        <span className="font-display text-sm font-semibold text-ink-950">Qué publica cada cuenta</span>
      </button>
      <p className="mt-1 text-xs text-ink-500">
        Hasta {maximo} cuentas por producto. Un producto sin cuentas va a la principal. Lo que sacás de una cuenta queda en 0 (pausado) ahí.
        El punto marca lo que hoy está publicado en esa cuenta.
      </p>

      <div className="mt-3 space-y-2">
        <Alerta>{error}</Alerta>
        {resultado && (
          <Alerta tono={resultado.fallas.length ? "aviso" : "ok"}>
            {resultado.ok} producto(s) guardado(s){resultado.fallas.length ? `, ${resultado.fallas.length} con error` : ""}.
          </Alerta>
        )}
        {resultado?.fallas.length > 0 && (
          <ul className="max-h-40 space-y-0.5 overflow-y-auto text-xs text-brick-500">
            {resultado.fallas.map((f) => <li key={f.productId} className="break-words">{f.titulo || `Producto ${f.productId}`}: {f.error}</li>)}
          </ul>
        )}
        {resultado?.avisos.length > 0 && (
          <ul className="max-h-40 space-y-0.5 overflow-y-auto text-xs text-ink-600">
            {resultado.avisos.map((a, i) => <li key={i} className="break-words">{a}</li>)}
          </ul>
        )}
      </div>

      {!d && !error && <div className="mt-3 h-40 animate-pulse rounded-md bg-paper-200/60" />}

      {d && (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-[12rem] flex-1 sm:max-w-sm">
              <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-400" />
              <input className="input pl-9" placeholder="Título, SKU o tela…" aria-label="Buscar productos" value={texto} onChange={(e) => setTexto(e.target.value)} />
            </div>
            <select className="input w-auto" aria-label="Filtrar por categoría" value={categoria} onChange={(e) => setCategoria(e.target.value)}>
              <option value="">Todas las categorías</option>
              {categorias.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <span className="text-xs text-ink-500">{filtrados.length} de {grupos.length} productos</span>
          </div>
          {nota && <p role="status" className="mt-2 text-xs text-brass-700">{nota}</p>}

          <div className="mt-3 overflow-x-auto rounded-md border border-line">
            <table className="w-full text-sm" style={{ minWidth: `${280 + cuentas.length * 150}px` }}>
              <thead>
                <tr className="border-b border-line bg-paper-100 text-left text-xs text-ink-600">
                  <th className="px-3 py-2 font-medium uppercase tracking-wide">Producto</th>
                  {cuentas.map((c) => (
                    <th key={c.id} className="px-3 py-2 align-top font-medium">
                      <span className="block text-ink-900">{c.nombre}{c.principal ? " (principal)" : ""}</span>
                      <button type="button" className="mt-1 block text-left text-[11px] font-normal text-brass-700 underline disabled:opacity-50" disabled={!!guardando} aria-label={`Marcar todo lo filtrado en ${c.nombre}`} onClick={() => masivo(c.id, true)}>Marcar todo lo filtrado</button>
                      <button type="button" className="block text-left text-[11px] font-normal text-brass-700 underline disabled:opacity-50" disabled={!!guardando} aria-label={`Desmarcar todo lo filtrado en ${c.nombre}`} onClick={() => masivo(c.id, false)}>Desmarcar todo lo filtrado</button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtrados.slice(0, MAX_FILAS).map((g) => {
                  const set = actual(g);
                  return (
                    <tr key={g.sku} className={`border-b border-line last:border-0 ${borrador[g.sku] ? "bg-brass-50/50" : ""}`}>
                      <td className="px-3 py-2">
                        <p className="font-medium text-ink-900">{g.titulo}</p>
                        <p className="text-xs text-ink-500"><span className="font-mono">{g.sku}</span>{g.tela ? ` · ${g.tela}` : ""}</p>
                      </td>
                      {cuentas.map((c) => {
                        const marcada = set.has(c.id);
                        const ultima = marcada && set.size <= 1;
                        const lleno = !marcada && set.size >= maximo;
                        return (
                          <td key={c.id} className="px-3 py-2">
                            <label className="inline-flex min-h-11 items-center gap-2 sm:min-h-0" title={ultima
                              ? "Un producto sin cuentas va a la principal: para no venderlo ahí, pausalo desde Stock"
                              : lleno ? `Ya está en ${maximo} cuentas (el tope)` : undefined}>
                              <input type="checkbox" aria-label={`${g.titulo} · ${c.nombre}`} checked={marcada} disabled={ultima || lleno || !!guardando} onChange={() => alternarUna(g, c.id)} />
                              {g.enMl.has(c.id) && (
                                <span className="h-2 w-2 rounded-full bg-teal-600" title="Publicado hoy en esta cuenta"><span className="sr-only">En Mercado Libre</span></span>
                              )}
                            </label>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
                {filtrados.length === 0 && <tr><td className="px-3 py-6 text-center text-ink-500" colSpan={cuentas.length + 1}>Ningún producto coincide.</td></tr>}
              </tbody>
            </table>
          </div>
          {filtrados.length > MAX_FILAS && <p className="mt-1 text-xs text-ink-500">Se ven {MAX_FILAS} de {filtrados.length}: filtrá para ver más. Marcar o desmarcar aplica a todos los filtrados.</p>}

          <div className="mt-3 flex flex-wrap items-center gap-3">
            {cambiados.length > 0 && (
              <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-700">
                {cuentas.map((c) => {
                  const x = delta.get(c.id);
                  return (x.mas || x.menos) ? (
                    <li key={c.id}><strong>{c.nombre}</strong>: {x.mas ? `+${x.mas}` : ""}{x.mas && x.menos ? " " : ""}{x.menos ? `−${x.menos}` : ""} producto(s)</li>
                  ) : null;
                })}
              </ul>
            )}
            {hayQuitas && <p className="text-xs text-brass-700">Lo publicado en las cuentas de las que sacás productos queda en 0.</p>}
            <div className="ml-auto flex gap-2">
              <button type="button" className="btn-ghost" disabled={!cambiados.length || !!guardando} onClick={() => { setBorrador({}); setNota(""); }}>Descartar</button>
              <button type="button" className="btn-accent" disabled={!cambiados.length || !!guardando} onClick={guardar}>
                {guardando ? `Guardando ${guardando}…` : `Guardar (${cambiados.reduce((n, g) => n + g.ids.length, 0)})`}
              </button>
            </div>
          </div>
        </>
      )}
    </Card>
  );
}
