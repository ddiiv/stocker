/* El consolidado y el resumen de Envíos del día, recalculados desde los paquetes filtrados por cuenta. */
import { consolidarPaquetes, resumirPaquetes } from '../src/utils/enviosDelDia.js';

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  ✓ ${t}`); ok++; }
  else { console.log(`  ✗ ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};

const item = (sku, cantidad, extra = {}) => ({ sku, cantidad, titulo: sku, locationId: 1, local: 'Depósito', ...extra });
const paq = (id, items, extra = {}) => ({ id, estadoEnvio: 'pendiente', situacion: 'para_enviar', envioTipo: 'flex', ventas: [{ id }], items, ...extra });
const todos = [
  paq(1, [item('A', 2), item('B', 1)]),
  paq(2, [item('A', 3)], { envioTipo: 'normal', atrasado: true }),
  paq(3, [item('PK', 1, { esPack: true, componentes: [{ sku: 'A', titulo: 'A', cantidad: 2 }, { sku: 'C', titulo: 'C', cantidad: 2 }] })]),
  paq(4, [item('Z', 5)], { estadoEnvio: 'despachado' }),
  paq(5, [item('D', 1, { locationId: 2, local: 'Local 2' })], { situacion: 'con_faltante' }),
];

console.log('\n1. CONSOLIDADO');
const c = consolidarPaquetes(todos, null);
chk('suma por SKU y local, abre el pack y salta lo despachado', { A: 7, B: 1, C: 2, D: 1 }, Object.fromEntries(c.map((l) => [l.sku, l.unidades])));
chk('A está en 3 paquetes y viene del pack PK', [3, ['PK']], [c.find((l) => l.sku === 'A').enPaquetes, c.find((l) => l.sku === 'A').deLosPacks]);
chk('con locationId sólo las líneas de ese local', ['D'], consolidarPaquetes(todos, 2).map((l) => l.sku));

console.log('\n2. FILTRADO POR CUENTA');
const cuenta = [todos[0], todos[3]];
const cc = consolidarPaquetes(cuenta, null);
chk('sólo lo de los paquetes que quedan', { A: 2, B: 1 }, Object.fromEntries(cc.map((l) => [l.sku, l.unidades])));
chk('resumen de los paquetes que quedan', { paquetes: 2, ventas: 2, pendientes: 1, despachados: 1, conFaltante: 0, unidades: 3, referencias: 2, flex: 2, atrasados: 0 }, resumirPaquetes(cuenta, cc));
chk('atrasados y faltantes cuentan', [1, 1], (({ atrasados, conFaltante }) => [atrasados, conFaltante])(resumirPaquetes(todos, c)));

console.log(`\n${ok} bien, ${ko} mal`);
process.exit(ko ? 1 : 0);
