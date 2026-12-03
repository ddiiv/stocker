import { http } from "../lib/http";

// Catálogo de telas del negocio. No se borran: se desactivan (activo: false).
export async function fetchTelas({ todas = false } = {}) {
  const { data } = await http.get("/telas", { params: todas ? { todas: 1 } : undefined });
  return data;
}
export async function createTela(payload) {
  const { data } = await http.post("/telas", payload);
  return data;
}
export async function updateTela(id, payload) {
  const { data } = await http.put(`/telas/${id}`, payload);
  return data;
}

// El detalle de un producto padre: trae también sus "hermanos" (el mismo modelo en otra tela).
export async function fetchProductoDetalle(id) {
  const { data } = await http.get(`/products/${id}`);
  return data;
}

// Crea el mismo producto en otra tela (stock 0, SKU con el código de la tela). { telaId|tela, titulo?, sku?, skuAgrupador? }
export async function crearVersionOtraTela(productId, payload) {
  const { data } = await http.post(`/products/${productId}/otra-tela`, payload);
  return data;
}
