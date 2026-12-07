import type { Route } from "./+types/api.financeiro.vendas"
import { baixadoPeloFinanceiro, recusarSemChaveDoFinanceiro } from "~/lib/financeiro-api.server"
import { boletoDaVenda } from "~/lib/documento-boleto.server"
import { cupomDaVenda } from "~/lib/documento-cupom.server"
import { pixDaEntrega } from "~/lib/documento-pix-entrega.server"
import { listarLojas } from "~/lib/lojas.server"
import { moeda } from "~/lib/moeda"
import { estaEmAberto } from "~/lib/recebiveis"
import {
  CONDICOES_PAGAMENTO,
  FORMAS_PAGAMENTO,
  rotuloDoPagamento,
  valorDoPixAntecipado,
  vendaGeraCobranca,
} from "~/lib/pdv"
import { conferirPixAntecipado, consultarVendas, lerFiltroVendas } from "~/lib/vendas.server"

/**
 * Vendas da rede para o sistema financeiro: a mesma consulta de /admin/vendas,
 * e o "achei no extrato" do Pix antecipado. Cada venda vai com os textos que a
 * tela precisa já prontos (forma de pagamento, condição, Pix antecipado), para
 * o financeiro não copiar essas regras. Chave: ver `financeiro-api.server`.
 *
 * Com `?documento=boleto|cupom|pix&vendaId=…` devolve o documento da venda (o
 * PDF do boleto, o cupom, o QR do Pix na entrega), os mesmos de /vendas/:id/…,
 * para o financeiro mostrar sem login no PDV. `parcela` e `via` passam adiante.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const recusa = recusarSemChaveDoFinanceiro(request)
  if (recusa) return recusa

  const url = new URL(request.url)
  const documento = url.searchParams.get("documento")
  if (documento) {
    const vendaId = url.searchParams.get("vendaId") ?? ""
    const todas = () => true
    try {
      if (documento === "cupom") return await cupomDaVenda(vendaId, request, todas)
      if (documento === "pix") return await pixDaEntrega(vendaId, request, todas)
      if (documento === "boleto") {
        return await boletoDaVenda(vendaId, request, todas, (id) => pixDaEntrega(id, request, todas))
      }
    } catch (erro) {
      if (erro instanceof Response) return erro
      throw erro
    }
    return new Response("Documento desconhecido", { status: 400 })
  }

  const lojas = await listarLojas()
  const filtro = lerFiltroVendas(
    url,
    lojas.map((l) => l.codigo)
  )
  const consulta = await consultarVendas(filtro)
  return Response.json({
    filtro,
    lojas,
    formas: FORMAS_PAGAMENTO,
    ...consulta,
    vendas: consulta.vendas.map((venda) => ({
      ...venda,
      rotuloPagamento: rotuloDoPagamento(venda, moeda),
      condicaoRotulo: CONDICOES_PAGAMENTO.find((c) => c.id === venda.condicao)?.rotulo ?? null,
      valorPixAntecipado: valorDoPixAntecipado(venda),
      geraCobranca: vendaGeraCobranca(venda),
      // `emAberto`: a mesma régua da baixa, para o financeiro mostrar o botão.
      cobrancas: venda.cobrancas.map((c) => ({ ...c, emAberto: estaEmAberto(c.situacao, c.vencimento) })),
    })),
  })
}

export async function action({ request }: Route.ActionArgs) {
  const recusa = recusarSemChaveDoFinanceiro(request)
  if (recusa) return recusa
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 })

  const form = await request.formData()
  if (form.get("intencao") !== "conferirPix") {
    return Response.json({ ok: false, erro: "Ação desconhecida" }, { status: 400 })
  }
  const lojas = (await listarLojas()).map((l) => l.codigo)
  const r = await conferirPixAntecipado(String(form.get("vendaId") ?? ""), {
    por: baixadoPeloFinanceiro(form),
    lojasPermitidas: lojas,
  })
  return r.ok
    ? Response.json({ ok: true })
    : Response.json({ ok: false, erro: r.erro }, { status: 400 })
}
