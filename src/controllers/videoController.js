/* Video de producto (ver videoService). Todo filtra por el negocio de la sesión; el archivo no se sirve: sólo va a ML. */
const multer = require('multer');
const svc = require('../services/videoService');

const recibir = multer({ storage: multer.memoryStorage(), limits: { fileSize: svc.MAX_BYTES, files: 1, fields: 2, parts: 3 } }).single('video');
const recibirVideo = (req, res, next) => recibir(req, res, (err) => {
  if (!err) return next();
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ message: `El video pesa más de ${svc.MAX_BYTES / 1024 / 1024} MB.`, codigo: 'VIDEO_PESADO' });
  return res.status(400).json({ message: 'Mandá un solo video, en el campo "video".', codigo: 'VIDEO_FALTA' });
});

const ver = async (req, res, next) => { try { res.json(await svc.ver(req.auth.businessId, req.params.id)); } catch (e) { next(e); } };
const subir = async (req, res, next) => { try { res.status(201).json(await svc.subir(req.auth.businessId, req.params.id, req.file?.buffer)); } catch (e) { next(e); } };
const borrar = async (req, res, next) => { try { res.json(await svc.borrar(req.auth.businessId, req.params.id)); } catch (e) { next(e); } };
const enviarAMl = async (req, res, next) => { try { res.json(await svc.enviarAMl(req.auth.businessId, req.params.id)); } catch (e) { next(e); } };

module.exports = { recibirVideo, ver, subir, borrar, enviarAMl };
