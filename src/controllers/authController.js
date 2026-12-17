const bcrypt   = require('bcryptjs');

// La versión de los términos vigente: ver src/config/terminos.js.
const { TERMINOS_VERSION } = require('../config/terminos');
const crypto   = require('node:crypto');
const { Op }   = require('sequelize');
const { Business, Employee, Role, EmployeeSession, BusinessCuit, PasswordResetCode, PaymentMethod } = require('../models');
const { PRESETS } = require('../config/permisos');
const { exigirLibre, normalizar } = require('../services/cuitRegistry');
const identidad = require('../services/identityRegistry');
const { iniciarTrial, estadoDe } = require('../services/planService');
const bloqueo = require('../services/bloqueoService');
const { corteDeSesiones, IDLE_MIN } = require('../utils/session');
const sesiones = require('../services/sesionesService');
const { decodificarToken } = require('../utils/jwt');
const { extractToken } = require('../middleware/auth');
const dosFactores = require('../services/dosFactoresService');
const codigos = require('../services/codigosCuentaService');
const { setAuthCookie, clearAuthCookie } = require('../utils/authCookie');
const { sendPasswordResetCode, sendPasswordResetAlert } = require('../services/emailService');
const { log, mask, sinDatos } = require('../utils/logger');

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || null;
}
function userAgent(req) { return String(req.headers['user-agent'] || '').slice(0, 500); }

/*
 * Lo que del negocio viaja en el registro, el login y /auth/me.
 *
 * Era "todo menos el passwordHash", y así viajaba también el secreto del doble
 * factor. Ahora es una lista de lo permitido: ver src/utils/serializarCuenta.js.
 */
const { serializarCuenta } = require('../utils/serializarCuenta');
const sanitizeBusiness = (b) => serializarCuenta(b);
const sanitizeEmployee = (e) => {
  const { passwordHash, ...safe } = e.toJSON();
  return safe;
};

// POST /api/auth/register  (crea negocio + dueño)
const register = async (req, res, next) => {
  try {
    const {
      nombreNegocio, ownerNombre, ownerApellido, cuit, telefono, ownerTelefono,
      email, password, aceptaTerminos,
    } = req.body;
    if (!nombreNegocio || !ownerNombre || !ownerApellido || !cuit || !email || !password)
      return res.status(400).json({ message: 'Faltan campos obligatorios.' });

    /*
     * Los términos se aceptan acá o no hay cuenta.
     *
     * Se comprueba en el servidor y no sólo en el formulario: una casilla del
     * navegador es una sugerencia, y este registro es lo que respalda que
     * alguien aceptó. Sin la comprobación acá, cualquiera que arme el pedido a
     * mano crea una cuenta sin aceptar nada y el dato queda en null sin que
     * nadie lo note.
     */
    if (aceptaTerminos !== true) {
      return res.status(400).json({
        message: 'Para crear la cuenta hay que aceptar los Términos y Condiciones '
          + 'y la Política de Privacidad.',
      });
    }

    // El email no puede estar en uso en NINGUNA de las tres tablas con login
    // (dueños, empleados, operadores). Antes sólo se miraba `businesses`, así
    // que el empleado de un negocio podía abrir su propia cuenta con el mismo
    // email y el login no sabía a cuál entrar.
    await identidad.exigirLibre(email);

    // El CUIT no puede estar en uso en ninguna otra cuenta, ni como cuenta ni
    // como CUIT de facturación: dos negocios facturando con el mismo CUIT se
    // pisarían la numeración de comprobantes ante AFIP.
    const cuitLimpio = normalizar(cuit);
    if (cuitLimpio.length !== 11) {
      return res.status(400).json({ message: 'El CUIT debe tener 11 dígitos.' });
    }
    await exigirLibre(cuitLimpio);

    const passwordHash = await bcrypt.hash(password, 10);
    const business = await Business.create({
      nombreNegocio, ownerNombre, ownerApellido, cuit: cuitLimpio,
      telefono, ownerTelefono, email, passwordHash,
      /*
       * Qué versión se aceptó, cuándo y desde dónde.
       *
       * La versión la pone el SERVIDOR, no el navegador: si viniera del
       * cuerpo del pedido, cualquiera podría declarar que aceptó una versión
       * distinta de la que leyó, y el registro dejaría de probar nada.
       */
      terminosVersion: TERMINOS_VERSION,
      terminosAceptadosEn: new Date(),
      terminosIp: String(req.ip || '').slice(0, 60) || null,
    });

    // CUIT principal (para facturación multi-CUIT)
    await BusinessCuit.create({
      businessId: business.id, nombre: business.nombreNegocio, cuit: business.cuit, esPrincipal: true,
    });

    // Roles por defecto. Los permisos salen de config/permisos.js para que
    // agregar un módulo nuevo no deje a los cargos preexistentes incompletos.
    await Role.bulkCreate(
      Object.entries(PRESETS).map(([nombre, permisos]) => ({ businessId: business.id, nombre, permisos }))
    );

    // Medios de pago iniciales, sin ajuste. El negocio los edita después.
    await PaymentMethod.bulkCreate(
      ['Efectivo', 'Débito', 'Crédito', 'Transferencia', 'QR / Billetera'].map((nombre, i) => ({
        businessId: business.id, nombre, ajustePct: 0, activo: true, orden: i,
      }))
    );

    // Prueba de 14 días con el plan completo, sin pedir tarjeta. La fricción
    // en el alta es lo que decide si el negocio llega a probar el sistema.
    await iniciarTrial(business.id);

    // La primera sesión del negocio. Pasa por el mismo camino que el login
    // —fila, tope del plan— aunque recién creado no tenga nada que contar.
    const token = await sesiones.abrir(req, { type: 'business', businessId: business.id });
    setAuthCookie(res, token);
    res.status(201).json({ business: sanitizeBusiness(business) });
  } catch (error) { next(error); }
};

/*
 * POST /api/auth/login
 *
 * Cada intento queda registrado: es lo que alimenta el bloqueo por fuerza bruta
 * (bloqueoService). El middleware que va delante ya rechazó a quien está
 * bloqueado, así que acá sólo hay que anotar el resultado.
 *
 * Entrar bien borra los fallos previos de esa cuenta desde esa IP. Quien
 * finalmente se acordó la contraseña no tiene que seguir arrastrándolos.
 */
const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;
    const business = await Business.findOne({ where: { email } });
    if (!business || !(await bcrypt.compare(password, business.passwordHash))) {
      await bloqueo.registrar({ req, tipo: 'business', identificador: email, exito: false });
      return res.status(401).json({ message: 'Email o contraseña incorrectos.' });
    }

    /*
     * ── Segundo paso, si la cuenta lo tiene activado ──────────────
     *
     * La contraseña ya está bien. Si falta el código, se contesta que hace
     * falta y NO se emite sesión: el 401 con `TOTP_REQUERIDO` es lo que la
     * pantalla usa para mostrar el campo del código.
     *
     * El pedido siguiente trae email, contraseña y código juntos, y se
     * vuelve a validar todo. Podría emitirse un token intermedio de "media
     * sesión", pero eso es una credencial más para robar, con su propia
     * vigencia y su propia forma de salir mal, a cambio de ahorrarle al
     * navegador una comparación de contraseña que ya sabe hacer.
     *
     * Un código equivocado cuenta como intento fallido para el bloqueo por
     * fuerza bruta, igual que una contraseña equivocada: si no, el segundo
     * factor sería el único lugar del login sin freno.
     */
    const pideCodigo = dosFactores.tieneSegundoFactor(business)
      && !dosFactores.confiaEnEsteDispositivo(req, business);
    if (pideCodigo) {
      const canales = dosFactores.canalesActivos(business);
      const code = req.body?.code;
      if (!code) {
        /*
         * Se informan los canales para que la pantalla sepa qué ofrecer: el
         * campo del código a secas, o además un botón de "mandámelo al mail".
         * Se puede decir sin riesgo porque acá la contraseña YA fue correcta:
         * quien ve esta respuesta es el dueño de la cuenta.
         */
        return res.status(401).json({
          message: canales.includes('app')
            ? 'Escribí el código de tu app de autenticación.'
            : 'Necesitamos un código para confirmar que sos vos.',
          codigo: 'TOTP_REQUERIDO',
          canales,
        });
      }
      const r = await dosFactores.verificar(business, code);
      if (!r.ok) {
        await bloqueo.registrar({ req, tipo: 'business', identificador: email, exito: false });
        return res.status(401).json({
          message: r.motivo === 'repetido'
            ? 'Ese código ya se usó. Esperá a que la app muestre el siguiente.'
            : 'El código no es correcto. Si perdiste el teléfono, usá uno de recuperación.',
          codigo: 'TOTP_REQUERIDO',
          canales,
        });
      }
      if (r.motivo === 'recuperacion') {
        log.warn('auth', 'entró con un código de recuperación', { email: mask.email(email) });
      }
    }

    await bloqueo.registrar({ req, tipo: 'business', identificador: email, exito: true });
    await bloqueo.limpiar({ req, identificador: email });

    /*
     * La sesión se abre recién acá: con la contraseña Y el segundo factor ya
     * comprobados, y el código ya gastado. Si el dueño está en el tope de su
     * plan, abrir le hace lugar cerrando la sesión con menos actividad; nunca
     * rechaza este ingreso, así que el código que se acaba de usar no se
     * pierde en un intento que no entra.
     */
    const token = await sesiones.abrir(req, { type: 'business', businessId: business.id });
    setAuthCookie(res, token);
    if (dosFactores.tieneSegundoFactor(business)) dosFactores.recordarDispositivo(req, res, business);
    res.json({
      business: sanitizeBusiness(business),
      // Para avisarle que gastó uno y le quedan pocos.
      codigosDeRecuperacionRestantes: business.totpSecret ? dosFactores.codigosRestantes(business) : null,
    });
  } catch (error) { next(error); }
};

// POST /api/auth/employee-login
const employeeLogin = async (req, res, next) => {
  try {
    const { email, password } = req.body;
    /*
     * También se busca al suspendido POR EL PLAN, para poder decirle por qué no
     * entra (abajo, después de la contraseña). El desactivado a mano sigue
     * recibiendo "Email o contraseña incorrectos", como siempre.
     */
    let employee = await Employee.findOne({
      where: { email, [Op.or]: [{ activo: true }, { suspendidoPorPlan: true }] },
      include: [{ association: 'cargo' }],
    });
    if (!employee || !employee.passwordHash) {
      await bloqueo.registrar({ req, tipo: 'employee', identificador: email, exito: false });
      return res.status(401).json({ message: 'Email o contraseña incorrectos.' });
    }
    if (!(await bcrypt.compare(password, employee.passwordHash))) {
      await bloqueo.registrar({ req, tipo: 'employee', identificador: email, exito: false });
      return res.status(401).json({ message: 'Email o contraseña incorrectos.' });
    }

    /*
     * Una bajada que llegó a su fecha y nadie aplicó todavía se aplica acá,
     * antes de mirar si está suspendido: si no, el primer empleado que sobra
     * entraría una vez más el día que la cuenta ya bajó. Si la consulta falla
     * se entra como antes; la tarea periódica la aplica igual.
     */
    try {
      await estadoDe(employee.businessId);
      await employee.reload();
    } catch (e) {
      log.warn('auth', 'no se pudo revisar el plan al entrar un empleado', { motivo: e.message });
    }

    /*
     * Suspendido porque la cuenta bajó a un plan con menos usuarios (decisión
     * 19). La contraseña ya se verificó, así que decir el motivo no le
     * confirma nada a quien no la tiene; y "contraseña incorrecta" mandaría a
     * la persona a pedir un cambio que no le sirve.
     */
    if (!employee.activo) {
      if (employee.suspendidoPorPlan) {
        return res.status(403).json({
          codigo: 'EMPLEADO_SUSPENDIDO_PLAN',
          message: 'Tu usuario está suspendido porque la cuenta pasó a un plan con menos usuarios. ' +
            'Pedile al dueño de la cuenta que te habilite.',
        });
      }
      return res.status(401).json({ message: 'Email o contraseña incorrectos.' });
    }

    await bloqueo.registrar({ req, tipo: 'employee', identificador: email, exito: true });
    await bloqueo.limpiar({ req, identificador: email });

    const permisos = employee.cargo?.permisos || {};
    // Sin tope (sólo el dueño lo tiene), pero con su fila: el dueño la ve en
    // la lista de la cuenta y la puede cerrar.
    const token = await sesiones.abrir(req, {
      type: 'employee', businessId: employee.businessId,
      employeeId: employee.id, roleId: employee.roleId, permisos,
    });
    // Registrar sesión (login)
    EmployeeSession.create({
      employeeId: employee.id, ip: clientIp(req), userAgent: userAgent(req),
      loginAt: new Date(), lastSeenAt: new Date(),
    }).catch(() => {});
    await employee.update({ ultimaConexion: new Date() }).catch(() => {});
    setAuthCookie(res, token);
    res.json({ employee: sanitizeEmployee(employee) });
  } catch (error) { next(error); }
};

// POST /api/auth/logout
// La cookie es httpOnly, así que sólo el servidor puede borrarla.
//
// Y se cierra la fila de la sesión. Sin eso, "Salir" sólo borraba la cookie
// de ESTE navegador: la sesión seguía figurando como abierta en la lista de la
// cuenta y contando para el tope del plan. Se lee el token aunque esté vencido
// (quien sale después de media hora quieto lo tiene vencido), pero con la
// firma verificada: nadie cierra una sesión ajena inventando un token.
const logout = async (req, res) => {
  const token = extractToken(req);
  if (token) await sesiones.cerrarPorLogout(decodificarToken(token));
  clearAuthCookie(res);
  res.json({ ok: true });
};

// GET /api/auth/me
const me = async (req, res, next) => {
  try {
    // El front usa esto para cerrar la pantalla por inactividad antes de que
    // el servidor rechace el pedido. Una sola fuente de verdad para el valor.
    const sesion = { inactividadMin: req.auth.idleMin || IDLE_MIN };

    if (req.auth.type === 'business') {
      const b = await Business.findByPk(req.auth.businessId);
      if (!b) return res.status(404).json({ message: 'Negocio no encontrado.' });
      const emisorDueno = await BusinessCuit.findOne({
        where: { businessId: b.id, esPrincipal: true },
        attributes: ['id', 'nombre', 'cuit', 'condicionIva', 'domicilio'],
      });
      // Misma forma que para el empleado, así el front lee `negocio` sin
      // preguntar de qué tipo de sesión se trata.
      return res.json({
        type: 'business',
        data: sanitizeBusiness(b),
        negocio: {
          id: b.id, nombreNegocio: b.nombreNegocio, cuit: b.cuit, telefono: b.telefono,
          emisor: emisorDueno?.toJSON() || null,
        },
        sesion,
      });
    }
    const e = await Employee.findByPk(req.auth.employeeId, { include: [{ association: 'cargo' }, { association: 'local' }] });
    if (!e) return res.status(404).json({ message: 'Empleado no encontrado.' });

    // El empleado necesita saber en qué negocio está: el nombre aparece en la
    // barra superior, y el CUIT y el nombre fiscal en tickets y comprobantes.
    // Se manda sólo eso — email del dueño, teléfono personal y hash de
    // contraseña no tienen por qué salir del lado del dueño.
    const negocio = await Business.findByPk(req.auth.businessId, {
      attributes: ['id', 'nombreNegocio', 'cuit', 'telefono'],
    });
    const emisor = await BusinessCuit.findOne({
      where: { businessId: req.auth.businessId, esPrincipal: true },
      attributes: ['id', 'nombre', 'cuit', 'condicionIva', 'domicilio'],
    });

    res.json({
      type: 'employee',
      data: sanitizeEmployee(e),
      // Un revendedor (con alcance de cuentas de ML) sólo necesita el nombre: el CUIT, el teléfono y el emisor son del dueño.
      negocio: !negocio ? null
        : req.auth.mlAccountIds ? { id: negocio.id, nombreNegocio: negocio.nombreNegocio }
          : { ...negocio.toJSON(), emisor: emisor?.toJSON() || null },
      sesion,
    });
  } catch (error) { next(error); }
};

// ── Recuperación de contraseña (dueño) ───────────────────────────
// Flujo:
//   1) POST /auth/forgot-password  { email, cuit }
//        - valida que ambos matcheen a un business.
//        - genera código de 6 dígitos, lo guarda con expiración 15min y 4 intentos.
//        - manda mail con el código.
//        - devuelve 200 SIEMPRE (no revelamos si el email existe o no).
//   2) POST /auth/verify-reset-code  { email, code }
//        - valida contra el código vigente más reciente.
//        - descuenta 1 intento en cada fallo.
//        - si intentos = 0, invalida y manda alerta al mail del dueño.
//   3) POST /auth/reset-password  { email, code, newPassword }
//        - valida (mismo criterio que verify), y si OK actualiza el passwordHash.
//        - la validación de fortaleza de newPassword se hace en el middleware.

const CODE_EXPIRATION_MIN = 15;
const MAX_ATTEMPTS = 4;

/*
 * Math.random no es criptográficamente seguro: su secuencia es predecible a
 * partir de suficientes salidas, y esto es un secreto temporal que da acceso a
 * cambiar una contraseña. randomInt usa el generador del sistema.
 */
function genCode() {
  return String(crypto.randomInt(100000, 1000000)); // 6 dígitos
}

const forgotPassword = async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const cuit  = String(req.body?.cuit  || '').replace(/[^0-9]/g, '');
    if (!email || !cuit) {
      return res.status(400).json({ message: 'Email y CUIT son obligatorios.' });
    }
    if (cuit.length !== 11) {
      return res.status(400).json({ message: 'El CUIT debe tener 11 dígitos.' });
    }

    /*
     * Respuesta neutra, siempre la misma.
     *
     * Antes se devolvía 404 cuando el par email/CUIT no coincidía. Era más
     * cómodo para el dueño que se equivoca, pero convertía este endpoint en un
     * oráculo: probando pares se puede averiguar qué cuentas existen y con qué
     * CUIT operan. Los CUIT de empresas son públicos, así que la lista de
     * clientes de Stocker quedaba enumerable desde afuera.
     *
     * Ahora la respuesta no distingue los casos. Si los datos son correctos se
     * manda el código; si no, no se manda nada, y el mensaje es idéntico.
     */
    const RESPUESTA_NEUTRA = {
      ok: true,
      message: 'Si los datos coinciden con una cuenta, te enviamos un código al email registrado. Revisá tu casilla y la carpeta de spam.',
    };

    const business = await Business.findOne({ where: { email } });
    if (!business || String(business.cuit).replace(/[^0-9]/g, '') !== cuit) {
      // Se registra del lado del servidor para poder detectar barridos, con el
      // email enmascarado.
      log.warn('auth', 'pedido de recuperación con datos que no coinciden', { email: mask.email(email) });
      return res.json(RESPUESTA_NEUTRA);
    }

    // Invalidar códigos previos no usados del mismo business
    await PasswordResetCode.update(
      { usedAt: new Date() },
      { where: { businessId: business.id, usedAt: null } }
    );

    const code    = genCode();
    const expires = new Date(Date.now() + CODE_EXPIRATION_MIN * 60_000);
    await PasswordResetCode.create({
      businessId: business.id,
      code, attemptsLeft: MAX_ATTEMPTS, expiresAt: expires,
    });

    // Disparamos el envío y esperamos hasta 15s. Si tarda más, respondemos igual
    // (el envío sigue en background). Railway → Gmail SMTP a veces tiene latencia
    // alta en cold-start; no queremos que el usuario piense que falló.
    const sendPromise = sendPasswordResetCode({
      to: business.email,
      ownerName: business.ownerNombre,
      code,
      businessName: business.nombreNegocio,
      expiresInMinutes: CODE_EXPIRATION_MIN,
    }).catch((err) => {
      log.error('auth', 'no se pudo enviar el código de recuperación', { motivo: sinDatos(err.message, 160) });
      return { _error: err.message };
    });

    // Race sólo para el TIEMPO de la respuesta HTTP; el send sigue en background.
    const timeoutSentinel = Symbol('timeout');
    const raced = await Promise.race([
      sendPromise,
      new Promise((r) => setTimeout(() => r(timeoutSentinel), 15000)),
    ]);
    const timedOut = raced === timeoutSentinel;
    const mailError = raced && raced._error;

    /*
     * Misma respuesta que cuando los datos no coinciden, sin excepción.
     *
     * Antes se devolvía el email completo y un mensaje distinto según si el
     * envío salió, tardó o falló. Cualquiera de esas diferencias alcanza para
     * distinguir un par válido de uno inválido, que es justo lo que la
     * respuesta neutra evita. El problema de envío se registra del lado del
     * servidor, donde sirve para diagnosticar sin filtrar nada.
     */
    if (mailError) log.error('auth', 'falló el envío del código de recuperación', { detalle: mailError });
    else if (timedOut) log.warn('auth', 'el envío del código superó los 15s; sigue en segundo plano');

    res.json(RESPUESTA_NEUTRA);
  } catch (error) { next(error); }
};

// Enmascara email para mostrar sólo primera letra + dominio: d***n45@gmail.com
function maskEmail(email) {
  const [user, domain] = String(email || '').split('@');
  if (!user || !domain) return email;
  if (user.length <= 2) return `${user[0]}*@${domain}`;
  return `${user[0]}${'*'.repeat(Math.min(user.length - 2, 4))}${user.slice(-1)}@${domain}`;
}

// Busca el reset code vigente y valida. Devuelve el business + la row.
async function findVigentReset({ email, code }) {
  const business = await Business.findOne({ where: { email: String(email || '').trim().toLowerCase() } });
  if (!business) return { error: 'notfound' };
  const reset = await PasswordResetCode.findOne({
    where: {
      businessId: business.id,
      usedAt: null,
      expiresAt: { [Op.gt]: new Date() },
    },
    order: [['createdAt', 'DESC']],
  });
  if (!reset) return { error: 'expired', business };
  if (reset.attemptsLeft <= 0) return { error: 'noattempts', business, reset };
  if (String(reset.code) !== String(code || '').trim()) return { error: 'wrong', business, reset };
  return { business, reset };
}

const verifyResetCode = async (req, res, next) => {
  try {
    const { email, code } = req.body || {};
    if (!email || !code) return res.status(400).json({ message: 'Email y código son obligatorios.' });

    const result = await findVigentReset({ email, code });

    if (result.error === 'notfound' || result.error === 'expired') {
      return res.status(400).json({ message: 'No hay un código vigente. Volvé a pedir un nuevo código.' });
    }
    if (result.error === 'noattempts') {
      return res.status(400).json({ message: 'Superaste el número de intentos. Volvé a pedir un nuevo código.' });
    }
    if (result.error === 'wrong') {
      const nextAttempts = result.reset.attemptsLeft - 1;
      await result.reset.update({ attemptsLeft: nextAttempts });

      // Si se agotaron, mandar alerta al dueño (si aún no la mandamos por este código)
      if (nextAttempts <= 0 && !result.reset.alertSentAt) {
        const ip = req.headers['x-forwarded-for']?.toString().split(',')[0].trim() || req.ip;
        sendPasswordResetAlert({
          to: result.business.email,
          ownerName: result.business.ownerNombre,
          businessName: result.business.nombreNegocio,
          attemptedAt: new Date(),
          ip,
        }).catch((err) => log.error('auth', 'no se pudo enviar el aviso de seguridad', { motivo: sinDatos(err.message, 160) }));
        await result.reset.update({ alertSentAt: new Date() });
      }

      return res.status(400).json({
        message: 'Código incorrecto.',
        attemptsLeft: Math.max(0, nextAttempts),
      });
    }

    // OK
    res.json({ ok: true, message: 'Código válido. Podés cambiar la contraseña.' });
  } catch (error) { next(error); }
};

const resetPassword = async (req, res, next) => {
  try {
    const { email, code, newPassword } = req.body || {};
    if (!email || !code || !newPassword) {
      return res.status(400).json({ message: 'Email, código y nueva contraseña son obligatorios.' });
    }
    const result = await findVigentReset({ email, code });
    if (result.error) {
      return res.status(400).json({ message: 'El código no es válido o expiró. Reintentá el proceso.' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    /*
     * Y se cierran TODAS las sesiones abiertas, en cualquier computadora.
     *
     * Este camino es el que usa alguien que perdió el control de su cuenta.
     * Cambiar la contraseña sin cerrar las sesiones es la peor combinación
     * posible: la persona cree que echó al intruso y el intruso sigue adentro
     * con su cookie hasta el tope de 24 h.
     */
    const corte = corteDeSesiones();
    await result.business.update({ passwordHash, sesionesDesde: corte });
    // Las filas del dueño también, todas: la lista no puede seguir mostrando
    // abiertas sesiones que ya no entran. Las de los empleados no se tocan:
    // entran con SU contraseña, que nadie cambió.
    await sesiones.cerrar({
      businessId: result.business.id, tipo: 'business', motivo: 'password', ahora: corte,
    });
    await result.reset.update({ usedAt: new Date() });

    res.json({ ok: true, message: 'Contraseña actualizada. Ya podés iniciar sesión.' });
  } catch (error) { next(error); }
};

/*
 * POST /api/auth/2fa/enviar   { email, password, canal }
 *
 * Manda el código de un solo uso ANTES de entrar, cuando el segundo factor es
 * el mail o el WhatsApp. Pide la contraseña: si no, cualquiera con un email
 * ajeno podría hacer que le lleguen códigos al dueño hasta que se canse — y de
 * paso convertirnos en herramienta de spam contra su casilla.
 *
 * La respuesta no distingue entre contraseña mala y cuenta inexistente, igual
 * que el login: este endpoint no puede ser el que revele qué cuentas existen.
 */
const enviarCodigo2FA = async (req, res, next) => {
  try {
    const { email, password, canal } = req.body || {};
    const business = await Business.findOne({ where: { email } });
    if (!business || !(await bcrypt.compare(String(password || ''), business.passwordHash))) {
      await bloqueo.registrar({ req, tipo: 'business', identificador: email, exito: false });
      return res.status(401).json({ message: 'Email o contraseña incorrectos.' });
    }

    const activos = dosFactores.canalesActivos(business);
    if (!activos.includes(canal)) {
      return res.status(400).json({ message: 'Esa forma de recibir el código no está activada en tu cuenta.' });
    }

    const { destinoEnmascarado } = await codigos.emitirCodigo({
      business, tipo: dosFactores.TIPO_LOGIN, canal,
    });
    res.json({ message: `Te mandamos un código a ${destinoEnmascarado}.`, destino: destinoEnmascarado });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    next(error);
  }
};

module.exports = {
  register, login, employeeLogin, logout, me,
  forgotPassword, verifyResetCode, resetPassword, enviarCodigo2FA,
};
