import type { Route } from "./+types/inadimplentes.impressao"
import { folhaDeInadimplentes } from "~/lib/documento-inadimplentes.server"
import { exigirUsuario } from "~/lib/sessao.server"

/**
 * Rota de recurso, fora do layout de /admin — dentro dele a folha sairia com a
 * sidebar junto; por isso cobra a própria guarda. A folha mora em
 * `~/lib/documento-inadimplentes.server` (o financeiro a pede pela API).
 */
export async function loader({ request }: Route.LoaderArgs) {
  // Consulta, como a tela: o vendedor que cobra imprime a lista da loja dele.
  const eu = await exigirUsuario(request)
  const pedida = new URL(request.url).searchParams.get("loja") ?? ""
  const loja = eu.lojasPermitidas.includes(pedida) ? pedida : null
  return folhaDeInadimplentes(loja, eu.nome)
}
