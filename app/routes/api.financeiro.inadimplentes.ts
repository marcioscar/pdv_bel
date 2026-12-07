import type { Route } from "./+types/api.financeiro.inadimplentes"
import {
  baixarNaLoja,
  buscarBoletosNoInter,
  inadimplentes,
  pagamentosRecentes,
  resumoDosBoletos,
} from "~/lib/boletos-externos.server"
import { folhaDeInadimplentes } from "~/lib/documento-inadimplentes.server"
import { baixadoPeloFinanceiro, recusarSemChaveDoFinanceiro } from "~/lib/financeiro-api.server"
import { listarLojas } from "~/lib/lojas.server"
import { interpretarValor } from "~/lib/moeda"

/**
 * Inadimplentes para o sistema financeiro: os mesmos dados de
 * /admin/inadimplentes (quem deve, expirados, resumo, últimos pagamentos), a
 * baixa na loja e o "Atualizar do Inter" dos boletos do sistema antigo. Chave:
 * ver `financeiro-api.server`.
 *
 * Com `?documento=impressao` devolve a folha de impressão (a de
 * /admin/inadimplentes/impressao), emitida por "Financeiro · <usuario>".
 */
export async function loader({ request }: Route.LoaderArgs) {
  const recusa = recusarSemChaveDoFinanceiro(request)
  if (recusa) return recusa

  const lojas = (await listarLojas()).map((l) => l.codigo)
  const url = new URL(request.url)
  const pedida = url.searchParams.get("loja") ?? ""
  const loja = lojas.includes(pedida) ? pedida : null

  if (url.searchParams.get("documento") === "impressao") {
    const quem = (url.searchParams.get("usuario") ?? "").trim().slice(0, 60)
    return folhaDeInadimplentes(loja, quem ? `Financeiro · ${quem}` : "Financeiro")
  }

  const [devedores, expirados, resumo, pagamentos] = await Promise.all([
    inadimplentes({ loja }),
    inadimplentes({ loja, grupo: "expirados" }),
    resumoDosBoletos({ loja }),
    pagamentosRecentes({ loja }),
  ])
  return Response.json({ devedores, expirados, resumo, pagamentos, loja, lojas })
}

export async function action({ request }: Route.ActionArgs) {
  const recusa = recusarSemChaveDoFinanceiro(request)
  if (recusa) return recusa
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 })

  const form = await request.formData()
  const intencao = form.get("intencao")

  if (intencao === "baixar") {
    const r = await baixarNaLoja({
      origem: String(form.get("origem") ?? ""),
      id: String(form.get("id") ?? ""),
      forma: String(form.get("forma") ?? ""),
      valor: interpretarValor(String(form.get("valor") ?? "")) ?? 0,
      gerente: baixadoPeloFinanceiro(form),
    })
    return r.ok
      ? Response.json({ ok: true, baixa: r.mensagem })
      : Response.json({ ok: false, erro: r.erro }, { status: 400 })
  }

  if (intencao === "buscar") {
    try {
      return Response.json({ ok: true, busca: await buscarBoletosNoInter() })
    } catch (erro) {
      return Response.json(
        { ok: false, erro: erro instanceof Error ? erro.message : "Falha ao falar com o Inter" },
        { status: 502 }
      )
    }
  }

  return Response.json({ ok: false, erro: "Ação desconhecida" }, { status: 400 })
}
