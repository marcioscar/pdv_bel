import type { Route } from "./+types/api.financeiro.entrar"
import { db } from "~/lib/db.server"
import { recusarSemChaveDoFinanceiro } from "~/lib/financeiro-api.server"
import { ehGerente } from "~/lib/permissoes"
import { autenticar } from "~/lib/sessao.server"

/**
 * O login do sistema financeiro, com o e-mail e a senha do PDV. Só gerente
 * entra: lá se vê o faturamento da rede e se dá baixa em boleto. A senha é
 * conferida aqui (com a mesma trava de cinco erros do PDV) e o financeiro
 * guarda só o nome e o e-mail, na sessão dele.
 *
 * `?usuarioId=` (GET) diz se a pessoa ainda é gerente ativa: o financeiro
 * confere de tempos em tempos, para quem perdeu o acesso no PDV sair de lá também.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const recusa = recusarSemChaveDoFinanceiro(request)
  if (recusa) return recusa

  const id = new URL(request.url).searchParams.get("usuarioId") ?? ""
  if (!/^[0-9a-fA-F]{24}$/.test(id)) return Response.json({ ok: false, erro: "Usuário inválido" }, { status: 400 })
  const usuario = await db.usuario.findUnique({ where: { id }, select: { ativo: true, papel: true } })
  return Response.json({ ok: Boolean(usuario?.ativo && ehGerente(usuario.papel)) })
}

export async function action({ request }: Route.ActionArgs) {
  const recusa = recusarSemChaveDoFinanceiro(request)
  if (recusa) return recusa
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 })

  const form = await request.formData()
  const login = await autenticar(String(form.get("email") ?? ""), String(form.get("senha") ?? ""))
  if (!login.ok) return Response.json({ ok: false, erro: login.erro }, { status: 401 })

  const usuario = await db.usuario.findUnique({
    where: { id: login.usuarioId },
    select: { id: true, nome: true, email: true, papel: true },
  })
  if (!usuario || !ehGerente(usuario.papel)) {
    return Response.json({ ok: false, erro: "O financeiro é só para gerentes do PDV" }, { status: 403 })
  }
  return Response.json({ ok: true, usuario: { id: usuario.id, nome: usuario.nome, email: usuario.email } })
}
