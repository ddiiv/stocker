/*
 * La guía de talles nativa de ML armada desde la de isu: mapeo de medidas,
 * valores, reuso por hash, filas por talle, control de igualdad y vista previa.
 *
 * Todo con un `http` simulado y la tabla de guías en memoria: no toca ML ni la base.
 *
 * Uso:  node scripts/test-ml-guias.cjs
 */
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://nadie@127.0.0.1:1/no_conectar';
const assert = require('assert');
const g = require('../src/services/mercadolibreGuiasService');
const s = require('../src/services/mercadolibrePublicarService');
const { MercadoLibreGuia } = require('../src/models');

let ok = 0;
const chk = (t, esperado, obtenido) => {
  assert.deepStrictEqual(obtenido, esperado, t);
  ok += 1;
  console.log(`  ✓ ${t}`);
};
const tit = (t) => console.log(`\n${t}`);

// ── ML falso ──────────────────────────────────────────────────────
const attr = (id, name, extra = {}) => ({ id, name, value_type: 'number_unit', tags: ['required'], ...extra });
const specsFalsas = {
  groups: [
    { id: 'CLOTHING_MEASURE', components: [{ attributes: [
      // Como en la respuesta real de ML: sólo el ancho de pecho es obligatorio en remeras.
      attr('GARMENT_CHEST_WIDTH_FROM', 'Ancho de pecho'), attr('GARMENT_CHEST_WIDTH_TO', 'Ancho de pecho', { tags: [] }),
      attr('GARMENT_LENGTH_FROM', 'Largo de la prenda', { tags: [] }), // sin _TO: no admite rango
      attr('GARMENT_SHOULDER_WIDTH_FROM', 'Ancho de hombros', { tags: [] }), attr('GARMENT_SHOULDER_WIDTH_TO', 'Ancho de hombros', { tags: [] }),
      attr('CHEST_CIRCUMFERENCE_FROM', 'Contorno de pecho', { tags: ['BODY_MEASURE', 'required'] }), attr('CHEST_CIRCUMFERENCE_TO', 'Contorno de pecho', { tags: ['BODY_MEASURE'] }),
      attr('WAIST_FROM', 'Cintura', { tags: ['BODY_MEASURE'] }),
    ] }] },
    { id: 'OTROS', attributes: [
      attr('SIZE', 'Talle', { value_type: 'string' }),
      attr('T_SHIRTS_FILTRABLE_SIZE', 'Talle filtrable', { value_type: 'list', values: [{ id: '1', name: 'S' }, { id: '2', name: 'XXL' }, { id: '3', name: '3XL' }, { id: '4', name: 'M' }] }),
      attr('GENDER', 'Género', { value_type: 'list' }),
      attr('BRAND', 'Marca', { value_type: 'string' }),
    ] },
  ],
};

function mlFalso() {
  const charts = new Map();
  const log = { posts: [], gets: [] };
  const http = {
    get: async (url) => {
      log.gets.push(url);
      if (url.endsWith('/technical_specs')) return { data: specsFalsas };
      const id = url.split('/catalog/charts/')[1];
      if (charts.has(id)) return { data: charts.get(id) };
      throw Object.assign(new Error('404'), { response: { status: 404, data: { message: 'not found' } } });
    },
    post: async (url, cuerpo) => {
      if (url.endsWith('/technical_specs')) { log.specs = cuerpo; return { data: specsFalsas }; }
      log.posts.push(cuerpo);
      if (url.endsWith('/rows')) {
        const c = charts.get(url.split('/catalog/charts/')[1].replace('/rows', ''));
        c.rows.push({ id: `${c.id}:${c.rows.length + 1}`, attributes: cuerpo.attributes });
        return { data: {} };
      }
      const id = `C${charts.size + 1}`;
      charts.set(id, { id, names: cuerpo.names, rows: cuerpo.rows.map((r, i) => ({ id: `${id}:${i + 1}`, attributes: r.attributes })) });
      return { data: { id } };
    },
  };
  return { http, charts, log };
}

// La tabla de guías, en memoria.
const tabla = [];
MercadoLibreGuia.findOne = async ({ where }) => tabla.find((f) => f.businessId === where.businessId && f.hash === where.hash) || null;
MercadoLibreGuia.create = async (f) => { tabla.push({ ...f, id: tabla.length + 1 }); return f; };
MercadoLibreGuia.findAll = async ({ where }) => {
  const like = Object.getOwnPropertySymbols(where.nombre).map((k) => where.nombre[k])[0].replace(/%$/, '').replace(/\\(.)/g, '$1');
  return tabla.filter((f) => f.businessId === where.businessId && f.dominio === where.dominio && f.nombre.startsWith(like)).sort((a, b) => b.id - a.id);
};

const guiaIsu = {
  nombre: 'Remera Clásica (Hombre)', tipo: 'adulto',
  medidas: [{ clave: 'a', nombre: 'Ancho Pecho', tipo: 'libre' }, { clave: 'b', nombre: 'Largo total', tipo: 'libre' }, { clave: 'c', nombre: 'Ancho hombro', tipo: 'libre' }],
  filas: [{ talle: 'S', valores: [[50, 50], [68, 68], [42, 44]] }, { talle: 'XXL', valores: [[56, 56], null, [46, 46]] }, { talle: '3XL', valores: [[58.5, 60], [75, 75], null] }],
  nota: null,
};
const modelo = {
  dominio: 'T_SHIRTS', tipo: 'gold_special', tresCuotas: false, maxFotos: 10, genero: 'Hombre', saleTerms: [], envio: { mode: 'me2' },
  atributos: [{ id: 'GENDER', value_id: '339665', value_name: 'Hombre' }, { id: 'BRAND', value_name: 'Isuwaya' }],
};

(async () => {
  tit('Mapeo de nombres de medida');
  const sp = g.analizarEspecificaciones(specsFalsas);
  const mapea = (n) => g.medidaDeMl(n, sp.medidas)?.id ?? null;
  chk('"Ancho de pecho" por nombre normalizado', 'GARMENT_CHEST_WIDTH', mapea('Ancho de pecho'));
  chk('alias viejo "Ancho Pecho"', 'GARMENT_CHEST_WIDTH', mapea('Ancho Pecho'));
  chk('alias "Largo Prenda" y "Largo total" → largo de la prenda', ['GARMENT_LENGTH', 'GARMENT_LENGTH'], [mapea('Largo Prenda'), mapea('Largo total')]);
  chk('alias "Ancho hombro" → ancho de hombros', 'GARMENT_SHOULDER_WIDTH', mapea('Ancho hombro'));
  chk('con tildes y mayúsculas', 'GARMENT_CHEST_WIDTH', mapea('ÁNCHO DE PECHO'));
  chk('"Contorno de pecho" se rechaza aunque ML tenga ese nombre', null, mapea('Contorno de pecho'));
  chk('"Cont. Pierna", "Pecho" y "Cintura" a secas se rechazan', [null, null, null], [mapea('Cont. Pierna'), mapea('Pecho'), mapea('Cintura')]);
  chk('sin equivalente: null', null, mapea('Ancho de manga raglan'));
  chk('el dominio tiene _TO sólo en las que lo tienen', [true, false], [sp.medidas.get('GARMENT_CHEST_WIDTH').hasta != null, sp.medidas.get('GARMENT_LENGTH').hasta != null]);
  chk('el talle de la fila es una lista: va el id del valor', ['T_SHIRTS_FILTRABLE_SIZE', ['BRAND']], [sp.filaRequeridos[0].id, sp.guiaRequeridos.map((a) => a.id).filter((i) => i !== 'GENDER')]);

  tit('Nombres reales de ML (technical_specs del 2026-11-30)');
  {
    const real = (id, name) => ({ id, name, value_type: 'number_unit', tags: ['CLOTHING_MEASURE', ...(id === 'GARMENT_HIP_WIDTH_FROM' ? ['required'] : [])] });
    const spReal = g.analizarEspecificaciones({ input: { groups: [{ components: [{ attributes: [
      real('GARMENT_HIP_WIDTH_FROM', 'Ancho de cadera de la prenda desde'), real('GARMENT_HIP_WIDTH_TO', 'Ancho de cadera de la prenda hasta'),
      real('GARMENT_WAIST_WIDTH_FROM', 'Ancho de la cintura de la prenda desde'), real('GARMENT_LENGTH_FROM', 'Largo de la prenda desde'),
      real('GARMENT_THIGH_WIDTH_FROM', 'Ancho de muslo de prenda desde'), real('GARMENT_FRONT_RISE_FROM', 'Tiro delantero de prenda desde'),
      real('GARMENT_SHOULDER_WIDTH_FROM', 'Ancho del hombro de la prenda desde'), real('GARMENT_SLEEVE_LENGTH_FROM', 'Largo de la manga de la prenda desde'),
      { id: 'HIP_CIRCUMFERENCE_FROM', name: 'Circunferencia de cadera desde', value_type: 'number_unit', tags: ['BODY_MEASURE', 'required'] },
    ] }] }] } });
    const de = (n) => g.medidaDeMl(n, spReal.medidas)?.id ?? null;
    chk('isu ↔ ML con los nombres reales', ['GARMENT_WAIST_WIDTH', 'GARMENT_HIP_WIDTH', 'GARMENT_LENGTH', 'GARMENT_THIGH_WIDTH', 'GARMENT_FRONT_RISE', 'GARMENT_SHOULDER_WIDTH', 'GARMENT_SLEEVE_LENGTH', 'GARMENT_LENGTH', 'GARMENT_SHOULDER_WIDTH'],
      ['Ancho de cintura', 'Ancho de cadera', 'Largo de la prenda', 'Ancho de muslo', 'Tiro', 'Ancho de hombros', 'Largo de manga', 'Largo total', 'Ancho hombro'].map(de));
    chk('las medidas del cuerpo no se toman (contorno, circunferencia)', [null, false], [de('Contorno de cadera'), spReal.medidas.has('HIP_CIRCUMFERENCE')]);
    const sinCadera = g.armarGuia({ guiaIsu: { nombre: 'X', medidas: [{ nombre: 'Ancho de cintura' }], filas: [{ talle: 'S', valores: [[40, 40]] }] }, dominio: 'PANTS', specs: spReal, modelo });
    chk('falta la medida que ML exige (cadera en pantalones): se avisa', true, sinCadera.problemas.some((p) => p.codigo === 'MEDIDA_REQUERIDA_ML'));
    const huecos = g.armarGuia({ guiaIsu: { nombre: 'X', medidas: [{ nombre: 'Ancho de cadera' }], filas: [{ talle: 'S', valores: [[50, 50]] }, { talle: 'M', valores: [null] }] }, dominio: 'PANTS', specs: spReal, modelo });
    chk('la exigida vacía en un talle: se avisa cuál', true, huecos.problemas.some((p) => p.codigo === 'MEDIDA_REQUERIDA_ML' && p.mensaje.includes('M')));
  }

  tit('Valores y nombre');
  const arm = g.armarGuia({ guiaIsu, dominio: 'T_SHIRTS', specs: sp, modelo });
  chk('sin problemas', [], arm.problemas.map((p) => p.mensaje));
  const fila = (t) => arm.payload.rows[arm.talles.indexOf(t)].attributes;
  const v = (t, id) => fila(t).find((a) => a.id === id)?.values[0];
  chk('valor simple [a, a]: sólo _FROM, con name y struct', [{ name: '50 cm', struct: { number: 50, unit: 'cm' } }, undefined], [v('S', 'GARMENT_CHEST_WIDTH_FROM'), v('S', 'GARMENT_CHEST_WIDTH_TO')]);
  chk('rango [a, b]: _FROM = a y _TO = b (con decimales)', [{ name: '58.5 cm', struct: { number: 58.5, unit: 'cm' } }, { name: '60 cm', struct: { number: 60, unit: 'cm' } }], [v('3XL', 'GARMENT_CHEST_WIDTH_FROM'), v('3XL', 'GARMENT_CHEST_WIDTH_TO')]);
  chk('null: no se manda ese atributo en esa fila', [false, false], [fila('2XL').some((a) => a.id === 'GARMENT_LENGTH_FROM'), fila('3XL').some((a) => a.id.startsWith('GARMENT_SHOULDER'))]);
  chk('el SIZE se escribe como en las publicaciones (2XL) y el FILTRABLE_SIZE va por id (XXL)', [{ name: '2XL' }, { id: '2' }], [v('2XL', 'SIZE'), v('2XL', 'T_SHIRTS_FILTRABLE_SIZE')]);
  chk('cuerpo: dominio, sitio, tipo, género', ['T_SHIRTS', 'MLA', 'CLOTHING_MEASURE', [{ id: 'GENDER', values: [{ id: '339665', name: 'Hombre' }] }, { id: 'BRAND', values: [{ name: 'Isuwaya' }] }]], [arm.payload.domain_id, arm.payload.site_id, arm.payload.measure_type, arm.payload.attributes]);
  chk('nombre: ISU + nombre limpio + 6 del hash, ≤ 60 y sólo letras, números y espacios', [true, true], [/^ISU REMERA CLASICA HOMBRE [0-9a-f]{6}$/.test(arm.nombre), arm.nombre.length <= 60]);
  const largo = g.armarGuia({ guiaIsu: { ...guiaIsu, nombre: 'X'.repeat(100) }, dominio: 'T_SHIRTS', specs: sp, modelo }).nombre;
  chk('un nombre largo se recorta a 60', 60, largo.length);
  const rango = g.armarGuia({ guiaIsu: { ...guiaIsu, filas: [{ talle: 'S', valores: [[50, 50], [68, 70], [42, 44]] }] }, dominio: 'T_SHIRTS', specs: sp, modelo });
  chk('rango en una medida sin _TO: problema', ['MEDIDA_SIN_RANGO_ML'], rango.problemas.map((p) => p.codigo));
  const mala = g.armarGuia({ guiaIsu: { ...guiaIsu, medidas: [{ nombre: 'Contorno de pecho' }, { nombre: 'Largo total' }, { nombre: 'Cintura' }] }, dominio: 'T_SHIRTS', specs: sp, modelo });
  chk('las medidas que ML no acepta quedan sólo para isu, sin problema', [['Contorno de pecho', 'Cintura'], false], [mala.soloIsu, mala.problemas.some((p) => p.codigo === 'MEDIDA_SIN_EQUIVALENTE_ML')]);
  chk('y sin ancho de pecho, que ML exige en remeras', true, mala.problemas.some((p) => p.codigo === 'MEDIDA_REQUERIDA_ML'));
  const otroValor = g.armarGuia({ guiaIsu: { ...guiaIsu, filas: [{ ...guiaIsu.filas[0], valores: [[51, 51], [68, 68], [42, 44]] }, ...guiaIsu.filas.slice(1)] }, dominio: 'T_SHIRTS', specs: sp, modelo });
  const conExtra = g.armarGuia({ guiaIsu: { ...guiaIsu, medidas: [...guiaIsu.medidas, { nombre: 'Ancho Bota' }], filas: guiaIsu.filas.map((f) => ({ ...f, valores: [...f.valores, [16, 16]] })) }, dominio: 'T_SHIRTS', specs: sp, modelo });
  chk('una medida de más: no va a ML, mismas filas y mismo hash', [[], ['Ancho Bota'], JSON.stringify(arm.payload.rows), arm.hash], [conExtra.problemas, conExtra.soloIsu, JSON.stringify(conExtra.payload.rows), conExtra.hash]);
  chk('mismo contenido, mismo hash; un valor distinto, otro hash', [true, false], [g.armarGuia({ guiaIsu, dominio: 'T_SHIRTS', specs: sp, modelo }).hash === arm.hash, otroValor.hash === arm.hash]);

  tit('Resolver: simular no crea, publicar crea una vez, el resto reusa');
  const { http, charts, log } = mlFalso();
  const datos = new Map([['REM', { titulo: 'Remera', costo: 5000, genero: 'Hombre', variantes: [
    { sku: 'REM-N-S', color: 'negro', talle: 'S', stock: 3, costo: null },
    { sku: 'REM-N-2XL', color: 'negro', talle: '2xl', stock: 3, costo: null },
    { sku: 'REM-N-XS', color: 'negro', talle: 'XS', stock: 3, costo: null },
  ] }], ['OTRA', { titulo: 'Otra remera', costo: 5000, genero: 'Hombre', variantes: [{ sku: 'OTRA-N-S', color: 'negro', talle: 'S', stock: 1, costo: null }] }]]);
  const productos = [{ skuAgrupador: 'REM' }, { skuAgrupador: 'OTRA' }];
  const guiasIsu = new Map([['REM-N-S', guiaIsu], ['REM-N-2XL', guiaIsu], ['REM-N-XS', guiaIsu], ['OTRA-N-S', guiaIsu]]);
  const resolver = (crearDe, extra = {}) => s.resolverGuias({ businessId: 1, productos, datos, guiasIsu, modeloDe: () => modelo, headers: {}, http, crearDe, ...extra });
  s.__limpiarCache();

  const previa = await resolver(new Set());
  chk('vista previa: dice que crearía y no manda ningún POST', ['crear', 0, 0], [previa.get('REM').accion, log.posts.length, tabla.length]);
  chk('la vista previa ya conoce los talles de la guía', '2XL', previa.get('REM').nombres.XXL);
  chk('la ficha de la guía se pide por POST con el género y la marca del modelo (con GET ML no da las medidas)', [['GENDER', 'BRAND'], '339665'], [log.specs.attributes.map((x) => x.id), log.specs.attributes[0].values[0].id]);

  const real = await resolver(new Set(['REM', 'OTRA']));
  chk('al publicar se crea UNA guía para los dos productos que la comparten', [1, 1, 'creada', 'creada'], [log.posts.length, tabla.length, real.get('REM').accion, real.get('OTRA').accion]);
  chk('se guarda hash → chart_id y dominio', [arm.hash, 'T_SHIRTS', 'C1'], [tabla[0].hash, tabla[0].dominio, tabla[0].chartId]);
  chk('las filas creadas dan los ids para SIZE_GRID_ROW_ID', { S: 'C1:1', XXL: 'C1:2', '3XL': 'C1:3' }, real.get('REM').filas);

  const otra = await resolver(new Set(['REM']));
  chk('mismo hash: reusa, no crea otra', ['reusar', 'C1', 1], [otra.get('REM').accion, otra.get('REM').chartId, log.posts.length]);
  const simulada = await resolver(new Set());
  chk('simular con la guía ya creada: la reusa y no crea', ['reusar', 1], [simulada.get('REM').accion, log.posts.length]);

  const guiaNueva = { ...guiaIsu, filas: [{ talle: 'S', valores: [[50, 50], [68, 68], [42, 44]] }, ...guiaIsu.filas.slice(1, 3).map((f) => ({ ...f, valores: [[57, 57], f.valores[1], f.valores[2]] }))] };
  const nueva = await resolver(new Set(['REM']), { guiasIsu: new Map([['REM-N-S', guiaNueva]]), productos: [{ skuAgrupador: 'REM' }] });
  chk('otro hash (un valor cambió): crea otra guía', ['creada', 'C2', 2, 2], [nueva.get('REM').accion, nueva.get('REM').chartId, log.posts.length, tabla.length]);

  tit('Talles que se agregan después: la guía de ML crece, no se duplica');
  const conM = { ...guiaIsu, filas: [guiaIsu.filas[0], { talle: 'M', valores: [[52, 52], [70, 70], [43, 43]] }, ...guiaIsu.filas.slice(1)] };
  const soloRem = { guiasIsu: new Map([['REM-N-S', conM]]), productos: [{ skuAgrupador: 'REM' }] };
  const postsAntes = log.posts.length;
  const vistaM = await resolver(new Set(), soloRem);
  chk('vista previa: ampliaría la guía C1 con el M, sin escribir', ['ampliar', 'C1', ['M'], postsAntes], [vistaM.get('REM').accion, vistaM.get('REM').chartId, vistaM.get('REM').nuevos, log.posts.length]);
  const ampliada = await resolver(new Set(['REM']), soloRem);
  chk('al publicar suma la fila del M a C1 (no crea C3) y la fila vieja sigue igual', ['ampliada', 'C1', 'C1:4', 'C1:1', postsAntes + 1], [ampliada.get('REM').accion, ampliada.get('REM').chartId, ampliada.get('REM').filas.M, ampliada.get('REM').filas.S, log.posts.length]);
  const otraVez = await resolver(new Set(['REM']), soloRem);
  chk('la próxima vez la reusa tal cual', ['reusar', 'C1'], [otraVez.get('REM').accion, otraVez.get('REM').chartId]);
  const nativa = { id: 'X', genero: 'Mujer', medidas: { S: {} }, filas: {}, nombres: {} };
  chk('con otro género no se amplía', null, g.puedeAmpliar({ esperado: { S: {}, M: {} }, nombresMedida: {}, idsMedida: new Set(), genero: 'Hombre' }, nativa));

  tit('SIN_GUIA_ISU y problemas de la guía');
  const sinGuia = await resolver(new Set(['REM']), { guiasIsu: new Map([['REM-N-S', null]]) });
  chk('producto sin guía en isu', ['SIN_GUIA_ISU', 3], [sinGuia.get('REM').problemas[0].codigo, log.posts.length]);
  const sinEquiv = await resolver(new Set(['REM']), { guiasIsu: new Map([['REM-N-S', { ...guiaIsu, medidas: [{ nombre: 'Contorno de pecho' }, { nombre: 'Largo total' }, { nombre: 'Ancho hombro' }] }]]) });
  chk('sin la medida que ML exige: no crea nada', ['MEDIDA_REQUERIDA_ML', 3], [sinEquiv.get('REM').problemas[0].codigo, log.posts.length]);

  tit('Control de igualdad contra la guía que tiene ML');
  charts.get('C1').rows[0].attributes.find((a) => a.id === 'GARMENT_CHEST_WIDTH_FROM').values[0] = { name: '52 cm', struct: { number: 52, unit: 'cm' } };
  const distinta = await resolver(new Set());
  const dp = distinta.get('REM').problemas[0];
  chk('GUIA_ML_DISTINTA dice talle y medida', ['GUIA_ML_DISTINTA', true, true, true], [dp.codigo, /Talle S/.test(dp.mensaje), /Ancho Pecho/.test(dp.mensaje), /isu 50 y Mercado Libre 52/.test(dp.mensaje)]);
  { const c = charts.get('C1'); c.rows = c.rows.filter((r) => r.attributes.find((x) => x.id === 'SIZE').values[0].name !== '3XL'); }
  const sinFila = await resolver(new Set());
  chk('un talle de menos en ML también se avisa', true, /Talle 3XL/.test(sinFila.get('REM').problemas[0].mensaje));
  const errorLeer = await resolver(new Set(), { http: { get: async (u) => { if (u.includes('/technical_specs')) return { data: specsFalsas }; throw Object.assign(new Error('x'), { response: { status: 500, data: { message: 'caído' } } }); } } });
  chk('si ML no deja leer la guía, no se publica', 'GUIA_ML_ILEGIBLE', errorLeer.get('REM').problemas[0].codigo);

  tit('Vista y cuerpo del ítem');
  charts.get('C1').rows[0].attributes.find((a) => a.id === 'GARMENT_CHEST_WIDTH_FROM').values[0] = { name: '50 cm', struct: { number: 50, unit: 'cm' } };
  charts.get('C1').rows.push({ id: 'C1:3', attributes: [{ id: 'SIZE', values: [{ name: '3XL' }] }, { id: 'GARMENT_CHEST_WIDTH_FROM', values: [{ name: '58.5 cm', struct: { number: 58.5, unit: 'cm' } } ] }, { id: 'GARMENT_CHEST_WIDTH_TO', values: [{ name: '60 cm', struct: { number: 60, unit: 'cm' } }] }, { id: 'GARMENT_LENGTH_FROM', values: [{ name: '75 cm', struct: { number: 75, unit: 'cm' } }] }] });
  { const c = charts.get('C1'); c.rows = c.rows.filter((r) => r.attributes.find((x) => x.id === 'SIZE').values[0].name !== 'M'); } // la fila que sumó la prueba de ampliar
  const buena = await resolver(new Set());
  chk('vuelve a coincidir', 'reusar', buena.get('REM').accion);
  const fotos = new Map(['REM-N-S', 'REM-N-2XL', 'REM-N-XS', 'OTRA-N-S'].map((k) => [k, { urls: ['https://f/1.jpg'], autos: 0 }]));
  const vista = s.armarVista({ productos, datos, parametros: s.PARAMETROS_POR_DEFECTO, modelo, fotos, publicados: new Map(), guias: buena });
  const por = Object.fromEntries(vista[0].variantes.map((x) => [x.sku, x]));
  chk('2xl de la variante ↔ fila 2XL de la guía', ['C1:2', '2XL', true], [por['REM-N-2XL'].filaGuia, por['REM-N-2XL'].talleGuia, por['REM-N-2XL'].publicable]);
  chk('talle que no está en la guía de isu', [['TALLE_FUERA_DE_GUIA'], false], [por['REM-N-XS'].problemas.map((p) => p.codigo), por['REM-N-XS'].publicable]);
  const item = s.armarItem({ modelo, producto: vista[0], variante: por['REM-N-2XL'] });
  const a = (id) => item.attributes.find((x) => x.id === id)?.value_name;
  chk('SIZE_GRID_ID y SIZE_GRID_ROW_ID son de la guía creada, y el SIZE coincide con la fila', ['C1', 'C1:2', '2XL'], [a('SIZE_GRID_ID'), a('SIZE_GRID_ROW_ID'), a('SIZE')]);
  tit('Publicaciones que ya existen: qué cambiarle a cada una');
  const it = (attrs) => ({ id: 'MLA1', attributes: Object.entries(attrs).map(([id, value_name]) => ({ id, value_name })) });
  chk('sin guía: le pone guía y fila, el talle 2XL queda igual', ['cambiaría', [{ id: 'SIZE_GRID_ID', value_name: 'C1' }, { id: 'SIZE_GRID_ROW_ID', value_name: 'C1:2' }]], [s.guiaDeItem(it({ SIZE: '2XL' }), buena.get('REM')).estado, s.guiaDeItem(it({ SIZE: '2XL' }), buena.get('REM')).cambios]);
  chk('con la guía y la fila correctas: al día', 'al día', s.guiaDeItem(it({ SIZE: '2XL', SIZE_GRID_ID: 'C1', SIZE_GRID_ROW_ID: 'C1:2' }), buena.get('REM')).estado);
  chk('talle escrito distinto: también se le pone el de la fila', { id: 'SIZE', value_name: '2XL' }, s.guiaDeItem(it({ SIZE: 'xxl', SIZE_GRID_ID: 'C1', SIZE_GRID_ROW_ID: 'C1:2' }), buena.get('REM')).cambios[0]);
  chk('talle que falta medir: no se toca', 'sin fila', s.guiaDeItem(it({ SIZE: 'XS' }), buena.get('REM')).estado);
  chk('guía con problemas: error, no se toca', 'error', s.guiaDeItem(it({ SIZE: 'S' }), { problemas: [{ mensaje: 'x' }] }).estado);

  const sin = s.armarVista({ productos, datos, parametros: s.PARAMETROS_POR_DEFECTO, modelo, fotos, publicados: new Map(), guias: new Map() });
  chk('producto sin guía resuelta: SIN_GUIA_ISU y ninguna variante publicable', [['SIN_GUIA_ISU'], 0], [sin[0].problemas.map((p) => p.codigo), sin[0].publicables]);
  const distintaVista = s.armarVista({ productos, datos, parametros: s.PARAMETROS_POR_DEFECTO, modelo, fotos, publicados: new Map(), guias: new Map([['REM', distinta.get('REM')]]) });
  chk('GUIA_ML_DISTINTA bloquea el producto', [['GUIA_ML_DISTINTA'], 0], [distintaVista[0].problemas.map((p) => p.codigo), distintaVista[0].publicables]);
  const previaVista = s.armarVista({ productos, datos, parametros: s.PARAMETROS_POR_DEFECTO, modelo, fotos, publicados: new Map(), guias: previa });
  chk('vista previa de una guía por crear: publicable, con aviso y sin fila todavía', [true, null, true], [previaVista[0].variantes[0].publicable, previaVista[0].variantes[0].filaGuia, previaVista[0].avisos.some((x) => /se crea en Mercado Libre/.test(x))]);

  console.log(`\nPasaron ${ok}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
