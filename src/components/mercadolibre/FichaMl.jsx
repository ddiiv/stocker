import { useEffect, useState } from "react";
import { Search, AlertTriangle } from "lucide-react";
import { buscarCategoriasMl, getCategoriaMl, getFichaMl, guardarFichaMl } from "../../services/mercadolibreService";

const msg = (e, base) => e.response?.data?.message || base;
// Mismo criterio que el back para la clave de cada eje: sin tildes y en minúsculas.
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

const GARANTIAS = ["Garantía del vendedor", "Garantía de fábrica", "Sin garantía"];

function garantiaDe(lista) {
  const v = (id) => (lista || []).find((x) => x.id === id)?.value_name || "";
  return { tipo: v("WARRANTY_TYPE"), tiempo: v("WARRANTY_TIME") };
}

function Etiqueta({ c, children, error }) {
  return (
    <label className="block text-xs text-ink-600">
      {c.nombre}
      {c.obligatorio && <span className="text-brick-600"> *</span>}
      {!c.obligatorio && c.motivo === "condicional" && <span className="text-ink-500"> (puede pedirlo Mercado Libre)</span>}
      {children}
      {error && <span className="mt-1 block text-[11px] font-medium text-brick-600">{error}</span>}
    </label>
  );
}

// Número y unidad van en dos controles pero se guardan juntos ("500 g"). Se guarda sólo si hay número.
function NumeroUnidad({ c, valor, onChange, error }) {
  const unidades = c.unidades || [];
  const partes = /^(\S+)\s+(.+)$/.exec(valor?.value_name || "");
  const defecto = unidades.find((u) => u.id === c.unidadDefecto || u.nombre === c.unidadDefecto)?.nombre || unidades[0]?.nombre || "";
  const [n, setN] = useState(partes?.[1] ?? "");
  const [u, setU] = useState(partes?.[2] ?? defecto);
  const emitir = (nn, uu) => onChange(nn === "" ? null : { value_name: `${nn} ${uu}`.trim() });
  return (
    <Etiqueta c={c} error={error}>
      <div className="mt-1 flex gap-1">
        <input className={`input ${error ? "!border-brick-500" : ""}`} type="number" min="0" step="any" value={n} onChange={(e) => { setN(e.target.value); emitir(e.target.value, u); }} />
        {unidades.length > 0 && (
          <select className="input !w-28" value={u} onChange={(e) => { setU(e.target.value); emitir(n, e.target.value); }} aria-label={`Unidad de ${c.nombre}`}>
            {unidades.map((x) => <option key={x.id} value={x.nombre}>{x.nombre}</option>)}
          </select>
        )}
      </div>
    </Etiqueta>
  );
}

function Campo({ c, valor, onChange, error }) {
  const clase = `input mt-1 ${error ? "!border-brick-500" : ""}`;
  if (c.tipo === "number_unit") return <NumeroUnidad c={c} valor={valor} onChange={onChange} error={error} />;
  if (c.tipo === "list" || (c.tipo === "boolean" && c.valores?.length)) {
    return (
      <Etiqueta c={c} error={error}>
        <select className={clase} value={valor?.value_id ?? ""} onChange={(e) => {
          const x = (c.valores || []).find((y) => String(y.id) === e.target.value);
          onChange(x ? { value_id: String(x.id), value_name: x.nombre } : null);
        }}>
          <option value="">Elegí…</option>
          {(c.valores || []).map((x) => <option key={x.id} value={x.id}>{x.nombre}</option>)}
        </select>
      </Etiqueta>
    );
  }
  if (c.tipo === "boolean") {
    return (
      <Etiqueta c={c} error={error}>
        <select className={clase} value={valor?.value_name ?? ""} onChange={(e) => onChange(e.target.value ? { value_name: e.target.value } : null)}>
          <option value="">Elegí…</option>
          <option value="Sí">Sí</option>
          <option value="No">No</option>
        </select>
      </Etiqueta>
    );
  }
  const numero = c.tipo === "number";
  return (
    <Etiqueta c={c} error={error}>
      <input className={clase} type={numero ? "number" : "text"} step={numero ? "any" : undefined} maxLength={numero ? undefined : c.largoMax || undefined}
        value={valor?.value_name ?? ""} onChange={(e) => onChange(e.target.value.trim() === "" ? null : { value_name: e.target.value })} />
    </Etiqueta>
  );
}

/*
 * Tipo de producto y ficha de Mercado Libre de un producto. 'Ropa' no pide nada acá (talles y guía como siempre);
 * 'Otros' pide la categoría y los atributos obligatorios que ella exige, y se guardan por producto.
 */
export default function FichaMl({ p, hayModelo, onGuardada, onSucio }) {
  const base = p.tipo || "ropa";
  const [tipo, setTipo] = useState(base);
  const [cat, setCat] = useState(null); // categoría de ML con sus atributos
  const [valores, setValores] = useState({});
  const [ejes, setEjes] = useState({});
  const [garantia, setGarantia] = useState({ tipo: "", tiempo: "" });
  const [cargando, setCargando] = useState(base === "otros");
  const [errorCarga, setErrorCarga] = useState("");
  const [intento, setIntento] = useState(0);
  const [sucio, setSucio] = useState(false);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState("");
  const [errCampos, setErrCampos] = useState({}); // campo → mensaje, de un 400 al guardar
  const [tocados, setTocados] = useState({}); // campos editados desde la última vista previa: su problema viejo ya no vale
  const [nota, setNota] = useState("");
  const [q, setQ] = useState("");
  const [buscando, setBuscando] = useState(false);
  const [sugeridas, setSugeridas] = useState(null);

  // Lo guardado, sólo si el producto ya es 'otros' (de ropa no hay nada que leer).
  useEffect(() => {
    if (base !== "otros") return undefined;
    let vigente = true;
    setCargando(true); setErrorCarga("");
    (async () => {
      try {
        const f = await getFichaMl(p.skuAgrupador);
        const c = f.categoriaId ? await getCategoriaMl(f.categoriaId) : null;
        if (!vigente) return;
        const vals = { ...(f.atributos || {}) };
        // Lo que ya tiene la publicación propia del producto entra a la ficha al guardar.
        (p.categoria?.id === f.categoriaId ? p.campos || [] : []).forEach((x) => { if (x.valor && !vals[x.id]) vals[x.id] = x.valor; });
        setCat(c); setValores(vals); setEjes(f.ejes || {}); setGarantia(garantiaDe(f.garantia));
      } catch (e) { if (vigente) setErrorCarga(msg(e, "No se pudo leer la ficha de este producto.")); }
      if (vigente) setCargando(false);
    })();
    return () => { vigente = false; };
  }, [p.skuAgrupador, intento]); // eslint-disable-line react-hooks/exhaustive-deps

  const cambio = () => setSucio(true);
  // La página no deja probar ni publicar mientras haya una ficha sin guardar (el back publica con la guardada).
  useEffect(() => { onSucio?.(p.skuAgrupador, sucio); return () => onSucio?.(p.skuAgrupador, false); }, [sucio]); // eslint-disable-line react-hooks/exhaustive-deps
  // El eje ya elegido, o el que propuso el back para esa variación.
  const ejeActual = (k) => (ejes[k] !== undefined ? ejes[k] : (p.ejes || []).find((e) => norm(e.eje) === k)?.atributo ?? null);

  function elegirTipo(t) {
    if (t === tipo) return;
    // Cambiar de tipo descarta lo que ya no aplica.
    setTipo(t); setCat(null); setValores({}); setEjes({}); setErrCampos({}); setNota(""); setSugeridas(null); cambio();
  }

  async function ponerCategoria(id) {
    setError(""); setBuscando(true);
    try {
      const c = await getCategoriaMl(id);
      const ids = new Set(c.atributos.map((a) => a.id));
      const quedan = {}; const descartados = [];
      Object.entries(valores).forEach(([k, v]) => { if (ids.has(k)) quedan[k] = v; else descartados.push(k); });
      // El color no se toca: el back lo propone solo según la categoría.
      const ejesOk = {};
      new Set([...Object.keys(ejes), ...(p.ejes || []).map((e) => norm(e.eje))]).forEach((k) => {
        if (k === "color") return;
        const a = ejeActual(k);
        ejesOk[k] = a && c.atributos.some((x) => x.id === a && x.variacion) ? a : null;
      });
      setCat(c); setValores(quedan); setEjes(ejesOk); setErrCampos({}); setSugeridas(null);
      setNota(cat && descartados.length ? `Se descartaron datos que la categoría nueva no tiene: ${descartados.join(", ")}.` : "");
      cambio();
    } catch (e) { setError(e.response?.status === 404 ? "Mercado Libre no tiene esa categoría." : msg(e, "No se pudo leer la categoría.")); }
    setBuscando(false);
  }

  async function buscar(e) {
    e.preventDefault();
    const t = q.trim();
    if (!t) return;
    if (/^MLA\d+$/i.test(t)) { await ponerCategoria(t.toUpperCase()); return; }
    setBuscando(true); setError("");
    try { setSugeridas(await buscarCategoriasMl(t)); }
    catch (err) { setError(msg(err, "No se pudo buscar la categoría.")); }
    setBuscando(false);
  }

  const poner = (id, v) => {
    setValores((x) => { const n = { ...x }; if (v) n[id] = v; else delete n[id]; return n; });
    setErrCampos((x) => { const n = { ...x }; delete n[id]; return n; });
    setTocados((x) => ({ ...x, [id]: true }));
    cambio();
  };

  async function guardar() {
    setGuardando(true); setError(""); setErrCampos({}); setNota("");
    try {
      const cuerpo = { tipo };
      if (tipo === "otros") {
        cuerpo.categoriaId = cat.categoriaId;
        cuerpo.atributos = valores;
        cuerpo.ejes = ejesFinal;
        cuerpo.garantia = [
          ...(garantia.tipo.trim() ? [{ id: "WARRANTY_TYPE", value_name: garantia.tipo.trim() }] : []),
          ...(garantia.tiempo.trim() ? [{ id: "WARRANTY_TIME", value_name: garantia.tiempo.trim() }] : []),
        ];
      }
      const r = await guardarFichaMl(p.skuAgrupador, cuerpo);
      setSucio(false); setTocados({});
      if (r.descartados?.length) setNota(`Se descartaron datos que la categoría no tiene: ${r.descartados.join(", ")}.`);
      await onGuardada();
    } catch (e) {
      setError(msg(e, "No se pudo guardar la ficha."));
      setErrCampos(e.response?.data?.campos || {});
    }
    setGuardando(false);
  }

  // Problemas de la vista previa con campo: marcan su campo en rojo.
  const delBack = {};
  p.problemas.forEach((x) => { if (x.campo && !delBack[x.campo]) delBack[x.campo] = x.mensaje; });
  const errDe = (id) => errCampos[id] || (tocados[id] || p.categoria?.id !== cat?.categoriaId ? undefined : delBack[id]);

  const atributos = cat?.atributos || [];
  const ejesFinal = { ...ejes };
  (p.ejes || []).forEach((e) => { const k = norm(e.eje); if (k !== "color") ejesFinal[k] = ejeActual(k); });
  const ejeDe = new Set([...Object.values(ejesFinal), ...(p.ejes || []).map((e) => ejeActual(norm(e.eje)))].filter(Boolean));
  const sinGtin = (p.campos || []).some((c) => c.id === "EMPTY_GTIN_REASON") || p.variantes.some((v) => v.problemas.some((x) => x.codigo === "FALTA_GTIN"));
  const campos = atributos.filter((a) => a.id !== "GTIN" && !ejeDe.has(a.id) && (a.id !== "EMPTY_GTIN_REASON" || sinGtin));
  const ejesDelProducto = (p.ejes || []).filter((e) => norm(e.eje) !== "color");
  const cuadra = cat && cat.tipoPropuesto && cat.tipoPropuesto !== tipo;

  return (
    <div className="rounded-md border border-line bg-paper-100 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-ink-900">Tipo de producto</span>
        {[["ropa", "Ropa"], ["otros", "Otros"]].map(([k, n]) => (
          <button key={k} type="button" className={tipo === k ? "btn-primary !px-3" : "btn-ghost !px-3"} onClick={() => elegirTipo(k)} disabled={guardando}>{n}</button>
        ))}
        {sucio && <span className="text-xs text-brass-600">Cambios sin guardar</span>}
      </div>

      {tipo === "ropa" && (
        <p className="mt-2 text-xs text-ink-600">Con talles: color y talle, y la guía de talles es obligatoria. La categoría y la ficha salen de la publicación modelo.</p>
      )}

      {tipo === "otros" && (
        <div className="mt-3 space-y-3">
          {cargando && <p className="text-xs text-ink-500">Leyendo la ficha…</p>}
          {errorCarga && (
            <p className="text-xs text-brick-600">
              {errorCarga} <button type="button" className="underline" onClick={() => setIntento((n) => n + 1)}>Reintentar</button>
            </p>
          )}
          {!cargando && (
            <>
              <div>
                <p className="text-xs text-ink-600">
                  Categoría de Mercado Libre{cat ? <>: <strong className="text-ink-900">{(cat.ruta?.length ? cat.ruta : [cat.nombre]).join(" > ")}</strong> <span className="font-mono text-[11px] text-ink-500">{cat.categoriaId}</span></> : ": sin elegir"}
                </p>
                <form onSubmit={buscar} className="mt-1 flex gap-2">
                  <input className="input" placeholder="Buscá (ej. café molido) o pegá un código MLA…" value={q} onChange={(e) => setQ(e.target.value)} />
                  <button className="btn-ghost shrink-0" disabled={buscando || !q.trim()}><Search size={15} /> Buscar</button>
                </form>
                {sugeridas && (
                  <ul className="mt-2 divide-y divide-line rounded-md border border-line bg-paper-50">
                    {sugeridas.length === 0 && <li className="px-3 py-2 text-xs text-ink-500">Mercado Libre no encontró categorías para eso.</li>}
                    {sugeridas.map((s) => (
                      <li key={s.categoriaId}>
                        <button type="button" className="w-full px-3 py-2 text-left text-xs hover:bg-paper-100" onClick={() => ponerCategoria(s.categoriaId)}>
                          <span className="font-medium text-ink-900">{s.categoria}</span> <span className="text-ink-500">· {s.dominio} · {s.categoriaId}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {cuadra && (
                <p className="flex flex-wrap items-center gap-2 rounded bg-brass-50 px-2 py-1.5 text-xs text-brass-600">
                  <AlertTriangle size={12} />
                  {cat.tipoPropuesto === "ropa" ? "Esta categoría pide guía de talles: es ropa." : "Esta categoría no pide guía de talles: no es ropa."}
                  <button type="button" className="underline" onClick={() => elegirTipo(cat.tipoPropuesto)}>Usar ese tipo</button>
                </p>
              )}

              {cat && campos.length > 0 && (
                <div className="grid gap-3 sm:grid-cols-2">
                  {campos.map((c) => <Campo key={`${cat.categoriaId}-${c.id}`} c={c} valor={valores[c.id]} onChange={(v) => poner(c.id, v)} error={errDe(c.id)} />)}
                </div>
              )}

              {cat && ejesDelProducto.length > 0 && (
                <div className="grid gap-3 sm:grid-cols-2">
                  {ejesDelProducto.map((e) => {
                    const k = norm(e.eje);
                    return (
                      <label key={k} className="block text-xs text-ink-600">
                        «{e.eje}» de las variantes es
                        <select className="input mt-1" value={ejeActual(k) || ""} onChange={(ev) => { setEjes({ ...ejes, [k]: ev.target.value || null }); cambio(); }}>
                          <option value="">Publicar aparte (una publicación por variante)</option>
                          {atributos.filter((a) => a.variacion).map((a) => <option key={a.id} value={a.id}>{a.nombre}</option>)}
                        </select>
                      </label>
                    );
                  })}
                </div>
              )}

              {!hayModelo && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block text-xs text-ink-600">Garantía (tipo)
                    <input className="input mt-1" list={`garantias-${p.skuAgrupador}`} value={garantia.tipo} onChange={(e) => { setGarantia({ ...garantia, tipo: e.target.value }); cambio(); }} />
                    <datalist id={`garantias-${p.skuAgrupador}`}>{GARANTIAS.map((g) => <option key={g} value={g} />)}</datalist>
                  </label>
                  <label className="block text-xs text-ink-600">Garantía (tiempo)
                    <input className="input mt-1" placeholder="90 días" value={garantia.tiempo} onChange={(e) => { setGarantia({ ...garantia, tiempo: e.target.value }); cambio(); }} />
                  </label>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {error && <p className="mt-2 text-xs text-brick-600">{error}</p>}
      {nota && <p className="mt-2 text-xs text-brass-600">{nota}</p>}
      {(tipo === "otros" || tipo !== base) && (
        <button type="button" className={sucio ? "btn-primary mt-3" : "btn-ghost mt-3"} onClick={guardar} disabled={guardando || cargando || (tipo === "otros" && !cat)}>
          {guardando ? "Guardando…" : "Guardar ficha"}
        </button>
      )}
    </div>
  );
}
