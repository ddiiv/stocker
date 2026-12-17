import ConCuentaMl from "../components/mercadolibre/CuentaMl";
import Postventa from "../components/mercadolibre/Postventa";

// La posventa suelta, sin el resto del panel de Mercado Libre (que es del dueño): mensajes y reclamos de SUS cuentas.
export default function PostventaRevendedorPage() {
  return <ConCuentaMl><Postventa /></ConCuentaMl>;
}
