import { Fragment, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { TrendingUp, History, Search, Boxes, RefreshCw, Plus, Download, Upload, Trash2, Store, ChevronRight, ChevronDown, ChevronsUpDown, ChevronsDownUp } from "lucide-react";
import { fetchProductGroupsPagina, createProduct, deleteProduct, exportProductsExcel, exportCatalogoExcel, importProductsExcel } from "../services/productService";
import { fetchVariantTypes } from "../services/variantTypeService";
import { formatCurrency } from "../utils/formatters";
import { ordenarVariantes } from "../utils/ordenVariantes";
import EanDeVariante from "../components/products/EanDeVariante";
import { PageHeader, EmptyState } from "../components/ui/Layout";
import Modal from "../components/ui/Modal";
import AumentarPreciosModal from "../components/products/AumentarPreciosModal";
import BarraAccionesStock from "../components/products/BarraAccionesStock";
import { useAuth } from "../context/AuthContext";
import { canEdit, canView } from "../utils/permissions";
import { useForm, Controller } from "react-hook-form";
import StockTabs from "../components/stock/StockTabs";
import SelectDeLista from "../components/products/SelectDeLista";
import { fetchListasProducto } from "../services/variantTypeService";
import SelectDeTela from "../components/products/SelectDeTela";
import { fetchTelas } from "../services/telaService";
import { suggestSku } from "../services/skuService";
import { resumenFotos, fotosDeGrupo } from "../services/fotoService";
import { getMlCuentas, pausarMl, cuentasDeMarca } from "../services/mercadolibreService";
import { productosCompletos } from "../utils/accionesMasivas";

const POR_PAGINA = 50;

export default function StockPage() {
  const { user } = useAuth();
  const [preciosOpen, setPreciosOpen] = useState(false);
  const [aviso, setAviso] = useState("");
  const [search, setSearch] = useState("");
  const [groups, setGroups] = useState([]);
  // Fotos cargadas en Stocker por productId padre: { cantidad, miniatura }. Se pide una vez por página.
  const [fotosPorProducto, setFotosPorProducto] = useState({});
  const pedidoFotos = useRef(0);
  // La página que se ve y cuántos grupos hay en total con este filtro.
  const [page, setPage] = useState(1);
  const [paginacion, setPaginacion] = useState({ total: 0, totalPages: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [newProductOpen, setNewProductOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportandoCatalogo, setExportandoCatalogo] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState(null);
  const [importError, setImportError] = useState("");
  const fileInputRef = useRef(null);
  /*
   * De qué catálogo se está mirando.
   *
   * Son dos mundos distintos y no se mezclan: los productos del local llevan
   * stock, variantes y reposición; los de evento no llevan stock y tienen una
   * sola variante. Mostrarlos juntos daría una tabla donde la mitad de las
   * filas tiene la columna de stock vacía sin que se entienda por qué.
   *
   * Antes el catálogo de evento no se veía desde acá en ningún lado: existía
   * sólo en su propia pantalla.
   */
  const [catalogo, setCatalogo] = useState("locales");
  const esEvento = catalogo === "evento";
  // Los productos con las variantes a la vista, por SKU agrupador.
  const [abiertos, setAbiertos] = useState(() => new Set());
  const todosAbiertos = groups.length > 0 && groups.every((g) => abiertos.has(g.skuAgrupador));
  const alternarTodos = () => setAbiertos(todosAbiertos ? new Set() : new Set(groups.map((g) => g.skuAgrupador)));
  const alternar = (sku) => setAbiertos((prev) => { const n = new Set(prev); if (!n.delete(sku)) n.add(sku); return n; });
  // Filtros por categoría y género, con las listas de Variantes y categorías.
  const [filtros, setFiltros] = useState({ categoria: "", genero: "", tela: "" });
  const [listas, setListas] = useState({ categorias: [], generos: [] });
  const [telas, setTelas] = useState([]);
  useEffect(() => { fetchListasProducto().then(setListas).catch(() => {}); fetchTelas({ todas: true }).then(setTelas).catch(() => {}); }, []);
  // Las cuentas de ML, para ponerle nombre a cada marca "publicado en". Sin permiso o si falla, los chips quedan sin nombre.
  const [cuentasMl, setCuentasMl] = useState(null);
  const [pausando, setPausando] = useState(false);
  useEffect(() => {
    if (canView(user, "integraciones")) getMlCuentas().then((r) => setCuentasMl(r.cuentas)).catch(() => {});
  }, [user]);

  // Variantes marcadas (ids) para las acciones masivas. Sin evento: tiene su propia pantalla.
  const [seleccion, setSeleccion] = useState(() => new Set());
  const puedeSeleccionar = canEdit(user, "stock") && !esEvento;
  useEffect(() => { setSeleccion(new Set()); }, [search, catalogo, filtros, page]);
  // Se trabaja siempre con lo marcado QUE SE VE: lo que ya no está en la página no se puede tocar por error.
  const deLaPagina = groups.flatMap((g) => g.variants);
  const seleccionadas = deLaPagina.filter((v) => seleccion.has(v.id));
  function marcar(variantes, poner) {
    setSeleccion((prev) => {
      const n = new Set(prev);
      for (const v of variantes) { if (poner) n.add(v.id); else n.delete(v.id); }
      return n;
    });
  }
  const completos = productosCompletos(groups, (id) => seleccion.has(id));
  // Quien scrollea es el <main> del layout, no la ventana: sin esto el aviso o el error de una acción queda fuera de la vista.
  const arriba = () => document.querySelector("main")?.scrollTo({ top: 0, behavior: "smooth" });
  const marcadasDe = (variantes) => variantes.filter((v) => seleccion.has(v.id)).length;

  // Lo que se está mirando AHORA: la pausa tarda y, al volver, hay que recargar con la búsqueda y la página de ese momento, no las del clic.
  const vista = useRef({});
  vista.current = { search, catalogo, filtros, page };

  // Pausar o reanudar en UNA cuenta de ML: el servidor deja la cantidad en 0 (persistente) o la repone en la próxima sincronización.
  async function pausarEn(cuentaId, nombre, variantes, pausar) {
    setPausando(true); setError(""); setAviso("");
    try {
      const r = await pausarMl(cuentaId, variantes.map((v) => v.id), pausar);
      const dicho = [...new Set([...(r.avisos || []), ...(r.omitidas || []).map((o) => o.motivo)])];
      setAviso(`${nombre}: ${r.cambiadas.length} variante(s) ${pausar ? "pausada(s)" : "reanudada(s)"}.${dicho.length ? ` ${dicho.join(" ")}` : ""}`);
      arriba();
      const ahora = vista.current;
      await load(ahora.search, ahora.catalogo, ahora.filtros, ahora.page);
    } catch (e) {
      setError(e.response?.data?.message || "No se pudo cambiar la pausa en Mercado Libre.");
    } finally {
      setPausando(false);
    }
  }
  const chipsMl = (variantes) => (
    <ChipsMl variantes={variantes} cuentas={cuentasMl} puedeEditar={canEdit(user, "integraciones")} ocupado={pausando} onPausar={pausarEn} />
  );

  // Termina una acción masiva: las tandas ya hechas cuentan, así que se recarga también si se cortó (con la vista de ahora).
  function recargar() {
    const ahora = vista.current;
    return load(ahora.search, ahora.catalogo, ahora.filtros, ahora.page);
  }
  function accionHecha(mensaje) {
    setSeleccion(new Set()); setAviso(mensaje);
    arriba();
    recargar();
  }
  function accionCortada(mensaje) {
    recargar();
    setAviso("");
    setError(mensaje); // después de recargar: `load` limpia el error al empezar
    arriba();
  }

  function filtrar(cambio) {
    const nuevos = { ...filtros, ...cambio };
    setFiltros(nuevos);
    load(search, catalogo, nuevos);
  }

  /*
   * Buscar, filtrar o cambiar de catálogo vuelve a la página 1 (el `p` por
   * defecto). Sólo las recargas después de editar algo piden la página actual.
   */
  async function load(term = "", cual = catalogo, f = filtros, p = 1) {
    setLoading(true);
    setError("");
    try {
      const r = await fetchProductGroupsPagina({ search: term, evento: cual === "evento", ...f, page: p, limit: POR_PAGINA });
      // Si se borró lo último de la última página, se muestra la anterior y no un "no hay productos".
      if (!r.groups.length && p > 1) return await load(term, cual, f, p - 1);
      setGroups(r.groups);
      // Aparte y sin bloquear: si falla, la lista se ve igual sin miniaturas.
      const pedido = ++pedidoFotos.current;
      const ids = [...new Set(r.groups.flatMap((g) => [g.productId, ...g.variants.map((v) => v.productId)]).filter(Boolean))];
      resumenFotos(ids)
        .then((x) => { if (pedido === pedidoFotos.current) setFotosPorProducto(x); })
        .catch(() => { if (pedido === pedidoFotos.current) setFotosPorProducto({}); });
      setPage(p);
      setPaginacion({ total: r.total, totalPages: r.totalPages });
    } catch (e) {
      setError(e.response?.data?.message || "Error al cargar productos");
    } finally {
      setLoading(false);
    }
  }

  /*
   * Una sola carga, no dos.
   *
   * Antes había dos efectos: uno que cargaba al montar y otro con debounce
   * atado a `search`. El segundo también dispara al montar —con la búsqueda
   * vacía— así que cada visita a la pantalla pedía la misma lista dos veces.
   *
   * Acá el debounce se saltea en la primera vuelta: al entrar la lista tiene
   * que aparecer ya, y esperar 300 ms para mostrar algo que no depende de lo
   * que el usuario escriba es tiempo regalado. De la segunda en adelante sí
   * espera, que es para lo que estaba: no pedirle al servidor una consulta por
   * cada tecla.
   */
  const yaCargo = useRef(false);
  useEffect(() => {
    if (!yaCargo.current) {
      yaCargo.current = true;
      load(search);
      return undefined;
    }
    const t = setTimeout(() => load(search), 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  /* Cambiar de catálogo recarga en el momento: no es lo que se escribe, es
     una decisión tomada, y esperar 300 ms se siente como que no respondió. */
  function cambiarCatalogo(cual) {
    if (cual === catalogo) return;
    setCatalogo(cual);
    load(search, cual);
  }

  async function handleExport() {
    setExporting(true);
    try {
      await exportProductsExcel();
    } catch (e) {
      setError(e.response?.data?.message || "Error al exportar productos");
    } finally {
      setExporting(false);
    }
  }

  async function handleCatalogo() {
    setExportandoCatalogo(true);
    try {
      await exportCatalogoExcel();
    } catch (e) {
      setError(e.response?.data?.message || "Error al descargar el catálogo");
    } finally {
      setExportandoCatalogo(false);
    }
  }

  function handleImportClick() {
    fileInputRef.current?.click();
  }

  async function handleDeleteGroup(g) {
    if (!confirm(`¿Eliminar el producto "${g.title}" y todas sus variantes? Esta acción no se puede deshacer.`)) return;
    try {
      // Un grupo puede tener varios productos padre; los eliminamos todos
      const rs = await Promise.all([...new Set(g.variants.map((v) => v.productId))].map((id) => deleteProduct(id)));
      const avisos = [...new Set(rs.flatMap((r) => r?.avisos || []))];
      await load(search, catalogo, filtros, page);
      if (avisos.length) alert(avisos.join("\n"));
    } catch (err) {
      alert(err.response?.data?.message || "Error al eliminar el producto");
    }
  }

  async function handleImportFile(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setImporting(true);
    setImportError("");
    setImportResult(null);
    try {
      const summary = await importProductsExcel(file);
      setImportResult(summary);
      await load(search);
    } catch (err) {
      setImportError(err.response?.data?.message || "Error al importar el archivo");
    } finally {
      setImporting(false);
    }
  }

  return (
    <div>
      <PageHeader
        title="Stock"
        subtitle="Productos agrupados por SKU agrupador. Hacé click en uno para ver y editar sus variantes."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef} type="file" accept=".xlsx" className="hidden"
              onChange={handleImportFile}
              /* El tope se dice ANTES de elegir el archivo, no después de
                 subirlo: armar una planilla de cinco mil filas y enterarse al
                 rechazarla es tirar el trabajo de una tarde. */
              title="Máximo 5.000 filas por archivo (una fila = un producto con su variante)"
            />
            <button className="btn-ghost" onClick={handleImportClick} disabled={importing}>
              <Upload size={15} /> {importing ? "Importando…" : "Importar Excel"}
            </button>
            <button className="btn-ghost" onClick={handleExport} disabled={exporting}>
              <Download size={15} /> {exporting ? "Exportando…" : "Exportar Excel"}
            </button>
            <button
              className="btn-ghost" onClick={handleCatalogo} disabled={exportandoCatalogo}
              title="Una fila por producto con sus variantes, precios y descripción. Es para compartir: no sirve para reimportar."
            >
              <Download size={15} /> {exportandoCatalogo ? "Descargando…" : "Catálogo"}
            </button>
            <Link to="/stock/precios-historial" className="btn-ghost"><History size={15} /> Historial de precios</Link>
            {canEdit(user, "stock") && (
              <button className="btn-ghost" onClick={() => setPreciosOpen(true)}>
                <TrendingUp size={15} /> Cambiar precios en masa
              </button>
            )}
            <button className="btn-accent" onClick={() => setNewProductOpen(true)}>
              <Plus size={15} /> Nuevo producto
            </button>
          </div>
        }
      />

      <StockTabs />

      {error && <p className="mb-4 rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{error}</p>}
      {aviso && <p role="status" className="mb-4 max-h-60 overflow-y-auto whitespace-pre-line break-words rounded-md bg-paper-200 px-3 py-2 text-sm text-ink-900">{aviso}</p>}
      {importError && <p className="mb-4 rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{importError}</p>}
      {importResult && (
        <div className="mb-4 rounded-md border border-line bg-paper-100 px-3 py-2 text-sm text-ink-700">
          <p>
            Importación completa: {importResult.productsCreated} productos creados, {importResult.productsUpdated} actualizados,{" "}
            {importResult.variantsCreated} variantes creadas, {importResult.variantsUpdated} actualizadas.
          </p>
          {importResult.errors?.length > 0 && (
            <ul className="mt-2 list-inside list-disc text-brick-500">
              {importResult.errors.map((msg, i) => <li key={i}>{msg}</li>)}
            </ul>
          )}
        </div>
      )}

      {/*
        * Los dos catálogos, separados.
        *
        * Va arriba del buscador porque decide sobre QUÉ se busca: buscar una
        * remera en el catálogo equivocado y no encontrarla es lo que hace
        * pensar que el producto no está cargado.
        */}
      <div className="mb-4 inline-grid grid-cols-2 gap-1 rounded-lg bg-paper-200 p-1">
        {[
          { v: "locales", texto: "Locales de venta" },
          { v: "evento",  texto: "Evento" },
        ].map((op) => (
          <button
            key={op.v}
            type="button"
            onClick={() => cambiarCatalogo(op.v)}
            className={`rounded px-4 py-1.5 text-sm font-medium transition-colors ${
              catalogo === op.v ? "bg-paper-100 text-ink-950 shadow-sm" : "text-ink-600 hover:text-ink-900"
            }`}
          >
            {op.texto}
          </button>
        ))}
      </div>
      <p className="mb-4 text-xs text-ink-500">
        {esEvento
          ? "Productos que se venden en los locales de evento: no llevan stock, sólo queda registrado qué se vendió."
          : "Productos con stock, que se venden en los locales y el canal online."}
      </p>

      <div className="mb-5 flex flex-wrap items-center gap-3">
        <div className="relative min-w-[14rem] flex-1 max-w-md">
          <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-400" />
          <input className="input pl-9" placeholder="Buscar por título, SKU, código, categoría, género o tela…" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <select className="input w-auto" aria-label="Filtrar por categoría" value={filtros.categoria} onChange={(e) => filtrar({ categoria: e.target.value })}>
          <option value="">Todas las categorías</option>
          {listas.categorias.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select className="input w-auto" aria-label="Filtrar por género" value={filtros.genero} onChange={(e) => filtrar({ genero: e.target.value })}>
          <option value="">Todos los géneros</option>
          {listas.generos.map((g) => <option key={g} value={g}>{g}</option>)}
        </select>
        {/* Frizado y rústico son productos distintos con stock distinto: se filtran por tela. */}
        <select className="input w-auto" aria-label="Filtrar por tela" value={filtros.tela} onChange={(e) => filtrar({ tela: e.target.value })}>
          <option value="">Todas las telas</option>
          {telas.map((t) => <option key={t.id} value={t.nombre}>{t.nombre}</option>)}
          <option value="sin">Sin tela cargada</option>
        </select>
        <button className="btn-ghost" onClick={() => load(search, catalogo, filtros, page)}>
          <RefreshCw size={15} /> Actualizar
        </button>
        {!esEvento && groups.length > 0 && (
          <button className="btn-ghost whitespace-nowrap" onClick={alternarTodos} title={todosAbiertos ? "Ocultar las variantes de todos los productos" : "Ver las variantes de todos los productos"}>
            {todosAbiertos ? <ChevronsDownUp size={15} /> : <ChevronsUpDown size={15} />}
            {todosAbiertos ? "Plegar todo" : "Desplegar todo"}
          </button>
        )}
      </div>

      {loading ? (
        <div className="card p-0">{Array.from({ length: 6 }).map((_, i) => <div key={i} className="h-16 animate-pulse border-b border-line last:border-0" />)}</div>
      ) : groups.length === 0 ? (
        <EmptyState
          icon={Boxes}
          title="No se encontraron productos"
          description={
            search
              ? `Sin resultados para "${search}" en ${esEvento ? "el catálogo de evento" : "los locales de venta"}.`
              : esEvento
                ? "Todavía no hay productos de evento. Se cargan desde la sección Evento."
                : "Todavía no cargaste productos."
          }
        />
      ) : (
        /* La tabla scrollea de costado en pantallas chicas. Con
           `overflow-hidden` sus últimas columnas quedaban cortadas y sin forma
           de alcanzarlas: 615 px de tabla dentro de 341 de pantalla. El `min-w`
           evita que las columnas se compriman hasta volverse ilegibles. */
        <div className="card overflow-x-auto p-0">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="border-b border-line bg-paper-100 text-left text-xs uppercase tracking-wide text-ink-600">
                <th className="px-4 py-3 font-medium">
                  <div className="flex items-center gap-2">
                    {puedeSeleccionar && (
                      <Casilla
                        label="Seleccionar todas las variantes de la página"
                        marcadas={marcadasDe(deLaPagina)} total={deLaPagina.length}
                        onChange={(poner) => marcar(deLaPagina, poner)}
                      />
                    )}
                    Producto
                  </div>
                </th>
                <th className="px-4 py-3 font-medium">Categoría</th>
                {/* Un producto de evento tiene UNA variante por definición y
                    no lleva stock: esas dos columnas serían "1 (0 colores, 0
                    talles)" y "0 un." en todas las filas — ruido que además
                    hace pensar que falta cargar algo. */}
                {!esEvento && <th className="px-4 py-3 font-medium">Variantes</th>}
                <th className="px-4 py-3 font-medium">Precio desde</th>
                {!esEvento && <th className="px-4 py-3 font-medium">Stock total</th>}
                <th className="px-4 py-3 font-medium" />
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <Fragment key={g.skuAgrupador}>
                <tr className="border-b border-line last:border-0 hover:bg-paper-100/70">
                  <td className="px-4 py-3">
                    <div className="flex items-start gap-2">
                    {puedeSeleccionar && (
                      <span className="mt-1">
                        <Casilla
                          label={`Seleccionar todas las variantes de ${g.title}`}
                          marcadas={marcadasDe(g.variants)} total={g.variants.length}
                          onChange={(poner) => marcar(g.variants, poner)}
                        />
                      </span>
                    )}
                    {!esEvento && (
                      <button
                        type="button"
                        className="mt-0.5 rounded p-0.5 text-ink-400 hover:bg-paper-200 hover:text-ink-900"
                        aria-expanded={abiertos.has(g.skuAgrupador)}
                        title={abiertos.has(g.skuAgrupador) ? "Ocultar las variantes" : "Ver las variantes, con su SKU y su código de barras"}
                        onClick={() => alternar(g.skuAgrupador)}
                      >
                        {abiertos.has(g.skuAgrupador) ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      </button>
                    )}
                    {(() => {
                      const { total, miniatura } = fotosDeGrupo(g, fotosPorProducto);
                      if (!total) return null;
                      return (
                        <span className="relative mt-0.5 shrink-0" title={`${total} foto${total === 1 ? "" : "s"} cargada${total === 1 ? "" : "s"} en Stocker`}>
                          {miniatura
                            ? <img src={miniatura} alt="" loading="lazy" className="h-10 w-10 rounded object-cover" />
                            : <span className="block h-10 w-10 rounded bg-paper-200" />}
                          <span className="absolute -right-1 -top-1 rounded-full bg-ink-950 px-1 text-[10px] font-medium leading-4 text-paper-50">{total}</span>
                        </span>
                      );
                    })()}
                    <div>
                    <p className="font-medium text-ink-900">{g.title}</p>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="tag-chip">{g.skuAgrupador}</span>
                      {g.pausado
                        ? <span className="tag-chip" title="Pausado a mano: sale con 0 en todos los canales">Pausado</span>
                        : g.variants.some((v) => v.pausado || v.productoPausado) && <span className="tag-chip" title="Variantes pausadas a mano: salen con 0 en todos los canales">{g.variants.filter((v) => v.pausado || v.productoPausado).length} pausada{g.variants.filter((v) => v.pausado || v.productoPausado).length === 1 ? "" : "s"}</span>}
                      {g.tela && <span className="rounded-full bg-paper-200 px-2 py-0.5 text-[11px] font-medium text-ink-800" title="Tela">{g.tela}</span>}
                      {/*
                        * Si está publicado en Mercado Libre, en qué cuenta y hasta dónde.
                        *
                        * Sin esto la única forma de saberlo era abrir Mercado
                        * Libre y buscar el SKU a mano. Y lo que más importa no
                        * es el sí ni el no, sino el "algunas": un producto con
                        * cuatro talles publicados de seis se ve igual de bien
                        * en la publicación y sin embargo hay dos que nadie
                        * puede comprar. El chip también pausa o reanuda.
                        */}
                      {!esEvento && chipsMl(g.variants)}
                    </div>
                    </div>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-ink-700">{g.categoria} · {g.genero}</td>
                  {!esEvento && (
                    <td className="px-4 py-3 text-ink-700">{g.variants.length} ({g.colores.length} colores, {g.talles.length} talles)</td>
                  )}
                  <td className="px-4 py-3 text-ink-900">{formatCurrency(g.precioDesde)}</td>
                  {!esEvento && (
                  <td className="px-4 py-3">
                    <span className={`badge ${g.stockTotal === 0 ? "badge-out" : g.stockTotal <= 10 ? "badge-low" : "badge-ok"}`}>
                      {g.stockTotal} un.
                    </span>
                  </td>
                  )}
                  <td className="px-4 py-3 text-right">
                    <div className="flex justify-end gap-1">
                      <Link to={`/stock/${g.skuAgrupador}`} className="btn-ghost px-3 py-1.5 text-xs">Ver / editar</Link>
                      <button className="btn-ghost px-2 py-1.5 text-brick-500" title="Eliminar producto" onClick={() => handleDeleteGroup(g)}><Trash2 size={14} /></button>
                    </div>
                  </td>
                </tr>
                {!esEvento && abiertos.has(g.skuAgrupador) && (
                  <tr className="border-b border-line bg-paper-50 last:border-0">
                    <td colSpan={6} className="px-4 py-3">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="text-left text-xs uppercase tracking-wide text-ink-500">
                            <th className="py-1 pl-6 pr-3 font-medium">Variante</th>
                            <th className="px-3 py-1 font-medium">SKU y código de barras</th>
                            <th className="px-3 py-1 font-medium">Mercado Libre</th>
                            <th className="px-3 py-1 text-right font-medium">Stock</th>
                          </tr>
                        </thead>
                        <tbody>
                          {ordenarVariantes(g.variants, "talle").map((v) => (
                            <tr key={v.id} className="border-t border-line">
                              <td className="whitespace-nowrap py-2 pl-6 pr-3 text-ink-800">
                                {puedeSeleccionar && (
                                  <input
                                    type="checkbox" className="mr-2 align-middle" aria-label={`Seleccionar ${v.sku}`}
                                    checked={seleccion.has(v.id)} onChange={(e) => marcar([v], e.target.checked)}
                                  />
                                )}
                                {[v.variante1Valor, v.variante2Valor].filter(Boolean).join(" · ") || <span className="text-ink-400">—</span>}
                              </td>
                              <td className="whitespace-nowrap px-3 py-2">
                                <span className="tag-chip">{v.sku}</span>
                                {(v.pausado || v.productoPausado) && (
                                  <span className="tag-chip ml-1.5" title={v.pausado ? "Pausada a mano: sale con 0 en todos los canales" : "Su producto está pausado entero: sale con 0 en todos los canales"}>Pausada</span>
                                )}
                                <EanDeVariante id={v.id} codigoBarras={v.codigoBarras} />
                              </td>
                              <td className="px-3 py-2">
                                <div className="flex flex-wrap gap-1.5">{(v.sincronizadoCon || v.pausadoEnMl) ? chipsMl([v]) : <span className="text-ink-400">—</span>}</div>
                              </td>
                              <td className="px-3 py-2 text-right">
                                <span className={`badge ${v.stock === 0 ? "badge-out" : v.stock <= v.stockMinimo ? "badge-low" : "badge-ok"}`}>{v.stock} un.</span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </td>
                  </tr>
                )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && puedeSeleccionar && seleccionadas.length > 0 && (
        <BarraAccionesStock
          variantes={seleccionadas}
          completos={completos}
          puedeCuentas={canEdit(user, "integraciones") && cuentasMl?.length >= 2}
          onLimpiar={() => setSeleccion(new Set())}
          onHecho={accionHecha}
          onError={accionCortada}
        />
      )}

      {/* Antes la lista se cortaba en 100 productos sin avisar. */}
      {!loading && groups.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm">
          <p className="text-ink-600">
            Mostrando {groups.length} de {paginacion.total} productos
            {paginacion.totalPages > 1 && ` · página ${page} de ${paginacion.totalPages}`}
          </p>
          {paginacion.totalPages > 1 && (
            <div className="flex gap-2">
              <button className="btn-ghost" disabled={page <= 1} onClick={() => load(search, catalogo, filtros, page - 1)}>Anterior</button>
              <button className="btn-ghost" disabled={page >= paginacion.totalPages} onClick={() => load(search, catalogo, filtros, page + 1)}>Siguiente</button>
            </div>
          )}
        </div>
      )}

      <AumentarPreciosModal open={preciosOpen} onClose={() => setPreciosOpen(false)} onAplicado={(m) => { setAviso(m); load(search, catalogo, filtros, page); }} />
      <NewProductModal open={newProductOpen} onClose={() => setNewProductOpen(false)} onCreated={() => { setNewProductOpen(false); load(search); }} />
    </div>
  );
}

// Casilla de "marcar todas": parcial (indeterminate) si sólo hay algunas marcadas, y apagada si no hay nada para marcar.
function Casilla({ label, marcadas, total, onChange }) {
  return (
    <input
      type="checkbox" aria-label={label} disabled={total === 0}
      checked={total > 0 && marcadas === total}
      ref={(el) => { if (el) el.indeterminate = marcadas > 0 && marcadas < total; }}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}

/*
 * Las marcas "Mercado Libre" de un producto o de una variante, una por cuenta: dónde está publicado, cuánto de eso y qué
 * parte está pausada desde Stocker (cantidad 0 que la sincronización no pisa). Con permiso de editar integraciones es un
 * botón que pausa o reanuda todo lo que cubre (las `variantes` que le llegan).
 */
function ChipsMl({ variantes, cuentas, puedeEditar, ocupado, onPausar }) {
  const principalId = cuentas?.find((c) => c.principal)?.id ?? cuentas?.[0]?.id ?? 0;
  const porCuenta = new Map();
  const de = (id) => { if (!porCuenta.has(id)) porCuenta.set(id, { publicadas: new Set(), pausadas: new Set() }); return porCuenta.get(id); };
  // Una marca de una cuenta que ya no existe no se muestra: sería un chip clickeable que da 404.
  const existe = (id) => !cuentas || !id || cuentas.some((c) => c.id === id);
  for (const v of variantes) {
    for (const id of cuentasDeMarca(v.sincronizadoCon, principalId)) if (existe(id)) de(id).publicadas.add(v.id);
    for (const id of cuentasDeMarca(v.pausadoEnMl, principalId)) if (existe(id)) { de(id).publicadas.add(v.id); de(id).pausadas.add(v.id); }
  }
  if (!porCuenta.size) return null;
  const varias = cuentas?.length > 1;
  return [...porCuenta].map(([id, { publicadas, pausadas }]) => {
    const nombre = cuentas?.find((c) => c.id === id)?.nombre || "Mercado Libre";
    const todasPausadas = pausadas.size > 0 && pausadas.size === publicadas.size;
    const parcial = variantes.length > 1 && publicadas.size < variantes.length;
    // Sólo las que están en esa cuenta: pausar la publicación entera no marca variantes que ahí no se publican.
    const afectadas = variantes.filter((v) => publicadas.has(v.id));
    const reanuda = afectadas.every((v) => pausadas.has(v.id));
    const entera = variantes.length > 1 ? `la publicación entera (${variantes.length} variantes)` : "esta variante";
    const clases = `inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
      todasPausadas ? "bg-paper-200 text-ink-600" : parcial || pausadas.size ? "bg-brass-50 text-brass-700" : "bg-teal-50 text-teal-600"}`;
    const texto = (
      <>
        <Store size={11} />
        {varias ? `ML · ${nombre}` : "Mercado Libre"}
        {parcial && ` ${publicadas.size}/${variantes.length}`}
        {pausadas.size > 0 && ` · Pausada${pausadas.size < publicadas.size ? ` ${pausadas.size}/${publicadas.size}` : ""}`}
      </>
    );
    const titulo = `Publicado en Mercado Libre (${nombre}): ${publicadas.size} de ${variantes.length} variante(s)${pausadas.size ? `, ${pausadas.size} pausada(s) desde Stocker` : ""}.`;
    // id 0 = la principal sin saber cuál es (no cargaron las cuentas): no hay a quién mandarle la pausa.
    if (!puedeEditar || !id) return <span key={id} className={clases} title={titulo}>{texto}</span>;
    return (
      <button
        key={id} type="button" disabled={ocupado} className={`${clases} min-h-11 hover:opacity-80 disabled:opacity-50 sm:min-h-0`}
        title={`${titulo} Tocá para ${reanuda ? "reanudar" : "pausar"}.`}
        onClick={() => {
          const ok = reanuda
            ? confirm(`¿Reanudar ${entera} en ${nombre}? El stock se repone en la próxima sincronización.`)
            : confirm(`¿Pausar ${entera} en ${nombre}? Queda en 0 y la sincronización no la vuelve a activar hasta que la reanudes.`);
          if (ok) onPausar(id, nombre, afectadas, !reanuda);
        }}
      >
        {texto}
      </button>
    );
  });
}

function NewProductModal({ open, onClose, onCreated }) {
  const { register, handleSubmit, control, formState: { errors, isSubmitting, isSubmitted }, reset, watch, setValue, getValues } = useForm();
  // El agrupador sigue al SKU padre hasta que se escribe uno distinto; vaciarlo vuelve a seguirlo.
  const agrupadorPropio = useRef(false);
  // El SKU como lo escribió la persona, sin el código de tela: apretar el botón dos veces o cambiar de tela no apila códigos.
  const skuBase = useRef(null);
  const [serverError, setServerError] = useState("");
  const [variantTypes, setVariantTypes] = useState([]);
  const [dim1TypeId, setDim1TypeId] = useState("");
  const [dim1Selected, setDim1Selected] = useState([]);
  const [dim2TypeId, setDim2TypeId] = useState("");
  const [dim2Selected, setDim2Selected] = useState([]);

  useEffect(() => {
    if (open) {
      fetchVariantTypes().then(setVariantTypes).catch(() => setVariantTypes([]));
      setDim1TypeId(""); setDim1Selected([]); setDim2TypeId(""); setDim2Selected([]);
      setServerError("");
    }
  }, [open]);

  /*
   * Tope de las columnas de dinero: DECIMAL(12,2).
   *
   * Sin esto, un cero de más viaja a la base, desborda la columna y vuelve
   * como "Error interno del servidor" — que no le dice a nadie que el
   * problema era el precio.
   */
  const MAX_PRECIO = 9999999999.99;
  const reglaPrecio = (nombre, { obligatorio = false } = {}) => ({
    ...(obligatorio ? { required: "Obligatorio" } : {}),
    min: { value: 0, message: "No puede ser negativo" },
    max: { value: MAX_PRECIO, message: `Máximo ${MAX_PRECIO.toLocaleString("es-AR")} — ¿se coló un cero?` },
    ...(obligatorio ? { validate: (v) => Number(v) > 0 || "Poné el precio de venta" } : {}),
  });

  /*
   * Avisos, no bloqueos.
   *
   * Vender bajo el costo es una decisión válida —liquidación, saldo de
   * temporada— así que el sistema no puede impedirlo. Pero tampoco puede
   * dejarlo pasar en silencio: son dos números que se tipean seguidos y es
   * fácil invertirlos o comerse un dígito, y el error recién se nota cuando
   * el mes cierra con pérdida.
   */
  const costo = Number(watch("costo"));
  const minorista = Number(watch("precioMinorista"));
  const mayorista = Number(watch("precioMayorista"));
  const avisos = [];
  if (costo > 0 && minorista > 0 && minorista < costo) {
    avisos.push(`El precio minorista ($ ${minorista.toLocaleString("es-AR")}) es menor que el costo ($ ${costo.toLocaleString("es-AR")}): cada venta pierde $ ${(costo - minorista).toLocaleString("es-AR")}.`);
  }
  if (minorista > 0 && mayorista > 0 && mayorista > minorista) {
    avisos.push(`El precio mayorista ($ ${mayorista.toLocaleString("es-AR")}) es más caro que el minorista ($ ${minorista.toLocaleString("es-AR")}). ¿Están al revés?`);
  }

  const dim1Type = variantTypes.find((v) => String(v.id) === String(dim1TypeId));
  const dim2Type = variantTypes.find((v) => String(v.id) === String(dim2TypeId));
  const availableDim2 = variantTypes.filter((v) => String(v.id) !== String(dim1TypeId));

  function toggle(arrSet, val, setter) {
    setter(arrSet.includes(val) ? arrSet.filter((x) => x !== val) : [...arrSet, val]);
  }

  async function ponerCodigoDeTela() {
    try {
      skuBase.current = skuBase.current ?? getValues("sku");
      const r = await suggestSku({ agrupador: skuBase.current, valores: [], tela: getValues("tela") });
      setValue("sku", r.sku);
      if (!agrupadorPropio.current) setValue("skuAgrupador", r.sku);
    } catch (e) {
      setServerError(e.response?.data?.message || "No se pudo armar el SKU con la tela.");
    }
  }

  async function onSubmit(values) {
    setServerError("");
    const variantes = {};
    if (dim1Type && dim1Selected.length > 0) variantes[dim1Type.nombre] = dim1Selected;
    if (dim2Type && dim2Selected.length > 0) variantes[dim2Type.nombre] = dim2Selected;
    try {
      await createProduct({
        titulo: values.titulo, sku: values.sku, skuAgrupador: values.skuAgrupador,
        descripcion: values.descripcion, precioMinorista: Number(values.precioMinorista),
        precioMayorista: Number(values.precioMayorista), costo: Number(values.costo),
        categoria: values.categoria, genero: values.genero, modelo: values.modelo, tela: values.tela || null, variantes,
      });
      reset();
      agrupadorPropio.current = false;
      skuBase.current = null;
      onCreated();
    } catch (e) {
      setServerError(e.response?.data?.message || "Error al crear el producto");
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Nuevo producto" width="max-w-2xl">
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        {serverError && <p className="rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{serverError}</p>}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="label">Título *</label>
            <input className="input" maxLength={200} {...register("titulo", { required: "Obligatorio", minLength: { value: 2, message: "Mínimo 2 caracteres" } })} />
            {errors.titulo && <p className="field-error">{errors.titulo.message}</p>}
          </div>
          <div>
            <label className="label">SKU padre *</label>
            <input className="input font-mono uppercase" maxLength={80} {...register("sku", {
              required: "Obligatorio", pattern: { value: /^[A-Za-z0-9._-]+$/, message: "Solo letras, números, . _ -" },
              onChange: (e) => { skuBase.current = null; if (!agrupadorPropio.current) setValue("skuAgrupador", e.target.value, { shouldValidate: isSubmitted }); },
            })} />
            {errors.sku && <p className="field-error">{errors.sku.message}</p>}
          </div>
          <div>
            <label className="label">SKU agrupador *</label>
            <input className="input font-mono uppercase" maxLength={80} {...register("skuAgrupador", {
              required: "Obligatorio", pattern: { value: /^[A-Za-z0-9._-]+$/, message: "Solo letras, números, . _ -" },
              onChange: (e) => { agrupadorPropio.current = Boolean(e.target.value) && e.target.value !== getValues("sku"); },
            })} />
            {errors.skuAgrupador
              ? <p className="field-error">{errors.skuAgrupador.message}</p>
              : <p className="mt-1 text-xs text-ink-500">Igual al SKU padre, salvo que el modelo ya exista en otro producto.</p>}
          </div>
          <div><label className="label">Modelo</label><input className="input" maxLength={80} {...register("modelo")} /></div>
          <SelectDeLista label="Categoría" lista="categorias" {...register("categoria")} />
          <SelectDeLista label="Género" lista="generos" {...register("genero")} />
          <div>
            <Controller name="tela" control={control} defaultValue=""
              render={({ field }) => <SelectDeTela value={field.value} onChange={field.onChange} />} />
            {/* El SKU de un producto nuevo lleva el código de su tela; el servidor lo arma con la misma regla de Confección de SKU. */}
            {watch("tela") && watch("sku") && (
              <button type="button" className="mt-1 text-xs text-brass-700 underline" onClick={ponerCodigoDeTela}>
                Agregar el código de la tela al SKU
              </button>
            )}
          </div>
          <div>
            <label className="label">Costo</label>
            <input className="input" type="number" min="0" step="0.01" inputMode="decimal" {...register("costo", reglaPrecio("costo"))} />
            {errors.costo && <p className="field-error">{errors.costo.message}</p>}
          </div>
          <div>
            <label className="label">Precio minorista *</label>
            <input className="input" type="number" min="0" step="0.01" inputMode="decimal" {...register("precioMinorista", reglaPrecio("precio minorista", { obligatorio: true }))} />
            {errors.precioMinorista && <p className="field-error">{errors.precioMinorista.message}</p>}
          </div>
          <div>
            <label className="label">Precio mayorista (≥3 prendas)</label>
            <input className="input" type="number" min="0" step="0.01" inputMode="decimal" {...register("precioMayorista", reglaPrecio("precio mayorista"))} />
            {errors.precioMayorista && <p className="field-error">{errors.precioMayorista.message}</p>}
          </div>
        </div>
        {avisos.length > 0 && (
          <div className="rounded-md border border-brass-500/40 bg-brass-50 px-3 py-2">
            {avisos.map((a) => (
              <p key={a} className="text-xs text-brass-800">{a}</p>
            ))}
            <p className="mt-1 text-xs text-ink-600">Si es a propósito, seguí: no te lo va a impedir.</p>
          </div>
        )}

        <div><label className="label">Descripción</label><textarea className="input min-h-16" {...register("descripcion")} /></div>

        <div className="rounded-md border border-line bg-paper-50 p-4">
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-ink-600">Variantes del producto</p>
          {variantTypes.length === 0 ? (
            <p className="text-sm text-ink-600">
              Todavía no cargaste variantes maestras. <Link to="/stock/variantes" className="text-brass-600 hover:underline">Crear la primera →</Link>
            </p>
          ) : (
            <div className="space-y-4">
              <VariantPicker
                label="Variante 1 (opcional)"
                types={variantTypes}
                selectedTypeId={dim1TypeId}
                onSelectType={(id) => { setDim1TypeId(id); setDim1Selected([]); }}
                selectedValues={dim1Selected}
                onToggleValue={(val) => toggle(dim1Selected, val, setDim1Selected)}
                type={dim1Type}
              />
              {dim1Type && (
                <VariantPicker
                  label="Variante 2 (opcional)"
                  types={availableDim2}
                  selectedTypeId={dim2TypeId}
                  onSelectType={(id) => { setDim2TypeId(id); setDim2Selected([]); }}
                  selectedValues={dim2Selected}
                  onToggleValue={(val) => toggle(dim2Selected, val, setDim2Selected)}
                  type={dim2Type}
                />
              )}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="btn-ghost" onClick={onClose}>Cancelar</button>
          <button type="submit" className="btn-accent" disabled={isSubmitting}>{isSubmitting ? "Creando…" : "Crear producto"}</button>
        </div>
      </form>
    </Modal>
  );
}

function VariantPicker({ label, types, selectedTypeId, onSelectType, selectedValues, onToggleValue, type }) {
  return (
    <div>
      <label className="label">{label}</label>
      <select className="input mb-2" value={selectedTypeId} onChange={(e) => onSelectType(e.target.value)}>
        <option value="">— Sin variante —</option>
        {types.map((t) => <option key={t.id} value={t.id}>{t.nombre} ({t.valores.length} valores)</option>)}
      </select>
      {type && (
        <div>
          <p className="mb-1 text-xs text-ink-600">Elegí qué valores de <strong>{type.nombre}</strong> usar en este producto:</p>
          <div className="flex flex-wrap gap-2">
            {type.valores.map((v) => {
              const active = selectedValues.includes(v);
              return (
                <button
                  key={v}
                  type="button"
                  onClick={() => onToggleValue(v)}
                  className={`rounded-md border px-2 py-1 text-xs transition-colors ${
                    active
                      ? "border-brass-500 bg-brass-500 text-ink-950"
                      : "border-line bg-paper-50 text-ink-700 hover:bg-paper-200"
                  }`}
                >
                  {v}
                </button>
              );
            })}
          </div>
          {selectedValues.length === 0 && <p className="mt-1 text-xs text-ink-500">Ninguno seleccionado — no se van a generar variantes para esta dimensión.</p>}
        </div>
      )}
    </div>
  );
}
