import type { Route } from "./+types/precos.atuais"
import { db } from "~/lib/db.server"
import { exigirUsuario } from "~/lib/sessao.server"

const OBJECT_ID = /^[0-9a-fA-F]{24}$/

/**
 * O preço de agora dos produtos pedidos (`?ids=a,b,c`), direto do banco.
 *
 * O caixa carrega o catálogo uma vez e não revalida durante o expediente. Ao
 * repetir um pedido do histórico, o carrinho pergunta aqui em vez de confiar
 * no catálogo da aba: se o escritório mudou um preço depois que o caixa abriu,
 * a tela mostra o preço novo — o mesmo que a gravação vai cobrar.
 */
export async function loader({ request }: Route.LoaderArgs) {
  await exigirUsuario(request)
  const ids = (new URL(request.url).searchParams.get("ids") ?? "")
    .split(",")
    .filter((id) => OBJECT_ID.test(id))
    .slice(0, 500)
  if (ids.length === 0) return Response.json({ precos: [] })

  const precos = await db.produto.findMany({
    where: { id: { in: ids } },
    select: { id: true, preco: true, precoCombo: true, quantidadeCombo: true },
  })
  return Response.json({ precos })
}
