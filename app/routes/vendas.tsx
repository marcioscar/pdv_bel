import { useCallback, useEffect, useRef, useState } from "react"
import { data, Link, useFetcher, useNavigate, useRevalidator, useSearchParams } from "react-router"
import { FileText, Loader2, Printer, Receipt, Repeat, Undo2 } from "lucide-react"

import type { Route } from "./+types/vendas"
import { EmailDaNota } from "~/components/pdv/email-da-nota"
import { Topo } from "~/components/pdv/topo"
import { Badge } from "~/components/ui/badge"
import { Button } from "~/components/ui/button"
import { Kbd } from "~/components/ui/kbd"
import { imprimirDocumento } from "~/lib/impressao"
import { db } from "~/lib/db.server"
import { CobrancaDialogo } from "~/components/pdv/cobranca-dialogo"
import { ItensDaVenda, SituacaoCobrancas } from "~/components/pdv/venda-celulas"
import {
  cancelarCobrancasDaVenda,
  cobrancasDaVenda,
  emitirParaVenda,
  type CobrancaDaVenda,
} from "~/lib/cobranca.server"
import { cancelarVenda } from "~/lib/estoque.server"
import { focusConfigurada, urlDoArquivo } from "~/lib/focus.server"
import { FRETE_SEM_TRANSPORTE, MODALIDADES_FRETE, modeloDaVenda, OBSERVACAO_NOTA_MAXIMO } from "~/lib/fiscal"
import {
  atualizarStatusDaNota,
  desfazerNotaDaVenda,
  emitirDaVenda,
  notasPendentes,
} from "~/lib/nota-fiscal.server"
import { exigirGerente, exigirUsuario } from "~/lib/sessao.server"
import { consultarVendas, lerFiltroVendas, type FiltroVendas } from "~/lib/vendas.server"
import { vendedoresDaLoja } from "~/lib/vendedores.server"
import { Atalho, Campo, ESTILO_CAMPO, Pagina } from "~/components/pdv/filtros"
import { diaAtras, diaDeHoje, PRIMEIRO_DIA, periodoPronto } from "~/lib/dia"
import { Input } from "~/components/ui/input"
import { interpretarValor, moeda } from "~/lib/moeda"
import { ACOES_DE_GERENTE, ehGerente } from "~/lib/permissoes"
import {
  ehTransferenciaEntreLojas,
  FORMA_MISTA,
  FORMAS_PAGAMENTO,
  vendaGeraCobranca,
  rotuloDoPagamento,
  valorDoPixAntecipado,
} from "~/lib/pdv"
import { useAtalhosDeSecao } from "~/lib/navegacao"
import { useRelogio, useTema } from "~/lib/tema"
import { cn } from "~/lib/utils"
import { enviarNotaPorEmail } from "~/lib/nota-email.server"

const OBJECT_ID = /^[0-9a-fA-F]{24}$/

export function meta(_: Route.MetaArgs) {
  return [{ title: "Vendas — BrasSaco" }]
}

export async function loader({ request }: Route.LoaderArgs) {
  const eu = await exigirUsuario(request)

  /**
   * Só as vendas DESTA loja, e a trava é passar a loja da sessão como a única
   * permitida: daí `?loja=` na barra de endereço não tem o que escolher, em vez
   * de depender de alguém lembrar de filtrar na consulta.
   */
  const filtro = lerFiltroVendas(new URL(request.url), [eu.loja])
  const [consulta, vendedores] = await Promise.all([
    consultarVendas(filtro),
    vendedoresDaLoja(eu.loja),
  ])

  /*
   * A nota é assíncrona: sai daqui "processando" e a SEFAZ responde depois. Sem
   * perguntar de novo ao abrir a tela, uma nota autorizada continuaria aparecendo
   * como pendente para sempre. Só as pendentes, e em paralelo — Focus fora do ar
   * não pode impedir a tela de abrir.
   */
  const pendentes = await notasPendentes(eu.loja)
  if (pendentes.length > 0) {
    await Promise.all(pendentes.map((nota) => atualizarStatusDaNota(nota.id)))
  }

  const emitidas = await db.notaFiscalEmitida.findMany({
    where: { vendaId: { in: consulta.vendas.map((venda) => venda.id) } },
    orderBy: { criadaEm: "desc" },
  })

  // O e-mail do cliente de cada venda com nota — o endereço que o botão de
  // enviar já traz preenchido.
  const vendasComNota = await db.venda.findMany({
    where: { id: { in: emitidas.map((n) => n.vendaId).filter((v): v is string => Boolean(v)) } },
    select: { id: true, clienteId: true },
  })
  const clientesDasNotas = await db.cliente.findMany({
    where: {
      id: { in: vendasComNota.map((v) => v.clienteId).filter((c): c is string => Boolean(c)) },
    },
    select: { id: true, email: true },
  })
  const emailPorCliente = new Map(clientesDasNotas.map((c) => [c.id, c.email]))
  const emailPorVenda = new Map(
    vendasComNota.map((v) => [v.id, v.clienteId ? (emailPorCliente.get(v.clienteId) ?? null) : null])
  )

  const notas: Record<string, NotaDaVenda> = {}
  for (const nota of emitidas) {
    if (!nota.vendaId || notas[nota.vendaId]) continue
    notas[nota.vendaId] = {
      id: nota.id,
      modelo: nota.modelo,
      status: nota.status,
      numero: nota.numero,
      // Normaliza na leitura também: as notas gravadas antes de o endereço virar
      // absoluto continuariam apontando para o próprio PDV.
      caminhoDanfe: urlDoArquivo(nota.caminhoDanfe),
      erro: nota.erro,
      emailDoCliente: emailPorVenda.get(nota.vendaId) ?? null,
      emailEnviadoEm: nota.emailEnviadoEm?.toISOString() ?? null,
      emailEnviadoPara: nota.emailEnviadoPara,
      emailEnviadoPor: nota.emailEnviadoPor,
      emailErro: nota.emailErro,
    }
  }

  return {
    eu,
    filtro,
    vendedores,
    notas,
    // A tela só oferece emitir onde faz sentido: loja habilitada e Focus com
    // token. Sem isso, o botão prometeria o que não pode cumprir.
    podeEmitirNota: focusConfigurada() && Boolean(await lojaEmite(eu.loja)),
    ...consulta,
  }
}

async function lojaEmite(codigo: string) {
  const loja = await db.loja.findUnique({
    where: { codigo },
    select: { emiteNotaFiscal: true },
  })
  return loja?.emiteNotaFiscal ?? false
}

export async function action({ request }: Route.ActionArgs) {
  const form = await request.formData()
  const vendaId = String(form.get("vendaId") ?? "")
  const acao = String(form.get("acao") ?? "")

  // Enviar o DANFE e o XML ao cliente: operação de turno, como emitir a nota.
  if (acao === "emailNota") {
    const eu = await exigirUsuario(request)
    const notaId = String(form.get("notaId") ?? "")
    if (!OBJECT_ID.test(notaId)) {
      return data({ ok: false as const, tipo: "emailNota" as const, erro: "Nota inválida" }, { status: 400 })
    }
    const r = await enviarNotaPorEmail({ notaId, para: String(form.get("para") ?? ""), quem: eu.nome })
    return r.ok
      ? { ok: true as const, tipo: "emailNota" as const, para: r.para }
      : data({ ok: false as const, tipo: "emailNota" as const, erro: r.erro }, { status: 400 })
  }

  // Ver/emitir cobrança é operação de turno; cancelar desfaz faturamento e
  // estorna estoque, então é do gerente. A guarda vem antes de qualquer trabalho.
  // Emitir nota e ver cobrança são operação de turno; cancelar desfaz
  // faturamento, e por isso continua sendo do gerente.
  const eu =
    acao === "cobranca" || acao === "nota"
      ? await exigirUsuario(request)
      : await exigirGerente(request, "cancelarVenda")

  if (!OBJECT_ID.test(vendaId)) {
    return data(
      { ok: false as const, tipo: "cancelamento" as const, erro: "Venda inválida" },
      { status: 400 }
    )
  }

  if (acao === "nota") {
    const resultado = await emitirDaVenda(vendaId, {
      emitidaPor: eu.nome,
      extras: {
        freteModalidade: String(form.get("freteModalidade") ?? ""),
        freteValor: interpretarValor(String(form.get("freteValor") ?? "")) ?? 0,
        observacao: String(form.get("observacao") ?? ""),
      },
    })
    return resultado.ok
      ? {
          ok: true as const,
          tipo: "nota" as const,
          mensagem:
            resultado.status === "autorizado"
              ? `${resultado.modelo.toUpperCase()} autorizada`
              : `${resultado.modelo.toUpperCase()} enviada — aguardando a SEFAZ`,
        }
      : data(
          { ok: false as const, tipo: "nota" as const, erro: resultado.erro },
          { status: 400 }
        )
  }

  // Ver/emitir a cobrança de uma venda a prazo.
  if (acao === "cobranca") {
    try {
      const venda = await db.venda.findUnique({
        where: { id: vendaId },
        select: { canceladaEm: true, loja: true },
      })
      if (venda && venda.loja !== eu.loja) {
        return data(
          { ok: false as const, tipo: "cobranca" as const, erro: `Venda de outra loja (${venda.loja})` },
          { status: 400 }
        )
      }

      return {
        ok: true as const,
        tipo: "cobranca" as const,
        // `emitirParaVenda` é idempotente: devolve o que já existe sem chamar o
        // Inter e emite só o que falta — o que cobre um parcelamento cuja emissão
        // parou no meio. Venda cancelada não emite, mas ver o que já saiu vale.
        cobrancas: venda?.canceladaEm
          ? await cobrancasDaVenda(vendaId)
          : await emitirParaVenda(vendaId),
      }
    } catch (erro) {
      return data(
        {
          ok: false as const,
          tipo: "cobranca" as const,
          erro: erro instanceof Error ? erro.message : "Falha ao emitir a cobrança",
        },
        { status: 400 }
      )
    }
  }

  /*
   * A nota vem primeiro, pelo mesmo motivo do boleto: desfazer a venda com a
   * nota de pé deixaria um documento fiscal sem venda, e isso não aparece em
   * tela nenhuma — só na apuração do contador.
   *
   * Recusa da SEFAZ interrompe o cancelamento e devolve a escolha ao gerente:
   * quase sempre é prazo vencido, e aí ele pode cancelar só a venda, para estoque
   * e caixa (pedido do Marcio, 05/11/2026). O servidor tenta a SEFAZ de novo nesse
   * segundo pedido, e a nota só fica de pé se ela recusar outra vez. O campo
   * `notaMantidaNoCancelamento` deixa o caso à vista do contador.
   */
  const numeroDaVenda = await db.venda.findUnique({
    where: { id: vendaId },
    select: { numero: true },
  })
  const nota = await desfazerNotaDaVenda(
    vendaId,
    `Cancelamento da venda ${numeroDaVenda?.numero ?? ""} no PDV por ${eu.nome}`.trim()
  )
  const manterNota = form.get("manterNota") === "1"
  if (!nota.ok && !(manterNota && nota.podeManterNota)) {
    return data(
      {
        ok: false as const,
        tipo: "cancelamento" as const,
        erro: nota.erro,
        podeManterNota: nota.podeManterNota,
      },
      { status: 400 }
    )
  }

  // O boleto é cancelado no Inter ANTES de a venda ser desfeita aqui. Na ordem
  // inversa, uma falha no banco deixaria um boleto vivo numa venda cancelada — e
  // isso não aparece em nenhuma tela. Falhando assim, a venda segue ativa, e a
  // cobrança cancelada aparece como CANCELADO na lista: visível e recuperável.
  const cobrancas = await cancelarCobrancasDaVenda(vendaId)
  if (!cobrancas.ok) {
    return data(
      { ok: false as const, tipo: "cancelamento" as const, erro: cobrancas.erro },
      { status: 400 }
    )
  }

  const resultado = await cancelarVenda(vendaId, eu.loja, eu.nome, nota.ok ? null : nota.erro)
  if (!resultado.ok) {
    return data({ ...resultado, tipo: "cancelamento" as const }, { status: 400 })
  }

  const partes = [
    `${resultado.estornados} ${resultado.estornados === 1 ? "item estornado" : "itens estornados"}`,
  ]
  if (!nota.ok) partes.push("a nota fiscal continua válida na SEFAZ")
  else if (nota.cancelada) partes.push("nota fiscal cancelada na SEFAZ")
  if (cobrancas.canceladas > 0) {
    partes.push(
      `${cobrancas.canceladas} ${cobrancas.canceladas === 1 ? "boleto cancelado" : "boletos cancelados"} no Inter`
    )
  }
  // Só o que o Inter confirmou é dito como cancelado; o resto é dito como o que é.
  if (cobrancas.emAndamento > 0) {
    partes.push(
      `${cobrancas.emAndamento} ${cobrancas.emAndamento === 1 ? "boleto" : "boletos"} em cancelamento no Inter — confira em instantes`
    )
  }

  return {
    ok: true as const,
    tipo: "cancelamento" as const,
    mensagem: `Venda #${resultado.numero} cancelada · ${partes.join(" · ")}`,
  }
}

export default function Vendas({ loaderData }: Route.ComponentProps) {
  const { eu, filtro, vendedores, vendas, total, foraDoPeriodo, paginas, resumo, notas, podeEmitirNota } =
    loaderData
  const podeCancelar = ehGerente(eu.papel)
  const navigate = useNavigate()
  /*
   * Quando o cancelamento em curso é uma TROCA: ao terminar, o carrinho daquela
   * venda volta para o caixa. Guardado à parte do `confirmando` porque as duas
   * coisas passam pelo mesmo diálogo — o que muda é para onde se vai depois.
   */
  const [trocando, setTrocando] = useState<string | null>(null)

  const [params, setParams] = useSearchParams()

  // Os campos digitados vivem em estado porque os atalhos de período os alteram;
  // o efeito os traz de volta ao que a URL diz depois de cada navegação,
  // inclusive a do botão "voltar" do navegador.
  const [campos, setCampos] = useState(filtro)
  useEffect(() => setCampos(filtro), [filtro])

  /** Muda um pedaço do filtro e volta para a primeira página. */
  function aplicar(mudanca: Partial<FiltroVendas>) {
    const proximo = { ...campos, ...mudanca }
    setCampos(proximo)
    // Só filtra com o período inteiro e na ordem: no meio da digitação do ano o
    // campo ainda não é uma data, e o servidor inverteria as pontas.
    if (!periodoPronto(proximo.de, proximo.ate)) return

    const novos = new URLSearchParams()
    novos.set("de", proximo.de)
    novos.set("ate", proximo.ate)
    if (proximo.vendedor) novos.set("vendedor", proximo.vendedor)
    if (proximo.cliente) novos.set("cliente", proximo.cliente)
    if (proximo.numero) novos.set("numero", proximo.numero)
    if (proximo.valor) novos.set("valor", proximo.valor)
    if (proximo.forma) novos.set("forma", proximo.forma)
    if (proximo.nota) novos.set("nota", proximo.nota)
    setParams(novos, { preventScrollReset: true })
  }

  const [indiceAtivo, setIndiceAtivo] = useState(0)
  const [confirmando, setConfirmando] = useState<string | null>(null)
  /** A recusa da SEFAZ que abre a opção de cancelar só a venda. */
  const [recusaDaNota, setRecusaDaNota] = useState<string | null>(null)
  const [comprovante, setComprovante] = useState<{
    vendaNumero: number
    vendaId: string
    cobrancas: CobrancaDaVenda[]
    erro: string | null
    emitindo: boolean
  } | null>(null)
  const [aviso, setAviso] = useState<{ texto: string; tipo: "erro" | "sucesso" } | null>(null)
  // A NF-e passa por um diálogo antes de sair: frete e observação são decisões
  // de quem está vendendo, e depois de autorizada a nota não se corrige.
  const [emitindoNfe, setEmitindoNfe] = useState<string | null>(null)
  /*
   * A recusa da NF-e mora no próprio diálogo: o aviso da barra de status fica
   * atrás dele, e quem clicou em "Emitir" via o botão voltar ao normal sem
   * nenhuma explicação — parecia que nada tinha acontecido.
   */
  const [erroNfe, setErroNfe] = useState<string | null>(null)

  const linhaAtiva = useRef<HTMLTableRowElement>(null)
  const ultimaResposta = useRef<unknown>(null)
  const fetcher = useFetcher<typeof action>()
  const cancelando = fetcher.state !== "idle"

  const { escuro, alternar } = useTema()
  const relogio = useRelogio()
  useAtalhosDeSecao(eu.papel)

  /**
   * A lista se atualiza sozinha a cada 20s.
   *
   * A baixa do boleto chega pelo webhook, direto no banco — a tela não tem como
   * saber sem perguntar. Sem isso o operador via "A_RECEBER" numa cobrança já
   * paga e só descobria dando F5, o que não é comportamento de quem confere caixa.
   */
  const revalidador = useRevalidator()
  const [atualizadoEm, setAtualizadoEm] = useState<string | null>(null)

  useEffect(() => {
    const id = setInterval(() => {
      // Não recarrega no meio de um cancelamento nem com diálogo aberto.
      if (revalidador.state === "idle" && !confirmando && !comprovante) {
        revalidador.revalidate()
      }
    }, 20_000)
    return () => clearInterval(id)
  }, [revalidador, confirmando, comprovante])

  useEffect(() => {
    if (revalidador.state === "idle") {
      setAtualizadoEm(new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }))
    }
  }, [revalidador.state, vendas])

  const ativa = vendas[indiceAtivo]

  useEffect(() => {
    linhaAtiva.current?.scrollIntoView({ block: "nearest" })
  }, [indiceAtivo])

  const avisar = useCallback((texto: string, tipo: "erro" | "sucesso") => {
    setAviso({ texto, tipo })
  }, [])

  useEffect(() => {
    if (!aviso) return
    const id = setTimeout(() => setAviso(null), 5000)
    return () => clearTimeout(id)
  }, [aviso])

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return
    if (ultimaResposta.current === fetcher.data) return
    ultimaResposta.current = fetcher.data

    const resposta = fetcher.data
    // O e-mail da nota tem o próprio fetcher e mostra a resposta ali mesmo.
    if (resposta.tipo === "emailNota") return

    // A cobrança pertence ao comprovante; o cancelamento, à barra de status.
    if (resposta.tipo === "cobranca") {
      const atualizacao = resposta.ok
        ? { cobrancas: resposta.cobrancas, erro: null, emitindo: false }
        : { cobrancas: [], erro: resposta.erro, emitindo: false }
      setComprovante((atual) => (atual === null ? null : { ...atual, ...atualizacao }))
      return
    }

    /*
     * Recusa da SEFAZ num cancelamento comum: o diálogo fica aberto e oferece
     * cancelar só a venda. Na troca, não: o carrinho voltaria ao caixa e a venda
     * nova sairia com outra nota, duas notas para a mesma mercadoria.
     */
    if (
      resposta.tipo === "cancelamento" &&
      !resposta.ok &&
      "podeManterNota" in resposta &&
      resposta.podeManterNota &&
      !trocando
    ) {
      setRecusaDaNota(resposta.erro)
      return
    }

    setConfirmando(null)
    setRecusaDaNota(null)
    if (resposta.tipo === "nota" && resposta.ok) setEmitindoNfe(null)
    if (resposta.tipo === "nota" && !resposta.ok) setErroNfe(resposta.erro)
    avisar(
      resposta.ok ? resposta.mensagem : resposta.erro,
      resposta.ok ? "sucesso" : "erro"
    )

    /*
     * A troca só continua se o cancelamento passou. Quando a SEFAZ recusa —
     * quase sempre prazo vencido —, a venda fica de pé e mandar o operador para
     * o caixa com o carrinho pronto seria convidá-lo a vender de novo uma coisa
     * que não foi desfeita. O aviso da recusa já está na tela; daqui o caminho
     * é o botão Devolver.
     */
    const paraTrocar = trocando
    setTrocando(null)
    if (paraTrocar && resposta.ok && resposta.tipo !== "nota") {
      navigate(`/?repetir=${paraTrocar}`)
    }
  }, [fetcher.state, fetcher.data, avisar, trocando, navigate])

  /**
   * Emite a nota da venda selecionada.
   *
   * O modelo não é escolha de quem clica aqui: é o que ficou gravado na venda
   * (escolhido no F7 do caixa) ou, sem isso, o padrão — cliente empresa e venda
   * a prazo de NF-e, o resto do balcão de NFC-e.
   */
  const emitirNotaFiscal = useCallback(() => {
    if (!ativa || cancelando) return
    if (ativa.canceladaEm) {
      avisar(`Venda #${ativa.numero} está cancelada`, "erro")
      return
    }

    const jaTem = notas[ativa.id]
    if (jaTem?.caminhoDanfe && jaTem.status === "autorizado") {
      window.open(jaTem.caminhoDanfe, "_blank", "noopener")
      return
    }

    // NFC-e sai direto: não tem frete nem observação, e o cliente está esperando.
    if (modeloDaVenda(ativa) === "nfce") {
      fetcher.submit({ acao: "nota", vendaId: ativa.id }, { method: "post" })
      return
    }

    setErroNfe(null)
    setEmitindoNfe(ativa.id)
  }, [ativa, cancelando, avisar, fetcher, notas])

  const verCobranca = useCallback(() => {
    if (!ativa || cancelando) return
    if (!vendaGeraCobranca(ativa)) {
      avisar("Só venda a prazo ou Pix na entrega tem cobrança", "erro")
      return
    }
    // Emitir boleto de venda cancelada cobraria o cliente por algo desfeito.
    // Ver uma cobrança que já existe continua liberado.
    if (ativa.canceladaEm && ativa.cobrancas.length === 0) {
      avisar(`Venda #${ativa.numero} está cancelada`, "erro")
      return
    }
    setComprovante({
      vendaNumero: ativa.numero,
      vendaId: ativa.id,
      cobrancas: [],
      erro: null,
      // Sem cobrança ainda, o action emite; com cobrança, só devolve a existente.
      emitindo: true,
    })
    fetcher.submit({ vendaId: ativa.id, acao: "cobranca" }, { method: "post" })
  }, [ativa, avisar, cancelando, fetcher])

  /**
   * A troca: cancela a venda e devolve o carrinho ao caixa.
   *
   * Não é operação nova — é o cancelamento de sempre seguido do `?repetir=`,
   * que já existia para "manda o de sempre". Aqui ele serve a outra pergunta e
   * é a mesma mecânica: o carrinho volta, o operador tira o que o cliente
   * trouxe e põe o que ele vai levar, e a diferença se acerta no fechamento
   * como em qualquer venda.
   *
   * Vale enquanto a SEFAZ aceitar cancelar. Passado o prazo, quem serve é a
   * devolução — e é o cancelamento que recusa, com a mensagem da SEFAZ, em vez
   * de este botão fingir que sabe o prazo de cor.
   */
  const trocar = useCallback(
    (vendaId: string) => {
      if (cancelando) return
      setTrocando(vendaId)
      setConfirmando(vendaId)
    },
    [cancelando]
  )

  const pedirCancelamento = useCallback(() => {
    if (!ativa || cancelando) return
    // Espelha exigirGerente: o operador recebe o motivo, não um 403 seco.
    if (!podeCancelar) {
      avisar(ACOES_DE_GERENTE.cancelarVenda, "erro")
      return
    }
    if (ativa.canceladaEm) {
      avisar(`Venda #${ativa.numero} já está cancelada`, "erro")
      return
    }
    // Cancelar estorna estoque; exige uma segunda confirmação deliberada.
    setRecusaDaNota(null)
    setConfirmando(ativa.id)
  }, [ativa, avisar, cancelando, podeCancelar])

  const confirmarCancelamento = useCallback(() => {
    if (!confirmando) return
    fetcher.submit({ vendaId: confirmando }, { method: "post" })
  }, [confirmando, fetcher])

  const cancelarSoAVenda = useCallback(() => {
    if (!confirmando) return
    fetcher.submit({ vendaId: confirmando, manterNota: "1" }, { method: "post" })
  }, [confirmando, fetcher])

  const voltarDoCancelamento = useCallback(() => {
    setConfirmando(null)
    setRecusaDaNota(null)
    setTrocando(null)
  }, [])

  useEffect(() => {
    function aoTeclar(evento: KeyboardEvent) {
      const { key, ctrlKey, shiftKey, altKey } = evento

      if (ctrlKey && !shiftKey && !altKey && key === "F6") {
        evento.preventDefault()
        alternar()
        return
      }

      // Ctrl+F1..F3 navegam (ver ~/lib/navegacao); o resto é sem modificador.
      if (ctrlKey || altKey || evento.metaKey) return

      if (comprovante) {
        if (key === "Escape" || key === "Enter") {
          evento.preventDefault()
          if (!comprovante.emitindo) setComprovante(null)
        }
        return
      }

      if (confirmando) {
        if (key === "Enter") {
          evento.preventDefault()
          // Deixar a nota valendo pede o clique: um segundo Enter apressado, logo
          // depois da recusa, não pode decidir isso.
          if (!recusaDaNota) confirmarCancelamento()
        } else if (key === "Escape") {
          evento.preventDefault()
          voltarDoCancelamento()
        }
        return
      }

      /**
       * Com um campo de filtro em foco, o teclado é dele.
       *
       * Sem isto a seta moveria a linha selecionada em vez do cursor, e —
       * pior — Delete tentaria CANCELAR a venda selecionada enquanto se apaga
       * um dígito do valor procurado.
       */
      const alvo = evento.target
      if (
        alvo instanceof HTMLInputElement ||
        alvo instanceof HTMLSelectElement ||
        alvo instanceof HTMLTextAreaElement
      ) {
        return
      }

      if (key === "ArrowDown" || key === "ArrowUp") {
        evento.preventDefault()
        const delta = key === "ArrowDown" ? 1 : -1
        setIndiceAtivo((atual) =>
          Math.min(Math.max(atual + delta, 0), Math.max(vendas.length - 1, 0))
        )
        return
      }

      if (key === "F8") {
        evento.preventDefault()
        verCobranca()
        return
      }

      if (key === "F9" || key === "Delete") {
        evento.preventDefault()
        pedirCancelamento()
      }
    }

    window.addEventListener("keydown", aoTeclar)
    return () => window.removeEventListener("keydown", aoTeclar)
  }, [
    alternar,
    comprovante,
    confirmando,
    confirmarCancelamento,
    recusaDaNota,
    voltarDoCancelamento,
    pedirCancelamento,
    verCobranca,
    vendas.length,
  ])

  const vendaConfirmando = vendas.find((venda) => venda.id === confirmando)
  const vendaEmitindoNfe = vendas.find((venda) => venda.id === emitindoNfe)

  return (
    <main className="relative flex h-screen flex-col overflow-hidden bg-card text-foreground">
      <Topo
        operador={eu.nome}
        papel={eu.papel}
        usuarioId={eu.id}
        loja={eu.loja}
        lojasPermitidas={eu.lojasPermitidas.length}
        relogio={relogio}
        escuro={escuro}
        onAlternarTema={alternar}
      >
        <span>
          <b className="font-semibold text-foreground">{resumo.vendas}</b>{" "}
          {resumo.vendas === 1 ? "venda" : "vendas"} ·{" "}
          <b className="font-semibold text-foreground">{moeda(resumo.faturamento)}</b>
          {resumo.canceladas > 0
            ? ` · ${resumo.canceladas} ${resumo.canceladas === 1 ? "cancelada" : "canceladas"}`
            : ""}
        </span>
      </Topo>

      <div className="flex flex-wrap items-end gap-2 border-b border-border px-5 py-2.5">
        <Campo rotulo="De">
          <input
            type="date"
            value={campos.de}
            onChange={(e) => aplicar({ de: e.target.value })}
            className={ESTILO_CAMPO}
          />
        </Campo>
        <Campo rotulo="Até">
          <input
            type="date"
            value={campos.ate}
            onChange={(e) => aplicar({ ate: e.target.value })}
            className={ESTILO_CAMPO}
          />
        </Campo>

        <Campo rotulo="Vendedor">
          <select
            value={campos.vendedor}
            onChange={(e) => aplicar({ vendedor: e.target.value })}
            className={cn(ESTILO_CAMPO, "w-36")}
          >
            <option value="">Todos</option>
            {vendedores.map((v) => (
              <option key={v.id} value={v.id}>
                {v.nome}
              </option>
            ))}
          </select>
        </Campo>

        <Campo rotulo="Cliente">
          <Input
            value={campos.cliente}
            onChange={(e) => setCampos({ ...campos, cliente: e.target.value })}
            onBlur={(e) => aplicar({ cliente: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") aplicar({ cliente: e.currentTarget.value })
            }}
            placeholder="nome ou CPF/CNPJ"
            className="h-8 w-44 text-xs"
          />
        </Campo>

        <Campo rotulo="Nº">
          <Input
            value={campos.numero}
            onChange={(e) => setCampos({ ...campos, numero: e.target.value })}
            onBlur={(e) => aplicar({ numero: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") aplicar({ numero: e.currentTarget.value })
            }}
            className="h-8 w-20 font-mono text-xs"
          />
        </Campo>

        <Campo rotulo="Valor">
          <Input
            value={campos.valor}
            onChange={(e) => setCampos({ ...campos, valor: e.target.value })}
            onBlur={(e) => aplicar({ valor: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") aplicar({ valor: e.currentTarget.value })
            }}
            placeholder="127,50"
            className="h-8 w-24 text-right font-mono text-xs"
          />
        </Campo>

        <Campo rotulo="Forma">
          <select
            value={campos.forma}
            onChange={(e) => aplicar({ forma: e.target.value })}
            className={cn(ESTILO_CAMPO, "w-28")}
          >
            <option value="">Todas</option>
            {FORMAS_PAGAMENTO.map((f) => (
              <option key={f.id} value={f.id}>
                {f.rotulo}
              </option>
            ))}
          </select>
        </Campo>

        {/*
          "Sem nota" é a pergunta de quem vai atrás do que ficou pendente: o
          cliente fechou com cupom e voltou pedindo a nota, ou a SEFAZ recusou e
          ninguém reemitiu. Sem este filtro dava para achar olhando as linhas
          sem selo — serve para o dia, não para varrer um mês.
        */}
        <Campo rotulo="Nota">
          <select
            value={campos.nota}
            onChange={(e) => aplicar({ nota: e.target.value as FiltroVendas["nota"] })}
            className={cn(ESTILO_CAMPO, "w-28")}
          >
            <option value="">Todas</option>
            <option value="sem">Sem nota</option>
            <option value="com">Com nota</option>
          </select>
        </Campo>

        <div className="flex gap-1.5">
          <Atalho rotulo="Hoje" onClick={() => aplicar({ de: diaDeHoje(), ate: diaDeHoje() })} />
          <Atalho rotulo="7 dias" onClick={() => aplicar({ de: diaAtras(6), ate: diaDeHoje() })} />
          <Atalho rotulo="30 dias" onClick={() => aplicar({ de: diaAtras(29), ate: diaDeHoje() })} />
          <Atalho
            rotulo="Limpar"
            onClick={() =>
              aplicar({
                de: diaAtras(6),
                ate: diaDeHoje(),
                vendedor: "",
                cliente: "",
                numero: "",
                valor: "",
                forma: "",
              })
            }
          />
        </div>

        {/* A devolução sem venda mora aqui porque é aqui que se procura a
            venda — e é quando ela não aparece que este botão serve. */}
        <Button
          render={<Link to="/devolucoes/nova" />}
          nativeButton={false}
          size="sm"
          variant="outline"
          className="ml-auto rounded-lg"
        >
          <Undo2 className="size-4" /> Devolução sem venda
        </Button>
      </div>

      {/* Quanto cada um vendeu no que está filtrado — é o que responde "quanto
          o Marcelo vendeu essa semana" sem sair da tela do turno. */}
      {resumo.porVendedor.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-border bg-muted/30 px-5 py-2 text-xs">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Por vendedor
          </span>
          {resumo.porVendedor.map((linha) => (
            <button
              key={linha.vendedorId ?? "sem"}
              type="button"
              // Clicar filtra por ele: a pergunta seguinte a "quanto vendeu" é
              // quase sempre "quais foram".
              onClick={() => aplicar({ vendedor: linha.vendedorId ?? "" })}
              disabled={!linha.vendedorId}
              className={cn(
                "rounded px-1.5 py-0.5",
                linha.vendedorId && "hover:bg-accent",
                campos.vendedor === linha.vendedorId && "bg-accent"
              )}
            >
              <span className="font-medium">{linha.nome}</span>{" "}
              <span className="font-mono tabular-nums">{moeda(linha.faturamento)}</span>{" "}
              <span className="text-muted-foreground">
                ({linha.vendas} {linha.vendas === 1 ? "venda" : "vendas"})
              </span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex-1 overflow-y-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10 bg-card">
                <tr className="border-b border-border text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <th scope="col" className="w-20 px-5 py-2.5 text-left font-semibold">
                    Venda
                  </th>
                  <th scope="col" className="px-2 py-2.5 text-left font-semibold">
                    Quando
                  </th>
                  <th scope="col" className="px-2 py-2.5 text-left font-semibold">
                    Cliente
                  </th>
                  <th scope="col" className="px-2 py-2.5 text-left font-semibold">
                    Itens
                  </th>
                  <th scope="col" className="w-28 px-2 py-2.5 text-left font-semibold">
                    Vendedor
                  </th>
                  <th scope="col" className="w-24 px-2 py-2.5 text-left font-semibold">
                    Forma
                  </th>
                  <th scope="col" className="w-28 px-2 py-2.5 text-right font-semibold">
                    Total
                  </th>
                  <th scope="col" className="w-44 px-2 py-2.5 text-left font-semibold">
                    Pagamento
                  </th>
                  <th scope="col" className="w-28 px-5 py-2.5 text-left font-semibold">
                    Situação
                  </th>
                </tr>
              </thead>
              <tbody>
                {vendas.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="px-5 py-16 text-center">
                      <Receipt
                        className="mx-auto size-10 text-muted-foreground/40"
                        aria-hidden
                      />
                      <p className="mt-3 text-sm text-muted-foreground">
                        Nenhuma venda no filtro.
                      </p>
                      {/* Achar nada por causa da data é a frustração clássica de
                          tela com filtro: quem procura por valor ou cliente não
                          sabe de que dia a venda é. */}
                      {foraDoPeriodo > 0 ? (
                        <button
                          type="button"
                          onClick={() => aplicar({ de: PRIMEIRO_DIA, ate: diaDeHoje() })}
                          className="mt-1 text-xs text-amber-600 underline underline-offset-2 dark:text-amber-500"
                        >
                          {foraDoPeriodo} fora do período — procurar em tudo
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ) : (
                  vendas.map((venda, indice) => {
                    const selecionada = indice === indiceAtivo
                    const cancelada = Boolean(venda.canceladaEm)
                    return (
                      <tr
                        key={venda.id}
                        ref={selecionada ? linhaAtiva : undefined}
                        onClick={() => setIndiceAtivo(indice)}
                        aria-current={selecionada ? "true" : undefined}
                        className={cn(
                          "cursor-default border-b border-border transition-colors",
                          selecionada
                            ? "bg-accent shadow-[inset_3px_0_0_var(--primary)]"
                            : "hover:bg-muted/40",
                          cancelada && "opacity-60"
                        )}
                      >
                        <td className="px-5 py-2.5 font-mono font-semibold tabular-nums">
                          #{venda.numero}
                        </td>
                        <td className="px-2 py-2.5 font-mono text-xs text-muted-foreground tabular-nums">
                          {new Date(venda.criadaEm).toLocaleString("pt-BR", {
                            dateStyle: "short",
                            timeStyle: "short",
                          })}
                        </td>
                        <td className="max-w-[14rem] truncate px-2 py-2.5 text-xs">
                          {venda.clienteNome ?? (
                            <span className="text-muted-foreground">Consumidor Final</span>
                          )}
                        </td>
                        <td className="px-2 py-2">
                          <ItensDaVenda itens={venda.itens} />
                        </td>
                        <td className="px-2 py-2.5 text-xs">
                          {venda.vendedorNome ?? (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="px-2 py-2.5 text-xs">
                          {rotuloDoPagamento(venda, moeda)}
                        </td>
                        <td
                          className={cn(
                            "px-2 py-2.5 text-right font-mono font-medium tabular-nums",
                            cancelada && "line-through"
                          )}
                        >
                          {moeda(venda.total)}
                        </td>
                        <td className="px-2 py-2.5">
                          {/* Distingue pagamento CONFIRMADO pelo banco de pagamento
                              apenas declarado no caixa. Sem isso, uma venda em Pix
                              verificada ficava igual a uma só marcada como Pix. */}
                          {valorDoPixAntecipado(venda) > 0 ? (
                            <span
                              className="text-xs text-muted-foreground"
                              title={`Pago por ${venda.pixPagador ?? "?"} — declarado no caixa`}
                            >
                              {venda.pixConferidoEm ? "conferido" : "não conferido"}
                            </span>
                          ) : venda.forma === "pix" || (venda.forma === FORMA_MISTA && venda.pixTxid) ? (
                            venda.pixPagoEm ? (
                              <span className="flex items-center gap-1.5">
                                <Badge className="text-[10px]">pago</Badge>
                                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                                  {new Date(venda.pixPagoEm).toLocaleTimeString("pt-BR", {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                  })}
                                </span>
                                {/* O cliente costuma pedir depois — principalmente
                                    quem pagou por outra pessoa. */}
                                <BotaoComprovantePix vendaId={venda.id} />
                              </span>
                            ) : (
                              <span
                                className="text-xs text-muted-foreground"
                                title="Registrada como Pix sem confirmação do banco"
                              >
                                não confirmado
                              </span>
                            )
                          ) : !vendaGeraCobranca(venda) ? (
                            <span className="text-xs text-muted-foreground">—</span>
                          ) : (
                            <SituacaoCobrancas cobrancas={venda.cobrancas} forma={venda.forma} />
                          )}
                        </td>
                        <td className="px-5 py-2.5">
                          {cancelada ? (
                            <Badge variant="destructive" className="text-[10px]">
                              cancelada
                            </Badge>
                          ) : (
                            <SeloDaNota nota={notas[venda.id]} />
                          )}
                        </td>
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>

            {paginas > 1 ? (
              <div className="flex items-center gap-3 border-t border-border px-5 py-2 text-xs text-muted-foreground">
                <Pagina params={params} para={filtro.pagina - 1} ativa={filtro.pagina > 1}>
                  ‹ Anteriores
                </Pagina>
                <span className="font-mono tabular-nums">
                  página {filtro.pagina} de {paginas} · {total} no filtro
                </span>
                <Pagina params={params} para={filtro.pagina + 1} ativa={filtro.pagina < paginas}>
                  Próximas ›
                </Pagina>
              </div>
            ) : null}
          </div>

          <div className="flex items-center justify-between border-t border-border px-5 py-3">
            <div className="flex items-center gap-2">
              {podeEmitirNota ? (
                <BotaoNota
                  nota={ativa ? notas[ativa.id] : undefined}
                  modelo={ativa ? modeloDaVenda(ativa) : "nfce"}
                  desabilitado={!ativa || Boolean(ativa?.canceladaEm) || cancelando}
                  onClick={emitirNotaFiscal}
                />
              ) : null}
              <BotaoReimprimirCupom vendaId={ativa?.id ?? null} />
              {ativa && notas[ativa.id]?.status === "autorizado" ? (
                <EmailDaNota key={notas[ativa.id].id} nota={notas[ativa.id]} />
              ) : null}
              <Button
                type="button"
                tabIndex={-1}
                variant="outline"
                size="sm"
                // Espelha a guarda de verCobranca: não oferecer o que será recusado.
                disabled={
                  !ativa ||
                  !vendaGeraCobranca(ativa) ||
                  cancelando ||
                  Boolean(ativa.canceladaEm && ativa.cobrancas.length === 0)
                }
                onClick={verCobranca}
                className="rounded-lg"
              >
                <Kbd>F8</Kbd>
                {!ativa || ativa.cobrancas.length === 0
                  ? "Emitir boleto"
                  : ativa.cobrancas.length > 1
                    ? `Ver ${ativa.cobrancas.length} boletos`
                    : "Ver boleto"}
              </Button>
              {/*
                Devolver e trocar são as duas saídas para "o cliente voltou com a
                mercadoria", e a diferença é o prazo.

                TROCAR cancela a venda e devolve o carrinho ao caixa, para o
                operador tirar o que voltou e pôr o que vai. Só serve enquanto a
                SEFAZ ainda aceita cancelar — minutos na NFC-e, 24 horas na NF-e.

                DEVOLVER é para depois disso: a venda fica de pé, volta só o que
                o cliente trouxe, e sai nota de entrada referenciando a original.

                Os dois ficam ao lado do cancelar porque é a mesma pergunta que
                traz alguém a esta tela — achar a venda e desfazer parte dela.

                Trocar é do gerente, porque cancela a venda.

                O botão Devolver SAIU desta barra (pedido do Marcio, 04/11/2026).
                A rota /vendas/:id/devolucao continua existindo; a devolução sem
                venda segue no botão do topo.
              */}
              {podeCancelar ? (
                <Button
                  type="button"
                  tabIndex={-1}
                  variant="outline"
                  size="sm"
                  disabled={!ativa || Boolean(ativa?.canceladaEm) || cancelando}
                  title="Cancela esta venda e devolve os itens ao caixa, para refazer com o que o cliente leva"
                  onClick={() => ativa && trocar(ativa.id)}
                  className="rounded-lg"
                >
                  <Repeat className="size-4" /> Trocar
                </Button>
              ) : null}
              {podeCancelar ? (
                <Button
                  type="button"
                  tabIndex={-1}
                  variant="destructive"
                  size="sm"
                  disabled={!ativa || Boolean(ativa?.canceladaEm) || cancelando}
                  onClick={pedirCancelamento}
                  className="rounded-lg"
                >
                  <Kbd>F9</Kbd> Cancelar venda
                </Button>
              ) : null}
              <span className="ml-1 text-xs text-muted-foreground">
                <Kbd>↑</Kbd> <Kbd>↓</Kbd> escolhe a venda ·{" "}
                {podeCancelar
                  ? "o cancelamento estorna o estoque (menos a transferência, que não baixou nada)"
                  : "cancelamento é do gerente"}{" "}
                {atualizadoEm ? (
                  <span className="ml-2 font-mono text-[11px] tabular-nums">
                    · atualizado {atualizadoEm}
                  </span>
                ) : null}
              </span>
            </div>

            {aviso ? (
              <span
                className={cn(
                  "text-xs font-medium",
                  aviso.tipo === "erro" ? "text-destructive" : "text-foreground"
                )}
                role="status"
              >
                {aviso.texto}
              </span>
            ) : null}
          </div>
        </section>
      </div>

      {comprovante ? (
        <CobrancaDialogo
          vendaNumero={comprovante.vendaNumero}
          vendaId={comprovante.vendaId}
          cobrancas={comprovante.cobrancas}
          erro={comprovante.erro}
          emitindo={comprovante.emitindo}
          onFechar={() => setComprovante(null)}
        />
      ) : null}

      {vendaEmitindoNfe ? (
        <DialogoNfe
          venda={vendaEmitindoNfe}
          enviando={cancelando}
          erro={erroNfe}
          onFechar={() => setEmitindoNfe(null)}
          onEmitir={(dados) => {
            setErroNfe(null)
            fetcher.submit(
              { acao: "nota", vendaId: vendaEmitindoNfe.id, ...dados },
              { method: "post" }
            )
          }}
        />
      ) : null}

      {vendaConfirmando ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirmar cancelamento"
          className="absolute inset-0 z-30 flex items-center justify-center bg-background/80 p-8 backdrop-blur-sm"
        >
          {recusaDaNota ? (
            <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-xl">
              <h2 className="text-base font-semibold">
                A SEFAZ não cancelou a nota da venda #{vendaConfirmando.numero}
              </h2>
              <p className="mt-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {recusaDaNota}
              </p>
              <p className="mt-3 text-sm text-muted-foreground">
                Você pode cancelar só a venda: ela sai do caixa e do faturamento,
                e os itens voltam para o estoque.{" "}
                <b className="font-semibold text-foreground">
                  A nota continua válida na SEFAZ
                </b>{" "}
                e segue na apuração do contador.
              </p>
              <div className="mt-5 flex justify-end gap-2">
                <Button
                  type="button"
                  tabIndex={-1}
                  variant="outline"
                  onClick={voltarDoCancelamento}
                  className="rounded-lg"
                >
                  <Kbd>Esc</Kbd> Voltar
                </Button>
                <Button
                  type="button"
                  tabIndex={-1}
                  variant="destructive"
                  disabled={cancelando}
                  onClick={cancelarSoAVenda}
                  className="rounded-lg"
                >
                  {cancelando ? "Cancelando…" : "Cancelar só a venda"}
                </Button>
              </div>
            </div>
          ) : (
          <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-xl">
            <h2 className="text-base font-semibold">
              {trocando
                ? `Trocar a venda #${vendaConfirmando.numero}?`
                : `Cancelar a venda #${vendaConfirmando.numero}?`}
            </h2>
            <p className="mt-2 text-sm text-muted-foreground">
              {moeda(vendaConfirmando.total)} em{" "}
              {FORMAS_PAGAMENTO.find((f) => f.id === vendaConfirmando.forma)?.rotulo}.{" "}
              {/*
                Nada volta para o estoque quando nada saiu. A transferência
                entre lojas não baixou saldo — quem baixou foi o documento de
                transferência —, e prometer a devolução aqui faria o gerente
                cancelar esperando um estorno que não vem, e conferir a
                prateleira atrás de mercadoria que nunca se moveu por esta via.
              */}
              {ehTransferenciaEntreLojas(vendaConfirmando.forma)
                ? "Nada volta para o estoque: esta saída não baixou saldo — quem move a mercadoria é a transferência."
                : `${
                    vendaConfirmando.itens.length === 1
                      ? "O item volta"
                      : `Os ${vendaConfirmando.itens.length} itens voltam`
                  } para o estoque.`}{" "}
              A venda não é apagada — fica marcada como cancelada.
              {trocando ? (
                <>
                  {" "}
                  <b className="font-semibold text-foreground">
                    Os itens voltam para o caixa
                  </b>{" "}
                  — tire o que o cliente trouxe, ponha o que ele leva e feche a venda
                  nova.
                </>
              ) : null}
              {vendaConfirmando.cobrancas.length > 0 ? (
                <>
                  {" "}
                  <b className="font-semibold text-foreground">
                    {vendaConfirmando.cobrancas.length === 1
                      ? "O boleto será cancelado no Inter"
                      : `Os ${vendaConfirmando.cobrancas.length} boletos serão cancelados no Inter`}
                  </b>{" "}
                  — se algum já estiver pago, o cancelamento é recusado.
                </>
              ) : null}
              {notas[vendaConfirmando.id]?.status === "autorizado" ? (
                <>
                  {" "}
                  <b className="font-semibold text-foreground">
                    A {notas[vendaConfirmando.id].modelo === "nfe" ? "NF-e" : "NFC-e"}{" "}
                    {notas[vendaConfirmando.id].numero} será cancelada na SEFAZ
                  </b>{" "}
                  {trocando
                    ? " — passado o prazo dela, a troca é recusada e a venda continua de pé."
                    : " — passado o prazo dela, a próxima tela oferece cancelar só a venda."}
                </>
              ) : null}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <Button
                type="button"
                tabIndex={-1}
                variant="outline"
                onClick={voltarDoCancelamento}
                className="rounded-lg"
              >
                <Kbd>Esc</Kbd> Voltar
              </Button>
              <Button
                type="button"
                tabIndex={-1}
                variant="destructive"
                disabled={cancelando}
                onClick={confirmarCancelamento}
                className="rounded-lg"
              >
                {cancelando ? "Cancelando…" : "Confirmar"}
                {cancelando ? null : <Kbd>Enter</Kbd>}
              </Button>
            </div>
          </div>
          )}
        </div>
      ) : null}
    </main>
  )
}


/**
 * O que a NF-e precisa saber e a venda não conta.
 *
 * Frete e observação só existem aqui porque não têm como ser adivinhados: a
 * modalidade diz quem responde pelo transporte perante o fisco, e a observação é
 * o recado que vai impresso na nota. Depois de autorizada não se corrige nem uma
 * coisa nem outra — daí perguntar antes, e não depois.
 */
function DialogoNfe({
  venda,
  enviando,
  erro,
  onFechar,
  onEmitir,
}: {
  venda: { numero: number; total: number; clienteNome: string | null; observacaoNota: string | null }
  enviando: boolean
  erro: string | null
  onFechar: () => void
  onEmitir: (dados: { freteModalidade: string; freteValor: string; observacao: string }) => void
}) {
  const [freteModalidade, setFreteModalidade] = useState(FRETE_SEM_TRANSPORTE)
  const [freteValor, setFreteValor] = useState("")
  // Abre com o que foi digitado no caixa: a nota recusada volta para cá, e o
  // recado não pode sumir sem aviso na segunda tentativa.
  const [observacao, setObservacao] = useState(venda.observacaoNota ?? "")

  const primeiroCampo = useRef<HTMLSelectElement>(null)
  useEffect(() => primeiroCampo.current?.focus(), [])

  const cobrado = interpretarValor(freteValor) ?? 0

  useEffect(() => {
    function aoTeclar(evento: KeyboardEvent) {
      if (evento.key === "Escape") {
        evento.preventDefault()
        evento.stopPropagation()
        onFechar()
      }
    }
    window.addEventListener("keydown", aoTeclar, true)
    return () => window.removeEventListener("keydown", aoTeclar, true)
  }, [onFechar])

  return (
    <div className="absolute inset-0 z-50 flex items-start justify-center bg-background/80 p-10 backdrop-blur-sm">
      <div className="w-full max-w-lg rounded-xl border border-border bg-card p-6 shadow-xl">
        <h2 className="text-base font-semibold">Emitir NF-e da venda #{venda.numero}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {venda.clienteNome ?? "sem cliente"} · {moeda(venda.total)}
        </p>

        <div className="mt-5 flex flex-col gap-3">
          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Frete
            </label>
            <select
              ref={primeiroCampo}
              value={freteModalidade}
              onChange={(evento) => setFreteModalidade(evento.target.value)}
              className="h-9 w-full rounded-lg border border-border bg-background px-2 text-sm"
            >
              {MODALIDADES_FRETE.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.rotulo} — {m.detalhe}
                </option>
              ))}
            </select>
          </div>

          {/* O valor só aparece quando há transporte: perguntar "quanto custou o
              frete" numa venda que o cliente levou na mão é ruído. */}
          {freteModalidade !== FRETE_SEM_TRANSPORTE ? (
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Valor do frete cobrado na nota
              </label>
              <Input
                value={freteValor}
                onChange={(evento) => setFreteValor(evento.target.value)}
                placeholder="0,00"
                inputMode="decimal"
                autoComplete="off"
                className="h-9 rounded-lg font-mono tabular-nums"
              />
              <p className="mt-1 text-[11px] text-muted-foreground">
                {cobrado > 0
                  ? `A nota sai por ${moeda(venda.total + cobrado)} — a venda continua ${moeda(venda.total)}.`
                  : "Deixe vazio quando o frete não é cobrado nesta nota."}
              </p>
            </div>
          ) : null}

          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Observação
            </label>
            <textarea
              value={observacao}
              onChange={(evento) => setObservacao(evento.target.value)}
              rows={3}
              maxLength={OBSERVACAO_NOTA_MAXIMO}
              placeholder="Pedido 1234, entregar até sexta…"
              className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-sm"
            />
            <p className="mt-1 text-[11px] text-muted-foreground">
              Vai impresso na nota, junto da frase do Simples Nacional.
            </p>
          </div>
        </div>

        {erro ? (
          <p
            role="alert"
            className="mt-4 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm font-medium text-destructive"
          >
            {erro}
          </p>
        ) : null}

        <div className="mt-5 flex items-center justify-between">
          <span className="text-xs text-muted-foreground">
            <Kbd>Esc</Kbd> volta · depois de autorizada, a nota não se corrige
          </span>
          <div className="flex gap-2">
            <Button
              type="button"
              tabIndex={-1}
              variant="outline"
              onClick={onFechar}
              className="rounded-lg"
            >
              Voltar
            </Button>
            <Button
              type="button"
              disabled={enviando}
              onClick={() => onEmitir({ freteModalidade, freteValor, observacao })}
              className="rounded-lg"
            >
              <FileText className="size-4" aria-hidden />
              {enviando ? "Emitindo…" : "Emitir NF-e"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}


type NotaDaVenda = {
  id: string
  modelo: string
  status: string
  numero: string | null
  caminhoDanfe: string | null
  erro: string | null
  emailDoCliente: string | null
  emailEnviadoEm: string | null
  emailEnviadoPara: string | null
  emailEnviadoPor: string | null
  emailErro: string | null
}

/**
 * O que aconteceu com a nota daquela venda, em duas palavras.
 *
 * "processando" é estado normal e passageiro — a SEFAZ responde em segundos —,
 * então ele não é vermelho: quem vê vermelho vai atrás de alguém, e não há o que
 * fazer enquanto a fila anda.
 */
function SeloDaNota({ nota }: { nota: NotaDaVenda | undefined }) {
  if (!nota) return <span className="text-xs text-muted-foreground">—</span>

  const rotulo = nota.modelo === "nfe" ? "NF-e" : "NFC-e"

  if (nota.status === "autorizado") {
    const texto = nota.numero ? `${rotulo} ${nota.numero}` : rotulo
    return nota.caminhoDanfe ? (
      <a
        href={nota.caminhoDanfe}
        target="_blank"
        rel="noopener"
        onClick={(evento) => evento.stopPropagation()}
        className="text-xs font-medium underline underline-offset-2"
      >
        {texto}
      </a>
    ) : (
      <span className="text-xs font-medium">{texto}</span>
    )
  }

  if (nota.status === "cancelado") {
    return (
      <Badge variant="outline" className="text-[10px]">
        {rotulo} cancelada
      </Badge>
    )
  }

  if (nota.status === "erro_autorizacao" || nota.status === "denegado") {
    return (
      <span className="flex max-w-64 flex-col gap-0.5">
        <span className="text-xs font-medium text-destructive">{rotulo} recusada</span>
        {/* O motivo à vista, e não só no title: no tablet não há mouse para
            passar por cima, e sem ele ninguém sabe a quem pedir o conserto. */}
        {nota.erro ? (
          <span className="whitespace-normal text-[11px] leading-snug text-muted-foreground">
            {nota.erro}
          </span>
        ) : null}
      </span>
    )
  }

  return <span className="text-xs text-muted-foreground">{rotulo} na fila…</span>
}

/**
 * Um botão só para os dois momentos: emitir, e depois abrir o que foi emitido.
 * Separá-los deixaria um botão morto na tela metade do tempo.
 */
function BotaoNota({
  nota,
  modelo,
  desabilitado,
  onClick,
}: {
  nota: NotaDaVenda | undefined
  modelo: string
  desabilitado: boolean
  onClick: () => void
}) {
  const autorizada = nota?.status === "autorizado"
  const pendente = nota?.status === "processando_autorizacao"
  const rotulo = (nota?.modelo ?? modelo) === "nfe" ? "NF-e" : "NFC-e"

  return (
    <Button
      type="button"
      tabIndex={-1}
      variant="outline"
      size="sm"
      disabled={desabilitado || pendente}
      onClick={onClick}
      title={
        autorizada
          ? "Abre o documento auxiliar da nota autorizada"
          : nota?.erro
            ? nota.erro
            : `Emite a ${rotulo} desta venda`
      }
      className="rounded-lg"
    >
      <FileText className="size-4" aria-hidden />
      {autorizada
        ? `Ver ${rotulo}`
        : pendente
          ? `${rotulo} na fila…`
          : nota?.status === "erro_autorizacao"
            ? `Reenviar ${rotulo}`
            : `Emitir ${rotulo}`}
    </Button>
  )
}

/**
 * A 2ª via do cupom não fiscal — o papel de como a venda foi feita: itens,
 * pagamento, parcelas. Sai marcado "2ª via" para não passar por outra venda.
 *
 * É o cupom e não o DANFE de propósito: a nota se reimprime pelo botão dela, e
 * o cliente que volta pedindo "o papel da compra" quer ver o que levou e como
 * pagou.
 */
function BotaoReimprimirCupom({ vendaId }: { vendaId: string | null }) {
  const [gerando, setGerando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)

  return (
    <Button
      type="button"
      tabIndex={-1}
      variant="outline"
      size="sm"
      disabled={!vendaId || gerando}
      title={erro ?? "Reimprimir o cupom não fiscal desta venda (2ª via)"}
      className={cn("rounded-lg", erro && "border-destructive text-destructive")}
      onClick={async () => {
        if (!vendaId) return
        setGerando(true)
        setErro(await imprimirDocumento(`/vendas/${vendaId}/cupom?via=2`))
        setGerando(false)
      }}
    >
      {gerando ? (
        <Loader2 className="size-4 animate-spin" aria-hidden />
      ) : (
        <Printer className="size-4" aria-hidden />
      )}
      Reimprimir cupom
    </Button>
  )
}

/**
 * Reimprime o comprovante do Pix recebido.
 *
 * Vai direto para a impressora, como o cupom: quem está no balcão não vai
 * procurar a aba, apertar Ctrl+P e fechá-la com o cliente esperando.
 */
function BotaoComprovantePix({ vendaId }: { vendaId: string }) {
  const [gerando, setGerando] = useState(false)

  return (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      tabIndex={-1}
      disabled={gerando}
      aria-label="Imprimir comprovante do Pix"
      title="Imprimir o comprovante do Pix recebido"
      className="text-muted-foreground"
      onClick={async (evento) => {
        // A linha inteira abre o detalhe da venda; o botão faz outra coisa.
        evento.stopPropagation()
        setGerando(true)
        await imprimirDocumento(`/vendas/${vendaId}/comprovante-pix`)
        setGerando(false)
      }}
    >
      {gerando ? (
        <Loader2 className="size-3.5 animate-spin" aria-hidden />
      ) : (
        <Printer className="size-3.5" aria-hidden />
      )}
    </Button>
  )
}
