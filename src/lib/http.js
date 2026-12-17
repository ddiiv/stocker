import axios from "axios";
import { motivoParaLogin } from "../utils/motivosSesion.js";

// Mismo origen: en dev lo resuelve el proxy de Vite, en producción el
// servicio web que sirve el build y reenvía /api por la red privada.
// `?.`: fuera de Vite (las pruebas con node) import.meta.env no existe.
export const API_URL = import.meta.env?.VITE_API_URL || "/api";

export const http = axios.create({
  baseURL: API_URL,
  // El token viaja en una cookie httpOnly que el navegador adjunta solo.
  // Ya no hay nada que leer desde JS, así que tampoco hay nada que robar.
  withCredentials: true,
  headers: {
    "Content-Type": "application/json",
  },
});

// Callback opcional que dispara un modal global cuando el backend responde 403.
// Se registra desde PermissionGuardProvider al montarse.
let onForbidden = null;
export function registerForbiddenHandler(handler) { onForbidden = handler; }

// Lo mismo para el 403 de alcance de un revendedor: lo registra AuthProvider para volver a pedir /auth/me.
let onAlcance = null;
export function registerAlcanceHandler(handler) { onAlcance = handler; }

http.interceptors.response.use(
  (r) => r,
  (err) => {
    const status = err.response?.status;
    if (status === 401) {
      // Endpoints donde un 401 es una respuesta esperada, no una sesión caída.
      //
      // `/auth/me` es el que importa: es la sonda de sesión que corre al montar
      // la app. Sin cookie válida responde 401, y si eso redirigiera a /login
      // tendríamos un loop — la recarga vuelve a montar la app, que vuelve a
      // sondear, que vuelve a redirigir.
      const url = err.config?.url || "";
      const esperado = /\/auth\/(me|login|register|forgot-password|verify-reset-code|reset-password|employee-login)/.test(url);

      // Estando ya en /login no hay adónde ir: redirigir sería otra recarga en vano.
      const yaEnLogin = window.location.pathname === "/login";

      if (!esperado && !yaEnLogin) {
        /*
         * El motivo viaja al login.
         *
         * Sin esto, a quien le cerraron la sesión —porque cambiaron la
         * contraseña de la cuenta, la cerraron desde otro dispositivo o le
         * desactivaron el usuario— lo escupe a la pantalla de entrar sin
         * ninguna explicación, en la mitad de lo que estuviera haciendo. Va en la URL y no en un estado de
         * JavaScript porque esto es una recarga completa de la página: no
         * sobrevive nada que no viaje en la dirección.
         */
        const motivo = motivoParaLogin(err.response?.data?.codigo);
        // La cookie es httpOnly: sólo el backend puede borrarla.
        window.location.href = `/login${motivo}`;
      }
    }
    // Un empleado suspendido por el plan que intenta entrar no es un permiso
    // que le falta: el login muestra el motivo que manda el servidor.
    // En "Mis publicaciones" un 403 también es "esa publicación no es de tu
    // cuenta": la pantalla muestra ese texto, no el aviso de permisos.
    const idAjeno = /\/mercadolibre\/admin\//.test(err.config?.url || "")
      && /no son de tu cuenta/.test(err.response?.data?.message || "");
    // Cobrar o anular una venta de otro local también es 403, pero con su propio motivo en pantalla: no es un permiso que falte.
    const ventaAjena = err.response?.data?.codigo === "VENTA_NO_EDITABLE";
    // Al revendedor le cambiaron las cuentas (o el alcance) con la sesión abierta: la sesión guardada quedó vieja.
    if (status === 403 && onAlcance && /sólo puede operar sus cuentas/.test(err.response?.data?.message || "")) onAlcance();
    if (status === 403 && onForbidden && !idAjeno && !ventaAjena && err.response?.data?.codigo !== "EMPLEADO_SUSPENDIDO_PLAN") {
      const msg = err.response?.data?.message || "";
      // Parseamos "Sin permiso de <level> en <modulo>." para mostrar el modal correcto
      const match = msg.match(/Sin permiso de (\w+) en (\w+)/);
      if (match) onForbidden({ permission: match[2], level: match[1] });
      else onForbidden({ permission: "acción", level: "editar" });
    }
    return Promise.reject(err);
  }
);
