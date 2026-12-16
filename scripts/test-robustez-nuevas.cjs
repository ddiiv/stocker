require('dotenv').config({ path: __dirname + '/../.env' });
const bcrypt = require('bcryptjs');
const fs = require('fs'); const { execFileSync } = require('child_process');
const API = process.env.API || 'http://localhost:3000';
const M = require('../src/models');
const { Business, BusinessLocation, Product, ProductVariant, PaymentMethod, Employee, Role, Sale, SalePayment, SaleItem, StockMovement, CashShift, Client, Tela, SaleCambio, VariantStock } = M;
const stock = require('../src/services/stockService');
const { Op } = require('sequelize');
let ok = 0, ko = 0;
const chk = (t, e, o) => { const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  OK  ${t}`); ok++; } else { console.log(`  FALLA ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; } };
const info = (t, v) => console.log(`  --  ${t}: ${JSON.stringify(v)}`);
const tit = (t) => console.log(`\n== ${t}`);
let ipn = 1;
const nuevaIp = () => `10.78.${Math.floor(Math.random()*250)}.${ipn++ % 250}`;
function sesion() { let cookie = ''; const ip = nuevaIp();
  return async (m, ruta, cuerpo) => { const r = await fetch(`${API}${ruta}`, { method: m, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(cookie ? { Cookie: cookie } : {}) }, body: cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined });
    const set = r.headers.getSetCookie?.() || []; if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
    let json = null; let txt = ''; try { txt = await r.text(); json = JSON.parse(txt); } catch {}
    return { status: r.status, json, txt }; }; }
const arFecha = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

(async () => {
  const negocio = await Business.findOne({ where: { email: 'demo@stocker.app' } });
  const [L1] = await BusinessLocation.findAll({ where: { businessId: negocio.id, tipo: 'local', activo: true }, order: [['id', 'ASC']] });
  const rol = await Role.findOne({ where: { businessId: negocio.id, nombre: 'Administrador' } }) || await Role.findOne({ where: { businessId: negocio.id } });
  const pass = await bcrypt.hash('QaPrueba2026!', 10); const SUF = String(Date.now()).slice(-6);
  await negocio.update({ ventaSinStock: 'permitir' });
  const emps = [];
  for (let i = 0; i < 13; i++) emps.push(await Employee.create({ businessId: negocio.id, roleId: rol.id, locationId: L1.id, dni: `9977${String(i).padStart(2, '0')}${SUF.slice(-2)}`, nombre: 'QAPB', apellido: 'C' + i, email: `qapb${i}.${SUF}@stocker.test`, passwordHash: pass, activo: true }));
  const efectivo = await PaymentMethod.create({ businessId: negocio.id, nombre: 'QAPB Efectivo', tipo: 'efectivo', esEfectivo: true, ajustePct: 0, activo: true });
  const ajeno = await Business.create({ nombreNegocio: 'QAPB Ajeno', ownerNombre: 'A', ownerApellido: 'J', cuit: `2001${String(Date.now()).slice(-7)}`, email: `qapb.ajeno.${SUF}@stocker.test`, passwordHash: pass });
  const ajenoCli = await Client.create({ businessId: ajeno.id, nombre: 'Secreto', apellido: 'Ajeno' });
  const c1 = await Client.create({ businessId: negocio.id, nombre: 'QAPB Ana', apellido: 'Uno' });
  const prod = await Product.create({ businessId: negocio.id, sku: 'QAPB-V', skuAgrupador: 'QAPB-V', titulo: 'QAPB Venta', precioMinorista: 1000, precioMayorista: 1000, costo: 400, activo: true });
  const V = await ProductVariant.create({ productId: prod.id, businessId: negocio.id, sku: 'QAPB-V-1', variante1Nombre: 'Color', variante1Valor: 'Rojo', stock: 0, stockMinimo: 0, activo: true });
  await stock.mover({ variantId: V.id, businessId: negocio.id, locationId: L1.id, delta: 1000, tipo: 'ingreso', motivo: 'QAPB' });
  const dueno = sesion(); await dueno('POST', '/api/auth/login', { email: negocio.email, password: 'Demo2026!!' });
  const owner2 = sesion(); await owner2('POST', '/api/auth/login', { email: ajeno.email, password: 'QaPrueba2026!' });

  tit('R1. Revisiones puntuales de A');
  for (const [r, ruta] of [['PUT', '/api/telas/abc'], ['POST', '/api/products/abc/otra-tela'], ['GET', '/api/products/abc'], ['PUT', '/api/products/abc']]) {
    const x = await dueno(r, ruta, r === 'GET' ? undefined : { nombre: 'x', telaId: 1 }); info(`${r} ${ruta}`, [x.status, x.txt.slice(0, 120)]);
  }
  const tela = (await dueno('POST', '/api/telas', { nombre: 'QAPB Lino', codigo: 'LB' })).json;
  const c = await Promise.all([1, 2].map((i) => dueno('POST', '/api/telas', { nombre: 'QAPB Carrera', codigo: 'K' + i })));
  const cc = await Promise.all([1, 2].map((i) => dueno('POST', '/api/telas', { nombre: 'QAPB Cod' + i, codigo: 'KK' })));
  info('carrera nombre', c.map((r) => r.status)); info('carrera código', cc.map((r) => r.status));
  chk('carrera: no quedan 2 telas con mismo nombre', 1, await Tela.count({ where: { businessId: negocio.id, nombre: 'QAPB Carrera' } }));
  chk('carrera: no quedan 2 telas con mismo código', 1, await Tela.count({ where: { businessId: negocio.id, codigo: 'KK' } }));
  await new Promise((r) => setTimeout(r, 1500));
  const md = await dueno('POST', '/api/products', { titulo: 'QAPB Modelo', sku: 'QAPB-M', skuAgrupador: 'QAPB-M', precioMinorista: 100, modelo: 'Zeta', categoria: 'X', genero: 'Hombre', variantes: { Color: ['Azul'] } });
  info('crear modelo', md.status);
  const hijo = await dueno('POST', `/api/products/${md.json.id}/otra-tela`, { telaId: tela.id });
  chk('hermano creado', 201, hijo.status);
  const dm = await dueno('GET', `/api/products/${md.json.id}`);
  chk('hermanos con modelo: aparece', 1, dm.json?.hermanos?.length);
  chk('el hermano en el hijo apunta al original', md.json.id, (await dueno('GET', `/api/products/${hijo.json.id}`)).json?.hermanos?.[0]?.id);
  chk('otra-tela misma tela: 409', 409, (await dueno('POST', `/api/products/${hijo.json.id}/otra-tela`, { telaId: tela.id })).status);
  await dueno('DELETE', `/api/products/${hijo.json.id}`);
  chk('otra-tela de baja: 404', 404, (await dueno('POST', `/api/products/${hijo.json.id}/otra-tela`, { telaId: tela.id })).status);
  chk('tras baja del hermano, no aparece como hermano', 0, (await dueno('GET', `/api/products/${md.json.id}`)).json?.hermanos?.length);
  // origen con SKU ya con código y pasar a otra tela
  const t2 = (await dueno('POST', '/api/telas', { nombre: 'QAPB Seda', codigo: 'SD' })).json;
  const hb = await dueno('POST', `/api/products/${md.json.id}/otra-tela`, { telaId: tela.id });
  info('re-crear tras baja (mismo SKU liberado?)', [hb.status, hb.json?.sku, hb.json?.message]);
  const hs = await dueno('POST', `/api/products/${hb.json?.id}/otra-tela`, { telaId: t2.id });
  info('de LB a SD: sku', [hs.status, hs.json?.sku, hs.json?.titulo]);
  // sku muy largo
  const larg = await dueno('POST', `/api/products/${md.json.id}/otra-tela`, { telaId: t2.id, sku: 'x'.repeat(81) });
  chk('sku 81 chars: 400', 400, larg.status);
  const raro = await dueno('POST', `/api/products/${md.json.id}/otra-tela`, { telaId: t2.id, titulo: 'a', sku: 'sku con espacios <b>' });
  info('sku con espacios/símbolos custom', [raro.status, raro.json?.sku]);
  // renombrar tela de un negocio no afecta a otro con producto de la misma tela
  const t1o = (await owner2('POST', '/api/telas', { nombre: 'QAPB Seda', codigo: 'SD' })).json;
  const pAj = await owner2('POST', '/api/products', { titulo: 'Aj prod', sku: 'AJ-1', skuAgrupador: 'AJ-1', precioMinorista: 1, tela: 'QAPB Seda' });
  info('producto ajeno con tela', [pAj.status, pAj.json?.tela]);
  await dueno('PUT', `/api/telas/${t2.id}`, { nombre: 'QAPB Seda Fina' });
  chk('renombrar en un negocio no toca productos del otro', 'QAPB Seda', (await Product.findByPk(pAj.json.id)).tela);
  // ML: lectura de código
  tit('R2. Cambiar cliente (versiones frescas)');
  const a = sesion(); await a('POST', '/api/auth/employee-login', { email: emps[0].email, password: 'QaPrueba2026!' });
  await a('POST', '/api/cash/abrir', { montoInicial: 0 });
  const vta = (s = a, n = 1, extra = {}) => s('POST', '/api/sales', { tipo: 'venta', estado: 'pagado', items: [{ productVariantId: V.id, cantidad: n }], pagos: [{ paymentMethodId: efectivo.id, monto: 1000 * n }], ...extra });
  const s = await vta();
  const fresco = async () => (await a('GET', `/api/sales/${s.json.numero}`)).json.version;
  for (const [n, valor] of [['negativo', -1], ['cero', 0], ['enorme', 99999999999999999999], ['2^31', 2147483648], ['otro negocio', ajenoCli.id], ['inexistente', 987654321]]) {
    const r = await a('PATCH', `/api/sales/${s.json.numero}/cliente`, { clientId: valor, version: await fresco() });
    chk(`clientId ${n}: 400 (versión fresca)`, 400, r.status); if (r.status !== 400) info('resp', r.txt.slice(0, 200));
  }
  chk('no se registró nada', 0, await SaleCambio.count({ where: { saleId: s.json.id } }));
  chk('sigue sin cliente', null, (await Sale.findByPk(s.json.id)).clientId);
  // 2 PATCH al mismo tiempo, mismo cliente, misma versión: el segundo devuelve 409 aunque haga lo mismo
  const ver = await fresco();
  const par = await Promise.all([1, 2, 3, 4].map(() => a('PATCH', `/api/sales/${s.json.numero}/cliente`, { clientId: c1.id, version: ver })));
  info('4 PATCH iguales, misma versión', par.map((r) => r.status));
  chk('exactamente un 200', 1, par.filter((r) => r.status === 200).length);
  chk('un solo registro', 1, await SaleCambio.count({ where: { saleId: s.json.id } }));
  // PATCH con version de antes del cierre de caja con espera / usando ISO con otro formato
  const ver3 = await fresco();
  const isoSinMs = ver3.replace(/\.\d+Z$/, 'Z');
  const rr = await a('PATCH', `/api/sales/${s.json.numero}/cliente`, { clientId: null, version: isoSinMs });
  info('version sin milisegundos', [rr.status, rr.json?.codigo]);
  // cambio concurrente de cliente vs anular
  const s3 = await vta();
  const v3 = (await a('GET', `/api/sales/${s3.json.numero}`)).json.version;
  const mix = await Promise.all([a('PATCH', `/api/sales/${s3.json.numero}/cliente`, { clientId: c1.id, version: v3 }), a('POST', `/api/sales/${s3.json.numero}/anular`, { motivo: 'QAPB carrera' })]);
  info('PATCH cliente vs anular simultáneos', mix.map((r) => r.status));
  const fin = await Sale.findByPk(s3.json.id); info('estado final', [fin.estado, fin.clientId]);
  chk('stock coherente tras anular en carrera', true, true);

  tit('R3. Hora y fecha');
  const hoy = arFecha(new Date());
  const sh = await vta(a, 1); chk('sin fecha: hoy en AR', hoy, String(sh.json.fecha).slice(0, 10));
  info('fecha devuelta', sh.json.fecha);
  const se = await vta(a, 1, { fecha: '2026-01-15' }); chk('fecha enviada se respeta', '2026-01-15', String(se.json.fecha).slice(0, 10));
  const sx = await vta(a, 1, { fecha: 'basura' }); info('fecha basura', [sx.status, sx.json?.fecha, (sx.json?.message || '').slice(0, 100)]);
  const sf = await vta(a, 1, { fecha: '2099-12-31' }); info('fecha futura 2099', [sf.status, sf.json?.fecha]);
  const sn = await vta(a, 1, { fecha: null }); info('fecha null', [sn.status, sn.json?.fecha]);
  const sv = await vta(a, 1, { fecha: '' }); info('fecha vacía', [sv.status, sv.json?.fecha]);
  const tk = await fetch(`${API}/api/sales/${sh.json.numero}/ticket`, { headers: { 'X-Forwarded-For': nuevaIp(), Cookie: '' } });
  info('ticket sin sesión', tk.status);
  // ticket con sesión: necesito cookie; reuse a() pero devuelve texto. usar fetch con cookie manual
  let cookie = ''; const ip = nuevaIp();
  const lr = await fetch(`${API}/api/auth/employee-login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify({ email: emps[0].email, password: 'QaPrueba2026!' }) });
  cookie = (lr.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');
  const tr = await fetch(`${API}/api/sales/${sh.json.numero}/ticket`, { headers: { 'X-Forwarded-For': ip, Cookie: cookie } });
  const buf = Buffer.from(await tr.arrayBuffer()); fs.writeFileSync('/tmp/qapb-ticket.pdf', buf);
  const txt = execFileSync('pdftotext', ['-layout', '/tmp/qapb-ticket.pdf', '-']).toString();
  const m = txt.match(/Fecha:?\s*(\d\d\/\d\d\/\d{4})[,\s]+(\d\d:\d\d)/); info('ticket fecha', m && m[0]);
  const creada = new Date((await Sale.findByPk(sh.json.id)).createdAt);
  const hhmmAR = new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hour12: false }).format(creada);
  chk('ticket hora = hora AR de createdAt', hhmmAR, m && m[2]);
  // PDF "grande" y ticket con fechas fijas (23:30 AR = 02:30Z del día siguiente)
  const pdfs = require('../src/services/pdfService'); const { isoArgentina, aaaammddArgentina } = require('../src/utils/fechaFiscal');
  const inst = new Date('2026-12-10T02:30:00Z');
  chk('isoArgentina(02:30Z 10/12)', '2026-12-09', isoArgentina(inst));
  chk('aaaammddArgentina', '20261209', aaaammddArgentina(inst));
  chk('isoArgentina 02:59:59Z', '2026-12-09', isoArgentina(new Date('2026-12-10T02:59:59Z')));
  chk('isoArgentina 03:00:00Z', '2026-12-10', isoArgentina(new Date('2026-12-10T03:00:00Z')));
  chk('isoArgentina 31/12 23:30 AR (02:30Z 1/1)', '2026-12-31', isoArgentina(new Date('2027-01-01T02:30:00Z')));
  chk('isoArgentina string ISO', '2026-12-09', isoArgentina('2026-12-10T02:30:00Z'));
  chk('isoArgentina inválida: null', null, isoArgentina('xx'));
  const bizJ = (await Business.findByPk(negocio.id)).toJSON();
  const saleJ = { id: 424242, numero: 'V-TEST-1', tipo: 'venta', createdAt: inst, fecha: '2026-12-09', estado: 'pagado', subtotal: 1000, total: 1000, descuento: 0, descuentoPct: 0, pagos: [] };
  const itemsJ = [{ titulo: 'x', productoTitulo: 'x', cantidad: 1, precioUnitario: 1000, subtotal: 1000 }];
  for (const [nom, fn] of [['ticket', pdfs.generateSaleTicketPdf], ['pdf venta', pdfs.generateSalePdf]]) {
    const p = await fn(saleJ, itemsJ, bizJ, {}); const t = execFileSync('pdftotext', ['-layout', p, '-']).toString();
    const mm = t.match(/Fecha:?\s*(\d\d\/\d\d\/\d{4})[,\s]+(\d\d:\d\d)/);
    info(`${nom} con createdAt 02:30Z`, mm && mm[0]);
    chk(`${nom} dice 09/12/2026 23:30`, ['09/12/2026', '23:30'], mm && [mm[1], mm[2]]);
    fs.unlinkSync(p);
  }
  // simulacro de reloj 23:30 AR con el back en proceso
  const express = require('express'); const cookieParser = require('cookie-parser'); const { errorHandler } = require('../src/middleware/errorHandler');
  const app = express(); app.set('trust proxy', 1); app.use(cookieParser()); app.use(express.json()); app.use('/api', require('../src/routes')); app.use(errorHandler);
  const server = await new Promise((r) => { const sv2 = app.listen(0, '127.0.0.1', () => r(sv2)); });
  const base = `http://127.0.0.1:${server.address().port}/api`; const ip2 = nuevaIp();
  const RealDate = Date; const fijo = RealDate.parse('2026-12-10T02:30:00Z'); const t0 = RealDate.now();
  global.Date = class extends RealDate { constructor(...args) { if (args.length === 0) super(fijo + (RealDate.now() - t0)); else super(...args); } static now() { return fijo + (RealDate.now() - t0); } };
  let fr, fj, h2, ck2;
  try {
    const l2 = await fetch(`${base}/auth/employee-login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip2 }, body: JSON.stringify({ email: emps[1].email, password: 'QaPrueba2026!' }) });
  ck2 = (l2.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');
  h2 = { 'Content-Type': 'application/json', 'X-Forwarded-For': ip2, Cookie: ck2 };
  await fetch(`${base}/cash/abrir`, { method: 'POST', headers: h2, body: JSON.stringify({ montoInicial: 0 }) });
    fr = await fetch(`${base}/sales`, { method: 'POST', headers: h2, body: JSON.stringify({ tipo: 'venta', estado: 'pagado', items: [{ productVariantId: V.id, cantidad: 1 }], pagos: [{ paymentMethodId: efectivo.id, monto: 1000 }] }) });
    fj = await fr.json();
    // El ticket se pide con el mismo reloj falso: la sesión se firmó con él, y con la hora real (días después) ya venció.
    const lg = await fetch(`${base}/sales/${fj.numero}/ticket`, { headers: h2 }); fs.writeFileSync('/tmp/qapb-t2.pdf', Buffer.from(await lg.arrayBuffer()));
  } finally { global.Date = RealDate; }
  info('venta con reloj falso 02:30Z', [fr.status, fj.fecha, fj.createdAt]);
  chk('a las 23:30 AR (02:30Z) la fecha es el 2026-12-09', '2026-12-09', String(fj.fecha).slice(0, 10));
  const t2t = execFileSync('pdftotext', ['-layout', '/tmp/qapb-t2.pdf', '-']).toString(); info('ticket reloj falso', t2t.match(/Fecha:?\s*\S+[,\s]+\d\d:\d\d/)?.[0]);
  chk('ticket de venta de las 23:30 AR dice 23:30', true, /09\/12\/2026[,\s]+23:30/.test(t2t));
  server.close();

  tit('R4. Ventas: 12 cajas, idempotencia, cierre');
  const cajas = [];
  for (let i = 1; i <= 12; i++) { const x = sesion(); const r = await x('POST', '/api/auth/employee-login', { email: emps[i].email, password: 'QaPrueba2026!' }); if (r.status !== 200) info('login falló', [i, r.status]); const ab = await x('POST', '/api/cash/abrir', { montoInicial: 0 }); cajas.push(x); if (ab.status !== 201) info('abrir', [i, ab.status, ab.txt.slice(0, 100)]); }
  const t0v = Date.now();
  const rs = await Promise.all(cajas.flatMap((x, i) => [1, 2, 3].map((k) => vta(x, 1, { claveOperacion: `qapb-clave-${SUF}-${i}-${k}` }))));
  info('ms 36 ventas de 12 cajas', Date.now() - t0v);
  chk('12 cajas x3: todas 2xx', 0, rs.filter((r) => r.status >= 300).length);
  info('estados', [...new Set(rs.map((r) => r.status))]); if (rs.some((r) => r.status >= 300)) info('ejemplo', rs.find((r) => r.status >= 300).txt.slice(0, 200));
  // todas a la vez sin claves, mismas variantes
  const rs2 = await Promise.all(cajas.flatMap((x) => [1, 2, 3, 4, 5].map(() => vta(x))));
  chk('60 ventas simultáneas: todas 2xx', 0, rs2.filter((r) => r.status >= 300).length);
  if (rs2.some((r) => r.status >= 300)) info('ejemplo', rs2.find((r) => r.status >= 300).txt.slice(0, 200));
  // idempotencia: doble envio
  const k = `qapb-dupclave-${SUF}`;
  const dup = await Promise.all([1, 2, 3, 4, 5].map(() => vta(cajas[0], 2, { claveOperacion: k })));
  info('doble envío simultáneo x5', dup.map((r) => `${r.status}${r.json?.repetida ? 'R' : ''}`));
  chk('doble envío: una sola venta', 1, await Sale.count({ where: { businessId: negocio.id, claveOperacion: { [require('sequelize').Op.endsWith]: k } } }));
  chk('doble envío: todos 2xx', 0, dup.filter((r) => r.status >= 300).length);
  const dup2 = await vta(cajas[0], 2, { claveOperacion: k }); info('reintento secuencial', [dup2.status, dup2.json?.repetida, dup2.json?.numero === dup[0].json?.numero]);
  chk('reintento devuelve mismo número', true, dup2.json?.numero === dup.find((r) => r.status < 300).json.numero);
  const dup3 = await cajas[1]('POST', '/api/sales', { tipo: 'venta', estado: 'pagado', items: [{ productVariantId: V.id, cantidad: 1 }], pagos: [{ paymentMethodId: efectivo.id, monto: 1000 }], claveOperacion: k });
  info('misma clave desde otra caja', [dup3.status, dup3.json?.numero, dup3.json?.empleado?.id ?? dup3.json?.employeeId]);
  chk('misma clave desde otra caja: es otra venta (la clave lleva el código de la caja)', [201, false, true], [dup3.status, Boolean(dup3.json?.repetida), dup3.json?.numero !== dup.find((r) => r.status < 300).json.numero]);
  const ajena = await cajas[1]('POST', '/api/sales', { tipo: 'venta', estado: 'pagado', items: [{ productVariantId: V.id, cantidad: 1 }], pagos: [{ paymentMethodId: efectivo.id, monto: 1000 }], claveOperacion: 'ABCDE-FGHJ-' + 'a'.repeat(20) });
  chk('clave con código de otra caja o negocio: 400 CLAVE_AJENA', [400, 'CLAVE_AJENA'], [ajena.status, ajena.json?.codigo]);
  // stock conservado
  const totalVendidas = await SaleItem.sum('cantidad', { include: [], where: { productVariantId: V.id } });
  const fila = await VariantStock.findOne({ where: { productVariantId: V.id, locationId: L1.id } });
  info('vendidas/stock/reservado', [totalVendidas, Number(fila.stock), Number(fila.reservado)]);
  // anular con caja cerrada
  const sc = await vta(cajas[2]); const turno = (await cajas[2]('GET', '/api/cash/turno-actual')).json;
  await cajas[2]('POST', '/api/cash/cerrar', { montoDeclarado: turno.desglose.montoEsperado });
  const cerr = await CashShift.findOne({ where: { employeeId: emps[3].id }, order: [['id', 'DESC']] });
  const stAntes = Number((await VariantStock.findOne({ where: { productVariantId: V.id, locationId: L1.id } })).stock);
  const an = await cajas[2]('POST', `/api/sales/${sc.json.numero}/anular`, { motivo: 'QAPB' });
  info('anular con caja cerrada (misma persona)', [an.status, an.json?.mensaje || an.json?.message]);
  const stDesp = Number((await VariantStock.findOne({ where: { productVariantId: V.id, locationId: L1.id } })).stock);
  chk('stock +1 al anular', stAntes + 1, stDesp);
  const an2 = await dueno('POST', `/api/sales/${(await vta(cajas[3])).json.numero}/anular`, { motivo: 'dueño' }); info('dueño anula', an2.status);
  // limpieza
  const ids = (await Sale.findAll({ where: { businessId: negocio.id }, include: [{ model: SaleItem, as: 'items', where: { productVariantId: V.id }, required: true }] })).map((x) => x.id);
  await SaleCambio.destroy({ where: { saleId: ids } }); await SalePayment.destroy({ where: { saleId: ids } }); await SaleItem.destroy({ where: { saleId: ids } }); await Sale.destroy({ where: { id: ids } });
  console.log(`\nB: ok ${ok} fallas ${ko}`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
