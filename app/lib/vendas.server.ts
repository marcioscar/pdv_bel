import type { Prisma } from "@prisma/client"

import {
  avaliarVenda,
  conferirAutorizacao,
  marcarAutorizacaoUsada,
} from "~/lib/autorizacao.server"
import { OBSERVACAO_NOTA_MAXIMO } from "~/lib/fiscal"
import { caixaAberto } from "~/lib/caixa.server"
import { limparDocumento, validarCpfCnpj } from "~/lib/documento"
import { db } from "~/lib/db.server"
import { depoisDoDia, diaAtras, diaDeHoje, inicioDoDia } from "~/lib/dia"
import { movimentosDeVenda } from "~/lib/estoque.server"
import { ultimoCustoPorProduto } from "~/lib/compras.server"
import { gastarCredito, saldoDeCredito } from "~/lib/creditos.server"
import {
  gravarDevolucaoNaVenda,
  precificarDevolucaoSemVenda,
  type ItemSemVenda,
} from "~/lib/devolucoes.server"
import { lojaPeloDocumento } from "~/lib/lojas.server"
import {
  arredondar,
  interpretarValor,
  moeda,
  quantidadeAceita,
  QUANTIDADE_INTEIRA,
} from "~/lib/moeda"
import { vendedorPorCodigo, type VendedorDoBalcao } from "~/lib/vendedores.server"
import { registrarAvisosDeNegativo } from "~/lib/estoque-negativo.server"
import {
  acrescimoDaCondicao,
  condicaoCabeNoTotal,
  condicaoPorId,
  DIAS_PIX_ENTREGA,
  dividirParcelas,
  ehTransferenciaEntreLojas,
  FORMA_MISTA,
  FORMA_PIX_ANTECIPADO,
  FORMA_PIX_ENTREGA,
  valorDoPixAntecipado,
  FORMA_TRANSFERENCIA,
  FORMAS_COMBINAVEIS,
  FORMAS_PAGAMENTO,
  formaCombinavel,
  type PagamentoDaVenda,
  parcelasDaCondicao,
  precoAplicado,
  VALOR_MINIMO_BOLETO,
} from "~/lib/pdv"

export type ItemRecebido = { produtoId: string; quantidade: number }

/**
 * O que o navegador manda. Note que loja, caixa e operador NÃO estão aqui: eles
 * vêm da sessão, na rota. Se estivessem no payload, daria para escolher em que
 * loja gravar a venda — e a separação entre lojas viraria sugestão.
 */
export type PedidoRecebido = {
  itens: ItemRecebido[]
  desconto: number
  forma: string
  /**
   * As linhas do pagamento dividido, quando `forma` é "misto"; null nas outras.
   * Os valores vêm da tela, mas a soma é conferida contra o total recalculado
   * aqui — uma linha a mais ou a menos não passa.
   */
  pagamentos: PagamentoDaVenda[] | null
  /** Na venda mista, o que o cliente entregou em espécie para a parte em dinheiro. */
  recebido: number | null
  /**
   * Quanto do total o cliente quer abater com o crédito que tem a favor.
   *
   * Vem da tela porque é escolha dele — às vezes ele prefere guardar o saldo.
   * Quanto ele TEM é conferido aqui no servidor, contra o livro: aceitar o
   * saldo do navegador seria deixar o valor a pagar ser escolhido no console.
   */
  creditoUsado: number
  clienteId: string | null
  /** CPF ou CNPJ pedido na nota, sem cadastro. Sem máscara, ou null. */
  cpfNaNota: string | null
  /** "nfce" ou "nfe" escolhido na conferência; null deixa o padrão decidir. */
  modeloNota?: "nfce" | "nfe" | null
  /** O recado que sai na NF-e. A NFC-e o ignora. */
  observacaoNota?: string | null
  /** Pix antecipado: quem pagou, como o vendedor viu no comprovante. */
  pixPagador?: string | null
  /**
   * A mercadoria que o cliente trouxe de volta no fechamento desta compra — a
   * troca no balcão. O valor abate o que se paga; os preços vêm da tela mas são
   * conferidos contra o catálogo, como na devolução sem venda.
   */
  devolucao?: { itens: ItemSemVenda[]; motivo: string } | null
  /**
   * Id de uma condição de CONDICOES_PAGAMENTO; só usado na venda a prazo.
   *
   * A tela manda a condição escolhida, não as datas: os vencimentos são
   * calculados aqui. Aceitar datas do navegador deixaria o prazo combinado com o
   * cliente fora da política da empresa sem deixar rastro.
   */
  condicao: string | null
  /**
   * Código do vendedor que atendeu, para a comissão. Vai o CÓDIGO, e não o id
   * com o nome: quem diz a quem ele pertence é o banco, na gravação. Aceitar
   * id e nome do navegador deixaria creditar comissão a qualquer um.
   */
  vendedorCodigo: string
  /** Pix imediato: comprovante do pagamento já confirmado. */
  pixTxid?: string | null
  pixPagoEm?: Date | null
  /**
   * Liberação do gerente, quando a venda precisa de uma (cliente com boleto
   * vencido, desconto acima do teto). Vai o ID, e não um "autorizado: true": um
   * booleano vindo do navegador seria a autorização em si.
   */
  autorizacaoId?: string | null
}

/** O pedido completo: o que veio da tela mais o que só o servidor sabe. */
export type PedidoVenda = PedidoRecebido & {
  loja: string
  caixa: string
  operador: string
}

/** A devolução do fechamento já conferida: itens com preço, total e motivo. */
type DevolucaoDoFechamento = { itens: ItemGravado[]; total: number; motivo: string }

/** Espelha `type VendaItem` do schema: o item como fica gravado na venda. */
type ItemGravado = {
  produtoId: string
  codigo: string
  descricao: string
  unidade: string
  preco: number
  quantidade: number
  subtotal: number
}

export type ResultadoVenda =
  | { ok: true; numero: number; vendaId: string; total: number; troco: number }
  | { ok: false; erro: string }
  /**
   * Recusa que TEM saída: a venda não está errada, só precisa do gerente. Um
   * tipo à parte porque a tela reage de outro jeito — em vez de mostrar o erro
   * e parar, ela abre o pedido de autorização com a dívida na mão.
   */
  | {
      ok: false
      erro: string
      precisaAutorizacao: true
      motivos: string[]
      divida: { valor: number; parcelas: number; diasAtraso: number }
      descontoPercentual: number
    }

/** Um ObjectId malformado faria o Prisma lançar, virando 500 em vez de 400. */
const OBJECT_ID = /^[0-9a-fA-F]{24}$/

/** Só aceita o que o formato do payload garante; o resto é rejeitado. */
export function lerPedido(bruto: unknown): PedidoRecebido | null {
  if (typeof bruto !== "object" || bruto === null) return null
  const corpo = bruto as Record<string, unknown>

  if (!Array.isArray(corpo.itens)) return null

  const itens: ItemRecebido[] = []
  for (const item of corpo.itens) {
    if (typeof item !== "object" || item === null) return null
    const { produtoId, quantidade } = item as Record<string, unknown>
    if (typeof produtoId !== "string" || !OBJECT_ID.test(produtoId)) return null
    // Até três casas passa no formato; se o produto aceita fração, quem decide
    // é `precificar`, que tem o cadastro. Nada é arredondado em silêncio.
    if (typeof quantidade !== "number" || !quantidadeAceita(quantidade, true)) {
      return null
    }
    itens.push({ produtoId, quantidade })
  }

  const desconto = typeof corpo.desconto === "number" ? corpo.desconto : 0
  if (!Number.isFinite(desconto) || desconto < 0) return null

  const recebido =
    corpo.recebido === null || corpo.recebido === undefined
      ? null
      : typeof corpo.recebido === "number" && Number.isFinite(corpo.recebido)
        ? corpo.recebido
        : NaN
  if (recebido !== null && Number.isNaN(recebido)) return null

  /*
   * Formato só: forma em texto e valor em número. Se a forma pode dividir, e se
   * as linhas fecham o total, é a gravação que decide — ela é que sabe o total.
   */
  let pagamentos: PagamentoDaVenda[] | null = null
  if (Array.isArray(corpo.pagamentos)) {
    if (corpo.pagamentos.length > FORMAS_COMBINAVEIS.length) return null
    pagamentos = []
    for (const linha of corpo.pagamentos) {
      if (typeof linha !== "object" || linha === null) return null
      const { forma, valor } = linha as Record<string, unknown>
      if (typeof forma !== "string") return null
      if (typeof valor !== "number" || !Number.isFinite(valor)) return null
      pagamentos.push({ forma, valor })
    }
  } else if (corpo.pagamentos != null) {
    return null
  }

  const creditoUsado = typeof corpo.creditoUsado === "number" ? corpo.creditoUsado : 0
  if (!Number.isFinite(creditoUsado) || creditoUsado < 0) return null

  const autorizacaoId =
    typeof corpo.autorizacaoId === "string" && OBJECT_ID.test(corpo.autorizacaoId)
      ? corpo.autorizacaoId
      : null

  const clienteId =
    typeof corpo.clienteId === "string" && OBJECT_ID.test(corpo.clienteId)
      ? corpo.clienteId
      : null
  // Um clienteId presente mas malformado é recusado, não silenciosamente ignorado.
  if (corpo.clienteId != null && clienteId === null) return null

  /*
   * O CPF/CNPJ da nota é conferido AQUI, e não só na tela: um dígito errado
   * derruba a nota inteira na SEFAZ, e o erro apareceria depois da venda
   * fechada. Vazio é o caso comum e não é erro. Com cliente vinculado o documento
   * é o do cadastro, e o campo avulso nem aparece: o que sobrou nele é ignorado.
   */
  const documentoAvulso =
    !clienteId && typeof corpo.cpfNaNota === "string" ? limparDocumento(corpo.cpfNaNota) : ""
  if (documentoAvulso && !validarCpfCnpj(documentoAvulso)) return null
  const cpfNaNota = documentoAvulso || null

  return {
    itens,
    desconto,
    forma: typeof corpo.forma === "string" ? corpo.forma : "",
    pagamentos,
    recebido,
    creditoUsado,
    clienteId,
    cpfNaNota,
    modeloNota: corpo.modeloNota === "nfe" || corpo.modeloNota === "nfce" ? corpo.modeloNota : null,
    observacaoNota:
      typeof corpo.observacaoNota === "string"
        ? corpo.observacaoNota.trim().slice(0, OBSERVACAO_NOTA_MAXIMO) || null
        : null,
    pixPagador:
      typeof corpo.pixPagador === "string" ? corpo.pixPagador.trim().slice(0, 120) || null : null,
    devolucao: lerDevolucao(corpo.devolucao),
    condicao: typeof corpo.condicao === "string" ? corpo.condicao : null,
    // Aceito como texto e conferido contra o banco na gravação: aqui só se
    // garante o formato, não de quem é o código.
    vendedorCodigo:
      typeof corpo.vendedorCodigo === "string" ? corpo.vendedorCodigo.trim().slice(0, 10) : "",
    autorizacaoId,
  }
}

/** A devolução do fechamento, só no formato: as regras ficam com `validarVenda`. */
function lerDevolucao(bruto: unknown): PedidoRecebido["devolucao"] {
  if (typeof bruto !== "object" || bruto === null) return null
  const { itens, motivo } = bruto as Record<string, unknown>
  if (!Array.isArray(itens)) return null
  const lidos = itens.flatMap((i) => {
    const { produtoId, quantidade, preco } = (i ?? {}) as Record<string, unknown>
    return typeof produtoId === "string" &&
      typeof quantidade === "number" &&
      typeof preco === "number" &&
      Number.isFinite(quantidade) &&
      Number.isFinite(preco)
      ? [{ produtoId, quantidade, preco }]
      : []
  })
  if (lidos.length === 0) return null
  return { itens: lidos, motivo: typeof motivo === "string" ? motivo : "" }
}

export type Precificacao =
  | { ok: true; itens: ItemGravado[]; subtotal: number; total: number }
  | { ok: false; erro: string }

/**
 * Monta os itens com os preços do BANCO e calcula o total.
 *
 * O cliente só informa o que e quanto; preço e total nunca vêm dele. Extraído
 * para o fluxo do Pix usar o mesmo cálculo na criação da cobrança e na
 * confirmação — se fossem cálculos diferentes, dava para pagar um valor e
 * registrar outro.
 */
/** Fração só em produto marcado `vendeFracionado`; o erro nomeia quem não é. */
function fracaoIndevida(
  itensRecebidos: ItemRecebido[],
  porId: Map<string, { codigo: string; vendeFracionado: boolean }>
) {
  const codigos = itensRecebidos.flatMap((i) => {
    const produto = porId.get(i.produtoId)
    return produto && !quantidadeAceita(i.quantidade, produto.vendeFracionado) ? [produto.codigo] : []
  })
  return codigos.length > 0 ? `${QUANTIDADE_INTEIRA}: ${codigos.join(", ")}` : null
}

export async function precificar(
  itensRecebidos: ItemRecebido[],
  desconto: number
): Promise<Precificacao> {
  if (itensRecebidos.length === 0) return { ok: false, erro: "Venda sem itens" }

  const produtos = await db.produto.findMany({
    where: { id: { in: itensRecebidos.map((i) => i.produtoId) } },
  })
  const porId = new Map(produtos.map((p) => [p.id, p]))
  const fracao = fracaoIndevida(itensRecebidos, porId)
  if (fracao) return { ok: false, erro: fracao }

  const itens: ItemGravado[] = []
  for (const recebido of itensRecebidos) {
    const produto = porId.get(recebido.produtoId)
    if (!produto) return { ok: false, erro: "Produto não encontrado no catálogo" }

    // Mesma função do carrinho: a tela mostra o preço de combo quando a
    // quantidade alcança o degrau, e aqui ele é reaplicado sobre o preço do
    // banco. Recalcular com outra regra cobraria diferente do que foi mostrado.
    const { preco } = precoAplicado(produto, recebido.quantidade)

    itens.push({
      produtoId: produto.id,
      codigo: produto.codigo,
      descricao: produto.descricao,
      unidade: produto.unidade,
      preco,
      quantidade: recebido.quantidade,
      subtotal: arredondar(preco * recebido.quantidade),
    })
  }

  const subtotal = arredondar(itens.reduce((acc, item) => acc + item.subtotal, 0))
  if (desconto > subtotal) return { ok: false, erro: "Desconto maior que o subtotal" }

  return { ok: true, itens, subtotal, total: arredondar(subtotal - desconto) }
}

/**
 * Os mesmos itens, valorados pelo CUSTO — a nota que acompanha a mercadoria a
 * caminho de outra loja da rede.
 *
 * Não é venda, então não sai pelo preço de balcão: entre estabelecimentos não
 * há margem a realizar, e uma nota de transferência pelo preço de venda
 * declararia um lucro que não aconteceu. O custo vem da última compra conhecida
 * — nota conciliada, AF ou o histórico importado, o que for mais recente.
 *
 * Produto sem custo nenhum recusa a operação inteira, e não cai no preço de
 * venda calado: a nota é documento fiscal, e um valor inventado nela é pior que
 * não emitir. O erro nomeia os produtos, como o que falta NCM, porque a saída é
 * a mesma — ir ao cadastro e resolver.
 *
 * Não aceita desconto: desconto sobre custo em transferência não significa nada.
 */
export async function precificarAoCusto(
  itensRecebidos: ItemRecebido[]
): Promise<Precificacao> {
  if (itensRecebidos.length === 0) return { ok: false, erro: "Nada para transferir" }

  const produtos = await db.produto.findMany({
    where: { id: { in: itensRecebidos.map((i) => i.produtoId) } },
  })
  const porId = new Map(produtos.map((p) => [p.id, p]))
  const fracao = fracaoIndevida(itensRecebidos, porId)
  if (fracao) return { ok: false, erro: fracao }
  const custos = await ultimoCustoPorProduto(produtos.map((p) => p.id))

  const semCusto = produtos.filter((p) => !custos.has(p.id))
  if (semCusto.length > 0) {
    return {
      ok: false,
      erro:
        `Sem custo de compra: ${semCusto.map((p) => p.codigo).join(", ")} — ` +
        "a nota de transferência sai pelo custo, e ele nunca foi registrado",
    }
  }

  const itens: ItemGravado[] = []
  for (const recebido of itensRecebidos) {
    const produto = porId.get(recebido.produtoId)
    if (!produto) return { ok: false, erro: "Produto não encontrado no catálogo" }

    const preco = arredondar(custos.get(produto.id)!)
    itens.push({
      produtoId: produto.id,
      codigo: produto.codigo,
      descricao: produto.descricao,
      unidade: produto.unidade,
      preco,
      quantidade: recebido.quantidade,
      subtotal: arredondar(preco * recebido.quantidade),
    })
  }

  const subtotal = arredondar(itens.reduce((acc, item) => acc + item.subtotal, 0))
  return { ok: true, itens, subtotal, total: subtotal }
}

/**
 * Os preços vêm do banco, nunca do cliente: o payload só diz *o que* e *quanto*.
 * Assim um total adulterado no navegador não chega a ser gravado.
 */
/** O que `avaliarVenda` devolveria para quem não pode precisar de liberação. */
const SEM_MOTIVOS = {
  motivos: [] as never[],
  divida: { valor: 0, parcelas: 0, diasAtraso: 0 },
  descontoPercentual: 0,
}

type Recusa = Exclude<ResultadoVenda, { ok: true }>

/** A venda que passou por todas as regras, pronta para `gravar`. */
type VendaValidada = {
  ok: true
  total: number
  /** O que falta pagar depois do crédito abatido. */
  aPagar: number
  /**
   * O valor do QR: o `aPagar` inteiro na venda em Pix, só a linha do Pix na
   * mista, zero nas outras. Sai daqui, das linhas já conferidas, e não da tela.
   */
  pix: number
  troco: number
  argumentos: Parameters<typeof gravar>
}

export async function registrarVenda(recebidoDaTela: PedidoVenda): Promise<ResultadoVenda> {
  const validada = await validarVenda(recebidoDaTela)
  if (!validada.ok) return validada

  try {
    const gravada = await gravar(...validada.argumentos)

    // Venda que deixou produto abaixo de zero avisa o gerente. A transferência
    // entre lojas não baixa estoque aqui (já baixou no despacho), então não entra.
    const [pedido, itens] = validada.argumentos
    if (!ehTransferenciaEntreLojas(pedido.forma)) {
      await registrarAvisosDeNegativo({
        loja: pedido.loja,
        itens: itens.map((i) => ({ produtoId: i.produtoId, quantidade: i.quantidade })),
        origem: "venda",
        documento: `Venda #${gravada.numero}`,
        documentoId: gravada.vendaId,
        operador: pedido.operador,
      })
    }

    return {
      ok: true,
      ...gravada,
      total: validada.total,
      troco: validada.troco,
    }
  } catch (erro) {
    if (erro instanceof Error && erro.message.includes(SEQUENCIA_ESGOTADA)) {
      return { ok: false, erro: "Sequência de numeração fora de sincronia" }
    }
    throw erro
  }
}

/**
 * Passa a venda por TODAS as regras de `registrarVenda`, sem gravar nada.
 *
 * Existe para o Pix: lá a venda só é gravada depois de o dinheiro entrar, e
 * qualquer recusa nessa hora (cliente da rede, liberação que não cobre, crédito
 * que não existe, vendedor errado) vira dinheiro na conta sem venda. Conferindo
 * com as mesmas regras antes do QR, a recusa acontece com o cliente ainda sem
 * ter pago. `antesDoQr` dispensa só o que ainda não pode existir: o txid.
 */
export async function conferirVenda(
  pedido: PedidoVenda,
  opcoes: { antesDoQr?: boolean } = {}
): Promise<Recusa | { ok: true; total: number; aPagar: number; pix: number }> {
  const validada = await validarVenda(pedido, opcoes)
  if (!validada.ok) return validada
  return { ok: true, total: validada.total, aPagar: validada.aPagar, pix: validada.pix }
}

async function validarVenda(
  recebidoDaTela: PedidoVenda,
  { antesDoQr = false }: { antesDoQr?: boolean } = {}
): Promise<Recusa | VendaValidada> {
  let pedido = recebidoDaTela
  if (!FORMAS_PAGAMENTO.some((f) => f.id === pedido.forma)) {
    return { ok: false, erro: "Forma de pagamento inválida" }
  }
  if (!pedido.loja) return { ok: false, erro: "Venda sem loja" }

  // Sem o nome de quem pagou, o escritório não tem o que procurar no extrato —
  // na venda toda em Pix antecipado e na dividida com uma parte nele.
  const temAntecipado =
    pedido.forma === FORMA_PIX_ANTECIPADO ||
    (pedido.forma === FORMA_MISTA &&
      (pedido.pagamentos ?? []).some((p) => p.forma === FORMA_PIX_ANTECIPADO))
  if (temAntecipado && !pedido.pixPagador) {
    return { ok: false, erro: "Pix antecipado: informe quem fez o Pix" }
  }

  /**
   * Pix só existe com o txid que o Inter confirmou — e cada txid paga UMA venda.
   *
   * O caminho da tela passa sempre pela conferência no Inter, mas o payload da
   * venda comum aceitava "pix" como forma: quem o montasse no console gravava
   * uma venda recebida em dinheiro como Pix, e o valor sumia da conta da gaveta.
   * E um txid já pago, reapresentado numa segunda venda de mesmo total, passava
   * na conferência — o Inter diz que ele foi pago, e foi, uma vez.
   */
  const temPix =
    pedido.forma === "pix" ||
    (pedido.forma === FORMA_MISTA && (pedido.pagamentos ?? []).some((p) => p.forma === "pix"))
  if (temPix && !antesDoQr) {
    if (!pedido.pixTxid) {
      return { ok: false, erro: "Pix só fecha pela cobrança conferida no Inter" }
    }
    const jaUsado = await db.venda.findFirst({
      where: { pixTxid: pedido.pixTxid },
      select: { numero: true, loja: true },
    })
    if (jaUsado) {
      return {
        ok: false,
        erro: `Este Pix já pagou a venda #${jaUsado.numero} de ${jaUsado.loja}`,
      }
    }
  }

  /**
   * A saída para outra loja da rede, decidida AQUI e pelo CNPJ.
   *
   * A forma sozinha não podia mandar: quem montasse o payload escolheria
   * "transferência" para um cliente de verdade e a venda sumiria do
   * faturamento, do estoque e da comissão de uma vez. E o cliente sozinho
   * também não: sem exigir a forma, a mesma loja-cliente passaria como venda
   * comum pelo caminho antigo. Por isso as duas coisas têm que concordar, e a
   * verdade é o documento — CNPJ de loja da rede é loja da rede.
   */
  const cliente = pedido.clienteId
    ? await db.cliente.findUnique({ where: { id: pedido.clienteId } })
    : null
  if (pedido.clienteId && !cliente) return { ok: false, erro: "Cliente não encontrado" }

  const lojaCliente = await lojaPeloDocumento(cliente?.cpfCnpj)
  const paraARede = lojaCliente !== null

  if (pedido.forma === FORMA_TRANSFERENCIA && !paraARede) {
    return {
      ok: false,
      erro: "Transferência entre lojas exige o cadastro da loja de destino como cliente",
    }
  }
  if (paraARede && pedido.forma !== FORMA_TRANSFERENCIA) {
    return {
      ok: false,
      erro: `${lojaCliente.nome} é loja da rede — a saída sai como transferência, não como venda`,
    }
  }
  if (paraARede && lojaCliente.codigo === pedido.loja) {
    return { ok: false, erro: "Origem e destino são a mesma loja" }
  }

  // O custo, e não o preço de balcão: entre estabelecimentos não há margem a
  // realizar. O desconto não entra na conta por não significar nada aqui.
  const preco = paraARede
    ? await precificarAoCusto(pedido.itens)
    : await precificar(pedido.itens, pedido.desconto)
  if (!preco.ok) return { ok: false, erro: preco.erro }
  const { itens, subtotal } = preco

  /*
   * O acréscimo do prazo entra no total AQUI, antes de tudo que depende dele:
   * crédito abatido, parcelas e o próprio valor gravado. Calculado pela
   * condição do servidor, nunca pelo que a tela mostrou.
   */
  /*
   * Na venda dividida com boleto, a linha do boleto chega pelo preço à vista e
   * o acréscimo incide SÓ sobre ela (decisão do Marcio, 02/12/2026): quem paga
   * R$ 200 no dinheiro e R$ 800 em 30/60 não paga juro sobre os R$ 200.
   */
  const boletoNaDivisao =
    pedido.forma === FORMA_MISTA
      ? (pedido.pagamentos ?? []).find((p) => p.forma === "prazo") ?? null
      : null
  const temBoleto = pedido.forma === "prazo" || boletoNaDivisao !== null
  const baseDoPrazo = boletoNaDivisao ? arredondar(boletoNaDivisao.valor) : preco.total
  const condicaoDoPrazo = temBoleto ? condicaoPorId(pedido.condicao ?? "") : null
  const acrescimo = condicaoDoPrazo ? acrescimoDaCondicao(condicaoDoPrazo, baseDoPrazo) : 0
  const total = arredondar(preco.total + acrescimo)

  /*
   * Daqui para baixo a transferência segue sem desconto e sem valor recebido.
   * `precificarAoCusto` já ignorou o desconto no cálculo; sem zerá-lo aqui
   * também, a venda seria gravada com um desconto que não entrou em conta
   * nenhuma, e o documento diria `subtotal − desconto ≠ total`. O recebido cai
   * junto porque ninguém entregou dinheiro: a carga só mudou de prateleira.
   */
  if (paraARede) pedido = { ...pedido, desconto: 0, recebido: null }

  /**
   * O crédito abatido, conferido contra o LIVRO — nunca contra o que a tela diz.
   *
   * Não é desconto: a mercadoria saiu pelo preço cheio e o faturamento continua
   * `total`. O que muda é quanto entra na gaveta, que passa a ser
   * `total − creditoUsado`. É por isso que o valor recebido em dinheiro é
   * comparado com `aPagar`, e não com o total.
   *
   * Transferência entre lojas não abate crédito: a loja da rede não tem conta a
   * favor, e a nota sai pelo custo — não há o que pagar.
   */
  const creditoPedido = paraARede ? 0 : arredondar(pedido.creditoUsado)
  let creditoUsado = 0

  /*
   * A devolução trazida no fechamento abate primeiro, e o crédito que o
   * cliente já tinha cobre o que sobrar. Com cadastro, o excesso da devolução
   * sobre a compra fica como saldo dele; sem cadastro não há onde guardar, e a
   * devolução maior que a venda vai pela tela de devolução (sai em dinheiro).
   */
  let devolucao: DevolucaoDoFechamento | null = null
  if (pedido.devolucao) {
    if (paraARede) {
      return { ok: false, erro: "Transferência entre lojas não recebe devolução" }
    }
    const motivo = pedido.devolucao.motivo.trim()
    if (!motivo) return { ok: false, erro: "Diga por que a mercadoria da devolução voltou" }
    const precificada = await precificarDevolucaoSemVenda(pedido.devolucao.itens)
    if (!precificada.ok) return { ok: false, erro: `Devolução: ${precificada.erro}` }
    if (!cliente && precificada.total > total) {
      return {
        ok: false,
        erro:
          `A devolução (${moeda(precificada.total)}) passa da venda (${moeda(total)}) — ` +
          "vincule o cliente (F6) para a diferença virar crédito",
      }
    }
    devolucao = { itens: precificada.itens, total: precificada.total, motivo }
    creditoUsado = arredondar(Math.min(precificada.total, total))
  }

  if (creditoPedido > 0) {
    if (!cliente) {
      return { ok: false, erro: "Crédito é do cliente — vincule o cadastro (F6) para usar" }
    }
    const saldo = await saldoDeCredito(cliente.id)
    if (creditoPedido > saldo) {
      return {
        ok: false,
        erro:
          saldo <= 0
            ? `${cliente.nome} não tem crédito a favor`
            : `${cliente.nome} tem ${moeda(saldo)} de crédito — não dá para abater ${moeda(creditoPedido)}`,
      }
    }
    if (arredondar(creditoUsado + creditoPedido) > total) {
      return {
        ok: false,
        erro: creditoUsado > 0
          ? `Com a devolução, o crédito abatido não pode passar de ${moeda(arredondar(total - creditoUsado))}`
          : `O crédito abatido não pode passar do total da venda (${moeda(total)})`,
      }
    }
    creditoUsado = arredondar(creditoUsado + creditoPedido)
  }

  const aPagar = arredondar(total - creditoUsado)

  /*
   * O pagamento dividido fecha contra o `aPagar` daqui, não contra o da tela.
   * Na venda de uma forma só, `pagamentos` não vale nada e não é gravado: a
   * linha única é o próprio `aPagar`, e guardá-la seria um campo a mais para
   * discordar da forma.
   */
  if (pedido.forma === FORMA_MISTA) {
    if (boletoNaDivisao && (pedido.pagamentos ?? []).some((p) => p.forma === "pix")) {
      return { ok: false, erro: "Boleto não combina com Pix por QR — use Pix antecipado, ou separe a venda" }
    }
    // O acréscimo entra na linha do boleto, que passa a ser o que ele cobra.
    const linhas = (pedido.pagamentos ?? []).map((p) =>
      p.forma === "prazo" ? { ...p, valor: arredondar(p.valor + acrescimo) } : p
    )
    const conferido = conferirPagamentos(linhas, aPagar)
    if (!conferido.ok) return conferido
    pedido = { ...pedido, pagamentos: conferido.pagamentos }
  } else {
    pedido = { ...pedido, pagamentos: null }
  }

  /*
   * A parte que passa pela gaveta. Na venda mista é só a linha em dinheiro: o
   * troco sai do que o cliente entregou para ela, e não do total — quem paga
   * R$ 40 de R$ 100 no dinheiro e entrega uma nota de 50 leva R$ 10.
   */
  const emDinheiro =
    pedido.forma === "dinheiro"
      ? aPagar
      : pedido.pagamentos?.find((p) => p.forma === "dinheiro")?.valor ?? null

  if (emDinheiro !== null) {
    // Sem valor recebido a venda fecha no exato, sem troco: informar o que o
    // cliente entregou é opcional. Informado, não pode ser menos que o devido.
    if (pedido.recebido !== null && pedido.recebido < emDinheiro) {
      return {
        ok: false,
        erro:
          pedido.forma === FORMA_MISTA
            ? `Valor recebido menor que a parte em dinheiro (${moeda(emDinheiro)})`
            : "Valor recebido menor que o total",
      }
    }
  } else if (pedido.forma === FORMA_MISTA) {
    // Sem dinheiro na divisão não há o que receber nem troco a dar.
    pedido = { ...pedido, recebido: null }
  }

  /**
   * O vendedor é resolvido AQUI, pelo código, como toda regra deste arquivo:
   * a tela é do outro lado da rede. Sem isto, comissão seria um campo de texto
   * que o navegador escolhe.
   */
  const vendedor = paraARede
    ? null
    : await vendedorPorCodigo(pedido.vendedorCodigo ?? "", pedido.loja)
  if (!paraARede && !vendedor) {
    return {
      ok: false,
      erro: pedido.vendedorCodigo
        ? `Nenhum vendedor com o código ${pedido.vendedorCodigo} nesta loja`
        : "Informe o código do vendedor",
    }
  }

  /**
   * Caixa aberto é condição para gravar venda — cobrada AQUI, não só na tela.
   *
   * A trava vivia apenas no carregamento da tela do caixa, e isso deixava dois
   * furos: quem já estava com a aba aberta continuava vendendo depois de o caixa
   * ser fechado ou a abertura cancelada, e qualquer requisição montada fora da
   * tela passava direto. Foi assim que uma venda entrou dois minutos depois de a
   * abertura ter sido cancelada.
   *
   * É o mesmo princípio das outras regras deste arquivo: a guarda mora onde a
   * gravação acontece, porque a tela é do outro lado da rede.
   */
  if (!(await caixaAberto(pedido.loja, diaDeHoje()))) {
    return {
      ok: false,
      erro: `O caixa de ${pedido.loja} não foi aberto hoje — lance o troco da gaveta antes de vender`,
    }
  }

  /*
   * Falta de estoque NÃO recusa a venda (decisão do Marcio, 14/10/2026): a
   * mercadoria chega quando o gerente não está para dar entrada, e a loja não
   * pode parar. O saldo fica negativo e o gerente é avisado depois da gravação
   * (`registrarAvisosDeNegativo`), para lançar a entrada que faltou.
   */

  /**
   * A trava do gerente, cobrada AQUI.
   *
   * Aqui e não na tela porque a tela é do outro lado da rede: o payload da venda
   * é montado no navegador, e uma trava que só existisse lá seria contornada por
   * qualquer um que abrisse o console. Este é o único ponto por onde toda venda
   * passa — balcão, Pix e prazo —, então é onde a regra vale para as três.
   */
  /*
   * A liberação do gerente é sobre dívida do cliente e teto de desconto. A rede
   * não deve a si mesma e não há desconto numa nota ao custo — avaliar aqui
   * mandaria buscar o gerente para autorizar uma coisa que não existe.
   */
  const avaliacao = paraARede
    ? SEM_MOTIVOS
    : await avaliarVenda({
        clienteId: pedido.clienteId,
        subtotal,
        desconto: pedido.desconto,
        // A parte em boleto é crédito como a venda a prazo: a trava de quem
        // está devendo vale para ela também.
        forma: temBoleto ? "prazo" : pedido.forma,
      })

  if (avaliacao.motivos.length > 0) {
    if (!pedido.autorizacaoId) {
      return {
        ok: false,
        erro: "Esta venda precisa da liberação do gerente",
        precisaAutorizacao: true,
        motivos: avaliacao.motivos,
        divida: {
          valor: avaliacao.divida.valor,
          parcelas: avaliacao.divida.parcelas,
          diasAtraso: avaliacao.divida.diasAtraso,
        },
        descontoPercentual: avaliacao.descontoPercentual,
      }
    }

    const conferida = await conferirAutorizacao({
      id: pedido.autorizacaoId,
      loja: pedido.loja,
      clienteId: pedido.clienteId,
      subtotal,
      desconto: pedido.desconto,
      motivos: avaliacao.motivos,
    })
    if (!conferida.ok) return { ok: false, erro: conferida.erro }
  }

  // Autorização que sobrou de um carrinho que deixou de precisar dela não é
  // consumida: seria queimar a liberação do gerente por engano.
  const autorizacaoAUsar = avaliacao.motivos.length > 0 ? pedido.autorizacaoId ?? null : null

  // A prazo vira boleto, e o boleto do Inter exige pagador com endereço e um
  // valor nominal mínimo. Recusar aqui evita gravar venda que não pode ser cobrada.
  // O cliente em si já veio buscado lá em cima, onde se decidiu se é da rede.
  let vencimento: Date | null = null
  let condicaoId: string | null = null

  if (temBoleto) {
    if (!cliente) {
      return {
        ok: false,
        erro: boletoNaDivisao
          ? "Parte em boleto exige cliente (F6 para vincular)"
          : "Venda a prazo exige cliente (F6 para vincular)",
      }
    }

    const condicao = condicaoDoPrazo
    if (!condicao) return { ok: false, erro: "Escolha a condição de pagamento" }
    if (!condicao.ativa) {
      return { ok: false, erro: `${condicao.rotulo} não é mais praticado — escolha outra condição` }
    }

    // O mínimo do Inter vale por boleto, então o que decide é a menor parcela,
    // não o total: R$ 6,00 em 3× daria três boletos de R$ 2,00, todos recusados.
    // O que vai para o boleto: a venda toda, ou só a linha dele na dividida.
    const noBoleto = boletoNaDivisao ? arredondar(baseDoPrazo + acrescimo) : total
    if (!condicaoCabeNoTotal(condicao, baseDoPrazo)) {
      const menor = Math.min(...dividirParcelas(noBoleto, condicao.dias.length))
      return {
        ok: false,
        erro: `${condicao.rotulo} daria parcela de ${moeda(menor)} — o boleto exige no mínimo ${moeda(VALOR_MINIMO_BOLETO)}`,
      }
    }

    condicaoId = condicao.id
    vencimento = parcelasDaCondicao(condicao, noBoleto)[0].vencimento
  }

  /*
   * Pix na entrega: a cobrança com vencimento exige devedor com CPF ou CNPJ
   * válido, e não existe Pix de zero — com o crédito cobrindo tudo, é outra
   * forma. Recusar aqui evita gravar venda cujo QR não pode ser gerado.
   */
  if (pedido.forma === FORMA_PIX_ENTREGA) {
    if (!cliente) {
      return { ok: false, erro: "Pix na entrega exige cliente (F6 para vincular)" }
    }
    const documento = (cliente.cpfCnpj ?? "").replace(/\D/g, "")
    if (documento.length !== 11 && documento.length !== 14) {
      return { ok: false, erro: `${cliente.nome} está sem CPF/CNPJ no cadastro — o Pix na entrega precisa dele` }
    }
    if (aPagar <= 0) {
      return { ok: false, erro: "O crédito cobre a venda toda — não há o que cobrar na entrega" }
    }
    const dia = new Date()
    dia.setDate(dia.getDate() + DIAS_PIX_ENTREGA)
    dia.setHours(12, 0, 0, 0)
    vencimento = dia
  }

  // Sobre o que falta pagar, não sobre o total: com R$ 37 de crédito numa venda
  // de R$ 50, quem entrega R$ 20 leva R$ 7 de troco, não teria troco nenhum.
  const troco =
    pedido.recebido === null ? 0 : arredondar(Math.max(0, pedido.recebido - (emDinheiro ?? aPagar)))

  const pix =
    pedido.forma === "pix"
      ? aPagar
      : (pedido.pagamentos?.find((p) => p.forma === "pix")?.valor ?? 0)

  return {
    ok: true,
    total,
    aPagar,
    pix,
    troco,
    argumentos: [
      pedido, itens, subtotal, total, troco, cliente, vencimento, condicaoId, autorizacaoAUsar,
      vendedor, creditoUsado, acrescimo, devolucao,
    ],
  }
}

/**
 * As linhas da venda mista: formas que podem dividir, cada uma uma vez, cada
 * uma com valor, somando o que falta pagar.
 *
 * Uma linha só é recusada de propósito: venda de uma forma vai como aquela
 * forma, senão o "misto" passaria a significar duas coisas.
 */
function conferirPagamentos(
  linhas: PagamentoDaVenda[],
  aPagar: number
): { ok: true; pagamentos: PagamentoDaVenda[] } | { ok: false; erro: string } {
  if (linhas.length < 2) {
    return { ok: false, erro: "Pagamento dividido precisa de pelo menos duas formas" }
  }
  const vistas = new Set<string>()
  const pagamentos: PagamentoDaVenda[] = []
  for (const linha of linhas) {
    if (!formaCombinavel(linha.forma)) {
      const rotulo = FORMAS_PAGAMENTO.find((f) => f.id === linha.forma)?.rotulo ?? linha.forma
      return { ok: false, erro: `${rotulo} não entra em pagamento dividido` }
    }
    if (vistas.has(linha.forma)) {
      return { ok: false, erro: "Cada forma entra uma vez só no pagamento dividido" }
    }
    vistas.add(linha.forma)
    const valor = arredondar(linha.valor)
    if (valor <= 0) return { ok: false, erro: "Toda forma do pagamento dividido precisa de valor" }
    pagamentos.push({ forma: linha.forma, valor })
  }
  const soma = arredondar(pagamentos.reduce((a, p) => a + p.valor, 0))
  if (Math.abs(soma - aPagar) > 0.005) {
    return {
      ok: false,
      erro: `As formas somam ${moeda(soma)}, mas a venda é de ${moeda(aPagar)}`,
    }
  }
  return { ok: true, pagamentos }
}

const SEQUENCIA_ESGOTADA = "sequencia-de-venda-esgotada"

/**
 * Só a colisão do `numero` justifica tentar de novo. Antes isto aceitava qualquer
 * P2002, então uma violação em outro índice único era reprocessada 25 vezes —
 * queimando 25 números de venda e mascarando a causa real com uma mensagem de
 * "sequência fora de sincronia".
 */
function ehColisaoDeNumero(erro: unknown) {
  if (typeof erro !== "object" || erro === null) return false
  const falha = erro as { code?: string; meta?: { target?: unknown } }
  if (falha.code !== "P2002") return false

  const alvo = falha.meta?.target
  const texto = Array.isArray(alvo) ? alvo.join(",") : String(alvo ?? "")
  return texto.includes("numero")
}

/**
 * Se o contador ficar atrás das vendas existentes (restore de backup, ajuste
 * manual), o `numero` colide no índice único. Em vez de derrubar o caixa com um
 * 500 a cada venda, tentamos de novo até a sequência passar das vendas gravadas.
 */
async function gravar(
  pedido: PedidoVenda,
  itens: ItemGravado[],
  subtotal: number,
  total: number,
  troco: number,
  cliente: { id: string; nome: string; cpfCnpj: string } | null,
  vencimento: Date | null,
  condicao: string | null,
  autorizacaoId: string | null,
  /** Null na transferência entre lojas: não há comissão a creditar. */
  vendedor: VendedorDoBalcao | null,
  creditoUsado: number,
  /** O acréscimo do prazo, já somado em `total`. */
  acrescimo: number,
  devolucao: DevolucaoDoFechamento | null
): Promise<{ numero: number; vendaId: string }> {
  // O número da devolução sai uma vez só, fora das tentativas: cada colisão do
  // número da VENDA tenta de novo, e queimaria um número de devolução por vez.
  const numeroDevolucao = devolucao
    ? (
        await db.contador.upsert({
          where: { nome: `devolucao:${pedido.loja}` },
          update: { valor: { increment: 1 } },
          create: { nome: `devolucao:${pedido.loja}`, valor: 1 },
        })
      ).valor
    : null

  for (let tentativa = 0; tentativa < 25; tentativa++) {
    // O $inc fica FORA da transação de propósito: dentro dela, o rollback de uma
    // colisão devolveria o contador e a tentativa seguinte repetiria o mesmo
    // número para sempre. O custo é um número queimado quando a gravação falha.
    // Um contador por loja: "venda:QI". Com um contador global, as quatro lojas
    // disputariam a mesma sequência e o número deixaria de significar algo para
    // quem confere o caixa de uma loja.
    const contador = await db.contador.upsert({
      where: { nome: `venda:${pedido.loja}` },
      update: { valor: { increment: 1 } },
      create: { nome: `venda:${pedido.loja}`, valor: 1 },
    })

    try {
      return await gravarUmaVez(
        contador.valor, pedido, itens, subtotal, total, troco, cliente, vencimento, condicao,
        autorizacaoId, vendedor, creditoUsado, acrescimo,
        devolucao && numeroDevolucao !== null ? { ...devolucao, numero: numeroDevolucao } : null
      )
    } catch (erro) {
      if (!ehColisaoDeNumero(erro)) throw erro
    }
  }
  throw new Error(SEQUENCIA_ESGOTADA)
}

async function gravarUmaVez(
  numero: number,
  pedido: PedidoVenda,
  itens: ItemGravado[],
  subtotal: number,
  total: number,
  troco: number,
  cliente: { id: string; nome: string; cpfCnpj: string } | null,
  vencimento: Date | null,
  condicao: string | null,
  autorizacaoId: string | null,
  /** Null na transferência entre lojas: não há comissão a creditar. */
  vendedor: VendedorDoBalcao | null,
  creditoUsado: number,
  /** O acréscimo do prazo, já somado em `total`. */
  acrescimo: number,
  devolucao: (DevolucaoDoFechamento & { numero: number }) | null
): Promise<{ numero: number; vendaId: string }> {
  // A venda e as baixas de estoque caem juntas ou não caem: uma venda gravada
  // sem seus movimentos deixaria o saldo derivado errado para sempre.
  return db.$transaction(async (tx) => {
    const venda = await tx.venda.create({
      data: {
        numero,
        loja: pedido.loja,
        caixa: pedido.caixa,
        operador: pedido.operador,
        vendedorId: vendedor?.id ?? null,
        vendedorNome: vendedor?.nome ?? null,
        itens,
        subtotal,
        desconto: pedido.desconto,
        acrescimo: acrescimo || null,
        total,
        forma: pedido.forma,
        pagamentos: pedido.pagamentos ?? [],
        creditoUsado,
        recebido: pedido.recebido,
        troco: pedido.recebido === null ? null : troco,
        clienteId: cliente?.id ?? null,
        clienteNome: cliente?.nome ?? null,
        clienteCpfCnpj: cliente?.cpfCnpj ?? null,
        cpfNaNota: pedido.cpfNaNota,
        modeloNota: pedido.modeloNota ?? null,
        observacaoNota: pedido.observacaoNota ?? null,
        vencimento,
        condicao,
        pixTxid: pedido.pixTxid ?? null,
        pixPagoEm: pedido.pixPagoEm ?? null,
        pixPagador: valorDoPixAntecipado({ forma: pedido.forma, total, creditoUsado, pagamentos: pedido.pagamentos })
          ? (pedido.pixPagador ?? null)
          : null,
      },
    })

    /*
     * A transferência entre lojas NÃO baixa estoque, e é o ponto inteiro dela.
     *
     * A mercadoria já saiu da prateleira quando a carga foi despachada, pelo
     * `transferencia_saida` do documento de transferência. Baixar de novo aqui
     * tiraria duas vezes o que saiu uma, e o saldo — que é a soma do livro —
     * ficaria errado para sempre, sem nada apontando por quê.
     *
     * A leitura vale ao contrário também: se um dia a nota passar a nascer da
     * própria transferência, é esta linha que sai, não a outra.
     */
    if (!ehTransferenciaEntreLojas(pedido.forma)) {
      await tx.movimentoEstoque.createMany({
        data: movimentosDeVenda(
          itens.map((item) => ({ produtoId: item.produtoId, quantidade: item.quantidade })),
          venda,
          pedido.operador
        ),
      })
    }

    /*
     * A devolução entra antes do uso do crédito: com cliente, é ela que põe no
     * livro o saldo que a linha de baixo consome.
     */
    if (devolucao) {
      const gravada = await gravarDevolucaoNaVenda(tx, {
        numero: devolucao.numero,
        loja: pedido.loja,
        cliente,
        itens: devolucao.itens,
        total: devolucao.total,
        motivo: devolucao.motivo,
        operador: pedido.operador,
        venda: { id: venda.id, numero: venda.numero },
      })
      await tx.venda.update({
        where: { id: venda.id },
        data: { devolucaoId: gravada.id, devolucaoNumero: gravada.numero },
      })
    }

    /*
     * O consumo do crédito cai com a venda, ou não cai. Fora da transação, uma
     * falha depois de gastar deixaria o saldo do cliente menor sem venda que o
     * explicasse — dinheiro dele que some sem contrapartida.
     */
    if (creditoUsado > 0 && cliente) {
      await gastarCredito(tx, {
        clienteId: cliente.id,
        loja: pedido.loja,
        valor: creditoUsado,
        vendaId: venda.id,
        vendaNumero: venda.numero,
        operador: pedido.operador,
      })
    }

    // Dentro da MESMA transação da venda: fora dela, uma falha na gravação
    // deixaria a autorização queimada sem venda nenhuma — e, pior, a ordem
    // inversa deixaria a venda gravada com a liberação ainda "aprovada", pronta
    // para fechar uma segunda venda com a mesma permissão.
    if (autorizacaoId) {
      await marcarAutorizacaoUsada(tx, autorizacaoId, {
        id: venda.id,
        numero: venda.numero,
      })
    }

    return { numero: venda.numero, vendaId: venda.id }
  })
}

/**
 * Venda cancelada não conta em faturamento nenhum.
 *
 * O OR existe porque no Mongo o campo de uma venda nunca cancelada está AUSENTE
 * do documento, e ausente não casa com `null` no Prisma. Sem isto o filtro
 * devolvia zero vendas.
 */
export const NAO_CANCELADA: Prisma.VendaWhereInput = {
  OR: [{ canceladaEm: null }, { canceladaEm: { isSet: false } }],
}

/**
 * A saída para outra loja da rede não é faturamento.
 *
 * Anda junto de `NAO_CANCELADA` em toda soma pela mesma razão: são documentos
 * que existem no livro e não contam como venda. A diferença é que a cancelada
 * não conta porque o dinheiro voltou, e esta porque nunca houve dinheiro — a
 * mercadoria só mudou de prateleira, e a nota foi acompanhá-la.
 *
 * Filtra pela FORMA, e não por um campo próprio na venda, porque a forma só
 * chega a valer "transferência" depois de o servidor conferir que o cliente é
 * mesmo uma loja da rede, pelo CNPJ. Dois campos dizendo a mesma coisa é um
 * campo a mais para discordar.
 */
export const NAO_E_TRANSFERENCIA: Prisma.VendaWhereInput = {
  forma: { not: FORMA_TRANSFERENCIA },
}

/** Venda de verdade: nem cancelada, nem saída para a própria rede. */
export const VENDA_QUE_CONTA: Prisma.VendaWhereInput = {
  AND: [NAO_CANCELADA, NAO_E_TRANSFERENCIA],
}

export const VENDAS_POR_PAGINA = 50

/** "pixNaoConferido": o Pix antecipado válido que o escritório ainda não achou no extrato. */
export type SituacaoFiltrada = "todas" | "validas" | "canceladas" | "canceladasComNota" | "pixNaoConferido"

export type FiltroDeNota = "" | "sem" | "com"

/** Os status que contam como "esta venda tem documento fiscal". */
const NOTA_VALE: string[] = ["autorizado", "processando_autorizacao"]

/**
 * O filtro da consulta de vendas, do jeito que a tela o mostra.
 *
 * Guarda texto, não `Date` nem `number`: é o mesmo objeto que volta para
 * preencher o formulário, e converter duas vezes (para consultar e de volta para
 * exibir) é onde nasce a divergência entre o que a tela diz filtrar e o que
 * filtrou de fato.
 */
export type FiltroVendas = {
  /** Lojas efetivamente consultadas — sempre um subconjunto das permitidas. */
  lojas: string[]
  /** O que o seletor mostra: um código de loja ou "todas". */
  loja: string
  /** Dias inclusivos, no formato YYYY-MM-DD do `<input type="date">`. */
  de: string
  ate: string
  numero: string
  cliente: string
  forma: string
  /** Id do vendedor; vazio é "todos". */
  vendedor: string
  /**
   * Total exato da venda, como se digita ("127,50"). Serve para ACHAR uma venda
   * de que só se lembra o valor — por isso é igualdade ao centavo, e não faixa:
   * uma faixa devolveria dezenas de vendas parecidas e não responderia nada.
   */
  valor: string
  /**
   * "sem" = vendas que não têm nota válida; "com" = as que têm; vazio = todas.
   *
   * "Válida" é autorizada ou ainda processando. Nota RECUSADA conta como sem
   * nota, e é o ponto do filtro: a venda saiu, a SEFAZ negou, e o documento
   * continua faltando — esconder essas atrás de "tem nota" deixaria de fora
   * justamente as que precisam de alguém.
   */
  nota: FiltroDeNota
  situacao: SituacaoFiltrada
  pagina: number
}

const DIA = /^\d{4}-\d{2}-\d{2}$/

/**
 * Lê o filtro da URL, recusando o que não é do usuário.
 *
 * `lojas` sai daqui já cruzado com as permitidas: é este cruzamento, e não o
 * seletor da tela, que impede alguém de ver o faturamento de uma loja onde não
 * opera trocando `?loja=` na barra de endereço.
 */
export function lerFiltroVendas(url: URL, lojasPermitidas: string[]): FiltroVendas {
  const params = url.searchParams
  const texto = (nome: string) => (params.get(nome) ?? "").trim()

  const temDe = DIA.test(texto("de"))
  const temAte = DIA.test(texto("ate"))

  // Com uma ponta só, o período é aquele dia: quem digita uma data quer um dia.
  // Sem nenhuma, os últimos sete — a tela abre respondendo "o que andou
  // vendendo", e um padrão de um dia devolveria tela vazia toda manhã.
  const de = temDe ? texto("de") : temAte ? texto("ate") : diaAtras(6)
  const ateBruto = temAte ? texto("ate") : temDe ? texto("de") : diaDeHoje()
  // Datas invertidas viriam de digitação, não de má-fé: vale mais devolver o
  // período que a pessoa quis do que uma lista vazia sem explicação.
  const [inicio, fim] = ateBruto < de ? [ateBruto, de] : [de, ateBruto]

  const loja = lojasPermitidas.includes(texto("loja")) ? texto("loja") : "todas"
  const situacao = texto("situacao")

  return {
    lojas: loja === "todas" ? lojasPermitidas : [loja],
    loja,
    de: inicio,
    ate: fim,
    numero: texto("numero").replace(/\D/g, "").slice(0, 9),
    cliente: texto("cliente").slice(0, 60),
    forma: FORMAS_PAGAMENTO.some((f) => f.id === texto("forma")) ? texto("forma") : "",
    // ObjectId malformado faria o Prisma lançar; aqui vira "todos".
    vendedor: OBJECT_ID.test(texto("vendedor")) ? texto("vendedor") : "",
    valor: texto("valor").slice(0, 15),
    nota: texto("nota") === "sem" || texto("nota") === "com" ? (texto("nota") as FiltroDeNota) : "",
    situacao:
      situacao === "validas" ||
      situacao === "canceladas" ||
      situacao === "canceladasComNota" ||
      situacao === "pixNaoConferido"
        ? situacao
        : "todas",
    pagina: Math.max(1, Math.trunc(Number(params.get("pagina"))) || 1),
  }
}

/**
 * O faturamento de cada vendedor no conjunto já filtrado.
 *
 * Do maior para o menor: a pergunta é "quem vendeu quanto", e ela se responde
 * de cima para baixo. As vendas anteriores ao campo caem num "sem vendedor"
 * explícito — escondê-las faria a soma das linhas não bater com o total.
 */
function agruparPorVendedor(
  vendas: { vendedorId: string | null; vendedorNome: string | null; total: number }[]
) {
  const mapa = new Map<string, { vendedorId: string | null; nome: string; vendas: number; faturamento: number }>()

  for (const venda of vendas) {
    const chave = venda.vendedorId ?? ""
    const atual = mapa.get(chave) ?? {
      vendedorId: venda.vendedorId,
      nome: venda.vendedorNome ?? "sem vendedor",
      vendas: 0,
      faturamento: 0,
    }
    atual.vendas += 1
    atual.faturamento += venda.total
    mapa.set(chave, atual)
  }

  return [...mapa.values()]
    .map((linha) => ({ ...linha, faturamento: arredondar(linha.faturamento) }))
    .sort((a, b) => b.faturamento - a.faturamento)
}

/**
 * O escritório achou o Pix antecipado no extrato e marca a venda como conferida.
 *
 * Só marca, nunca desmarca: quem conferiu e quando é o rastro que importa se
 * o dinheiro sumir depois. Venda de outra forma ou já conferida é recusada.
 */
export async function conferirPixAntecipado(
  vendaId: string,
  { por, lojasPermitidas }: { por: string; lojasPermitidas: string[] }
): Promise<{ ok: true } | { ok: false; erro: string }> {
  if (!OBJECT_ID.test(vendaId)) return { ok: false, erro: "Venda inválida" }
  const venda = await db.venda.findUnique({
    where: { id: vendaId },
    select: {
      forma: true,
      total: true,
      creditoUsado: true,
      pagamentos: true,
      loja: true,
      pixConferidoEm: true,
      canceladaEm: true,
    },
  })
  if (!venda) return { ok: false, erro: "Venda não encontrada" }
  if (!lojasPermitidas.includes(venda.loja)) return { ok: false, erro: `Venda da loja ${venda.loja}` }
  if (!valorDoPixAntecipado(venda)) return { ok: false, erro: "Esta venda não tem Pix antecipado" }
  if (venda.pixConferidoEm) return { ok: false, erro: "Este Pix já foi conferido" }

  await db.venda.update({
    where: { id: vendaId },
    data: { pixConferidoEm: new Date(), pixConferidoPor: por },
  })
  return { ok: true }
}

export type VendaConsultada = Awaited<
  ReturnType<typeof consultarVendas>
>["vendas"][number]

/**
 * As vendas que casam com o filtro, uma página de cada vez.
 *
 * O resumo é do filtro INTEIRO, não da página: quem confere o dia quer o total
 * do dia, e um rodapé que só somasse as 50 primeiras seria pior que nenhum.
 */
export async function consultarVendas(filtro: FiltroVendas) {
  // Separado do período de propósito: é este conjunto que responde "existe em
  // algum lugar?" quando a busca não acha nada no período pedido.
  const conteudo: Prisma.VendaWhereInput[] = [{ loja: { in: filtro.lojas } }]

  if (filtro.numero) conteudo.push({ numero: Number(filtro.numero) })
  /*
   * A venda mista aparece em cada forma que a compôs: quem procura "as em
   * dinheiro" para conferir a gaveta precisa dela, que também passou por lá.
   */
  if (filtro.forma) {
    conteudo.push({
      OR: [{ forma: filtro.forma }, { pagamentos: { some: { forma: filtro.forma } } }],
    })
  }
  if (filtro.vendedor) conteudo.push({ vendedorId: filtro.vendedor })

  if (filtro.valor) {
    // Comparar float com igualdade erraria por arredondamento; a janela de meio
    // centavo pega o valor gravado sem alargar a busca para vendas vizinhas.
    const alvo = interpretarValor(filtro.valor)
    if (alvo !== null) {
      conteudo.push({ total: { gte: alvo - 0.005, lte: alvo + 0.005 } })
    }
  }

  if (filtro.cliente) {
    // Nome ou documento, no mesmo campo: quem procura "Maria" e quem procura
    // "123.456" está fazendo a mesma pergunta, e são dois campos a menos na barra.
    const digitos = filtro.cliente.replace(/\D/g, "")
    conteudo.push({
      OR: [
        { clienteNome: { contains: filtro.cliente, mode: "insensitive" } },
        ...(digitos.length >= 3 ? [{ clienteCpfCnpj: { contains: digitos } }] : []),
      ],
    })
  }

  /*
   * "Tem nota?" é uma pergunta de OUTRA coleção, e o Mongo não junta as duas
   * numa consulta só. A volta é buscar de quem HÁ nota válida e usar a lista
   * como filtro — para incluir ou para excluir, conforme o que se pediu.
   *
   * Sem recorte de data de propósito: a nota pode ter sido emitida meses depois
   * da venda, que é exatamente o caso que este filtro existe para achar. O
   * recorte é por LOJA, que é o que limita o tamanho da lista.
   */
  if (filtro.nota) {
    const comNota = await db.notaFiscalEmitida.findMany({
      where: { loja: { in: filtro.lojas }, status: { in: NOTA_VALE }, vendaId: { not: null } },
      select: { vendaId: true },
    })
    const ids = [...new Set(comNota.map((n) => n.vendaId!))]
    conteudo.push(filtro.nota === "com" ? { id: { in: ids } } : { id: { notIn: ids } })
  }

  if (filtro.situacao === "validas") conteudo.push(NAO_CANCELADA)
  if (filtro.situacao === "canceladas") conteudo.push({ NOT: NAO_CANCELADA })
  // Campo ausente não é null no Mongo: "preenchido" é estar presente e não ser null.
  if (filtro.situacao === "canceladasComNota") {
    conteudo.push({ notaMantidaNoCancelamento: { isSet: true } }, { NOT: { notaMantidaNoCancelamento: null } })
  }
  if (filtro.situacao === "pixNaoConferido") {
    conteudo.push(NAO_CANCELADA, {
      OR: [{ forma: FORMA_PIX_ANTECIPADO }, { pagamentos: { some: { forma: FORMA_PIX_ANTECIPADO } } }],
    }, {
      // Campo ausente não é null no Mongo: as duas formas de "sem conferência".
      OR: [{ pixConferidoEm: null }, { pixConferidoEm: { isSet: false } }],
    })
  }

  const condicoes: Prisma.VendaWhereInput[] = [
    { criadaEm: { gte: inicioDoDia(filtro.de), lt: depoisDoDia(filtro.ate) } },
    ...conteudo,
  ]
  const where: Prisma.VendaWhereInput = { AND: condicoes }

  const [pagina, total, validas, canceladas, porVendedor] = await Promise.all([
    db.venda.findMany({
      where,
      // Por data, e não por número: a numeração é POR LOJA, então ordenar por
      // número misturaria as lojas numa sequência que não significa nada.
      orderBy: { criadaEm: "desc" },
      skip: (filtro.pagina - 1) * VENDAS_POR_PAGINA,
      take: VENDAS_POR_PAGINA,
    }),
    db.venda.count({ where }),
    /*
     * O resumo soma só o que é venda. A transferência para outra loja da rede
     * CONTINUA na lista — quem procura "a nota que mandei para a NRT" a procura
     * aqui —, mas fora do total e fora do faturamento por vendedor: ela não é
     * faturamento de ninguém.
     */
    db.venda.aggregate({
      where: { AND: [...condicoes, NAO_CANCELADA, NAO_E_TRANSFERENCIA] },
      _sum: { total: true },
      _count: { _all: true },
    }),
    db.venda.count({ where: { AND: [...condicoes, { NOT: NAO_CANCELADA }] } }),
    /**
     * Quanto cada um vendeu no período — é o que torna a comissão conferível
     * sem exportar nada. Só as válidas: venda cancelada não gera comissão.
     *
     * Somado em JS, e não com `groupBy`: o conector do Mongo derruba o query
     * engine (panic de Rust, não exceção) quando um campo do `by` é nulo, e
     * `vendedorId` é nulo em toda venda anterior a este campo. São três campos
     * por venda de uma loja num período — cabe na memória com folga.
     */
    db.venda.findMany({
      where: { AND: [...condicoes, NAO_CANCELADA, NAO_E_TRANSFERENCIA] },
      select: { vendedorId: true, vendedorNome: true, total: true },
    }),
  ])

  /**
   * Quantas casariam se o período não estivesse no caminho.
   *
   * Achar nada por causa da data é a frustração clássica de tela com filtro:
   * quem procura a venda #1234 ou uma compra da Maria não sabe de que dia ela é,
   * e "nenhuma venda" é uma resposta que parece defeito. Custa uma contagem, e só
   * quando a busca já voltou vazia.
   */
  const foraDoPeriodo =
    total === 0 && (filtro.numero || filtro.cliente || filtro.forma || filtro.valor || filtro.vendedor)
      ? await db.venda.count({ where: { AND: conteudo } })
      : 0

  // Uma venda parcelada tem uma cobrança por parcela, então é lista, não par.
  const cobrancas = await db.cobranca.findMany({
    where: { vendaId: { in: pagina.map((venda) => venda.id) } },
    orderBy: { parcela: "asc" },
    select: {
      id: true,
      vendaId: true,
      parcela: true,
      parcelas: true,
      situacao: true,
      valor: true,
      vencimento: true,
      // O Pix da entrega mora aqui com `tipo: "pix"`; sem estes dois a tela
      // não distingue um do boleto nem sabe a hora em que foi pago.
      tipo: true,
      recebidoEm: true,
    },
  })
  const porVenda = new Map<string, typeof cobrancas>()
  for (const cobranca of cobrancas) {
    const lista = porVenda.get(cobranca.vendaId) ?? []
    lista.push(cobranca)
    porVenda.set(cobranca.vendaId, lista)
  }

  return {
    vendas: pagina.map((venda) => ({
      ...venda,
      cobrancas: porVenda.get(venda.id) ?? [],
    })),
    total,
    foraDoPeriodo,
    paginas: Math.max(1, Math.ceil(total / VENDAS_POR_PAGINA)),
    resumo: {
      vendas: validas._count._all,
      faturamento: validas._sum.total ?? 0,
      canceladas,
      porVendedor: agruparPorVendedor(porVendedor),
    },
  }
}
