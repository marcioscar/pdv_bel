import type { Route } from "./+types/contas-a-receber.impressao"
import { folhaDeRecebiveis } from "~/lib/documento-recebiveis.server"
import { exigirGerente } from "~/lib/sessao.server"

/**
 * Rota de recurso, fora do layout de /admin — dentro dele a folha sairia com a
 * sidebar impressa junto. A folha mora em `~/lib/documento-recebiveis.server`
 * (o financeiro a pede pela API).
 */
export async function loader({ request }: Route.LoaderArgs) {
  // A rota mora fora do layout de /admin, então a guarda que ele cobra não passa
  // por aqui: esta cobra a sua. A folha lista a carteira inteira da rede.
  const eu = await exigirGerente(request, "verContasAReceber")
  return folhaDeRecebiveis(new URL(request.url), eu.lojasPermitidas, eu.nome)
}
