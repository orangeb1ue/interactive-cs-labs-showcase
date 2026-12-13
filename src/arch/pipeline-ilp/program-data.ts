import { t as tr } from '../../language'
import type { ParamValues } from '../../core/types'

export type Cell = { bank: 'regs' | 'mem'; index: number; label: string; expected?: number }
export type MemoryImage = { regs: number[]; mem: number[] }
export const starter = 'addi $1,$0,5\nadd $3,$1,$1\nsw $3,27($0)'
export const custom = (p: ParamValues) => p.scene === 'custom' || p.dataMode === 'explicit'

/** One declaration per line. Memory ranges can be initialized with an array. */
export function declarations(text: string, initial: boolean) {
  const cells = new Map<string, Cell>()
  const markers:{kind:'line'|'element';index:number;visit?:number;label:string;expected?:number}[]=[]
  const lines = text.split(/\r?\n/)
  for (const [n, raw] of lines.entries()) {
    const line = raw.split('#')[0].trim()
    if (!line) continue
    const fail = (reason: string) => ({ cells: [...cells.values()], markers, error: tr("第 ", "Line ") + (n+1) + tr(" 行 · ", " · ") + reason })
    const marker=!initial && /^(?:L(\d+)(?:@(\d+))?|E(\d+)(?:\s*=\s*([-+]?\d+))?)$/i.exec(line)
    if(marker){
      const source=marker[1]!==undefined,index=Number(marker[1]??marker[3]),visit=marker[2]===undefined?undefined:Number(marker[2])
      if((source && index<1) || (visit!==undefined && visit<1) || (!source && index>=64))return fail(tr("源行和访问序号从 1 开始，元素为 E0..E63。", "Line and visit numbers start at 1. Use E0 through E63."))
      markers.push({kind:source?'line':'element',index,visit,label:line,expected:marker[4]===undefined?undefined:Number(marker[4])})
      continue
    }
    const match = /^(?:\$(\d+)|M\[(\d+)(?:\.\.(\d+))?\])\s*(?:=\s*(.+))?$/i.exec(line)
    if (!match) return fail(tr("使用 $1、M[27] 或 M[0..2]，每行一项。", "Enter $1, M[27] or M[0..2] on separate lines."))
    const bank = match[1] === undefined ? 'mem' : 'regs'
    const start = Number(match[1] ?? match[2]), end = Number(match[3] ?? start)
    if (start > end || end >= (bank === 'mem' ? 64 : 16)) return fail(tr("超出寄存器 $0..$15 或字地址 0..63。", "Use registers $0–$15 or word addresses 0–63."))
    if (initial && bank === 'regs' && !start) return fail(tr("$0 恒为零。", "$0 is always zero."))
    const parts = match[4]?.trim().split(/[\s,，]+/)
    if (initial && !parts) return fail(tr("初值需要 = 和整数。", "Set the initial value with = and an integer."))
    if (parts && (parts.length !== end-start+1 || parts.some(v=>!/^[-+]?\d+$/.test(v) || Number(v)<-2147483648 || Number(v)>2147483647))) return fail(tr("每个位置需要一个 32 位有符号整数。", "Use one signed 32-bit integer per location."))
    for (let index=start;index<=end;index++) {
      const label = bank === 'regs' ? '$'+index : 'M['+index+']'
      if (cells.has(label)) return fail(label+tr(" 重复声明。", " Duplicate declaration."))
      cells.set(label,{ bank,index,label,expected:parts ? Number(parts[index-start]) : undefined })
    }
  }
  return { cells: [...cells.values()], markers, error: null }
}

export function imageText(image: MemoryImage) {
  return [...image.regs.flatMap((v,i)=>v ? ['$'+i+'='+v] : []),
    ...image.mem.flatMap((v,i)=>v ? ['M['+i+']='+v] : [])].join('\n')
}
