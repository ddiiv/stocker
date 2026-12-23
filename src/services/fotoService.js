import { http } from "../lib/http";

/*
 * Fotos de producto cargadas en Stocker. Van por `productId` del producto
 * padre; cada llamada devuelve el listado completo del producto.
 */
export async function listarFotos(productId) {
  const { data } = await http.get(`/products/${productId}/fotos`);
  return data;
}

export async function subirFoto(productId, file, { tipo, color }) {
  const formData = new FormData();
  formData.append("tipo", tipo);
  if (tipo === "color") formData.append("color", color);
  // El archivo va al final: multer lee los campos de texto que lo precedan.
  formData.append("foto", file);
  const { data } = await http.post(`/products/${productId}/fotos`, formData, {
    headers: { "Content-Type": "multipart/form-data" },
    timeout: 120000, // procesar una foto grande tarda más que un pedido común
  });
  return data;
}

export async function ordenarFotos(productId, { tipo, color, ids }) {
  const { data } = await http.put(`/products/${productId}/fotos/orden`, { tipo, color, ids });
  return data;
}

export async function cambiarFoto(productId, fotoId, cambios) {
  const { data } = await http.patch(`/products/${productId}/fotos/${fotoId}`, cambios);
  return data;
}

export async function borrarFoto(productId, fotoId) {
  const { data } = await http.delete(`/products/${productId}/fotos/${fotoId}`);
  return data;
}

// { "<productId>": { cantidad, miniatura } } sólo de los productos que tienen fotos. Hasta 100 ids.
export async function resumenFotos(ids) {
  if (!ids.length) return {};
  const { data } = await http.get("/products/fotos/resumen", { params: { ids: ids.slice(0, 100).join(",") } });
  return data.porProducto || {};
}

// Un grupo de stock puede abarcar varios productos padre: se suman sus fotos y se toma la primera miniatura.
export function fotosDeGrupo(g, porProducto) {
  const ids = new Set([g.productId, ...g.variants.map((v) => v.productId)]);
  const res = [...ids].map((id) => porProducto[id]).filter((x) => x?.cantidad > 0);
  return { total: res.reduce((n, x) => n + x.cantidad, 0), miniatura: res[0]?.miniatura || null };
}

// Un video corto por producto, para subirlo como clip a Mercado Libre.
export async function verVideo(productId) {
  const { data } = await http.get(`/products/${productId}/video`);
  return data;
}
export async function subirVideo(productId, file) {
  const formData = new FormData();
  formData.append("video", file);
  const { data } = await http.post(`/products/${productId}/video`, formData, {
    headers: { "Content-Type": "multipart/form-data" },
    timeout: 300000, // 30 MB por una conexión lenta
  });
  return data;
}
export async function borrarVideo(productId) {
  const { data } = await http.delete(`/products/${productId}/video`);
  return data;
}
export async function enviarVideoAMl(productId) {
  const { data } = await http.post(`/products/${productId}/video/mercadolibre`, null, { timeout: 300000 });
  return data;
}
