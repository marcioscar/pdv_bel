import type { Route } from "./+types/pix.entrega"
import { pixDaEntrega } from "~/lib/documento-pix-entrega.server"
import { exigirUsuario, podeVerDaLoja } from "~/lib/sessao.server"

/** O documento mora em `~/lib/documento-pix-entrega.server`: o financeiro o pede pela API, sem sessão. */
export async function loader({ params, request }: Route.LoaderArgs) {
  const eu = await exigirUsuario(request)
  return pixDaEntrega(params.vendaId, request, (loja) => podeVerDaLoja(eu, loja))
}
