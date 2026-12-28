import { arredondar, arredondarQuantidade, interpretarValor, quantidadeAceita } from "~/lib/moeda"

export type ProdutoCatalogo = {
  id: string
  codigo: string
  descricao: string
  unidade: string
  preco: number
  precoCombo: number | null
  quantidadeCombo: number | null
  /**
   * O último custo de compra conhecido, ou null quando nunca se comprou este
   * produto por aqui. Vai para a tela porque é ele que vale na saída para outra
   * loja da rede — e a tela precisa mostrar o mesmo número que o servidor vai
   * gravar, senão o caixa confere um valor e o documento sai com outro.
   *
   * Opcional porque só o caixa o carrega: as outras telas que reusam o catálogo
   * (entrada de mercadoria, inventário) não têm o que fazer com ele.
   */
  custo?: number | null
  estoque: number
  /**
   * O saldo nas OUTRAS lojas da rede, na ordem das lojas. Só o caixa carrega:
   * o vendedor vê na busca se o que falta aqui tem na QI ou na SDS, e manda
   * buscar em vez de perder a venda. Não muda nenhuma trava — o teto do
   * carrinho continua sendo o saldo desta loja.
   */
  estoqueNaRede?: { loja: string; saldo: number }[]
  /** Aceita 3,5 / 1,375 em vez de só peças inteiras (ver `quantidadeAceita`). */
  vendeFracionado?: boolean
  /** Serviço: não controla estoque, então não há saldo de que avisar. */
  servico?: boolean
}

export type ItemVenda = {
  produtoId: string
  codigo: string
  descricao: string
  unidade: string
  /** Preço avulso do catálogo. O que se cobra sai de `precoAplicado`. */
  preco: number
  precoCombo: number | null
  quantidadeCombo: number | null
  custo?: number | null
  quantidade: number
  /**
   * Estoque da loja no momento em que o item entrou. É o TETO da linha: o
   * carrinho não deixa passar dele, nem digitando a quantidade nem no `+`.
   */
  estoque: number
  vendeFracionado?: boolean
  /** Serviço: não controla estoque, então não há saldo de que avisar. */
  servico?: boolean
}

/** O que basta para saber quanto custa: o produto e quantas se leva. */
export type PrecoDoProduto = {
  preco: number
  precoCombo: number | null
  quantidadeCombo: number | null
  custo?: number | null
}

/**
 * O preço unitário que vale para ESTA quantidade, e se ele veio do combo.
 *
 * Mora aqui, e não no carrinho nem no servidor, porque os DOIS precisam da
 * mesma resposta: a tela mostra o que o caixa vai cobrar, e `precificar`
 * recalcula do banco na hora de gravar. Duas implementações da mesma regra é
 * como se mostra um total ao cliente e se cobra outro.
 *
 * O preço não é guardado no item do carrinho de propósito — ele muda quando a
 * quantidade muda, e um valor copiado ficaria defasado no `+`/`−`.
 *
 * A partir do degrau, TODAS as unidades saem no preço de combo. Cobrar as
 * excedentes ao preço avulso faria levar 11 custar mais que levar 10.
 */
export function precoAplicado(
  produto: PrecoDoProduto,
  quantidade: number,
  /**
   * A saída para outra loja da rede sai pelo CUSTO, não pelo preço de balcão —
   * e é a mesma regra que `precificarAoCusto` aplica no servidor. Passa por
   * aqui pela razão de sempre: a tela tem que mostrar o número que vai ser
   * gravado. Sem custo conhecido cai no preço de venda, e é a gravação que
   * recusa a operação nomeando o produto — recusar na tela esconderia o motivo.
   */
  { aoCusto = false }: { aoCusto?: boolean } = {}
): { preco: number; combo: boolean } {
  if (aoCusto) return { preco: produto.custo ?? produto.preco, combo: false }

  const { precoCombo, quantidadeCombo } = produto
  // Faixa incompleta não é faixa: sem os dois valores não há o que aplicar.
  if (precoCombo == null || quantidadeCombo == null || quantidadeCombo <= 0) {
    return { preco: produto.preco, combo: false }
  }
  if (quantidade < quantidadeCombo) return { preco: produto.preco, combo: false }
  return { preco: precoCombo, combo: true }
}

export type EstadoVenda = {
  itens: ItemVenda[]
  /** -1 quando o carrinho está vazio. */
  indiceAtivo: number
  desconto: number
}

export const vendaVazia: EstadoVenda = { itens: [], indiceAtivo: -1, desconto: 0 }

export type AcaoVenda =
  | { tipo: "adicionar"; produto: ProdutoCatalogo; quantidade: number }
  | { tipo: "remover"; indice?: number }
  | { tipo: "definirQuantidade"; indice: number; quantidade: number }
  | { tipo: "ajustarQuantidade"; delta: number }
  | { tipo: "mover"; delta: number }
  | { tipo: "selecionar"; indice: number }
  | { tipo: "definirDesconto"; valor: number }
  | { tipo: "limpar" }

/**
 * Se esta quantidade passa do saldo da loja.
 *
 * Não é mais um teto (decisão do Marcio, 14/10/2026): a mercadoria pode ter
 * chegado sem a entrada lançada, e a venda segue com o saldo ficando negativo.
 * Serve para a tela AVISAR — a linha fica vermelha e o gerente é avisado na
 * gravação (ver estoque-negativo.server). Serviço nunca passa: não tem estoque.
 */
export function passaDoEstoque(
  item: { estoque: number; servico?: boolean },
  quantidade: number
) {
  return !item.servico && quantidade > item.estoque
}

function limitar(indice: number, total: number) {
  if (total === 0) return -1
  return Math.min(Math.max(indice, 0), total - 1)
}

export function reduzirVenda(estado: EstadoVenda, acao: AcaoVenda): EstadoVenda {
  switch (acao.tipo) {
    case "adicionar": {
      const { produto, quantidade } = acao
      if (!quantidadeAceita(quantidade, produto.vendeFracionado)) return estado
      const existente = estado.itens.findIndex((item) => item.produtoId === produto.id)
      // Entra tudo, mesmo passando do estoque: a tela avisa, e o saldo fica
      // negativo na gravação (ver `passaDoEstoque`).
      const entra = quantidade
      if (entra <= 0) return estado

      if (existente >= 0) {
        const itens = estado.itens.map((item, i) =>
          i === existente
            ? { ...item, quantidade: arredondarQuantidade(item.quantidade + entra) }
            : item
        )
        return { ...estado, itens, indiceAtivo: existente }
      }

      const itens = [
        ...estado.itens,
        {
          produtoId: produto.id,
          codigo: produto.codigo,
          descricao: produto.descricao,
          unidade: produto.unidade,
          preco: produto.preco,
          precoCombo: produto.precoCombo,
          quantidadeCombo: produto.quantidadeCombo,
          custo: produto.custo ?? null,
          quantidade: entra,
          estoque: produto.estoque,
          vendeFracionado: produto.vendeFracionado ?? false,
          servico: produto.servico ?? false,
        },
      ]
      return { ...estado, itens, indiceAtivo: itens.length - 1 }
    }

    case "remover": {
      const alvo = acao.indice ?? estado.indiceAtivo
      if (alvo < 0 || alvo >= estado.itens.length) return estado

      const itens = estado.itens.filter((_, i) => i !== alvo)
      return { ...estado, itens, indiceAtivo: limitar(alvo, itens.length) }
    }

    case "definirQuantidade": {
      const { indice, quantidade } = acao
      if (indice < 0 || indice >= estado.itens.length) return estado
      if (quantidade <= 0) return reduzirVenda(estado, { tipo: "remover", indice })

      // Fração só entra no produto fracionado: a tela avisa antes, e aqui é a
      // garantia. Passar do estoque pode (ver `passaDoEstoque`).
      const alvo = estado.itens[indice]
      const nova = arredondarQuantidade(quantidade)
      if (!quantidadeAceita(nova, alvo.vendeFracionado)) return estado

      if (nova === alvo.quantidade) return estado

      const itens = estado.itens.map((item, i) =>
        i === indice ? { ...item, quantidade: nova } : item
      )
      return { ...estado, itens }
    }

    case "ajustarQuantidade": {
      const indice = estado.indiceAtivo
      if (indice < 0) return estado

      const atual = estado.itens[indice].quantidade
      return reduzirVenda(estado, {
        tipo: "definirQuantidade",
        indice,
        quantidade: atual + acao.delta,
      })
    }

    case "mover":
      if (estado.itens.length === 0) return estado
      return {
        ...estado,
        indiceAtivo: limitar(estado.indiceAtivo + acao.delta, estado.itens.length),
      }

    case "selecionar":
      return { ...estado, indiceAtivo: limitar(acao.indice, estado.itens.length) }

    case "definirDesconto":
      return { ...estado, desconto: Math.max(0, arredondar(acao.valor)) }

    case "limpar":
      return vendaVazia
  }
}

export function totaisDaVenda(estado: EstadoVenda, { aoCusto = false } = {}) {
  const subtotal = arredondar(
    estado.itens.reduce(
      (acc, item) =>
        acc + precoAplicado(item, item.quantidade, { aoCusto }).preco * item.quantidade,
      0
    )
  )
  // Desconto não vale na saída ao custo: não há margem sobre a qual descontar,
  // e o servidor grava zero — mostrar outro número aqui seria mentir de novo.
  const desconto = aoCusto ? 0 : Math.min(estado.desconto, subtotal)
  const volumes = arredondarQuantidade(estado.itens.reduce((acc, item) => acc + item.quantidade, 0))

  return { subtotal, desconto, total: arredondar(subtotal - desconto), volumes }
}

// ---------------------------------------------------------------------------
// Interpretação da barra de comando
// ---------------------------------------------------------------------------

export type Comando =
  | { tipo: "vazio" }
  | { tipo: "codigo"; codigo: string; quantidade: number }
  | { tipo: "texto"; termo: string; quantidade: number }

/**
 * "3*141", "2 * papel" — quantidade, separador, alvo.
 *
 * Só o asterisco multiplica. O "x" é medida: "25x32" procura o saco 25x32, e
 * quando valia como vezes lançava 25 unidades do produto de código 32.
 */
const MULTIPLICADOR = /^(\d+(?:[.,]\d+)?)\s*\*\s*(.+)$/
const SOMENTE_DIGITOS = /^\d+$/

export function interpretarComando(entrada: string): Comando {
  const bruto = entrada.trim()
  if (!bruto) return { tipo: "vazio" }

  const multiplicado = MULTIPLICADOR.exec(bruto)
  if (multiplicado) {
    const quantidade = Number(multiplicado[1].replace(",", "."))
    const alvo = multiplicado[2].trim()

    if (quantidade > 0 && alvo) {
      return SOMENTE_DIGITOS.test(alvo)
        ? { tipo: "codigo", codigo: alvo, quantidade }
        : { tipo: "texto", termo: alvo, quantidade }
    }
  }

  if (SOMENTE_DIGITOS.test(bruto)) {
    return { tipo: "codigo", codigo: bruto, quantidade: 1 }
  }

  return { tipo: "texto", termo: bruto, quantidade: 1 }
}

// ---------------------------------------------------------------------------
// Busca no catálogo
// ---------------------------------------------------------------------------

/**
 * Genérico no produto de propósito: o índice só precisa de código, descrição e
 * unidade para buscar. As telas de ficha e de estoque carregam produtos com
 * outras colunas e sem as de preço — obrigá-las a trazer o catálogo inteiro só
 * para caber num tipo seria carregar dado que aquelas telas não usam.
 */
export type EntradaIndice<T = ProdutoCatalogo> = { produto: T; chave: string; colada: string }

type Buscavel = { codigo: string; descricao: string; unidade: string }

function normalizar(texto: string) {
  return texto
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
}

/**
 * O mesmo produto se escreve de muitos jeitos — "25x32x0 006" no cadastro,
 * "25 X 32 x 0,006" no teclado. Os dois lados viram a mesma coisa: "×" é "x",
 * a medida não tem espaço em volta do "x", e a vírgula ou o ponto do decimal
 * viram espaço, como está na maior parte do catálogo.
 */
function paraBusca(texto: string) {
  return normalizar(texto)
    .replace(/×/g, "x")
    .replace(/(\d)\s*[.,]\s*(?=\d)/g, "$1 ")
    .replace(/(\d)\s*x\s*(?=\d)/g, "$1x")
    .trim()
}

/** Sem nada entre letras e números: "n10" acha "N 10", "sbn25x32" acha "Sbn 25x32". */
function colado(texto: string) {
  return texto.replace(/[^a-z0-9]/g, "")
}

/** Só termo que mistura letra e número: colar números soltos inventaria medidas. */
const LETRA_E_NUMERO = /^(?=.*[a-z])(?=.*\d)/

/**
 * O catálogo inteiro vem no loader, então a busca roda no cliente e responde
 * sem latência a cada tecla. Normalizar uma vez evita refazer isso por keystroke.
 */
export function criarIndice<T extends Buscavel>(catalogo: T[]): EntradaIndice<T>[] {
  return catalogo.map((produto) => {
    const chave = paraBusca(`${produto.codigo} ${produto.descricao} ${produto.unidade}`)
    // Só a descrição: colar o código nela juntaria números que não se tocam.
    return { produto, chave, colada: colado(paraBusca(produto.descricao)) }
  })
}

export function buscarProdutos<T extends Buscavel>(
  indice: EntradaIndice<T>[],
  termo: string,
  limite = 7
): T[] {
  const termos = paraBusca(termo).split(/\s+/).filter(Boolean)
  if (termos.length === 0) return []

  const encontrados: { produto: T; peso: number }[] = []

  for (const entrada of indice) {
    const casa = termos.every(
      (t) =>
        entrada.chave.includes(t) ||
        (LETRA_E_NUMERO.test(t) && colado(t).length >= 3 && entrada.colada.includes(colado(t)))
    )
    if (!casa) continue
    // Quem começa com o termo digitado aparece primeiro.
    encontrados.push({
      produto: entrada.produto,
      peso: entrada.chave.startsWith(termos[0]) ? 0 : 1,
    })
  }

  return encontrados
    .sort((a, b) => a.peso - b.peso || a.produto.descricao.length - b.produto.descricao.length)
    .slice(0, limite)
    .map((e) => e.produto)
}

/**
 * Quantos resultados a busca do caixa mostra. Antes eram 7, e "zip" — que acha
 * 14 produtos — escondia metade: quem procura pela família quer ver a família
 * inteira. O teto só existe para uma letra solta não desenhar o catálogo todo
 * a cada tecla; quando ele é atingido, a lista pede para refinar.
 */
export const LIMITE_BUSCA_CAIXA = 200

export function produtosPorCodigo(catalogo: ProdutoCatalogo[], codigo: string) {
  return catalogo.filter((produto) => produto.codigo === codigo)
}

// ---------------------------------------------------------------------------
// Pagamento
// ---------------------------------------------------------------------------

export const FORMAS_PAGAMENTO = [
  { id: "dinheiro", rotulo: "Dinheiro" },
  { id: "credito", rotulo: "Crédito" },
  { id: "debito", rotulo: "Débito" },
  { id: "pix", rotulo: "Pix" },
  { id: "prazo", rotulo: "A prazo" },
  /*
   * O cliente pede um link para pagar; o gerente gera por fora, manda, e libera
   * a venda quando o dinheiro cai. Até lá o carrinho fica parado — a venda só
   * nasce paga, e por isso nada sai do estoque antes.
   */
  { id: "link", rotulo: "Link" },
  /*
   * Entrega com o cliente pagando em Pix na porta. A venda fecha na hora —
   * estoque sai, nota sai — e nasce uma cobrança Pix com vencimento, cujo QR
   * vai impresso com o entregador. É dinheiro A RECEBER, como o boleto: entra
   * em Contas a receber, em Inadimplentes se vencer, e na trava do caixa.
   * Depois do link para não mudar o ⇧F das formas que já existiam.
   */
  { id: "entrega", rotulo: "Pix na entrega" },
  /*
   * O cliente pagou na chave CNPJ antes — por telefone, pelo WhatsApp — e manda
   * alguém buscar. Não há QR nem txid: o vendedor DECLARA quem pagou, a venda
   * nasce paga, e fica "Pix não conferido" até o escritório achar o valor no
   * extrato e marcar (decisão do Marcio, 03/11/2026). A chave CNPJ é de outro
   * sistema e não avisa o PDV, então conferir automático não é possível.
   * No fim da lista para não mudar o ⇧F das formas que já existiam.
   */
  { id: "antecipado", rotulo: "Pix antecipado" },
  /*
   * A saída para outra loja da rede — QNE, NRT, SDS. Não é pagamento nenhum: o
   * dinheiro não entra, o estoque já foi movido pela transferência e a nota sai
   * só para acompanhar a mercadoria na estrada.
   *
   * Fica nesta lista, e não numa lista à parte, porque toda tela que mostra uma
   * venda procura o rótulo aqui — cupom, consulta, relatório, caixa. Uma
   * segunda lista faria essas telas exibirem "transferencia" cru. O que a
   * separa das outras é `FORMAS_DE_CAIXA`, abaixo: ela não aparece entre os
   * botões de pagamento, porque não se escolhe — decorre do cliente ser uma
   * loja da rede.
   */
  { id: "transferencia", rotulo: "Transferência entre lojas" },
  /*
   * A venda paga em mais de uma forma — parte no dinheiro, parte no cartão. O
   * detalhe mora em `pagamentos`; esta é só a marca, para as telas que mostram
   * uma forma por venda terem o que escrever. Também não é botão: decorre de o
   * caixa dividir o pagamento.
   */
  { id: "misto", rotulo: "Misto" },
] as const

export type FormaPagamento = (typeof FORMAS_PAGAMENTO)[number]["id"]

/** A forma gravada quando o pagamento foi dividido entre várias. */
export const FORMA_MISTA = "misto"

/**
 * As formas que podem dividir uma venda entre si.
 *
 * Só as do balcão, que fecham na hora. Prazo, link, Pix na entrega e
 * transferência têm fluxo próprio (boleto, cobrança, gerente liberando, nota de
 * transferência) e continuam sozinhas na venda — misturá-las com dinheiro na
 * gaveta multiplicaria os casos sem ninguém pedir.
 *
 * O Pix entra como no balcão comum: o QR cobra só a parte dele, e a venda
 * inteira nasce quando o Inter confirma — com as outras partes já recebidas.
 *
 * O boleto ("prazo") entrou depois (pedido do Marcio, 02/12/2026): parte na
 * hora, parte em boleto. O acréscimo da condição incide SÓ sobre a parte do
 * boleto, e ele não combina com o Pix por QR — a venda com QR só nasce quando
 * o banco confirma, e emitir boleto nesse caminho dobraria o que pode falhar.
 */
export const FORMAS_COMBINAVEIS = ["dinheiro", "pix", "debito", "credito", "antecipado", "prazo"] as const

export function formaCombinavel(forma: string) {
  return (FORMAS_COMBINAVEIS as readonly string[]).includes(forma)
}

/**
 * O que o caixa digitou na divisão, por forma — texto, como no campo.
 *
 * Uma linha fixa para cada forma combinável, e não uma lista que cresce: são
 * quatro, e quatro campos sempre no mesmo lugar se preenchem sem mouse. Vazio é a
 * forma que não entrou.
 */
export type DivisaoDoPagamento = Record<(typeof FORMAS_COMBINAVEIS)[number], string>

export const DIVISAO_VAZIA: DivisaoDoPagamento = {
  dinheiro: "",
  pix: "",
  debito: "",
  credito: "",
  antecipado: "",
  prazo: "",
}

/** As linhas que de fato entraram: as com valor. */
export function linhasDaDivisao(divisao: DivisaoDoPagamento): PagamentoDaVenda[] {
  return FORMAS_COMBINAVEIS.flatMap((forma) => {
    const valor = interpretarValor(divisao[forma])
    return valor !== null && valor > 0 ? [{ forma, valor: arredondar(valor) }] : []
  })
}

/** Se a divisão tem parte em Pix — aí a venda passa pelo QR antes de nascer. */
export function temPixNaDivisao(divisao: DivisaoDoPagamento) {
  return linhasDaDivisao(divisao).some((l) => l.forma === "pix")
}

/**
 * Quanto da venda entrou em Pix antecipado — a venda toda nessa forma, ou a
 * linha dela na venda dividida. Zero quando não houve.
 */
export function valorDoPixAntecipado(venda: Parameters<typeof pagamentosDaVenda>[0]) {
  return arredondar(
    pagamentosDaVenda(venda)
      .filter((p) => p.forma === FORMA_PIX_ANTECIPADO)
      .reduce((a, p) => a + p.valor, 0)
  )
}

/** Uma linha do pagamento: espelha `type VendaPagamento` do schema. */
export type PagamentoDaVenda = { forma: string; valor: number }

/**
 * Como a venda foi paga, linha por linha — o que de fato entrou por cada forma.
 *
 * A soma é `total − creditoUsado`: o crédito do cliente não é pagamento que
 * entrou, e continua no campo dele. Venda com uma forma só não grava
 * `pagamentos`, e a venda anterior ao campo também não tem: nas duas a linha
 * única é montada aqui, para quem soma por forma ler toda venda do mesmo jeito.
 */
export function pagamentosDaVenda(venda: {
  forma: string
  total: number
  creditoUsado?: number | null
  pagamentos?: PagamentoDaVenda[] | null
}): PagamentoDaVenda[] {
  if (venda.pagamentos && venda.pagamentos.length > 0) return venda.pagamentos
  return [{ forma: venda.forma, valor: arredondar(venda.total - (venda.creditoUsado ?? 0)) }]
}

/** Se alguma parte da venda entrou em espécie — passou pela gaveta. */
export function temDinheiro(venda: Parameters<typeof pagamentosDaVenda>[0]) {
  return pagamentosDaVenda(venda).some((p) => p.forma === "dinheiro")
}

/** "Dinheiro R$ 40,00 + Débito R$ 60,00", ou só o rótulo quando é uma forma. */
export function rotuloDoPagamento(
  venda: Parameters<typeof pagamentosDaVenda>[0],
  formatar: (valor: number) => string
) {
  const linhas = pagamentosDaVenda(venda)
  if (linhas.length === 1) return rotuloDaForma(venda.forma)
  return linhas.map((l) => `${rotuloDaForma(l.forma)} ${formatar(l.valor)}`).join(" + ")
}

export function rotuloDaForma(forma: string) {
  return FORMAS_PAGAMENTO.find((f) => f.id === forma)?.rotulo ?? forma
}

/**
 * A forma que marca a saída para a própria rede.
 *
 * Uma venda com ela não é venda: não baixa estoque, não entra em faturamento,
 * não gera comissão e não passa pelo caixa. Quem garante que ela só aparece
 * onde deve é o servidor, que a recusa sem uma loja-cliente do outro lado.
 */
export const FORMA_TRANSFERENCIA = "transferencia"

export function ehTransferenciaEntreLojas(forma: string) {
  return forma === FORMA_TRANSFERENCIA
}

/** As que o caixa escolhe de fato — a transferência decorre do cliente. */
export const FORMAS_DE_CAIXA = FORMAS_PAGAMENTO.filter(
  (f) => f.id !== FORMA_TRANSFERENCIA && f.id !== FORMA_MISTA
)

/** Pix pago na chave antes de vir buscar: declarado no caixa, conferido depois. */
export const FORMA_PIX_ANTECIPADO = "antecipado"

/** A forma do Pix na entrega: venda fechada, Pix com vencimento a receber. */
export const FORMA_PIX_ENTREGA = "entrega"

/** Dias até o vencimento do Pix na entrega (decisão do Marcio, 08/10/2026). */
export const DIAS_PIX_ENTREGA = 2

/**
 * Dias depois do vencimento em que o QR ainda aceita pagamento. Passado isso
 * o Inter recusa, a cobrança vira EXPIRADO e segue como dívida em Inadimplentes.
 */
export const VALIDADE_PIX_ENTREGA_APOS_VENCIMENTO = 7

/** As formas em que o dinheiro fica A RECEBER numa cobrança do Inter. */
export function formaGeraCobranca(forma: string) {
  return forma === "prazo" || forma === FORMA_PIX_ENTREGA
}

/** A linha do boleto na venda dividida — só existe na mista. */
export function parteEmBoleto(venda: { forma: string; pagamentos?: PagamentoDaVenda[] | null }) {
  if (venda.forma !== FORMA_MISTA) return null
  return venda.pagamentos?.find((p) => p.forma === "prazo") ?? null
}

/**
 * Se a venda tem cobrança no Inter: a prazo, Pix na entrega, ou a dividida com
 * uma parte em boleto. É esta, e não `formaGeraCobranca`, que as telas usam
 * quando têm a venda inteira à mão.
 */
export function vendaGeraCobranca(venda: { forma: string; pagamentos?: PagamentoDaVenda[] | null }) {
  return formaGeraCobranca(venda.forma) || parteEmBoleto(venda) !== null
}

/**
 * Quanto vai para o boleto: tudo o que falta pagar na venda a prazo, ou a
 * linha do boleto (já com o acréscimo) na dividida. Zero quando não há boleto.
 */
export function valorEmBoleto(venda: {
  forma: string
  total: number
  creditoUsado?: number | null
  pagamentos?: PagamentoDaVenda[] | null
}) {
  if (venda.forma === "prazo") return arredondar(venda.total - (venda.creditoUsado ?? 0))
  return arredondar(parteEmBoleto(venda)?.valor ?? 0)
}

/** Venda a prazo vira boleto: exige cliente com endereço e respeita o mínimo do Inter. */
export const VALOR_MINIMO_BOLETO = 2.5

/**
 * O que o boleto cobra a mais quando vence sem ser pago.
 *
 * Multa é uma vez, no vencimento; mora corre por dia, expressa ao mês. Dois por
 * cento é o teto do Código de Defesa do Consumidor, e um por cento ao mês é o
 * usual — números escolhidos pela empresa, não pelo banco, e por isso vivem
 * aqui e não escondidos na chamada do Inter.
 *
 * Valem só para boleto EMITIDO daqui para a frente: o Inter grava os encargos
 * no título na emissão, e os que já existem seguem sem eles.
 */
export const MULTA_PERCENTUAL_BOLETO = 2
export const MORA_MENSAL_PERCENTUAL_BOLETO = 1

/**
 * Dias após o vencimento até o Inter cancelar o título sozinho.
 *
 * O máximo que a API aceita. Enquanto o boleto vive, a mora corre e o cliente
 * ainda consegue pagar; depois do cancelamento ele some, e cobrar exige emitir
 * outro. Sessenta dias é o maior prazo possível para decidir o que fazer com
 * quem não pagou — inclusive protestar, que é contratado no convênio do Inter e
 * não pela API.
 */
export const DIAS_ATE_CANCELAR_BOLETO = 60

/**
 * Condições de pagamento a prazo. Fixas de propósito: deixar o vendedor digitar
 * dias é fonte de erro e de combinação fora da política da empresa.
 *
 * `dias` com mais de um elemento é parcelamento — cada parcela vira um boleto
 * com o seu próprio vencimento.
 *
 * Política de 21/10/2026: 15 dias sai pelo preço à vista; os demais prazos
 * levam 4% sobre o total (já com o desconto). O acréscimo entra no total da
 * venda — é ele que se divide nos boletos e que vai para a nota.
 *
 * As condições aposentadas continuam aqui com `ativa: false`: vendas antigas
 * apontam para elas, e o rótulo e os vencimentos dessas vendas saem daqui.
 */
export const CONDICOES_PAGAMENTO = [
  { id: "15", rotulo: "15 dias", dias: [15], acrescimo: 0, ativa: true },
  { id: "21", rotulo: "21 dias", dias: [21], acrescimo: 4, ativa: true },
  { id: "28", rotulo: "28 dias", dias: [28], acrescimo: 4, ativa: true },
  { id: "45", rotulo: "45 dias", dias: [45], acrescimo: 4, ativa: true },
  { id: "3x", rotulo: "3× — 21, 28 e 35 dias", dias: [21, 28, 35], acrescimo: 4, ativa: true },
  { id: "3x28", rotulo: "3× — 28, 35 e 42 dias", dias: [28, 35, 42], acrescimo: 4, ativa: true },
  { id: "2x30", rotulo: "2× — 30 e 60 dias", dias: [30, 60], acrescimo: 4, ativa: true },
  { id: "4x28", rotulo: "4× — 28, 35, 42 e 49 dias", dias: [28, 35, 42, 49], acrescimo: 4, ativa: true },
  // Publicada por engano com o 21; fica inativa, e não apagada, para alguma
  // venda que já a tenha usado continuar achando as parcelas.
  { id: "5x", rotulo: "5× — 21, 28, 35, 42 e 49 dias", dias: [21, 28, 35, 42, 49], acrescimo: 4, ativa: false },
  { id: "7", rotulo: "7 dias", dias: [7], acrescimo: 0, ativa: false },
] as const

export type CondicaoPagamento = (typeof CONDICOES_PAGAMENTO)[number]

/** O que o vendedor pode escolher hoje. */
export const CONDICOES_ATIVAS = CONDICOES_PAGAMENTO.filter((c) => c.ativa)

export function condicaoPorId(id: string): CondicaoPagamento | null {
  return CONDICOES_PAGAMENTO.find((c) => c.id === id) ?? null
}

/** O acréscimo do prazo em reais, sobre o total à vista. */
export function acrescimoDaCondicao(condicao: CondicaoPagamento, totalAVista: number) {
  return Math.round(totalAVista * condicao.acrescimo) / 100
}

/** O total da venda nesta condição: à vista mais o acréscimo do prazo. */
export function totalDaCondicao(condicao: CondicaoPagamento, totalAVista: number) {
  return Math.round((totalAVista + acrescimoDaCondicao(condicao, totalAVista)) * 100) / 100
}

/** Vencimentos de uma condição, ao meio-dia para o fuso não empurrar o dia. */
export function vencimentosDaCondicao(condicao: CondicaoPagamento, hoje = new Date()) {
  return condicao.dias.map((dias) => {
    const data = new Date(hoje)
    data.setDate(data.getDate() + dias)
    data.setHours(12, 0, 0, 0)
    return data
  })
}

/**
 * Divide o total entre as parcelas em centavos, jogando a sobra na primeira.
 * Dividir em reais deixaria diferença de centavo entre a soma e o total.
 */
export function dividirParcelas(total: number, quantidade: number): number[] {
  const centavos = Math.round(total * 100)
  const base = Math.floor(centavos / quantidade)
  const sobra = centavos - base * quantidade

  return Array.from({ length: quantidade }, (_, i) => (base + (i === 0 ? sobra : 0)) / 100)
}

/**
 * O Inter recusa boleto abaixo de R$ 2,50 — e o limite vale POR parcela.
 * Recebe o total À VISTA: o acréscimo da condição é aplicado aqui dentro.
 */
export function condicaoCabeNoTotal(condicao: CondicaoPagamento, totalAVista: number) {
  return dividirParcelas(totalDaCondicao(condicao, totalAVista), condicao.dias.length).every(
    (valor) => valor >= VALOR_MINIMO_BOLETO
  )
}

export type Parcela = { parcela: number; valor: number; vencimento: Date }

/**
 * O plano de parcelas de uma condição: quanto e para quando.
 *
 * Uma função só, usada pela tela (para mostrar antes de fechar) e pelo servidor
 * (para emitir). Se fossem dois cálculos, o operador poderia prometer ao cliente
 * um valor ou uma data diferentes dos que sairiam no boleto.
 */
export function parcelasDaCondicao(
  condicao: CondicaoPagamento,
  /** O total da venda, JÁ com o acréscimo do prazo (`totalDaCondicao`). */
  total: number,
  base = new Date()
): Parcela[] {
  const valores = dividirParcelas(total, condicao.dias.length)
  const vencimentos = vencimentosDaCondicao(condicao, base)

  return condicao.dias.map((_, i) => ({
    parcela: i + 1,
    valor: valores[i],
    vencimento: vencimentos[i],
  }))
}
