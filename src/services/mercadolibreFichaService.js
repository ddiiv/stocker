/*
 * La ficha de Mercado Libre de un producto que NO es ropa (café, electrónica, hogar...).
 *
 * La ropa se publica copiando la ficha de una publicación modelo y con la guía de talles de isu. Para el
 * resto eso no sirve: copiar BRAND, MODEL o NET_WEIGHT de otro producto publica datos falsos. Acá el
 * producto se define por su CATEGORÍA de ML: GET /categories/{id}/attributes dice qué atributos pide, de
 * qué tipo son y cuáles son obligatorios; el valor de cada uno se pide una vez y se guarda por producto
 * (MercadoLibreFicha). Los ejes de las variantes (peso, formato, color...) se mapean a atributos de
 * variación de la categoría, y el GTIN sale del código de barras de cada variante.
 *
 * Mismo reparto que mercadolibreGuiasService: partes puras (resolverOtros, valorDeEje, gtinValido), las
 * llamadas a ML con `http` inyectable, y lo que toca la base.
 * Con la publicación en el medio (mercadolibrePublicarService requiere este archivo) lo de ella se pide tarde.
 */

const { MercadoLibreFicha, Product, ProductVariant } = require('../models');
const ml = require('./mercadolibreService');
const { NO_ES_FERIA } = require('../utils/feria');

const pub = () => require('./mercadolibrePublicarService');
const ML_API = 'https://api.mercadolibre.com';
const TTL_CATEGORIA_MS = 6 * 60 * 60 * 1000;

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
const error400 = (mensaje) => Object.assign(new Error(mensaje), { status: 400 });
const problema = (codigo, mensaje, campo) => (campo ? { codigo, mensaje, campo } : { codigo, mensaje });

// Lo propio de cada variante o lo que pone ML: nunca va en la ficha.
const NO_EN_FICHA = new Set(['SELLER_SKU', 'GTIN', 'SIZE', 'SIZE_GRID_ID', 'SIZE_GRID_ROW_ID', 'ITEM_CONDITION']);
const TERMINOS_GARANTIA = new Set(['WARRANTY_TYPE', 'WARRANTY_TIME']);
// Sin tipo de publicación elegido ni modelo: Clásica, sin cuotas, envío por Mercado Envíos.
const SIN_MODELO = { tipo: 'gold_special', tresCuotas: false, envio: { mode: 'me2', local_pick_up: null }, saleTerms: [] };

// ── Partes puras ──────────────────────────────────────────────────

const tagsDe = (a) => (Array.isArray(a.tags) ? Object.fromEntries(a.tags.map((t) => [t, true])) : a.tags || {});

/** Los atributos de la categoría tal como los usa la pantalla; sin los ocultos, de sólo lectura, fijos ni los que ML calcula. */
function normalizarAtributos(lista) {
  const { ATRIBUTO_DE_ML } = pub();
  const salida = [];
  for (const a of Array.isArray(lista) ? lista : []) {
    const t = tagsDe(a);
    if (!a?.id || (t.hidden && a.id !== 'EMPTY_GTIN_REASON') || t.read_only || t.fixed || ATRIBUTO_DE_ML.test(a.id) || (NO_EN_FICHA.has(a.id) && a.id !== 'GTIN')) continue;
    const motivo = ['required', 'catalog_required', 'new_required'].find((x) => t[x]) || (t.conditional_required ? 'condicional' : null);
    salida.push({
      id: a.id,
      nombre: a.name || a.id,
      tipo: a.value_type,
      obligatorio: Boolean(motivo && motivo !== 'condicional'),
      motivo,
      valores: (a.values || []).map((v) => ({ id: String(v.id), nombre: v.name })),
      unidades: (a.allowed_units || []).map((u) => ({ id: String(u.id), nombre: u.name })),
      unidadDefecto: a.default_unit || null,
      largoMax: a.value_max_length || null,
      variacion: Boolean(t.allow_variations || t.variation_attribute),
    });
  }
  return salida;
}

/** 'ropa' si la categoría pide guía de talles (SIZE_GRID_ID) o talle obligatorio; si no, 'otros'. Sobre la lista cruda de ML. */
function proponerTipo(lista) {
  const pide = (id) => (Array.isArray(lista) ? lista : []).find((a) => a.id === id);
  const talle = pide('SIZE');
  const t = talle ? tagsDe(talle) : {};
  return pide('SIZE_GRID_ID') || t.required || t.catalog_required || t.new_required ? 'ropa' : 'otros';
}

/** Código de barras: 8, 12, 13 o 14 dígitos con el verificador bien. Los de uso interno (EAN 20–29, UPC 02/04) son etiquetas propias, no GTIN. */
function gtinValido(codigo) {
  const c = String(codigo ?? '').trim();
  if (!/^\d+$/.test(c) || ![8, 12, 13, 14].includes(c.length)) return false;
  const dig = c.split('').map(Number);
  const cheque = dig.pop();
  const suma = dig.reverse().reduce((s, d, i) => s + d * (i % 2 === 0 ? 3 : 1), 0);
  if ((10 - (suma % 10)) % 10 !== cheque) return false;
  if (c.length === 13 && /^2\d/.test(c)) return false;
  if (c.length === 12 && /^0[24]/.test(c)) return false;
  return true;
}

/**
 * Un número escrito a la argentina → Number, o null. "1.500" es ambiguo (¿1,5 o 1500?) y publicado mal
 * sale 1000 veces menor: se rechaza y se pide sin separador de miles ("1500" o "1,5").
 */
function numeroAr(texto) {
  const t = String(texto ?? '').trim();
  if (/^-?[1-9]\d{0,2}(\.\d{3})+$/.test(t) || !/^-?\d+([.,]\d+)?$/.test(t)) return null;
  return Number(t.replace(',', '.'));
}
const SIN_MILES = ' (sin punto de miles: 1500 o 1,5)';

const ALIAS_UNIDAD = {
  gr: 'g', grs: 'g', gramo: 'g', gramos: 'g', kilo: 'kg', kilos: 'kg', kilogramo: 'kg', kilogramos: 'kg', kgs: 'kg',
  cc: 'ml', mililitro: 'ml', mililitros: 'ml', lt: 'l', lts: 'l', litro: 'l', litros: 'l',
};

/** "250g", "250 gr", "1,5 kg" → { value_name: '250 g' } con la unidad como la escribe ML; null si no sirve. */
function valorConUnidad(a, texto) {
  const m = /^(\d+(?:[.,]\d+)?)\s*([a-zA-Z]*)$/.exec(String(texto ?? '').trim());
  const n = m && numeroAr(m[1]);
  if (n == null) return null;
  const u0 = norm(m[2]) || norm(a.unidadDefecto);
  if (!u0) return null;
  const u = ALIAS_UNIDAD[u0] || u0;
  const unidad = a.unidades.find((x) => norm(x.id) === u || norm(x.nombre) === u);
  const nombre = unidad ? unidad.nombre : (a.unidades.length ? null : m[2]);
  return nombre ? { value_name: `${n} ${nombre}` } : null;
}

/** Un valor contra el atributo: { valor: { value_id?, value_name } } o { error }. */
function validarValor(a, entrada) {
  const v = entrada && typeof entrada === 'object' ? entrada : { value_name: entrada };
  const nombre = v.value_name != null ? String(v.value_name).trim() : '';
  const id = v.value_id != null ? String(v.value_id) : '';
  if (a.valores.length && ['list', 'boolean'].includes(a.tipo)) {
    const x = id ? a.valores.find((o) => o.id === id) : a.valores.find((o) => norm(o.nombre) === norm(nombre));
    return x ? { valor: { value_id: x.id, value_name: x.nombre } } : { error: `Elegí uno de los valores de la lista de «${a.nombre}».` };
  }
  if (a.tipo === 'number_unit') {
    const r = valorConUnidad(a, nombre);
    return r ? { valor: r } : { error: `«${a.nombre}» va con un número y su unidad${a.unidades.length ? ` (${a.unidades.map((u) => u.nombre).join(', ')})` : ''}, por ejemplo 250 ${a.unidadDefecto || a.unidades[0]?.nombre || 'g'}${SIN_MILES}.` };
  }
  if (a.tipo === 'number') {
    const n = numeroAr(nombre);
    return n != null ? { valor: { value_name: String(n) } } : { error: `«${a.nombre}» tiene que ser un número${SIN_MILES}.` };
  }
  if (!nombre) return { error: `Falta el valor de «${a.nombre}».` };
  if (a.largoMax && nombre.length > a.largoMax) return { error: `«${a.nombre}» admite hasta ${a.largoMax} caracteres.` };
  return { valor: { value_name: nombre } };
}

/** El valor de un eje de las variantes ("250gr") como atributo del ítem, o null si ML no lo aceptaría. */
function valorDeEje(valor, atributo) {
  const r = validarValor(atributo, valor);
  return r.valor ? { id: atributo.id, ...r.valor } : null;
}

/** Eje (nombre normalizado) → atributo de ML. El color va a COLOR; los demás, a un atributo de variación cuyo nombre se parezca ("Peso" → "Peso neto"). */
function proponerEjes(ejes, atributos) {
  const salida = {};
  for (const e of ejes) {
    let a;
    if (/color/.test(e)) a = atributos.find((x) => x.id === 'COLOR');
    else {
      const coincide = (x) => { const n = norm(x.nombre); return n && (n.includes(e) || e.includes(n)); };
      a = atributos.find((x) => x.variacion && coincide(x)) || atributos.find(coincide);
    }
    salida[e] = a?.id ?? null;
  }
  return salida;
}

/** Los ejes de una variante como [{ nombre, valor }], sin los vacíos. */
function ejesDeVariante(v) {
  return [[v.variante1Nombre, v.variante1Valor, 'Variante 1'], [v.variante2Nombre, v.variante2Valor, 'Variante 2']]
    .map(([nombre, valor, porDefecto]) => ({ nombre: String(nombre || '').trim() || porDefecto, valor: valor == null ? '' : String(valor).trim() }))
    .filter((e) => e.valor);
}

/*
 * Todo lo que hay que decidir de un producto 'otros', sin tocar nada de afuera.
 *
 *   ficha      { categoriaId, atributos, ejes, garantia } ya leída de la base (JSON parseado)
 *   categoria  leerCategoria(); { id, error } si no se pudo leer; null si no hay categoría
 *   d          los datos de Stocker del producto (variantes con ejes y codigoBarras)
 *   propio     la publicación que el producto ya tiene en ML (leerModelo), si tiene
 *
 * Devuelve los problemas de producto (todos bloquean), los campos a mostrar, los atributos comunes del
 * ítem y, por SKU, lo propio de cada variante (atributos de eje, GTIN, sufijo del family_name, problemas).
 */
function resolverOtros({ ficha, categoria, d, propio = null }) {
  const problemas = [];
  const avisos = [];
  const porVariante = new Map();
  const sin = () => ({ campos: [], problemas, avisos, ejes: [], atributos: [], porVariante });
  if (!categoria) { problemas.push(problema('SIN_CATEGORIA', 'Elegí la categoría de Mercado Libre de este producto.')); return sin(); }
  if (categoria.error) {
    problemas.push(problema('CATEGORIA_ILEGIBLE', `No se pudo leer la categoría ${categoria.id} de Mercado Libre (${categoria.error}): probá de nuevo en un rato.`));
    return sin();
  }
  if (categoria.tipoPropuesto === 'ropa') problemas.push(problema('CATEGORIA_DE_ROPA', `La categoría ${categoria.nombre} pide guía de talles: este producto es ropa.`));
  const cat = new Map(categoria.atributos.map((a) => [a.id, a]));
  const guardados = ficha.atributos || {};

  // Los ejes de las variantes → atributo de ML. Lo guardado en la ficha manda sobre lo propuesto.
  const nombres = new Map();
  for (const v of d.variantes) for (const e of v.ejes || []) if (!nombres.has(norm(e.nombre))) nombres.set(norm(e.nombre), e.nombre);
  const propuestos = proponerEjes([...nombres.keys()], categoria.atributos);
  const ejes = [...nombres].map(([clave, eje]) => {
    const id = ficha.ejes && clave in ficha.ejes ? ficha.ejes[clave] : propuestos[clave];
    const atributo = id ? cat.get(id) || null : null;
    // El color va a COLOR; los demás se agrupan sólo si la categoría deja variar por ese atributo.
    return { clave, eje, atributo, separadas: /color/.test(clave) ? !atributo : !atributo?.variacion };
  });
  const porAtributo = new Map();
  for (const e of ejes.filter((x) => x.atributo)) porAtributo.set(e.atributo.id, [...(porAtributo.get(e.atributo.id) || []), e.eje]);
  for (const [id, nombresEje] of porAtributo) {
    if (nombresEje.length > 1) problemas.push(problema('EJE_REPETIDO', `Los ejes ${nombresEje.map((n) => `«${n}»`).join(' y ')} apuntan al mismo atributo de Mercado Libre (${id}): elegí otro para uno de ellos.`, id));
  }
  for (const e of ejes.filter((x) => x.separadas)) avisos.push(`Mercado Libre no agrupa por «${e.eje}» en esta categoría: cada variante sale como publicación aparte.`);
  const cubiertos = new Set(ejes.filter((e) => e.atributo).map((e) => e.atributo.id));

  const motivoSinGtin = (() => {
    const a = cat.get('EMPTY_GTIN_REASON');
    return a && guardados.EMPTY_GTIN_REASON ? validarValor(a, guardados.EMPTY_GTIN_REASON).valor : null;
  })();
  const algunaSinGtin = d.variantes.some((v) => !gtinValido(v.codigoBarras));

  // Los atributos comunes: de la ficha; si no los tiene y el producto ya está publicado, de esa publicación (es el mismo producto).
  const campos = [];
  const atributos = [];
  for (const a of categoria.atributos) {
    if (cubiertos.has(a.id) || a.id === 'GTIN' || (a.id === 'EMPTY_GTIN_REASON' && !algunaSinGtin)) continue;
    let valor = guardados[a.id] || null;
    let origen = valor ? 'ficha' : null;
    if (!valor && propio) {
      const p = propio.atributos.find((x) => x.id === a.id);
      if (p) { valor = p.value_id ? { value_id: p.value_id, value_name: p.value_name } : { value_name: p.value_name }; origen = 'publicación'; }
    }
    let invalido = false;
    if (valor) {
      const r = validarValor(a, valor);
      if (r.valor) valor = r.valor;
      else { invalido = origen === 'ficha'; valor = null; origen = null; }
    }
    if (invalido) problemas.push(problema('ATRIBUTO_INVALIDO', `«${a.nombre}» tiene un valor que Mercado Libre ya no acepta: elegilo de nuevo.`, a.id));
    else if (!valor && a.obligatorio && a.id !== 'EMPTY_GTIN_REASON') problemas.push(problema('FALTA_ATRIBUTO', `Falta «${a.nombre}»: Mercado Libre lo pide en ${categoria.nombre}.`, a.id));
    // El motivo de "sin GTIN" va sólo en las variantes que no tienen código: no es un atributo común.
    if (valor && a.id !== 'EMPTY_GTIN_REASON') atributos.push({ id: a.id, ...valor });
    campos.push({
      id: a.id, nombre: a.nombre, tipo: a.tipo, obligatorio: a.obligatorio, motivo: a.motivo,
      ...(a.valores.length ? { valores: a.valores } : {}), ...(a.unidades.length ? { unidades: a.unidades, unidadDefecto: a.unidadDefecto } : {}),
      ...(a.largoMax ? { largoMax: a.largoMax } : {}), valor, origen,
    });
  }

  const gtinAttr = cat.get('GTIN');
  for (const v of d.variantes) {
    const pv = { color: v.colorReal ?? null, atributosEje: [], gtin: null, familyNameSufijo: '', problemas: [] };
    const sufijos = [];
    for (const e of ejes) {
      const crudo = (v.ejes || []).find((x) => norm(x.nombre) === e.clave)?.valor;
      if (crudo == null || crudo === '') {
        if (e.atributo?.obligatorio) pv.problemas.push(problema('FALTA_ATRIBUTO', `Falta «${e.atributo.nombre}»: Mercado Libre lo pide en ${categoria.nombre}.`, e.atributo.id));
        continue;
      }
      let valor = null;
      if (e.atributo) {
        valor = valorDeEje(crudo, e.atributo);
        // Un color que no figura en la lista de ML se manda tal cual, como siempre.
        if (!valor && /color/.test(e.clave)) valor = { id: e.atributo.id, value_name: String(crudo) };
        if (valor) pv.atributosEje.push(valor);
        else {
          const a = e.atributo;
          const ejemplo = a.valores.length && ['list', 'boolean'].includes(a.tipo) ? a.valores[0].nombre : a.tipo === 'number_unit' ? `250 ${a.unidadDefecto || a.unidades[0]?.nombre || ''}`.trim() : '250';
          pv.problemas.push(problema('EJE_VALOR_INVALIDO', `El ${e.eje.toLowerCase()} «${crudo}» no es un valor que acepte Mercado Libre (ej.: ${ejemplo}).`, a.id));
        }
      }
      if (e.separadas) sufijos.push(valor?.value_name ?? crudo);
    }
    pv.familyNameSufijo = sufijos.join(' ');
    pv.gtin = gtinValido(v.codigoBarras) ? String(v.codigoBarras).trim() : null;
    if (gtinAttr && pv.gtin) pv.atributosEje.push({ id: 'GTIN', value_name: pv.gtin });
    else if (gtinAttr && (gtinAttr.obligatorio || gtinAttr.motivo === 'condicional')) {
      // Con GTIN obligatorio a secas el motivo no alcanza; con el condicional sí.
      if (motivoSinGtin && !gtinAttr.obligatorio) pv.atributosEje.push({ id: 'EMPTY_GTIN_REASON', ...motivoSinGtin });
      else pv.problemas.push(problema('FALTA_GTIN', 'Falta el código de barras (GTIN/EAN) de esta variante: cargalo en el producto o elegí en la ficha por qué no tiene.', 'GTIN'));
    }
    porVariante.set(v.sku, pv);
  }
  return { campos, problemas, avisos, ejes: ejes.map((e) => ({ clave: e.clave, eje: e.eje, atributo: e.atributo?.id ?? null, separadas: e.separadas })), atributos, porVariante };
}

/*
 * La parte de un producto 'otros' que usa armarVista: el "modelo" sintético (de la categoría de la ficha;
 * la publicación modelo, si hay, sólo aporta tipo de publicación, cuotas, envío y garantía), el resultado
 * de resolverOtros y los datos de la categoría para la pantalla.
 */
function armarFichaOtros({ ficha, categoria, d, propio = null, elegido = null }) {
  const r = resolverOtros({ ficha, categoria, d, propio });
  if (propio && ficha.categoriaId && propio.categoriaId !== ficha.categoriaId) {
    r.avisos.push(`El producto ya está publicado en la categoría ${propio.categoriaId} y la ficha dice ${ficha.categoriaId}: las variantes que faltan salen en la de la publicación.`);
  }
  const base = propio || elegido || SIN_MODELO;
  const ok = categoria && !categoria.error;
  return {
    tipo: 'otros',
    r,
    categoria: ok ? { id: categoria.id, nombre: categoria.nombre, ruta: categoria.ruta } : null,
    tipoPropuesto: ok ? categoria.tipoPropuesto : null,
    modelo: {
      itemId: base.itemId ?? null, tipo: base.tipo, tresCuotas: base.tresCuotas, envio: base.envio,
      categoriaId: categoria?.id ?? ficha.categoriaId ?? null, atributos: r.atributos, atributoTela: null, dominio: null, genero: null,
      maxFotos: ok ? categoria.maxFotos : pub().TOPE_FOTOS_DEFECTO,
      // La garantía del modelo si la trae; si no, la de la ficha.
      saleTerms: base.saleTerms?.length ? base.saleTerms : ficha.garantia || [],
      sinModelo: base === SIN_MODELO,
    },
  };
}

// ── Mercado Libre ─────────────────────────────────────────────────

/** La categoría con sus atributos, en caché 6 horas (es dato público: la clave no lleva negocio). Un error no se guarda. */
function leerCategoria(categoriaId, headers, http = ml.httpML) {
  return pub().conCache(`categoria:${categoriaId}`, TTL_CATEGORIA_MS, async () => {
    const [{ data: cat }, { data: lista }] = await Promise.all([
      http.get(`${ML_API}/categories/${categoriaId}`, { headers }),
      http.get(`${ML_API}/categories/${categoriaId}/attributes`, { headers }),
    ]);
    const maxFotos = cat.max_pictures_per_item_var || cat.max_pictures_per_item || cat.settings?.max_pictures_per_item_var || cat.settings?.max_pictures_per_item;
    return {
      id: String(cat.id || categoriaId),
      nombre: cat.name || String(categoriaId),
      ruta: (cat.path_from_root || []).map((x) => x.name),
      maxFotos: Number(maxFotos) || pub().TOPE_FOTOS_DEFECTO,
      atributos: normalizarAtributos(lista),
      tipoPropuesto: proponerTipo(lista),
    };
  });
}

async function buscarCategorias(q, headers, http = ml.httpML) {
  const { data } = await http.get(`${ML_API}/sites/MLA/domain_discovery/search`, { params: { q, limit: 5 }, headers });
  return (Array.isArray(data) ? data : []).map((x) => ({ categoriaId: x.category_id, categoria: x.category_name, dominioId: x.domain_id, dominio: x.domain_name }));
}

// ── Con base de datos ─────────────────────────────────────────────

const json = (texto, porDefecto) => { try { return JSON.parse(texto) ?? porDefecto; } catch { return porDefecto; } };
const fichaPlana = (f) => (f
  ? { tipo: f.tipo, categoriaId: f.categoriaId || null, atributos: json(f.atributos, {}), ejes: json(f.ejes, {}), garantia: json(f.garantia, []) }
  : { tipo: 'ropa', categoriaId: null, atributos: {}, ejes: {}, garantia: [] });

/** Las fichas de estos productos, por skuAgrupador. Sin fila: ropa, como todo lo que ya existía. */
async function fichasDe(businessId, skus) {
  const filas = await MercadoLibreFicha.findAll({ where: { businessId, skuAgrupador: skus } });
  return new Map(filas.map((f) => [f.skuAgrupador, fichaPlana(f)]));
}

async function exigirProducto(businessId, skuAgrupador) {
  const p = await Product.findOne({ where: { businessId, skuAgrupador, activo: true, ...NO_ES_FERIA }, attributes: ['id'] });
  if (!p) throw Object.assign(new Error('No hay un producto activo con ese SKU en Stocker.'), { status: 404, detalles: { codigo: 'PRODUCTO_NO_ENCONTRADO' } });
}

async function obtenerFicha(businessId, skuAgrupador) {
  await exigirProducto(businessId, skuAgrupador);
  const f = await MercadoLibreFicha.findOne({ where: { businessId, skuAgrupador } });
  return { skuAgrupador, ...fichaPlana(f), guardada: Boolean(f) };
}

const headersDe = async (businessId, cuentaId = null) => {
  const cuenta = await pub().cuentaDe(businessId, cuentaId);
  return { Authorization: `Bearer ${await ml.tokenValido(cuenta)}` };
};

/** Un error de ML como error de Stocker: 404 si la categoría no existe, 502 si no se pudo hablar con ML.
 *  Un AxiosError ya trae `status` (el de ML): no es propio, y un 401 de ML no puede salir como 401 de Stocker (cierra la sesión). */
const errorDeML = (e) => (e.status && !e.isAxiosError ? e : Object.assign(new Error(pub().textoDeError(e)), { status: e.response?.status === 404 ? 404 : 502 }));

async function buscarCategoriasDe(businessId, q, { http, cuentaId = null } = {}) {
  const texto = String(q ?? '').trim();
  if (!texto || texto.length > 120) throw error400('Escribí qué vendés (hasta 120 caracteres) para buscar la categoría.');
  const headers = await headersDe(businessId, cuentaId);
  try { return await buscarCategorias(texto, headers, http); } catch (e) { throw errorDeML(e); }
}

async function categoriaDe(businessId, categoriaId, { http, cuentaId = null } = {}) {
  const id = String(categoriaId ?? '').trim().toUpperCase();
  if (!/^MLA\d+$/.test(id)) throw error400('La categoría es un id como MLA1234.');
  const headers = await headersDe(businessId, cuentaId);
  try {
    const c = await leerCategoria(id, headers, http);
    return { categoriaId: c.id, nombre: c.nombre, ruta: c.ruta, tipoPropuesto: c.tipoPropuesto, maxFotos: c.maxFotos, atributos: c.atributos };
  } catch (e) { throw errorDeML(e); }
}

const vacio = (e) => e == null || e === '' || (typeof e === 'object' && !String(e.value_name ?? '').trim() && !String(e.value_id ?? '').trim());
const fichaInvalida = (campos) => Object.assign(new Error('La ficha tiene valores que Mercado Libre no acepta: corregilos y guardá de nuevo.'), { status: 400, detalles: { codigo: 'FICHA_INVALIDA', campos } });

/*
 * Guarda el tipo y la ficha de un producto. Se guarda aunque falten obligatorios (la vista previa es la
 * que bloquea); lo que se rechaza es un valor que ML no aceptaría. Lo que el cuerpo no trae queda como estaba.
 * Cambiar de categoría descarta los atributos que la nueva no tiene y dice cuáles.
 */
async function guardarFicha(businessId, skuAgrupador, cuerpo, { http, cuentaId = null } = {}) {
  await exigirProducto(businessId, skuAgrupador);
  const c = cuerpo && typeof cuerpo === 'object' ? cuerpo : {};
  if (!['ropa', 'otros'].includes(c.tipo)) throw fichaInvalida({ tipo: 'El tipo es ropa u otros.' });
  const actual = await MercadoLibreFicha.findOne({ where: { businessId, skuAgrupador } });
  const previa = fichaPlana(actual);
  let datos;
  const descartados = [];
  let categoria = null;
  if (c.tipo === 'ropa') {
    datos = { tipo: 'ropa', categoriaId: null, atributos: null, ejes: null, garantia: null };
  } else {
    const categoriaId = String(c.categoriaId ?? '').trim().toUpperCase();
    if (!/^MLA\d+$/.test(categoriaId)) throw fichaInvalida({ categoriaId: 'Elegí la categoría de Mercado Libre (un id como MLA1234).' });
    try {
      categoria = await leerCategoria(categoriaId, await headersDe(businessId, cuentaId), http);
    } catch (e) {
      if (e.response?.status === 404) throw fichaInvalida({ categoriaId: 'Esa categoría no existe en Mercado Libre.' });
      throw errorDeML(e);
    }
    const cat = new Map(categoria.atributos.map((a) => [a.id, a]));
    const cambio = Boolean(previa.categoriaId) && previa.categoriaId !== categoriaId; // en la primera vez un atributo que no existe es un error, no algo que descartar
    const campos = {};
    const atributos = {};
    for (const [id, entrada] of Object.entries(c.atributos !== undefined ? c.atributos || {} : previa.atributos)) {
      if (NO_EN_FICHA.has(id)) { if (c.atributos !== undefined) campos[id] = 'Ese dato sale de cada variante, no se guarda en la ficha.'; continue; }
      const a = cat.get(id);
      if (!a) { if (cambio || c.atributos === undefined) descartados.push(id); else campos[id] = 'Esa categoría no tiene ese atributo.'; continue; }
      if (vacio(entrada)) continue; // se borra
      const r = validarValor(a, entrada);
      if (r.valor) atributos[id] = r.valor; else campos[id] = r.error;
    }
    const ejes = {};
    for (const [k, id] of Object.entries(c.ejes !== undefined ? c.ejes || {} : previa.ejes)) {
      if (id != null && !cat.has(id)) {
        if (cambio || c.ejes === undefined) continue; // la categoría nueva no lo tiene: vuelve a proponerse
        campos[`ejes.${k}`] = 'Esa categoría no tiene ese atributo.';
      } else ejes[norm(k)] = id ?? null;
    }
    const usados = new Map();
    for (const [k, id] of Object.entries(ejes)) {
      if (!id) continue;
      if (usados.has(id)) campos[`ejes.${k}`] = `El eje «${usados.get(id)}» ya usa ese atributo.`; else usados.set(id, k);
    }
    const garantia = [];
    for (const t of c.garantia !== undefined ? c.garantia || [] : previa.garantia) {
      const valor = String(t?.value_name ?? '').trim();
      if (!TERMINOS_GARANTIA.has(t?.id) || !valor || valor.length > 60) campos.garantia = 'La garantía es un tipo (WARRANTY_TYPE) y un tiempo (WARRANTY_TIME), de hasta 60 caracteres.';
      else garantia.push({ id: t.id, value_name: valor });
    }
    if (Object.keys(campos).length) throw fichaInvalida(campos);
    datos = { tipo: 'otros', categoriaId, atributos: JSON.stringify(atributos), ejes: JSON.stringify(ejes), garantia: JSON.stringify(garantia) };
  }
  if (actual) await actual.update(datos); else await MercadoLibreFicha.create({ businessId, skuAgrupador, ...datos });
  const guardada = await obtenerFicha(businessId, skuAgrupador);
  // Lo que todavía falta, con el mismo cálculo que la vista previa (los ejes cuentan: los cubre cada variante).
  let faltan = [];
  if (categoria) {
    const variantes = await ProductVariant.findAll({
      where: { activo: true },
      include: [{ model: Product, as: 'producto', required: true, attributes: [], where: { businessId, activo: true, skuAgrupador, ...NO_ES_FERIA } }],
    });
    const d = { variantes: variantes.map((v) => ({ sku: v.sku, ejes: ejesDeVariante(v), codigoBarras: v.codigoBarras })) };
    faltan = resolverOtros({ ficha: guardada, categoria, d }).problemas.filter((p) => p.campo).map((p) => ({ campo: p.campo, mensaje: p.mensaje }));
  }
  return { ...guardada, faltan, descartados };
}

module.exports = {
  SIN_MODELO, problema, norm,
  normalizarAtributos, proponerTipo, gtinValido, numeroAr, valorDeEje, validarValor, proponerEjes, ejesDeVariante, resolverOtros, armarFichaOtros,
  leerCategoria, buscarCategorias, fichasDe, obtenerFicha, guardarFicha, buscarCategoriasDe, categoriaDe,
};
