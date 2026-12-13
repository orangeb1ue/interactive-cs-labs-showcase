import { describe, expect, it } from 'vitest'
import { createRng } from '../../core/rng'
import type { ParamValues } from '../../core/types'
import { defaults, presets, unfolded, wrongPathFault, inputValues } from './programs'
import { hostDone, initHost, stepHost } from './host'
import { labSimulator, verify } from './engine'
import { correct, output } from './observations'

function runHost(changes: ParamValues = {}) {
  const params = { ...defaults, ...presets[0].values, ...changes }
  let h = initHost(params)
  const frames = [h]
  while (!hostDone(h)) {
    h = stepHost(h, params).state
    frames.push(h)
  }
  expect(verify(h, params)).toBe(true)
  return { h, frames }
}
function runLab(p: ParamValues) {
  const rng=createRng(42)
  let state=labSimulator.initState(p,rng)
  for(let n=0; n<2000 && !labSimulator.isDone(state);n++) state=labSimulator.step(state,p,rng).state
  expect(correct(state,p)).toBe(true)
  return state
}
describe('综合主机的周期边界',()=>{
  it('取指1，按序双流出2，执行3，广播4，消费者启动5',()=>{
    const {h,frames}=runHost({programText:'addi $1,$0,5\nadd $1,$1,$1\nadd $3,$1,$0'})
    const [a,b,c]=h.rows
    expect([a.fetch,a.issue,a.start,a.end,a.ready,a.commit]).toEqual([1,2,3,3,4,5])
    expect([b.issue,b.start,b.end,b.ready,b.commit]).toEqual([2,5,5,6,7])
    expect(frames[2].rows[1].sources).toEqual([{producer:0,value:null},{producer:0,value:null}])
    expect(frames[4].rows[1].sources[0]).toEqual({producer:0,value:5})
    expect(c.sources[0].producer).toBe(b.id)
    expect(h.regs[3]).toBe(10)
  })
  it('窄广播延迟第二个生产者与分支解析，结构冲突有真实代价',()=>{
    const p={programText:'addi $1,$0,1\naddi $2,$0,1\nbeq $2,$1,end\nsw $1,16($0)\nend: addi $3,$0,1'}
    const narrow=runHost(p).h, wide=runHost({...p,cdbWidth:2}).h
    expect(narrow.rows[1].end).toBe(wide.rows[1].end)
    expect(narrow.rows[1].ready).toBe(wide.rows[1].ready!+1)
    expect(narrow.rows[2].end).toBe(wide.rows[2].end!+1)
    expect(narrow.cycle).toBeGreaterThan(wide.cycle)
    expect(narrow.mem[16]).toBe(-1)
  })
  it.each([1,2,4])('%i 个访存端口下，两条独立 Load 按端口数占用部件',memPorts=>{
    const {h}=runHost({programText:'lw $1,0($0)\nlw $2,1($0)',memLat:3,memPorts})
    const [first,second]=h.rows
    expect([first.unit,first.start,first.end]).toEqual(['MEM1',3,5])
    expect([second.unit,second.start,second.end]).toEqual(memPorts===1?['MEM1',6,8]:['MEM2',3,5])
  })
  it('多端口下 Store 等老 Load 完成，后续 Load 在 Store 提交后读到新值',()=>{
    const {h}=runHost({scene:'custom',initialState:'M[0]=9\n$2=42',
      programText:'lw $1,0($0)\nsw $2,0($0)\nlw $3,0($0)',memLat:3,memPorts:4})
    const [load,store,reload]=h.rows
    expect(store.start).toBeGreaterThan(load.end!)
    expect(reload.start).toBeGreaterThanOrEqual(store.commit!)
    expect([h.regs[1],h.mem[0],h.regs[3]]).toEqual([9,42,42])
  })
  it.each(['static-not-taken','static-taken','one-bit','two-bit'])('阈值更新 %s 与逐条解释一致',predict=>{
    const {h,frames}=runHost({predict})
    expect(h.mem.slice(16,19)).toEqual([7,-1,10])
    expect(h.regs[6]).toBe(3)
    expect(frames.every(f=>f.mem[17]===-1)).toBe(true)
    if(predict==='static-not-taken'){
      const branch=h.rows.find(r=>r.pc===4 && r.actual)!
      const bad=h.rows.find(r=>r.pc===5 && r.squash===branch.end)!
      expect(bad.commit).toBeNull()
      expect(bad.issue).not.toBeNull()
      expect(frames[branch.fetch].rows[branch.id].actual).toBeNull()
    }
  })
  it('精确异常与错误路径除零共用恢复边界',()=>{
    const fault=runHost(presets[5].values).h
    expect(fault.rows[fault.trap!].fault).toBe('除数为零')
    expect(fault.regs[1]).toBe(12)
    expect(fault.mem[16]).toBe(-1)
    expect(fault.rows.find(r=>fault.program[r.pc].op==='sw')?.squashReason).toBe('exception')
    const wrong=runHost({programText:wrongPathFault}).h
    expect(wrong.rows.find(r=>r.fault)?.squashReason).toBe('branch')
    expect(wrong.trap).toBeNull()
    expect(wrong.regs[6]).toBe(1)
  })
  it('预约冲突、窗口反压、串行加宽无收益',()=>{
    const p={programText:'mul $1,$7,$7\nmul $2,$7,$7\nmul $3,$7,$7\nmul $4,$7,$7'}
    const linear=runHost({...p,mulLat:5}).h
    const repeated=runHost({...p,reservation:'repeat'}).h
    expect(linear.rows.map(r=>r.start)).toEqual([3,4,5,6])
    expect(repeated.rows.map(r=>r.start)).toEqual([3,4,8,9])
    const small=runHost({...p,robSize:2,stations:1})
    expect(small.frames.some(h=>h.frontWait==='保留站已满')).toBe(true)
    expect(small.frames.every(h=>h.rob.length<=2)).toBe(true)
    const serial={programText:'mul $1,$7,$7\nmul $1,$1,$7\nmul $1,$1,$7'}
    expect(runHost({...serial,issueWidth:1}).h.cycle).toBe(runHost(serial).h.cycle)
  })
  it('有界回跳并可从 JSON 快照重放',()=>{
    const p={...defaults,programText:'here: j here'}
    let h=initHost(p)
    for(let n=0;n<4;n++)h=stepHost(h,p).state
    const saved=JSON.stringify(h)
    expect(stepHost(JSON.parse(saved),p)).toEqual(stepHost(h,p))
    expect(JSON.stringify(h)).toBe(saved)
    while(!hostDone(h))h=stepHost(h,p).state
    expect(h.error).toContain('上限')
  })
  it.each(presets.map(p=>[p.name,p.values] as const))('%s 完整现场通过终态校验',(_,values)=>{runLab({...defaults,...values})})
  it.each([true,false])('五段机直接执行阈值循环与回跳，转发 %s',forwarding=>{
    const p={...defaults,...presets[0].values,machine:'pipeline',forwarding}
    expect(output(runLab(p),p)).toEqual([7,-1,10])
  })
  it('五段机跑同一源码，展开对齐八个中间值；VLIW 与向量保留元素语义',()=>{
    for(const index of [3,4]){
      const p={...defaults,...presets[index].values,input:'2,0,3,-4,6,9,-5,8'}
      const expected=index===3?[5,3,6,-1,9,12,-2,11]:[2,2,5,1,7,16,11,19]
      for(const machine of ['host','pipeline']){
        for(const programText of [p.programText, unfolded(inputValues(p.input),index===4,true)]){
          const q={...p,machine,programText}
          expect(output(runLab(q),q)).toEqual(expected)
        }
      }
      if(index===3) for(const machine of ['vliw','vector']){
        const q={...p,machine}
        expect(output(runLab(q),q)).toEqual(expected)
      }
    }
  })
})
