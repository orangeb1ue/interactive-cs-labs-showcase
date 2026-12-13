import { describe, expect, it } from 'vitest'
import { buildSaveFile, coerceParams, parseSaveFile } from '../../core/types'
import { initHost, stepHost, hostDone } from './host'
import { compile, defaults, elementMapping, programImage, reference, specs } from './programs'
import { declarations, starter } from './program-data'
import { observed } from './observations'
import { verify } from './engine'
import { courseDefault, courseFrame, mappedDraft } from './course-models'
import { executeBundles } from './bundles'
import { explainCycle } from './cycle-explanation'

function run(programText=starter,initialState='',extra={}){
  const p={...defaults,programText,initialState,...extra}
  let host=initHost(p)
  const frames=[host]
  while(!hostDone(host)){host=stepHost(host,p).state;frames.push(host)}
  return {host,frames,p}
}
describe('程序、版本与观察边界',()=>{
  it('逐拍解释分别定位占用部件的启动拍和赢得广播的指令',()=>{
    const source='addi $1,$0,1\naddi $2,$0,2'
    const serial=run(source,'',{aluUnits:1,aluLat:3}).frames[4]
    expect(explainCycle(serial,serial.rows[1])).toMatchObject({
      title:'等待执行部件', evidence:[{id:0,cycle:3}],
    })
    const parallel=run(source).frames[4]
    expect(explainCycle(parallel,parallel.rows[1])).toMatchObject({
      title:'等待广播带宽', evidence:[{id:0,cycle:4}],
    })
  })
  it('回看 2、4、8、9 拍时区分唤醒、执行与生效',()=>{
    const {host,frames,p}=run()
    expect(frames[2].rows[1].sources).toEqual([{producer:0,value:null},{producer:0,value:null}])
    expect(frames[4].cdb).toEqual([{id:0,granted:true,wakes:[{id:1,source:0},{id:1,source:1}]}])
    expect(frames[8].rows[2]).toMatchObject({addr:27,value:10,ready:8,commit:null})
    expect(frames[8].mem[27]).toBe(0)
    expect(frames[9].mem[27]).toBe(10)
    expect(verify(host,p)).toBe(true)
    expect(frames[2].rows[1].value).toBeNull()
  })
  it('手工观察和实写地址并存，保存重载后现场可重建',()=>{
    const {host,p}=run(starter.replace('27','28'),'M[27]=-3',{watchList:'M[27]=-1'})
    const result=observed(host,p)
    expect(result[0]).toMatchObject({value:-3,cell:{label:'M[27]',expected:-1}})
    expect(result[1]).toMatchObject({value:10,cell:{label:'M[28]'},writer:{id:2}})
    const saved=buildSaveFile('arch-pipeline-ilp',p,42,9,'1')
    const restored=coerceParams(specs,parseSaveFile(JSON.stringify(saved)).params)
    expect(run(String(restored.programText),String(restored.initialState),restored).host).toEqual(host)
    expect(run(String(p.programText),String(p.initialState),{...p,scene:'chains',dataMode:'explicit'}).host).toEqual(host)
  })
  it('相同数值仍保留最近一次提交的不同生产者',()=>{
    const {host}=run('addi $1,$0,5\naddi $2,$0,5\nmul $3,$2,$1\nadd $4,$2,$1','',{issueWidth:1,stations:1})
    expect(host.rows[3].sources).toEqual([{producer:1,value:5},{producer:0,value:5}])
  })
  it('宽广播先改变第 4 拍仲裁，再改变解析拍；错路 Store 始终未生效',()=>{
    const src='addi $1,$0,1\naddi $2,$0,1\nbeq $2,$1,done\nsw $1,27($0)\ndone: addi $3,$0,1'
    const a=run(src,'M[27]=-1'),b=run(src,'M[27]=-1',{cdbWidth:2})
    expect(a.frames[4].cdb.map(c=>c.granted)).toEqual([true,false])
    expect(b.frames[4].cdb.map(c=>c.granted)).toEqual([true,true])
    expect(a.host.rows[2].end).toBe(b.host.rows[2].end!+1)
    for(const r of [a,b]){expect(r.frames.every(f=>f.mem[27]===-1)).toBe(true);expect(r.host.regs[3]).toBe(1)}
    const serial='mul $1,$7,$7\nmul $2,$1,$7\nmul $3,$2,$7'
    expect(run(serial,'$7=2').host.cycle).toBe(run(serial,'$7=2',{cdbWidth:2}).host.cycle)
  })
  it('冷目标阻塞取指且方向正确，再次访问可命中',()=>{
    const src='addi $1,$0,2\nloop: addi $1,$1,-1\nbne $1,$0,loop\nsw $1,27($0)'
    const a=run(src,'',{predict:'static-taken',targetPolicy:'btb'}),b=run(src,'',{predict:'static-taken'})
    const visits=a.host.rows.filter(r=>r.pc===2 && r.actual!==null)
    expect(visits[0]).toMatchObject({predicted:true,actual:true,targetSource:'BTB 未命中'})
    expect(visits[0].targetAt).toBe(visits[0].end)
    expect(visits[1].targetSource).toBe('BTB 命中')
    expect(a.host.cycle).toBeGreaterThan(b.host.cycle)
    expect(verify(a.host,a.p)).toBe(true)
  })
  it('稀疏初值、边界、错误行、保守访存次序与运行故障',()=>{
    expect(declarations('M[3..5]=0,1,2\n$1=-1',true).cells).toHaveLength(4)
    for(const bad of ['$0=1','$16=1','M[64]=1','M[0..1]=5','M[1]=1\nM[1]=2']) expect(declarations(bad,true).error).toMatch(/行/)
    expect(compile('# 空\n').error).toBeTruthy()
    expect(compile('loop:\n\n# 行\nj typo').error).toContain('第 4 行')
    const {host,frames}=run('sw $1,27($0)\nlw $2,28($0)\nlw $3,27($0)\nsw $1,64($0)','$1=7')
    expect(frames.some(f=>f.dispatches.some(d=>d.reason==='访存次序 #0'))).toBe(true)
    expect(host.rows[host.trap!].fault).toContain('64')
    expect(host.regs[3]).toBe(7)
    const endless=run('again: j again')
    expect(endless.host.error).toContain('验证未完成')
    expect(reference(endless.host.program,programImage(endless.p))).toMatchObject({count:1024,finished:false})
  })
})
describe('Assembly dialects and element mapping',()=>{
  it('从含独占标签、空行和非零输出基址的循环生成可编辑版本',()=>{
    const r=run('again:\n\nlw $4,0($2) # input\naddi $5,$4,-2\nsw $5,20($2)\naddi $2,$2,1\nbne $2,$9,again','$9=3\nM[0..2]=3,8,12')
    expect(elementMapping(r.p)).toMatchObject({addresses:[20,21,22],sources:[0,1,2],task:{increment:-2,recurrence:false}})
    for(const k of ['bundle','vector'] as const){
      const cfg=mappedDraft(k,r.p,courseDefault(k)),f=courseFrame(k,cfg,1000)
      expect(f.error).toBeFalsy();expect(f.done).toBe(true)
      expect(cfg.mapping.split('\n').map(l=>f.values[l.split('=')[1]])).toEqual([1,6,10])
    }
  })
  it('手改浮点目的、向量操作、槽及数据初值，产生可核查的值',()=>{
    const fp=courseFrame('classic',{...courseDefault('classic'),src:'ADD.D F7,F1,F2\nMUL.D F8,F7,F2',initial:'F1=5\nF2=5'},320)
    expect(fp.values.F8).toBe(50)
    const v={...courseDefault('vector'),src:'LV V1,(R2),2\nSUBV V3,V1,V0\nSV (32),V3',initial:'R2=4\nV0=1,2,3,4'}
    expect(courseFrame('vector',v,320).values['M[35]']).toBe(7)
    expect(courseFrame('vector',{...v,enabled:false},320).cycle).toBeGreaterThan(courseFrame('vector',v,320).cycle)
    const bundle=courseDefault('bundle')
    expect(executeBundles(bundle.src.replace('ADD.D','SUB.D'),bundle.profile,{F2:5}).values['M[27]']).toBe(-4)
    expect(()=>executeBundles('ADD.D F1,F2,F3 | - | - | - | -','2/2/1')).toThrow(/束 1 槽 1/)
    const hazard=executeBundles(bundle.src.split('\n').filter((_,i)=>i!==1).join('\n'),bundle.profile)
    expect(hazard.error).toContain('槽 3')
    expect(courseFrame('static',courseDefault('static'),10000).note).toContain('一致')
  })
})
