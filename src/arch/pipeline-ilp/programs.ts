import { t as tr } from '../../language'
import { defaultParams, type ParamSpec, type ParamValues } from '../../core/types'
import { parseProgram, type RobInstr } from '../rob/isa'
import { DEFAULT_PROGRAM as classicProgram } from '../tomasulo/engine'
import { PREDICTORS } from './trace'
import { scalarPlan } from './task'

import { custom, declarations, starter, type MemoryImage } from './program-data'

export const threshold = `loop: lw $1,0($2)
      mul $3,$1,$7
      addi $3,$3,1
      slt $4,$8,$3
      beq $4,$0,skip
      sw $3,16($2)
skip: addi $6,$6,1
      addi $2,$2,1
      bne $2,$9,loop`

export const elementLoop = `loop: lw $1,0($2)
      addi $1,$1,3
      sw $1,0($2)
      addi $2,$2,1
      bne $2,$9,loop`
export const prefixLoop = elementLoop.replace('addi $1,$1,3','add $5,$5,$1').replace('sw $1','sw $5')

export const scenes = [
  { id: 'threshold', name: tr("按阈值更新记录", "Threshold loop"), source: threshold, input: '2, 0, 3', question: tr("分数 3x + 1 超过 4 才写入。预测会写的那一轮，哪些结果能提交？", "Which results commit when 3x + 1 exceeds 4?") },
  { id: 'classic', name: tr("六条浮点指令", "Floating-point sequence"), source: classicProgram, input: '35, 46', question: tr("末条加法写 F6 时，老除法怎样读到原来的值？", "How does the earlier divide read the old F6 before the last add writes it?") },
  { id: 'chains', name: tr("两条独立乘加链", "Independent multiply-add chains"), source: 'lw $5,0($0)\nlw $6,1($0)\nmul $1,$5,$7\nmul $2,$6,$8\naddi $1,$1,1\naddi $2,$2,1\nmul $3,$1,$7\nmul $4,$2,$8', input: '2, 3', question: tr("同一乘法器的启动间隔从四拍改为一拍，哪一条乘法最先提前？", "Which multiply benefits first from a shorter initiation interval?") },
  { id: 'elements', name: tr("逐元素加常数", "Add a constant"), source: elementLoop, input: '2, 5, 8, 11', question: tr("展开后把下一轮 Load 提前，首个与末个结果各在何拍提交？", "When do the first and last results commit if the next load moves earlier?") },
  { id: 'prefix', name: tr("前缀和递推", "Prefix sum"), source: prefixLoop, input: '2, 5, 8, 11', question: tr("两条 Load 可以重叠时，相邻两轮的累加还要等谁？", "What dependency remains if two loads overlap?") },
  { id: 'fault', name: tr("精确除零异常", "Precise divide fault"), source: 'lw $4,0($0)\nmul $1,$7,$8\ndiv $3,$7,$4\nsw $7,16($0)', input: '0', question: tr("第一个输入是除数。除零被检测到时，哪些指令已经提交？", "The first input is the divisor. What has committed at fault detection?") },
]
export const wrongPathFault = 'mul $1,$7,$8\nbne $1,$0,safe\ndiv $3,$7,$0\nsw $7,16($0)\nsafe: addi $6,$6,1'
export const inputValues = (s: string) => s.trim().split(/[，,\s]+/).map(Number)
export function inputError(s: string) {
  const parts = s.trim().split(/[，,\s]+/)
  return parts.length > 8 || parts.some(v => !/^-?\d+$/.test(v) || Math.abs(Number(v)) > 32767)
    ? tr("请输入 1 至 8 个整数（−32767 至 32767）。", "Enter 1 to 8 integers from −32767 to 32767.") : null
}
const group = tr("执行与访存", "Execution & memory")
const integer = (key: string, label: string, initial: number, max: number, section = group): ParamSpec =>
  ({ key, label, type: 'number', default: initial, min: 1, max, integer: true, group: section })
const mainOnly = (p: Readonly<ParamValues>) => p.scene !== 'classic' && p.machine === 'host'
export const specs: ParamSpec[] = [
  { key: 'scene', label: tr("场景", "Scenario"), type: 'select', default: 'custom', options: [{value:'custom',label:tr("自定义程序工作台", "Custom program")}, ...scenes.map(s => ({ value: s.id, label: s.name }))], visibleWhen: () => false },
  { key: 'programText', label: tr("汇编源码", "Assembly"), type: 'text', default: starter, visibleWhen: () => false },
  ...['initialState','watchList','dataMode','course_classic','course_static','course_bundle','course_vector','firstMistake','trialNote','programVersion','selectedInstance'].map(key=>({key,type:'text' as const,label:({initialState:tr("架构初值", "Initial state"),watchList:tr("固定观察与断言", "Watches & checks"),dataMode:tr("初值模式", "Initial mode")} as Record<string,string>)[key] ?? key,default:'',viewOnly:key.startsWith('course_') || ['selectedInstance','trialNote','firstMistake'].includes(key),visibleWhen:()=>false})),
  { key: 'machine', label: tr("处理器", "Processor"), type: 'select', default: 'host', options: [{ value: 'host', label: tr("推测执行主机", "Speculative CPU") }, { value: 'pipeline', label: tr("五段顺序机", "Five-stage CPU") }, {value:'vliw',label:'VLIW'}, {value:'vector',label:tr("向量机", "Vector")}], visibleWhen: () => false },
  { key: 'forwarding', label: tr("五段机旁路转发", "Forwarding"), type: 'boolean', default: true, group, visibleWhen: (p: Readonly<ParamValues>) => p.machine === 'pipeline' },
  { key: 'slots', label: tr("访存 / 浮点 / 整数槽", "Memory / FP / integer slots"), type: 'select', default: '2/2/1', options: ['2/2/1','3/3/2'].map(value=>({value,label:value})), group: tr("程序表示", "Representation"), visibleWhen: (p: Readonly<ParamValues>) => p.machine === 'vliw' },
  { key: 'chaining', label: tr("向量链接", "Chaining"), type: 'boolean', default: true, group: tr("程序表示", "Representation"), visibleWhen: (p: Readonly<ParamValues>) => p.machine === 'vector' },
  ...[integer('lanes',tr("并行通道数", "Lanes"),1,4),integer('startup',tr("向量部件启动延迟", "Vector startup latency"),3,12)].map(spec => ({...spec, group: tr("程序表示", "Representation"), visibleWhen: (p: Readonly<ParamValues>) => p.machine === 'vector'})),
  { key: 'input', label: tr("输入整数", "Input integers"), type: 'text', default: scenes[0].input, group: tr("场景与输入", "Inputs"), validate: inputError, visibleWhen:(p:Readonly<ParamValues>)=>!custom(p as ParamValues), help: tr("主机从 M[0] 连续装入；六指令例前两项装入 M[34]、M[45]。", "Inputs start at M[0]. The FP sequence uses M[34] and M[45].") },
  ...([
    integer('fetchWidth', tr("取指宽度", "Fetch width"), 2, 2, tr("前端与分支", "Front end")),
    integer('issueWidth', tr("流出宽度", "Issue width"), 2, 2, tr("前端与分支", "Front end")),
    { key: 'predict', label: tr("方向预测", "Branch predictor"), type: 'select', default: 'static-not-taken', options: PREDICTORS, group: tr("前端与分支", "Front end") },
    {key:'targetPolicy',type:'select',label:tr("跳转目标来源", "Branch target"),default:'direct',options:[{value:'direct',label:tr("取指时直接可用", "Direct at fetch")},{value:'btb',label:tr("BTB 冷启动，未命中等解析", "Cold BTB, wait on miss")}],group:tr("前端与分支", "Front end")},
    integer('branchLat', tr("分支解析延迟", "Branch latency"), 2, 12, tr("前端与分支", "Front end")),
    integer('aluUnits', tr("整数 ALU 数量", "Integer ALUs"), 2, 4), integer('aluLat', tr("整数 ALU 延迟", "ALU latency"), 1, 12),
    integer('mulUnits', tr("乘法器数量", "Multipliers"), 1, 4), integer('mulLat', tr("乘法延迟", "Multiply latency"), 4, 20),
    integer('mulII', tr("乘法启动间隔", "Multiply start interval"), 1, 20),
    { key: 'reservation', label: tr("乘法段预约", "Multiply reservation"), type: 'select', default: 'linear', options: [
      { value: 'linear', label: tr("线性流水", "Linear pipeline") }, { value: 'repeat', label: tr("重复访问段 · 五拍预约", "Repeated stages (5 cycles)") }], group,
      help: tr("五拍预约使用 S1/S2/S3/S1/S3，同一乘法器的启动间隔 2、3 会冲突。", "S1/S2/S3/S1/S3 conflicts at initiation intervals 2 and 3.") },
    integer('divLat', tr("除法延迟", "Divide latency"), 10, 40), integer('memPorts', tr("访存端口", "Memory ports"), 1, 4),
    integer('memLat', tr("访存延迟", "Memory latency"), 2, 12), integer('stations', tr("保留站总数", "Reservation stations"), 10, 24, tr("窗口与结果", "Window & results")),
    integer('robSize', tr("ROB 深度", "ROB entries"), 16, 32, tr("窗口与结果", "Window & results")),
    integer('cdbWidth', tr("广播宽度", "CDB width"), 1, 4, tr("窗口与结果", "Window & results")), integer('commitWidth', tr("提交宽度", "Commit width"), 2, 4, tr("窗口与结果", "Window & results")),
  ] as ParamSpec[]).map(spec => ({ ...spec, visibleWhen: (p: Readonly<ParamValues>) => mainOnly(p) && (spec.key !== 'mulLat' || p.reservation !== 'repeat') })),
  integer('fpMul', tr("浮点乘法延迟", "FP multiply latency"), 10, 40, tr("六指令配置", "FP sequence")),
  integer('fpUnits', tr("浮点乘法部件数", "FP multipliers"), 1, 4, tr("六指令配置", "FP sequence")),
  integer('fpCdb', tr("Tomasulo 广播宽度", "Tomasulo CDB width"), 1, 4, tr("六指令配置", "FP sequence")),
  { key: 'clock', label: tr("时钟周期（ns）", "Clock period (ns)"), type: 'number', default: 1, min: 0.25, max: 10, step: 0.25, group: tr("定量对照", "Comparison") },
].map(spec => spec.key.startsWith('fp') ? { ...spec, visibleWhen: (p: Readonly<ParamValues>) => p.scene === 'classic' } : spec) as ParamSpec[]
export const defaults = defaultParams(specs)
export const presets = scenes.map(s => ({ name: s.name, values: { scene: s.id, programText: s.source, input: s.input, mulII: s.id === 'chains' ? 4 : 1 } }))

export function unfolded(input: number[], recurrence: boolean, reorder: boolean) {
  const ops = scalarPlan({ values: input, increment: 3, recurrence }, reorder ? 2 : 0, reorder)
  // 展开后每轮有自己的临时寄存器。递推的 $8 先清零，避开第八个临时寄存器。
  const lines = ops.map(i => {
    let text = i.text
    if (recurrence && i.element === 7) {
      if (i.action === 'load') text = 'lw $9,7($0)'
      if (i.action === 'add') text = 'add $8,$8,$9'
    }
    return text + '  # A[' + i.element + ']'
  })
  return (recurrence ? ['addi $8,$0,0', ...lines] : lines).join('\n')
}
export function initialData(input: number[]) {
  const regs: number[] = Array(16).fill(0), mem: number[] = Array(64).fill(0)
  mem.splice(0, input.length, ...input)
  mem.fill(-1, 16, 16 + input.length)
  regs[7] = 3
  regs[8] = 4
  regs[9] = input.length
  return { regs, mem }
}

export function programImage(p:ParamValues) {
  if (!custom(p)) return initialData(inputValues(String(p.input)))
  const image: MemoryImage = {regs:Array(16).fill(0),mem:Array(64).fill(0)}
  for(const cell of declarations(String(p.initialState ?? ''),true).cells) image[cell.bank][cell.index]=cell.expected!
  return image
}
export function dataError(p:ParamValues) {
  return custom(p) ? declarations(String(p.initialState ?? ''),true).error ?? declarations(String(p.watchList ?? ''),false).error : inputError(String(p.input))
}

export function compile(text: string) {
  const parsed = parseProgram(text)
  if (!parsed.ok) return { program: [], error: parsed.errors.map(e => tr("第 ", "Line ") + e.line + tr(" 行 · ", " · ") + e.message).join('\n') }
  return { program: parsed.program, error: parsed.program.length ? null : tr("至少需要一条指令。", "Enter at least one instruction.") }
}

// 顺序 ISA 解释器只消费已译码指令。没有预测、窗口、部件或任何微架构状态。
type Visit={pc:number;value:number;address:number;inputs:(number|null)[]}
export function reference(program: RobInstr[], input: number[] | MemoryImage, trace?:Visit[]) {
  const { regs, mem } = Array.isArray(input) ? initialData(input) : structuredClone(input)
  const writers:(number|null)[]=Array(regs.length).fill(null)
  let pc = 0, count = 0, fault: number | null = null
  while (pc < program.length && count < 1024) {
    const i = program[pc], a = regs[i.src1 ?? 0], b = regs[i.src2 ?? 0], k = i.imm ?? 0
    let next = pc + 1, value = 0
    if ((i.op === 'div' && b === 0) || (['lw', 'sw'].includes(i.op) && (a + k < 0 || a + k >= mem.length))) { fault = pc; break }
    switch (i.op) {
      case 'add': value = a + b; break
      case 'addi': value = a + k; break
      case 'sub': value = a - b; break
      case 'mul': value = Math.imul(a, b); break
      case 'div': value = Math.trunc(a / b); break
      case 'and': value = a & b; break
      case 'andi': value = a & k; break
      case 'or': value = a | b; break
      case 'ori': value = a | k; break
      case 'slt': value = Number(a < b); break
      case 'slti': value = Number(a < k); break
      case 'lw': value = mem[a + k]; break
      case 'sw': mem[a + k] = b; break
      case 'beq': if (a === b) next = i.target!; break
      case 'bne': if (a !== b) next = i.target!; break
      case 'j': next = i.target!; break
    }
    if(trace)trace.push({pc,address:a+k,value:i.op==='sw'?b:value,inputs:[i.src1,i.src2].map(r=>r===null?null:writers[r])})
    if (i.dest) {regs[i.dest] = value | 0; writers[i.dest]=count}
    count++
    pc = next
  }
  return { regs, mem, count, fault, finished: fault !== null || pc >= program.length }
}

type Mapping = {task?:{values:number[];increment:number;recurrence:boolean}; addresses:number[]; sources:number[]; error:string|null}
const mappings=new WeakMap<ParamValues,Mapping>()
export function elementMapping(p:ParamValues):Mapping {
  const cached=mappings.get(p)
  if(cached)return cached
  const mapping=analyzeElements(p)
  mappings.set(p,mapping)
  return mapping
}
function analyzeElements(p:ParamValues):Mapping {
  const fail=(error:string):Mapping=>({error,addresses:[],sources:[]})
  const {program,error}=compile(String(p.programText))
  if(error || dataError(p))return fail(error??dataError(p)!)
  const trace:Visit[]=[], image=programImage(p), result=reference(program,image,trace)
  if(!result.finished || result.fault!==null)return fail('顺序运行未正常排空')
  const stores=trace.filter(v=>program[v.pc].op==='sw')
  if(!stores.length)return fail('程序没有提交元素写入')
  if(stores.length>64)return fail('超过单段 64 个元素')
  const values:number[]=[], addresses:number[]=[], sources:number[]=[]
  const written=new Set<number>(), accumulated=new Set<number>()
  let increment:number|null=null,recurrence=false
  for(const store of stores){
    const at=store.inputs[1], sum=at===null?null:trace[at]
    if(!sum || written.has(store.address))return fail('写入缺少独立的读、算、写映射，或同一输出地址被多次覆盖')
    const op=program[sum.pc]
    const loadId=sum.inputs.find(id=>id!==null && program[trace[id].pc].op==='lw')
    if(loadId==null || !['add','addi'].includes(op.op))return fail('L'+program[store.pc].line+tr(" 的写入值无法映射为逐元素加法", " cannot map this store to element-wise addition"))
    const load=trace[loadId], delta=store.value-load.value
    if(written.has(load.address)||sources.includes(load.address))return fail('M['+load.address+'] 被跨轮读取')
    if(op.op==='add' && sum.inputs.some(id=>id!==null && accumulated.has(id)))recurrence=true
    else if(op.op==='add'){
      const other=sum.inputs[0]===loadId?1:0, producer=sum.inputs[other]
      if(producer!==null && program[trace[producer].pc].op!=='addi')return fail('L'+op.line+' 的第二个源随运行改变')
    }
    if(increment===null)increment=delta
    if(!recurrence && delta!==increment)return fail('各元素的加数不同')
    values.push(load.value);addresses.push(store.address);sources.push(load.address)
    written.add(store.address);accumulated.add(at!)
  }
  let prev=0
  if(!stores.every((v,i)=>{prev=recurrence?prev+values[i]:values[i]+increment!;return v.value===prev}))return fail('输出与映射运算不一致')
  return {task:{values,increment:increment!,recurrence},addresses,sources,error:null}
}

export function arrayTask(p: ParamValues) {
  return !!elementMapping(p).task
}
