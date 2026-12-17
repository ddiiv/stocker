import { useEffect, useState } from "react";
import { Plus, Users, PencilLine, Power, MapPin, ShieldCheck, Activity, Monitor, Lock, LockOpen } from "lucide-react";
import { fetchEmployees, fetchPos, fetchRoles, createEmployee, updateEmployee, toggleEmployeeActive, createLocation, createRole, updateRole, fetchEmployeeSessions, desbloquearEmpleado, updateLocation } from "../services/employeeService";
import { MODOS_MAYORISTA, describir as describirRegla } from "../utils/reglaMayorista";
import { mensajeDeError } from "../utils/errores";
import { initials, formatDateTime } from "../utils/formatters";
import { PageHeader, EmptyState, Card } from "../components/ui/Layout";
import EmployeeFormModal from "../components/employees/EmployeeFormModal";
import Modal from "../components/ui/Modal";
import { useForm } from "react-hook-form";
import { permisosVacios, PERM_MODULES, esAdministradorTotal, canView } from "../utils/permissions";
import PermissionsMatrix from "../components/employees/PermissionsMatrix";
import { useAuth } from "../context/AuthContext";
import { getMlCuentas } from "../services/mercadolibreService";
import { NOMBRE_CARGO_REVENDEDOR, PERMISOS_REVENDEDOR } from "../utils/revendedor";

export default function EmployeesPage() {
  /*
   * Levantar un bloqueo es del titular de la cuenta y de nadie más.
   *
   * Es una decisión de seguridad —distinguir a quien se equivocó de tecla de
   * quien está probando contraseñas—, así que no va con el módulo de empleados:
   * un cargo con permiso de editar empleados administra gente, no el acceso.
   */
  const { user } = useAuth();
  const esDuenio = esAdministradorTotal(user);

  const [employees, setEmployees] = useState([]);
  const [locations, setLocations] = useState([]);
  const [roles, setRoles] = useState([]);
  // Las cuentas de ML, para asignarlas a un revendedor y nombrarlas en la lista. Sólo las ve quien tiene integraciones.
  const [cuentas, setCuentas] = useState([]);
  const verCuentas = canView(user, "integraciones");
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [locationModal, setLocationModal] = useState(false);
  const [roleModal, setRoleModal] = useState(false);
  const [roleEditando, setRoleEditando] = useState(null);
  const [sessionsFor, setSessionsFor] = useState(null);

  async function load() {
    setLoading(true);
    const [emps, locs, rls, cts] = await Promise.all([
      fetchEmployees(), fetchPos(), fetchRoles(),
      verCuentas ? getMlCuentas().then((r) => r.cuentas || []).catch(() => []) : [],
    ]);
    setEmployees(emps);
    setLocations(locs);
    setRoles(rls);
    setCuentas(cts);
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  async function handleSave(form) {
    if (editing) await updateEmployee(editing.id, form);
    else await createEmployee(form);
    await load();
  }

  // El cargo de un revendedor, con el tope de permisos que acepta el servidor. Devuelve el cargo creado.
  async function crearCargoRevendedor() {
    const nuevo = await createRole({ nombre: NOMBRE_CARGO_REVENDEDOR, permisos: PERMISOS_REVENDEDOR });
    await load();
    return nuevo;
  }

  /*
   * Activar ocupa un lugar del plan: sin lugar, el servidor contesta con el
   * motivo (tope de usuarios) y se muestra. Antes el error se perdía y el
   * botón parecía no hacer nada.
   */
  async function handleToggle(id) {
    try {
      await toggleEmployeeActive(id);
    } catch (err) {
      alert(err.response?.data?.message || "No se pudo cambiar el estado del empleado.");
    }
    await load();
  }

  // Los que quedaron afuera porque la cuenta bajó a un plan con menos usuarios.
  const suspendidosPorPlan = employees.filter((e) => !e.activo && e.suspendidoPorPlan);

  /*
   * Levantar el bloqueo por intentos fallidos.
   *
   * Se avisa con el mensaje del servidor porque no siempre alcanza: si los
   * intentos vinieron todos de la misma red, el bloqueo por IP sigue corriendo
   * y la persona no va a poder entrar igual.
   */
  const [desbloqueando, setDesbloqueando] = useState(null);
  async function handleDesbloquear(e) {
    setDesbloqueando(e.id);
    try {
      const r = await desbloquearEmpleado(e.id);
      await load();
      alert(r.mensaje);
    } catch (err) {
      alert(err.response?.data?.message || "No se pudo levantar el bloqueo.");
    }
    setDesbloqueando(null);
  }

  return (
    <div>
      <PageHeader
        title="Empleados"
        subtitle="Perfiles, cargos, permisos y locales asignados"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button className="btn-ghost" onClick={() => setLocationModal(true)}><MapPin size={15} /> Nuevo local</button>
            <button className="btn-ghost" onClick={() => { setRoleEditando(null); setRoleModal(true); }}><ShieldCheck size={15} /> Nuevo cargo</button>
            <button className="btn-accent" onClick={() => { setEditing(null); setModalOpen(true); }}><Plus size={15} /> Nuevo empleado</button>
          </div>
        }
      />

      <div className="mb-5 grid gap-4 sm:grid-cols-3">
        <Card><p className="text-xs uppercase tracking-wide text-ink-600">Total empleados</p><p className="mt-2 font-display text-2xl font-semibold">{employees.length}</p></Card>
        <Card><p className="text-xs uppercase tracking-wide text-ink-600">Activos</p><p className="mt-2 font-display text-2xl font-semibold text-teal-600">{employees.filter((e) => e.activo).length}</p></Card>
        <Card><p className="text-xs uppercase tracking-wide text-ink-600">Locales</p><p className="mt-2 font-display text-2xl font-semibold">{locations.length}</p></Card>
      </div>

      {suspendidosPorPlan.length > 0 && (
        <Card className="mb-5 border-l-4 border-l-brass-500">
          <p className="text-sm text-ink-700">
            <strong>{suspendidosPorPlan.length} usuario{suspendidosPorPlan.length === 1 ? "" : "s"} suspendido{suspendidosPorPlan.length === 1 ? "" : "s"} por el plan.</strong>{" "}
            La cuenta pasó a un plan con menos usuarios: siguen guardados con todo su historial, pero no
            pueden entrar. Vuelven solos si subís de plan; para usar a uno ahora, desactivá a otro y activalo.
          </p>
        </Card>
      )}

      {loading ? (
        <div className="card p-0">{Array.from({ length: 4 }).map((_, i) => <div key={i} className="h-20 animate-pulse border-b border-line last:border-0" />)}</div>
      ) : employees.length === 0 ? (
        <EmptyState icon={Users} title="Sin empleados" description="Creá el primer perfil para tu equipo." />
      ) : (
        <div className="card overflow-x-auto p-0">
          <table className="w-full min-w-[680px] text-sm">
            <thead><tr className="border-b border-line bg-paper-100 text-left text-xs uppercase tracking-wide text-ink-600">
              <th className="px-3 py-3 font-medium">Empleado</th>
              <th className="px-3 py-3 font-medium">Cargo</th>
              <th className="px-3 py-3 font-medium">Local</th>
              <th className="px-3 py-3 font-medium">Última conexión</th>
              <th className="px-3 py-3 font-medium">Estado</th>
              <th className="px-3 py-3 font-medium" />
            </tr></thead>
            <tbody>
              {employees.map((e) => (
                <tr key={e.id} className="border-b border-line last:border-0 hover:bg-paper-100/70">
                  <td className="px-3 py-3">
                    <div className="flex items-center gap-3">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ink-950 text-xs font-semibold text-paper-50">{initials(e.nombre, e.apellido)}</div>
                      <div><p className="text-ink-900">{e.nombre} {e.apellido}</p><p className="max-w-[140px] xl:max-w-none truncate text-xs text-ink-500" title={e.email}>{e.email}</p></div>
                    </div>
                  </td>
                  <td className="px-3 py-3 text-ink-700">
                    {e.cargo?.nombre || "Sin cargo"}
                    {/* Con cuentas de ML asignadas sólo opera esas (ver el alta). */}
                    {Array.isArray(e.mlAccountIds) && (
                      <p className="mt-1 text-xs">
                        <span className="badge badge-ok">Revendedor ML</span>{" "}
                        <span className="text-ink-500">
                          {e.mlAccountIds.length === 0 ? "sin cuentas"
                            : e.mlAccountIds.map((id) => cuentas.find((c) => c.id === id)?.nombre || `cuenta ${id}`).join(", ")}
                        </span>
                      </p>
                    )}
                  </td>
                  <td className="px-3 py-3 text-ink-700">{e.local?.nombre || "—"}</td>
                  <td className="px-3 py-3 text-ink-500 text-xs">{e.ultimaConexion ? new Date(e.ultimaConexion).toLocaleString("es-AR") : "Nunca"}</td>
                  <td className="px-3 py-3">
                    {!e.activo && e.suspendidoPorPlan ? (
                      <span className="badge badge-low" title="La cuenta pasó a un plan con menos usuarios. Vuelve solo si subís de plan.">
                        Suspendido por el plan
                      </span>
                    ) : (
                      <span className={`badge ${e.activo ? "badge-ok" : "badge-out"}`}>{e.activo ? "Activo" : "Inactivo"}</span>
                    )}
                    {/* El bloqueo por intentos fallidos no es lo mismo que estar
                        inactivo: la cuenta está habilitada, pero el login no la
                        deja pasar hasta que se venza. */}
                    {e.bloqueo?.bloqueado && (
                      <span
                        className="badge badge-low ml-1"
                        title={esDuenio
                          ? `Se vence solo en ${e.bloqueo.minutos} min`
                          : `Se vence solo en ${e.bloqueo.minutos} min. Sólo el dueño puede levantarlo antes.`}
                      >
                        <Lock size={11} className="mr-1" /> Bloqueado {e.bloqueo.minutos}′
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    <div className="flex justify-end gap-1">
                      {e.bloqueo?.bloqueado && esDuenio && (
                        <button
                          className="btn-ghost px-2 py-1.5 text-brass-700"
                          title="Levantar el bloqueo por intentos fallidos"
                          disabled={desbloqueando === e.id}
                          onClick={() => handleDesbloquear(e)}
                        >
                          <LockOpen size={14} />
                        </button>
                      )}
                      <button className="btn-ghost px-2 py-1.5" title="Sesiones" onClick={() => setSessionsFor(e)}><Activity size={14} /></button>
                      <button className="btn-ghost px-2 py-1.5" title="Editar" onClick={() => { setEditing(e); setModalOpen(true); }}><PencilLine size={14} /></button>
                      <button className="btn-ghost px-2 py-1.5" title={e.activo ? "Desactivar" : e.suspendidoPorPlan ? "Volver a usar (ocupa un lugar del plan)" : "Activar"} onClick={() => handleToggle(e.id)}><Power size={14} /></button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Cargos: sin esto los permisos sólo se podían definir al crear el cargo
          y no había forma de corregirlos después desde la aplicación. */}
      {roles.length > 0 && (
        <div className="mt-8">
          <h3 className="mb-1 font-display text-lg font-semibold text-ink-950">Cargos y permisos</h3>
          <p className="mb-3 text-sm text-ink-600">
            Definen qué puede ver y hacer cada empleado. Tocá un cargo para ajustarlo.
          </p>
          <Card className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] text-sm">
                <thead>
                  <tr className="border-b border-line bg-paper-100 text-left text-xs uppercase tracking-wide text-ink-600">
                    <th className="px-4 py-2 font-medium">Cargo</th>
                    <th className="px-4 py-2 font-medium">Empleados</th>
                    <th className="px-4 py-2 font-medium">Secciones con acceso</th>
                    <th className="px-4 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {roles.map((r) => {
                    const conAcceso = PERM_MODULES.filter((m) => {
                      const nivel = r.permisos?.[m.key];
                      return nivel === "ver" || nivel === "editar";
                    });
                    const cuantos = employees.filter((e) => e.roleId === r.id).length;
                    return (
                      <tr
                        key={r.id}
                        className="cursor-pointer border-b border-line last:border-0 hover:bg-paper-100/70"
                        onClick={() => { setRoleEditando(r); setRoleModal(true); }}
                      >
                        <td className="px-4 py-3 font-medium text-ink-900">{r.nombre}</td>
                        <td className="px-4 py-3 text-ink-700">{cuantos}</td>
                        <td className="px-4 py-3">
                          {conAcceso.length === 0 ? (
                            <span className="text-xs text-ink-400">Sin acceso a ninguna sección</span>
                          ) : (
                            <span className="flex flex-wrap gap-1">
                              {conAcceso.map((m) => (
                                <span key={m.key} className={`badge ${r.permisos[m.key] === "editar" ? "badge-ok" : "badge-low"}`}>
                                  {m.label}
                                </span>
                              ))}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <span className="btn-ghost text-xs"><PencilLine size={13} /> Editar</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}

      <EmployeeFormModal open={modalOpen} onClose={() => setModalOpen(false)} onSave={handleSave} posList={locations} roleList={roles} employee={editing}
        cuentas={cuentas} onCrearCargo={crearCargoRevendedor} />
      <NewLocationModal open={locationModal} onClose={() => { setLocationModal(false); load(); }} />
      <RoleModal open={roleModal} role={roleEditando} onClose={() => { setRoleModal(false); setRoleEditando(null); load(); }} />
      <SessionsModal employee={sessionsFor} onClose={() => setSessionsFor(null)} />

      <LocalesCard locations={locations} onChange={load} />
    </div>
  );
}

/*
 * Los tipos de local, en un solo lugar.
 *
 * Estaban escritos dos veces —en esta tabla y en el alta— y se separaron: el
 * alta nunca ofreció "evento", así que sólo se podía marcar un local como
 * evento creándolo primero como local de venta y cambiándolo después. Con la
 * lista acá, un tipo nuevo aparece en los dos lados o en ninguno.
 *
 * `ayuda` es la explicación que se muestra al elegirlo. El tipo define todo el
 * circuito del lugar, y elegirlo a ciegas por el nombre es cómo se termina
 * vendiendo desde un depósito.
 *
 * El valor guardado dice `feria` y la etiqueta dice `Evento`: en la interfaz se
 * renombró, pero los locales ya creados tienen `feria` en la base.
 */
const TIPOS_LOCAL = [
  {
    value: "local",
    label: "Local de venta",
    ayuda: "Vende al público. Recibe mercadería por transferencia desde un depósito.",
  },
  {
    value: "deposito",
    label: "Depósito",
    ayuda: "Recibe la mercadería nueva y la transfiere a los locales. No se puede vender desde acá.",
  },
  {
    value: "online",
    label: "Online / Envíos",
    ayuda: "El stock reservado para las ventas web: es el único que se publica en Mercado Libre. Vende y pide reposición como un local.",
  },
  {
    value: "feria",
    label: "Evento (sin stock)",
    ayuda: "Vende sin llevar inventario: sólo queda registrado qué se vendió. No recibe reposición ni entra al depósito, y sólo vende productos del catálogo de evento.",
  },
];

const ayudaDeTipo = (tipo) =>
  TIPOS_LOCAL.find((t) => t.value === tipo)?.ayuda || TIPOS_LOCAL[0].ayuda;

/*
 * Locales y depósitos, con su tipo editable.
 *
 * Sin esta tabla, un negocio que ya tenía sus locales cargados no tenía cómo
 * marcar cuál es el depósito, y el circuito de reposición quedaba inalcanzable
 * salvo creando un local nuevo.
 */
/*
 * La regla de precio mayorista de un local.
 *
 * Tiene estado propio, y no es un capricho: el servidor rechaza un modo "por
 * monto" sin monto —una regla que nunca se cumple dejaría todo a precio
 * minorista sin que nadie entienda por qué—, pero el campo del monto sólo
 * aparece DESPUÉS de elegir ese modo. Guardando en cada cambio, elegir el modo
 * fallaba siempre y no había forma de llegar a cargar el monto.
 *
 * Así que acá el modo se elige, aparece lo que haga falta, y recién se guarda
 * cuando el conjunto está completo. Mientras tanto se muestra qué falta.
 */
function ReglaMayoristaLocal({ local, guardando, onGuardar }) {
  const [modo, setModo] = useState(local.mayoristaModo || "cantidad");
  const [cantidad, setCantidad] = useState(local.mayoristaCantidad ?? 3);
  const [monto, setMonto] = useState(local.mayoristaMonto ?? "");

  // Si el local cambia por fuera (otra pestaña, un refresco), se vuelve a leer.
  useEffect(() => {
    setModo(local.mayoristaModo || "cantidad");
    setCantidad(local.mayoristaCantidad ?? 3);
    setMonto(local.mayoristaMonto ?? "");
  }, [local.mayoristaModo, local.mayoristaCantidad, local.mayoristaMonto]);

  const necesitaMonto = modo === "monto" || modo === "ambos";
  const necesitaCantidad = modo === "cantidad" || modo === "ambos";
  const faltaMonto = necesitaMonto && (monto === "" || monto === null);

  const propuesta = {
    mayoristaModo: modo,
    mayoristaCantidad: Number(cantidad) || 3,
    mayoristaMonto: monto === "" || monto === null ? null : Number(monto),
  };
  const cambio = modo !== (local.mayoristaModo || "cantidad")
    || Number(cantidad) !== Number(local.mayoristaCantidad ?? 3)
    || String(monto ?? "") !== String(local.mayoristaMonto ?? "");

  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="text-xs text-ink-500">Precio mayorista:</span>
        <select
          className="input w-auto py-1 text-xs"
          value={modo}
          disabled={guardando}
          onChange={(e) => setModo(e.target.value)}
          aria-label={`Regla de precio mayorista de ${local.nombre}`}
        >
          {MODOS_MAYORISTA.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
        </select>

        {necesitaCantidad && (
          <label className="flex items-center gap-1 text-xs text-ink-600">
            desde
            <input
              className="input w-16 py-1 text-xs" type="number" min="1" step="1"
              value={cantidad} disabled={guardando}
              onChange={(e) => setCantidad(e.target.value)}
              aria-label={`Cantidad de prendas para mayorista en ${local.nombre}`}
            />
            prendas
          </label>
        )}

        {necesitaMonto && (
          <label className="flex items-center gap-1 text-xs text-ink-600">
            {modo === "ambos" ? "o desde $" : "desde $"}
            <input
              className={`input w-24 py-1 text-xs ${faltaMonto ? "border-brick-500" : ""}`}
              type="number" min="0" step="0.01"
              value={monto} disabled={guardando}
              onChange={(e) => setMonto(e.target.value)}
              aria-label={`Monto para mayorista en ${local.nombre}`}
            />
          </label>
        )}

        {cambio && (
          <button
            className="btn-accent py-1 text-xs"
            disabled={guardando || faltaMonto}
            onClick={() => onGuardar(propuesta)}
          >
            {guardando ? "Guardando…" : "Guardar"}
          </button>
        )}
      </div>

      <p className="mt-1 text-xs text-ink-400">
        {faltaMonto
          ? "Poné desde qué importe la venta pasa a mayorista."
          : describirRegla(propuesta)}
      </p>
    </div>
  );
}

function LocalesCard({ locations, onChange }) {
  const [guardando, setGuardando] = useState(null);
  const [error, setError] = useState("");

  /*
   * Cambiar la regla mayorista de un local.
   *
   * Va aparte de `cambiarTipo` porque no comparte nada: acá no hay que
   * confirmar mercadería ni nada, y el error que puede volver es de validación
   * —un monto que falta, una cantidad en cero— y hay que mostrarlo tal cual.
   */
  async function cambiarRegla(loc, cambios) {
    setGuardando(loc.id); setError("");
    try {
      await updateLocation(loc.id, cambios);
      await onChange();
    } catch (e) {
      setError(mensajeDeError(e, "No se pudo guardar la regla de precios."));
    } finally {
      setGuardando(null);
    }
  }

  async function cambiarTipo(loc, tipo) {
    if (tipo === loc.tipo) return;
    setGuardando(loc.id); setError("");
    try {
      await updateLocation(loc.id, { tipo });
      await onChange();
    } catch (e) {
      const r = e.response?.data;
      /*
       * El backend frena la conversión si el local tiene mercadería. Se
       * pregunta y se reintenta con `confirmar`, en vez de dejar que el cambio
       * pase en silencio y que alguien lo descubra en la caja.
       */
      /*
       * El servidor frena el cambio si el local ya tiene operación —stock o
       * ventas— y devuelve el detalle. Se pregunta y se reintenta con
       * `confirmar`, en vez de dejar que el cambio pase en silencio y que
       * alguien lo descubra cuando el local desapareció de Stock.
       *
       * Se aceptan los dos códigos: el viejo, por si quedó una pantalla
       * abierta contra un backend todavía sin desplegar.
       */
      if (["LOCAL_CON_OPERACION", "LOCAL_CON_STOCK"].includes(r?.codigo)
        && confirm(`${r.message}\n\n¿Convertirlo igual?`)) {
        try {
          await updateLocation(loc.id, { tipo, confirmar: true });
          await onChange();
        } catch (e2) {
          setError(e2.response?.data?.message || "No se pudo cambiar el tipo.");
        }
      } else if (!["LOCAL_CON_OPERACION", "LOCAL_CON_STOCK"].includes(r?.codigo)) {
        setError(r?.message || "No se pudo cambiar el tipo.");
      }
    }
    setGuardando(null);
  }

  if (!locations?.length) return null;

  return (
    <Card className="mt-5">
      <h3 className="mb-1 font-display text-base font-semibold text-ink-950">Locales y depósitos</h3>
      <p className="mb-3 text-xs text-ink-500">
        La mercadería nueva entra por un <strong>depósito</strong> y de ahí se transfiere a los locales; desde un
        depósito no se vende. Lo que se publica y se vende por internet es la suma de los locales marcados como
        <strong> Abastece las ventas online</strong>, y de ahí se descuenta cuando entra un pedido.
      </p>
      {/* El evento es el único tipo que NO lleva inventario, y conviene decirlo
          acá: es lo que explica por qué no aparece en depósito ni reposición. */}
      <p className="mb-3 text-xs text-ink-500">
        Un local de <strong>Evento</strong> vende sin llevar stock: sólo queda registrado qué se vendió. No recibe
        reposición ni entra al depósito, y sólo vende productos del catálogo de evento.
      </p>
      {error && <p className="mb-3 rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{error}</p>}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[420px] text-sm">
          <tbody>
            {locations.map((l) => (
              <tr key={l.id} className="border-b border-line last:border-0">
                <td className="py-2">
                  <p className="text-ink-900">{l.nombre}</p>
                  <p className="text-xs text-ink-500">{l.direccion}</p>
                </td>
                <td className="py-2 text-right">
                  <select
                    className="input w-auto py-1 text-sm"
                    value={l.tipo || "local"}
                    disabled={guardando === l.id}
                    onChange={(e) => cambiarTipo(l, e.target.value)}
                    aria-label={`Tipo de ${l.nombre}`}
                  >
                    {TIPOS_LOCAL.map((t) => (
                      <option key={t.value} value={t.value}>{t.label}</option>
                    ))}
                  </select>

                  {/*
                    * Cuándo este local vende al por mayor.
                    *
                    * Va acá, al lado del tipo, porque es la otra cosa que define
                    * cómo se comporta el local. Un depósito no vende, así que no
                    * tiene sentido preguntárselo.
                    */}
                  {/*
                    * Si este local abastece lo que se vende por internet.
                    *
                    * La tienda online no guarda mercadería: administra. Lo que
                    * se publica en Mercado Libre es la suma de los locales
                    * marcados acá, y de ahí sale el descuento cuando entra una
                    * venta. Un local que no despacha envíos se destilda y sigue
                    * vendiendo por mostrador como siempre.
                    *
                    * El depósito no se pregunta: la mercadería que está ahí
                    * todavía no está en ningún mostrador, y ofrecerla online
                    * sería prometer algo que hay que mover antes de despachar.
                    */}
                  {l.tipo !== "deposito" && l.tipo !== "feria" && (
                    <label className="mt-2 flex items-center justify-end gap-2 text-xs text-ink-600">
                      <input
                        type="checkbox"
                        className="h-3.5 w-3.5 rounded border-line accent-brass-500"
                        checked={Boolean(l.abasteceOnline)}
                        disabled={guardando === l.id}
                        onChange={(e) => cambiarRegla(l, { abasteceOnline: e.target.checked })}
                      />
                      Abastece las ventas online
                    </label>
                  )}

                  {l.tipo !== "deposito" && (
                    <ReglaMayoristaLocal
                      local={l}
                      guardando={guardando === l.id}
                      onGuardar={(cambios) => cambiarRegla(l, cambios)}
                    />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function SessionsModal({ employee, onClose }) {
  const [sessions, setSessions] = useState(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!employee) return;
    setLoading(true);
    setSessions(null);
    fetchEmployeeSessions(employee.id)
      .then(setSessions)
      .catch(() => setSessions([]))
      .finally(() => setLoading(false));
  }, [employee?.id]);

  if (!employee) return null;
  const now = Date.now();
  const ACTIVE_WINDOW_MS = 30 * 60 * 1000;

  return (
    <Modal open={!!employee} onClose={onClose} title={`Sesiones de ${employee.nombre} ${employee.apellido || ""}`} width="max-w-2xl">
      {loading ? (
        <div className="space-y-2">{Array.from({ length: 3 }).map((_, i) => <div key={i} className="h-12 animate-pulse rounded-md bg-paper-200" />)}</div>
      ) : !sessions || sessions.length === 0 ? (
        <EmptyState icon={Monitor} title="Sin sesiones registradas" description="Todavía no se conectó desde ningún dispositivo." />
      ) : (
        <div className="max-h-96 overflow-y-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-600">
                <th className="py-2 font-medium">Login</th>
                <th className="py-2 font-medium">Última actividad</th>
                <th className="py-2 font-medium">IP</th>
                <th className="py-2 font-medium">Navegador / OS</th>
                <th className="py-2 font-medium" />
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => {
                const isActive = now - new Date(s.lastSeenAt).getTime() < ACTIVE_WINDOW_MS;
                return (
                  <tr key={s.id} className="border-b border-line last:border-0">
                    <td className="py-2 pr-2 text-ink-700 text-xs">{formatDateTime(s.loginAt)}</td>
                    <td className="py-2 pr-2 text-ink-700 text-xs">{formatDateTime(s.lastSeenAt)}</td>
                    <td className="py-2 pr-2 font-mono text-xs text-ink-700">{s.ip || "—"}</td>
                    <td className="py-2 pr-2 text-xs text-ink-600" title={s.userAgent}>{shortUA(s.userAgent)}</td>
                    <td className="py-2">
                      {isActive
                        ? <span className="badge badge-ok text-[10px]">Activa</span>
                        : <span className="badge text-[10px]">Cerrada</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}

function shortUA(ua) {
  if (!ua) return "—";
  const m = ua.match(/(Chrome|Firefox|Safari|Edge|Opera)\/[\d.]+/);
  const os = ua.match(/(Windows NT [\d.]+|Mac OS X [\d_.]+|Linux|Android[^\s;)]*|iPhone OS [\d_]+|iOS)/);
  const b = m ? m[1] : "Otro";
  const o = os ? os[0].replace(/_/g, ".") : "";
  return `${b}${o ? " · " + o : ""}`;
}

function NewLocationModal({ open, onClose }) {
  const { register, handleSubmit, reset, watch, formState: { isSubmitting } } = useForm({
    defaultValues: { tipo: "local" },
  });
  const tipo = watch("tipo");
  async function onSubmit(v) { await createLocation(v); reset({ tipo: "local" }); onClose(); }
  return (
    <Modal open={open} onClose={onClose} title="Nuevo local, depósito o evento">
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        <div>
          <label className="label">Nombre del local *</label>
          <input className="input" required minLength={2} maxLength={150} {...register("nombre", { required: "Obligatorio" })} />
        </div>
        <div>
          {/* No es una etiqueta: de un depósito no se vende, y la mercadería
              nueva entra sólo por ahí. */}
          <label className="label">Tipo *</label>
          <select className="input" {...register("tipo")}>
            {TIPOS_LOCAL.map((t) => (
              <option key={t.value} value={t.value}>{t.label}</option>
            ))}
          </select>
          <p className="mt-1 text-xs text-ink-500">{ayudaDeTipo(tipo)}</p>
        </div>
        <div>
          <label className="label">Dirección *</label>
          <input className="input" required minLength={3} maxLength={255} {...register("direccion", { required: "Obligatorio" })} />
        </div>
        <div>
          <label className="label">Teléfono <span className="text-ink-500 font-normal">(opcional)</span></label>
          <input className="input" type="tel" maxLength={30} {...register("telefono")} />
        </div>
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>Cancelar</button><button type="submit" className="btn-accent" disabled={isSubmitting}>Guardar local</button></div>
      </form>
    </Modal>
  );
}


/*
 * Alta y edición de un cargo.
 *
 * Sirve para los dos casos: con `role` edita ese cargo, sin él crea uno nuevo.
 * Antes sólo existía el alta, así que cambiar los permisos de un cargo ya
 * creado no tenía por dónde hacerse desde la aplicación.
 */
function RoleModal({ open, onClose, role }) {
  const [nombre, setNombre] = useState("");
  const [permisos, setPermisos] = useState(permisosVacios());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const editando = Boolean(role);

  // Al abrir se cargan los valores del cargo elegido; al cerrar y volver a
  // abrir en "nuevo", se limpian.
  useEffect(() => {
    if (!open) return;
    setError("");
    setNombre(role?.nombre || "");
    setPermisos({ ...permisosVacios(), ...(role?.permisos || {}) });
  }, [open, role]);

  async function handleSave() {
    if (!nombre.trim()) return setError("Poné un nombre al cargo.");
    setSaving(true); setError("");
    try {
      if (editando) await updateRole(role.id, { nombre, permisos });
      else await createRole({ nombre, permisos });
      onClose();
    } catch (e) {
      setError(e.response?.data?.message || "No se pudo guardar el cargo.");
    } finally { setSaving(false); }
  }

  return (
    <Modal open={open} onClose={onClose} title={editando ? `Editar cargo: ${role.nombre}` : "Nuevo cargo / rol"} width="max-w-2xl">
      <div className="space-y-4">
        {error && <p className="rounded-md bg-brick-50 px-3 py-2 text-sm text-brick-500">{error}</p>}
        <div>
          <label className="label">Nombre del cargo *</label>
          <input className="input" required minLength={2} maxLength={80} value={nombre} onChange={(e) => setNombre(e.target.value)} />
        </div>
        <p className="text-xs font-medium uppercase tracking-wide text-ink-600">Permisos</p>
        <PermissionsMatrix permisos={permisos} onChange={(k, v) => setPermisos({ ...permisos, [k]: v })} />
        {editando && (
          <p className="text-xs text-ink-500">
            Los cambios afectan a todos los empleados con este cargo. Tienen efecto
            la próxima vez que inicien sesión.
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button className="btn-ghost" onClick={onClose}>Cancelar</button>
          <button className="btn-accent" onClick={handleSave} disabled={saving}>
            {saving ? "Guardando…" : editando ? "Guardar cambios" : "Guardar cargo"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
