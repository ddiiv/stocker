/*
 * La subida de una foto de producto: multer en memoria, UN archivo en el campo "foto".
 *
 * Mismo esquema que subidaLogo: los errores de multer no traen `status` y el
 * errorHandler los contestaría como un 500; se traducen acá a lo que son. Que el
 * archivo sea de verdad un JPG, PNG o WebP no lo decide esto (multer sólo sabe lo
 * que dice el navegador): lo decide fotoService.procesar mirando sus bytes.
 */
const multer = require('multer');
const { MAX_ARCHIVO } = require('../services/fotoService');

const recibir = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ARCHIVO, files: 1, fields: 5, parts: 6 },
}).single('foto');

function recibirFoto(req, res, next) {
  recibir(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ message: `La foto pesa más de ${MAX_ARCHIVO / 1024 / 1024} MB.`, codigo: 'FOTO_PESADA' });
    }
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ message: 'Mandá una sola foto, en el campo "foto".', codigo: 'FOTO_FALTA' });
    }
    // Un envío cortado a la mitad o un multipart mal armado: es del pedido, no del servidor.
    return res.status(400).json({ message: 'La foto no llegó completa. Volvé a intentar.', codigo: 'FOTO_FALTA' });
  });
}

module.exports = { recibirFoto };
