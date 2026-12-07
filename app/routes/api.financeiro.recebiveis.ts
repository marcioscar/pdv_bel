import type { Route } from "./+types/api.financeiro.recebiveis"
import { baixarNaLoja } from "~/lib/boletos-externos.server"
import { diaDeHoje } from "~/lib/dia"
import { folhaDeRecebiveis } from "~/lib/documento-recebiveis.server"
import { baixadoPeloFinanceiro, recusarSemChaveDoFinanceiro } from "~/lib/financeiro-api.server"
import { listarLojas } from "~/lib/lojas.server"
import { interpretarValor } from "~/lib/moeda"
import { confirmarPixNaChave } from "~/lib/pix-na-chave.server"
import { consultarRecebiveis, lerFiltroRecebiveis } from "~/lib/recebiveis.server"

/**
 * Contas a receber para o sistema financeiro (brassacoAdm), que mostra a mesma
 * tela e dá baixa por aqui.
 *
 * A consulta e a baixa são as MESMAS de /admin/contas-a-receber — o financeiro
 * não grava nas cobranças nem fala com o Inter: pede ao PDV. Assim a regra da
 * baixa (tirar o QR do ar, cancelar o boleto, não baixar duas vezes) mora num
 * lugar só.
 *
 * Sem sessão: ver `financeiro-api.server` (chave `FINANCEIRO_API_KEY`).
 */
export async function loader({ request }: Route.LoaderArgs) {
  const recusa = recusarSemChaveDoFinanceiro(request)
  if (recusa) return recusa

  const lojas = await listarLojas()
  const url = new URL(request.url)

  // A folha de conferência (a de /admin/contas-a-receber/impressao), com o
  // mesmo filtro da tela, emitida por "Financeiro · <usuario>".
  if (url.searchParams.get("documento") === "impressao") {
    const quem = (url.searchParams.get("usuario") ?? "").trim().slice(0, 60)
    return folhaDeRecebiveis(url, lojas.map((l) => l.codigo), quem ? `Financeiro · ${quem}` : "Financeiro")
  }

  // O financeiro vê a rede inteira.
  const filtro = lerFiltroRecebiveis(
    url,
    lojas.map((l) => l.codigo)
  )
  const consulta = await consultarRecebiveis(filtro)
  return Response.json({ filtro, lojas, hoje: diaDeHoje(), ...consulta })
}

export async function action({ request }: Route.ActionArgs) {
  const recusa = recusarSemChaveDoFinanceiro(request)
  if (recusa) return recusa
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 })

  const form = await request.formData()
  const por = baixadoPeloFinanceiro(form)

  const r =
    form.get("intencao") === "baixarPixNaChave"
      ? await confirmarPixNaChave(String(form.get("id") ?? ""), por)
      : form.get("intencao") === "baixar"
        ? await baixarNaLoja({
            origem: String(form.get("origem") ?? ""),
            id: String(form.get("id") ?? ""),
            forma: String(form.get("forma") ?? ""),
            valor: interpretarValor(String(form.get("valor") ?? "")) ?? 0,
            gerente: por,
          })
        : ({ ok: false, erro: "Ação desconhecida" } as const)

  return r.ok
    ? Response.json({ ok: true, baixa: r.mensagem })
    : Response.json({ ok: false, erro: r.erro }, { status: 400 })
}
