/* El precio del revendedor (la regla del back) y el CSV de la liquidación. */
import { netoRevendedor, csvDeLiquidacion } from '../src/utils/liquidacion.js';

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  ✓ ${t}`); ok++; }
  else { console.log(`  ✗ ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};

console.log('\n1. PRECIO');
chk('de fábrica: 10.000 -> +4.000', 14000, netoRevendedor(10000, '', ''));
chk('el tope corta: 60.000 -> +15.000', 75000, netoRevendedor(60000, null, null));
chk('con % y tope propios', 11500, netoRevendedor(10000, 20, 1500));
chk('con tope en 0 no hay ganancia', 10000, netoRevendedor(10000, 40, 0));

console.log('\n2. CSV');
const liq = {
  unidades: 3, total: 25000.5,
  pedidos: [{ id: 1, pedidoExterno: '2000', envioId: '9001', despachadoEn: 'D1', items: [{ sku: 'A-1', producto: 'Remera; "lisa"', cantidad: 2, precioMayorista: 10000, subtotal: 20000 }] }],
  sinPrecio: [{ pedidoId: 1, sku: 'X-9', cantidad: 1 }],
};
const filas = csvDeLiquidacion(liq).split('\r\n');
chk('encabezado + ítem + sin precio + total', 4, filas.length);
chk('comillas y punto y coma escapados', '2000;9001;D1;A-1;"Remera; ""lisa""";2;10000;20000', filas[1]);
chk('sin precio con el precio vacío', '2000;9001;D1;X-9;SIN PRECIO (no está en Stocker);1;;', filas[2]);
chk('total con coma decimal', ';;;;TOTAL;3;;25000,5', filas[3]);

console.log('\n3. CSV: fórmulas neutralizadas');
const fx = csvDeLiquidacion({
  unidades: 1, total: -5,
  pedidos: [{ id: 1, pedidoExterno: '2000', items: [{ sku: '=1+1', producto: '@SUMA(A1)', cantidad: 1, precioMayorista: 100, subtotal: 100 }] }],
  sinPrecio: [{ pedidoId: 1, sku: '-2+3', cantidad: 1 }],
}).split('\r\n');
chk('= y @ llevan comilla simple delante', '2000;;;\'=1+1;\'@SUMA(A1);1;100;100', fx[1]);
chk('- también, pero un número negativo no', '2000;;;\'-2+3;SIN PRECIO (no está en Stocker);1;;', fx[2]);
chk('el total negativo sigue siendo número', ';;;;TOTAL;1;;-5', fx[3]);

console.log(`\n${ok} bien, ${ko} mal`);
process.exit(ko ? 1 : 0);
