import { XMLParser } from "fast-xml-parser"
import { db } from "~/lib/db.server"
import { enviarNfeAoAutorizar } from "~/lib/nota-email.server"
import { limparDocumento, mesmaEmpresa } from "~/lib/documento"
import {
  ambienteFocus,
  cancelarNota,
  consultarNota,
  emitirNota,
  ErroFocus,
  urlDoArquivo,
  type ModeloNota,
  type RespostaFocus,
} from "~/lib/focus.server"
import {
  cobrancaDaNfe,
  condicaoPorExtenso,
  ehSimples,
  FRETE_SEM_TRANSPORTE,
  modalidadeFreteValida,
  modeloDaVenda,
  PIS_COFINS_SIMPLES,
  formasDePagamentoDaNfe,
  formasDePagamentoDaNota,
  pendenciasDoEmitente,
  tributacaoDoItem,
} from "~/lib/fiscal"

/**
 * Corta no limite do schema da NF-e: nome, logradouro, número, complemento,
 * bairro, município e e-mail do destinatário aceitam no máximo 60 caracteres.
 *
 * Passar disso não é rejeição da SEFAZ com motivo claro — é "Erro na validação
 * do Schema XML" na Focus, e a nota inteira fica parada. O cadastro não tem
 * esse limite (a razão social da Receita passa de 60 com frequência), então
 * corta aqui, na saída, sem mexer no cadastro.
 */
function ate60<T extends string | null | undefined>(valor: T): T {
  return (typeof valor === "string" ? valor.trim().slice(0, 60) : valor) as T
}

/**
 * A emissão da nota a partir de uma venda já fechada.
 *
 * Depois da venda, e não durante: a venda existe, o dinheiro entrou e o estoque
 * saiu. Se a SEFAZ recusar ou demorar, é a nota que fica pendente — nunca a
 * venda, que já aconteceu no mundo.
 *
 * A frase do Simples nas informações adicionais não é enfeite: a LC 123 exige
 * que a nota do optante diga que não gera crédito, e a falta dela é apontamento
 * na fiscalização.
 */
const AVISO_SIMPLES =
  "Documento emitido por ME ou EPP optante pelo Simples Nacional. " +
  "Não gera direito a crédito fiscal de IPI."

const OBJECT_ID = /^[0-9a-fA-F]{24}$/

export type ResultadoEmissao =
  | { ok: true; notaId: string; modelo: ModeloNota; status: string }
  | { ok: false; erro: string }

function arredondar(valor: number) {
  return Math.round(valor * 100) / 100
}

/**
 * Reparte um valor do total entre os itens, proporcionalmente ao que cada um
 * pesa.
 *
 * Desconto e frete são do documento inteiro para quem vende, e de cada item para
 * a SEFAZ — que confere se a soma dos itens bate com o total, ao centavo.
 * Divergência de um centavo é rejeição: "Total do Frete difere do somatorio dos
 * itens" foi exatamente isso. Por isso a sobra da divisão vai no último item, em
 * vez de se perder no arredondamento.
 */
function ratearProporcional(subtotais: number[], valor: number): number[] {
  if (valor <= 0) return subtotais.map(() => 0)

  const soma = subtotais.reduce((total, parcela) => total + parcela, 0)
  if (soma <= 0) return subtotais.map(() => 0)

  const parcelas = subtotais.map((parcela) => arredondar((parcela / soma) * valor))
  const sobra = arredondar(valor - parcelas.reduce((t, v) => t + v, 0))
  parcelas[parcelas.length - 1] = arredondar(parcelas[parcelas.length - 1] + sobra)

  return parcelas
}

/** Referência da nota na Focus. Determinística: a mesma venda dá o mesmo ref. */
function refDaVenda(vendaId: string, modelo: ModeloNota) {
  return `${modelo}-${vendaId}`
}

/**
 * O que a resposta da Focus muda na nota gravada.
 *
 * Campo ausente vira `undefined`, e não `null`, porque o Prisma ignora
 * `undefined` e grava `null`. A diferença apareceu no cancelamento: a resposta
 * dele não repete número, chave nem protocolo, e a nota cancelada ficava sem o
 * número do documento que acabara de ser cancelado — justamente o dado que
 * alguém procura depois.
 *
 * `erro` é o contrário: quando a nota alcança um estado bom, a mensagem antiga
 * PRECISA ser apagada, senão a nota reenviada com sucesso continua exibindo a
 * rejeição da tentativa anterior.
 */
function daResposta(resposta: RespostaFocus) {
  const erros = Array.isArray(resposta.erros) ? resposta.erros : []
  const mensagemDeErro =
    erros
      .map((e) => [e.campo, e.mensagem].filter(Boolean).join(": "))
      .filter(Boolean)
      .join(" · ") || null

  const status =
    typeof resposta.status === "string" ? resposta.status : "processando_autorizacao"
  const deuCerto = status === "autorizado" || status === "cancelado"

  /*
   * O campo se chama `erro` e só guarda erro.
   *
   * Antes a `mensagem_sefaz` entrava aqui em qualquer desfecho, e a SEFAZ manda
   * mensagem também quando dá certo: toda nota autorizada ficava com
   * "Autorizado o uso da NF-e" gravado no campo de erro. Não quebrava a tela —
   * ela só mostra o texto quando o status é de recusa —, mas é uma armadilha
   * para a próxima leitura: quem consultar o banco atrás de notas com problema
   * encontra todas, e quem escrever a próxima tela vai acreditar no nome do
   * campo.
   *
   * `null` quando deu certo, e não `undefined`: numa reemissão que passa depois
   * de ter falhado, é o que APAGA a recusa anterior. `undefined` deixaria o
   * texto antigo de pé numa nota que agora está autorizada.
   */
  const erro = deuCerto
    ? null
    : (mensagemDeErro ?? resposta.mensagem_sefaz ?? undefined)

  return {
    status,
    numero: resposta.numero ?? undefined,
    serie: resposta.serie ?? undefined,
    chave: resposta.chave_nfe ?? undefined,
    protocolo: resposta.numero_protocolo ?? undefined,
    caminhoDanfe: urlDoArquivo(resposta.caminho_danfe) ?? undefined,
    caminhoXml: urlDoArquivo(resposta.caminho_xml_nota_fiscal) ?? undefined,
    qrcodeUrl: resposta.qrcode_url ?? undefined,
    erro,
  }
}

/** O que o vendedor pode acrescentar à NF-e na hora de emitir. */
export type ExtrasDaNota = {
  /** Modalidade da tabela da SEFAZ. Vazio vale como "sem transporte". */
  freteModalidade?: string
  /** Só quando o frete é cobrado NA NOTA: soma no total dela. */
  freteValor?: number
  observacao?: string
}

export async function emitirDaVenda(
  vendaId: string,
  { emitidaPor, extras }: { emitidaPor: string; extras?: ExtrasDaNota }
): Promise<ResultadoEmissao> {
  if (!OBJECT_ID.test(vendaId)) return { ok: false, erro: "Venda inválida" }

  const venda = await db.venda.findUnique({ where: { id: vendaId } })
  if (!venda) return { ok: false, erro: "Venda não encontrada" }
  if (venda.canceladaEm) return { ok: false, erro: "Venda cancelada não gera nota" }

  const loja = await db.loja.findUnique({ where: { codigo: venda.loja } })
  if (!loja) return { ok: false, erro: `Loja ${venda.loja} não cadastrada` }
  if (!loja.emiteNotaFiscal) {
    return { ok: false, erro: `${loja.nome} ainda não emite nota — ligue em Cadastros › Fiscal` }
  }

  const faltando = pendenciasDoEmitente(loja)
  if (faltando.length > 0) {
    return { ok: false, erro: `Cadastro fiscal de ${loja.codigo} incompleto: falta ${faltando.join(", ")}` }
  }

  const modelo = modeloDaVenda(venda)
  const ref = refDaVenda(vendaId, modelo)

  /*
   * A trava contra nota dupla é dupla também: aqui, para não gastar a chamada, e
   * na própria Focus, pelo `ref` — que devolve a nota existente em vez de emitir
   * outra caso este primeiro filtro escape numa corrida.
   */
  const jaEmitida = await db.notaFiscalEmitida.findUnique({ where: { ref } })
  if (jaEmitida && jaEmitida.status !== "erro_autorizacao") {
    return { ok: false, erro: `Esta venda já tem ${modelo.toUpperCase()} ${jaEmitida.status}` }
  }

  const cliente = venda.clienteId
    ? await db.cliente.findUnique({ where: { id: venda.clienteId } })
    : null

  if (modelo === "nfe" && !cliente) {
    return { ok: false, erro: "NF-e precisa do cliente: vincule um cadastro à venda" }
  }

  // Os dados fiscais são do PRODUTO, e o item da venda guarda só o retrato
  // comercial. Sem o NCM não há nota — e é por item, não pela venda inteira.
  const produtos = await db.produto.findMany({
    where: { id: { in: venda.itens.map((item) => item.produtoId) } },
  })
  const porId = new Map(produtos.map((p) => [p.id, p]))

  const semNcm = venda.itens.filter((item) => !porId.get(item.produtoId)?.ncm)
  if (semNcm.length > 0) {
    return {
      ok: false,
      erro: `Sem NCM: ${semNcm.map((i) => i.codigo).join(", ")} — a SEFAZ recusa a nota inteira`,
    }
  }

  const ufDestino = cliente?.uf || loja.uf || "DF"
  const interestadual = ufDestino !== (loja.uf ?? "DF")

  /*
   * Transferência é a saída para outro estabelecimento da MESMA empresa, e quem
   * diz isso é a raiz do CNPJ — os oito primeiros dígitos. QI e QNE a
   * compartilham, então a carga entre elas sai com CFOP 5152; NRT e SDS são
   * outras pessoas jurídicas, e para elas a nota é de venda mesmo, com o CFOP
   * de sempre. Não há campo a marcar: o documento do destinatário responde.
   */
  const transferencia = mesmaEmpresa(loja.cnpj, venda.clienteCpfCnpj)
  /*
   * Frete e observação só existem na NF-e. Na NFC-e o cliente leva a mercadoria
   * na mão, e o campo de observação da nota de consumidor não é lugar de recado
   * — a bobina já sai apertada.
   */
  const frete =
    modelo === "nfe" && extras?.freteModalidade && modalidadeFreteValida(extras.freteModalidade)
      ? extras.freteModalidade
      : FRETE_SEM_TRANSPORTE
  const valorFrete = modelo === "nfe" ? arredondar(extras?.freteValor ?? 0) : 0
  // O que veio da tela de Vendas vale sobre o da venda: aquele diálogo abre com o
  // recado do caixa preenchido, então o que chega dali é a versão revisada.
  const observacao =
    modelo === "nfe" ? (extras?.observacao ?? venda.observacaoNota ?? "").trim() : ""

  /*
   * A frase do Simples é exigida por lei e não pode ser substituída pelo recado
   * do vendedor: as duas coisas convivem no mesmo campo, uma depois da outra.
   */
  // Depois da observação, o pagamento: é o que o cliente procura na NF-e. A
  // NFC-e já imprime a forma de pagamento no próprio cupom.
  const pagamento = modelo === "nfe" ? condicaoPorExtenso(venda) : ""
  // A observação vem primeiro e com rótulo: solta no meio do texto (um número
  // de pedido, por exemplo) ninguém a achava no DANFE.
  const informacoes = [
    observacao ? `OBS: ${observacao.replace(/[.\s]+$/, "")}.` : "",
    pagamento,
    ehSimples(loja.regimeTributario) ? AVISO_SIMPLES : "",
  ]
    .filter(Boolean)
    .join(" ")

  const subtotais = venda.itens.map((item) => item.subtotal)
  const descontos = ratearProporcional(subtotais, venda.desconto)
  // O frete é repartido pelos itens pelo mesmo motivo do desconto: a SEFAZ soma
  // os itens e confere com o total do documento.
  const fretes = ratearProporcional(subtotais, valorFrete)
  // O acréscimo do prazo do boleto vai como "outras despesas acessórias": o
  // preço da mercadoria é o de tabela, e a diferença é a condição de pagamento.
  const acrescimo = arredondar(venda.acrescimo ?? 0)
  const outras = ratearProporcional(subtotais, acrescimo)

  const items = venda.itens.map((item, i) => {
    const produto = porId.get(item.produtoId)!
    const tributacao = tributacaoDoItem(produto, loja, {
      interestadual,
      transferencia,
      // NF-e para quem não tem IE; a NFC-e nunca é interestadual.
      naoContribuinte: modelo === "nfe" && indicadorDeIe(cliente?.inscricaoEstadual ?? null) === 9,
    })

    return {
      numero_item: i + 1,
      codigo_produto: item.codigo,
      descricao: item.descricao,
      codigo_ncm: produto.ncm,
      cfop: tributacao.cfop,
      unidade_comercial: item.unidade,
      unidade_tributavel: item.unidade,
      quantidade_comercial: item.quantidade,
      quantidade_tributavel: item.quantidade,
      valor_unitario_comercial: item.preco,
      valor_unitario_tributavel: item.preco,
      valor_bruto: arredondar(item.subtotal),
      valor_desconto: descontos[i] || undefined,
      valor_frete: fretes[i] || undefined,
      valor_outras_despesas: outras[i] || undefined,
      icms_origem: tributacao.origem,
      icms_situacao_tributaria: tributacao.csosn,
      codigo_cest: tributacao.cest ?? undefined,
      // Zerados, mas presentes: no Simples não há destaque, e a nota precisa
      // dizer isso item a item.
      pis_situacao_tributaria: PIS_COFINS_SIMPLES,
      pis_base_calculo: 0,
      pis_aliquota_porcentual: 0,
      pis_valor: 0,
      cofins_situacao_tributaria: PIS_COFINS_SIMPLES,
      cofins_base_calculo: 0,
      cofins_aliquota_porcentual: 0,
      cofins_valor: 0,
      inclui_no_total: 1,
    }
  })

  const valorProdutos = arredondar(
    venda.itens.reduce((total, item) => total + item.subtotal, 0)
  )

  const comum = {
    /*
     * Agora, e não a hora da venda: a nota é emitida no momento em que é
     * transmitida, e a SEFAZ compara com o relógio dela. Emitir hoje uma venda
     * de semana passada com a data de lá volta como "data de emissão atrasada".
     */
    data_emissao: dataComFuso(new Date()),
    natureza_operacao: modelo === "nfce" ? "VENDA AO CONSUMIDOR" : "VENDA DE MERCADORIA",
    tipo_documento: 1, // saída
    finalidade_emissao: 1, // normal
    presenca_comprador: "1", // operação presencial
    modalidade_frete: frete,
    local_destino: interestadual ? "2" : "1",
    cnpj_emitente: loja.cnpj,
    nome_emitente: loja.razaoSocial,
    inscricao_estadual_emitente: loja.inscricaoEstadual,
    /*
     * A SÉRIE NÃO VAI AQUI, e mandá-la sozinha não fazia nada.
     *
     * A Focus numera automaticamente pelo que está no cadastro da empresa —
     * `serie_nfce_producao` e `proximo_numero_nfce_producao`. Para assumir o
     * controle é preciso mandar `numero` E `serie` juntos, e aí a sequência
     * passa a ser nossa, com todo o risco de descolar da SEFAZ. Mandar só a
     * série era pior que não mandar nada: dava a impressão de que o cadastro
     * daqui decidia, e a nota saía na série da Focus mesmo assim.
     *
     * Descoberto no primeiro dia de produção: as duas primeiras NFC-e foram
     * recusadas por duplicidade porque saíram na série 1, que o sistema antigo
     * já tinha usado, enquanto o cadastro daqui dizia série 3.
     */
    valor_produtos: valorProdutos,
    valor_desconto: venda.desconto || undefined,
    valor_frete: valorFrete || undefined,
    valor_outras_despesas: acrescimo || undefined,
    // O frete cobrado entra no total da nota: por isso a nota pode valer mais
    // que a venda, e é isso que a tela avisa antes de emitir.
    valor_total: arredondar(venda.total + valorFrete),
    informacoes_adicionais_contribuinte: informacoes || undefined,
    items,
  }

  /*
   * O documento do destinatário tem duas origens: o cadastro, quando a venda tem
   * cliente, e o CPF avulso que o consumidor pediu no balcão. O cadastro vem
   * primeiro — quem tem ficha tem nome, endereço e IE, e a nota fica mais
   * completa —, mas o CPF sozinho basta para a NFC-e, que é o caso da Nota Legal.
   */
  const documentoCliente = limparDocumento(cliente?.cpfCnpj ?? venda.cpfNaNota ?? "")

  const payload =
    modelo === "nfce"
      ? {
          ...comum,
          // Na NFC-e o consumidor é opcional: sem CPF, sai a nota "sem
          // identificação do destinatário", que é o caso da maioria do balcão.
          /*
           * Na NFC-e o consumidor é opcional, e o nome também: com CPF avulso
           * não há nome nenhum a informar, e inventar um seria pior. A SEFAZ
           * aceita a nota só com o CPF, que é o que a Nota Legal precisa.
           */
          ...(documentoCliente.length === 11
            ? {
                cpf_destinatario: documentoCliente,
                ...(cliente ? { nome_destinatario: ate60(cliente.nome) } : {}),
              }
            : {}),
          // Empresa também pode levar o cupom fiscal, quando quem fecha escolhe
          // NFC-e para ela: aí o documento vai como CNPJ, com o nome do cadastro.
          ...(documentoCliente.length === 14
            ? {
                cnpj_destinatario: documentoCliente,
                ...(cliente ? { nome_destinatario: ate60(cliente.nome) } : {}),
              }
            : {}),
          formas_pagamento: formasDePagamentoDaNota(venda),
        }
      : {
          ...comum,
          nome_destinatario: ate60(cliente!.nome),
          ...(documentoCliente.length === 14
            ? { cnpj_destinatario: documentoCliente }
            : { cpf_destinatario: documentoCliente }),
          /*
           * 1 contribuinte com IE, 2 isento, 9 não contribuinte. É o campo que a
           * inscrição estadual do cadastro alimenta — e mandar 1 sem IE, ou IE
           * sem o indicador, derruba a nota.
           */
          indicador_inscricao_estadual_destinatario: indicadorDeIe(cliente!.inscricaoEstadual),
          ...(cliente!.inscricaoEstadual && cliente!.inscricaoEstadual !== "ISENTO"
            ? { inscricao_estadual_destinatario: cliente!.inscricaoEstadual }
            : {}),
          logradouro_destinatario: ate60(cliente!.endereco),
          numero_destinatario: ate60(cliente!.numero || "S/N"),
          complemento_destinatario: ate60(cliente!.complemento || undefined),
          bairro_destinatario: ate60(cliente!.bairro),
          municipio_destinatario: ate60(cliente!.cidade),
          uf_destinatario: cliente!.uf,
          cep_destinatario: cliente!.cep,
          telefone_destinatario:
            cliente!.ddd && cliente!.telefone ? `${cliente!.ddd}${cliente!.telefone}` : undefined,
          email_destinatario: ate60(cliente!.email || undefined),
          consumidor_final: consumidorFinal(cliente!.inscricaoEstadual),
          formas_pagamento: formasDePagamentoDaNfe(venda, valorFrete),
          // Fatura e duplicatas no quadro próprio do DANFE, não só no texto.
          ...cobrancaDaNfe(venda),
        }

  const ambiente = ambienteFocus()

  // A nota nasce antes da resposta: se a chamada cair no meio, fica o registro
  // de que houve tentativa — e o `ref` impede que a próxima vire nota dupla.
  const nota = await db.notaFiscalEmitida.upsert({
    where: { ref },
    create: {
      ref,
      modelo,
      ambiente,
      loja: venda.loja,
      vendaId,
      destinatarioNome: cliente?.nome ?? (venda.cpfNaNota ? "Consumidor" : null),
      destinatarioCpfCnpj: documentoCliente || null,
      valorTotal: arredondar(venda.total + valorFrete),
      observacao: observacao || null,
      freteModalidade: modelo === "nfe" ? frete : null,
      freteValor: valorFrete || null,
      emitidaPor,
    },
    update: {
      status: "processando_autorizacao",
      erro: null,
      ambiente,
      emitidaPor,
      valorTotal: arredondar(venda.total + valorFrete),
      observacao: observacao || null,
      freteModalidade: modelo === "nfe" ? frete : null,
      freteValor: valorFrete || null,
    },
  })

  try {
    const resposta = await emitirNota(loja.codigo, modelo, ref, payload)
    const dados = daResposta(resposta)

    await db.notaFiscalEmitida.update({ where: { id: nota.id }, data: dados })
    // NF-e autorizada já na resposta: sai por e-mail ao cliente, em segundo
    // plano — buscar o PDF e falar com o SMTP não pode segurar quem emitiu.
    void enviarNfeAoAutorizar(nota.id)
    return { ok: true, notaId: nota.id, modelo, status: dados.status }
  } catch (erro) {
    const desfecho = await desfechoDepoisDaFalha(loja.codigo, modelo, ref, erro)
    if (desfecho) {
      await db.notaFiscalEmitida.update({ where: { id: nota.id }, data: desfecho })
      void enviarNfeAoAutorizar(nota.id)
      return { ok: true, notaId: nota.id, modelo, status: desfecho.status }
    }

    const mensagem =
      erro instanceof ErroFocus ? erro.message : "Falha ao falar com a Focus NFe"

    await db.notaFiscalEmitida.update({
      where: { id: nota.id },
      data: { status: "erro_autorizacao", erro: mensagem },
    })

    return { ok: false, erro: mensagem }
  }
}

/**
 * O envio falhou — mas a nota pode ter saído mesmo assim.
 *
 * Acontece quando a resposta da Focus demora mais que o nosso limite: a SEFAZ
 * autoriza, nós gravamos "falha", e todo reenvio volta com "A nota fiscal já foi
 * autorizada". A NFC-e ficava valendo na SEFAZ e recusada aqui. Por isso, na
 * queda de conexão, no 5xx e no "já foi/já está", quem responde é a consulta.
 *
 * Devolve null quando a nota não existe lá, foi mesmo recusada, ou a consulta
 * também falhou: aí vale o erro original.
 */
async function desfechoDepoisDaFalha(
  loja: string,
  modelo: ModeloNota,
  ref: string,
  erro: unknown
) {
  const duvidosa =
    !(erro instanceof ErroFocus) ||
    erro.status >= 500 ||
    /já (foi|está|existe)|processa/i.test(erro.message)
  if (!duvidosa) return null

  try {
    const dados = daResposta(await consultarNota(loja, modelo, ref))
    return dados.status === "autorizado" || dados.status === "processando_autorizacao"
      ? dados
      : null
  } catch {
    return null
  }
}

/**
 * 1 contribuinte com IE, 9 não contribuinte. O 2 ("contribuinte isento") NÃO
 * sai mais: a SEFAZ do DF e a de SP o recusam ("não permite Contribuinte Isento
 * de Inscrição Estadual"), e quem é isento de IE, para a nota, é não
 * contribuinte — o "ISENTO" do cadastro vira 9, sem IE.
 */
function indicadorDeIe(inscricao: string | null) {
  if (!inscricao || inscricao === "ISENTO") return 9
  return 1
}

/**
 * Consumidor final segue o indicador, e não o tipo de documento: empresa sem IE
 * (igreja, associação, prestador de serviço) é não contribuinte, e a SEFAZ
 * recusa não contribuinte que não seja consumidor final ("Operação com não
 * contribuinte deve indicar operação com consumidor final"). Só quem tem IE
 * compra para revender.
 */
function consumidorFinal(inscricao: string | null) {
  return indicadorDeIe(inscricao) === 1 ? 0 : 1
}

/**
 * A SEFAZ compara a data de emissão com o relógio dela e recusa nota "do
 * futuro". Brasília é UTC-3 fixo; sem o fuso explícito, um horário em UTC chega
 * três horas adiantado.
 */
function dataComFuso(data: Date) {
  const deslocada = new Date(data.getTime() - 3 * 60 * 60 * 1000)
  return deslocada.toISOString().replace(/\.\d{3}Z$/, "-03:00")
}

/** Busca na Focus o desfecho de uma nota que ficou pendente. */
export async function atualizarStatusDaNota(notaId: string) {
  const nota = await db.notaFiscalEmitida.findUnique({ where: { id: notaId } })
  if (!nota) return

  try {
    const resposta = await consultarNota(nota.loja, nota.modelo as ModeloNota, nota.ref)
    await db.notaFiscalEmitida.update({ where: { id: notaId }, data: daResposta(resposta) })
    // A NF-e que acabou de sair do "processando" vai por e-mail ao cliente.
    void enviarNfeAoAutorizar(notaId)
  } catch (erro) {
    // Focus fora do ar não é motivo para marcar a nota como recusada: o status
    // antigo continua valendo, e a próxima consulta tenta de novo.
    console.error("[nota-fiscal] falha ao consultar", nota.ref, erro)
  }
}

/** As notas ainda sem desfecho, para a tela perguntar por elas ao abrir. */
export function notasPendentes(loja: string, limite = 10) {
  return db.notaFiscalEmitida.findMany({
    where: { loja, status: "processando_autorizacao" },
    select: { id: true },
    take: limite,
  })
}

/**
 * Desfaz a nota da venda que está sendo cancelada.
 *
 * A ordem importa e é a mesma do boleto: a nota é cancelada na SEFAZ ANTES de a
 * venda ser desfeita aqui. Na ordem inversa, uma falha deixaria uma nota viva
 * numa venda que não existe mais — e isso não aparece em tela nenhuma, só na
 * apuração do contador, semanas depois.
 *
 * Venda sem nota é o caso comum e não é erro: devolve `cancelada: false` e o
 * cancelamento segue.
 *
 * Quando a SEFAZ recusa o cancelamento, a venda NÃO é desfeita sozinha. Quase
 * sempre é prazo vencido (a NFC-e tem 30 minutos; a NF-e, 24 horas), e a nota é um
 * fato fiscal. `podeManterNota` diz que a recusa é definitiva o bastante para o
 * gerente decidir cancelar só a venda. Fila da SEFAZ, queda de conexão e token
 * errado não contam: nesses casos a nota ainda pode ser cancelada mais tarde.
 */
export async function desfazerNotaDaVenda(
  vendaId: string,
  justificativa: string
): Promise<{ ok: true; cancelada: boolean } | { ok: false; erro: string; podeManterNota: boolean }> {
  // Nota que aqui consta como recusada pode ter sido autorizada depois de uma
  // queda de conexão; sem perguntar, a venda seria desfeita com a nota valendo.
  const recusadas = await db.notaFiscalEmitida.findMany({
    where: { vendaId, status: "erro_autorizacao" },
    select: { id: true },
  })
  await Promise.all(recusadas.map((n) => atualizarStatusDaNota(n.id)))

  const nota = await db.notaFiscalEmitida.findFirst({
    where: { vendaId, status: { in: ["autorizado", "processando_autorizacao"] } },
    orderBy: { criadaEm: "desc" },
  })
  if (!nota) return { ok: true, cancelada: false }

  /*
   * Nota na fila não pode ser cancelada — nem existe ainda para a SEFAZ. Vale
   * perguntar uma vez, porque o desfecho costuma chegar em segundos e o gerente
   * pode estar cancelando logo depois de fechar.
   */
  if (nota.status === "processando_autorizacao") {
    await atualizarStatusDaNota(nota.id)
    const agora = await db.notaFiscalEmitida.findUnique({ where: { id: nota.id } })

    if (agora?.status === "processando_autorizacao") {
      return {
        ok: false,
        erro: "A nota ainda está sendo autorizada pela SEFAZ — tente cancelar em instantes",
        podeManterNota: false,
      }
    }
    if (agora?.status !== "autorizado") return { ok: true, cancelada: false }
  }

  // A SEFAZ exige 15 caracteres; menos que isso volta como rejeição, depois da
  // viagem.
  const motivo = justificativa.trim().padEnd(15, ".")

  try {
    const resposta = await cancelarNota(nota.loja, nota.modelo as ModeloNota, nota.ref, motivo)
    /*
     * A Focus pode responder 200 com `erro_cancelamento`: a chamada deu certo, e
     * a SEFAZ recusou. Só "cancelado" é cancelado; gravar outra coisa como tal
     * esconderia uma nota que continua valendo.
     */
    if (resposta.status !== "cancelado") {
      return {
        ok: false,
        erro: `A nota ${nota.numero ? `${nota.numero} ` : ""}não pôde ser cancelada: ${
          resposta.mensagem_sefaz || resposta.mensagem || "a SEFAZ não confirmou o cancelamento"
        }`,
        podeManterNota: resposta.status === "erro_cancelamento",
      }
    }
    await db.notaFiscalEmitida.update({
      where: { id: nota.id },
      data: { ...daResposta(resposta), status: "cancelado" },
    })
    return { ok: true, cancelada: true }
  } catch (erro) {
    const detalhe = erro instanceof ErroFocus ? erro.message : "Falha ao falar com a Focus NFe"
    return {
      ok: false,
      erro: `A nota ${nota.numero ? `${nota.numero} ` : ""}não pôde ser cancelada: ${detalhe}`,
      // 4xx é recusa do pedido; 401/403/429 e 5xx são problema de acesso ou da Focus.
      podeManterNota:
        erro instanceof ErroFocus &&
        erro.status >= 400 &&
        erro.status < 500 &&
        ![401, 403, 429].includes(erro.status),
    }
  }
}

export type ResultadoDevolucaoFiscal =
  | { ok: true; notaId: string; status: string }
  | { ok: false; erro: string }

/**
 * A NF-e que documenta a mercadoria que o cliente trouxe de volta.
 *
 * É uma nota de ENTRADA (`tipo_documento: 0`) com finalidade de devolução
 * (`finalidade_emissao: 4`), referenciando a chave da nota original em
 * `notas_referenciadas`. Os três campos vêm da documentação da Focus, não de
 * memória: errar o nome de um deles é uma rejeição que só aparece na SEFAZ.
 *
 * Sempre modelo 55, nunca NFC-e: a nota de consumidor não aceita finalidade de
 * devolução nem documento de entrada. Uma devolução de venda que saiu em NFC-e
 * também vira NF-e aqui, e é assim que tem que ser.
 *
 * EXIGE que a venda original tenha nota autorizada com chave. Sem a chave não
 * há o que referenciar, e uma nota de devolução solta — sem dizer o que está
 * devolvendo — é um documento que o contador não consegue casar com nada.
 * Venda que saiu em cupom não fiscal não gera nota de devolução; o estoque e o
 * dinheiro voltam do mesmo jeito, só não há papel para emitir.
 *
 * ATENÇÃO, e isto é decisão do contador, não do sistema: aqui o destinatário é
 * o CLIENTE que devolveu, e o CFOP vem de `cfopDevolucao` da loja (1202 por
 * padrão). Há escritórios que emitem a nota de entrada com a própria loja nos
 * dois papéis. Antes da primeira emissão de verdade, confirme os dois com quem
 * assina a apuração — o sistema repete o que estiver cadastrado.
 */
export async function emitirDaDevolucao(
  devolucaoId: string,
  { emitidaPor }: { emitidaPor: string }
): Promise<ResultadoDevolucaoFiscal> {
  if (!OBJECT_ID.test(devolucaoId)) return { ok: false, erro: "Devolução inválida" }

  const devolucao = await db.devolucao.findUnique({ where: { id: devolucaoId } })
  if (!devolucao) return { ok: false, erro: "Devolução não encontrada" }
  // Sem venda não há nota de origem, e a de devolução existe para referenciá-la.
  if (!devolucao.vendaId) {
    return { ok: false, erro: "Devolução sem venda não tem nota de origem a referenciar" }
  }
  const vendaId = devolucao.vendaId

  const loja = await db.loja.findUnique({ where: { codigo: devolucao.loja } })
  if (!loja) return { ok: false, erro: `Loja ${devolucao.loja} não cadastrada` }
  if (!loja.emiteNotaFiscal) {
    return { ok: false, erro: `${loja.nome} ainda não emite nota — ligue em Cadastros › Fiscal` }
  }

  const faltando = pendenciasDoEmitente(loja)
  if (faltando.length > 0) {
    return { ok: false, erro: `Cadastro fiscal de ${loja.codigo} incompleto: falta ${faltando.join(", ")}` }
  }

  /*
   * A nota original, que é o que esta referencia. Só serve a que está
   * autorizada e com chave: uma que deu erro, ou que ainda está processando,
   * não existe para a SEFAZ, e referenciá-la derruba esta também.
   */
  const original = await db.notaFiscalEmitida.findFirst({
    where: { vendaId, status: "autorizado", chave: { not: null } },
    orderBy: { criadaEm: "desc" },
  })
  if (!original?.chave) {
    return {
      ok: false,
      erro:
        `A venda #${devolucao.vendaNumero} não tem nota autorizada para referenciar — ` +
        "sem a chave da original não há devolução a emitir. O estoque e o dinheiro já voltaram.",
    }
  }

  const ref = `devolucao-${devolucaoId}`
  const jaEmitida = await db.notaFiscalEmitida.findUnique({ where: { ref } })
  if (jaEmitida && jaEmitida.status !== "erro_autorizacao") {
    return { ok: false, erro: `Esta devolução já tem nota ${jaEmitida.status}` }
  }

  const cliente = devolucao.clienteId
    ? await db.cliente.findUnique({ where: { id: devolucao.clienteId } })
    : null

  /*
   * A venda original, só para saber QUAL item cada devolução está desfazendo.
   *
   * Desde 01/09/2026 (regra VC02-14 da NT 2025.002-RTC) a nota de devolução
   * referencia a original ITEM A ITEM, e não mais só pela chave no cabeçalho —
   * cada item carrega a chave e o número do item correspondente lá. Sem isso a
   * SEFAZ devolve a rejeição 321, "não possui documento fiscal referenciado",
   * mesmo com a chave no cabeçalho preenchida. Foi exatamente o que aconteceu
   * na primeira tentativa.
   *
   * O número do item é a POSIÇÃO na venda: a emissão original numera
   * `numero_item: i + 1` percorrendo `venda.itens` na ordem, e é essa ordem que
   * ficou gravada na nota. Enquanto as duas leituras usarem o mesmo array, elas
   * concordam.
   */
  const vendaOriginal = await db.venda.findUnique({ where: { id: vendaId } })
  if (!vendaOriginal) return { ok: false, erro: "Venda original não encontrada" }
  const numeroDoItemNaOriginal = new Map(
    vendaOriginal.itens.map((item, i) => [item.produtoId, String(i + 1)])
  )

  const produtos = await db.produto.findMany({
    where: { id: { in: devolucao.itens.map((i) => i.produtoId) } },
  })
  const porId = new Map(produtos.map((p) => [p.id, p]))

  const semNcm = devolucao.itens.filter((i) => !porId.get(i.produtoId)?.ncm)
  if (semNcm.length > 0) {
    return {
      ok: false,
      erro: `Sem NCM: ${semNcm.map((i) => i.codigo).join(", ")} — a SEFAZ recusa a nota inteira`,
    }
  }

  const chaveLimpa = original.chave.replace(/\D/g, "")

  const items = devolucao.itens.map((item, i) => {
    const produto = porId.get(item.produtoId)!
    const tributacao = tributacaoDoItem(produto, loja, { devolucao: true })

    return {
      numero_item: i + 1,
      // O item da original que este está desfazendo — ver o comentário acima.
      chave_acesso_dfe_referenciado: chaveLimpa,
      numero_item_dfe_referenciado: numeroDoItemNaOriginal.get(item.produtoId),
      codigo_produto: item.codigo,
      descricao: item.descricao,
      cfop: tributacao.cfop,
      unidade_comercial: item.unidade,
      quantidade_comercial: item.quantidade,
      valor_unitario_comercial: item.preco,
      unidade_tributavel: item.unidade,
      quantidade_tributavel: item.quantidade,
      valor_unitario_tributavel: item.preco,
      valor_bruto: item.subtotal,
      codigo_ncm: produto.ncm!,
      icms_origem: tributacao.origem,
      icms_situacao_tributaria: tributacao.csosn,
      ...(tributacao.cest ? { cest: tributacao.cest } : {}),
      pis_situacao_tributaria: PIS_COFINS_SIMPLES,
      cofins_situacao_tributaria: PIS_COFINS_SIMPLES,
      inclui_no_total: 1,
    }
  })

  /**
   * Quem é o destinatário — e é aqui que mora o caso do balcão.
   *
   * O consumidor final não emite nota: ele não é contribuinte, não tem talão,
   * não tem como documentar a saída da mercadoria da mão dele. Quem documenta a
   * entrada é a loja, e a prática corrente é emitir a NF-e de entrada CONTRA O
   * PRÓPRIO CNPJ — emitente e destinatário são a mesma empresa, porque não há
   * um segundo contribuinte na operação.
   *
   * Com cliente cadastrado, ele vai como destinatário: o documento fica mais
   * completo e a devolução casa com o cadastro dos dois lados.
   *
   * O CPF de quem devolveu, quando se sabe, vai nas informações adicionais em
   * vez do campo de destinatário. Pôr um CPF ali exigiria endereço completo que
   * o balcão não tem — e a Nota Legal do DF, que é de onde esse CPF costuma
   * vir, não faz dele um destinatário de nota de entrada.
   */
  const contraSiMesma = cliente === null

  const destinatario = contraSiMesma
    ? {
        nome_destinatario: ate60(loja.razaoSocial ?? loja.nome),
        cnpj_destinatario: loja.cnpj,
        indicador_inscricao_estadual_destinatario: indicadorDeIe(loja.inscricaoEstadual),
        ...(loja.inscricaoEstadual
          ? { inscricao_estadual_destinatario: loja.inscricaoEstadual }
          : {}),
        logradouro_destinatario: ate60(loja.endereco ?? ""),
        numero_destinatario: "S/N",
        bairro_destinatario: ate60(loja.bairro ?? ""),
        municipio_destinatario: ate60(loja.cidade ?? ""),
        uf_destinatario: loja.uf ?? "DF",
        cep_destinatario: loja.cep ?? "",
        // Entre contribuintes — e aqui a loja é os dois lados — não é consumo final.
        consumidor_final: 0,
      }
    : (() => {
        const documento = (cliente!.cpfCnpj ?? "").replace(/\D/g, "")
        return {
          nome_destinatario: ate60(cliente!.nome),
          ...(documento.length === 14
            ? { cnpj_destinatario: documento }
            : { cpf_destinatario: documento }),
          indicador_inscricao_estadual_destinatario: indicadorDeIe(cliente!.inscricaoEstadual),
          ...(cliente!.inscricaoEstadual && cliente!.inscricaoEstadual !== "ISENTO"
            ? { inscricao_estadual_destinatario: cliente!.inscricaoEstadual }
            : {}),
          logradouro_destinatario: ate60(cliente!.endereco),
          numero_destinatario: ate60(cliente!.numero || "S/N"),
          complemento_destinatario: ate60(cliente!.complemento || undefined),
          bairro_destinatario: ate60(cliente!.bairro),
          municipio_destinatario: ate60(cliente!.cidade),
          uf_destinatario: cliente!.uf,
          cep_destinatario: cliente!.cep,
          consumidor_final: consumidorFinal(cliente!.inscricaoEstadual),
        }
      })()

  /** O CPF ou CNPJ que o consumidor pediu na nota original, quando pediu. */
  const documentoDeQuemDevolveu = limparDocumento(vendaOriginal.cpfNaNota ?? "")

  const payload = {
    data_emissao: dataComFuso(new Date()),
    natureza_operacao: "DEVOLUCAO DE VENDA",
    /* Entrada: a mercadoria está voltando para a loja. */
    tipo_documento: 0,
    /* 4 é devolução de mercadoria na tabela da SEFAZ. */
    finalidade_emissao: 4,
    /*
     * SEM `notas_referenciadas` no cabeçalho, e isto é deliberado.
     *
     * A referência agora vai só no item (`chave_acesso_dfe_referenciado` e
     * `numero_item_dfe_referenciado`). Mandar as duas é a rejeição 1010, "NF-e
     * com referenciamento de documento a nível de nota e a nível de item" — a
     * regra nova SUBSTITUI o cabeçalho, não soma a ele. Só a do cabeçalho é a
     * rejeição 321. As duas tentativas estão no histórico desta devolução.
     */
    presenca_comprador: "1",
    modalidade_frete: FRETE_SEM_TRANSPORTE,
    local_destino: "1",
    cnpj_emitente: loja.cnpj,
    nome_emitente: loja.razaoSocial,
    inscricao_estadual_emitente: loja.inscricaoEstadual,
    // Série: ver a nota longa em `emitirParaVenda`. Quem numera é a Focus,
    // pelo cadastro da empresa no painel dela.
    valor_produtos: devolucao.total,
    valor_total: devolucao.total,
    informacoes_adicionais_contribuinte: [
      ehSimples(loja.regimeTributario) ? AVISO_SIMPLES : "",
      `Devolucao referente a venda ${devolucao.vendaNumero}. Motivo: ${devolucao.motivo}`,
      /*
       * Sem cliente cadastrado a nota sai contra o próprio CNPJ, e aí esta
       * frase é a única coisa no documento que diz de quem a mercadoria veio.
       * O CPF entra quando o consumidor pediu na nota original.
       */
      contraSiMesma
        ? `Devolucao de consumidor final nao contribuinte${documentoDeQuemDevolveu ? `, ${documentoDeQuemDevolveu.length === 14 ? "CNPJ" : "CPF"} ${documentoDeQuemDevolveu}` : " nao identificado"}.`
        : "",
    ]
      .filter(Boolean)
      .join(" "),
    ...destinatario,
    items,
  }

  const ambiente = ambienteFocus()

  const nota = await db.notaFiscalEmitida.upsert({
    where: { ref },
    create: {
      ref,
      modelo: "nfe",
      ambiente,
      loja: devolucao.loja,
      // Sem `vendaId`: a nota é da devolução, não da venda. Preencher ali faria
      // a tela de Vendas mostrar duas notas para a mesma venda, uma delas de
      // entrada — e o botão de cancelar nota pegaria a errada.
      destinatarioNome: contraSiMesma
        ? `${loja.razaoSocial ?? loja.nome} (a própria loja)`
        : cliente!.nome,
      destinatarioCpfCnpj: contraSiMesma
        ? loja.cnpj
        : (cliente!.cpfCnpj ?? "").replace(/\D/g, "") || null,
      valorTotal: devolucao.total,
      observacao: devolucao.motivo,
      emitidaPor,
    },
    update: {
      status: "processando_autorizacao",
      erro: null,
      ambiente,
      emitidaPor,
      valorTotal: devolucao.total,
    },
  })

  try {
    const resposta = await emitirNota(loja.codigo, "nfe", ref, payload)
    const dados = daResposta(resposta)
    await db.notaFiscalEmitida.update({ where: { id: nota.id }, data: dados })
    return { ok: true, notaId: nota.id, status: dados.status }
  } catch (erro) {
    const desfecho = await desfechoDepoisDaFalha(loja.codigo, "nfe", ref, erro)
    if (desfecho) {
      await db.notaFiscalEmitida.update({ where: { id: nota.id }, data: desfecho })
      return { ok: true, notaId: nota.id, status: desfecho.status }
    }

    const mensagem = erro instanceof ErroFocus ? erro.message : "Falha ao falar com a Focus NFe"
    await db.notaFiscalEmitida.update({
      where: { id: nota.id },
      data: { status: "erro_autorizacao", erro: mensagem },
    })
    return { ok: false, erro: mensagem }
  }
}

/** A nota de devolução já emitida, quando houve. */
export function notaDaDevolucao(devolucaoId: string) {
  if (!OBJECT_ID.test(devolucaoId)) return null
  return db.notaFiscalEmitida.findUnique({ where: { ref: `devolucao-${devolucaoId}` } })
}

/* ===================== Devolução de compra ao fornecedor ===================== */

const parserDaCompra = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  // Texto continua texto: CNPJ com zero à esquerda e chave de 44 dígitos não
  // sobrevivem à conversão automática para número.
  parseTagValue: false,
})

/** Um item da nota do fornecedor, como a devolução precisa dele. */
export type ItemDaCompra = {
  /** `nItem` da nota original: é o que a referência item a item aponta. */
  nItem: string
  codigo: string
  descricao: string
  ncm: string
  cest: string | null
  ean: string | null
  eanTributavel: string | null
  unidade: string
  quantidade: number
  valorUnitario: number
  unidadeTributavel: string
  quantidadeTributavel: number
  valorUnitarioTributavel: number
  valorProduto: number
  frete: number
  seguro: number
  desconto: number
  outras: number
  origem: string
  /** CST ou CSOSN que o fornecedor usou — só para saber se havia ST. */
  situacaoIcms: string
  icmsBase: number
  icmsAliquota: number
  icmsValor: number
  stModalidade: string | null
  stMva: number
  stBase: number
  stAliquota: number
  stValor: number
  fcpStBase: number
  fcpStPercentual: number
  fcpStValor: number
  ipiValor: number
}

export type CompraParaDevolver = {
  chave: string
  numero: string
  serie: string
  dataEmissao: string | null
  fornecedor: {
    nome: string
    cnpj: string
    ie: string | null
    logradouro: string
    numero: string
    complemento: string | null
    bairro: string
    municipio: string
    uf: string
    cep: string
  }
  itens: ItemDaCompra[]
}

const numeroDe = (v: unknown) => (v == null || v === "" ? 0 : Number(v))
const textoDe = (v: unknown) => (v == null ? "" : String(v))

/** O XML completo da nota do fornecedor, lido para a devolução. */
export function compraParaDevolver(xml: string): CompraParaDevolver | null {
  const dados: any = parserDaCompra.parse(xml)
  const infNFe = dados?.nfeProc?.NFe?.infNFe ?? dados?.NFe?.infNFe
  if (!infNFe) return null

  const id = textoDe(infNFe["@_Id"])
  const emit = infNFe.emit ?? {}
  const end = emit.enderEmit ?? {}
  const det = infNFe.det
  const itens = Array.isArray(det) ? det : det ? [det] : []

  return {
    chave: id.startsWith("NFe") ? id.slice(3) : id,
    numero: textoDe(infNFe.ide?.nNF),
    serie: textoDe(infNFe.ide?.serie),
    dataEmissao: infNFe.ide?.dhEmi ? textoDe(infNFe.ide.dhEmi) : null,
    fornecedor: {
      nome: textoDe(emit.xNome),
      cnpj: textoDe(emit.CNPJ ?? emit.CPF),
      ie: emit.IE ? textoDe(emit.IE) : null,
      logradouro: textoDe(end.xLgr),
      numero: textoDe(end.nro) || "S/N",
      complemento: end.xCpl ? textoDe(end.xCpl) : null,
      bairro: textoDe(end.xBairro),
      municipio: textoDe(end.xMun),
      uf: textoDe(end.UF),
      cep: textoDe(end.CEP),
    },
    itens: itens.map((item: any, i: number) => {
      const prod = item.prod ?? {}
      // O grupo do ICMS muda de nome com o CST (ICMS00, ICMS10, ICMSSN202…);
      // os campos ficam um nível abaixo.
      const icms: any = Object.values(item.imposto?.ICMS ?? {})[0] ?? {}
      const ipi = item.imposto?.IPI?.IPITrib
      const gtin = (v: unknown) => {
        const t = textoDe(v)
        return t && t !== "SEM GTIN" ? t : null
      }
      return {
        nItem: textoDe(item["@_nItem"]) || String(i + 1),
        codigo: textoDe(prod.cProd),
        descricao: textoDe(prod.xProd),
        ncm: textoDe(prod.NCM),
        cest: prod.CEST ? textoDe(prod.CEST) : null,
        ean: gtin(prod.cEAN),
        eanTributavel: gtin(prod.cEANTrib),
        unidade: textoDe(prod.uCom),
        quantidade: numeroDe(prod.qCom),
        valorUnitario: numeroDe(prod.vUnCom),
        unidadeTributavel: textoDe(prod.uTrib) || textoDe(prod.uCom),
        quantidadeTributavel: numeroDe(prod.qTrib) || numeroDe(prod.qCom),
        valorUnitarioTributavel: numeroDe(prod.vUnTrib) || numeroDe(prod.vUnCom),
        valorProduto: numeroDe(prod.vProd),
        frete: numeroDe(prod.vFrete),
        seguro: numeroDe(prod.vSeg),
        desconto: numeroDe(prod.vDesc),
        outras: numeroDe(prod.vOutro),
        origem: textoDe(icms.orig) || "0",
        situacaoIcms: textoDe(icms.CSOSN ?? icms.CST),
        icmsBase: numeroDe(icms.vBC),
        icmsAliquota: numeroDe(icms.pICMS),
        icmsValor: numeroDe(icms.vICMS),
        stModalidade: icms.modBCST != null ? textoDe(icms.modBCST) : null,
        stMva: numeroDe(icms.pMVAST),
        stBase: numeroDe(icms.vBCST),
        stAliquota: numeroDe(icms.pICMSST),
        stValor: numeroDe(icms.vICMSST),
        fcpStBase: numeroDe(icms.vBCFCPST),
        fcpStPercentual: numeroDe(icms.pFCPST),
        fcpStValor: numeroDe(icms.vFCPST),
        ipiValor: numeroDe(ipi?.vIPI),
      }
    }),
  }
}

/** CST/CSOSN que dizem que a mercadoria veio com ICMS por substituição. */
const SITUACOES_COM_ST = new Set(["10", "30", "60", "70", "201", "202", "203", "500"])

function itemVeioComSt(item: ItemDaCompra) {
  return item.stValor > 0 || SITUACOES_COM_ST.has(item.situacaoIcms)
}

/**
 * CFOP da devolução de compra para revenda: 5202/6202, ou 5411/6411 quando a
 * mercadoria entrou com ICMS-ST. Decisão a confirmar com o contador — é o que
 * a prática comum usa para o Simples.
 */
function cfopDaDevolucaoDeCompra(item: ItemDaCompra, interestadual: boolean) {
  const st = itemVeioComSt(item)
  if (interestadual) return st ? "6411" : "6202"
  return st ? "5411" : "5202"
}

export type LinhaDevolucaoCompra = { nItem: string; quantidade: number }

export type ResultadoDevolucaoCompra =
  | { ok: true; notaId: string; status: string }
  | { ok: false; erro: string }

/** O prefixo do `ref` das devoluções de uma nota recebida. */
export function refDevolucaoCompra(notaRecebidaId: string) {
  return `devcompra-${notaRecebidaId}-`
}

/**
 * A NF-e que devolve ao fornecedor parte (ou toda) a mercadoria de uma nota
 * que ele emitiu contra a loja.
 *
 * Saída (`tipo_documento: 1`), finalidade devolução (`4`), destinatário o
 * fornecedor com os dados do próprio XML dele. Cada item repete código,
 * descrição, NCM e preço da original, referencia o item de lá pela chave e
 * pelo `nItem` (a regra item a item que derrubou a primeira devolução de
 * venda com a rejeição 321), e leva PROPORCIONALMENTE à quantidade devolvida
 * o que o fornecedor destacou: ICMS, ICMS-ST, FCP-ST, IPI (como IPI
 * devolvido), frete, seguro, desconto e outras despesas. Assim o valor da
 * nota bate com o que o fornecedor tem a abater.
 *
 * Não mexe no estoque nem em contas a pagar — escolha da rede: quem baixa a
 * mercadoria e acerta o boleto faz isso à parte.
 */
export async function emitirDevolucaoDeCompra(
  notaRecebidaId: string,
  linhas: LinhaDevolucaoCompra[],
  {
    motivo,
    modalidadeFrete,
    emitidaPor,
  }: { motivo: string; modalidadeFrete: string; emitidaPor: string }
): Promise<ResultadoDevolucaoCompra> {
  if (!OBJECT_ID.test(notaRecebidaId)) return { ok: false, erro: "Nota inválida" }
  const recebida = await db.notaFiscalRecebida.findUnique({ where: { id: notaRecebidaId } })
  if (!recebida) return { ok: false, erro: "Nota não encontrada" }
  if (!recebida.xml || recebida.situacaoXml !== "completa") {
    return { ok: false, erro: "A nota está só com o resumo — sem os itens do XML não há como devolver" }
  }
  const compra = compraParaDevolver(recebida.xml)
  if (!compra || compra.chave.replace(/\D/g, "").length !== 44) {
    return { ok: false, erro: "Não foi possível ler o XML da nota" }
  }

  const loja = await db.loja.findUnique({ where: { codigo: recebida.loja } })
  if (!loja) return { ok: false, erro: `Loja ${recebida.loja} não cadastrada` }
  if (!loja.emiteNotaFiscal) {
    return { ok: false, erro: `${loja.nome} ainda não emite nota — ligue em Cadastros › Fiscal` }
  }
  const faltando = pendenciasDoEmitente(loja)
  if (faltando.length > 0) {
    return { ok: false, erro: `Cadastro fiscal de ${loja.codigo} incompleto: falta ${faltando.join(", ")}` }
  }

  const motivoLimpo = motivo.trim()
  if (!motivoLimpo) return { ok: false, erro: "Informe o motivo da devolução" }
  const frete = modalidadeFreteValida(modalidadeFrete) ? modalidadeFrete : FRETE_SEM_TRANSPORTE

  const porItem = new Map(compra.itens.map((i) => [i.nItem, i]))
  const escolhidas = linhas.filter((l) => Number.isFinite(l.quantidade) && l.quantidade > 0)
  if (escolhidas.length === 0) return { ok: false, erro: "Escolha ao menos um item e a quantidade" }
  for (const linha of escolhidas) {
    const item = porItem.get(linha.nItem)
    if (!item) return { ok: false, erro: `Item ${linha.nItem} não está na nota` }
    if (linha.quantidade > item.quantidade + 1e-9) {
      return {
        ok: false,
        erro: `${item.descricao}: a nota tem ${item.quantidade} ${item.unidade}, não dá para devolver ${linha.quantidade}`,
      }
    }
  }

  const ufDaLoja = (loja.uf ?? "DF").toUpperCase()
  const interestadual = compra.fornecedor.uf.toUpperCase() !== ufDaLoja
  const chave = compra.chave.replace(/\D/g, "")

  const totais = { produtos: 0, frete: 0, seguro: 0, desconto: 0, outras: 0, st: 0, fcpSt: 0, ipi: 0 }

  const items = escolhidas.map((linha, i) => {
    const item = porItem.get(linha.nItem)!
    // A fração da linha original que volta; tudo que é valor segue ela.
    const fracao = item.quantidade > 0 ? linha.quantidade / item.quantidade : 0
    const parte = (valor: number) => arredondar(valor * fracao)

    const valorBruto = arredondar(linha.quantidade * item.valorUnitario)
    const freteItem = parte(item.frete)
    const seguroItem = parte(item.seguro)
    const descontoItem = parte(item.desconto)
    const outrasItem = parte(item.outras)
    const stValor = parte(item.stValor)
    const fcpStValor = parte(item.fcpStValor)
    const ipiDevolvido = parte(item.ipiValor)

    totais.produtos += valorBruto
    totais.frete += freteItem
    totais.seguro += seguroItem
    totais.desconto += descontoItem
    totais.outras += outrasItem
    totais.st += stValor
    totais.fcpSt += fcpStValor
    totais.ipi += ipiDevolvido

    return {
      numero_item: i + 1,
      chave_acesso_dfe_referenciado: chave,
      numero_item_dfe_referenciado: item.nItem,
      codigo_produto: item.codigo,
      descricao: item.descricao,
      // O GTIN repetido da nota do fornecedor; a SEFAZ confere no cadastro GS1.
      codigo_barras_comercial: item.ean ?? "SEM GTIN",
      codigo_barras_tributavel: item.eanTributavel ?? "SEM GTIN",
      cfop: cfopDaDevolucaoDeCompra(item, interestadual),
      codigo_ncm: item.ncm,
      ...(item.cest ? { cest: item.cest } : {}),
      unidade_comercial: item.unidade,
      quantidade_comercial: linha.quantidade,
      valor_unitario_comercial: item.valorUnitario,
      unidade_tributavel: item.unidadeTributavel,
      quantidade_tributavel: Number((item.quantidadeTributavel * fracao).toFixed(4)),
      valor_unitario_tributavel: item.valorUnitarioTributavel,
      valor_bruto: valorBruto,
      ...(freteItem > 0 ? { valor_frete: freteItem } : {}),
      ...(seguroItem > 0 ? { valor_seguro: seguroItem } : {}),
      ...(descontoItem > 0 ? { valor_desconto: descontoItem } : {}),
      ...(outrasItem > 0 ? { valor_outras_despesas: outrasItem } : {}),
      inclui_no_total: 1,
      icms_origem: item.origem,
      // 900: "outros" do Simples, o que permite repetir o ICMS e o ST que o
      // fornecedor destacou.
      icms_situacao_tributaria: "900",
      ...(item.icmsValor > 0
        ? {
            icms_modalidade_base_calculo: 3,
            icms_base_calculo: parte(item.icmsBase),
            icms_aliquota: item.icmsAliquota,
            icms_valor: parte(item.icmsValor),
          }
        : {}),
      ...(stValor > 0
        ? {
            icms_modalidade_base_calculo_st: item.stModalidade ?? "4",
            ...(item.stMva > 0 ? { icms_margem_valor_adicionado_st: item.stMva } : {}),
            icms_base_calculo_st: parte(item.stBase),
            icms_aliquota_st: item.stAliquota,
            icms_valor_st: stValor,
          }
        : {}),
      ...(fcpStValor > 0
        ? {
            fcp_base_calculo_st: parte(item.fcpStBase),
            fcp_percentual_st: item.fcpStPercentual,
            fcp_valor_st: fcpStValor,
          }
        : {}),
      ...(ipiDevolvido > 0
        ? {
            percentual_devolvido: arredondar(fracao * 100),
            valor_ipi_devolvido: ipiDevolvido,
          }
        : {}),
      pis_situacao_tributaria: PIS_COFINS_SIMPLES,
      cofins_situacao_tributaria: PIS_COFINS_SIMPLES,
    }
  })

  for (const chaveTotal of Object.keys(totais) as (keyof typeof totais)[]) {
    totais[chaveTotal] = arredondar(totais[chaveTotal])
  }
  const valorTotal = arredondar(
    totais.produtos + totais.frete + totais.seguro + totais.outras - totais.desconto +
      totais.st + totais.fcpSt + totais.ipi
  )

  const f = compra.fornecedor
  const destinatario = {
    nome_destinatario: ate60(f.nome),
    ...(f.cnpj.length === 14 ? { cnpj_destinatario: f.cnpj } : { cpf_destinatario: f.cnpj }),
    indicador_inscricao_estadual_destinatario: indicadorDeIe(f.ie),
    ...(f.ie && f.ie !== "ISENTO" ? { inscricao_estadual_destinatario: f.ie } : {}),
    logradouro_destinatario: ate60(f.logradouro),
    numero_destinatario: ate60(f.numero),
    ...(f.complemento ? { complemento_destinatario: ate60(f.complemento) } : {}),
    bairro_destinatario: ate60(f.bairro),
    municipio_destinatario: ate60(f.municipio),
    uf_destinatario: f.uf,
    cep_destinatario: f.cep,
    consumidor_final: consumidorFinal(f.ie),
  }

  const dataOriginal = compra.dataEmissao
    ? new Date(compra.dataEmissao).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })
    : ""

  const payload = {
    data_emissao: dataComFuso(new Date()),
    natureza_operacao: "DEVOLUCAO DE COMPRA PARA COMERCIALIZACAO",
    tipo_documento: 1,
    finalidade_emissao: 4,
    // Referência só no item, como na devolução de venda: as duas juntas são a
    // rejeição 1010.
    // 0: "não se aplica" — não há comprador presente numa devolução.
    presenca_comprador: "0",
    modalidade_frete: frete,
    local_destino: interestadual ? "2" : "1",
    cnpj_emitente: loja.cnpj,
    nome_emitente: loja.razaoSocial,
    inscricao_estadual_emitente: loja.inscricaoEstadual,
    valor_produtos: totais.produtos,
    ...(totais.frete > 0 ? { valor_frete: totais.frete } : {}),
    ...(totais.seguro > 0 ? { valor_seguro: totais.seguro } : {}),
    ...(totais.desconto > 0 ? { valor_desconto: totais.desconto } : {}),
    ...(totais.outras > 0 ? { valor_outras_despesas: totais.outras } : {}),
    ...(totais.ipi > 0 ? { valor_ipi_devolvido: totais.ipi } : {}),
    valor_total: valorTotal,
    informacoes_adicionais_contribuinte: [
      ehSimples(loja.regimeTributario) ? AVISO_SIMPLES : "",
      `Devolucao referente a NF-e ${compra.numero}/${compra.serie}${dataOriginal ? ` de ${dataOriginal}` : ""}, chave ${chave}.`,
      `Motivo: ${motivoLimpo}.`,
    ]
      .filter(Boolean)
      .join(" "),
    ...destinatario,
    items,
  }

  /*
   * Uma nota recebida pode ter mais de uma devolução (devolve um item hoje,
   * outro semana que vem). A última que deu erro é reaproveitada — reenviar o
   * mesmo `ref` é o que a Focus espera depois de corrigir —, senão abre a próxima.
   */
  const prefixo = refDevolucaoCompra(notaRecebidaId)
  const anteriores = await db.notaFiscalEmitida.findMany({
    where: { ref: { startsWith: prefixo } },
    orderBy: { criadaEm: "desc" },
  })
  const comErro = anteriores.find((n) => n.status === "erro_autorizacao")
  const ref = comErro?.ref ?? `${prefixo}${anteriores.length + 1}`

  const ambiente = ambienteFocus()
  const nota = await db.notaFiscalEmitida.upsert({
    where: { ref },
    create: {
      ref,
      modelo: "nfe",
      ambiente,
      loja: loja.codigo,
      destinatarioNome: f.nome,
      destinatarioCpfCnpj: f.cnpj,
      valorTotal,
      observacao: motivoLimpo,
      freteModalidade: frete,
      emitidaPor,
    },
    update: {
      status: "processando_autorizacao",
      erro: null,
      ambiente,
      emitidaPor,
      valorTotal,
      observacao: motivoLimpo,
      freteModalidade: frete,
    },
  })

  try {
    const resposta = await emitirNota(loja.codigo, "nfe", ref, payload)
    const dados = daResposta(resposta)
    await db.notaFiscalEmitida.update({ where: { id: nota.id }, data: dados })
    return { ok: true, notaId: nota.id, status: dados.status }
  } catch (erro) {
    const desfecho = await desfechoDepoisDaFalha(loja.codigo, "nfe", ref, erro)
    if (desfecho) {
      await db.notaFiscalEmitida.update({ where: { id: nota.id }, data: desfecho })
      return { ok: true, notaId: nota.id, status: desfecho.status }
    }
    const mensagem = erro instanceof ErroFocus ? erro.message : "Falha ao falar com a Focus NFe"
    await db.notaFiscalEmitida.update({
      where: { id: nota.id },
      data: { status: "erro_autorizacao", erro: mensagem },
    })
    return { ok: false, erro: mensagem }
  }
}

/** As devoluções já emitidas (ou tentadas) de uma nota recebida. */
export function devolucoesDaCompra(notaRecebidaId: string) {
  if (!OBJECT_ID.test(notaRecebidaId)) return Promise.resolve([])
  return db.notaFiscalEmitida.findMany({
    where: { ref: { startsWith: refDevolucaoCompra(notaRecebidaId) } },
    orderBy: { criadaEm: "asc" },
  })
}
