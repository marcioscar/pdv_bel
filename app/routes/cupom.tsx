import type { Route } from "./+types/cupom"
import { cupomDaVenda } from "~/lib/documento-cupom.server"
import { exigirUsuario, podeVerDaLoja } from "~/lib/sessao.server"

/** O documento mora em `~/lib/documento-cupom.server`: o financeiro o pede pela API, sem sessão. */
export async function loader({ params, request }: Route.LoaderArgs) {
  const eu = await exigirUsuario(request)
  return cupomDaVenda(params.vendaId, request, (loja) => podeVerDaLoja(eu, loja))
}
