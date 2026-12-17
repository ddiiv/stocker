import { useEffect, useState } from "react";
import Modal from "../ui/Modal";
import PhoneInput from "../ui/PhoneInput";
import PasswordStrength from "../ui/PasswordStrength";
import { evaluatePassword } from "../../utils/passwordPolicy";
import { permisosVacios } from "../../utils/permissions";
import PermissionsMatrix from "./PermissionsMatrix";
import { NOMBRE_CARGO_REVENDEDOR, esCargoRevendedor } from "../../utils/revendedor";

const emptyPermisos = permisosVacios;

const emptyForm = { nombre: "", apellido: "", email: "", telefono: "", dni: "", roleId: "", locationId: "", password: "" };

/*
 * `cuentas` son las de Mercado Libre del negocio (vacío si quien edita no ve integraciones) y `onCrearCargo` crea el
 * cargo de revendedor y devuelve el cargo nuevo: son lo que hace falta para marcar a un empleado como revendedor.
 */
export default function EmployeeFormModal({ open, onClose, onSave, posList = [], roleList = [], employee, cuentas = [], onCrearCargo }) {
  const [form, setForm] = useState(emptyForm);
  // Revendedor de ML: sólo opera las cuentas tildadas (el backend lo llama `mlAccountIds`; null = todas, como siempre).
  const [esRev, setEsRev] = useState(false);
  const [cuentasSel, setCuentasSel] = useState([]);
  const [creandoCargo, setCreandoCargo] = useState(false);
  const [permisos, setPermisos] = useState(emptyPermisos());
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const isEdit = !!employee;

  useEffect(() => {
    if (open) {
      setForm(employee ? { nombre: employee.nombre, apellido: employee.apellido, email: employee.email, telefono: employee.telefono || "", dni: employee.dni || "", roleId: employee.roleId || "", locationId: employee.locationId || "", password: "" } : emptyForm);
      setPermisos(employee?.cargo?.permisos || emptyPermisos());
      setEsRev(Array.isArray(employee?.mlAccountIds));
      setCuentasSel(Array.isArray(employee?.mlAccountIds) ? employee.mlAccountIds : []);
      setError("");
    }
  }, [open, employee]);

  function set(k, v) { setForm((f) => ({ ...f, [k]: v })); }

  const alternarCuenta = (id) => setCuentasSel((l) => (l.includes(id) ? l.filter((x) => x !== id) : [...l, id]));
  // Las de tipo revendedor primero: es el caso de uso. Las propias también se pueden dar, por si hace falta.
  const cuentasOrdenadas = [...cuentas].sort((a, b) => (b.tipo === "revendedor") - (a.tipo === "revendedor"));
  const cargoElegido = roleList.find((r) => String(r.id) === String(form.roleId));
  const cargoRevendedor = roleList.find((r) => esCargoRevendedor(r.permisos));

  // Usa el cargo de revendedor que ya existe o, si no hay, lo crea.
  async function usarCargoRevendedor() {
    setError("");
    if (cargoRevendedor) return set("roleId", cargoRevendedor.id);
    setCreandoCargo(true);
    try {
      const nuevo = await onCrearCargo();
      set("roleId", nuevo.id);
    } catch (err) {
      setError(err.response?.data?.message || "No se pudo crear el cargo.");
    } finally { setCreandoCargo(false); }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    if (!form.nombre.trim() || !form.apellido.trim() || !form.email.trim() || !form.dni.trim())
      return setError("Nombre, apellido, email y DNI son obligatorios.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim()))
      return setError("Email inválido.");
    if (!/^\d{7,8}$/.test(form.dni.replace(/\D/g, "")))
      return setError("DNI inválido (7 u 8 dígitos).");
    // Password sólo obligatoria al crear (en editar puede quedar vacía → no cambia)
    if (!isEdit && !evaluatePassword(form.password).valid)
      return setError("La contraseña no cumple los requisitos.");
    if (isEdit && form.password && !evaluatePassword(form.password).valid)
      return setError("La contraseña nueva no cumple los requisitos.");
    if (esRev && !cuentasSel.length) return setError("Elegí al menos una cuenta de Mercado Libre para el revendedor.");
    if (esRev && !form.roleId) return setError("El revendedor necesita un cargo: usá el botón para crear o elegir el de revendedor.");
    setSaving(true);
    try {
      // No enviamos password vacío al editar (evita hash null)
      const payload = { ...form, permisos };
      // Destildarlo en un revendedor ya existente le devuelve el alcance de siempre (null = todas las cuentas).
      if (esRev) payload.mlAccountIds = cuentasSel;
      else if (Array.isArray(employee?.mlAccountIds)) payload.mlAccountIds = null;
      if (isEdit && !payload.password) delete payload.password;
      await onSave(payload);
      onClose();
    } catch (err) {
      const data = err.response?.data;
      setError(data?.requisitos ? `Contraseña: ${data.requisitos.join(", ")}` : (data?.message || "No se pudo guardar el empleado."));
    } finally { setSaving(false); }
  }

  return (
    <Modal open={open} onClose={onClose} title={isEdit ? "Editar empleado" : "Nuevo empleado"} width="max-w-2xl">
      <form onSubmit={handleSubmit} className="space-y-5">
        {error && <p className="rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{error}</p>}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div><label className="label">Nombre *</label><input className="input" required minLength={2} maxLength={100} value={form.nombre} onChange={(e) => set("nombre", e.target.value)} /></div>
          <div><label className="label">Apellido *</label><input className="input" required minLength={2} maxLength={100} value={form.apellido} onChange={(e) => set("apellido", e.target.value)} /></div>
          <div>
            <label className="label">DNI *</label>
            <input className="input font-mono" required inputMode="numeric" maxLength={8} pattern="[0-9]{7,8}" placeholder="30111222" value={form.dni} onChange={(e) => set("dni", e.target.value.replace(/\D/g, "").slice(0, 8))} />
          </div>
          <div className="col-span-2">
            <label className="label">Teléfono</label>
            <PhoneInput value={form.telefono} onChange={(v) => set("telefono", v)} />
          </div>
          <div><label className="label">Email *</label><input className="input" type="email" required maxLength={150} value={form.email} onChange={(e) => set("email", e.target.value.trim())} /></div>
          <div>
            <label className="label">Contraseña {isEdit && <span className="text-ink-500 font-normal">(dejar vacío = sin cambios)</span>}</label>
            <input className="input" type="password" autoComplete="new-password" value={form.password} onChange={(e) => set("password", e.target.value)} />
            {form.password && <PasswordStrength password={form.password} />}
            {/*
              Sólo al editar y sólo si de verdad se escribió una contraseña
              nueva: en el alta no hay sesiones que cerrar, y un cartel que
              aparece siempre se deja de leer.
            */}
            {isEdit && form.password && (
              <p className="mt-2 rounded-md bg-paper-200 px-3 py-2 text-xs text-ink-700">
                Se van a cerrar las sesiones que esta persona tenga abiertas, en cualquier
                dispositivo. Si está vendiendo, va a tener que entrar de nuevo.
              </p>
            )}
          </div>
          <div>
            <label className="label">Cargo</label>
            <select className="input" value={form.roleId} onChange={(e) => set("roleId", e.target.value)}>
              <option value="">Sin cargo</option>
              {roleList.map((r) => <option key={r.id} value={r.id}>{r.nombre}</option>)}
            </select>
          </div>
          <div>
            <label className="label">Local asignado</label>
            <select className="input" value={form.locationId} onChange={(e) => set("locationId", e.target.value)}>
              <option value="">Sin local específico</option>
              {posList.map((p) => <option key={p.id} value={p.id}>{p.nombre}</option>)}
            </select>
          </div>
        </div>

        <div className="rounded-md border border-line bg-paper-100 p-3">
          <label className="flex items-start gap-2 text-sm text-ink-800">
            <input type="checkbox" className="mt-1" checked={esRev} onChange={(e) => setEsRev(e.target.checked)} />
            <span>
              Es revendedor de Mercado Libre
              <span className="block text-xs text-ink-500">
                Sólo ve y opera las cuentas que tildes: publicar, publicaciones, postventa, envíos del día y su stock
                disponible. Nada más del negocio (ventas, caja, clientes, costos).
              </span>
            </span>
          </label>
          {esRev && (
            <div className="mt-3 space-y-3">
              {cuentasOrdenadas.length === 0 ? (
                <p className="text-xs text-brass-700">
                  No hay cuentas de Mercado Libre para elegir. Conectalas en Plataformas → Mercado Libre
                  (hace falta el permiso de integraciones para verlas acá).
                </p>
              ) : (
                <fieldset>
                  <legend className="label mb-1">Cuentas que puede operar *</legend>
                  <ul className="space-y-1">
                    {cuentasOrdenadas.map((c) => (
                      <li key={c.id}>
                        <label className="flex min-h-11 min-w-0 items-center gap-2 text-sm text-ink-800 sm:min-h-0">
                          <input type="checkbox" checked={cuentasSel.includes(c.id)} onChange={() => alternarCuenta(c.id)} />
                          <span className="min-w-0 break-all">{c.nombre}</span>
                          <span className="badge bg-paper-200 text-ink-700">{c.tipo === "revendedor" ? "Revendedor" : "Propia"}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                </fieldset>
              )}
              <div className="text-xs text-ink-600">
                <p>
                  Su cargo tiene que ser el de revendedor: Stock sólo ver, Integraciones ver y editar y todo lo demás sin
                  acceso. Con permisos de más el servidor rechaza el alta.
                </p>
                {esCargoRevendedor(cargoElegido?.permisos) ? (
                  <p className="mt-1 font-medium text-teal-700">Cargo elegido: «{cargoElegido.nombre}», el adecuado.</p>
                ) : (
                  <button type="button" className="btn-ghost mt-1.5 px-2 py-1 text-xs" onClick={usarCargoRevendedor} disabled={creandoCargo}>
                    {creandoCargo ? "Creando…"
                      : cargoRevendedor ? `Usar el cargo «${cargoRevendedor.nombre}»`
                        : `Crear el cargo «${NOMBRE_CARGO_REVENDEDOR}» y usarlo`}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        <div>
          <p className="label mb-2">Permisos personalizados (sobreescriben los del cargo)</p>
          <PermissionsMatrix permisos={permisos} onChange={(k, v) => setPermisos({ ...permisos, [k]: v })} />
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-ghost" onClick={onClose}>Cancelar</button>
          <button type="submit" className="btn-accent" disabled={saving}>{saving ? "Guardando…" : "Guardar empleado"}</button>
        </div>
      </form>
    </Modal>
  );
}
