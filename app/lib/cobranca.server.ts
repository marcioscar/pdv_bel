import { chamarInter } from "~/lib/inter.server"
import {
  DIAS_ATE_CANCELAR_BOLETO,
  MORA_MENSAL_PERCENTUAL_BOLETO,
  MULTA_PERCENTUAL_BOLETO,
} from "~/lib/pdv"
import { SITUACOES_RECEBIDAS } from "~/lib/recebiveis"

/** Campos do `pagador` como a API de Cobrança espera. */
export type PagadorInter = {
  nome: string
  cpfCnpj: string
  tipoPessoa: string
  endereco: string
  bairro: string
  cidade: string
  uf: string
  cep: string
  numero?: string | null
  complemento?: string | null
  email?: string | null
  ddd?: string | null
  telefone?: string | null
}

export type CobrancaEmitida = { codigoSolicitacao: string }

export type CobrancaConsultada = {
  cobranca: {
    codigoSolicitacao: string
    situacao: string
    seuNumero: string
    valorNominal: number
    dataVencimento: string
  }
  boleto?: { codigoBarras: string; linhaDigitavel: string; nossoNumero: string }
  pix?: { txid: string; pixCopiaECola: string }
}

function limpo(valor: string | null | undefined) {
  return valor ? valor.replace(/\D/g, "") : undefined
}

/**
 * Corta o texto no tamanho máximo que a API aceita.
 *
 * O Inter recusa a cobrança inteira quando um campo passa do limite (ex.:
 * "O tamanho deve estar entre 0 e 30 (…pagador.complemento)"), e o cadastro do
 * cliente não tem esses limites — então corta aqui, na saída.
 */
function corte(valor: string | null | undefined, max: number) {
  const t = valor?.trim()
  return t ? t.slice(0, max) : undefined
}

/**
 * Emite o "bolepix": um boleto com QR Code Pix embutido.
 *
 * A emissão é **assíncrona** — a resposta traz só o `codigoSolicitacao`. O código
 * de barras e o copia-e-cola aparecem depois, na consulta ou pelo callback.
 */
export function emitirCobranca(entrada: {
  /** Conta do Inter que emite — define o CNPJ beneficiário do boleto. */
  conta: string
  seuNumero: string
  valor: number
  vencimento: Date
  pagador: PagadorInter
  /**
   * Quem de fato vendeu, quando não é o dono da conta.
   *
   * O beneficiário do boleto é sempre o titular da conta — o dinheiro cai lá, e
   * isso é regra do banco, não escolha nossa. Este campo preenche a linha
   * "Beneficiário Final" do boleto, que existe para exatamente este caso.
   */
  beneficiarioFinal?: PagadorInter
  /** Dias corridos após o vencimento até o cancelamento automático (0–60).
   *  Sem isto vale `DIAS_ATE_CANCELAR_BOLETO`. */
  diasAgenda?: number
  mensagem?: string
}) {
  const { seuNumero, valor, vencimento, pagador } = entrada

  return chamarInter<CobrancaEmitida>("/cobranca/v3/cobrancas", {
    conta: entrada.conta,
    metodo: "POST",
    escopos: ["boleto-cobranca.write"],
    corpo: {
      // O campo aceita no máximo 15 caracteres.
      seuNumero: seuNumero.slice(0, 15),
      valorNominal: Number(valor.toFixed(2)),
      dataVencimento: vencimento.toISOString().slice(0, 10),
      numDiasAgenda: entrada.diasAgenda ?? DIAS_ATE_CANCELAR_BOLETO,
      pagador: {
        nome: corte(pagador.nome, 100),
        cpfCnpj: pagador.cpfCnpj,
        tipoPessoa: pagador.tipoPessoa,
        endereco: corte(pagador.endereco, 100),
        bairro: corte(pagador.bairro, 60),
        cidade: corte(pagador.cidade, 60),
        uf: pagador.uf,
        cep: limpo(pagador.cep),
        numero: corte(pagador.numero, 10),
        complemento: corte(pagador.complemento, 30),
        email: corte(pagador.email, 50),
        ddd: limpo(pagador.ddd),
        telefone: limpo(pagador.telefone),
      },
      ...(entrada.beneficiarioFinal
        ? {
            beneficiarioFinal: {
              nome: corte(entrada.beneficiarioFinal.nome, 100),
              cpfCnpj: entrada.beneficiarioFinal.cpfCnpj,
              tipoPessoa: entrada.beneficiarioFinal.tipoPessoa,
              endereco: corte(entrada.beneficiarioFinal.endereco, 100),
              bairro: corte(entrada.beneficiarioFinal.bairro, 60),
              cidade: corte(entrada.beneficiarioFinal.cidade, 60),
              uf: entrada.beneficiarioFinal.uf,
              cep: limpo(entrada.beneficiarioFinal.cep),
            },
          }
        : {}),
      /*
       * Encargos do atraso, gravados no título na emissão.
       *
       * Sem eles o boleto vence e fica parado, sem custo nenhum para quem não
       * pagou — e o Inter não permite acrescentá-los depois: o que vale é o que
       * foi emitido. A forma vem do próprio spec da API (`PERCENTUAL` uma vez,
       * `TAXAMENSAL` correndo por dia).
       *
       * Protesto NÃO cabe aqui: a API não tem campo para pedi-lo. "PROTESTO"
       * existe só como situação que o Inter devolve, e contratar o protesto é
       * feito no convênio, fora do sistema.
       */
      multa: { codigo: "PERCENTUAL", taxa: MULTA_PERCENTUAL_BOLETO },
      mora: { codigo: "TAXAMENSAL", taxa: MORA_MENSAL_PERCENTUAL_BOLETO },
      ...(entrada.mensagem ? { mensagem: { linha1: entrada.mensagem } } : {}),
      formasRecebimento: ["BOLETO", "PIX"],
    },
  })
}

export function consultarCobranca(codigoSolicitacao: string, conta: string) {
  return chamarInter<CobrancaConsultada>(`/cobranca/v3/cobrancas/${codigoSolicitacao}`, {
    conta,
    escopos: ["boleto-cobranca.read"],
  })
}

/**
 * Devolve o PDF já decodificado.
 *
 * O endpoint não responde com o binário: responde `{"pdf": "<base64>"}`. Tratar
 * a resposta como arquivo direto gera um PDF corrompido.
 */
export async function pdfDaCobranca(
  codigoSolicitacao: string,
  conta: string
): Promise<Buffer> {
  const resposta = await chamarInter<{ pdf: string }>(
    `/cobranca/v3/cobrancas/${codigoSolicitacao}/pdf`,
    { conta, escopos: ["boleto-cobranca.read"] }
  )

  if (!resposta?.pdf) throw new Error("Resposta do PDF sem o campo pdf")
  return Buffer.from(resposta.pdf, "base64")
}

export function cancelarCobranca(
  codigoSolicitacao: string,
  conta: string,
  motivo: string
) {
  return chamarInter(`/cobranca/v3/cobrancas/${codigoSolicitacao}/cancelar`, {
    conta,
    metodo: "POST",
    escopos: ["boleto-cobranca.write"],
    corpo: { motivoCancelamento: motivo },
  })
}

/**
 * Espera a emissão assíncrona terminar. A cobrança nasce "EM_PROCESSAMENTO" e só
 * depois ganha código de barras e copia-e-cola.
 *
 * Sai na linha digitável, sem esperar pelo Pix: medido, o copia-e-cola chega na
 * MESMA consulta que a linha. Quando ele não vem, é porque o Inter não emitiu Pix
 * para aquela cobrança (visto em valores baixos) — e aí esperar mais só atrasa o
 * caixa. A tela de Vendas mostra o Pix se ele aparecer depois.
 */
export async function aguardarEmissao(
  codigoSolicitacao: string,
  conta: string,
  { tentativas = 8, intervaloMs = 1500 } = {}
): Promise<CobrancaConsultada> {
  let ultima: CobrancaConsultada | null = null

  for (let i = 0; i < tentativas; i++) {
    ultima = await consultarCobranca(codigoSolicitacao, conta)
    // O nosso número às vezes chega uma consulta depois da linha (visto em 11 de
    // 203 boletos); sem ele, o financeiro não acha o pagamento no extrato.
    if (ultima.boleto?.linhaDigitavel && ultima.boleto.nossoNumero) return ultima
    await new Promise((r) => setTimeout(r, intervaloMs))
  }

  if (!ultima) throw new Error("Cobrança não encontrada")
  return ultima
}

// ---------------------------------------------------------------------------
// Emissão ligada à venda
// ---------------------------------------------------------------------------

import QRCode from "qrcode"

import { db } from "~/lib/db.server"
import { arredondar } from "~/lib/moeda"
import { ErroInter } from "~/lib/inter.server"
import { contaDaLoja } from "~/lib/lojas.server"
import {
  condicaoPorId,
  FORMA_PIX_ENTREGA,
  parcelasDaCondicao,
  parteEmBoleto,
  valorEmBoleto,
  type PagamentoDaVenda,
  type Parcela,
} from "~/lib/pdv"
import { emitirPixDaEntrega, tirarDoArPixDaEntrega } from "~/lib/pix-entrega.server"

export type CobrancaDaVenda = {
  codigoSolicitacao: string
  situacao: string
  parcela: number
  parcelas: number
  valor: number
  vencimento: string
  linhaDigitavel: string | null
  codigoBarras: string | null
  nossoNumero: string | null
  txid: string | null
  pixCopiaECola: string | null
  /** PNG em data URI, gerado a partir do copia-e-cola. */
  pixQrCode: string | null
  /** "pix" é o Pix na entrega: sem linha digitável, só o QR. */
  tipo: "boleto" | "pix"
}

/** O Inter devolve o código da cobrança existente quando recusa uma duplicata. */
function codigoDaDuplicata(erro: unknown): string | null {
  if (!(erro instanceof ErroInter)) return null
  const detalhe = (erro.corpo as { detail?: string })?.detail ?? ""
  return /código de solicitação:\s*([0-9a-f-]{36})/i.exec(detalhe)?.[1] ?? null
}

async function comQrCode(dados: Omit<CobrancaDaVenda, "pixQrCode">): Promise<CobrancaDaVenda> {
  if (!dados.pixCopiaECola) return { ...dados, pixQrCode: null }

  const pixQrCode = await QRCode.toDataURL(dados.pixCopiaECola, {
    errorCorrectionLevel: "M",
    margin: 1,
    width: 320,
  })
  return { ...dados, pixQrCode }
}

/**
 * Os dados da loja para a linha "Beneficiário Final" do boleto.
 *
 * Devolve `undefined` quando não faz sentido, e é a regra que importa: só quando o
 * CNPJ da loja é DIFERENTE do da conta. NRT e SDS têm conta própria, então o
 * beneficiário já é a empresa delas e repetir seria ruído; QI é a própria titular.
 * Sobra a QNE, filial que cobra pela conta da matriz — o único caso real.
 *
 * Endereço incompleto também devolve `undefined`: o Inter recusaria a emissão
 * inteira por causa dele, e é melhor um boleto sem a linha extra do que venda a
 * prazo que não consegue cobrar.
 */
async function beneficiarioFinalDaLoja(
  codigoLoja: string,
  codigoConta: string
): Promise<PagadorInter | undefined> {
  const [loja, conta] = await Promise.all([
    db.loja.findUnique({ where: { codigo: codigoLoja } }),
    db.contaInter.findUnique({ where: { codigo: codigoConta } }),
  ])
  if (!loja || !conta || loja.cnpj === conta.cnpj) return undefined

  if (!loja.endereco || !loja.bairro || !loja.cidade || !loja.uf || !loja.cep) {
    console.warn(
      `[cobranca] loja ${codigoLoja} cobra pela conta ${codigoConta} (CNPJ diferente) ` +
        "mas está sem endereço completo — boleto sai sem Beneficiário Final"
    )
    return undefined
  }

  return {
    nome: loja.razaoSocial ?? loja.nome,
    cpfCnpj: loja.cnpj,
    tipoPessoa: "JURIDICA",
    endereco: loja.endereco,
    bairro: loja.bairro,
    cidade: loja.cidade,
    uf: loja.uf,
    cep: loja.cep,
  }
}

type VendaParaCobrar = {
  id: string
  numero: number
  loja: string
  total: number
  /** O que a devolução (ou o crédito do cliente) já abateu: não se cobra de novo. */
  creditoUsado: number
  criadaEm: Date
  vencimento: Date | null
  condicao: string | null
  forma: string
  pagamentos: PagamentoDaVenda[]
}

/**
 * As parcelas de uma venda: quanto e para quando, recalculado da condição.
 *
 * Derivar em vez de guardar mantém uma fonte da verdade só — o id da condição na
 * venda. `criadaEm` é a base, não a data de hoje: reemitir um boleto na semana
 * seguinte não pode empurrar o vencimento que o cliente combinou.
 */
function planoDaVenda(venda: VendaParaCobrar): Parcela[] {
  /*
   * O boleto cobra o que ficou a pagar, não o total: na troca, a devolução
   * abatida já pagou parte da venda (`creditoUsado`). Cobrar o total fazia o
   * cliente pagar duas vezes o que devolveu — foi o que aconteceu na venda #507
   * da SDS. Mesma conta do cupom e do Pix na entrega.
   */
  // Na venda dividida, só a linha do boleto (já com o acréscimo) vai para ele.
  const aPagar = valorEmBoleto(venda)
  // Tudo abatido: não há o que cobrar, e boleto de R$ 0 o Inter recusa.
  if (!(aPagar > 0)) return []
  const condicao = condicaoPorId(venda.condicao ?? "")
  if (condicao) return parcelasDaCondicao(condicao, aPagar, venda.criadaEm)

  // Vendas gravadas antes das condições fixas só têm o vencimento avulso.
  if (!venda.vencimento) throw new Error("Venda sem condição nem vencimento")
  return [{ parcela: 1, valor: aPagar, vencimento: venda.vencimento }]
}

/**
 * Identificador da parcela para o Inter — no máximo 15 caracteres.
 *
 * O código da loja entra no início e isso NÃO é cosmético: a numeração é por
 * loja, então QI e QNE (que dividem a mesma conta no Inter) teriam ambas a venda
 * #57. Sem o prefixo, as duas pediriam `PDV000057`, o Inter recusaria a segunda
 * como duplicata e a rotina de recuperação adotaria a cobrança da OUTRA loja —
 * boleto de um cliente colado na venda de outro.
 *
 * Exportada porque é o "Nº do Documento" IMPRESSO no boleto, e é por ele que se
 * acha o papel na gaveta: a folha de conferência precisa do mesmo número, e
 * derivá-lo com esta função — em vez de remontar o formato lá — é o que garante
 * que a lista nunca mande procurar um número que não está no papel.
 */
export function seuNumeroDaParcela(
  loja: string,
  numeroDaVenda: number,
  parcela: number,
  parcelas: number
) {
  const base = `${loja}${String(numeroDaVenda).padStart(6, "0")}`
  return parcelas === 1 ? base : `${base}-${parcela}`
}

/**
 * Emite (ou recupera) as cobranças de uma venda a prazo e guarda o resultado.
 *
 * Uma venda em 3× são três boletos, com valores e vencimentos próprios. Três
 * proteções contra emissão duplicada: o registro local por (vendaId, parcela), o
 * `seuNumero` distinto por parcela, e o próprio Inter, que recusa cobranças
 * iguais em sequência e informa o código da que já existe — nesse caso adotamos
 * aquela em vez de falhar.
 */
export async function emitirParaVenda(vendaId: string): Promise<CobrancaDaVenda[]> {
  const venda = await db.venda.findUnique({ where: { id: vendaId } })
  if (!venda) throw new Error("Venda não encontrada")
  // O Pix na entrega não é boleto: é uma cobrança Pix com vencimento.
  if (venda.forma === FORMA_PIX_ENTREGA) return emitirPixDaEntrega(vendaId)
  if (venda.forma !== "prazo" && !parteEmBoleto(venda)) {
    throw new Error("Só venda a prazo gera boleto")
  }
  if (venda.canceladaEm) throw new Error("Venda cancelada não gera boleto")
  if (!venda.clienteId) throw new Error("Venda sem cliente")

  // A conta sai da loja da venda: QI e QNE na da matriz, NRT e SDS nas suas.
  const conta = await contaDaLoja(venda.loja)
  const beneficiarioFinal = await beneficiarioFinalDaLoja(venda.loja, conta)
  const plano = planoDaVenda(venda)
  const existentes = await db.cobranca.findMany({ where: { vendaId } })
  const porParcela = new Map(existentes.map((c) => [c.parcela, c]))

  // Tudo já emitido: devolve sem tocar no Inter.
  if (plano.every((p) => porParcela.get(p.parcela)?.linhaDigitavel)) {
    return Promise.all(
      plano.map((p) => comQrCode(paraSaida(porParcela.get(p.parcela)!, plano.length)))
    )
  }

  const cliente = await db.cliente.findUnique({ where: { id: venda.clienteId } })
  if (!cliente) throw new Error("Cliente não encontrado")

  // Duas voltas de propósito. A emissão é assíncrona: mandar os três POSTs antes
  // de esperar o primeiro ficar pronto poupa a espera de uma parcela na outra —
  // com espera em série, três boletos passariam do tempo da requisição.
  const codigos = new Map<number, string>()
  for (const p of plano) {
    const existente = porParcela.get(p.parcela)
    if (existente?.linhaDigitavel) continue
    if (existente?.codigoSolicitacao) {
      codigos.set(p.parcela, existente.codigoSolicitacao)
      continue
    }
    codigos.set(
      p.parcela,
      await emitirUmaParcela(venda, conta, cliente, p, plano.length, beneficiarioFinal)
    )
  }

  const saida: CobrancaDaVenda[] = []
  for (const p of plano) {
    const codigoSolicitacao = codigos.get(p.parcela)
    if (!codigoSolicitacao) {
      saida.push(await comQrCode(paraSaida(porParcela.get(p.parcela)!, plano.length)))
      continue
    }

    const detalhe = await aguardarEmissao(codigoSolicitacao, conta)
    const dados = {
      situacao: detalhe.cobranca?.situacao ?? "EM_PROCESSAMENTO",
      linhaDigitavel: detalhe.boleto?.linhaDigitavel ?? null,
      codigoBarras: detalhe.boleto?.codigoBarras ?? null,
      nossoNumero: detalhe.boleto?.nossoNumero ?? null,
      txid: detalhe.pix?.txid ?? null,
      pixCopiaECola: detalhe.pix?.pixCopiaECola ?? null,
    }

    const gravada = await db.cobranca.upsert({
      where: { vendaId_parcela: { vendaId, parcela: p.parcela } },
      create: {
        vendaId,
        vendaNumero: venda.numero,
        loja: venda.loja,
        conta,
        parcela: p.parcela,
        parcelas: plano.length,
        codigoSolicitacao,
        valor: p.valor,
        vencimento: p.vencimento,
        ...dados,
      },
      update: dados,
    })

    saida.push(await comQrCode(paraSaida(gravada, plano.length)))
  }

  return saida
}

async function emitirUmaParcela(
  venda: VendaParaCobrar,
  conta: string,
  cliente: PagadorInter,
  p: Parcela,
  parcelas: number,
  beneficiarioFinal?: PagadorInter
): Promise<string> {
  const sufixo = parcelas === 1 ? "" : ` - parcela ${p.parcela}/${parcelas}`

  try {
    const emitida = await emitirCobranca({
      conta,
      beneficiarioFinal,
      seuNumero: seuNumeroDaParcela(venda.loja, venda.numero, p.parcela, parcelas),
      valor: p.valor,
      vencimento: p.vencimento,
      pagador: cliente,
      mensagem: `Venda ${venda.loja} ${venda.numero}${sufixo} - BrasSaco Embalagens`,
    })
    return emitida.codigoSolicitacao
  } catch (erro) {
    const duplicada = codigoDaDuplicata(erro)
    if (!duplicada) throw erro
    return duplicada
  }
}

function paraSaida(
  c: {
    codigoSolicitacao: string
    situacao: string
    parcela: number
    parcelas: number
    valor: number
    vencimento: Date
    linhaDigitavel: string | null
    codigoBarras: string | null
    nossoNumero: string | null
    txid: string | null
    pixCopiaECola: string | null
    tipo?: string | null
  },
  /** O total de parcelas do plano vence o gravado: a venda é quem manda. */
  parcelas = c.parcelas
): Omit<CobrancaDaVenda, "pixQrCode"> {
  return {
    codigoSolicitacao: c.codigoSolicitacao,
    situacao: c.situacao,
    parcela: c.parcela,
    parcelas,
    valor: c.valor,
    vencimento: c.vencimento.toISOString(),
    linhaDigitavel: c.linhaDigitavel,
    codigoBarras: c.codigoBarras,
    nossoNumero: c.nossoNumero,
    txid: c.txid,
    pixCopiaECola: c.pixCopiaECola,
    tipo: c.tipo === "pix" ? "pix" : "boleto",
  }
}

export type ResultadoCancelamentoCobrancas =
  | { ok: true; canceladas: number; jaEstavam: number; emAndamento: number }
  | { ok: false; erro: string }

/** Situações em que ainda há o que cancelar no Inter. */
const CANCELAVEIS = ["A_RECEBER", "EM_PROCESSAMENTO", "ATRASADO"]

/**
 * Espera o cancelamento sair. O endpoint responde **202**: aceito, não concluído —
 * medido em produção, a cobrança continuava "A_RECEBER" segundos depois.
 *
 * Sem esta confirmação, o registro local dizia CANCELADO na hora, e a tela
 * afirmaria que o boleto morreu sem ninguém ter verificado. Devolve a situação
 * confirmada, ou null se não deu tempo — e null NÃO é tratado como sucesso.
 */
export async function aguardarCancelamento(
  codigoSolicitacao: string,
  conta: string,
  { tentativas = 4, intervaloMs = 1500 } = {}
): Promise<string | null> {
  for (let i = 0; i < tentativas; i++) {
    await new Promise((r) => setTimeout(r, intervaloMs))
    try {
      const situacao = (await consultarCobranca(codigoSolicitacao, conta)).cobranca?.situacao
      if (situacao && !CANCELAVEIS.includes(situacao)) return situacao
    } catch {
      // Consulta falhou: tenta de novo. Desistir aqui marcaria como cancelado
      // algo que talvez não esteja.
    }
  }
  return null
}

/**
 * Cancela no Inter as cobranças de uma venda.
 *
 * Existe porque cancelar a venda só marcava o documento e estornava o estoque: o
 * boleto seguia vivo no banco, e o cliente podia pagar uma venda desfeita. Foi o
 * que aconteceu de verdade com a venda #1 — cancelada aqui, R$ 100 em aberto lá.
 *
 * A situação é reconsultada no Inter antes de decidir, porque a nossa cópia só se
 * atualiza pelo webhook: agir sobre um "A_RECEBER" velho poderia cancelar uma
 * cobrança já paga. E se alguma estiver PAGA, recusa tudo — dinheiro que entrou
 * exige devolução, não um estorno silencioso de estoque.
 */
export async function cancelarCobrancasDaVenda(
  vendaId: string,
  motivo = "APEDIDODOBENEFICIARIO"
): Promise<ResultadoCancelamentoCobrancas> {
  const cobrancas = await db.cobranca.findMany({
    where: { vendaId },
    orderBy: { parcela: "asc" },
  })
  if (cobrancas.length === 0) {
    return { ok: true, canceladas: 0, jaEstavam: 0, emAndamento: 0 }
  }

  /*
   * Pix na entrega: uma cobrança só, sem boleto. Tirar do ar tem a mesma
   * regra — pago (inclusive na loja) não se cancela sem devolução.
   */
  const doPix = cobrancas.find((c) => c.tipo === "pix")
  if (doPix) {
    if (doPix.baixadoEm || SITUACOES_RECEBIDAS.includes(doPix.situacao)) {
      return { ok: false, erro: "O Pix desta venda já foi pago — faça a devolução antes de cancelar" }
    }
    const r = await tirarDoArPixDaEntrega(doPix)
    if (!r.ok) return r
    if (r.pago) {
      return { ok: false, erro: "O Pix desta venda foi pago — faça a devolução antes de cancelar" }
    }
    return { ok: true, canceladas: 1, jaEstavam: 0, emAndamento: 0 }
  }

  const atuais: {
    id: string
    codigoSolicitacao: string
    situacao: string
    parcela: number
    conta: string
  }[] = []

  for (const c of cobrancas) {
    let situacao = c.situacao
    // Pago na loja é pagamento: não se consulta (o Inter diria CANCELADO) e a
    // venda não se cancela sem devolução, como qualquer parcela paga.
    if (c.baixadoEm) {
      atuais.push({
        id: c.id,
        codigoSolicitacao: c.codigoSolicitacao,
        situacao,
        parcela: c.parcela,
        conta: c.conta,
      })
      continue
    }
    try {
      const detalhe = await consultarCobranca(c.codigoSolicitacao, c.conta)
      situacao = detalhe.cobranca?.situacao ?? situacao
      if (situacao !== c.situacao) {
        await db.cobranca.update({ where: { id: c.id }, data: { situacao } })
      }
    } catch {
      // Sem resposta do Inter, seguimos com a situação conhecida: melhor tentar
      // cancelar e falhar do que deixar o boleto vivo por causa da consulta.
    }
    atuais.push({
      id: c.id,
      codigoSolicitacao: c.codigoSolicitacao,
      situacao,
      parcela: c.parcela,
      // A conta gravada na cobrança, não a da loja atual: cancelar na conta errada
      // devolve 404 sobre uma cobrança que existe.
      conta: c.conta,
    })
  }

  const pagas = atuais.filter((c) => SITUACOES_RECEBIDAS.includes(c.situacao))
  if (pagas.length > 0) {
    const quais = pagas.map((c) => `${c.parcela}ª`).join(", ")
    return {
      ok: false,
      erro:
        pagas.length === atuais.length
          ? "O boleto desta venda já foi pago — faça a devolução antes de cancelar"
          : `A parcela ${quais} já foi paga — faça a devolução antes de cancelar`,
    }
  }

  const jaEstavam = atuais.filter((c) => !CANCELAVEIS.includes(c.situacao)).length
  const aCancelar = atuais.filter((c) => CANCELAVEIS.includes(c.situacao))

  // Manda todos os pedidos antes de esperar qualquer confirmação: como o
  // cancelamento é assíncrono, esperar um por um somaria a espera de cada parcela.
  for (const c of aCancelar) {
    try {
      await cancelarCobranca(c.codigoSolicitacao, c.conta, motivo)
    } catch (erro) {
      // Falha aqui é o caso perigoso: um boleto vivo numa venda desfeita. A venda
      // NÃO é cancelada, e o gerente recebe o motivo para resolver no banco.
      return {
        ok: false,
        erro: `Não foi possível cancelar o boleto da ${c.parcela}ª parcela no Inter: ${
          erro instanceof Error ? erro.message : "erro desconhecido"
        }`,
      }
    }
  }

  let canceladas = 0
  let emAndamento = 0

  for (const c of aCancelar) {
    const confirmada = await aguardarCancelamento(c.codigoSolicitacao, c.conta)

    if (confirmada === "CANCELADO") {
      await db.cobranca.update({ where: { id: c.id }, data: { situacao: "CANCELADO" } })
      canceladas++
      continue
    }

    // Pagou no meio do caminho: raro, mas é dinheiro que entrou. Recusa tudo em
    // vez de seguir cancelando a venda.
    if (confirmada === "RECEBIDO" || confirmada === "PAGO") {
      await db.cobranca.update({ where: { id: c.id }, data: { situacao: confirmada } })
      return {
        ok: false,
        erro: `A ${c.parcela}ª parcela foi paga durante o cancelamento — faça a devolução`,
      }
    }

    // Aceito pelo Inter (202) mas ainda não concluído. A venda é cancelada, e a
    // situação local segue a real — o webhook atualiza quando sair.
    emAndamento++
  }

  return { ok: true, canceladas, jaEstavam, emAndamento }
}

/** As cobranças já emitidas, sem chamar o Inter. Vazio quando não há nenhuma. */
export async function cobrancasDaVenda(vendaId: string): Promise<CobrancaDaVenda[]> {
  const cobrancas = await db.cobranca.findMany({
    where: { vendaId },
    orderBy: { parcela: "asc" },
  })
  return Promise.all(cobrancas.map((c) => comQrCode(paraSaida(c))))
}

/**
 * Simulador do sandbox: paga a cobrança. Depois disso o Inter dispara o callback
 * com os dados atualizados para o webhook cadastrado — é o jeito de exercitar o
 * webhook de verdade. Não existe em produção.
 */
export async function simularPagamentoCobranca(
  codigoSolicitacao: string,
  conta: string,
  pagarCom: "BOLETO" | "PIX" = "BOLETO"
) {
  if (!process.env.INTER_BASE_URL?.includes("sandbox")) {
    throw new Error("Pagamento simulado só existe no sandbox")
  }
  return chamarInter(`/cobranca/v3/cobrancas/${codigoSolicitacao}/pagar`, {
    conta,
    metodo: "POST",
    escopos: ["boleto-cobranca.write"],
    corpo: { pagarCom },
  })
}

/** Callbacks que o Inter tentou entregar — serve para ver o payload real. */
export function callbacksEnviados(
  conta: string,
  dataHoraInicio: string,
  dataHoraFim: string
) {
  const q = new URLSearchParams({ dataHoraInicio, dataHoraFim })
  return chamarInter<unknown>(`/cobranca/v3/cobrancas/webhook/callbacks?${q}`, {
    conta,
    escopos: ["boleto-cobranca.read"],
  })
}
