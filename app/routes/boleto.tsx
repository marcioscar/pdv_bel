import type { Route } from "./+types/boleto"
import { redirect } from "react-router"

import { boletoDaVenda } from "~/lib/documento-boleto.server"
import { exigirUsuario, podeVerDaLoja } from "~/lib/sessao.server"

/** O documento mora em `~/lib/documento-boleto.server`: o financeiro o pede pela API, sem sessão. */
export async function loader({ params, request }: Route.LoaderArgs) {
  const eu = await exigirUsuario(request)
  return boletoDaVenda(params.vendaId, request, (loja) => podeVerDaLoja(eu, loja), (vendaId) => redirect(`/vendas/${vendaId}/pix-entrega`))
}
