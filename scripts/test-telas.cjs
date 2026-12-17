/*
 * La tela de los productos.
 *
 * Una misma prenda en tela frizada y en tela rústica son dos productos con su
 * stock, precio y publicación: mezclarlos mandó tela de verano a una publicación
 * de invierno en Mercado Libre. Acá se prueba el catálogo de telas, asignarla a
 * un producto viejo sin tocar su SKU, el filtro, los hermanos, "crear versión en
 * otra tela" (SKU con código, stock 0, mismas variantes, 409 si choca), la tela
 * en el escaneo y en la búsqueda del punto de venta, y en Mercado Libre: el
 * título, el atributo y el rechazo de vincular a una publicación de otra tela
 * (con una ML falsa: sin red).
 *
 * Va por HTTP contra el router real en un puerto efímero, con la cuenta demo.
 * Uso:  PUERTO=3986 bash <runner de base descartable> telas
 */
require('dotenv').config({ path: __dirname + '/../.env' });

let ok = 0;
let ko = 0;
const chk = (t, esperado, obtenido) => {
  const igual = JSON.stringify(esperado) === JSON.stringify(obtenido);
  console.log(`  ${igual ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${t}`);
  if (!igual) console.log(`      esperaba ${JSON.stringify(esperado)} · vino ${JSON.stringify(obtenido)}`);
  igual ? (ok += 1) : (ko += 1);
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const falla = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

(async () => {
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const db = require('../src/config/database');
  const { ensureColumns } = require('../src/database/ensureColumns');
  await ensureColumns(db);
  const { Business, Tela, Product, ProductVariant, MercadoLibreAccount, MercadoLibreLink } = require('../src/models');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const ml = require('../src/services/mercadolibreService');
  const pub = require('../src/services/mercadolibrePublicarService');
  const admin = require('../src/services/mercadolibreAdminService');

  const app = express();
  app.set('trust proxy', 1);
  app.use(cookieParser());
  app.use(express.json());
  app.use('/api', require('../src/routes'));
  app.use(errorHandler);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const IP = `10.81.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  let cookie = '';
  const pedir = async (metodo, ruta, cuerpo) => {
    const r = await fetch(base + ruta, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': IP, ...(cookie ? { Cookie: cookie } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    const sesion = (r.headers.getSetCookie?.() || []).find((c) => c.startsWith('stockerToken='));
    if (sesion) cookie = sesion.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* sin cuerpo */ }
    return { status: r.status, json };
  };

  const negocio = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const idsProducto = [];
  const idsTela = [];
  const skusVariante = (id) => ProductVariant.findAll({ where: { productId: id }, order: [['id', 'ASC']] }).then((vs) => vs.map((v) => v.sku));
  const [accountReal, trasReal, destinosReal, itemsReal] = [MercadoLibreAccount.findOne, ml.tokenValido, ml.destinosDeLaCuenta, ml.traerItems];
  const [destroyReal, findOneReal, createReal, marcarReal] = [MercadoLibreLink.destroy, MercadoLibreLink.findOne, MercadoLibreLink.create, ml.marcarParaSync];

  try {
    chk('entra la cuenta demo', 200, (await pedir('POST', '/auth/login', { email: negocio.email, password: 'Demo2026!!' })).status);

    tit('1. CATÁLOGO DE TELAS');
    const friz = await pedir('POST', '/telas', { nombre: ' Frizado ', codigo: 'fz' });
    idsTela.push(friz.json?.id);
    chk('crea la tela con el código en mayúsculas', [201, 'Frizado', 'FZ', true], [friz.status, friz.json?.nombre, friz.json?.codigo, friz.json?.activo]);
    chk('el mismo nombre (sin mayúsculas ni acentos) es 409', 409, (await pedir('POST', '/telas', { nombre: 'FRIZADO', codigo: 'XX' })).status);
    chk('el mismo código es 409', 409, (await pedir('POST', '/telas', { nombre: 'Otra', codigo: 'FZ' })).status);
    chk('un código de una letra es 400', 400, (await pedir('POST', '/telas', { nombre: 'Corta', codigo: 'F' })).status);
    chk('un código con símbolos es 400', 400, (await pedir('POST', '/telas', { nombre: 'Rara', codigo: 'F-Z' })).status);
    const rus = await pedir('POST', '/telas', { nombre: 'Rústico', codigo: 'RU' });
    idsTela.push(rus.json?.id);
    chk('crea otra', 201, rus.status);
    const temp = await pedir('POST', '/telas', { nombre: 'Temporal', codigo: 'TMP' });
    idsTela.push(temp.json?.id);
    chk('desactivar: queda fuera del listado y en el completo', [200, false, true],
      [(await pedir('PUT', `/telas/${temp.json.id}`, { activo: false })).status,
        (await pedir('GET', '/telas')).json.some((t) => t.id === temp.json.id),
        (await pedir('GET', '/telas?todas=1')).json.some((t) => t.id === temp.json.id)]);

    tit('2. UN PRODUCTO VIEJO: SE LE PONE LA TELA Y SU SKU NO CAMBIA');
    const viejo = await pedir('POST', '/products', {
      titulo: 'QA Buzo Oslo frizado', sku: 'QA-TELA-OLD', skuAgrupador: 'QA-TELA-OLD',
      precioMinorista: 20000, precioMayorista: 15000, costo: 8000, descripcion: 'Buzo con friza',
      modelo: 'Oslo', categoria: 'Buzos', genero: 'Hombre',
      variantes: { Color: ['Negro'], Talle: ['M', 'L'] },
    });
    idsProducto.push(viejo.json?.id);
    chk('se carga sin tela', [201, null], [viejo.status, viejo.json?.tela ?? null]);
    const skusAntes = await skusVariante(viejo.json.id);
    chk('desde el catálogo: tela desconocida es 400', 400, (await pedir('PUT', `/products/${viejo.json.id}`, { tela: 'Inexistente' })).status);
    chk('tela desactivada es 400', 400, (await pedir('PUT', `/products/${viejo.json.id}`, { tela: 'Temporal' })).status);
    const puesta = await pedir('PUT', `/products/${viejo.json.id}`, { tela: 'frizado' });
    chk('"frizado" queda con el nombre del catálogo', [200, 'Frizado'], [puesta.status, puesta.json?.tela]);
    const trasTela = await Product.findByPk(viejo.json.id);
    chk('el SKU del producto y de sus variantes no cambia', ['QA-TELA-OLD', 'QA-TELA-OLD', skusAntes], [trasTela.sku, trasTela.skuAgrupador, await skusVariante(viejo.json.id)]);
    chk('guardar otra cosa con la tela ya puesta no falla', 200, (await pedir('PUT', `/products/${viejo.json.id}`, { titulo: 'QA Buzo Oslo frizado', tela: 'Frizado' })).status);
    chk('un producto nuevo con tela desconocida es 400 y no se crea', [400, 0], [
      (await pedir('POST', '/products', { titulo: 'QA x', sku: 'QA-TELA-NOPE', skuAgrupador: 'QA-TELA-NOPE', precioMinorista: 1, tela: 'Nada' })).status,
      await Product.count({ where: { businessId: negocio.id, sku: 'QA-TELA-NOPE' } })]);

    tit('3. FILTRO Y BÚSQUEDA POR TELA');
    const ids = (r) => r.json.data.map((p) => p.id);
    chk('filtra por tela', true, ids(await pedir('GET', '/products?tela=Frizado&limit=100')).includes(viejo.json.id));
    chk('otra tela no lo trae', false, ids(await pedir('GET', '/products?tela=R%C3%BAstico&limit=100')).includes(viejo.json.id));
    chk('"sin tela" no trae al que ya la tiene', false, ids(await pedir('GET', '/products?tela=sin&limit=100')).includes(viejo.json.id));
    chk('el buscador encuentra por tela', true, ids(await pedir('GET', '/products?search=frizad&limit=100')).includes(viejo.json.id));
    chk('la tela viaja en la lista', 'Frizado', (await pedir('GET', '/products?tela=Frizado&limit=100')).json.data.find((p) => p.id === viejo.json.id).tela);

    tit('4. HERMANOS');
    chk('sin otra versión no hay hermanos', [], (await pedir('GET', `/products/${viejo.json.id}`)).json.hermanos);

    tit('5. CREAR VERSIÓN EN OTRA TELA');
    const nueva = await pedir('POST', `/products/${viejo.json.id}/otra-tela`, { telaId: rus.json.id });
    idsProducto.push(nueva.json?.id);
    chk('se crea', 201, nueva.status);
    chk('con la tela, el título con la tela y el SKU con su código',
      ['Rústico', 'QA Buzo Oslo Rústico', 'QA-TELA-OLD-RU', 'QA-TELA-OLD-RU'],
      [nueva.json?.tela, nueva.json?.titulo, nueva.json?.sku, nueva.json?.skuAgrupador]);
    chk('copia modelo, categoría, género, descripción, precios y costo',
      ['Oslo', 'Buzos', 'Hombre', 'Buzo con friza', 20000, 15000, 8000],
      [nueva.json?.modelo, nueva.json?.categoria, nueva.json?.genero, nueva.json?.descripcion, Number(nueva.json?.precioMinorista), Number(nueva.json?.precioMayorista), Number(nueva.json?.costo)]);
    const vN = (nueva.json?.productVariants || []).map((v) => [v.sku, v.variante1Valor, v.variante2Valor, v.stock]);
    chk('las mismas variantes, con SKU nuevo (agrupador con tela + regla) y stock 0',
      [['QA-TELA-OLD-RU-NEGM', 'Negro', 'M', 0], ['QA-TELA-OLD-RU-NEGL', 'Negro', 'L', 0]], vN);
    chk('el original no cambió (SKU, stock, tela)', ['QA-TELA-OLD', 'Frizado', skusAntes], [(await Product.findByPk(viejo.json.id)).sku, (await Product.findByPk(viejo.json.id)).tela, await skusVariante(viejo.json.id)]);
    chk('sin publicaciones de ML vinculadas', 0, await MercadoLibreLink.count({ where: { businessId: negocio.id, sku: vN.map((v) => v[0]) } }));
    const detViejo = (await pedir('GET', `/products/${viejo.json.id}`)).json;
    const detNuevo = (await pedir('GET', `/products/${nueva.json.id}`)).json;
    chk('hermanos: el viejo ve al nuevo', [{ id: nueva.json.id, titulo: 'QA Buzo Oslo Rústico', sku: 'QA-TELA-OLD-RU', skuAgrupador: 'QA-TELA-OLD-RU', tela: 'Rústico' }], detViejo.hermanos);
    chk('hermanos: el nuevo ve al viejo', [viejo.json.id, 'Frizado'], [detNuevo.hermanos[0]?.id, detNuevo.hermanos[0]?.tela]);
    // Sin modelo, o con otra categoría u otro género, no es hermano.
    const ajeno = await Product.create({ businessId: negocio.id, sku: 'QA-TELA-AJENO', skuAgrupador: 'QA-TELA-AJENO', titulo: 'QA ajeno', modelo: 'Oslo', categoria: 'Remeras', genero: 'Hombre', tela: 'Frizado' });
    const sinModelo = await Product.create({ businessId: negocio.id, sku: 'QA-TELA-SINMOD', skuAgrupador: 'QA-TELA-SINMOD', titulo: 'QA sin modelo', categoria: 'Buzos', genero: 'Hombre' });
    idsProducto.push(ajeno.id, sinModelo.id);
    chk('otra categoría no es hermano', [nueva.json.id], (await pedir('GET', `/products/${viejo.json.id}`)).json.hermanos.map((h) => h.id));
    chk('sin modelo no hay hermanos', [], (await pedir('GET', `/products/${sinModelo.id}`)).json.hermanos);
    const tercera = await pedir('POST', `/products/${nueva.json.id}/otra-tela`, { tela: 'Frizado', sku: 'QA-TELA-OLD-FZ' });
    chk('una versión de una versión: tela por nombre y SKU elegido', [201, 'QA-TELA-OLD-FZ-NEGM'], [tercera.status, tercera.json?.productVariants?.[0]?.sku]);
    idsProducto.push(tercera.json?.id);
    const cuarta = await pedir('POST', `/products/${nueva.json.id}/otra-tela`, { tela: 'Frizado', sku: 'QA-TELA-OLD-FZ2', titulo: 'Buzo a mano' });
    idsProducto.push(cuarta.json?.id);
    chk('el título y el SKU se pueden elegir', ['Buzo a mano', 'QA-TELA-OLD-FZ2'], [cuarta.json?.titulo, cuarta.json?.sku]);
    // Otra versión del que ya lleva código de tela: no apila "-RU-FZ".
    const quinta = await pedir('POST', `/products/${nueva.json.id}/otra-tela`, { telaId: friz.json.id });
    chk('el código viejo no se apila (ya existe FZ para ese modelo: 409 con el SKU)', [409, true], [quinta.status, String(quinta.json?.message).includes('QA-TELA-OLD-FZ')]);
    idsProducto.push(quinta.json?.id);

    tit('6. CHOQUE DE SKU: 409 CON EL SKU, Y NO SE CREA NADA');
    const repetida = await pedir('POST', `/products/${viejo.json.id}/otra-tela`, { telaId: rus.json.id });
    chk('el SKU padre ya existe', [409, true], [repetida.status, String(repetida.json?.message).includes('QA-TELA-OLD-RU')]);
    const otroNeg = await Product.create({ businessId: negocio.id, sku: 'QA-TELA-CHOCA', skuAgrupador: 'QA-TELA-CHOCA', titulo: 'QA choca' });
    idsProducto.push(otroNeg.id);
    await ProductVariant.create({ productId: otroNeg.id, businessId: negocio.id, sku: 'QA-TELA-ZZ-NEGM', stock: 0, stockMinimo: 0 });
    const choqueVar = await pedir('POST', `/products/${viejo.json.id}/otra-tela`, { telaId: rus.json.id, sku: 'QA-TELA-ZZ' });
    chk('el SKU de una variante ya existe', [409, true, 0], [choqueVar.status, String(choqueVar.json?.message).includes('QA-TELA-ZZ-NEGM'), await Product.count({ where: { businessId: negocio.id, sku: 'QA-TELA-ZZ' } })]);
    chk('misma tela que el original es 409', 409, (await pedir('POST', `/products/${viejo.json.id}/otra-tela`, { tela: 'Frizado' })).status);
    chk('sin tela es 400', 400, (await pedir('POST', `/products/${viejo.json.id}/otra-tela`, {})).status);
    chk('tela desactivada es 400', 400, (await pedir('POST', `/products/${viejo.json.id}/otra-tela`, { telaId: temp.json.id })).status);
    chk('un producto que no existe es 404', 404, (await pedir('POST', '/products/99999999/otra-tela', { telaId: rus.json.id })).status);

    tit('7. LA TELA EN EL ESCANEO Y EN EL PUNTO DE VENTA');
    const skuEscaneo = skusAntes[0];
    chk('escanear trae la tela', 'Frizado', (await pedir('GET', `/products/scan/${skuEscaneo}`)).json.tela);
    const variante = await ProductVariant.findOne({ where: { sku: skuEscaneo } });
    chk('escanear en lote trae la tela', ['Frizado'], (await pedir('POST', '/products/scan/lote', { ids: [variante.id] })).json.data.map((f) => f.tela));
    const busq = (await pedir('GET', '/products/buscar-variantes?q=QA-TELA-OLD-RU-NEGM')).json.data;
    chk('buscar variantes trae la tela', ['Rústico'], busq.map((f) => f.tela));
    // El título "Buzo a mano" no dice la tela: sólo la encuentra el campo tela.
    chk('y se busca por tela', true, (await pedir('GET', '/products/buscar-variantes?q=mano%20frizado')).json.data.some((f) => f.sku.startsWith('QA-TELA-OLD-FZ2')));

    tit('8. CAMBIAR EL NOMBRE EN EL CATÁLOGO ARRASTRA A LOS PRODUCTOS');
    const aRenombrar = await pedir('POST', '/telas', { nombre: 'Lanilla', codigo: 'LAN' });
    idsTela.push(aRenombrar.json?.id);
    const conLanilla = await pedir('POST', '/products', { titulo: 'QA Lanilla', sku: 'QA-TELA-LAN', skuAgrupador: 'QA-TELA-LAN', precioMinorista: 100, tela: 'Lanilla' });
    idsProducto.push(conLanilla.json?.id);
    chk('el producto nuevo se crea con tela', [201, 'Lanilla'], [conLanilla.status, conLanilla.json?.tela]);
    await pedir('PUT', `/telas/${aRenombrar.json.id}`, { nombre: 'Lanilla pesada' });
    chk('el producto sigue con el nombre nuevo', 'Lanilla pesada', (await Product.findByPk(conLanilla.json.id)).tela);

    tit('9. SEGMENTO DE TELA EN EL SKU (PRODUCTOS NUEVOS)');
    const sug = await pedir('POST', '/sku/sugerir', { agrupador: 'BUZ-1', valores: [], tela: 'Frizado' });
    chk('el agrupador lleva el código de tela con el separador de la regla', 'BUZ-1-FZ', sug.json?.sku);
    const prev = await pedir('POST', '/sku/vista-previa', { agrupador: 'BUZ-1', tela: 'Frizado', ejes: [{ nombre: 'Color', valores: ['Negro'] }] });
    chk('la vista previa también', 'BUZ-1-FZ-NEG', prev.json?.filas?.[0]?.sku);
    chk('sin tela no cambia nada', 'BUZ-1-NEG', (await pedir('POST', '/sku/vista-previa', { agrupador: 'BUZ-1', ejes: [{ nombre: 'Color', valores: ['Negro'] }] })).json?.filas?.[0]?.sku);

    tit('10. MERCADO LIBRE: VINCULAR A UNA PUBLICACIÓN DE OTRA TELA (ML FALSA)');
    const rustico = await ProductVariant.findOne({ where: { sku: 'QA-TELA-OLD-RU-NEGM' } });
    const rustico2 = await ProductVariant.findOne({ where: { sku: 'QA-TELA-OLD-RU-NEGL' } });
    const frizado = await ProductVariant.findOne({ where: { sku: skusAntes[1] } });
    const mkItem = (id, sku) => ({ id, seller_id: 77, family_name: 'QA Buzo Oslo', category_id: 'MLA1', status: 'active', listing_type_id: 'gold_special', price: 1, available_quantity: 1,
      attributes: [{ id: 'SELLER_SKU', value_name: sku }] });
    const items = { MLA101: mkItem('MLA101', rustico.sku), MLA102: mkItem('MLA102', 'LIBRE') };
    MercadoLibreAccount.findOne = async () => ({ id: 1, businessId: negocio.id, mlUserId: '77', publicarConfig: null });
    ml.tokenValido = async () => 't';
    ml.traerItems = async (idsItem) => idsItem.map((i) => items[i]).filter(Boolean);
    ml.destinosDeLaCuenta = async () => ({ publicaciones: Object.values(items), porSku: new Map([[rustico.sku, { mlItemId: 'MLA101' }]]) });
    const guardados = [];
    MercadoLibreLink.destroy = async () => 0;
    // guardarVinculo busca el vínculo de la cuenta y, si no está, lo crea.
    MercadoLibreLink.findOne = async () => null;
    MercadoLibreLink.create = async (v) => { guardados.push([v.sku, v.mlItemId]); return {}; };
    ml.marcarParaSync = () => {};
    const rechazo = await falla(() => admin.vincular(negocio.id, { itemId: 'MLA102', variantId: frizado.id }));
    chk('un producto frizado a una publicación rústica: 409 claro', [409, 'TELA_DISTINTA', 'Esta publicación es de tela Rústico; este producto es de tela Frizado.'],
      [rechazo?.status, rechazo?.detalles?.codigo, rechazo?.message]);
    chk('confirmado no lo salta', 409, (await falla(() => admin.vincular(negocio.id, { itemId: 'MLA102', variantId: frizado.id, confirmado: true })))?.status);
    chk('y no guardó ningún vínculo', 0, guardados.length);
    await admin.vincular(negocio.id, { itemId: 'MLA102', variantId: rustico2.id });
    chk('de la misma tela sí se vincula', [[rustico2.sku, 'MLA102']], guardados);
    const grupos = (await admin.listar(negocio.id, { fresco: true, buscar: 'QA Buzo Oslo' })).grupos;
    chk('Mis publicaciones muestra la tela del producto vinculado', 'Rústico', grupos[0]?.variantes.find((v) => v.itemId === 'MLA101')?.tela);
    Object.assign(MercadoLibreLink, { destroy: destroyReal, findOne: findOneReal, create: createReal });

    tit('11. MERCADO LIBRE: TÍTULO Y ATRIBUTO AL PUBLICAR (SIN RED)');
    const itemModelo = { id: 'MLA1', seller_id: 77, title: 'Buzo modelo', domain_id: 'MLA-SWEATSHIRTS', category_id: 'MLA1', listing_type_id: 'gold_special',
      shipping: { mode: 'me2' }, attributes: [{ id: 'BRAND', value_name: 'Isuwaya' }, { id: 'GENDER', value_id: '1', value_name: 'Hombre' }, { id: 'FABRIC_TYPE', value_name: 'Algodón' }] };
    const mlFalso = (atributosCategoria) => ({ get: async (url) => {
      if (url.includes('/items/')) return { data: itemModelo };
      if (url.endsWith('/attributes')) { if (!atributosCategoria) throw new Error('404'); return { data: atributosCategoria }; }
      if (url.includes('/categories/')) return { data: { max_pictures_per_item_var: 3 } };
      throw new Error(`pedido inesperado ${url}`);
    } });
    const conFicha = await pub.leerModelo('MLA1', { headers: {}, http: mlFalso([{ id: 'BRAND' }, { id: 'FABRIC_TYPE', values: [{ id: '77', name: 'Frisa' }, { id: '78', name: 'Rústico' }] }]), mlUserId: '77' });
    chk('detecta el atributo de tela de la categoría', 'FABRIC_TYPE', conFicha.atributoTela?.id);
    const sinFicha = await pub.leerModelo('MLA1', { headers: {}, http: mlFalso(null), mlUserId: '77' });
    chk('sin poder leer la ficha no inventa nada', null, sinFicha.atributoTela);
    const datos = (tela, titulo = 'Buzo Oslo') => new Map([['BUZ', { titulo, descripcion: '', costo: 5000, genero: 'Hombre', tela, variantes: [{ sku: 'BUZ-N-M', color: 'Negro', talle: 'M', stock: 3, costo: null }] }]]);
    const vistaDe = (tela, modelo, titulo) => pub.armarVista({
      productos: [{ skuAgrupador: 'BUZ' }], datos: datos(tela, titulo), parametros: pub.PARAMETROS_POR_DEFECTO, modelo,
      fotos: new Map([['BUZ-N-M', { urls: ['https://x/1.jpg'], autos: 0 }]]), publicados: new Map(),
      guias: new Map([['BUZ', { problemas: [], nombre: 'G', hash: 'h', accion: 'reusar', chartId: '5', filas: { M: '5:1' }, nombres: { M: 'M' } }]]),
    })[0];
    chk('el título lleva la tela si no está', 'Buzo Oslo Frizado', vistaDe('Frizado', conFicha).familyName);
    chk('si ya está no se repite (sin acentos ni mayúsculas)', 'Buzo oslo frizado', vistaDe('Frizado', conFicha, 'Buzo oslo frizado').familyName);
    chk('sin tela no cambia el título', 'Buzo Oslo', vistaDe(null, conFicha).familyName);
    const largo = vistaDe('Frizado', conFicha, 'Buzo canguro con capucha y bolsillo oculto modelo Oslo invierno');
    chk('un título largo se recorta él, no la tela', [true, true], [largo.familyName.endsWith('Frizado'), largo.familyName.length <= pub.TOPE_FAMILY_NAME]);
    const atributosItem = (tela, modelo) => { const v = vistaDe(tela, modelo); return pub.armarItem({ modelo, producto: v, variante: v.variantes[0] }).attributes; };
    chk('la tela va en el atributo y pisa la del modelo', [{ id: 'FABRIC_TYPE', value_name: 'Frizado' }], atributosItem('Frizado', conFicha).filter((a) => a.id === 'FABRIC_TYPE'));
    chk('si el valor existe en la lista de ML va con su id', [{ id: 'FABRIC_TYPE', value_id: '78', value_name: 'Rústico' }], atributosItem('Rústico', conFicha).filter((a) => a.id === 'FABRIC_TYPE'));
    chk('sin poder leer la ficha usa el atributo que el modelo ya trae', [{ id: 'FABRIC_TYPE', value_name: 'Frizado' }], atributosItem('Frizado', sinFicha).filter((a) => a.id === 'FABRIC_TYPE'));
    chk('un producto sin tela deja lo del modelo', [{ id: 'FABRIC_TYPE', value_name: 'Algodón' }], atributosItem(null, conFicha).filter((a) => a.id === 'FABRIC_TYPE'));
  } finally {
    MercadoLibreAccount.findOne = accountReal; ml.tokenValido = trasReal; ml.destinosDeLaCuenta = destinosReal; ml.traerItems = itemsReal;
    Object.assign(MercadoLibreLink, { destroy: destroyReal, findOne: findOneReal, create: createReal }); ml.marcarParaSync = marcarReal;
    // Sólo lo que creó esta prueba, por id exacto.
    const prods = idsProducto.filter(Boolean);
    const extra = await ProductVariant.findAll({ where: { businessId: negocio.id, sku: 'QA-TELA-ZZ-NEGM' }, attributes: ['id'] });
    await ProductVariant.destroy({ where: { id: extra.map((v) => v.id) } });
    for (const id of prods) { await ProductVariant.destroy({ where: { productId: id } }); await Product.destroy({ where: { id } }); }
    for (const id of idsTela.filter(Boolean)) await Tela.destroy({ where: { id } });
    server.close();
    await db.close().catch(() => {});
  }

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
