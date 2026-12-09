/*
 * Fotos de producto cargadas en Stocker (ver fotoService). Todo filtra por el negocio de la sesión,
 * salvo `servirFoto`: la dirección de una foto es pública (la baja Mercado Libre) y por eso su
 * nombre es una clave al azar, sin ids.
 */
const fs = require('fs');
const svc = require('../services/fotoService');
const almacen = require('../services/almacenFotos');

const listar = async (req, res, next) => {
  try { res.json(await svc.listar(req.auth.businessId, req.params.id)); } catch (e) { next(e); }
};
const subir = async (req, res, next) => {
  try { res.status(201).json(await svc.subir(req.auth.businessId, req.params.id, req.file?.buffer, req.body || {})); } catch (e) { next(e); }
};
const ordenar = async (req, res, next) => {
  try { res.json(await svc.ordenar(req.auth.businessId, req.params.id, req.body || {})); } catch (e) { next(e); }
};
const cambiar = async (req, res, next) => {
  try { res.json(await svc.cambiar(req.auth.businessId, req.params.id, req.params.fotoId, req.body || {})); } catch (e) { next(e); }
};
const borrar = async (req, res, next) => {
  try { res.json(await svc.borrar(req.auth.businessId, req.params.id, req.params.fotoId)); } catch (e) { next(e); }
};
// GET /api/products/fotos/resumen?ids=1,2,3
const resumen = async (req, res, next) => {
  try {
    const ids = String(req.query.ids || '').split(',').filter((x) => x !== '').map(Number);
    res.json(await svc.resumen(req.auth.businessId, ids));
  } catch (e) { next(e); }
};

// GET /api/fotos/*  (pública, sin sesión). En modo disco o base: con R2 las baja el navegador del bucket.
const servirFoto = async (req, res) => {
  const rel = req.params[0] || '';
  const noEncontrada = () => res.status(404).json({ message: 'No encontrado.' });
  const modo = almacen.estado().modo;
  if (!['disco', 'base', 'db'].includes(modo) || !almacen.PATRON.test(rel)) return noEncontrada();
  try {
    if (modo === 'db') {
      const datos = await almacen.leer(rel);
      if (!datos) return noEncontrada();
      res.set({
        'Content-Type': rel.endsWith('.jpg') ? 'image/jpeg' : 'image/webp',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      });
      return res.send(datos);
    }
    const ruta = almacen.rutaEnDisco(rel);
    if (!(await fs.promises.stat(ruta)).isFile()) return noEncontrada();
    res.set({
      'Content-Type': rel.endsWith('.jpg') ? 'image/jpeg' : 'image/webp',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      // La foto la muestra el front desde otro origen (y la baja ML): por defecto algunos navegadores la bloquearían.
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    fs.createReadStream(ruta).on('error', () => res.destroy()).pipe(res);
  } catch { noEncontrada(); }
};

module.exports = { listar, subir, ordenar, cambiar, borrar, resumen, servirFoto };
