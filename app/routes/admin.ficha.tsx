import { useMemo, useState } from "react"
import { Link, useSearchParams, type ShouldRevalidateFunctionArgs } from "react-router"
import { ScrollText, Search } from "lucide-react"

import type { Route } from "./+types/admin.ficha"
import { Atalho, Campo, ESTILO_CAMPO } from "~/components/pdv/filtros"
import { Badge } from "~/components/ui/badge"
import { Button } from "~/components/ui/button"
import { Input } from "~/components/ui/input"
import { CampoDia } from "~/components/campo-dia"
import { db } from "~/lib/db.server"
import { diaAtras, diaDeHoje, diaEmTexto, emDia } from "~/lib/dia"
import { fichaDoProduto } from "~/lib/estoque.server"
import { moeda, quantidade as formatarQuantidade } from "~/lib/moeda"
import { ajudaDoTipo, rotuloDoTipo } from "~/lib/movimentos"
import { buscarProdutos, criarIndice } from "~/lib/pdv"
import {
  alteracoesDePreco,
  SOMENTE_ATIVOS,
  ultimasAlteracoesDePreco,
} from "~/lib/produtos.server"
import { exigirUsuario } from "~/lib/sessao.server"
import { cn } from "~/lib/utils"

export function meta(_: Route.MetaArgs) {
  return [{ title: "Ficha de estoque — BrasSaco" }]
}

/**
 * A vida inteira de um produto no estoque, movimento a movimento.
 *
 * É a tela que responde "por que o saldo está assim". O saldo sozinho é um
 * número sem defesa: quando alguém diz que faltou mercadoria, é aqui que se vê
 * o que entrou, o que saiu, quando e por conta de quê. Como o estoque deste
 * sistema é a soma do livro, a ficha não é um relatório derivado de outro lugar
 * — é o próprio livro, mostrado em ordem.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const eu = await exigirUsuario(request)

  const cadastro = await db.produto.findMany({
    where: SOMENTE_ATIVOS,
    orderBy: { descricao: "asc" },
    select: { id: true, codigo: true, descricao: true, unidade: true, preco: true },
  })

  const escolhido = new URL(request.url).searchParams.get("produto")
  const produto = escolhido ? cadastro.find((p) => p.id === escolhido) : null

  return {
    eu,
    // Só o que a busca precisa: mandar o catálogo com preço e tudo seria mandar
    // o dobro de bytes para uma tela que só procura por código e nome.
    produtos: cadastro.map((p) => ({
      id: p.id,
      codigo: p.codigo,
      descricao: p.descricao,
      unidade: p.unidade,
      // A busca do caixa espera este campo; a ficha não usa o preço.
      preco: 0,
      estoque: 0,
    })),
    produto: produto ?? null,
    ficha: produto ? await fichaDoProduto(produto.id, eu.lojasPermitidas) : null,
    precos: produto ? await alteracoesDePreco(produto.id) : [],
    // Sem produto escolhido, a tela vira a lista de quem mexeu em preço na rede.
    precosDaRede: produto ? [] : await ultimasAlteracoesDePreco(),
  }
}

/**
 * Os filtros da ficha (loja, tipo, período) moram no endereço, mas filtram no
 * navegador: a ficha inteira do produto já veio. Sem isto, cada clique num
 * filtro buscaria o catálogo e a ficha de novo só para mostrar as mesmas linhas.
 */
export function shouldRevalidate({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (formMethod && formMethod !== "GET") return defaultShouldRevalidate
  if (currentUrl.pathname !== nextUrl.pathname) return defaultShouldRevalidate
  return currentUrl.searchParams.get("produto") !== nextUrl.searchParams.get("produto")
}

export default function AdminFicha({ loaderData }: Route.ComponentProps) {
  const { produtos, produto, ficha, precos, precosDaRede } = loaderData
  const [, setParams] = useSearchParams()
  const [termo, setTermo] = useState("")

  const indice = useMemo(() => criarIndice(produtos), [produtos])
  const achados = useMemo(
    () => (termo.trim() ? buscarProdutos(indice, termo, 8) : []),
    [indice, termo]
  )

  return (
    <div className="p-4 sm:p-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <ScrollText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <h1 className="text-base font-semibold">Ficha de estoque</h1>
        <span className="text-xs text-muted-foreground">
          todo movimento de um produto, com o saldo depois de cada um
        </span>
      </div>

      <div className="relative mt-4 max-w-xl">
        <Search
          className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          value={termo}
          onChange={(e) => setTermo(e.target.value)}
          placeholder="Código ou nome do produto"
          type="search"
          autoComplete="off"
          className="h-10 rounded-lg border-border bg-background pl-8"
        />
        {achados.length > 0 ? (
          <ul className="absolute z-10 mt-1 w-full divide-y divide-border rounded-lg border border-border bg-card shadow-lg">
            {achados.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => {
                    setParams({ produto: p.id })
                    setTermo("")
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm hover:bg-muted/50"
                >
                  <span className="font-mono text-xs text-muted-foreground">{p.codigo}</span>
                  <span className="min-w-0 flex-1 truncate">{p.descricao}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{p.unidade}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {!produto ? (
        <>
          <div className="mt-8 rounded-xl border border-dashed border-border py-12 text-center">
            <ScrollText className="mx-auto size-10 text-muted-foreground/40" aria-hidden />
            <p className="mt-3 text-sm text-muted-foreground">
              Procure um produto para ver a ficha dele.
            </p>
          </div>

          {precosDaRede.length > 0 ? (
            <section className="mt-8">
              <h2 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Últimas alterações de preço na rede
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                Preço é dinheiro: aqui fica quem mudou, quando e de quanto para quanto.
              </p>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full min-w-[36rem] text-sm">
                  <thead>
                    <tr className="border-b border-border text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      <th scope="col" className="py-2 text-left font-semibold">Quando</th>
                      <th scope="col" className="px-2 py-2 text-left font-semibold">Produto</th>
                      <th scope="col" className="px-2 py-2 text-right font-semibold">De</th>
                      <th scope="col" className="px-2 py-2 text-right font-semibold">Para</th>
                      <th scope="col" className="px-2 py-2 text-right font-semibold">Variação</th>
                      <th scope="col" className="px-2 py-2 text-left font-semibold">Quem</th>
                    </tr>
                  </thead>
                  <tbody>
                    {precosDaRede.map((a) => (
                      <tr key={a.id} className="border-b border-border">
                        <td className="whitespace-nowrap py-2 font-mono text-xs text-muted-foreground tabular-nums">
                          {new Date(a.criadoEm).toLocaleString("pt-BR", {
                            dateStyle: "short",
                            timeStyle: "short",
                          })}
                        </td>
                        <td className="max-w-[16rem] px-2 py-2">
                          <span className="block truncate text-xs">{a.descricao}</span>
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {a.codigo}
                          </span>
                        </td>
                        <td className="px-2 py-2 text-right font-mono text-xs text-muted-foreground tabular-nums line-through">
                          {moeda(a.de)}
                        </td>
                        <td className="px-2 py-2 text-right font-mono font-semibold tabular-nums">
                          {moeda(a.para)}
                        </td>
                        <td className="px-2 py-2 text-right">
                          <Variacao de={a.de} para={a.para} />
                        </td>
                        <td className="px-2 py-2 text-xs">{a.operador}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
        </>
      ) : (
        <Ficha produto={produto} ficha={ficha!} precos={precos} />
      )}
    </div>
  )
}

function Ficha({
  produto,
  ficha,
  precos,
}: {
  produto: { codigo: string; descricao: string; unidade: string }
  ficha: NonNullable<Route.ComponentProps["loaderData"]["ficha"]>
  precos: Route.ComponentProps["loaderData"]["precos"]
}) {
  /*
   * Os filtros vivem no endereço, não em estado da tela: recarregar mantém o
   * que se estava olhando, e o link colado para outra pessoa abre igual. É
   * também o que faz o link do Estoque negativo (`&loja=QI`) já chegar na loja.
   * Escolher outro produto troca os parâmetros todos, então os filtros zeram.
   */
  const [params, setParams] = useSearchParams()
  const DIA = /^\d{4}-\d{2}-\d{2}$/
  const lojasComMovimento = ficha.saldos.map((s) => s.loja)
  // Só os tipos que este produto de fato teve: um botão que filtra para uma
  // lista vazia é só ruído.
  const tiposComMovimento = [...new Set(ficha.linhas.map((l) => l.tipo))]

  // Valor do endereço que este produto não tem (link antigo, digitado à mão)
  // vale como "sem filtro" — melhor que uma lista vazia sem botão marcado.
  const lojaDoEndereco = params.get("loja") ?? ""
  const tipoDoEndereco = params.get("tipo") ?? ""
  const loja = lojasComMovimento.includes(lojaDoEndereco) ? lojaDoEndereco : "todas"
  const tipo = tiposComMovimento.includes(tipoDoEndereco) ? tipoDoEndereco : "todos"
  // Período vazio = sem limite naquela ponta. O dia é o do navegador (horário
  // da loja), não o UTC gravado: uma venda das 22h é do dia em que aconteceu.
  const de = DIA.test(params.get("de") ?? "") ? params.get("de")! : ""
  const ate = DIA.test(params.get("ate") ?? "") ? params.get("ate")! : ""

  function filtrar(mudanca: Record<string, string>) {
    setParams(
      (atuais) => {
        const novos = new URLSearchParams(atuais)
        for (const [chave, valor] of Object.entries(mudanca)) {
          if (!valor || valor === "todas" || valor === "todos") novos.delete(chave)
          else novos.set(chave, valor)
        }
        return novos
      },
      // Filtro não é navegação: não empilha no "voltar" nem rola a tela.
      { replace: true, preventScrollReset: true }
    )
  }
  const setLoja = (v: string) => filtrar({ loja: v })
  const setTipo = (v: string) => filtrar({ tipo: v })
  const periodo = (d: string, a: string) => filtrar({ de: d, ate: a })

  const linhas = useMemo(
    () =>
      // Do mais recente para o mais antigo: a pergunta quase sempre é sobre o
      // que aconteceu ontem. O saldo de cada linha já foi acumulado no servidor,
      // em ordem cronológica, então inverter aqui não o desalinha.
      [...ficha.linhas]
        .reverse()
        .filter((l) => loja === "todas" || l.loja === loja)
        .filter((l) => tipo === "todos" || l.tipo === tipo)
        .filter((l) => {
          if (!de && !ate) return true
          const dia = emDia(new Date(l.criadoEm))
          return (!de || dia >= de) && (!ate || dia <= ate)
        }),
    [ficha.linhas, loja, tipo, de, ate]
  )

  // O total do que está na tela — é para isso que se filtra: "quanto vendeu",
  // "quanto entrou de compra", sem somar linha a linha.
  const totais = useMemo(() => {
    let entrou = 0
    let saiu = 0
    for (const l of linhas) {
      if (l.quantidade > 0) entrou += l.quantidade
      else saiu -= l.quantidade
    }
    return { entrou, saiu, liquido: entrou - saiu }
  }, [linhas])

  return (
    <>
      <div className="mt-5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-mono text-sm text-muted-foreground">{produto.codigo}</span>
        <h2 className="text-base font-semibold">{produto.descricao}</h2>
        <span className="text-xs text-muted-foreground">{produto.unidade}</span>
      </div>

      {ficha.saldos.length === 0 ? (
        <p className="mt-4 rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
          Este produto nunca teve movimento nenhum.
        </p>
      ) : (
        <>
          <div className="mt-4 flex flex-wrap gap-3">
            {ficha.saldos.map((s) => (
              <div key={s.loja} className="rounded-xl border border-border px-4 py-2.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {s.loja}
                </div>
                <div
                  className={cn(
                    "font-mono text-xl font-bold tabular-nums",
                    s.saldo < 0 && "text-destructive"
                  )}
                >
                  {formatarQuantidade(s.saldo)}
                </div>
              </div>
            ))}
          </div>

          {lojasComMovimento.length > 1 ? (
            <div className="mt-4 flex flex-wrap gap-1">
              <Filtro atual={loja} valor="todas" onEscolher={setLoja}>
                Todas
              </Filtro>
              {lojasComMovimento.map((l) => (
                <Filtro key={l} atual={loja} valor={l} onEscolher={setLoja}>
                  {l}
                </Filtro>
              ))}
            </div>
          ) : null}

          {tiposComMovimento.length > 1 ? (
            <div className="mt-2 flex flex-wrap items-center gap-1">
              <span className="mr-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                O que foi
              </span>
              <Filtro atual={tipo} valor="todos" onEscolher={setTipo} className="font-sans">
                Todos
              </Filtro>
              {tiposComMovimento.map((t) => (
                <Filtro key={t} atual={tipo} valor={t} onEscolher={setTipo} className="font-sans">
                  {rotuloDoTipo(t)}
                </Filtro>
              ))}
            </div>
          ) : null}

          <div className="mt-3 flex flex-wrap items-end gap-2">
            <Campo rotulo="De">
              <CampoDia
                valor={de}
                max={ate || undefined}
                podeLimpar
                aoMudar={(dia) => filtrar({ de: dia })}
                className={ESTILO_CAMPO}
              />
            </Campo>
            <Campo rotulo="Até">
              <CampoDia
                valor={ate}
                min={de || undefined}
                podeLimpar
                aoMudar={(dia) => filtrar({ ate: dia })}
                className={ESTILO_CAMPO}
              />
            </Campo>
            <div className="flex flex-wrap gap-1.5">
              <Atalho rotulo="Hoje" onClick={() => periodo(diaDeHoje(), diaDeHoje())} />
              <Atalho rotulo="7 dias" onClick={() => periodo(diaAtras(6), diaDeHoje())} />
              <Atalho rotulo="30 dias" onClick={() => periodo(diaAtras(29), diaDeHoje())} />
              {de || ate ? (
                <Atalho rotulo="Todo o período" onClick={() => periodo("", "")} />
              ) : null}
            </div>
          </div>

          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[46rem] text-sm">
              <thead>
                <tr className="border-b border-border text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <th scope="col" className="py-2.5 text-left font-semibold">Quando</th>
                  <th scope="col" className="px-2 py-2.5 text-left font-semibold">Loja</th>
                  <th scope="col" className="px-2 py-2.5 text-left font-semibold">O que foi</th>
                  <th scope="col" className="px-2 py-2.5 text-right font-semibold">Entrou</th>
                  <th scope="col" className="px-2 py-2.5 text-right font-semibold">Saiu</th>
                  <th scope="col" className="px-2 py-2.5 text-right font-semibold">Saldo</th>
                  <th scope="col" className="px-2 py-2.5 text-left font-semibold">Quem · documento</th>
                </tr>
              </thead>
              <tbody>
                {linhas.map((l) => (
                  <tr key={l.id} className="border-b border-border align-top">
                    <td className="whitespace-nowrap py-2.5 font-mono text-xs text-muted-foreground tabular-nums">
                      {new Date(l.criadoEm).toLocaleString("pt-BR", {
                        dateStyle: "short",
                        timeStyle: "short",
                      })}
                    </td>
                    <td className="px-2 py-2.5">
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {l.loja}
                      </Badge>
                    </td>
                    <td className="px-2 py-2.5 text-xs" title={ajudaDoTipo(l.tipo)}>
                      {rotuloDoTipo(l.tipo)}
                    </td>
                    {/* Entrou e saiu em colunas separadas: é como se lê uma ficha
                        de estoque no papel, e o sinal de menos numa coluna só
                        passa despercebido quando se percorre a lista rápido. */}
                    <td className="px-2 py-2.5 text-right font-mono tabular-nums">
                      {l.quantidade > 0 ? formatarQuantidade(l.quantidade) : ""}
                    </td>
                    <td className="px-2 py-2.5 text-right font-mono text-destructive tabular-nums">
                      {l.quantidade < 0 ? formatarQuantidade(-l.quantidade) : ""}
                    </td>
                    <td
                      className={cn(
                        "px-2 py-2.5 text-right font-mono font-semibold tabular-nums",
                        l.saldo < 0 && "text-destructive"
                      )}
                    >
                      {formatarQuantidade(l.saldo)}
                    </td>
                    <td className="px-2 py-2.5 text-xs">
                      <span className="block">{l.operador}</span>
                      {/* O documento é link: da ficha se chega ao que causou o
                          movimento, que é o passo seguinte de toda investigação. */}
                      {l.vendaNumero ? (
                        <Link
                          to={`/admin/vendas?numero=${l.vendaNumero}&de=2000-01-01`}
                          className="font-mono text-[11px] underline"
                        >
                          venda #{l.vendaNumero}
                        </Link>
                      ) : null}
                      {l.transferenciaNumero ? (
                        <a
                          href={`/transferencias/${l.transferenciaId}/romaneio`}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono text-[11px] underline"
                        >
                          transferência #{l.transferenciaNumero}
                        </a>
                      ) : null}
                      {l.pedidoDeCompraNumero ? (
                        <a
                          href={`/pedidos-de-compra/${l.pedidoDeCompraId}/impressao`}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono text-[11px] underline"
                        >
                          pedido #{l.pedidoDeCompraNumero}
                        </a>
                      ) : null}
                      {l.autorizacaoFaturamentoNumero ? (
                        <Link
                          to={`/admin/afs/${l.autorizacaoFaturamentoId}`}
                          className="block font-mono text-[11px] underline"
                        >
                          AF {l.autorizacaoFaturamentoNumero}
                        </Link>
                      ) : null}
                      {l.observacao ? (
                        <span className="block max-w-[22rem] text-[11px] text-muted-foreground">
                          {l.observacao}
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
              {linhas.length > 0 ? (
                <tfoot>
                  <tr className="text-sm font-semibold">
                    <td colSpan={3} className="py-2.5 text-xs text-muted-foreground">
                      Total {tipo === "todos" ? "" : `de ${rotuloDoTipo(tipo).toLowerCase()}`}
                      {loja === "todas" ? "" : ` em ${loja}`}
                      {de || ate
                        ? ` · ${de ? diaEmTexto(de) : "início"} a ${ate ? diaEmTexto(ate) : "hoje"}`
                        : ""}
                    </td>
                    <td className="px-2 py-2.5 text-right font-mono tabular-nums">
                      {totais.entrou ? formatarQuantidade(totais.entrou) : ""}
                    </td>
                    <td className="px-2 py-2.5 text-right font-mono text-destructive tabular-nums">
                      {totais.saiu ? formatarQuantidade(totais.saiu) : ""}
                    </td>
                    <td
                      className="px-2 py-2.5 text-right font-mono tabular-nums"
                      title="Entrou menos saiu, no que está filtrado"
                    >
                      {totais.liquido > 0 ? "+" : ""}
                      {formatarQuantidade(totais.liquido)}
                    </td>
                    <td className="px-2 py-2.5 text-xs text-muted-foreground">líquido</td>
                  </tr>
                </tfoot>
              ) : null}
            </table>
          </div>

          <p className="mt-4 text-xs text-muted-foreground">
            {linhas.length} {linhas.length === 1 ? "movimento" : "movimentos"} · o saldo de
            cada linha é o que havia logo depois dela, na loja daquela linha.
          </p>

          {/* O preço é a outra dimensão da vida do produto: quantidade explica o
              saldo, preço explica o valor da venda. */}
          {precos.length > 0 ? (
            <section className="mt-7">
              <h2 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Alterações de preço
              </h2>
              <ul className="mt-3 divide-y divide-border border-y border-border">
                {precos.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-baseline gap-x-3 py-2 text-sm">
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {new Date(a.criadoEm).toLocaleString("pt-BR", {
                        dateStyle: "short",
                        timeStyle: "short",
                      })}
                    </span>
                    <span className="font-mono text-muted-foreground tabular-nums line-through">
                      {moeda(a.de)}
                    </span>
                    <span className="font-mono font-semibold tabular-nums">
                      {moeda(a.para)}
                    </span>
                    <Variacao de={a.de} para={a.para} />
                    <span className="ml-auto text-xs text-muted-foreground">{a.operador}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}
    </>
  )
}

/** A variação em %, com sinal — é o que se lê antes dos valores absolutos. */
function Variacao({ de, para }: { de: number; para: number }) {
  if (de <= 0) return <span className="text-xs text-muted-foreground">—</span>
  const pct = ((para - de) / de) * 100
  const subiu = para > de
  return (
    <span
      className={cn(
        "font-mono text-xs tabular-nums",
        subiu ? "text-muted-foreground" : "text-destructive font-semibold"
      )}
      title={subiu ? "preço subiu" : "preço baixou"}
    >
      {subiu ? "+" : ""}
      {pct.toFixed(1).replace(".", ",")}%
    </span>
  )
}

function Filtro({
  atual,
  valor,
  onEscolher,
  className,
  children,
}: {
  atual: string
  valor: string
  onEscolher: (v: string) => void
  className?: string
  children: React.ReactNode
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={atual === valor ? "default" : "outline"}
      onClick={() => onEscolher(valor)}
      className={cn("rounded-lg font-mono", className)}
    >
      {children}
    </Button>
  )
}
