import type { Route } from "./+types/api.financeiro.vendas"
import { baixadoPeloFinanceiro, recusarSemChaveDoFinanceiro } from "~/lib/financeiro-api.server"
import { listarLojas } from "~/lib/lojas.server"
import { moeda } from "~/lib/moeda"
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
 */
export async function loader({ request }: Route.LoaderArgs) {
  const recusa = recusarSemChaveDoFinanceiro(request)
  if (recusa) return recusa

  const lojas = await listarLojas()
  const filtro = lerFiltroVendas(
    new URL(request.url),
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
