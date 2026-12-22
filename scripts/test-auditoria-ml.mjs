/*
 * Correcciones de la auditoría de varias cuentas de ML en el front. Son pantallas (React) sin un runner de
 * componentes en el proyecto: se comprueba sobre el código que lo que se corrigió sigue corregido.
 */
import { readFileSync } from "node:fs";

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  ✓ ${t}`); ok++; }
  else { console.log(`  ✗ ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n${t}`);
const fuente = (ruta) => readFileSync(new URL(`../src/${ruta}`, import.meta.url), "utf8");

tit("1. STOCK DISPONIBLE PAUSA LA CUENTA QUE MUESTRA (K-8)");
const disp = fuente("pages/StockDisponiblePage.jsx");
chk("ya no toma la primera cuenta de la lista (con un revendedor de prioridad 1 era la de él)", false, /getMlCuentas|cuentas\[0\]/.test(disp));
chk("usa la cuenta que contestó el listado", true, /datos\?\.cuentaId/.test(disp));
chk("los motivos repetidos se dicen una vez", true, /new Set\(\[\.\.\.\(r\.avisos/.test(disp));

tit("2. STOCK: CHIPS DE ML (P-5, P-6, P-7, A-26)");
const stock = fuente("pages/StockPage.jsx");
chk("un chip de una cuenta que no existe no se dibuja", true, /const existe = \(id\) =>/.test(stock) && /if \(existe\(id\)\)/.test(stock));
chk("pausar manda sólo las variantes que están en esa cuenta", true, /onPausar\(id, nombre, afectadas, !reanuda\)/.test(stock));
chk("el '—' sale cuando no hay marcas", true, /\(v\.sincronizadoCon \|\| v\.pausadoEnMl\) \? chipsMl\(\[v\]\)/.test(stock));
chk("recarga con la vista de ahora y no con la del clic", true, /vista\.current/.test(stock) && /load\(ahora\.search, ahora\.catalogo, ahora\.filtros, ahora\.page\)/.test(stock));
chk("el chip que pausa tiene área táctil de 44 px en el celular", true, /min-h-11 hover:opacity-80 disabled:opacity-50 sm:min-h-0/.test(stock));

tit("3. MATRIZ, LIQUIDACIÓN Y PASE DE CUENTA (A-24, A-25, A-15)");
const matriz = fuente("components/mercadolibre/ProductosPorCuentaMl.jsx");
chk("si el guardado se corta, lo que falta sigue tildado", true, /cortado/.test(matriz) && /mandados/.test(matriz));
chk("las casillas tienen nombre accesible", true, /aria-label=\{`\$\{g\.titulo\} · \$\{c\.nombre\}`\}/.test(matriz));
const liq = fuente("components/mercadolibre/LiquidacionMl.jsx");
chk("una respuesta vieja no pisa los números de otra cuenta", true, /pedido\.current/.test(liq) && /n === pedido\.current/.test(liq));
const pagina = fuente("pages/MercadoLibrePage.jsx");
chk("el pase no muestra pistas del otro negocio", false, /pista/.test(pagina));
const envios = fuente("services/enviosService.js");
chk("las etiquetas y la jornada se abren siempre como PDF", 2, (envios.match(/type: "application\/pdf"/g) || []).length);

console.log(`\nPasaron ${ok}${ko ? `, fallaron ${ko}` : ""}`);
process.exit(ko ? 1 : 0);
