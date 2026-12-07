import type { Cobranca, PixNaChave } from "@prisma/client"

import { db } from "~/lib/db.server"
import { diaDeHoje, emDia } from "~/lib/dia"
import { chamarInter } from "~/lib/inter.server"
import { arredondar } from "~/lib/moeda"
import { tirarDoArPixDaEntrega } from "~/lib/pix-entrega.server"
import { PAGO_NA_LOJA } from "~/lib/recebiveis"

/**
 * O Pix na entrega pago DIRETO NA CHAVE.
 *
 * O cliente às vezes não usa o QR que foi com o entregador: faz um pix para a
 * chave da loja, do mesmo valor. O Inter não liga esse pix à cobrança, que fica
 * "ATRASADO" para sempre — e quem cobra liga para quem já pagou.
 *
 * A vigia procura no extrato da conta os pix sem txid (os do QR têm) do mesmo
 * valor, que entraram depois de a cobrança existir:
 * - CPF/CNPJ de quem pagou igual ao da venda: baixa sozinha, como a baixa na
 *   loja (tira o QR do ar, para não ser pago duas vezes), com forma "pix";
 * - só o nome bate: fica como sugestão em `pixNaChave`, e o gerente confirma em
 *   Contas a receber. Nome é fraco demais para mexer em dinheiro sozinho.
 *
 * Um pix só paga uma cobrança: o `idTransacao` já usado por outra fica de fora.
 */

export const BAIXA_AUTOMATICA = "Automático (pix na chave)"

/** Cinco minutos antes de criada: relógios do Inter e daqui não batem ao segundo. */
const FOLGA_ANTES_DA_COBRANCA_MS = 5 * 60_000

type TransacaoExtrato = {
  idTransacao?: string
  dataInclusao?: string
  dataTransacao?: string
  tipoTransacao?: string
  tipoOperacao?: string
  valor?: string | number
  detalhes?: {
    txId?: string
    nomePagador?: string
    nomeEmpresaPagador?: string
    cpfCnpjPagador?: string
  }
}

type PixRecebido = {
  idTransacao: string
  valor: number
  em: Date
  pagador: string | null
  documento: string | null
}

/** "2026-12-03 17:35:12" em Brasília → instante. */
function instanteDoExtrato(texto: string) {
  const [dia, hora = "00:00:00"] = texto.trim().split(/[ T]/)
  return new Date(`${dia}T${hora.slice(0, 8)}-03:00`)
}

/** Os pix sem txid (feitos na chave) que entraram na conta de `de` a `ate`. */
async function pixNaChaveDaConta(conta: string, de: string, ate: string): Promise<PixRecebido[]> {
  const lista: PixRecebido[] = []
  for (let pagina = 0; pagina < 20; pagina++) {
    const qs = new URLSearchParams({
      dataInicio: de,
      dataFim: ate,
      tipoOperacao: "C",
      tipoTransacao: "PIX",
      pagina: String(pagina),
      tamanhoPagina: "1000",
    })
    const dados = await chamarInter<{ transacoes?: TransacaoExtrato[]; ultimaPagina?: boolean }>(
      `/banking/v2/extrato/completo?${qs}`,
      { conta, escopos: ["extrato.read"] }
    )
    for (const t of dados.transacoes ?? []) {
      const d = t.detalhes ?? {}
      if (t.tipoOperacao !== "C" || t.tipoTransacao !== "PIX" || !t.idTransacao) continue
      if (d.txId?.trim()) continue
      const quando = t.dataInclusao ?? t.dataTransacao
      if (!quando) continue
      const documento = (d.cpfCnpjPagador ?? "").replace(/\D/g, "")
      lista.push({
        idTransacao: t.idTransacao,
        valor: arredondar(Number(t.valor ?? 0)),
        em: instanteDoExtrato(quando),
        pagador: (d.nomePagador || d.nomeEmpresaPagador || "").trim() || null,
        documento: documento.length === 11 || documento.length === 14 ? documento : null,
      })
    }
    if (dados.ultimaPagina !== false) break
  }
  return lista
}

const PALAVRAS_DE_LIGACAO = new Set(["DE", "DA", "DO", "DAS", "DOS", "E", "LTDA", "ME", "EPP", "SA"])

function palavrasDoNome(nome: string) {
  return nome
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z ]/g, " ")
    .split(/\s+/)
    .filter((p) => p.length >= 1 && !PALAVRAS_DE_LIGACAO.has(p))
}

/**
 * O nome da venda bate com o de quem pagou: o primeiro nome igual e mais um em
 * comum ("Maria das Graças" não casa com qualquer Maria). Também sem espaços,
 * para "D G Odontologia" casar com "DG Odontologia".
 */
export function mesmoPagador(daVenda: string, doExtrato: string) {
  const juntas = (n: string) => palavrasDoNome(n).join("")
  const [a, b] = [juntas(daVenda), juntas(doExtrato)]
  if (a.length >= 10 && b.slice(0, 10) === a.slice(0, 10)) return true
  const venda = palavrasDoNome(daVenda)
  const extrato = new Set(palavrasDoNome(doExtrato))
  if (!venda.length || !extrato.has(venda[0])) return false
  return venda.length === 1 || venda.slice(1).some((p) => extrato.has(p))
}

/**
 * Baixa a cobrança com o pix achado. Mesma ordem da baixa na loja: tira o QR do
 * ar primeiro; se o cliente pagou o QR no meio do caminho, vale o QR e nada é
 * baixado.
 */
export async function baixarComPixNaChave(
  c: Cobranca,
  pix: PixNaChave,
  por: string
): Promise<{ ok: true; mensagem: string } | { ok: false; erro: string }> {
  if (c.tipo !== "pix") return { ok: false, erro: "Só o Pix na entrega se baixa pelo pix na chave" }
  if (c.baixadoEm) return { ok: false, erro: `Esta cobrança já foi baixada por ${c.baixadoPor}` }
  const outra = await db.cobranca.findFirst({
    where: { id: { not: c.id }, baixadoEm: { not: null }, pixNaChave: { is: { idTransacao: pix.idTransacao } } },
    select: { vendaNumero: true, loja: true },
  })
  if (outra) {
    return { ok: false, erro: `Este pix já baixou a venda #${outra.vendaNumero} (${outra.loja})` }
  }

  const r = await tirarDoArPixDaEntrega(c)
  if (!r.ok) return { ok: false, erro: `${r.erro} — nada foi baixado` }
  if (r.pago) return { ok: false, erro: "O cliente pagou pelo QR — a cobrança já está recebida" }

  await db.cobranca.update({
    where: { id: c.id },
    data: {
      situacao: PAGO_NA_LOJA,
      baixadoEm: new Date(),
      baixadoPor: por,
      baixaForma: "pix",
      baixaValor: arredondar(pix.valor),
      pixNaChave: pix,
    },
  })
  return { ok: true, mensagem: "Baixada com o pix feito na chave, e o QR saiu do ar" }
}

/** O gerente confirma a sugestão (achada só pelo nome) em Contas a receber. */
export async function confirmarPixNaChave(id: string, gerente: string) {
  if (!/^[0-9a-fA-F]{24}$/.test(id)) return { ok: false as const, erro: "Cobrança inválida" }
  const c = await db.cobranca.findUnique({ where: { id } })
  if (!c?.pixNaChave) return { ok: false as const, erro: "Não há pix na chave sugerido para esta cobrança" }
  return baixarComPixNaChave(c, c.pixNaChave, gerente)
}

export type AchadoNaChave = { vendaNumero: number; loja: string; valor: number; pelo: "documento" | "nome"; idTransacao: string }

/**
 * A volta da vigia. Lê o extrato só das contas com Pix na entrega em aberto, e
 * só desde a cobrança mais antiga delas. `simular` só diz o que faria, sem
 * baixar nem gravar (para conferir em produção sem mexer no Inter).
 */
export async function procurarPixNaChave({ simular = false }: { simular?: boolean } = {}) {
  const achados: AchadoNaChave[] = []
  const abertas = await db.cobranca.findMany({
    where: {
      tipo: "pix",
      situacao: { in: ["A_RECEBER", "ATRASADO"] },
      OR: [{ baixadoEm: null }, { baixadoEm: { isSet: false } }],
    },
    orderBy: { criadaEm: "asc" },
  })
  if (abertas.length === 0) return { baixadas: 0, sugeridas: 0, achados }

  const vendas = await db.venda.findMany({
    where: { id: { in: [...new Set(abertas.map((c) => c.vendaId))] } },
    select: { id: true, clienteNome: true, clienteCpfCnpj: true },
  })
  const vendaPorId = new Map(vendas.map((v) => [v.id, v]))

  // Os pix que já baixaram alguma cobrança não pagam outra.
  const jaUsados = new Set(
    (
      await db.cobranca.findMany({
        where: { pixNaChave: { isSet: true }, baixadoEm: { not: null } },
        select: { pixNaChave: true },
      })
    ).flatMap((c) => (c.pixNaChave ? [c.pixNaChave.idTransacao] : []))
  )

  let baixadas = 0
  let sugeridas = 0
  const porConta = new Map<string, Cobranca[]>()
  for (const c of abertas) porConta.set(c.conta, [...(porConta.get(c.conta) ?? []), c])

  for (const [conta, cobrancas] of porConta) {
    let recebidos: PixRecebido[]
    try {
      recebidos = await pixNaChaveDaConta(conta, emDia(cobrancas[0].criadaEm), diaDeHoje())
    } catch (erro) {
      console.error(`[pix na chave ${conta}] falha ao ler o extrato:`, erro instanceof Error ? erro.message : erro)
      continue
    }

    for (const c of cobrancas) {
      const venda = vendaPorId.get(c.vendaId)
      const documento = (venda?.clienteCpfCnpj ?? "").replace(/\D/g, "")
      const candidatos = recebidos.filter(
        (p) =>
          !jaUsados.has(p.idTransacao) &&
          Math.abs(p.valor - c.valor) < 0.01 &&
          p.em.getTime() >= c.criadaEm.getTime() - FOLGA_ANTES_DA_COBRANCA_MS
      )
      const peloDocumento = documento ? candidatos.find((p) => p.documento === documento) : undefined
      const peloNome =
        peloDocumento || !venda?.clienteNome
          ? undefined
          : candidatos.find((p) => p.pagador && mesmoPagador(venda.clienteNome ?? "", p.pagador))

      const achado = peloDocumento ?? peloNome
      if (achado) {
        achados.push({
          vendaNumero: c.vendaNumero,
          loja: c.loja,
          valor: c.valor,
          pelo: peloDocumento ? "documento" : "nome",
          idTransacao: achado.idTransacao,
        })
      }
      if (simular) {
        if (achado) jaUsados.add(achado.idTransacao)
        continue
      }

      if (peloDocumento) {
        const pix: PixNaChave = { ...peloDocumento, pelo: "documento" }
        const r = await baixarComPixNaChave(c, pix, BAIXA_AUTOMATICA)
        if (r.ok) {
          jaUsados.add(pix.idTransacao)
          baixadas++
          console.info(`[pix na chave ${conta}] venda #${c.vendaNumero} ${c.loja}: baixada (${pix.idTransacao})`)
        } else {
          console.warn(`[pix na chave ${conta}] venda #${c.vendaNumero} ${c.loja}: ${r.erro}`)
        }
        continue
      }

      const sugestao: PixNaChave | null = peloNome ? { ...peloNome, pelo: "nome" } : null
      if (sugestao) {
        jaUsados.add(sugestao.idTransacao)
        sugeridas++
      }
      // Só grava quando muda: a vigia passa várias vezes por hora.
      if ((c.pixNaChave?.idTransacao ?? null) !== (sugestao?.idTransacao ?? null)) {
        await db.cobranca.update({ where: { id: c.id }, data: { pixNaChave: sugestao } })
      }
    }
  }
  return { baixadas, sugeridas, achados }
}
