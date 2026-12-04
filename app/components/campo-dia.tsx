import { useEffect, useState, type ChangeEvent, type ComponentProps, type ElementType } from "react"

import { diaCompleto } from "~/lib/dia"

type Props = Omit<ComponentProps<"input">, "value" | "onChange" | "type"> & {
  valor: string
  aoMudar: (dia: string) => void
  /** Repassa o campo vazio (filtros em que vazio quer dizer "sem limite"). */
  podeLimpar?: boolean
  /** O componente que desenha o campo; `input` puro por padrão. */
  as?: ElementType
}

/**
 * `<input type="date">` de filtro. Enquanto a pessoa digita o ano, o campo
 * entrega "0002-…", "0020-…", "0202-…"; filtrar com isso inverte o período no
 * servidor e bagunça o outro campo. Aqui o texto fica só no campo até virar um
 * dia completo e dentro de `min`/`max`, e só então `aoMudar` é chamado.
 */
export function CampoDia({ valor, aoMudar, podeLimpar = false, as: Componente = "input", min, max, ...resto }: Props) {
  const [texto, setTexto] = useState(valor)
  useEffect(() => setTexto(valor), [valor])

  function mudar(evento: ChangeEvent<HTMLInputElement>) {
    const dia = evento.target.value
    setTexto(dia)
    if (dia === "") {
      if (podeLimpar) aoMudar("")
      return
    }
    if (!diaCompleto(dia)) return
    if (typeof min === "string" && min && dia < min) return
    if (typeof max === "string" && max && dia > max) return
    aoMudar(dia)
  }

  return <Componente {...resto} type="date" value={texto} min={min} max={max} onChange={mudar} />
}
