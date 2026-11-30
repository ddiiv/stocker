/*
 * La guía de talles NATIVA de Mercado Libre, armada desde la guía de isu.
 *
 * Regla del dueño: la guía que ve el comprador en ML muestra EXACTAMENTE lo que
 * la guía de isu del producto (la que la tienda dibuja como imagen). Las dos
 * salen de la misma fuente: `guiaTalles` de la API pública de la tienda.
 *
 * Las guías de ML no se editan (sólo el nombre y filas nuevas), así que la
 * identidad es un hash del contenido: mismo hash, se reusa la guía creada; otro
 * hash, se crea otra. Acá están las partes sin base de datos ni estado: el
 * mapeo de medidas, el armado de filas, la comparación y las llamadas a ML. La
 * orquestación (tabla, caché, problemas de la vista) está en
 * mercadolibrePublicarService.
 *
 * shortcut: el formato de `GET /domains/MLA-<DOMINIO>/technical_specs?section=grids`
 * no está confirmado (sin token da 403). `analizarEspecificaciones` es tolerante;
 * la ruta GET /mercadolibre/publicar/medidas devuelve lo que entendió (y el
 * crudo con ?crudo=1) para confirmarlo con la cuenta real.
 */

const crypto = require('crypto');

const ML_API = 'https://api.mercadolibre.com';
const UNIDAD = 'cm';

// Igual que isu (`normalizarTalle`): 2XL es XXL y XXXL es 3XL.
const ALIAS_TALLE = { '2XL': 'XXL', XXXL: '3XL' };
const normalizarTalle = (t) => {
  const n = String(t ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
  return ALIAS_TALLE[n] || n;
};

/*
 * Cómo se escribe el talle en la fila de la guía de ML. El SIZE de la publicación tiene que ser
 * idéntico al de su fila, y las publicaciones (y Stocker) dicen "2XL": la fila también, así
 * ninguna publicación activa tiene que cambiar de talle. isu guarda "XXL"; es el mismo talle.
 */
const talleMl = (t) => (normalizarTalle(t) === 'XXL' ? '2XL' : String(t));

// ── Medidas ───────────────────────────────────────────────────────

const sinTildes = (t) => String(t ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** "Ancho de pecho" → "ancho pecho": sin tildes, sin signos y sin "de", "la" ni "del". */
const normalizarMedida = (t) => sinTildes(t).replace(/[^a-z0-9ñ]+/g, ' ').split(' ').filter((w) => w && !['de', 'la', 'del'].includes(w)).join(' ');

/*
 * La clave para cruzar isu con ML. ML (respuesta real de technical_specs, 2026-11-30) dice
 * "Ancho de la cintura de la prenda", "Ancho del hombro de la prenda", "Largo de la manga de
 * la prenda"; isu, "Ancho de cintura", "Ancho de hombros", "Largo de manga". Sin "prenda" y
 * con "hombros" en singular quedan iguales ("ancho cintura", "ancho hombro", "largo manga").
 */
const claveMedida = (t) => normalizarMedida(t).split(' ').filter((w) => w !== 'prenda').map((w) => (w === 'hombros' ? 'hombro' : w)).join(' ');

// Nombres viejos de isu → la clave de ML. Los que ya coinciden no hacen falta.
const ALIAS_MEDIDA = {
  'largo total': 'largo',
  tiro: 'tiro delantero',
};
// Ambiguas o del cuerpo (contorno ≠ ancho): nunca se mapean, aunque ML tenga un atributo con ese nombre.
const medidaRechazada = (n) => /^(contorno|cont)\b/.test(n) || n === 'pecho' || n === 'cintura';

/** El nombre de un atributo de ML sin el sufijo de rango ("Ancho de pecho desde" → "ancho pecho"). */
const nombreBase = (nombre) => claveMedida(nombre).replace(/\b(desde|hasta|minimo|maximo|min|max)\b/g, ' ').replace(/\s+/g, ' ').trim();

/** La medida de ML que corresponde a la de isu, o null. `medidas`: Map id base → { id, nombre, desde, hasta }. */
function medidaDeMl(nombreIsu, medidas) {
  if (!normalizarMedida(nombreIsu) || medidaRechazada(normalizarMedida(nombreIsu))) return null;
  const n = claveMedida(nombreIsu);
  for (const candidato of [n, ALIAS_MEDIDA[n]].filter(Boolean)) {
    for (const m of medidas.values()) if (nombreBase(m.nombre) === candidato) return m;
  }
  return null;
}

// ── Lo que acepta un dominio ──────────────────────────────────────

const requerido = (tags) => /required/i.test(JSON.stringify(tags ?? ''));

/*
 * technical_specs → { medidas: Map id base → { id, nombre, desde, hasta },
 * talle: { id, values } | null, filaRequeridos: [attr], guiaRequeridos: [attr] }.
 *
 * Recorre el JSON buscando atributos (objetos con `id` y `value_type` o `tags`),
 * sin depender de dónde están. Las medidas son las `_FROM`/`_TO` dentro de un
 * nodo CLOTHING_MEASURE (si el JSON no marca ninguno, todas).
 */
function analizarEspecificaciones(crudo) {
  const atributos = [];
  const recorrer = (nodo, enPrenda) => {
    if (Array.isArray(nodo)) { nodo.forEach((x) => recorrer(x, enPrenda)); return; }
    if (!nodo || typeof nodo !== 'object') return;
    const marca = enPrenda || nodo.id === 'CLOTHING_MEASURE' || nodo.measure_type === 'CLOTHING_MEASURE';
    if (typeof nodo.id === 'string' && (nodo.value_type || nodo.tags)) {
      // La doc de ML marca las medidas de prenda con el tag CLOTHING_MEASURE.
      // Las del cuerpo (BODY_MEASURE: contornos, altura) nunca: la guía de isu es de medidas de la prenda.
      const tags = nodo.tags || [];
      atributos.push({ ...nodo, enPrenda: !tags.includes('BODY_MEASURE') && (marca || tags.includes('CLOTHING_MEASURE')) });
      return; // sus `values` no son atributos
    }
    for (const [k, v] of Object.entries(nodo)) recorrer(v, marca || k === 'CLOTHING_MEASURE');
  };
  recorrer(crudo, false);
  const deRango = atributos.filter((a) => /_(FROM|TO)$/.test(a.id));
  const medidasAttr = deRango.some((a) => a.enPrenda) ? deRango.filter((a) => a.enPrenda) : deRango;
  const medidas = new Map();
  for (const a of medidasAttr) {
    const base = a.id.replace(/_(FROM|TO)$/, '');
    const m = medidas.get(base) || { id: base, nombre: a.name || base, desde: null, hasta: null };
    if (a.id.endsWith('_FROM')) { m.desde = a.id; m.nombre = a.name || m.nombre; m.requerida = (a.tags || []).includes('required'); } else m.hasta = a.id;
    medidas.set(base, m);
  }
  const lista = (a) => ({ id: a.id, nombre: a.name || a.id, values: (a.values || []).map((v) => ({ id: String(v.id), name: v.name })) });
  const otros = atributos.filter((a) => !/_(FROM|TO)$/.test(a.id) && requerido(a.tags));
  return {
    medidas,
    talle: atributos.some((a) => a.id === 'SIZE') ? { id: 'SIZE' } : null,
    // El FILTRABLE_SIZE es una lista: se manda el id del valor, no el texto.
    // En la doc aparece como FILTRABLE_SIZE y como PANTS_TEST_FILTRABLE_SIZES.
    filaRequeridos: otros.filter((a) => /FILTRABLE_SIZES?$/.test(a.id)).map(lista),
    // Los de la guía (PARENT_PK: género, marca); los de fila que no son el talle filtrable no se piden acá.
    guiaRequeridos: otros.filter((a) => !/FILTRABLE_SIZES?$/.test(a.id) && a.id !== 'SIZE' && !['CHILD_PK', 'ITEM'].includes(a.hierarchy)).map(lista),
  };
}

const dominioSinSitio = (d) => String(d || '').replace(/^MLA-/i, '');

/*
 * La ficha de la guía depende de lo que va arriba (género y marca): con GET, ML sólo devuelve
 * esa parte, sin las medidas de las filas. Por eso va por POST con GENDER y BRAND de la
 * publicación modelo (doc "Consulta ficha técnica de la guía de talles"). Sin ellos, GET.
 */
function cuerpoEspecificaciones(atributos = []) {
  return {
    attributes: atributos.filter((a) => a.id === 'GENDER' || a.id === 'BRAND').map((a) => (a.value_id
      ? { id: a.id, value_id: String(a.value_id), value_name: a.value_name, values: [{ id: String(a.value_id), name: a.value_name }] }
      : { id: a.id, value_name: a.value_name, values: [{ name: a.value_name }] })),
  };
}

async function leerEspecificaciones(dominio, headers, http, atributos = []) {
  const url = `${ML_API}/domains/MLA-${dominio}/technical_specs`;
  const cuerpo = cuerpoEspecificaciones(atributos);
  const { data } = cuerpo.attributes.length
    ? await http.post(url, cuerpo, { headers, params: { section: 'grids' } })
    : await http.get(url, { headers, params: { section: 'grids' } });
  return { crudo: data, ...analizarEspecificaciones(data) };
}

// ── La guía de isu hecha guía de ML ───────────────────────────────

const problema = (codigo, mensaje) => ({ codigo, mensaje });
const numero = (n) => String(Number(n));
const valorCm = (n) => ({ name: `${numero(n)} ${UNIDAD}`, struct: { number: Number(n), unit: UNIDAD } });

/** El id del valor de una lista de ML que corresponde al talle (2XL ↔ XXL), o null. */
const valorDeLista = (attr, talle) => attr.values.find((v) => normalizarTalle(v.name) === talle) || null;

/*
 * guiaIsu: { nombre, medidas:[{nombre}], filas:[{ talle, valores:[[desde,hasta]|null] }] } (la de la API de la tienda).
 * Devuelve { problemas, hash, nombre, filas, esperado, nombresMedida, payload }:
 *   esperado[talle][idAtributo] = número, para comparar con la guía que lee ML;
 *   nombresMedida[idAtributo] = el nombre de isu, para decir cuál no coincide.
 */
function armarGuia({ guiaIsu, dominio, specs, modelo }) {
  const problemas = [];
  const mapeo = (guiaIsu.medidas || []).map((m) => ({ isu: m.nombre, ml: medidaDeMl(m.nombre, specs.medidas) }));
  // Las que ML no acepta en este dominio quedan sólo para isu y el catálogo de WhatsApp (regla del dueño, 2026-11-30): no se mandan.
  const soloIsu = mapeo.filter((m) => !m.ml).map((m) => m.isu);
  // Las que ML exige en cada fila (pantalones: ancho de cadera; remeras: ancho de pecho).
  for (const req of [...specs.medidas.values()].filter((m) => m.requerida)) {
    const i = mapeo.findIndex((m) => m.ml === req);
    if (i < 0) { problemas.push(problema('MEDIDA_REQUERIDA_ML', `Mercado Libre exige "${req.nombre.replace(/ desde$/i, '')}" en ${dominio} y la guía de isu no la tiene.`)); continue; }
    const sin = (guiaIsu.filas || []).filter((f) => !Array.isArray(f.valores?.[i]) || f.valores[i][0] == null).map((f) => f.talle);
    if (sin.length) problemas.push(problema('MEDIDA_REQUERIDA_ML', `Mercado Libre exige "${mapeo[i].isu}" en todos los talles y la guía de isu no la tiene en ${sin.join(', ')}.`));
  }
  const repetidas = mapeo.filter((m, i) => m.ml && mapeo.findIndex((o) => o.ml === m.ml) !== i);
  for (const m of repetidas) problemas.push(problema('MEDIDA_REPETIDA_ML', `La medida "${m.isu}" cae en la misma medida de ML que otra de la guía (${m.ml.nombre}).`));
  const genero = (modelo.atributos || []).find((a) => a.id === 'GENDER');
  if (!genero) problemas.push(problema('GUIA_SIN_GENERO', 'La publicación modelo no tiene GENDER: la guía de ML lo exige.'));
  // Lo que la ficha del dominio pide a nivel guía: sólo se sabe sacar del modelo el género y la marca.
  const deGuia = [genero].filter(Boolean);
  for (const req of specs.guiaRequeridos) {
    if (req.id === 'GENDER') continue;
    const del = (modelo.atributos || []).find((a) => a.id === req.id);
    if (req.id === 'BRAND' && del) deGuia.push(del);
    else problemas.push(problema('GUIA_ATRIBUTO_PEDIDO', `La guía de ML para ${dominio} pide ${req.id} y no se puede sacar de la publicación modelo.`));
  }
  const filas = [];
  const esperado = {};
  const nombresMedida = {};
  for (const f of guiaIsu.filas || []) {
    const talle = normalizarTalle(f.talle);
    const atributos = [{ id: 'SIZE', values: [{ name: talleMl(f.talle) }] }];
    for (const req of specs.filaRequeridos) {
      const v = valorDeLista(req, talle);
      if (v) atributos.push({ id: req.id, values: [{ id: v.id }] });
      else problemas.push(problema('TALLE_NO_ACEPTADO_ML', `El ${req.nombre} de ML para ${dominio} no tiene el talle "${f.talle}".`));
    }
    esperado[talle] = {};
    (f.valores || []).forEach((rango, i) => {
      const m = mapeo[i]?.ml;
      if (!m || !Array.isArray(rango) || rango[0] == null) return;
      const [a, b] = rango;
      const pone = (id, n) => { atributos.push({ id, values: [valorCm(n)] }); esperado[talle][id] = Number(n); nombresMedida[id] = mapeo[i].isu; };
      pone(m.desde, a);
      if (b != null && Number(b) !== Number(a)) {
        if (m.hasta) pone(m.hasta, b);
        else if (!problemas.some((p) => p.codigo === 'MEDIDA_SIN_RANGO_ML' && p.mensaje.includes(`"${mapeo[i].isu}"`))) {
          problemas.push(problema('MEDIDA_SIN_RANGO_ML', `La medida "${mapeo[i].isu}" tiene rangos en la guía de isu y ML no admite rango en ${m.nombre} (${dominio}): usá un solo valor.`));
        }
      }
    });
    filas.push({ talle: talleMl(f.talle), atributos });
  }
  const filasPorTalle = Object.fromEntries(filas.map((f) => [normalizarTalle(f.talle), { attributes: f.atributos }]));
  const hash = crypto.createHash('sha1').update(JSON.stringify({
    dominio, genero: sinTildes(genero?.value_name), marca: sinTildes(deGuia.find((a) => a.id === 'BRAND')?.value_name),
    // Sólo lo que va a ML: cambiar una medida que queda en isu no hace otra guía.
    talles: filas.map((f) => normalizarTalle(f.talle)), medidas: mapeo.filter((m) => m.ml).map((m) => m.ml.id),
    valores: (guiaIsu.filas || []).map((f) => (f.valores || []).filter((_, i) => mapeo[i]?.ml)),
  })).digest('hex');
  const limpio = sinTildes(guiaIsu.nombre).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase();
  // Tope de ML: 60 caracteres. "ISU " + nombre + " " + 6 del hash.
  // El prefijo (sin el hash) identifica a la guía de isu: con él se encuentra la guía de ML a la que sumarle talles.
  const prefijo = `ISU ${limpio.slice(0, 60 - 4 - 1 - 6).trim()} `.replace(/\s+/g, ' ');
  const nombre = `${prefijo}${hash.slice(0, 6)}`;
  const payload = {
    names: { MLA: nombre }, domain_id: dominio, site_id: 'MLA', measure_type: 'CLOTHING_MEASURE',
    main_attribute: { attributes: [{ site_id: 'MLA', id: 'SIZE' }] },
    attributes: deGuia.map((a) => ({ id: a.id, values: [a.value_id ? { id: String(a.value_id), name: a.value_name } : { name: a.value_name }] })),
    rows: filas.map((f) => ({ attributes: f.atributos })),
  };
  return { problemas, soloIsu, hash, nombre, prefijo, genero: genero?.value_name ?? null, esperado, nombresMedida, payload, filasPorTalle, talles: filas.map((f) => f.talle) };
}

// ── La guía que tiene ML ──────────────────────────────────────────

/*
 * GET /catalog/charts/{id}: por talle el id de la fila y las medidas en cm
 * (`medidas[talle][idAtributo] = número`). `nombres` es el talle como lo escribe la
 * guía: el SIZE de la variante tiene que ser idéntico (si no, ML da el warning 2615 y pausa).
 */
async function leerGuia(gridId, headers, http) {
  const { data } = await http.get(`${ML_API}/catalog/charts/${gridId}`, { headers });
  const filas = {};
  const nombres = {};
  const medidas = {};
  for (const f of data.rows || []) {
    const talle = (f.attributes || []).find((a) => a.id === 'SIZE');
    const nombre = talle?.values?.[0]?.name ?? talle?.value_name;
    if (nombre == null || !f.id) continue;
    const t = normalizarTalle(nombre);
    filas[t] = String(f.id);
    nombres[t] = String(nombre);
    medidas[t] = {};
    for (const a of f.attributes || []) {
      if (a.id === 'SIZE') continue;
      const v = a.values?.[0];
      const n = v?.struct?.number ?? parseFloat(String(v?.name ?? '').replace(',', '.'));
      if (Number.isFinite(n)) medidas[t][a.id] = n;
    }
  }
  const genero = (data.attributes || []).find((a) => a.id === 'GENDER');
  return { id: String(gridId), nombre: data.names?.MLA || data.name || null, genero: genero?.values?.[0]?.name ?? genero?.value_name ?? null, filas, nombres, medidas };
}

/*
 * Lo de isu contra lo de ML: mismos talles, mismas medidas, mismos cm. Devuelve
 * la lista de diferencias (vacía si coinciden), cada una con el talle y la medida.
 * Sólo cuentan las medidas del dominio (`idsMedida`): ML puede sumar otros atributos a la fila.
 */
function compararGuias({ esperado, nombresMedida, idsMedida }, nativa) {
  const dif = [];
  for (const t of Object.keys(esperado)) if (!(t in nativa.medidas)) dif.push(`Talle ${t}: está en la guía de isu y no en la de Mercado Libre.`);
  for (const t of Object.keys(nativa.medidas)) if (!(t in esperado)) dif.push(`Talle ${t}: está en la guía de Mercado Libre y no en la de isu.`);
  for (const t of Object.keys(esperado)) {
    if (!(t in nativa.medidas)) continue;
    const ids = new Set([...Object.keys(esperado[t]), ...Object.keys(nativa.medidas[t]).filter((id) => idsMedida.has(id))]);
    for (const id of ids) {
      const [a, b] = [esperado[t][id], nativa.medidas[t][id]];
      if (a === b) continue;
      const medida = nombresMedida[id] || id;
      dif.push(`Talle ${t}, medida "${medida}" (${id}): isu ${a ?? 'sin valor'} y Mercado Libre ${b ?? 'sin valor'}.`);
    }
  }
  return dif;
}

/** POST /catalog/charts: devuelve el id de la guía creada. */
async function crearGuia(payload, headers, http) {
  const { data } = await http.post(`${ML_API}/catalog/charts`, payload, { headers });
  if (!data?.id) throw new Error('Mercado Libre no devolvió el id de la guía creada.');
  return String(data.id);
}

/*
 * Una guía de ML no se edita, pero se le pueden sumar filas. Sirve cuando en isu se
 * agregan talles que faltaba medir: la guía de ML crece y las publicaciones que ya la
 * usan no se tocan. Devuelve { id, filas, nombres, faltan } si `nativa` es la misma
 * guía con menos talles (mismo género y los talles en común con los mismos cm), o null.
 */
function puedeAmpliar({ esperado, nombresMedida, idsMedida, genero }, nativa) {
  if (genero && nativa.genero && sinTildes(genero) !== sinTildes(nativa.genero)) return null;
  const comunes = Object.keys(nativa.medidas);
  if (!comunes.length || comunes.some((t) => !(t in esperado))) return null;
  const enComun = Object.fromEntries(comunes.map((t) => [t, esperado[t]]));
  if (compararGuias({ esperado: enComun, nombresMedida, idsMedida }, nativa).length) return null;
  const faltan = Object.keys(esperado).filter((t) => !(t in nativa.medidas));
  return faltan.length ? { id: nativa.id, filas: nativa.filas, nombres: nativa.nombres, faltan } : null;
}

/** POST /catalog/charts/{id}/rows: suma una fila (un talle) a una guía que ya existe. */
async function agregarFila(chartId, fila, headers, http) {
  await http.post(`${ML_API}/catalog/charts/${chartId}/rows`, fila, { headers });
}

module.exports = {
  puedeAmpliar, agregarFila,
  normalizarTalle, normalizarMedida, claveMedida, medidaDeMl, analizarEspecificaciones, leerEspecificaciones, cuerpoEspecificaciones, dominioSinSitio,
  armarGuia, leerGuia, compararGuias, crearGuia,
};
