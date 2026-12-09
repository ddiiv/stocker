/*
 * Publicar en Mercado Libre según el TIPO de producto: 'ropa' (guía de talles, como siempre) y 'otros'
 * (café, electrónica...: sin talle ni guía, la categoría de ML dice qué datos son obligatorios).
 *
 * Primero lo puro (atributos de la categoría, GTIN, valores de eje, la vista y el cuerpo del ítem) y
 * después lo que toca la base (guardar la ficha, la vista previa y validar de punta a punta, y las rutas).
 * La Mercado Libre es falsa: sin red. Productos y negocio propios, y se borran por id exacto.
 *
 * Uso:  PUERTO=3963 bash <runner de base descartable> ml-tipo
 */
require('dotenv').config({ path: __dirname + '/../.env' });
process.env.CDN_IMAGENES = 'https://fotos.test';

let ok = 0;
let ko = 0;
const chk = (t, esperado, obtenido) => {
  const igual = JSON.stringify(esperado) === JSON.stringify(obtenido);
  console.log(`  ${igual ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${t}`);
  if (!igual) console.log(`      esperaba ${JSON.stringify(esperado)} · vino ${JSON.stringify(obtenido)}`);
  igual ? (ok += 1) : (ko += 1);
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

// ── La Mercado Libre falsa: tres categorías (ropa, café, auriculares) y el buscador ────────────
const tags = (...t) => Object.fromEntries(t.map((x) => [x, true]));
const attr = (id, name, value_type, t = {}, extra = {}) => ({ id, name, value_type, tags: t, ...extra });
const lista = (...nombres) => nombres.map((name, i) => ({ id: String(100 + i), name }));
const CATEGORIAS = {
  MLA1001: { nombre: 'Remeras', ruta: ['Ropa', 'Remeras'], atributos: [
    attr('BRAND', 'Marca', 'string', tags('required')), attr('SIZE', 'Talle', 'string', tags('required')), attr('SIZE_GRID_ID', 'Guía de talles', 'string'),
    attr('COLOR', 'Color', 'string', tags('allow_variations')),
  ] },
  MLA2002: { nombre: 'Café', ruta: ['Almacén', 'Café'], atributos: [
    attr('BRAND', 'Marca', 'string', tags('required'), { value_max_length: 20 }),
    attr('COFFEE_FORMAT', 'Formato', 'list', tags('required'), { values: lista('Molido', 'En grano') }),
    attr('NET_WEIGHT', 'Peso neto', 'number_unit', tags('required', 'allow_variations'), { allowed_units: [{ id: 'g', name: 'g' }, { id: 'kg', name: 'kg' }], default_unit: 'g' }),
    attr('GTIN', 'Código universal de producto', 'string', tags('conditional_required')),
    attr('EMPTY_GTIN_REASON', 'Motivo de GTIN vacío', 'list', {}, { values: [{ id: '17055158', name: 'El producto no tiene código registrado' }] }),
    attr('FLAVOR', 'Sabor', 'string'),
    attr('SECRETO', 'Interno', 'string', tags('hidden')), attr('PACKAGE_LENGTH', 'Largo del paquete', 'number_unit'), attr('ITEM_CONDITION', 'Condición', 'list', tags('required'), { values: lista('Nuevo') }),
  ] },
  // El mismo café, pero ML no deja variar por peso en esta categoría.
  MLA2003: { nombre: 'Café de especialidad', ruta: ['Almacén', 'Café de especialidad'], atributos: [
    attr('BRAND', 'Marca', 'string', tags('required')),
    attr('NET_WEIGHT', 'Peso neto', 'number_unit', tags('required'), { allowed_units: [{ id: 'g', name: 'g' }, { id: 'kg', name: 'kg' }], default_unit: 'g' }),
    attr('GTIN', 'Código universal de producto', 'string', tags('conditional_required')),
  ] },
  MLA3003: { nombre: 'Auriculares', ruta: ['Electrónica', 'Auriculares'], atributos: [
    attr('BRAND', 'Marca', 'string', tags('required')), attr('MODEL', 'Modelo', 'string', tags('required')),
    attr('GTIN', 'Código universal de producto', 'string', tags('required')),
    attr('EMPTY_GTIN_REASON', 'Motivo de GTIN vacío', 'list', {}, { values: [{ id: '17055158', name: 'El producto no tiene código registrado' }] }),
    attr('VOLTAGE', 'Voltaje', 'list', {}, { values: lista('110V', '220V') }), attr('COLOR', 'Color', 'string', tags('allow_variations')),
  ] },
};
let pedidosMl = 0;
const mlFalso = {
  get: async (url, cfg = {}) => {
    pedidosMl += 1;
    const attrs = /\/categories\/(MLA\d+)\/attributes$/.exec(url);
    const cat = /\/categories\/(MLA\d+)$/.exec(url);
    if (attrs && CATEGORIAS[attrs[1]]) return { data: CATEGORIAS[attrs[1]].atributos };
    if (cat && CATEGORIAS[cat[1]]) return { data: { id: cat[1], name: CATEGORIAS[cat[1]].nombre, path_from_root: CATEGORIAS[cat[1]].ruta.map((name) => ({ name })), max_pictures_per_item_var: 4 } };
    if (url.endsWith('/domain_discovery/search')) return { data: [{ category_id: 'MLA2002', category_name: 'Café', domain_id: 'MLA-COFFEES', domain_name: 'Cafés', ignorado: 1 }] };
    throw Object.assign(new Error('404'), { response: { status: 404, data: { message: `no existe ${url}`, params: cfg.params } } });
  },
  post: async (url, cuerpo) => { posts.push([url, cuerpo]); return { data: {} }; },
};
const posts = [];
const ean = (doce) => { // EAN-13 con el verificador bien
  const s = doce.split('').reverse().reduce((a, d, i) => a + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
  return `${doce}${(10 - (s % 10)) % 10}`;
};
const EAN_1 = ean('779089500078');
const EAN_2 = ean('779089500079');
const EAN_INTERNO = ean('201234567890');

(async () => {
  const f = require('../src/services/mercadolibreFichaService');
  const pub = require('../src/services/mercadolibrePublicarService');
  const ml = require('../src/services/mercadolibreService');
  const P = pub.PARAMETROS_POR_DEFECTO;

  tit('Los atributos de la categoría');
  const crudo = (id) => CATEGORIAS[id].atributos;
  const norm = f.normalizarAtributos([...crudo('MLA2002'), attr('FILTRABLE_X', 'x', 'string'), attr('FIJO', 'fijo', 'string', tags('fixed')), attr('SOLO', 'lectura', 'string', tags('read_only')), attr('SELLER_SKU', 'sku', 'string', tags('required'))]);
  chk('descarta ocultos, de sólo lectura, fijos, los que calcula ML, la condición y el SKU', ['BRAND', 'COFFEE_FORMAT', 'NET_WEIGHT', 'GTIN', 'EMPTY_GTIN_REASON', 'FLAVOR'], norm.map((a) => a.id));
  const peso = norm.find((a) => a.id === 'NET_WEIGHT');
  chk('peso: número con unidad, obligatorio, admite variación, unidad por defecto', ['number_unit', true, 'required', true, 'g', ['g', 'kg']], [peso.tipo, peso.obligatorio, peso.motivo, peso.variacion, peso.unidadDefecto, peso.unidades.map((u) => u.id)]);
  chk('GTIN condicional: no bloquea por sí solo pero se marca', [false, 'condicional'], [norm.find((a) => a.id === 'GTIN').obligatorio, norm.find((a) => a.id === 'GTIN').motivo]);
  chk('lista con sus valores (id y nombre)', [{ id: '100', nombre: 'Molido' }, { id: '101', nombre: 'En grano' }], norm.find((a) => a.id === 'COFFEE_FORMAT').valores);
  chk('el tope de largo viene de ML', 20, norm.find((a) => a.id === 'BRAND').largoMax);
  chk('el tipo se propone desde la categoría: remeras es ropa; café y auriculares, otros', ['ropa', 'otros', 'otros'], ['MLA1001', 'MLA2002', 'MLA3003'].map((c) => f.proponerTipo(crudo(c))));

  tit('Código de barras');
  chk('un EAN-13 con el dígito verificador bien', true, f.gtinValido(EAN_1));
  chk('con el dígito mal', false, f.gtinValido(EAN_1.slice(0, 12) + ((Number(EAN_1[12]) + 1) % 10)));
  chk('uno de uso interno (prefijo 20 a 29) no es un GTIN', false, f.gtinValido(EAN_INTERNO));
  chk('largo que no es de GTIN, letras y vacío', [false, false, false], [f.gtinValido('12345'), f.gtinValido('77908950007A8'), f.gtinValido('')]);
  chk('un EAN-8 y un UPC-A bien', [true, true], [f.gtinValido('96385074'), f.gtinValido('036000291452')]);

  tit('Valores de los ejes');
  const pesoAttr = norm.find((a) => a.id === 'NET_WEIGHT');
  const v = (x, a = pesoAttr) => f.valorDeEje(x, a)?.value_name ?? null;
  chk('250gr, 250 g y 1,5 kg se escriben como ML los pide', ['250 g', '250 g', '1.5 kg', '2 kg', '500 mL'], [v('250gr'), v('250 g'), v('1,5 kg'), v('2 kilos'), v('500cc', { ...pesoAttr, unidades: [{ id: 'mL', nombre: 'mL' }] })]);
  chk('sin unidad usa la de por defecto; texto o una unidad que no existe: nada', ['250 g', null, null], [v('250'), v('abc'), v('250 lb')]);
  const formato = norm.find((a) => a.id === 'COFFEE_FORMAT');
  chk('una lista: el nombre sin tildes ni mayúsculas da el id', [{ id: 'COFFEE_FORMAT', value_id: '100', value_name: 'Molido' }, null], [f.valorDeEje('MOLIDO', formato), f.valorDeEje('Espresso', formato)]);

  tit('Buscar y leer categorías (ML falsa)');
  pub.__limpiarCache();
  const bus = await f.buscarCategorias('café molido', {}, mlFalso);
  chk('la búsqueda devuelve categoría y dominio, nada más', [{ categoriaId: 'MLA2002', categoria: 'Café', dominioId: 'MLA-COFFEES', dominio: 'Cafés' }], bus);
  const antes = pedidosMl;
  const cafe = await f.leerCategoria('MLA2002', {}, mlFalso);
  await f.leerCategoria('MLA2002', {}, mlFalso);
  chk('la categoría trae nombre, ruta, fotos máximas, tipo y atributos; se lee una sola vez (dos pedidos)', [['Café', ['Almacén', 'Café'], 4, 'otros'], 2], [[cafe.nombre, cafe.ruta, cafe.maxFotos, cafe.tipoPropuesto], pedidosMl - antes]);
  chk('un error de ML no se guarda en la caché', ['404', true], [await f.leerCategoria('MLA9999', {}, mlFalso).then(() => 'ok', (e) => e.message), await f.leerCategoria('MLA9999', {}, { get: async () => ({ data: { id: 'MLA9999', name: 'X' } }) }).then(() => true, () => false)]);
  const remeras = await f.leerCategoria('MLA1001', {}, mlFalso);
  const cafe2 = await f.leerCategoria('MLA2003', {}, mlFalso);
  const auri = await f.leerCategoria('MLA3003', {}, mlFalso);

  // ── La vista y el ítem, sin base ───────────────────────────────
  const dCafe = (extra = {}) => ({
    titulo: 'Café Cabrales Molido', descripcion: 'Rico', costo: 5000, genero: null, tela: null,
    variantes: [
      { sku: 'CAF-250', color: '250gr', talle: null, stock: 3, costo: null, esPack: false, ejes: [{ nombre: 'Peso', valor: '250gr' }], colorReal: null, codigoBarras: EAN_1 },
      { sku: 'CAF-500', color: '500 g', talle: null, stock: 0, costo: null, esPack: false, ejes: [{ nombre: 'Peso', valor: '500 g' }], colorReal: null, codigoBarras: EAN_2 },
    ],
    ...extra,
  });
  const fichaCafe = (extra = {}) => ({ categoriaId: 'MLA2002', atributos: { BRAND: { value_name: 'Cabrales' }, COFFEE_FORMAT: { value_id: '100', value_name: 'Molido' } }, ejes: {}, garantia: [], ...extra });
  const fotosDe = (...skus) => new Map(skus.map((s) => [s, { urls: ['https://fotos.test/gen1-1200.jpg', 'https://fotos.test/gen2-1200.jpg'], autos: 0 }]));
  const vistaOtros = ({ sku = 'CAF', d, ficha, categoria, elegido = null, propio = null, fotos, publicados = new Map(), fuente = 'stocker' }) => {
    const entrada = f.armarFichaOtros({ ficha, categoria, d, propio, elegido });
    const vista = pub.armarVista({ productos: [{ skuAgrupador: sku }], datos: new Map([[sku, d]]), parametros: P, modelo: elegido, propios: propio ? new Map([[sku, propio]]) : new Map(), fotos: fotos || fotosDe(...d.variantes.map((x) => x.sku)), publicados, fuente, fichas: new Map([[sku, entrada]]) })[0];
    return { vista, entrada };
  };
  const cods = (xs) => xs.map((p) => p.codigo);
  const itemDe = ({ vista, entrada }, sku) => pub.armarItem({ modelo: entrada.modelo, producto: vista, variante: vista.variantes.find((x) => x.sku === sku) });
  const attrs = (it) => Object.fromEntries(it.attributes.map((a) => [a.id, a.value_name]));

  tit('Café con dos pesos: una publicación con dos variantes');
  const c1 = vistaOtros({ d: dCafe(), ficha: fichaCafe(), categoria: cafe });
  chk('sin problemas, las dos publicables', [[], 2, 'otros'], [c1.vista.problemas, c1.vista.publicables, c1.vista.tipo]);
  chk('el eje peso va al atributo de variación y no se separa', [{ eje: 'Peso', atributo: 'NET_WEIGHT', separadas: false }], c1.vista.ejes.map(({ eje, atributo, separadas }) => ({ eje, atributo, separadas })));
  const i250 = itemDe(c1, 'CAF-250');
  const i500 = itemDe(c1, 'CAF-500');
  chk('mismo family_name y el peso en cada ítem', ['Café Cabrales Molido', 'Café Cabrales Molido', '250 g', '500 g'], [i250.family_name, i500.family_name, attrs(i250).NET_WEIGHT, attrs(i500).NET_WEIGHT]);
  chk('lleva marca, formato (con su id), GTIN de la variante y SELLER_SKU', ['Cabrales', 'Molido', EAN_1, 'CAF-250', EAN_2], [attrs(i250).BRAND, attrs(i250).COFFEE_FORMAT, attrs(i250).GTIN, attrs(i250).SELLER_SKU, attrs(i500).GTIN]);
  chk('el formato va con value_id', '100', i250.attributes.find((a) => a.id === 'COFFEE_FORMAT').value_id);
  chk('con un GTIN no se manda el motivo de "sin GTIN"', false, 'EMPTY_GTIN_REASON' in attrs(i250));
  chk('categoría de la ficha; sin talle, sin color ni guía de talles', ['MLA2002', false, false, false, false], [i250.category_id, 'SIZE' in attrs(i250), 'COLOR' in attrs(i250), 'SIZE_GRID_ID' in attrs(i250), 'SIZE_GRID_ROW_ID' in attrs(i250)]);
  chk('sin title ni variations; moneda y stock como siempre (sin stock: la unidad fantasma)', [false, false, 'ARS', 3, 1], [Boolean(i250.title), 'variations' in i250, i250.currency_id, i250.available_quantity, i500.available_quantity]);
  chk('no se mandan ni la condición pedida por la categoría ni lo oculto ni lo de ML', [undefined, undefined, undefined], [attrs(i250).ITEM_CONDITION, attrs(i250).SECRETO, attrs(i250).PACKAGE_LENGTH]);
  chk('sin modelo: Clásica, sin cuotas, por Mercado Envíos', ['gold_special', 'me2', undefined], [i250.listing_type_id, i250.shipping.mode, i250.tags]);
  chk('las fotos generales (no hay color)', ['https://fotos.test/gen1-1200.jpg', 'https://fotos.test/gen2-1200.jpg'], i250.pictures.map((x) => x.source));
  chk('el tope de fotos es el de la categoría (4)', 4, c1.entrada.modelo.maxFotos);
  chk('la variante muestra su eje y no un talle', [null, null, '250gr'], [c1.vista.variantes[0].talle, c1.vista.variantes[0].color, c1.vista.variantes[0].ejesTexto]);
  chk('los datos de la categoría y los campos que pide, sin los de los ejes ni el GTIN', [['Café', ['Almacén', 'Café']], ['BRAND', 'COFFEE_FORMAT', 'FLAVOR']], [[c1.vista.categoria.nombre, c1.vista.categoria.ruta], c1.vista.campos.map((c) => c.id)]);
  chk('cada campo con su valor y de dónde sale', [['Cabrales', 'ficha'], [null, null]], [[c1.vista.campos[0].valor.value_name, c1.vista.campos[0].origen], [c1.vista.campos[2].valor, c1.vista.campos[2].origen]]);
  chk('un producto sin guía no pide SIN_GUIA_ISU ni TALLE_FUERA_DE_GUIA, aunque la fuente sea Stocker', [false, false], [cods(c1.vista.problemas).includes('SIN_GUIA_ISU'), c1.vista.variantes.some((x) => cods(x.problemas).includes('TALLE_FUERA_DE_GUIA'))]);

  tit('Café en una categoría donde ML no deja variar por peso');
  const c2 = vistaOtros({ d: dCafe(), ficha: { ...fichaCafe({ categoriaId: 'MLA2003' }), atributos: { BRAND: { value_name: 'Cabrales' } } }, categoria: cafe2 });
  chk('cada variante con su family_name: "Café Cabrales Molido 250 g"', ['Café Cabrales Molido 250 g', 'Café Cabrales Molido 500 g'], c2.vista.variantes.map((x) => itemDe(c2, x.sku).family_name));
  chk('el peso va igual como atributo común y se avisa', [['250 g', '500 g'], true], [c2.vista.variantes.map((x) => attrs(itemDe(c2, x.sku)).NET_WEIGHT), c2.vista.avisos.some((a) => /no agrupa por «Peso»/.test(a))]);
  chk('son publicables igual', 2, c2.vista.publicables);
  chk('sumada a una publicación que ya existe sale con el family_name de ella, no con el sufijo', ['ISU Café existente', undefined], (() => {
    const propio = { itemId: 'MLA5', familyName: 'ISU Café existente', categoriaId: 'MLA2003', tipo: 'gold_special', tresCuotas: false, envio: { mode: 'me2' }, saleTerms: [], atributos: [] };
    const r = vistaOtros({ d: dCafe(), ficha: { ...fichaCafe({ categoriaId: 'MLA2003' }), atributos: { BRAND: { value_name: 'Cabrales' } } }, categoria: cafe2, propio });
    return [r.vista.familyName, r.vista.variantes[0].familyName];
  })());

  tit('Lo que falta: problema por campo y no se publica');
  const sinMarca = vistaOtros({ d: dCafe(), ficha: fichaCafe({ atributos: { COFFEE_FORMAT: { value_id: '100', value_name: 'Molido' } } }), categoria: cafe });
  chk('falta la marca: FALTA_ATRIBUTO con su campo, en castellano, y 0 publicables', [[{ codigo: 'FALTA_ATRIBUTO', mensaje: 'Falta «Marca»: Mercado Libre lo pide en Café.', campo: 'BRAND' }], 0], [sinMarca.vista.problemas, sinMarca.vista.publicables]);
  const sinNada = vistaOtros({ d: dCafe(), ficha: fichaCafe({ atributos: {} }), categoria: cafe });
  chk('falta marca y formato: uno por campo', ['BRAND', 'COFFEE_FORMAT'], sinNada.vista.problemas.map((p) => p.campo));
  const formatoViejo = vistaOtros({ d: dCafe(), ficha: fichaCafe({ atributos: { BRAND: { value_name: 'C' }, COFFEE_FORMAT: { value_id: '999', value_name: 'Viejo' } } }), categoria: cafe });
  chk('un valor de lista que ML ya no acepta: ATRIBUTO_INVALIDO', [['ATRIBUTO_INVALIDO'], ['COFFEE_FORMAT'], 0], [cods(formatoViejo.vista.problemas), formatoViejo.vista.problemas.map((p) => p.campo), formatoViejo.vista.publicables]);
  const sinCategoria = vistaOtros({ d: dCafe(), ficha: fichaCafe({ categoriaId: null }), categoria: null });
  chk('sin categoría: SIN_CATEGORIA', [['SIN_CATEGORIA'], 0], [cods(sinCategoria.vista.problemas), sinCategoria.vista.publicables]);
  const ilegible = vistaOtros({ d: dCafe(), ficha: fichaCafe(), categoria: { id: 'MLA2002', error: 'ML 500: caído' } });
  chk('categoría que no se pudo leer: CATEGORIA_ILEGIBLE con el motivo', [['CATEGORIA_ILEGIBLE'], true, 0], [cods(ilegible.vista.problemas), /MLA2002.*ML 500: caído/.test(ilegible.vista.problemas[0].mensaje), ilegible.vista.publicables]);
  const deRopa = vistaOtros({ d: dCafe(), ficha: fichaCafe({ categoriaId: 'MLA1001', atributos: { BRAND: { value_name: 'X' } } }), categoria: remeras });
  chk('tipo otros en una categoría de ropa: CATEGORIA_DE_ROPA', [['CATEGORIA_DE_ROPA'], 'ropa', 0], [cods(deRopa.vista.problemas), deRopa.vista.tipoPropuesto, deRopa.vista.publicables]);
  const pesoMal = vistaOtros({ d: dCafe({ variantes: [{ ...dCafe().variantes[0], ejes: [{ nombre: 'Peso', valor: '250 libras' }] }, dCafe().variantes[1]] }), ficha: fichaCafe(), categoria: cafe });
  chk('un peso que ML no acepta: EJE_VALOR_INVALIDO sólo en esa variante, con el ejemplo', [['EJE_VALOR_INVALIDO'], 'NET_WEIGHT', [], 1], [cods(pesoMal.vista.variantes[0].problemas), pesoMal.vista.variantes[0].problemas[0].campo, pesoMal.vista.variantes[1].problemas, pesoMal.vista.publicables]);
  chk('el mensaje dice el valor y qué pone ML', 'El peso «250 libras» no es un valor que acepte Mercado Libre (ej.: 250 g).', pesoMal.vista.variantes[0].problemas[0].mensaje);

  tit('GTIN o el motivo de no tenerlo');
  const sinGtin = (extra) => dCafe({ variantes: dCafe().variantes.map((x) => ({ ...x, codigoBarras: extra ?? null })) });
  const g0 = vistaOtros({ d: sinGtin(), ficha: fichaCafe(), categoria: cafe });
  chk('sin código de barras ni motivo: FALTA_GTIN en cada variante', [['FALTA_GTIN'], ['FALTA_GTIN'], 0], [cods(g0.vista.variantes[0].problemas), cods(g0.vista.variantes[1].problemas), g0.vista.publicables]);
  chk('un código interno cuenta como sin código', ['FALTA_GTIN', 0], [cods(vistaOtros({ d: sinGtin(EAN_INTERNO), ficha: fichaCafe(), categoria: cafe }).vista.variantes[0].problemas)[0], 0]);
  chk('el motivo "sin GTIN" aparece entre los campos', true, g0.vista.campos.some((c) => c.id === 'EMPTY_GTIN_REASON'));
  const g1 = vistaOtros({ d: sinGtin(), ficha: fichaCafe({ atributos: { ...fichaCafe().atributos, EMPTY_GTIN_REASON: { value_id: '17055158', value_name: 'x' } } }), categoria: cafe });
  const itSin = itemDe(g1, 'CAF-250');
  chk('con el motivo en la ficha: publicable y el ítem lleva el motivo y no un GTIN', [2, '17055158', false], [g1.vista.publicables, itSin.attributes.find((a) => a.id === 'EMPTY_GTIN_REASON').value_id, 'GTIN' in attrs(itSin)]);
  const aur = (cb) => ({ titulo: 'Auriculares X', descripcion: '', costo: 8000, variantes: [{ sku: 'AUR-1', color: null, talle: null, stock: 2, costo: null, esPack: false, ejes: [], colorReal: null, codigoBarras: cb }] });
  const fichaAur = { categoriaId: 'MLA3003', atributos: { BRAND: { value_name: 'Sonic' }, MODEL: { value_name: 'S-100' } }, ejes: {}, garantia: [] };
  chk('GTIN obligatorio a secas: el motivo no alcanza', ['FALTA_GTIN'], cods(vistaOtros({ sku: 'AUR', d: aur(null), ficha: { ...fichaAur, atributos: { ...fichaAur.atributos, EMPTY_GTIN_REASON: { value_name: 'El producto no tiene código registrado' } } }, categoria: auri }).vista.variantes[0].problemas));

  tit('Electrónica sin variantes');
  const e1 = vistaOtros({ sku: 'AUR', d: aur(EAN_1), ficha: fichaAur, categoria: auri });
  const iAur = itemDe(e1, 'AUR-1');
  chk('completa: publicable, sin ejes', [[], 1, []], [e1.vista.problemas, e1.vista.publicables, e1.vista.ejes]);
  chk('el ítem lleva marca, modelo, GTIN y SELLER_SKU, con la categoría de la ficha', [{ BRAND: 'Sonic', MODEL: 'S-100', GTIN: EAN_1, SELLER_SKU: 'AUR-1' }, 'MLA3003', 'Auriculares X'], [attrs(iAur), iAur.category_id, iAur.family_name]);
  chk('sin SIZE, COLOR ni guía; fotos generales', [false, false, false, 2], ['SIZE' in attrs(iAur), 'COLOR' in attrs(iAur), 'SIZE_GRID_ID' in attrs(iAur), iAur.pictures.length]);
  chk('el voltaje (opcional) aparece en los campos para completarlo', 'VOLTAGE', e1.vista.campos.find((c) => c.id === 'VOLTAGE')?.id);
  const sinModelo = vistaOtros({ sku: 'AUR', d: aur(EAN_1), ficha: { ...fichaAur, atributos: { BRAND: { value_name: 'Sonic' } } }, categoria: auri });
  chk('falta el modelo: no se publica', [[['FALTA_ATRIBUTO', 'MODEL']], 0], [[sinModelo.vista.problemas.map((p) => [p.codigo, p.campo])[0]], sinModelo.vista.publicables]);
  chk('con garantía en la ficha y sin modelo: el ítem la lleva', [{ id: 'WARRANTY_TYPE', value_name: 'Garantía del vendedor' }], pub.armarItem({ modelo: vistaOtros({ sku: 'AUR', d: aur(EAN_1), ficha: { ...fichaAur, garantia: [{ id: 'WARRANTY_TYPE', value_name: 'Garantía del vendedor' }] }, categoria: auri }).entrada.modelo, producto: e1.vista, variante: e1.vista.variantes[0] }).sale_terms);
  const caro = vistaOtros({ sku: 'AUR', d: { ...aur(EAN_1), costo: 30000 }, ficha: fichaAur, categoria: auri });
  chk('sin modelo y sobre el umbral de envío gratis (3 cuotas): MODELO_SIN_3_CUOTAS con su texto', [['MODELO_SIN_3_CUOTAS'], 'Este precio cuenta 3 cuotas sin interés y no hay publicación modelo Premium con el tag de 3 cuotas: elegí una.', 0],
    [cods(caro.vista.variantes[0].problemas), caro.vista.variantes[0].problemas[0].mensaje, caro.vista.publicables]);
  const premium = { itemId: 'MLA9', tipo: 'gold_pro', tresCuotas: true, envio: { mode: 'me2', local_pick_up: false }, saleTerms: [{ id: 'WARRANTY_TYPE', value_name: 'De fábrica' }], categoriaId: 'MLA7', atributos: [{ id: 'BRAND', value_name: 'Otra' }], genero: 'Hombre', dominio: 'X', maxFotos: 10 };
  const conModelo = vistaOtros({ sku: 'AUR', d: { ...aur(EAN_1), costo: 30000 }, ficha: fichaAur, categoria: auri, elegido: premium });
  const iPrem = itemDe(conModelo, 'AUR-1');
  chk('con un modelo Premium: publicable, con su tipo, cuotas, envío y garantía, pero NUNCA su categoría ni su ficha', [1, 'gold_pro', ['3x_campaign'], 'De fábrica', 'MLA3003', 'Sonic'], [conModelo.vista.publicables, iPrem.listing_type_id, iPrem.tags, iPrem.sale_terms[0].value_name, iPrem.category_id, attrs(iPrem).BRAND]);
  chk('el género del modelo no frena al producto que no es ropa', [], cods(conModelo.vista.problemas));
  const propioMismo = { itemId: 'MLA5', familyName: 'Auriculares ya publicados', categoriaId: 'MLA3003', tipo: 'gold_special', tresCuotas: false, envio: { mode: 'me2' }, saleTerms: [], atributos: [{ id: 'BRAND', value_name: 'Sonic' }, { id: 'MODEL', value_name: 'S-100' }] };
  const conPropia = vistaOtros({ sku: 'AUR', d: aur(EAN_1), ficha: { ...fichaAur, atributos: {} }, categoria: auri, propio: propioMismo });
  chk('si el producto ya tiene publicación y la ficha no tiene un dato, sale de esa publicación', [[], 'publicación', 'Auriculares ya publicados'], [conPropia.vista.problemas, conPropia.vista.campos.find((c) => c.id === 'BRAND').origen, itemDe(conPropia, 'AUR-1').family_name]);

  tit('Varios ejes: color y peso');
  const dRopaCafe = dCafe({ variantes: [
    { sku: 'A-N-250', color: 'Negro', talle: '250', stock: 1, costo: null, esPack: false, ejes: [{ nombre: 'Color', valor: 'Negro' }, { nombre: 'Peso', valor: '250 g' }], colorReal: 'Negro', codigoBarras: EAN_1 },
    { sku: 'A-B-250', color: 'Blanco', talle: '250', stock: 1, costo: null, esPack: false, ejes: [{ nombre: 'Color', valor: 'Blanco' }, { nombre: 'Peso', valor: '250 g' }], colorReal: 'Blanco', codigoBarras: EAN_2 },
  ] });
  const catColor = { ...cafe, atributos: [...cafe.atributos, f.normalizarAtributos([attr('COLOR', 'Color', 'string', tags('allow_variations'))])[0]] };
  const mc = vistaOtros({ d: dRopaCafe, ficha: fichaCafe(), categoria: catColor });
  chk('el color va como COLOR y la variante lleva su color real; mismo family_name', [['COLOR', 'NET_WEIGHT'], ['Negro', 'Blanco'], 'Café Cabrales Molido'], [mc.vista.ejes.map((e) => e.atributo), mc.vista.variantes.map((x) => attrs(itemDe(mc, x.sku)).COLOR), itemDe(mc, 'A-N-250').family_name]);
  chk('el color de la variante es el real (el de las fotos), no el "primer eje"', ['Negro', null], [mc.vista.variantes[0].color, dCafe().variantes[0].colorReal]);
  const sinCOLOR = vistaOtros({ d: dRopaCafe, ficha: fichaCafe(), categoria: cafe });
  chk('una categoría sin COLOR: cada color sale como publicación aparte', ['Café Cabrales Molido Negro', 'Café Cabrales Molido Blanco'], sinCOLOR.vista.variantes.map((x) => itemDe(sinCOLOR, x.sku).family_name));
  chk('lo guardado en la ficha manda: peso como "publicar aparte" (null), con el valor tal como se cargó', ['Café Cabrales Molido 250gr', false], (() => {
    const r = vistaOtros({ d: dCafe(), ficha: fichaCafe({ ejes: { peso: null } }), categoria: cafe });
    return [itemDe(r, 'CAF-250').family_name, 'NET_WEIGHT' in attrs(itemDe(r, 'CAF-250'))];
  })());
  chk('y un peso fijo en la ficha tapa lo que falta si el eje no existe', true, (() => {
    const r = vistaOtros({ sku: 'AUR', d: aur(EAN_1), ficha: { ...fichaAur, categoriaId: 'MLA2002', atributos: { BRAND: { value_name: 'X' }, COFFEE_FORMAT: { value_id: '100' }, NET_WEIGHT: { value_name: '500gr' } } }, categoria: cafe });
    return attrs(itemDe(r, 'AUR-1')).NET_WEIGHT === '500 g' && !r.vista.problemas.length;
  })());

  tit('La ropa no cambia');
  const datosRopa = new Map([['REM', { titulo: 'Remera Lisa', descripcion: '', costo: 5000, variantes: [{ sku: 'REM-N-S', color: 'negro', talle: 'S', stock: 4, costo: null, ejes: [{ nombre: 'Color', valor: 'negro' }, { nombre: 'Talle', valor: 'S' }], colorReal: 'negro', codigoBarras: null }] }]]);
  const guia = { problemas: [], nombre: 'G', hash: 'h', accion: 'reusar', chartId: '555', filas: { S: '555:1' }, nombres: { S: 'S' } };
  const modeloRopa = { itemId: 'MLA1', familyName: null, categoriaId: 'MLA109042', dominio: 'T_SHIRTS', tipo: 'gold_special', tresCuotas: false, genero: null, atributos: [{ id: 'BRAND', value_name: 'ISU' }], atributoTela: null, envio: { mode: 'me2' }, saleTerms: [], maxFotos: 5 };
  const armaRopa = (extra) => pub.armarVista({ productos: [{ skuAgrupador: 'REM' }], datos: datosRopa, parametros: P, modelo: modeloRopa, fotos: fotosDe('REM-N-S'), publicados: new Map(), guias: new Map([['REM', guia]]), fuente: 'tienda', ...extra });
  chk('con y sin el mapa de fichas vacío: el mismo JSON', JSON.stringify(armaRopa({})), JSON.stringify(armaRopa({ fichas: new Map() })));
  const rop = armaRopa({})[0];
  const itRopa = pub.armarItem({ modelo: modeloRopa, producto: rop, variante: rop.variantes[0] });
  chk('la ropa sigue con su talle, su color y su guía', [['negro', 'S', '555', '555:1'], 'ropa'], [[attrs(itRopa).COLOR, attrs(itRopa).SIZE, attrs(itRopa).SIZE_GRID_ID, attrs(itRopa).SIZE_GRID_ROW_ID], rop.tipo]);
  chk('y no tiene campos ni categoría de ficha', [false, false], ['campos' in rop, 'categoria' in rop]);
  chk('sin guía en una cuenta sin tienda: el mensaje de siempre y el aviso de "¿no es ropa?" aparte', [['SIN_GUIA_ISU'], 'Las cuentas sin tienda isu todavía no tienen guía de talles: Mercado Libre la exige en ropa.', true],
    (() => { const r = armaRopa({ guias: new Map(), fuente: 'stocker' })[0]; return [cods(r.problemas), r.problemas[0].mensaje, r.avisos.some((a) => /¿No es ropa\? Elegí el tipo «Otros»/.test(a))]; })());
  chk('con la tienda de isu no aparece ese aviso', false, armaRopa({})[0].avisos.some((a) => /No es ropa/.test(a)));
  chk('el pedido acepta no traer modelo, pero si viene tiene que ser un id', [null, 'MLA5', 400], [pub.validarPedido({ productos: [{ skuAgrupador: 'X' }] }).modeloItemId, pub.validarPedido({ productos: [{ skuAgrupador: 'X', tipo: 'otros' }], modeloItemId: ' mla5 ' }).modeloItemId, (() => { try { pub.validarPedido({ productos: [{ skuAgrupador: 'X' }], modeloItemId: 'cualquiera' }); } catch (e) { return e.status; } })()]);

  tit('Números a la argentina, ejes repetidos y títulos repetidos');
  chk('"1.500 g" es ambiguo (¿1,5 o 1500?): se rechaza en vez de publicar 1000 veces menos; sin separador va bien', [null, '1500 g', '1.5 kg', '0.5 kg', null, '1500'], [v('1.500 g'), v('1500 g'), v('1,5 kg'), v('0.5 kg'), v('2.000.000 g'), f.validarValor({ tipo: 'number', nombre: 'X', valores: [] }, '1500').valor?.value_name]);
  chk('un atributo numérico: "1.500" se rechaza con mensaje, "1,5" y "12" pasan', [false, '1.5', '12'], [Boolean(f.validarValor({ tipo: 'number', nombre: 'X', valores: [] }, '1.500').valor), f.validarValor({ tipo: 'number', nombre: 'X', valores: [] }, '1,5').valor.value_name, f.validarValor({ tipo: 'number', nombre: 'X', valores: [] }, '12').valor.value_name]);
  const repetido = vistaOtros({ d: dCafe({ titulo: 'Café de 250 g y 500 g' }), ficha: { ...fichaCafe({ categoriaId: 'MLA2003' }), atributos: { BRAND: { value_name: 'Cabrales' } } }, categoria: cafe2 });
  chk('dos variantes separadas con el mismo family_name (el sufijo ya estaba en el título): FAMILY_NAME_REPETIDO y no salen', [['FAMILY_NAME_REPETIDO'], ['FAMILY_NAME_REPETIDO'], 0], [cods(repetido.vista.variantes[0].problemas), cods(repetido.vista.variantes[1].problemas), repetido.vista.publicables]);
  chk('con el título sin los pesos cada una sale con el suyo y no hay problema', [0, 2], [repetido && cods(vistaOtros({ d: dCafe(), ficha: { ...fichaCafe({ categoriaId: 'MLA2003' }), atributos: { BRAND: { value_name: 'Cabrales' } } }, categoria: cafe2 }).vista.variantes.flatMap((x) => x.problemas)).length, vistaOtros({ d: dCafe(), ficha: { ...fichaCafe({ categoriaId: 'MLA2003' }), atributos: { BRAND: { value_name: 'Cabrales' } } }, categoria: cafe2 }).vista.publicables]);
  chk('y las agrupadas (mismo family_name a propósito) no se marcan', 0, cods(c1.vista.variantes.flatMap((x) => x.problemas)).filter((c) => c === 'FAMILY_NAME_REPETIDO').length);
  const dosEjes = vistaOtros({ d: dCafe({ variantes: [
    { sku: 'D-1', color: 'x', talle: null, stock: 1, costo: null, esPack: false, ejes: [{ nombre: 'Peso', valor: '250 g' }, { nombre: 'Peso neto', valor: '500 g' }], colorReal: null, codigoBarras: EAN_1 },
  ] }), ficha: fichaCafe(), categoria: cafe });
  chk('dos ejes que apuntan al mismo atributo de ML: EJE_REPETIDO en ese campo y no se publica', [['EJE_REPETIDO'], ['NET_WEIGHT'], 0], [cods(dosEjes.vista.problemas), dosEjes.vista.problemas.map((p) => p.campo), dosEjes.vista.publicables]);

  // ── Con base de datos ──────────────────────────────────────────
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const bcrypt = require('bcryptjs');
  const db = require('../src/config/database');
  const { ensureColumns } = require('../src/database/ensureColumns');
  await ensureColumns(db);
  const { Business, BusinessLocation, Product, ProductVariant, ProductFoto, MercadoLibreAccount, MercadoLibreFicha } = require('../src/models');
  const { errorHandler } = require('../src/middleware/errorHandler');

  const app = express();
  app.set('trust proxy', 1);
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api', require('../src/routes'));
  app.use(errorHandler);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const sesion = (ip) => {
    let cookie = '';
    return async (metodo, ruta, cuerpo) => {
      const r = await fetch(base + ruta, { method: metodo, headers: { 'X-Forwarded-For': ip, ...(cuerpo ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
      const c = (r.headers.getSetCookie?.() || []).find((x) => x.startsWith('stockerToken='));
      if (c) cookie = c.split(';')[0];
      let json = null;
      try { json = await r.json(); } catch { /* sin cuerpo */ }
      return { status: r.status, json };
    };
  };
  const rnd = () => `10.83.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  const A = sesion(rnd());
  const B = sesion(rnd());

  const SUF = String(Date.now()).slice(-7);
  const pass = await bcrypt.hash('QaPrueba2026!', 10);
  const negocio = (n) => Business.create({ nombreNegocio: `QA Tipo ${n}`, ownerNombre: 'QA', ownerApellido: n, cuit: `208${SUF}${n === 'A' ? 1 : 2}`, email: `qa.tipo.${n.toLowerCase()}.${SUF}@stocker.test`, passwordHash: pass, fuenteFotos: 'stocker' });
  const negA = await negocio('A');
  const negB = await negocio('B');
  const producto = async (neg, sku, variantes) => {
    const p = await Product.create({ businessId: neg.id, sku, skuAgrupador: sku, titulo: `QA ${sku}`, precioMinorista: 1000, precioMayorista: 800, costo: 4000, activo: true });
    for (const [i, vr] of variantes.entries()) {
      await ProductVariant.create({ productId: p.id, businessId: neg.id, sku: `${sku}-${i + 1}`, variante1Nombre: vr.n1 ?? null, variante1Valor: vr.v1 ?? null, variante2Nombre: vr.n2 ?? null, variante2Valor: vr.v2 ?? null, codigoBarras: vr.cb ?? null, stock: 0, stockMinimo: 0, activo: true });
    }
    return p;
  };
  const pCafe = await producto(negA, `QATIPO-CAFE-${SUF}`, [{ n1: 'Peso', v1: '250gr', cb: EAN_1 }, { n1: 'Peso', v1: '500 g', cb: EAN_2 }]);
  const pAuri = await producto(negA, `QATIPO-AUR-${SUF}`, [{ cb: EAN_1 }]);
  const pRopa = await producto(negA, `QATIPO-ROPA-${SUF}`, [{ n1: 'Color', v1: 'Negro', n2: 'Talle', v2: 'M' }]);
  const pAjeno = await producto(negB, `QATIPO-B-${SUF}`, [{ n1: 'Peso', v1: '1 kg' }]);
  const pBaja = await producto(negA, `QATIPO-BAJA-${SUF}`, [{ n1: 'Peso', v1: '1 kg' }]);
  await pBaja.update({ activo: false });
  for (const p of [pCafe, pAuri, pRopa]) await ProductFoto.create({ businessId: negA.id, productId: p.id, tipo: 'general', orden: 0, clave: `s/aaaaaaaaaaaa/${String(p.id).padStart(16, 'b')}`, ancho: 800, alto: 800 });
  await BusinessLocation.create({ businessId: negA.id, nombre: 'QA Online', direccion: 'x', tipo: 'local', activo: true, abasteceOnline: true });
  await MercadoLibreAccount.create({ businessId: negA.id, mlUserId: '77', nickname: 'QATIPO', accessToken: 'x', refreshToken: 'x', tokenExpiraEn: new Date(Date.now() + 3600e3) });
  const [tokenReal, destinosReal, httpReal] = [ml.tokenValido, ml.destinosDeLaCuenta, ml.httpML];

  try {
    ml.tokenValido = async () => 'token-falso';
    ml.destinosDeLaCuenta = async () => ({ porSku: new Map() });
    ml.httpML = mlFalso;
    pub.__limpiarCache();
    const rutaFicha = (p) => `/mercadolibre/publicar/ficha/${encodeURIComponent(p.skuAgrupador)}`;

    tit('Las rutas');
    chk('entra el negocio A y el B', [200, 200], [(await A('POST', '/auth/login', { email: negA.email, password: 'QaPrueba2026!' })).status, (await B('POST', '/auth/login', { email: negB.email, password: 'QaPrueba2026!' })).status]);
    const bus2 = await A('GET', `/mercadolibre/publicar/categorias?q=${encodeURIComponent('café molido')}`);
    chk('buscar categorías: 200 con la lista', [200, 'MLA2002'], [bus2.status, bus2.json?.[0]?.categoriaId]);
    chk('buscar sin texto o con más de 120 caracteres: 400', [400, 400], [(await A('GET', '/mercadolibre/publicar/categorias?q=')).status, (await A('GET', `/mercadolibre/publicar/categorias?q=${'x'.repeat(121)}`)).status]);
    const cat2 = await A('GET', '/mercadolibre/publicar/categorias/MLA2002');
    chk('la categoría: nombre, ruta, tipo propuesto, fotos y atributos normalizados', [200, 'Café', 'otros', 4, 6], [cat2.status, cat2.json?.nombre, cat2.json?.tipoPropuesto, cat2.json?.maxFotos, cat2.json?.atributos?.length]);
    chk('un id que no es MLA…: 400; una categoría que ML no tiene: 404; sin cuenta de ML: 400', [400, 404, 400], [(await A('GET', '/mercadolibre/publicar/categorias/abc')).status, (await A('GET', '/mercadolibre/publicar/categorias/MLA9998')).status, (await B('GET', '/mercadolibre/publicar/categorias/MLA2002')).status]);
    chk('ML caída: 502', 502, await (async () => { ml.httpML = { get: async () => { throw Object.assign(new Error('x'), { response: { status: 500, data: { message: 'caído' } } }); } }; const r = await A('GET', '/mercadolibre/publicar/categorias/MLA2005'); ml.httpML = mlFalso; return r.status; })());

    const axios401 = () => Object.assign(new Error('Request failed with status code 401'), { isAxiosError: true, status: 401, response: { status: 401, data: {} } });
    chk('un 401 de ML (axios trae status) no sale como 401 de Stocker, que cierra la sesión: 502 al buscar, leer y guardar', [502, 502, 502], await (async () => {
      ml.httpML = { get: async () => { throw axios401(); } };
      const r = [(await A('GET', '/mercadolibre/publicar/categorias/MLA2006')).status, (await A('GET', `/mercadolibre/publicar/categorias?q=cafe`)).status, (await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA2007' })).status];
      ml.httpML = mlFalso; return r;
    })());

    tit('La ficha: guardar y leer');
    const g = await A('GET', rutaFicha(pCafe));
    chk('sin ficha guardada: es ropa, como todo lo que ya existía', [200, 'ropa', false, {}, []], [g.status, g.json?.tipo, g.json?.guardada, g.json?.atributos, g.json?.garantia]);
    chk('un producto que no existe, está dado de baja o es de otro negocio: 404', [404, 404, 404], [(await A('GET', '/mercadolibre/publicar/ficha/NOEXISTE')).status, (await A('GET', rutaFicha(pBaja))).status, (await A('GET', rutaFicha(pAjeno))).status]);
    const malo = await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA2002', atributos: { COFFEE_FORMAT: { value_id: '999' }, BRAND: { value_name: 'x'.repeat(30) }, NET_WEIGHT: { value_name: 'mucho' }, GTIN: { value_name: EAN_1 }, INVENTADO: { value_name: 'a' } } });
    chk('un valor fuera de la lista, un texto largo, un peso sin sentido, el GTIN y un atributo que no existe: 400 FICHA_INVALIDA con un mensaje por campo',
      [400, 'FICHA_INVALIDA', ['BRAND', 'COFFEE_FORMAT', 'GTIN', 'INVENTADO', 'NET_WEIGHT']], [malo.status, malo.json?.codigo, Object.keys(malo.json?.campos || {}).sort()]);
    chk('y no guardó nada', 0, await MercadoLibreFicha.count({ where: { businessId: negA.id } }));
    chk('sin categoría, o con una que ML no tiene: 400 en categoriaId', [400, ['categoriaId'], 400, ['categoriaId']], [(await A('PUT', rutaFicha(pCafe), { tipo: 'otros' })).status, Object.keys((await A('PUT', rutaFicha(pCafe), { tipo: 'otros' })).json?.campos || {}), (await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA9998' })).status, Object.keys((await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA9998' })).json?.campos || {})]);
    const dobleEje = await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA2002', ejes: { peso: 'NET_WEIGHT', 'peso neto': 'NET_WEIGHT' } });
    chk('el mismo atributo en dos ejes: 400 y no guarda', [400, ['ejes.peso neto'], 0], [dobleEje.status, Object.keys(dobleEje.json?.campos || {}), await MercadoLibreFicha.count({ where: { businessId: negA.id } })]);
    chk('un tipo que no es ropa ni otros: 400', 400, (await A('PUT', rutaFicha(pCafe), { tipo: 'electro' })).status);
    const incompleto = await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA2002', atributos: { BRAND: { value_name: ' Cabrales ' } } });
    chk('se guarda aunque falten obligatorios, y dice cuáles faltan', [200, 'otros', 'MLA2002', 'Cabrales', true, ['COFFEE_FORMAT']], [incompleto.status, incompleto.json?.tipo, incompleto.json?.categoriaId, incompleto.json?.atributos?.BRAND?.value_name, incompleto.json?.guardada, (incompleto.json?.faltan || []).map((x) => x.campo)]);
    chk('el peso no figura como faltante: lo cubre cada variante', false, (incompleto.json?.faltan || []).some((x) => x.campo === 'NET_WEIGHT'));
    const completo = await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA2002', atributos: { BRAND: { value_name: 'Cabrales' }, COFFEE_FORMAT: { value_name: 'molido' } } });
    chk('completa: el formato se escribe por nombre y se guarda con su id; no falta nada', ['Cabrales', '100', []], [completo.json?.atributos?.BRAND?.value_name, completo.json?.atributos?.COFFEE_FORMAT?.value_id, completo.json?.faltan]);
    chk('un atributo vacío lo borra', [undefined, ['BRAND']], await (async () => { const r = await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA2002', atributos: { BRAND: '', COFFEE_FORMAT: { value_id: '100' } } }); return [r.json?.atributos?.BRAND, (r.json?.faltan || []).map((x) => x.campo).filter((x) => x === 'BRAND')]; })());
    await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA2002', atributos: { BRAND: { value_name: 'Cabrales' } }, garantia: [{ id: 'WARRANTY_TYPE', value_name: 'Garantía del vendedor' }], ejes: { Peso: 'NET_WEIGHT' } });
    chk('la garantía y los ejes (con la clave sin mayúsculas) se guardan', [[{ id: 'WARRANTY_TYPE', value_name: 'Garantía del vendedor' }], { peso: 'NET_WEIGHT' }], (({ garantia, ejes }) => [garantia, ejes])((await A('GET', rutaFicha(pCafe))).json));
    chk('un eje hacia un atributo que la categoría no tiene, o una garantía rara: 400', [400, 400], [(await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA2002', ejes: { peso: 'NADA' } })).status, (await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA2002', garantia: [{ id: 'OTRA', value_name: 'x' }] })).status]);
    chk('el negocio B no ve ni toca la ficha del A', 404, (await B('PUT', rutaFicha(pCafe), { tipo: 'ropa' })).status);
    const cambio = await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA2003', atributos: { BRAND: { value_name: 'Cabrales' }, COFFEE_FORMAT: { value_id: '100' } } });
    chk('cambiar de categoría descarta lo que la nueva no tiene y avisa', [200, ['COFFEE_FORMAT'], ['BRAND']], [cambio.status, cambio.json?.descartados, Object.keys(cambio.json?.atributos || {})]);
    const vuelta = await A('PUT', rutaFicha(pCafe), { tipo: 'otros', categoriaId: 'MLA2002', atributos: { BRAND: { value_name: 'Cabrales' }, COFFEE_FORMAT: { value_id: '100' } } });
    chk('y se puede volver', [200, []], [vuelta.status, vuelta.json?.faltan]);
    const filas = await MercadoLibreFicha.count({ where: { businessId: negA.id, skuAgrupador: pCafe.skuAgrupador } });
    chk('una sola fila por producto', 1, filas);

    tit('La vista previa y validar de punta a punta');
    pub.__limpiarCache();
    await A('PUT', rutaFicha(pAuri), { tipo: 'otros', categoriaId: 'MLA3003', atributos: { BRAND: { value_name: 'Sonic' }, MODEL: { value_name: 'S-100' } } });
    const vp = await pub.vistaPrevia(negA.id, { productos: [{ skuAgrupador: pCafe.skuAgrupador, tipo: 'ropa' }, { skuAgrupador: pAuri.skuAgrupador }] });
    chk('sin publicación modelo: la vista sale, con modelo null', [null, 'stocker'], [vp.modelo, vp.fuenteFotos]);
    const vC = vp.productos[0];
    const vA = vp.productos[1];
    chk('café: tipo otros, categoría, dos variantes publicables con su peso', ['otros', 'Café', 2, ['250gr', '500 g'], []], [vC.tipo, vC.categoria.nombre, vC.publicables, vC.variantes.map((x) => x.ejesTexto), vC.problemas]);
    chk('el "tipo" que mande la pantalla se ignora: manda lo guardado', 'otros', vC.tipo);
    chk('electrónica: publicable con sus fotos generales (por la ficha guardada)', [[], 1, 1], [vA.problemas, vA.publicables, vA.variantes[0].fotos.length]);
    chk('la ropa sin modelo: 400 que lo explica, con su SKU', [400, true], await pub.vistaPrevia(negA.id, { productos: [{ skuAgrupador: pRopa.skuAgrupador }] }).then(() => [0], (e) => [e.status, e.message.includes('Elegí una publicación modelo') && e.message.includes(pRopa.skuAgrupador)]));
    chk('un id de modelo que no es un id: 400', 400, await pub.vistaPrevia(negA.id, { modeloItemId: 'xx', productos: [{ skuAgrupador: pCafe.skuAgrupador }] }).then(() => 0, (e) => e.status));
    // Una categoría que se cae: el producto sigue, bloqueado y con el motivo.
    pub.__limpiarCache();
    await MercadoLibreFicha.update({ categoriaId: 'MLA5555' }, { where: { businessId: negA.id, skuAgrupador: pAuri.skuAgrupador } });
    const vRota = (await pub.vistaPrevia(negA.id, { productos: [{ skuAgrupador: pAuri.skuAgrupador }, { skuAgrupador: pCafe.skuAgrupador }] })).productos;
    chk('una categoría que ML no devuelve bloquea a ese producto y no al resto', [['CATEGORIA_ILEGIBLE'], 0, 2], [vRota[0].problemas.map((p) => p.codigo), vRota[0].publicables, vRota[1].publicables]);
    await MercadoLibreFicha.update({ categoriaId: 'MLA3003' }, { where: { businessId: negA.id, skuAgrupador: pAuri.skuAgrupador } });
    pub.__limpiarCache();
    posts.length = 0;
    const val = await pub.validar(negA.id, { productos: [{ skuAgrupador: pCafe.skuAgrupador }, { skuAgrupador: pAuri.skuAgrupador }] });
    chk('validar manda los ítems a /items/validate y a ninguno lo marca "sin validar" (eso es sólo de la ropa sin guía)', [3, 3, [false, false, false]], [posts.length, Object.keys(val.porSku).length, Object.values(val.porSku).map((x) => Boolean(x.sinValidar))]);
    chk('lo que se valida es lo que se publicaría: categoría de la ficha, SELLER_SKU', [true, true], [posts.every(([url]) => url.endsWith('/items/validate')), posts.some(([, c]) => c.category_id === 'MLA3003' && c.attributes.some((a) => a.id === 'SELLER_SKU' && a.value_name === `${pAuri.sku}-1`))]);
    // Publicar de verdad: la tanda crea un ítem por variante y no toca guías.
    posts.length = 0;
    mlFalso.post = async (url, cuerpo) => { posts.push([url, cuerpo]); return { data: { id: `MLA${900 + posts.length}`, permalink: 'https://ml/x' } }; };
    mlFalso.put = async () => ({ data: {} });
    const res = await pub.publicar(negA.id, { productos: [{ skuAgrupador: pCafe.skuAgrupador }] });
    chk('publicar: 2 ítems del café, mismo family_name, y la ropa/guías sin tocar', [2, 2, 1, 0], [res.publicadas, posts.length, new Set(posts.map(([, c]) => c.family_name)).size, posts.filter(([u]) => /chart|size/i.test(u)).length]);
  } finally {
    ml.tokenValido = tokenReal; ml.destinosDeLaCuenta = destinosReal; ml.httpML = httpReal;
    // Limpieza: sólo lo mío, por id exacto.
    const sinFallar = (p) => p.catch((e) => console.log(`  (limpieza: ${e.message.slice(0, 80)})`));
    const productos = [pCafe, pAuri, pRopa, pAjeno, pBaja].map((p) => p.id);
    await sinFallar(MercadoLibreFicha.destroy({ where: { businessId: [negA.id, negB.id] } }));
    await sinFallar(require('../src/models').MercadoLibreLink.destroy({ where: { businessId: negA.id } }));
    await sinFallar(ProductFoto.destroy({ where: { productId: productos } }));
    await sinFallar(ProductVariant.destroy({ where: { productId: productos } }));
    await sinFallar(Product.destroy({ where: { id: productos } }));
    await sinFallar(MercadoLibreAccount.destroy({ where: { businessId: negA.id } }));
    await sinFallar(BusinessLocation.destroy({ where: { businessId: negA.id, nombre: 'QA Online' } }));
    await sinFallar(Business.destroy({ where: { id: [negA.id, negB.id] } }));
    server.close();
  }

  console.log(`\nPasaron ${ok} de ${ok + ko}`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
