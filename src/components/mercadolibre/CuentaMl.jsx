import { Fragment, useEffect, useState } from "react";
import { getMlCuentas, getCuentaMl, setCuentaMl } from "../../services/mercadolibreService";

/*
 * Con qué cuenta de Mercado Libre se trabaja en una pantalla.
 *
 * Con una sola cuenta no se muestra nada y la pantalla se ve como siempre. Con
 * dos o más aparece el selector; la elección se recuerda (la guarda el servicio
 * de ML, que agrega `?cuentaId=` a todas sus llamadas) y, sin elegir, es la
 * principal.
 */
export function SelectorCuentaMl({ cuentas, value, onChange, className = "" }) {
  if (!cuentas || cuentas.length < 2) return null;
  return (
    <label className={`flex flex-wrap items-center gap-2 ${className}`}>
      <span className="text-sm text-ink-700">Cuenta de Mercado Libre</span>
      <select
        className="input h-9 w-auto max-w-full text-sm"
        value={value ?? cuentas[0].id}
        onChange={(e) => onChange(Number(e.target.value))}
      >
        {cuentas.map((c) => (
          <option key={c.id} value={c.id}>
            {c.nombre}{c.principal ? " (principal)" : ""}{c.tipo === "revendedor" ? " · revendedor" : ""}
          </option>
        ))}
      </select>
    </label>
  );
}

/*
 * Envuelve una pantalla de ML: pone el selector arriba y la vuelve a montar al
 * cambiar de cuenta, así nada de lo cargado de la otra queda a la vista.
 */
export default function ConCuentaMl({ children }) {
  const [cuentas, setCuentas] = useState(null);
  const [cuenta, setCuenta] = useState(getCuentaMl);

  useEffect(() => {
    let vivo = true;
    getMlCuentas()
      .then((r) => r.cuentas)
      .catch(() => [])
      .then((lista) => {
        if (!vivo) return;
        // Una cuenta recordada que ya no existe (se desconectó, o es de otro negocio) vuelve a la principal.
        if (getCuentaMl() !== null && (lista.length < 2 || !lista.some((c) => c.id === getCuentaMl()))) {
          setCuentaMl(null);
          setCuenta(null);
        }
        setCuentas(lista);
      });
    return () => { vivo = false; };
  }, []);

  // Con una cuenta recordada no se pide nada hasta saber que sigue siendo válida: sería un 404.
  if (cuenta !== null && cuentas === null) return <div className="card h-64 animate-pulse bg-paper-200/60" />;

  return (
    <>
      <SelectorCuentaMl
        cuentas={cuentas}
        value={cuenta}
        className="mb-4"
        onChange={(id) => { setCuentaMl(id); setCuenta(id); }}
      />
      <Fragment key={cuenta ?? 0}>{children}</Fragment>
    </>
  );
}
