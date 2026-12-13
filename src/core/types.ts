import type { Rng } from './rng'

interface ParamBase {
  key: string
  /** 中文标签，必要时附英文 */
  label: string
  /** 解释该参数的含义与影响 */
  help?: string
  /** 分组标题（参数较多时） */
  group?: string
  /** 仅控制参数面板显示，隐藏值仍参与初始化、预设与保存恢复。 */
  visibleWhen?: (values: Readonly<ParamValues>) => boolean
  /** 仅改变显示，单独修改时保留模拟轨迹。 */
  viewOnly?: boolean
}

export interface NumberParamSpec extends ParamBase {
  type: 'number'
  default: number
  min?: number
  max?: number
  integer?: boolean
  step?: number
  unit?: string
}

export interface SelectParamSpec extends ParamBase {
  type: 'select'
  default: string
  options: { value: string; label: string }[]
}

export interface BoolParamSpec extends ParamBase {
  type: 'boolean'
  default: boolean
}

export interface TextParamSpec extends ParamBase {
  type: 'text'
  default: string
  multiline?: boolean
  placeholder?: string
  /** 返回错误消息字符串表示非法；null 表示合法 */
  validate?: (value: string) => string | null
}

export type ParamSpec = NumberParamSpec | SelectParamSpec | BoolParamSpec | TextParamSpec

/** 参数取值集合：number | string | boolean，键为 ParamSpec.key */
export type ParamValues = Record<string, number | string | boolean>

/** 从参数规格构建默认值 */
export function defaultParams(specs: readonly ParamSpec[]): ParamValues {
  const out: ParamValues = {}
  for (const s of specs) out[s.key] = s.default
  return out
}

/** 浅合并预设/恢复值，只保留规格中存在的键并做基本类型校正 */
export function coerceParams(specs: readonly ParamSpec[], raw: Record<string, unknown>): ParamValues {
  const out = defaultParams(specs)
  for (const s of specs) {
    const v = raw[s.key]
    if (v === undefined || v === null) continue
    if (s.type === 'number') {
      const n = typeof v === 'number' ? v : Number(v)
      if (Number.isFinite(n)) out[s.key] = n
    } else if (s.type === 'boolean') {
      if (typeof v === 'boolean') out[s.key] = v
    } else {
      if (typeof v === 'string') out[s.key] = v
    }
  }
  return out
}

// ---------------- 事件与指标 ----------------

/** 一次模拟中发生的离散事件。seq 由工作台统一分配，引擎无需维护。 */
export interface SimEvent {
  /** 模拟时间（单位由实验定义并在 UI 标注） */
  t: number
  /** 事件类别键，如 'arrive' | 'dispatch' | 'pagefault' | 'retransmit' */
  kind: string
  /** 事件主体，如进程名、节点名、连接端 */
  actor?: string
  /** 一句话说明发生了什么（界面直接展示） */
  message: string
  /** 解释为什么发生 / 机制依据（教学解释） */
  explanation?: string
  /** 结构化附加数据（供可视化/导出使用） */
  data?: Record<string, unknown>
}

export interface Metric {
  key: string
  label: string
  value: number | string
  unit?: string
  help?: string
}

export interface MetricGroup {
  title: string
  metrics: Metric[]
}

// ---------------- 模拟器 ----------------

export interface StepOutcome<S> {
  /** 推进一步后的新状态 */
  state: S
  /** 本步产生的事件（0 个或多个） */
  events: SimEvent[]
}

/**
 * 模拟器接口。step() 推进一个"原子步"（实验自行定义粒度，并在 assumptions 中说明，
 * 例如：调度实验 1 步 = 1 个时间单位；流水线实验 1 步 = 1 个时钟周期）。
 */
export interface Simulator<S, P extends ParamValues = ParamValues> {
  initState(params: P, rng: Rng): S
  step(state: S, params: P, rng: Rng): StepOutcome<S>
  /** 是否已到达终态 */
  isDone(state: S): boolean
  /** 从当前状态计算统计指标（必须从真实状态聚合，不允许伪造） */
  metrics(state: S): MetricGroup[]
  /** 当前步的一句话概要，用于解释面板标题；缺省时用本步第一条事件 */
  describeStep?(state: S): string
}

export interface StateViewProps<S, P extends ParamValues = ParamValues> {
  /** 当前展示（时间线定位）的状态快照 */
  state: S
  /** 回放实验中，当前运行最后一个已记录的快照。 */
  latestState?: S
  params: P
  /** 当前历史步序号 */
  stepIndex: number
  /** 本步事件 */
  events: readonly SimEvent[]
  /** 动画开关（用户选择减少动态效果时为 false） */
  animate: boolean
  /**
   * 当前快照是否为最新一步且可安全编辑（工作台注入；未提供时视图可自行决定）。
   * 回看历史步骤或运行中应为 false——视图不得原地修改历史快照。
   */
  editable?: boolean
  /** 工作台用新参数重建轨迹；可指定重建后停在哪一步，默认从初始步骤开始。 */
  onChangeParams?: (params: P, changedKey?: string, step?: number) => void
  /** 定位步骤；未来步骤由工作台按统一步数上限生成历史。 */
  onSeek?: (step: number) => void
  /** 使用工作台的有界完成逻辑。 */
  onFinish?: () => void
  study?: {
    slot: 'A' | 'B'
    peer?: { state: S; latestState?: S; params: P; frames?:()=>readonly S[] }
    baseline?: { state: S; params: P; frames?:()=>readonly S[] }
    frames?:()=>readonly S[]
    switchSlot: () => void
    candidate: (params:P) => void
    loadA?: (params:P) => void
    annotate?: (values:Partial<P>) => void
    save: () => void
    restore: () => void
    element: number
    selectElement: (index: number) => void
  }
}

export const SAVE_FORMAT = 'cs-lab-experiment'
export const SAVE_VERSION = 1

export interface SaveFile {
  format: typeof SAVE_FORMAT
  version: number
  experimentId: string
  params: ParamValues
  seed: number
  /** 当前步序号（可选恢复进度；默认 0 从头开始） */
  stepIndex?: number
  savedAt: string
  appVersion: string
  studyPair?: {
    version: 1
    active: 'A' | 'B'
    recordedStep: number
    peer?: { params: ParamValues; seed: number; stepIndex: number; recordedStep: number }
  }
}

export function buildSaveFile(
  experimentId: string,
  params: ParamValues,
  seed: number,
  stepIndex: number,
  appVersion: string,
): SaveFile {
  return {
    format: SAVE_FORMAT,
    version: SAVE_VERSION,
    experimentId,
    params,
    seed,
    stepIndex,
    savedAt: new Date().toISOString(),
    appVersion,
  }
}

export function parseSaveFile(text: string): SaveFile {
  const raw = JSON.parse(text) as Partial<SaveFile>
  if (raw.format !== SAVE_FORMAT) throw new Error(`不支持的文件格式: ${String(raw.format)}`)
  if (raw.version !== SAVE_VERSION) throw new Error(`不支持的文件版本: ${String(raw.version)}`)
  if (typeof raw.experimentId !== 'string' || typeof raw.params !== 'object' || raw.params === null) {
    throw new Error('文件缺少 experimentId 或 params')
  }
  if (typeof raw.seed !== 'number') throw new Error('文件缺少随机种子 seed')
  return raw as SaveFile
}

