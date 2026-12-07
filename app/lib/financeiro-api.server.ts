import { createHash, timingSafeEqual } from "node:crypto"

/**
 * A chave das rotas `/api/financeiro/*`, que o sistema financeiro (brassacoAdm)
 * usa para mostrar Contas a receber, Inadimplentes e Vendas, agir pelo PDV e
 * conferir o login dos gerentes.
 *
 * Sem sessão: o financeiro manda `Authorization: Bearer <FINANCEIRO_API_KEY>`.
 * Sem a variável no servidor, as rotas ficam desligadas (503).
 */
export function recusarSemChaveDoFinanceiro(request: Request): Response | null {
  const chave = process.env.FINANCEIRO_API_KEY?.trim()
  if (!chave) {
    return Response.json({ ok: false, erro: "Integração com o financeiro desligada no PDV" }, { status: 503 })
  }
  const enviada = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim()
  // Compara os hashes: timingSafeEqual exige tamanhos iguais e não vaza o tamanho da chave.
  const h = (x: string) => createHash("sha256").update(x).digest()
  if (timingSafeEqual(h(enviada), h(chave))) return null
  return Response.json({ ok: false, erro: "Chave inválida" }, { status: 401 })
}

/** Quem baixou, no registro da cobrança: "Financeiro" ou "Financeiro · <nome>". */
export function baixadoPeloFinanceiro(form: FormData) {
  const quem = String(form.get("usuario") ?? "").trim().slice(0, 60)
  return quem ? `Financeiro · ${quem}` : "Financeiro"
}
