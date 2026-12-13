// Fixed-slot teaching machine. All slots sample operands before end-of-cycle writes.
export const bundleExample = 'L.D F1,0(R0) | - | - | - | -\n- | - | - | - | -\n- | - | ADD.D F3,F1,F2 | - | -\n- | - | - | - | -\n- | - | - | - | -\nS.D F3,27(R0) | - | - | - | -'
const grammar = [
  { names:['L.D','S.D'], type:0, operands:'F,off(R)', regex:/^(F\d+)\s*,\s*([+-]?\d+)\s*\(\s*(R\d+)\s*\)$/i, latency:2 },
  { names:['ADD.D','SUB.D','MUL.D','DIV.D'], type:1, operands:'Fd,Fa,Fb', regex:/^(F\d+)\s*,\s*(F\d+)\s*,\s*(F\d+)$/i, latency:3 },
  { names:['DADDUI'], type:2, operands:'Rd,Ra,#imm', regex:/^(R\d+)\s*,\s*(R\d+)\s*,\s*#?([+-]?\d+)$/i, latency:1 },
  { names:['BNE'], type:2, operands:'Ra,Rb,label', regex:/^(R\d+)\s*,\s*(R\d+)\s*,\s*([A-Z_]\w*)$/i, latency:1 },
]
export const bundleHelp = grammar.map(g=>g.names.join('/')+' '+g.operands+' · '+g.latency+' 拍').join('\n')+'\n一行一束，| 分槽，- 或 NOP 为空槽。标签指向束，// 后为注释。'
type Operation = { name:string; args:string[]; latency:number; text:string; line:number; slot:number }
type Result = { op:Operation; issue:number; end:number; dest:string; value:number }
export function parseBundles(source:string,profile:string) {
  const types=profile==='3/3/2'?[0,0,0,1,1,1,2,2]:[0,0,1,1,2]
  const bundles:(Operation|null)[][]=[], labels=new Map<string,number>()
  for(const [i,raw] of source.split(/\r?\n/).entries()){
    let line=raw.split('//')[0].trim()
    if(!line)continue
    const label=/^([a-z_]\w*):\s*/i.exec(line)
    if(label){
      const key=label[1].toUpperCase()
      if(labels.has(key))throw Error('第 '+(i+1)+' 行 · 重复标签 '+key)
      labels.set(key,bundles.length)
      line=line.slice(label[0].length)
    }
    if(!line)continue
    const slots=line.split('|'), where='第 '+(i+1)+' 行 · 束 '+(bundles.length+1)
    if(slots.length!==types.length)throw Error(where+' 需要 '+types.length+' 个槽')
    bundles.push(slots.map((raw,slot)=>{
      const text=raw.trim().toUpperCase()
      if(!text || ['NOP','-'].includes(text))return null
      const name=text.split(/\s/)[0], spec=grammar.find(g=>g.names.includes(name))
      const args=spec?.regex.exec(text.slice(name.length).trim())?.slice(1)
      if(!spec || !args || spec.type!==types[slot])throw Error(where+' 槽 '+(slot+1)+' · '+text+' 与槽型或操作数不符')
      return {name,args,latency:spec.latency,text,line:i+1,slot:slot+1}
    }))
    if(bundles.length>64)throw Error('程序上限 64 束')
  }
  if(!bundles.length)throw Error('至少需要一束')
  for(const op of bundles.flat())if(op?.name==='BNE' && !labels.has(op.args[2]))throw Error('第 '+op.line+' 行 · 未定义标签 '+op.args[2])
  return {bundles,labels,width:types.length}
}
export function executeBundles(source:string, profile:string, initial:Record<string,number>={}, until=320){
  const {bundles,labels,width}=parseBundles(source,profile)
  const values:Record<string,number>={F2:3,...initial}
  const pending:Result[]=[], log:Result[]=[]
  let pc=0,cycle=0,issued=0,error=''
  while((pc<bundles.length || pending.length) && cycle<Math.min(until,320)){
    cycle++
    const batch:Result[]=[]
    const read=(key:string,op:Operation)=>{
      const blocker=pending.find(r=>r.dest===key)
      if(blocker)throw Error(key+' 等待第 '+blocker.op.line+' 行槽 '+blocker.op.slot+' 至 '+(blocker.end+1)+' 拍；当前 '+op.text)
      return values[key] ?? (key.startsWith('M[')?Number(key.slice(2,-1))+1:0)
    }
    let next=pc+1
    try {
      for(const op of bundles[pc]??[]){
        if(!op)continue
        try{
          const [a,b,c]=op.args
          let dest=a,value:number
          if(op.name==='BNE'){dest='';value=Number(read(a,op)!==read(b,op));if(value)next=labels.get(c)!}
          else if(op.name==='DADDUI')value=read(b,op)+Number(c)
          else if(op.name==='L.D'||op.name==='S.D'){
            const addr=read(c,op)+Number(b)
            if(!Number.isInteger(addr)||addr<0||addr>=1024)throw Error('地址越界 '+addr)
            const cell='M['+addr+']'
            if(op.name==='S.D'){dest=cell;value=read(a,op)}else value=read(cell,op)
          }else{
            const x=read(b,op), y=read(c,op)
            if(op.name==='DIV.D' && !y)throw Error('除数为零')
            value=op.name==='ADD.D'?x+y:op.name==='SUB.D'?x-y:op.name==='MUL.D'?x*y:x/y
          }
          if(dest && [...batch,...pending].some(r=>r.dest===dest))throw Error('目的冲突 '+dest)
          batch.push({op,issue:cycle,end:cycle+op.latency-1,dest,value})
        }catch(e){throw Error('第 '+op.line+' 行 · 束 '+(pc+1)+' 槽 '+op.slot+' · '+(e as Error).message)}
      }
    }catch(e){error=(e as Error).message;break}
    if(pc<bundles.length)issued++
    pc=next
    pending.push(...batch)
    log.push(...batch)
    for(let n=pending.length-1;n>=0;n--)if(pending[n].end===cycle){
      const [result]=pending.splice(n,1)
      if(result.dest)values[result.dest]=result.value
    }
  }
  const done=pc>=bundles.length && !pending.length
  if(!done && cycle===320 && !error)error='达到 320 拍，验证未完成'
  return {cycle,issued,done,error,width,values,log,bundles}
}
