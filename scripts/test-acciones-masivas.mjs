import { precioAjustado, itemsDePrecio, cuentasFinales, corte, numero, productosCompletos, planPausa } from '../src/utils/accionesMasivas.js';
import { enTandas } from '../src/utils/tandas.js';

let ok = 0, ko = 0;
const chk = (t, esperado, obtuvo) => {
  const a = JSON.stringify(esperado), b = JSON.stringify(obtuvo);
  if (a === b) { console.log(`  ✓ ${t}`); ok++; }
  else { console.log(`  ✗ ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n${t}`);

tit('1. PRECIO AJUSTADO');
chk('1000 +10 % con redondeo 1 es 1100 (no 1101)', 1100, precioAjustado(1000, 10, 1));
chk('redondea hacia arriba al múltiplo', 1150, precioAjustado(1000, 14, 50));
chk('bajar con redondeo no sube', 1000, precioAjustado(1000, -1, 1000));
chk('bajar 10 % con redondeo 10', 900, precioAjustado(1000, -10, 10));
chk('base 0 no se puede ajustar', null, precioAjustado(0, 10, 1));
chk('un resultado de 0 o menos no vale', null, precioAjustado(100, -100, 1));

tit('2. ÍTEMS DE PRECIO');
const v = (id, precio, mayorista, padre) => ({ id, precio, precioMayorista: mayorista, precioPadre: { precioMinorista: padre, precioMayorista: 80 } });
chk('fijar: el campo vacío no va en el ítem',
  { items: [{ variantId: 1, precioMinorista: 150 }], salteadas: 0 },
  itemsDePrecio([v(1, 100, 80, 100)], { modo: 'fijar', minorista: '150', mayorista: '' }));
chk('fijar: igual al del producto manda null (vuelve a heredar)',
  { items: [{ variantId: 1, precioMinorista: null }], salteadas: 0 },
  itemsDePrecio([v(1, 120, 80, 100)], { modo: 'fijar', minorista: 100, mayorista: '' }));
chk('porcentaje: cuenta las que no tienen precio base',
  { items: [{ variantId: 2, precioMinorista: 110 }], salteadas: 1 },
  itemsDePrecio([v(1, 0, 0, 0), v(2, 100, 0, 90)], { modo: 'porcentaje', minorista: 10, mayorista: '', redondeo: 1 }));
chk('porcentaje en los dos precios',
  { items: [{ variantId: 1, precioMinorista: 110, precioMayorista: null }], salteadas: 0 },
  itemsDePrecio([v(1, 100, 72.73, 90)], { modo: 'porcentaje', minorista: 10, mayorista: 10, redondeo: 1 }));

tit('3. CUENTAS FINALES');
chk('agrega', [1, 2], cuentasFinales([1], { agregar: [2] }, 3));
chk('quita', [1], cuentasFinales([1, 2], { quitar: [2] }, 3));
chk('agregar y quitar a la vez', [2, 3], cuentasFinales([1, 2], { agregar: [3], quitar: [1] }, 3));
chk('no deja el producto sin cuentas', null, cuentasFinales([1], { quitar: [1] }, 3));
chk('pasa el tope', null, cuentasFinales([1, 2, 3], { agregar: [4] }, 3));
chk('agregar una que ya tiene no cambia nada', [1, 2], cuentasFinales([1, 2], { agregar: [2] }, 3));

tit('4. TANDAS');
const pedidos = [];
await enTandas([1, 2, 3, 4, 5], 2, async (t) => { pedidos.push(t); });
chk('parte la lista en grupos', [[1, 2], [3, 4], [5]], pedidos);

tit('5. CORTE');
chk('a la mitad: dice cuántas se hicieron', { hechas: 2, mensaje: 'Se cortó: se hicieron 2 de 5. Sin red' },
  corte({ sinMandar: [3, 4, 5] }, 5, 'Sin red'));
chk('sin ninguna hecha: sólo el motivo del servidor', { hechas: 0, mensaje: 'Máximo 500' },
  corte({ sinMandar: [1, 2], response: { data: { message: 'Máximo 500' } } }, 2, 'x'));

tit('6. MARCAR EL PRODUCTO ENTERO Y PAUSAR');
const vv = (id, productId, pausado = false, productoPausado = false) => ({ id, productId, pausado, productoPausado });
const grupos = [{ variants: [vv(1, 10), vv(2, 10), vv(3, 10)] }, { variants: [vv(4, 20), vv(5, 20)] }];
chk('producto con todas sus variantes marcadas es completo', [10], productosCompletos(grupos, (id) => [1, 2, 3, 4].includes(id)));
chk('toda la página marcada: los dos', [10, 20], productosCompletos(grupos, () => true));
chk('a medias no es completo', [], productosCompletos(grupos, (id) => id === 1));
const sel = [vv(1, 10), vv(2, 10), vv(3, 10)];
chk('pausar el producto entero: pausa el producto, no las variantes', { productIds: [10], variantIds: [], siguenEnCero: 0 }, planPausa(sel, [10], true));
chk('pausar variantes sueltas: por variante', { productIds: [], variantIds: [1, 2, 3], siguenEnCero: 0 }, planPausa(sel, [], true));
chk('pausar un producto ya pausado: no hay nada que hacer', { productIds: [], variantIds: [], siguenEnCero: 0 },
  planPausa([vv(1, 10, false, true)], [10], true));
const entero = [vv(1, 10, false, true), vv(2, 10, false, true)];
chk('reactivar un producto pausado entero: lo reactiva (antes no mandaba nada)', { productIds: [10], variantIds: [], siguenEnCero: 0 }, planPausa(entero, [10], false));
chk('reactivar el producto entero también levanta la pausa de sus variantes', { productIds: [10], variantIds: [1], siguenEnCero: 0 },
  planPausa([vv(1, 10, true, true), vv(2, 10, false, true)], [10], false));
chk('reactivar a medias un producto pausado entero: avisa que siguen en 0', { productIds: [], variantIds: [], siguenEnCero: 1 },
  planPausa([vv(1, 10, false, true)], [], false));
chk('reactivar lo que no estaba pausado: nada', { productIds: [], variantIds: [], siguenEnCero: 0 }, planPausa(sel, [10], false));

tit('NUMERO (precio escrito)');
for (const [t, e] of [['12.500', 12500], ['12.500,50', 12500.5], ['12500', 12500], ['8,5', 8.5], ['-5', -5], ['', '']]) chk(`"${t}"`, e, numero(t));

console.log(`\nPasaron: ${ok}   Fallaron: ${ko}`);
process.exit(ko ? 1 : 0);
