
import { db } from "~/lib/db.server"
import { pdfDaCobranca } from "~/lib/cobranca.server"

/**
 * Serve o PDF do boleto da venda. Rota de recurso: sem componente, só o loader.
 * O PDF é buscado no Inter na hora — assim nada de binário grande fica no Mongo.
 */
export async function boletoDaVenda(
  vendaId: string | undefined,
  request: Request,
  /** Quem pede pode ver esta loja? A sessão do PDV ou a chave do financeiro. */
  podeVer: (loja: string) => boolean,
  seForPix: (vendaId: string) => Response | Promise<Response>
): Promise<Response> {
  if (!/^[0-9a-fA-F]{24}$/.test(vendaId ?? "")) throw new Response("Venda inválida", { status: 400 })

  // ?parcela=2 serve a segunda parcela do parcelamento; sem isso, a primeira.
  const pedida = Number(new URL(request.url).searchParams.get("parcela"))
  const parcela = Number.isInteger(pedida) && pedida > 0 ? pedida : null

  const cobranca = await db.cobranca.findFirst({
    where: { vendaId, ...(parcela ? { parcela } : {}) },
    orderBy: { parcela: "asc" },
  })
  if (!cobranca) throw new Response("Cobrança não encontrada", { status: 404 })
  if (!podeVer(cobranca.loja)) {
    throw new Response(`Boleto da loja ${cobranca.loja}`, { status: 403 })
  }
  // Pix na entrega não tem PDF de boleto: quem pediu o documento recebe o
  // papel do QR, e os links de Contas a receber e Vendas servem aos dois.
  if (cobranca.tipo === "pix") return seForPix(cobranca.vendaId)

  let pdf: Buffer
  try {
    pdf = await pdfDaCobranca(cobranca.codigoSolicitacao, cobranca.conta)
  } catch (erro) {
    // A mensagem precisa chegar à tela: `InterNaoConfigurado` explica exatamente o
    // que está errado (certificado do ambiente errado, conta sem credencial), e o
    // ErrorBoundary só mostra `message` em desenvolvimento. Como Response, aparece
    // em produção também — e é orientação de configuração, não dado sensível.
    throw new Response(
      erro instanceof Error ? erro.message : "Falha ao buscar o boleto no Inter",
      { status: 503 }
    )
  }

  const sufixo = cobranca.parcelas > 1 ? `-parcela-${cobranca.parcela}` : ""

  return new Response(new Uint8Array(pdf), {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `inline; filename="boleto-venda-${cobranca.vendaNumero}${sufixo}.pdf"`,
      "cache-control": "private, max-age=300",
    },
  })
}
