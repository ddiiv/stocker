import { useEffect, useRef, useState } from "react";
import { Loader2, Trash2, Upload, Send } from "lucide-react";
import { verVideo, subirVideo, borrarVideo, enviarVideoAMl } from "../../services/fotoService";
import { mensajeDeError } from "../../utils/errores";
import { Card } from "../ui/Layout";

const MAX_BYTES = 30 * 1024 * 1024; // el mismo tope que el servidor
const texto = (e, base) => e.response?.data?.message || mensajeDeError(e, base);

// Un video corto (10-15 s, vertical, MP4 o MOV) por producto, para subirlo como clip a Mercado Libre.
export default function VideoProducto({ productId, puedeEditar }) {
  const [video, setVideo] = useState(undefined); // undefined = cargando
  const [ocupado, setOcupado] = useState("");
  const [error, setError] = useState("");
  const [envio, setEnvio] = useState(null);
  const input = useRef(null);

  useEffect(() => {
    let vivo = true;
    setVideo(undefined); setEnvio(null); setError("");
    verVideo(productId).then((r) => vivo && setVideo(r.video)).catch((e) => { if (vivo) { setVideo(null); setError(texto(e, "No se pudo cargar el video.")); } });
    return () => { vivo = false; };
  }, [productId]);

  async function accion(nombre, f) {
    setOcupado(nombre); setError("");
    try { await f(); } catch (e) { setError(texto(e, "No se pudo completar.")); } finally { setOcupado(""); }
  }
  function elegir(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > MAX_BYTES) { setError(`El video pesa más de ${MAX_BYTES / 1024 / 1024} MB.`); return; }
    accion("subir", async () => { setEnvio(null); setVideo((await subirVideo(productId, file)).video); });
  }

  if (video === undefined) return <div className="card mb-5 h-20 animate-pulse bg-paper-200/60" />;
  return (
    <Card className="mb-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-display text-sm font-semibold text-ink-950">Video para Mercado Libre</p>
          <p className="text-xs text-ink-500">
            {video ? `Cargado: ${(video.bytes / 1048576).toFixed(1)} MB${video.segundos ? `, ${Math.round(video.segundos)} s` : ""}.` : "Sin video. Vertical, de 10 a 60 segundos, MP4 o MOV, hasta 30 MB. Sin precios ni promociones."}
          </p>
        </div>
        {puedeEditar && (
          <div className="flex flex-wrap gap-2">
            <input ref={input} type="file" accept="video/mp4,video/quicktime" className="hidden" onChange={elegir} />
            <button type="button" className="btn-ghost" disabled={!!ocupado} onClick={() => input.current?.click()}>
              {ocupado === "subir" ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} {video ? "Cambiar" : "Subir video"}
            </button>
            {video && (
              <>
                <button type="button" className="btn-accent" disabled={!!ocupado} onClick={() => accion("ml", async () => setEnvio((await enviarVideoAMl(productId)).resultados))}>
                  {ocupado === "ml" ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />} Subir a Mercado Libre
                </button>
                <button type="button" className="btn-ghost" aria-label="Borrar video" disabled={!!ocupado} onClick={() => confirm("¿Borrar el video?") && accion("borrar", async () => { await borrarVideo(productId); setVideo(null); setEnvio(null); })}>
                  <Trash2 size={14} />
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
      {envio && (
        <ul className="mt-2 text-sm">
          {envio.map((r) => (
            <li key={r.mlItemId} className={r.ok ? "text-green-700" : "text-red-700"}>{r.mlItemId}: {r.ok ? "subido" : `no se pudo (${r.mensaje})`}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}
