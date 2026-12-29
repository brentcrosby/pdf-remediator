import {test} from 'node:test'
import assert from 'node:assert/strict'
import {PDFDocument, PDFString, StandardFonts} from 'pdf-lib'
import {inspect,processPDF} from '../src/core.js'
import {annotations,load,inspectTree,name,save,drop} from '../src/document.js'
import {N,get,readPage} from '../src/streams.js'
import {oldSummary} from '../src/structure.js'

async function sample({plain=false,ambiguous=false,link=true}={}){
  const d=await PDFDocument.create()
  const regular=await d.embedFont(StandardFonts.Helvetica)
  const bold=await d.embedFont(StandardFonts.HelveticaBold)
  for(let i=1;i<=2;i++){
    const p=d.addPage([612,792])
    const put=(text,x,y,size=11,font=regular)=>p.drawText(text,{x,y,size,font})
    put('Example bulletin',55,765)
    if(i===1)put('Community budget',55,705,plain?11:22,plain?regular:bold)
    put('Milestones',55,655,plain?11:16,plain?regular:bold)
    put('1. Meet with residents',55,615)
    put('2. Approve spending',55,595)
    put('More information',55,560)
    if(link){
      const ref=d.context.register(d.context.obj({Type:'Annot',Subtype:'Link',P:p.ref,
        Rect:[54,558,149,575],A:{S:'URI',URI:PDFString.of('https://example.org')}}))
      p.node.set(N('Annots'),d.context.obj([ref]))
    }
    for(const [j,row] of [['Name','Month','Cost'],['North','June','$300'],['South','','-$20']].entries())
      row.forEach((s,k)=>{ if(s)put(s,[55,220,370][k],500-j*20,11,j||ambiguous?regular:bold) })
    put('Page '+i,250,25)
  }
  return d.save()
}
const run=(bytes,opts={})=>processPDF(bytes,{mode:'general',...opts})
test('general builds a single H1, lists, regular tables, linked annotations and pagination',async()=>{
  const input=await sample()
  const info=await inspect(input)
  assert.equal(info.format,'unknown')
  assert.equal(info.general.suggested,'0:1')
  const {bytes,report:r}=await run(input)
  assert.equal(r.h1,1)
  assert.equal(r.tables,2)
  assert.equal(r.scopes,6)
  assert.equal(r.links,2)
  assert.equal(r.emptyCells,2)
  assert.equal(r.artifacts,3)
  assert.equal(r.pdfUa1.identified,false)
  assert.ok(r.sha256)
  const d=await load(bytes),first=await load(input),tree=inspectTree(d)
  assert.equal(d.getTitle(),'Community budget')
  assert.equal(tree.nodes.filter(n=>n.role==='LI').length,4)
  assert.ok(tree.nodes.filter(n=>n.role==='Table').every(n=>oldSummary(d.context,n.d).includes('Month')))
  assert.equal(tree.nodes.filter(n=>n.role==='TD'&&!n.ids.length).length,2)
  for(const [i,p] of d.getPages().entries()){
    const runs=p=>readPage(p,i).runs.map(t=>[t.text,t.x,t.y])
    assert.deepEqual(runs(p),runs(first.getPage(i)))
    const [{dict,ref}]=annotations(p)
    assert.equal(name(get(get(dict,'A'),'URI')),'https://example.org')
    assert.equal(tree.ann.get(String(ref)).role,'Link')
  }
})
test('general preserves tagged content, repairs skipped headings, parent tree and missing scope',async()=>{
  const {bytes}=await run(await sample({link:false}),{numbers:false,running:false})
  const d=await load(bytes),tree=inspectTree(d)
  tree.nodes.find(n=>n.role==='H2').d.set(N('S'),N('H4'))
  const header=tree.nodes.find(n=>n.role==='TH')
  drop(header.d,'A')
  drop(tree.root,'ParentTree')
  const output=await run(await save(d))
  const after=inspectTree(await load(output.bytes))
  assert.ok(Object.values(after.problems).every(x=>x===0))
  assert.deepEqual(after.nodes.map(n=>n.role).filter(k=>/^H/.test(k)),['H1','H2','H2'])
  assert.equal(output.report.artifacts,3)
  assert.equal(output.report.scopes,1)
  assert.equal(output.report.retainedMCIDs,tree.byMC.size-3)
})
test('general requires a real title, rejects ambiguous grids and leaves scans for OCR',async()=>{
  const plain=await sample({plain:true})
  await assert.rejects(run(plain),/visible main heading/)
  assert.equal((await run(plain,{titleKey:'0:1'})).report.h1,1)
  await assert.rejects(run(await sample({ambiguous:true})),/ambiguous columns/)
  const blank=await PDFDocument.create()
  blank.addPage()
  await assert.rejects(run(await blank.save()),/OCR/)
})

test('general associates a link added after tagging with a unique text span',async()=>{
  const {bytes}=await run(await sample({link:false}))
  const d=await load(bytes),p=d.getPage(0)
  const ref=d.context.register(d.context.obj({Type:'Annot',Subtype:'Link',
    Rect:[54,558,149,575],A:{S:'URI',URI:PDFString.of('https://example.org')}}))
  p.node.set(N('Annots'),d.context.obj([ref]))
  const {bytes:fixed,report}=await run(await save(d))
  const result=await load(fixed)
  assert.equal(report.links,1)
  assert.equal(inspectTree(result).ann.get(String(ref)).role,'Link')
  assert.equal(name(get(annotations(result.getPage(0))[0].dict,'Contents')),'More information')
})
