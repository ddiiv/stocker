const { Op } = require('sequelize');
const sequelize = require('../config/database');
const { Tela, Product, Business } = require('../models');
const { codigoValido, porNombre } = require('../services/telaService');

const nombreLimpio = (n) => {
  const limpio = String(n ?? '').trim().replace(/\s+/g, ' ');
  if (!limpio) return { error: 'El nombre de la tela es obligatorio.' };
  if (limpio.length > 60) return { error: 'El nombre no puede pasar de 60 caracteres.' };
  return { limpio };
};

// El código tiene que ser único en el negocio (también entre las desactivadas: sus SKU siguen existiendo).
const codigoRepetido = async (businessId, codigo, exceptoId = null, transaction = null) => {
  const where = { businessId, codigo };
  if (exceptoId) where.id = { [Op.ne]: exceptoId };
  return await Tela.count({ where, transaction }) > 0;
};

// GET /api/telas  (?todas=1 incluye las desactivadas)
const list = async (req, res, next) => {
  try {
    const where = { businessId: req.auth.businessId };
    if (req.query.todas !== '1') where.activo = true;
    res.json(await Tela.findAll({ where, order: [['nombre', 'ASC']] }));
  } catch (e) { next(e); }
};

// POST /api/telas  { nombre, codigo }
const create = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const { businessId } = req.auth;
    const { limpio, error } = nombreLimpio(req.body?.nombre);
    if (error) { await t.rollback(); return res.status(400).json({ message: error }); }
    const codigo = codigoValido(req.body?.codigo);
    // Una alta a la vez por negocio: sin esto un doble clic crea dos telas con el mismo nombre o código.
    await Business.findByPk(businessId, { attributes: ['id'], transaction: t, lock: t.LOCK.UPDATE });
    if (await porNombre(businessId, limpio, t)) { await t.rollback(); return res.status(409).json({ message: `Ya tenés una tela llamada "${limpio}".` }); }
    if (await codigoRepetido(businessId, codigo, null, t)) { await t.rollback(); return res.status(409).json({ message: `El código ${codigo} ya lo usa otra tela.` }); }
    const tela = await Tela.create({ businessId, nombre: limpio, codigo }, { transaction: t });
    await t.commit();
    res.status(201).json(tela);
  } catch (e) { await t.rollback().catch(() => {}); next(e); }
};

// PUT /api/telas/:id  { nombre?, codigo?, activo? }. Desactivar = activo:false (no se borra: los SKU y productos la nombran).
const update = async (req, res, next) => {
  try {
    const { businessId } = req.auth;
    const tela = await Tela.findOne({ where: { id: req.params.id, businessId } });
    if (!tela) return res.status(404).json({ message: 'Tela no encontrada.' });
    const patch = {};
    if (req.body?.nombre !== undefined) {
      const { limpio, error } = nombreLimpio(req.body.nombre);
      if (error) return res.status(400).json({ message: error });
      const otra = await porNombre(businessId, limpio);
      if (otra && otra.id !== tela.id) return res.status(409).json({ message: `Ya tenés una tela llamada "${limpio}".` });
      patch.nombre = limpio;
    }
    if (req.body?.codigo !== undefined) {
      patch.codigo = codigoValido(req.body.codigo);
      if (await codigoRepetido(businessId, patch.codigo, tela.id)) return res.status(409).json({ message: `El código ${patch.codigo} ya lo usa otra tela.` });
    }
    if (req.body?.activo !== undefined) patch.activo = Boolean(req.body.activo);
    const anterior = tela.nombre;
    await tela.update(patch);
    // Los productos guardan el nombre: si cambia, lo siguen (si no, quedarían con una tela que no existe).
    if (patch.nombre && patch.nombre !== anterior) {
      await Product.update({ tela: patch.nombre }, { where: { businessId, tela: anterior } });
    }
    res.json(tela);
  } catch (e) { next(e); }
};

module.exports = { list, create, update };
