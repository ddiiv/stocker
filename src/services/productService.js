import { http } from "../lib/http";

/*
 * `evento` elige de qué catálogo se trae.
 *
 * Son dos mundos que no se mezclan: los productos del local llevan stock y
 * variantes; los de evento no llevan stock y tienen una sola variante. El
 * servidor ya los separaba —devolvía sólo los normales salvo que se le pidiera
 * lo contrario— pero la pantalla no tenía cómo pedir los otros, así que el
 * catálogo de evento no se veía desde Stock en ningún lado.
 *
 * Se pide de a una página de grupos: el servidor pagina por SKU agrupador
 * (porGrupo), así un grupo con varios productos padre no queda partido.
 */
export async function fetchProductGroupsPagina({ search = "", evento = false, categoria = "", genero = "", tela = "", page = 1, limit = 50 } = {}) {
  const params = { porGrupo: 1, page, limit };
  if (search) params.search = search;
  if (categoria) params.categoria = categoria;
  if (genero) params.genero = genero;
  // "sin" = los que todavía no tienen tela cargada.
  if (tela) params.tela = tela;
  if (evento) params.feria = 1;
  const { data } = await http.get("/products", { params });
  return { groups: groupBySkuAgrupador(data.data || []), total: data.total || 0, totalPages: data.totalPages || 0 };
}

// shortcut: sólo la primera página (100 grupos, el tope del servidor); sirve para búsquedas puntuales.
export async function fetchProductGroups(filtros = {}) {
  return (await fetchProductGroupsPagina({ ...filtros, limit: 100 })).groups;
}

export async function getProductGroup(skuAgrupador) {
  const { data } = await http.get("/products", { params: { search: skuAgrupador, limit: 100 } });
  const variants = (data.data || []).filter((p) => p.skuAgrupador === skuAgrupador);
  if (!variants.length) return null;
  const groups = groupBySkuAgrupador(variants);
  return groups[0] || null;
}

/*
 * Un precio propio se distingue del heredado por no ser nulo, no por ser mayor
 * a cero: una variante de muestra puede valer 0 y eso es una decisión.
 */
const heredado = (propio, delPadre) =>
  Number(propio !== null && propio !== undefined && propio !== "" ? propio : delPadre) || 0;

function groupBySkuAgrupador(products) {
  const map = new Map();
  for (const p of products) {
    const key = p.skuAgrupador || p.sku;
    if (!map.has(key)) {
      map.set(key, {
        skuAgrupador: key,
        // Para el producto que todavía no tiene variantes: sin esto no hay de dónde sacar su id.
        productId: p.id,
        pausado: Boolean(p.pausado),
        title: p.titulo,
        modelo: p.modelo,
        // La descripción viaja porque el formulario de edición la precarga: sin
        // ella el campo arrancaría vacío y guardar borraría la que había.
        descripcion: p.descripcion,
        categoria: p.categoria,
        genero: p.genero,
        tela: p.tela || null,
        variants: [],
      });
    }
    const group = map.get(key);
    // Flatten variantes from ProductVariants (nested)
    // la asociación se llama productVariants en el backend (variantes es el campo JSON del padre)
    const vars = p.productVariants || [];
    vars.forEach((v) => group.variants.push({
      id: v.id, productId: p.id,
      sku: v.sku,
      codigoBarras: v.codigoBarras || null,
      talle: v.variante2Valor || v.variante1Valor,
      color: v.variante1Valor,
      variante1Nombre: v.variante1Nombre, variante1Valor: v.variante1Valor,
      variante2Nombre: v.variante2Nombre, variante2Valor: v.variante2Valor,
      stock: v.stock, stockMinimo: v.stockMinimo,
      // Con qué plataforma online está sincronizada, si con alguna. Lo escribe
      // la sincronización de Mercado Libre; nulo es "no está publicada".
      sincronizadoCon: v.sincronizadoCon || null,
      sincronizadoEn: v.sincronizadoEn || null,
      // Las cuentas de ML donde está pausada desde Stocker, con el mismo formato que sincronizadoCon.
      pausadoEnMl: v.pausadoEnMl || null,
      pausado: Boolean(v.pausado),
      // Por el producto entero: un grupo puede juntar varios productos y pausarse uno solo.
      productoPausado: Boolean(p.pausado),
      /*
       * El precio de la variante si lo tiene; si no, el del producto.
       *
       * Nulo significa "hereda", no "cero": la mayoría de las variantes
       * comparte el precio del padre y tiene que seguir el cambio cuando ese
       * precio se toca. Sólo las que llevan un número propio se apartan.
       */
      costo:           heredado(v.costo, p.costo),
      precio:          heredado(v.precioMinorista, p.precioMinorista),
      precioMayorista: heredado(v.precioMayorista, p.precioMayorista),
      // Los valores crudos, para que la edición sepa cuál es propio y cuál no.
      precioPropio: {
        costo: v.costo, precioMinorista: v.precioMinorista, precioMayorista: v.precioMayorista,
      },
      // Y los del padre, para poder mostrar de qué se está apartando.
      precioPadre: {
        costo: Number(p.costo), precioMinorista: Number(p.precioMinorista), precioMayorista: Number(p.precioMayorista),
      },
    }));
  }
  return Array.from(map.values()).map((g) => {
    const stockTotal = g.variants.reduce((s, v) => s + v.stock, 0);
    const precios = g.variants.map((v) => v.precio).filter(Boolean);
    return {
      ...g,
      // Con varios productos en el grupo está pausado sólo si lo están todos los que tienen variantes, no si lo está el primero.
      pausado: g.variants.length ? g.variants.every((v) => v.productoPausado) : g.pausado,
      stockTotal,
      precioDesde: precios.length ? Math.min(...precios) : 0,
      precioHasta: precios.length ? Math.max(...precios) : 0,
      colores: [...new Set(g.variants.map((v) => v.color).filter(Boolean))],
      talles:  [...new Set(g.variants.map((v) => v.talle).filter(Boolean))],
      /*
       * Cuántas variantes están publicadas online, de cuántas hay.
       *
       * Se cuenta y no se resume en un sí o un no porque el caso normal es el
       * intermedio: se publican algunos talles y otros no. Un cartel que dijera
       * sólo "sincronizado" taparía justo eso.
       */
      sincronizadas: g.variants.filter((v) => v.sincronizadoCon).length,
    };
  });
}

export async function adjustVariantStock(variantId, payload) {
  const { data } = await http.patch(`/products/variants/${variantId}/stock`, payload);
  return data;
}

export async function createVariant(productId, payload) {
  const { data } = await http.post(`/products/${productId}/variants`, payload);
  return data;
}

export async function updateVariant(variantId, payload) {
  const { data } = await http.put(`/products/variants/${variantId}`, payload);
  return data;
}

export async function createProduct(payload) {
  const { data } = await http.post("/products", payload);
  return data;
}

export async function updateProduct(id, payload) {
  const { data } = await http.put(`/products/${id}`, payload);
  return data;
}

export async function pausarProductos(productIds, pausado) {
  const { data } = await http.put("/products/pausa", { productIds, pausado });
  return data;
}

export async function pausarVariantes(variantIds, pausado) {
  const { data } = await http.put("/products/variants/pausa", { variantIds, pausado });
  return data;
}

/** Precios de varias variantes de una (hasta 500): items = [{ variantId, precioMinorista?, precioMayorista? }], null = vuelve a heredar. */
export async function preciosMasivo(items) {
  const { data } = await http.post("/products/precios-masivo", { items });
  return data;
}

/** Mismo stock mínimo y/o margen de ML a varias variantes (hasta 500): cambios = { stockMinimo?, margenMl? }. */
export async function editarVariantesMasivo(variantIds, cambios) {
  const { data } = await http.put("/products/variants/masivo", { variantIds, ...cambios });
  return data;
}

/** Baja de varias variantes (el back las hace de una; con muchas publicaciones revisar Mercado Libre tarda). */
export async function eliminarVariantes(variantIds) {
  const { data } = await http.post("/products/variants/eliminar", { variantIds }, { timeout: 120000 });
  return data;
}

export async function pausarVariante(id, pausado) {
  const { data } = await http.put(`/products/variants/${id}/pausa`, { pausado });
  return data;
}

export async function deleteVariant(variantId) {
  // Con muchas publicaciones, revisar Mercado Libre tarda más que un pedido común.
  const { data } = await http.delete(`/products/variants/${variantId}`, { timeout: 120000 });
  return data;
}

export async function deleteProduct(id) {
  const { data } = await http.delete(`/products/${id}`);
  return data;
}

export function getStockFor() { return { costo: 0, precio: 0, stock: 0, stockMinimo: 5 }; }

async function descargarXlsx(ruta, nombre) {
  const { data } = await http.get(ruta, { responseType: "blob" });
  const url = window.URL.createObjectURL(new Blob([data]));
  const a = document.createElement("a");
  a.href = url;
  a.download = nombre;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(url);
}

export const exportProductsExcel = () => descargarXlsx("/products/export", "productos.xlsx");

/** Una fila por producto padre, con sus variantes y precios: para mandar, no para reimportar. */
export const exportCatalogoExcel = () => descargarXlsx("/products/catalogo", "catalogo-productos.xlsx");

export async function importProductsExcel(file) {
  const formData = new FormData();
  formData.append("file", file);
  const { data } = await http.post("/products/import", formData, {
    headers: { "Content-Type": "multipart/form-data" },
  });
  return data;
}

/** Identifica un producto por el código que devuelve el lector de barras. */
/** Muchas prendas en un pedido (por id de variante). Devuelve un Map id → fila, con el mismo formato que scanProduct. */
export async function scanLote(ids, locationId = null) {
  const { data } = await http.post("/products/scan/lote", { ids, locationId: locationId || null }, { timeout: 60000 });
  return new Map((data.data || []).map((p) => [p.id, p]));
}

export async function scanProduct(codigo, locationId = null) {
  const { data } = await http.get(`/products/scan/${encodeURIComponent(codigo)}`, {
    // Con local, la respuesta trae además el stock en ese local: es el que
    // decide si la venta se puede hacer o hay que pasarla a cotización.
    params: locationId ? { locationId } : undefined,
  });
  return data;
}

/**
 * Modifica el stock de un producto escaneado.
 * @param {string} codigo  Lo que devolvió el lector
 * @param {"agregar"|"quitar"|"fijar"} modo
 * @param {number} cantidad
 */
export async function scanAdjustStock({ codigo, modo = "agregar", cantidad = 1, motivo }) {
  const { data } = await http.post("/products/scan/stock", { codigo, modo, cantidad, motivo });
  return data;
}

/*
 * Libro de movimientos de stock del negocio.
 *
 * Los parámetros vacíos no se mandan: un `tipo=` suelto en la URL es ruido en
 * los logs del servidor y hace que dos consultas idénticas se vean distintas.
 */
export async function fetchStockMovements(filtros = {}) {
  const params = {};
  for (const [k, v] of Object.entries(filtros)) {
    if (v !== "" && v !== null && v !== undefined) params[k] = v;
  }
  const { data } = await http.get("/stock/movimientos", { params });
  return data;
}

/*
 * Qué va en las barras de las etiquetas, para todo el negocio:
 * "ean13" | "numero12" | "sku" | "propio".
 */
export async function fetchAjustesEtiquetas() {
  const { data } = await http.get("/products/etiquetas/ajustes");
  return data;
}

export async function guardarAjustesEtiquetas(tipo) {
  const { data } = await http.put("/products/etiquetas/ajustes", { tipo });
  return data;
}

/*
 * PDF de etiquetas.
 *
 * Llega como blob y se descarga en el navegador. Los errores del backend vienen
 * en JSON aunque el pedido esperaba un PDF —por ejemplo cuando un SKU no entra
 * legible en la etiqueta—, así que hay que leer el blob para poder mostrarlos:
 * sin esto el usuario vería "error" y nunca sabría cuál es el SKU problemático.
 */
export async function generarEtiquetas(items) {
  try {
    const { data } = await http.post("/products/etiquetas", { items }, { responseType: "blob" });
    return data;
  } catch (e) {
    const cuerpo = e.response?.data;
    if (cuerpo instanceof Blob && cuerpo.type.includes("json")) {
      const texto = await cuerpo.text();
      try {
        const json = JSON.parse(texto);
        const err = new Error(json.message || "No se pudieron generar las etiquetas.");
        err.codigos = json.codigos;
        throw err;
      } catch (parseo) {
        if (parseo instanceof Error && parseo.message !== "Unexpected end of JSON input") throw parseo;
      }
    }
    throw e;
  }
}

/*
 * Stock desglosado por local, con el total.
 *
 * Una sola llamada devuelve las tres cosas —cuánto en cada local, dónde está
 * cada cosa y el total— porque separarlas obligaría a sumar del lado del
 * navegador y a que dos pantallas puedan discrepar.
 */
export async function fetchStockPorLocal(filtros = {}) {
  const params = {};
  for (const [k, v] of Object.entries(filtros)) {
    if (v !== "" && v !== null && v !== undefined && v !== false) params[k] = v;
  }
  const { data } = await http.get("/stock/por-local", { params });
  return data;
}

export async function transferirStock(payload) {
  const { data } = await http.post("/stock/transferir", payload);
  return data;
}

/*
 * Los dos niveles de la vista por local: primero productos, después variantes.
 *
 * Separados porque un catálogo de 20 productos con 20 variantes son 400 filas,
 * y la pregunta "¿qué tengo en Belgrano?" no se responde recorriendo 400 filas.
 */
export async function fetchProductosPorLocal({ locationId, q } = {}) {
  const params = {};
  if (locationId) params.locationId = locationId;
  if (q) params.q = q;
  const { data } = await http.get("/stock/por-local/productos", { params });
  return data;
}

export async function fetchVariantesPorLocal(productId) {
  const { data } = await http.get(`/stock/por-local/producto/${productId}`);
  return data;
}

/*
 * Ajuste de stock de varias variantes en un solo pedido.
 *
 * Es lo que hace posible cargar un remito sin esperar una llamada por línea.
 * El backend lo aplica todo junto o nada: no puede quedar medio remito cargado.
 */
export async function ajusteMasivoStock({ locationId, motivo, items }) {
  const { data } = await http.post("/stock/ajuste-masivo", { locationId, motivo, items });
  return data;
}

/** Lo que entró en un día, por variante. Para etiquetar mercadería recibida. */
export async function fetchIngresosDelDia({ fecha, locationId } = {}) {
  const params = {};
  if (fecha) params.fecha = fecha;
  if (locationId) params.locationId = locationId;
  const { data } = await http.get("/stock/ingresos", { params });
  return data;
}

/*
 * Alta de variantes por combinatoria, tomando los valores de la tabla maestra.
 *
 * Sin `confirmar` el servidor devuelve el plan —qué se crearía y qué se omite
 * por existir ya—, y con `confirmar` lo ejecuta. Es el mismo cálculo en los dos
 * casos a propósito: la vista previa tiene que ser lo que se graba, no una
 * cuenta parecida hecha en el navegador.
 */
export async function variantesMasivo(productId, payload) {
  const { data } = await http.post(`/products/${productId}/variants/masivo`, payload);
  return data;
}

/** Sube (o baja) el precio minorista por porcentaje. `aplicar:false` sólo muestra cómo quedaría. */
export async function preciosPorPorcentaje(payload) {
  const { data } = await http.post("/products/precios-porcentaje", payload);
  return data;
}

/** Historial de cambios de precio: una fila por operación (masivo, manual, Excel, variantes). */
export async function fetchPreciosHistorial({ pagina = 1, limite = 20, productoId = "", origen = "" } = {}) {
  const params = { pagina, limite };
  if (productoId) params.productoId = productoId;
  if (origen) params.origen = origen;
  const { data } = await http.get("/products/precios-historial", { params });
  return data;
}

export async function fetchPreciosHistorialDetalle(id) {
  const { data } = await http.get(`/products/precios-historial/${id}`);
  return data;
}

/** Variantes del negocio que coinciden con un SKU, nombre, color o talle (hasta 25). */
export async function buscarVariantes(q) {
  const { data } = await http.get("/products/buscar-variantes", { params: { q } });
  return data.data || [];
}
