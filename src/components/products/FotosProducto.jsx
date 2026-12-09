import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Loader2, Trash2, Upload } from "lucide-react";
import { listarFotos, subirFoto, ordenarFotos, cambiarFoto, borrarFoto } from "../../services/fotoService";
import { mensajeDeError } from "../../utils/errores";
import { Card } from "../ui/Layout";
import { GrupoFiltro, OpcionFiltro } from "../ui/Filtros";

const MAX_BYTES = 10 * 1024 * 1024; // el mismo tope que el servidor
// Códigos que dicen "no sigas": con el mismo problema fallarían todas las que quedan.
const CORTAN = new Set(["TOPE_COLOR", "TOPE_GENERALES", "TOPE_NEGOCIO", "FUENTE_TIENDA", "FOTOS_SIN_ALMACEN"]);

const texto = (e, base) => e.response?.data?.message || mensajeDeError(e, base);

// Las pestañas: "general", "c:<color>" y "otras" (fotos de colores que ya no existen).
function fotosDe(d, tab) {
  if (tab === "general") return d.generales;
  if (tab === "otras") return d.otras;
  return d.colores.find((c) => `c:${c.color}` === tab)?.fotos || [];
}
function conFotos(d, tab, fotos) {
  if (tab === "general") return { ...d, generales: fotos };
  return { ...d, colores: d.colores.map((c) => (`c:${c.color}` === tab ? { ...c, fotos } : c)) };
}
const destinoDe = (tab) => (tab === "general" ? { tipo: "general" } : { tipo: "color", color: tab.slice(2) });

export default function FotosProducto({ productId, puedeEditar, titulo = "Fotos" }) {
  const [d, setD] = useState(null);
  const [cargando, setCargando] = useState(true);
  const [errorCarga, setErrorCarga] = useState("");
  const [tabElegida, setTab] = useState("general");
  const [subida, setSubida] = useState(null); // { hechas, total } mientras se sube
  const [errores, setErrores] = useState([]); // por archivo, de la última tanda
  const [error, setError] = useState(""); // de borrar, mover u ordenar
  const [ocupado, setOcupado] = useState(false);
  const [arrastrada, setArrastrada] = useState(null);
  const [encima, setEncima] = useState(null);
  const [soltando, setSoltando] = useState(false);
  const montado = useRef(true);
  const input = useRef(null);

  // Se vuelve a poner en true al montar: en desarrollo React monta, desmonta y monta de nuevo.
  useEffect(() => { montado.current = true; return () => { montado.current = false; }; }, []);

  async function cargar() {
    setCargando(true); setErrorCarga("");
    try {
      const r = await listarFotos(productId);
      if (montado.current) setD(r);
    } catch (e) {
      if (montado.current) setErrorCarga(texto(e, "No se pudieron cargar las fotos."));
    } finally {
      if (montado.current) setCargando(false);
    }
  }
  useEffect(() => { setD(null); setTab("general"); setErrores([]); setError(""); cargar(); }, [productId]);

  if (cargando && !d) return <div className="card mb-5 h-32 animate-pulse bg-paper-200/60" />;
  if (!d) {
    return (
      <Card className="mb-5">
        <p className="text-sm text-brick-500">{errorCarga}</p>
        <button className="btn-ghost mt-3" onClick={cargar}>Reintentar</button>
      </Card>
    );
  }

  const esStocker = d.fuente === "stocker";
  const bloqueado = !!subida || ocupado;
  const claves = ["general", ...d.colores.map((c) => `c:${c.color}`), ...(d.otras.length ? ["otras"] : [])];
  const tab = claves.includes(tabElegida) ? tabElegida : "general";
  const fotos = fotosDe(d, tab);
  const topeGrupo = tab === "general" ? d.topes.generales : d.topes.porColor;
  // Cuántas más entran: el menor entre el tope del grupo y el del negocio.
  const cupo = tab === "otras" ? 0 : Math.max(0, Math.min(topeGrupo - fotos.length, d.topes.negocio - d.usadasNegocio));
  const puedeSubir = puedeEditar && esStocker && d.almacen.listo && tab !== "otras";
  const puedeOrdenar = puedeEditar && esStocker && tab !== "otras" && !bloqueado;
  const etiqueta = (k, n, tope) => `${k} (${n}/${tope})`;

  async function subir(archivos) {
    if (!puedeSubir || bloqueado) return;
    const lista = Array.from(archivos);
    const errs = [];
    const entran = lista.filter((f) => {
      if (f.size > MAX_BYTES) { errs.push(`${f.name}: pesa más de 10 MB.`); return false; }
      return true;
    });
    // Nunca se manda más de lo que entra: el servidor igual lo frena, pero así no se procesan fotos de más.
    const aSubir = entran.slice(0, cupo);
    entran.slice(cupo).forEach((f) => errs.push(`${f.name}: no entra, se llegó al tope de fotos.`));
    setErrores([...errs]); setError("");
    if (!aSubir.length) return;

    const destino = destinoDe(tab); // fijo: aunque se cambie de pestaña, la tanda sigue en la suya
    setSubida({ hechas: 0, total: aSubir.length });
    for (let i = 0; i < aSubir.length; i++) {
      if (!montado.current) return;
      setSubida({ hechas: i, total: aSubir.length });
      try {
        const r = await subirFoto(productId, aSubir[i], destino);
        if (montado.current) setD(r);
      } catch (e) {
        errs.push(`${aSubir[i].name}: ${texto(e, "No se pudo subir.")}`);
        const corta = CORTAN.has(e.response?.data?.codigo) || e.response?.status === 429;
        if (corta) {
          aSubir.slice(i + 1).forEach((f) => errs.push(`${f.name}: no se subió (se cortó la tanda).`));
          // Un tope significa que la pantalla estaba desactualizada: se vuelve a leer.
          listarFotos(productId).then((r) => montado.current && setD(r)).catch(() => {});
          break;
        }
      }
      if (montado.current) setErrores([...errs]);
    }
    if (montado.current) { setErrores([...errs]); setSubida(null); }
  }

  function alElegir(e) {
    const archivos = e.target.files;
    subir(archivos).finally(() => { if (input.current) input.current.value = ""; });
  }

  // Soltar archivos en cualquier parte del área: si no se atajara, el navegador abriría la imagen y se perdería la pantalla.
  const esArchivo = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
  function sobreArea(e) {
    if (!esArchivo(e)) return;
    e.preventDefault();
    setSoltando(puedeSubir && !bloqueado);
  }
  function soltarArea(e) {
    if (!esArchivo(e)) return;
    e.preventDefault();
    setSoltando(false);
    subir(e.dataTransfer.files);
  }

  async function aplicar(accion, base, optimista) {
    const previo = d;
    setOcupado(true); setError("");
    if (optimista) setD(optimista);
    try {
      const r = await accion();
      if (montado.current) setD(r);
    } catch (e) {
      if (montado.current) { setD(previo); setError(texto(e, base)); }
    } finally {
      if (montado.current) setOcupado(false);
    }
  }

  function ordenar(ids) {
    const porId = new Map(fotos.map((f) => [f.id, f]));
    return aplicar(
      () => ordenarFotos(productId, { ...destinoDe(tab), ids }),
      "No se pudo guardar el orden.",
      conFotos(d, tab, ids.map((id) => porId.get(id))),
    );
  }
  function arrastrarHasta(destinoId) {
    const ids = fotos.map((f) => f.id);
    const desde = ids.indexOf(arrastrada);
    const hasta = ids.indexOf(destinoId);
    setArrastrada(null); setEncima(null);
    if (desde < 0 || hasta < 0 || desde === hasta) return;
    ids.splice(hasta, 0, ids.splice(desde, 1)[0]);
    ordenar(ids);
  }
  function correr(i, paso) {
    const ids = fotos.map((f) => f.id);
    ids.splice(i + paso, 0, ids.splice(i, 1)[0]);
    ordenar(ids);
  }

  function mover(foto, valor) {
    if (!valor) return;
    const cambios = valor === "general" ? { tipo: "general" } : { tipo: "color", color: valor.slice(2) };
    aplicar(() => cambiarFoto(productId, foto.id, cambios), "No se pudo mover la foto.");
  }
  function borrar(foto) {
    if (!window.confirm("¿Borrar esta foto? No se puede deshacer.")) return;
    aplicar(() => borrarFoto(productId, foto.id), "No se pudo borrar la foto.");
  }

  const destinos = [
    { clave: "general", rotulo: `Generales (${d.generales.length}/${d.topes.generales})`, lleno: d.generales.length >= d.topes.generales },
    ...d.colores.map((c) => ({ clave: `c:${c.color}`, rotulo: `${c.color} (${c.fotos.length}/${d.topes.porColor})`, lleno: c.fotos.length >= d.topes.porColor })),
  ].filter((x) => x.clave !== tab);

  return (
    <Card className="mb-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-display text-sm font-semibold text-ink-950">{titulo}</p>
        <p className="text-xs text-ink-500">Usadas en el negocio: {d.usadasNegocio} de {d.topes.negocio}</p>
      </div>

      {!esStocker && (
        <p className="mt-2 rounded-md bg-paper-100 px-3 py-2 text-xs text-ink-700">
          Las fotos de este negocio se cargan en la tienda. Para cargarlas acá, cambiá la fuente en Mercado Libre → Publicar → parámetros.
        </p>
      )}
      {esStocker && !d.almacen.listo && (
        <p className="mt-2 rounded-md bg-paper-100 px-3 py-2 text-xs text-brass-600">
          {d.almacen.motivo || "Las fotos todavía no están habilitadas en este servidor."}
        </p>
      )}

      <div className="mt-3">
        <GrupoFiltro>
          <OpcionFiltro activa={tab === "general"} onClick={() => setTab("general")}>
            {etiqueta("Generales", d.generales.length, d.topes.generales)}
          </OpcionFiltro>
          {d.colores.map((c) => (
            <OpcionFiltro key={c.color} activa={tab === `c:${c.color}`} onClick={() => setTab(`c:${c.color}`)}>
              {etiqueta(c.color, c.fotos.length, d.topes.porColor)}
            </OpcionFiltro>
          ))}
          {d.otras.length > 0 && (
            <OpcionFiltro activa={tab === "otras"} onClick={() => setTab("otras")}>Otras ({d.otras.length})</OpcionFiltro>
          )}
        </GrupoFiltro>
      </div>

      {tab === "otras" && (
        <p className="mt-2 text-xs text-ink-600">
          Son fotos de colores que ya no tienen variantes. No se usan en Mercado Libre: movelas a otro color o borralas.
        </p>
      )}

      <div
        className={`mt-3 rounded-md border border-dashed p-3 ${soltando ? "border-brass-500 bg-brass-100/40" : "border-line"}`}
        onDragOver={sobreArea}
        onDragLeave={() => setSoltando(false)}
        onDrop={soltarArea}
      >
        {fotos.length === 0 ? (
          <p className="py-4 text-center text-xs text-ink-500">
            {puedeSubir ? "Todavía no hay fotos acá. Arrastrá archivos hasta acá o usá el botón." : "No hay fotos acá."}
          </p>
        ) : (
          <ul className="grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6">
            {fotos.map((f, i) => (
              <li
                key={f.id}
                draggable={puedeOrdenar}
                onDragStart={(e) => { setArrastrada(f.id); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", String(f.id)); }}
                onDragEnd={() => { setArrastrada(null); setEncima(null); }}
                onDragOver={(e) => { if (arrastrada !== null && puedeOrdenar) { e.preventDefault(); e.stopPropagation(); setEncima(f.id); } }}
                onDrop={(e) => { if (arrastrada !== null && puedeOrdenar) { e.preventDefault(); e.stopPropagation(); arrastrarHasta(f.id); } }}
                className={`rounded-md border bg-paper-50 p-1.5 ${encima === f.id && arrastrada !== f.id ? "border-brass-500" : "border-line"} ${arrastrada === f.id ? "opacity-40" : ""} ${puedeOrdenar ? "cursor-grab" : ""}`}
              >
                <img src={f.url400} alt={f.alt || ""} loading="lazy" draggable={false} className="aspect-square w-full rounded object-cover" />
                {puedeEditar && (
                  <div className="mt-1.5 space-y-1">
                    <div className="flex items-center justify-between">
                      {puedeOrdenar ? (
                        <span className="flex gap-0.5">
                          <button type="button" className="rounded p-0.5 text-ink-600 hover:bg-paper-200 disabled:opacity-30" disabled={i === 0} onClick={() => correr(i, -1)} aria-label="Mover antes"><ChevronLeft size={14} /></button>
                          <button type="button" className="rounded p-0.5 text-ink-600 hover:bg-paper-200 disabled:opacity-30" disabled={i === fotos.length - 1} onClick={() => correr(i, 1)} aria-label="Mover después"><ChevronRight size={14} /></button>
                        </span>
                      ) : <span />}
                      <button type="button" className="rounded p-0.5 text-brick-500 hover:bg-brick-50 disabled:opacity-30" disabled={bloqueado} onClick={() => borrar(f)} aria-label="Borrar foto"><Trash2 size={14} /></button>
                    </div>
                    {esStocker && (
                      <select className="input !px-1.5 !py-1 text-[11px]" value="" disabled={bloqueado} onChange={(e) => mover(f, e.target.value)} aria-label="Mover a">
                        <option value="">Mover a…</option>
                        {destinos.map((x) => <option key={x.clave} value={x.clave} disabled={x.lleno}>{x.rotulo}{x.lleno ? " · lleno" : ""}</option>)}
                      </select>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {puedeSubir && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <input ref={input} type="file" multiple className="hidden" accept="image/jpeg,image/png,image/webp" onChange={alElegir} />
          <button type="button" className="btn-ghost" disabled={bloqueado || cupo === 0} onClick={() => input.current?.click()}>
            {subida ? <Loader2 size={15} className="animate-spin" /> : <Upload size={15} />}
            {subida ? `Subiendo ${Math.min(subida.hechas + 1, subida.total)} de ${subida.total}…` : "Subir fotos"}
          </button>
          <span className="text-xs text-ink-500">
            {cupo === 0 ? "Se llegó al tope: borrá una para subir otra." : `Entran ${cupo} más. JPG, PNG o WebP, hasta 10 MB, mínimo 500 × 500 px.`}
          </span>
        </div>
      )}
      {ocupado && <p className="mt-2 flex items-center gap-1.5 text-xs text-ink-500"><Loader2 size={12} className="animate-spin" /> Guardando…</p>}
      {error && <p className="mt-2 text-xs text-brick-500">{error}</p>}
      {errores.length > 0 && (
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-brick-500">
          {errores.map((m, i) => <li key={i} className="break-words">{m}</li>)}
        </ul>
      )}
    </Card>
  );
}
