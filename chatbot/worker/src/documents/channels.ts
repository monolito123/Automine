/** Marcas de maquininhas, gateways e bancos reconhecidas nos extratos, e o nome de cada canal de venda. */

export const ACQUIRERS: Record<string, string> = {
  stone: "Stone", cielo: "Cielo", rede: "Rede", redecard: "Rede", getnet: "Getnet", pagseguro: "PagBank",
  pagbank: "PagBank", "mercado pago": "Mercado Pago", mercadopago: "Mercado Pago", sumup: "SumUp",
  infinitepay: "InfinitePay", "infinite pay": "InfinitePay", ton: "Ton", safrapay: "SafraPay",
  sicredi: "Sicredi", vero: "Vero", bin: "Bin", "c6 pay": "C6 Pay", picpay: "PicPay", cora: "Cora",
  // gateways só online: link de pagamento, loja virtual, assinatura e boleto
  asaas: "Asaas", "pagar.me": "Pagar.me", pagarme: "Pagar.me", iugu: "Iugu", stripe: "Stripe",
  paypal: "PayPal", vindi: "Vindi", ebanx: "Ebanx", appmax: "Appmax", yampi: "Yampi", moip: "Moip",
  wirecard: "Moip", zoop: "Zoop", paghiper: "PagHiper", "efi bank": "Efí", gerencianet: "Efí",
};
export const ONLINE_ONLY = new Set([
  "Asaas", "Pagar.me", "Iugu", "Stripe", "PayPal", "Vindi", "Ebanx", "Appmax", "Yampi", "Moip", "Zoop", "PagHiper", "Efí",
]);
// nomes curtos que aparecem dentro de outras palavras ("credenciamento", "verificado", "decoração", "internet"):
// só valem como palavra inteira
export const WHOLE_WORD = new Set(["rede", "ton", "bin", "vero", "cora", "inter", "c6", "btg", "safra", "caixa", "original"]);
export const BANKS: Record<string, string> = {
  itau: "Itaú", bradesco: "Bradesco", santander: "Santander", "banco do brasil": "Banco do Brasil",
  caixa: "Caixa", sicoob: "Sicoob", sicredi: "Sicredi", inter: "Inter", nubank: "Nubank",
  c6: "C6 Bank", btg: "BTG", safra: "Safra", banrisul: "Banrisul", cora: "Cora",
  "mercado pago": "Mercado Pago", pagbank: "PagBank", stone: "Stone", original: "Original",
};

/** Nome de cada parte do extrato: a parte online de quem também tem maquininha ganha "(online)". */
export function channelName(brand: string | null | undefined, channel: string): string {
  if (channel !== "online") return brand || "Maquininha";
  if (brand && ONLINE_ONLY.has(brand)) return brand;
  return brand ? `${brand} (online)` : "Gateway online";
}
