/**
 * 确定性可序列化伪随机数发生器（mulberry32）。
 *
 * 所有模拟引擎必须且只能通过本模块获取随机性：
 * - 相同种子 => 相同序列 => 相同模拟结果（可复现要求）。
 * - 引擎内禁止使用 Math.random() / Date.now()。
 * - 状态是一个整数，可随保存文件一起序列化，恢复后继续产生相同序列。
 */
export interface Rng {
  /** 返回 [0, 1) 内的浮点数 */
  next(): number
  /** 返回 [minIncl, maxIncl] 内的整数，minIncl === maxIncl 时恒返回该值 */
  int(minIncl: number, maxIncl: number): number
  /** 以 next() < p 的概率返回 true */
  chance(p: number): boolean
  /** 从数组中等概率取一个元素（数组不得为空） */
  pick<T>(arr: readonly T[]): T
  /** 返回打乱后的新数组，不修改原数组（Fisher–Yates） */
  shuffle<T>(arr: readonly T[]): T[]
}

/** 内部符号：读取发生器当前状态整数（仅本模块的序列化函数使用） */
const STATE = Symbol('rngState')

function makeRng(a0: number): Rng {
  let a = a0 >>> 0
  return {
    next() {
      a = (a + 0x6d2b79f5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    },
    int(minIncl, maxIncl) {
      if (!Number.isInteger(minIncl) || !Number.isInteger(maxIncl)) {
        throw new Error(`Rng.int 需要整数边界，收到 [${minIncl}, ${maxIncl}]`)
      }
      if (maxIncl < minIncl) throw new Error(`Rng.int 区间非法 [${minIncl}, ${maxIncl}]`)
      return minIncl + Math.floor(this.next() * (maxIncl - minIncl + 1))
    },
    chance(p) {
      return this.next() < p
    },
    pick(arr) {
      if (arr.length === 0) throw new Error('Rng.pick 不能用于空数组')
      return arr[Math.floor(this.next() * arr.length)]
    },
    shuffle(arr) {
      const out = [...arr]
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(this.next() * (i + 1))
        ;[out[i], out[j]] = [out[j], out[i]]
      }
      return out
    },
    [STATE]: () => a >>> 0,
  } as Rng
}

export function createRng(seed: number): Rng {
  return makeRng(seed)
}

/** 提取当前状态整数，用于保存文件；restoreRng(serializeRng(r)) 之后序列完全一致 */
export function serializeRng(r: Rng): number {
  const get = (r as unknown as Record<symbol, unknown>)[STATE]
  if (typeof get !== 'function') throw new Error('该 Rng 不支持状态序列化')
  return (get as () => number)()
}

/** 从保存的状态整数恢复，之后继续产生相同序列 */
export function restoreRng(state: number): Rng {
  return makeRng(state)
}
