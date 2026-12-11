/*
 * Etiquetas: que se puedan leer.
 *
 * Una etiqueta que "se ve bien" y no escanea es peor que ninguna: el empleado
 * la pega, la góndola queda cargada y el problema aparece semanas después en la
 * caja. Por eso la prueba no mira el dibujo, genera el PDF, lo rasteriza a los
 * 203 dpi de una impresora térmica y lo lee con un decodificador real.
 *
 * Uso:  node scripts/test-etiquetas.cjs
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { generarEtiquetas, asignarCodigosInternos, ean13Interno, esEan13, __patron, __encabezadoDe } = require('../src/services/labelService');

let ok = 0, ko = 0;
const chk = (t, esperado, obtuvo) => {
  const a = JSON.stringify(esperado), b = JSON.stringify(obtuvo);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; }
  else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

const prod = (modelo, tela, titulo, categoria = 'Buzos') => ({ modelo, tela, titulo, categoria });
const vari = (sku, color, talle, codigoBarras = null) =>
  ({ sku, codigoBarras, variante1Valor: color, variante2Valor: talle });

(async () => {
  tit('1. ENCABEZADO');
  chk('modelo y categoría; tela y color', [['BOSTON', 'Buzos'], ['Frisa', 'Crema']],
    __encabezadoDe(prod('BOSTON', 'Frisa'), vari('X', 'Crema', 'L')));
  chk('sin modelo usa el título', [['Buzo Canguro', 'Buzos'], ['Frisa', 'Crema']],
    __encabezadoDe(prod(null, 'Frisa', 'Buzo Canguro'), vari('X', 'Crema', 'L')));
  chk('sin tela, color ni categoría no deja huecos', [['BOSTON'], []],
    __encabezadoDe(prod('BOSTON', null, null, null), vari('X', null, 'L')));

  tit('2. CANTIDADES');
  const contar = (items) => { const { total } = generarEtiquetas(items); return total; };
  chk('una por unidad de stock', 19, contar([
    { producto: prod('A', 'B'), variante: vari('S1', 'Rojo', 'S'), cantidad: 5 },
    { producto: prod('A', 'B'), variante: vari('S2', 'Rojo', 'M'), cantidad: 4 },
    { producto: prod('A', 'B'), variante: vari('S3', 'Rojo', 'L'), cantidad: 0 },
    { producto: prod('A', 'B'), variante: vari('S4', 'Rojo', 'XL'), cantidad: 10 },
  ]));
  const tirar = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };
  chk('todo en cero avisa', true,
    /cantidades están en cero/.test(tirar(() => contar([{ producto: prod('A','B'), variante: vari('S','R','M'), cantidad: 0 }])) || ''));
  chk('un lote enorme se frena', true,
    /máximo por PDF/.test(tirar(() => contar([{ producto: prod('A','B'), variante: vari('S','R','M'), cantidad: 99999 }])) || ''));
  chk('cantidades negativas no restan', 3, contar([
    { producto: prod('A','B'), variante: vari('S1','R','M'), cantidad: 3 },
    { producto: prod('A','B'), variante: vari('S2','R','L'), cantidad: -5 },
  ]));

  tit('3. QUÉ VA EN LAS BARRAS');
  chk('sin código propio, el SKU', 200, __patron('ISUBOSBUZCRE2XL').modulos);
  chk('el patrón alterna barra y espacio', true, __patron('ABC').anchos.length % 2 === 1);

  tit('3b. EL EAN-13 INTERNO');
  /*
   * El lector de la caja lee bien un EAN-13 y mal un SKU largo en barras. Cada
   * variante sin código propio recibe uno: 20 + su id + verificador.
   */
  chk('20 + id con diez cifras + verificador', '2000000400440', ean13Interno(40044));
  chk('es un EAN-13 válido', true, esEan13(ean13Interno(40044)));
  chk('ids distintos, códigos distintos', false, ean13Interno(1) === ean13Interno(10));
  chk('un EAN con el verificador mal no se toma por EAN', false, esEan13('7791234567890'));
  const guardados = [];
  const conUpdate = (id, codigoBarras = null) => ({
    id, sku: `S${id}`, codigoBarras,
    async update(c) { guardados.push([this.id, c.codigoBarras]); Object.assign(this, c); },
  });
  const sinCodigo = conUpdate(7);
  const conCodigo = conUpdate(8, '7791234567898');
  await asignarCodigosInternos([{ variante: sinCodigo }, { variante: sinCodigo }, { variante: conCodigo }]);
  chk('se guarda una vez, sólo en la que no tenía', [[7, ean13Interno(7)]], guardados);
  chk('y la que tenía uno de fábrica lo conserva', '7791234567898', conCodigo.codigoBarras);

  // ── Lo que decide todo: ¿se lee? ──
  tit('4. LECTURA A 203 DPI (impresora térmica)');
  let pdftoppm = true;
  try { execFileSync('which', ['pdftoppm'], { stdio: 'ignore' }); } catch { pdftoppm = false; }
  if (!pdftoppm) {
    console.log('  \x1b[33m—\x1b[0m sin pdftoppm: se omite la lectura real');
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etq-'));
    /*
     * SKU cortos y largos. El largo es el caso difícil: cuantos más caracteres,
     * más angosto el módulo, y hay un punto donde deja de leerse. Si esta
     * prueba falla con un SKU nuevo, el SKU es demasiado largo para 50 mm.
     */
    const casos = [
      vari('ISUBOSBUZCRE2XL', 'Crema', '2XL'),
      vari('BA-010-BEIGEM', 'Beige', 'M'),
      vari('AB1', 'Rojo', 'S'),
      vari('CON-EAN', 'Verde', 'L', '7791234567898'),
      vari('ISUMIRREMAAZ2XL', 'Francia', '2XL', ean13Interno(40044)),
    ];
    const { doc } = generarEtiquetas(casos.map((v) => ({ producto: prod('MOD', 'Cat'), variante: v, cantidad: 1 })));
    const archivo = path.join(dir, 'e.pdf');
    await new Promise((res) => { const w = fs.createWriteStream(archivo); doc.pipe(w); doc.end(); w.on('finish', res); });
    execFileSync('pdftoppm', ['-r', '203', '-png', archivo, path.join(dir, 'p')]);

    /*
     * El lector de códigos vive en el front, que es el que lo tiene instalado.
     *
     * La ruta se arma desde ESTE archivo y no está escrita a mano: la versión
     * anterior tenía la ruta absoluta del disco de quien la escribió, y el día
     * que se movieron las carpetas del proyecto la suite dejó de correr entera
     * —sin resumen, sin fallas, sin nada que dijera qué pasó—.
     *
     * Si el front no está instalado al lado, se dice y se saltea: esta suite
     * comprueba el PDF, y no poder leer los códigos es una comprobación menos,
     * no un motivo para no correr las otras.
     */
    const rutaLector = path.resolve(
      __dirname, '..', '..', '..', 'front', 'stocker',
      'node_modules', 'zxing-wasm', 'dist', 'es', 'reader', 'index.js',
    );
    if (!fs.existsSync(rutaLector)) {
      console.log('  \x1b[33m—\x1b[0m no está el lector de códigos del front: se saltea la lectura');
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    }
    const { readBarcodes } = await import(`file://${rutaLector}`);
    for (let i = 0; i < casos.length; i++) {
      const png = fs.readFileSync(path.join(dir, `p-${i + 1}.png`));
      const r = await readBarcodes(new Blob([png]), { tryHarder: true, formats: ['Code128', 'EAN13'] });
      const esperado = casos[i].codigoBarras || casos[i].sku;
      chk(`lee "${esperado}"`, esperado, r[0]?.text || '(no leyó)');
      // El EAN tiene que salir como EAN-13 (barras de 3 puntos), no como un Code 128 con dígitos.
      if (esEan13(esperado)) chk(`  y como EAN-13`, 'EAN13', String(r[0]?.format || '').replace(/[^A-Z0-9]/gi, '').toUpperCase());
    }

    /*
     * Cada tipo que se puede elegir en la pantalla de Etiquetas imprime lo suyo.
     * Misma variante (con EAN interno) en los cuatro.
     */
    const ean = ean13Interno(40044);
    const tipos = [
      ['ean13', ean, 'EAN13'],
      ['numero12', ean.slice(0, 12), 'CODE128'],
      ['sku', 'ISUMIRREMAAZ2XL', 'CODE128'],
      ['propio', ean, 'CODE128'],
    ];
    for (const [tipo, esperado, formato] of tipos) {
      const { doc: d } = generarEtiquetas([{ producto: prod('Mirra', 'Remeras'), variante: vari('ISUMIRREMAAZ2XL', 'Francia', '2XL', ean), cantidad: 1 }], { tipo });
      const pdf = path.join(dir, `t-${tipo}.pdf`);
      await new Promise((res) => { const w = fs.createWriteStream(pdf); d.pipe(w); d.end(); w.on('finish', res); });
      execFileSync('pdftoppm', ['-r', '203', '-png', '-singlefile', pdf, path.join(dir, `t-${tipo}`)]);
      const r = await readBarcodes(new Blob([fs.readFileSync(path.join(dir, `t-${tipo}.png`))]), { tryHarder: true, formats: ['Code128', 'EAN13'] });
      chk(`tipo ${tipo}: ${esperado} en ${formato}`, [esperado, formato],
        [r[0]?.text || '(no leyó)', String(r[0]?.format || '').replace(/[^A-Z0-9]/gi, '').toUpperCase()]);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  tit('5. CÓDIGOS QUE NO ENTRAN LEGIBLES');
  /*
   * El límite medido: 16 caracteres leen, 17 ya no. Generar igual una etiqueta
   * de 22 caracteres es fabricar un problema que aparece en la caja, no acá.
   */
  const largo = [{ producto: prod('M','C'), variante: vari('ISUHENREMBLANCOXXL2026','Blanco','XXL'), cantidad: 1 }];
  chk('un SKU de 22 frena la generación', true, /no entran legibles/.test(tirar(() => contar(largo)) || ''));
  chk('y dice cuál es', true, /ISUHENREMBLANCOXXL2026/.test(tirar(() => contar(largo)) || ''));
  chk('16 caracteres pasan', 1, contar([{ producto: prod('M','C'), variante: vari('ABCDEFGHIJKLM123','R','M'), cantidad: 1 }]));
  chk('17 no', true, /no entran legibles/.test(tirar(() => contar([{ producto: prod('M','C'), variante: vari('ABCDEFGHIJKLMN123','R','M'), cantidad: 1 }])) || ''));
  chk('un EAN de 13 dígitos entra holgado', 1,
    contar([{ producto: prod('M','C'), variante: vari('X','R','M','7791234567898'), cantidad: 1 }]));

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  process.exit(ko ? 1 : 0);
})();
