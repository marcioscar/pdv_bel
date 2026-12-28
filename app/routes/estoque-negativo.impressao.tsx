import type { Route } from "./+types/estoque-negativo.impressao"
import { folhaDeNegativos } from "~/lib/documento-estoque-negativo.server"
import { negativosAgora } from "~/lib/estoque-negativo.server"
import { exigirGerente } from "~/lib/sessao.server"

/**
 * Rota de recurso, fora do layout de /admin — dentro dele a folha sairia com a
 * sidebar junto; por isso cobra a própria guarda, a mesma da tela.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const eu = await exigirGerente(request, "verEstoqueNegativo")
  const negativos = await negativosAgora(eu.lojasPermitidas)
  return new Response(folhaDeNegativos(negativos, eu.nome), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Retrato de agora: em cache, cobraria entrada que já foi lançada.
      "cache-control": "no-store",
    },
  })
}
