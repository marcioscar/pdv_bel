import { createHash, timingSafeEqual } from "node:crypto"

import type { Route } from "./+types/api.financeiro.recebiveis"
import { baixarNaLoja } from "~/lib/boletos-externos.server"
import { diaDeHoje } from "~/lib/dia"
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
 * Sem sessão: o financeiro se identifica pela chave `FINANCEIRO_API_KEY`, no
 * cabeçalho `Authorization: Bearer …`. Sem a variável no servidor, a rota fica
 * desligada. A baixa fica registrada como "Financeiro · <nome>" quando o
 * financeiro manda quem foi, senão "Financeiro".
 */
function autorizado(request: Request) {
  const chave = process.env.FINANCEIRO_API_KEY?.trim()
  if (!chave) return "desligada" as const
  const enviada = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim()
  // Compara os hashes: timingSafeEqual exige tamanhos iguais e não vaza o tamanho da chave.
  const h = (x: string) => createHash("sha256").update(x).digest()
  return timingSafeEqual(h(enviada), h(chave)) ? ("ok" as const) : ("negada" as const)
}

function recusar(request: Request) {
  const a = autorizado(request)
  if (a === "ok") return null
  return Response.json(
    { ok: false, erro: a === "desligada" ? "Integração com o financeiro desligada no PDV" : "Chave inválida" },
    { status: a === "desligada" ? 503 : 401 }
  )
}

export async function loader({ request }: Route.LoaderArgs) {
  const recusa = recusar(request)
  if (recusa) return recusa

  const lojas = await listarLojas()
  // O financeiro vê a rede inteira.
  const filtro = lerFiltroRecebiveis(
    new URL(request.url),
    lojas.map((l) => l.codigo)
  )
  const consulta = await consultarRecebiveis(filtro)
  return Response.json({ filtro, lojas, hoje: diaDeHoje(), ...consulta })
}

export async function action({ request }: Route.ActionArgs) {
  const recusa = recusar(request)
  if (recusa) return recusa
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 })

  const form = await request.formData()
  const quem = String(form.get("usuario") ?? "").trim().slice(0, 60)
  const por = quem ? `Financeiro · ${quem}` : "Financeiro"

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
