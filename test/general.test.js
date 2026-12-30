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
test('plain titles are inferred without blocking processing, while ambiguous grids and scans still stop',async()=>{
  const plain=await sample({plain:true})
  const result=await run(plain,{titleKey:''})
  assert.equal(result.report.h1,1)
  assert.match(result.report.headingReview,/Community budget/)
  assert.equal((await load(result.bytes)).getTitle(),'Community budget')
  const override=await run(plain,{titleKey:'0:2'})
  assert.equal((await load(override.bytes)).getTitle(),'Milestones')
  assert.equal(override.report.headingReview,undefined)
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


test('table-only pages export tagged drafts with no invented H1, including on a second pass',async()=>{
  const d=await PDFDocument.create()
  const p=d.addPage()
  const bold=await d.embedFont(StandardFonts.HelveticaBold)
  const body=await d.embedFont(StandardFonts.Helvetica)
  for(const [j,row] of [['Region','Value'],['North','$30'],['East','-$40']].entries())
    row.forEach((text,i)=>p.drawText(text,{x:55+i*200,y:681-j*20,size:12,font:j?body:bold}))
  let input=await d.save()
  for(const pass of [1,2]){
    const info=await inspect(input)
    assert.equal(info.general.problem,undefined)
    assert.deepEqual(info.general.choices,[])
    const {bytes,report}=await run(input,{customTitle:'Example budget',titleKey:''})
    assert.equal(report.h1,0)
    assert.equal(report.draft,true)
    assert.equal(report.tables,1)
    assert.equal(report.preflight.checks.find(c=>c.id==='single-h1').status,'issue')
    assert.equal(report.pdfUa1.identified,false)
    const result=await load(bytes)
    assert.equal(result.getTitle(),'Example budget')
    assert.deepEqual(readPage(result.getPage(0),0).runs.map(t=>t.text),
      ['Region','Value','North','$30','East','-$40'])
    input=bytes
  }
})

test('a long paragraph is kept intact without inventing an H1, even for a long document',async()=>{
  const doc=await PDFDocument.create()
  for(let i=0;i<21;i++)doc.addPage().drawText('This page contains body text but has no visible title.',{size:10,x:55,y:700})
  const {bytes,report}=await run(await doc.save())
  assert.equal(report.h1,0)
  assert.equal(report.draft,true)
  assert.equal((await load(bytes)).getPageCount(),21)
  const selected=await run(bytes,{titleKey:(await inspect(bytes)).general.choices[0].key})
  assert.equal(selected.report.h1,1)
  assert.equal(selected.report.draft,undefined)
})

test('tagged plain text with a standalone span and no title is eligible for repair',async()=>{
  const raw=await run(await sample({plain:true}))
  const doc=await load(raw.bytes)
  drop(doc.getInfoDict(),'Title')
  const tree=inspectTree(doc)
  for(const n of tree.nodes.filter(n=>/^H[1-6]$/.test(n.role)||n.role==='P'))
    n.d.set(N('S'),N('Span'))
  const input=await save(doc)
  const info=await inspect(input)
  assert.ok(info.general.choices.some(c=>c.label.includes('Community budget')))
  const result=await run(input)
  assert.equal(result.report.h1,1)
  assert.match(result.report.headingReview,/Community budget/)
})

async function fillable(change){
  const d=await load((await run(await sample({link:false}))).bytes)
  const p=d.getPage(0),ctx=d.context,tree=inspectTree(d)
  const li=tree.nodes.find(n=>n.role==='LI')
  const fields=['Amount','Cost'].map((label,i)=>{
    const dict=ctx.obj({Type:'Annot',Subtype:'Widget',P:p.ref,FT:'Tx',Rect:[50,100+i*25,150,120+i*25],
      T:PDFString.of(label),TU:PDFString.of(label),V:PDFString.of('17.56'),
      AA:{F:{S:'JavaScript',JS:PDFString.of('AFNumber_Format(2, 0, 0, 0, "", true);')}}})
    if(!i)change?.(dict,ctx)
    return ctx.register(dict)
  })
  p.node.set(N('Annots'),ctx.obj(fields))
  d.catalog.set(N('AcroForm'),ctx.obj({Fields:fields}))
  const ref=ctx.register(ctx.obj({Type:'StructElem',S:'Form',P:li.ref,
    K:fields.map(Obj=>({Type:'OBJR',Obj,Pg:p.ref}))}))
  li.d.set(N('K'),ctx.obj([...li.kids.map(n=>n.ref),ref]))
  return save(d)
}

test('tagged forms preserve values, split controls and place widgets in the list body',async()=>{
  const input=await fillable()
  const result=await run(input), d=await load(result.bytes), tree=inspectTree(d)
  assert.equal(result.report.widgets,2)
  assert.equal(result.report.splitControls,1)
  assert.equal(result.report.h1,1)
  assert.ok(Object.values(tree.problems).every(x=>!x))
  const controls=annotations(d.getPage(0))
  assert.equal(controls.length,2)
  for(const {ref,dict} of controls){
    const owner=tree.ann.get(String(ref))
    assert.equal(owner.role,'Form')
    assert.equal(owner.parent.role,'LBody')
    assert.equal(name(get(dict,'V')),'17.56')
    assert.equal(name(get(get(get(dict,'AA'),'F'),'JS')),'AFNumber_Format(2, 0, 0, 0, "", true);')
  }
  assert.equal((await run(result.bytes)).report.splitControls,0)
  await assert.rejects(processPDF(input,{mode:'strip'}),/interactive form/)
})

test('unsupported actions and signature markers still stop export',async()=>{
  for(const change of [
    d=>get(get(d,'AA'),'F').set(N('JS'),PDFString.of('AFNumber_Format(2, 0, 0, 0, "", true); extra();')),
    (d,c)=>get(get(d,'AA'),'F').set(N('Next'),c.obj({S:'Launch'})),
    (d,c)=>d.set(N('A'),c.obj({S:'JavaScript',JS:PDFString.of('extra();')}))
  ])await assert.rejects(run(await fillable(change)),/unsupported PDF action/)
  await assert.rejects(run(await fillable(d=>d.set(N('FT'),N('Sig')))),/signature/)
  assert.ok((await run(await fillable(d=>drop(d,'TU')))).report.warnings.some(s=>s.includes('tooltip')))
})

test('recovers missing widget tags and preserves hierarchical fields with inherited labels',async()=>{
  const doc=await load(await fillable()),ctx=doc.context,tree=inspectTree(doc)
  const grouped=tree.nodes.find(n=>n.role==='Form')
  grouped.d.set(N('S'),N('Span'))
  const items=get(grouped.d,'K')
  items.remove(1)
  const acro=get(doc.catalog,'AcroForm'), fields=get(acro,'Fields')
  const widget=fields.lookup(0)
  const parent=ctx.register(ctx.obj({T:get(widget,'T'),TU:get(widget,'TU'),FT:'Tx',Kids:[fields.get(0)]}))
  drop(widget,'FT','TU','T')
  widget.set(N('Parent'),parent)
  fields.set(0,parent)
  const result=await run(await save(doc))
  const output=await load(result.bytes), after=inspectTree(output)
  assert.equal(result.report.newForms,2)
  assert.equal(result.report.widgets,2)
  assert.ok(Object.values(after.problems).every(v=>!v))
  for(const {ref} of annotations(output.getPage(0)))assert.equal(after.ann.get(String(ref)).role,'Form')
})

test('repairs a missing interior blank and artifacts an exposed path without changing text',async()=>{
  const doc=await load((await run(await sample({link:false}))).bytes),ctx=doc.context
  const tree=inspectTree(doc), row=tree.nodes.find(n=>n.role==='Table').kids[2]
  get(row.d,'K').remove(1)
  const p=doc.getPage(0)
  p.node.addContentStream(ctx.register(ctx.flateStream('q 10 10 m 200 10 l S Q')))
  const result=await run(await save(doc))
  const output=await load(result.bytes),after=inspectTree(output)
  const cells=after.nodes.find(n=>n.role==='Table').kids[2].kids
  assert.equal(cells.length,3)
  assert.deepEqual(cells.map(c=>c.ids.length),[1,0,1])
  assert.equal(result.report.emptyCells,1)
  assert.equal(result.report.pathArtifacts,1)
  assert.ok(readPage(output.getPage(0),0).paint.every(t=>t.artifact))
  assert.equal((await run(result.bytes)).report.pathArtifacts,undefined)
})

test('multiple widgets sharing one inherited field remain distinct, even without original widget tags',async()=>{
  const doc=await load(await fillable()),ctx=doc.context,tree=inspectTree(doc)
  const form=tree.nodes.find(n=>n.role==='Form')
  drop(form.d,'K')
  const acro=get(doc.catalog,'AcroForm'), fields=get(acro,'Fields')
  const parent=ctx.register(ctx.obj({FT:'Tx',T:PDFString.of('Total'),TU:PDFString.of('Total amount'),
    V:PDFString.of('17.56'),Kids:fields,AA:get(fields.lookup(0),'AA')}))
  for(let i=0;i<2;i++){
    const widget=fields.lookup(i)
    drop(widget,'FT','T','V','TU','AA')
    widget.set(N('Parent'),parent)
  }
  acro.set(N('Fields'),ctx.obj([parent]))
  const result=await run(await save(doc))
  const output=await load(result.bytes),after=inspectTree(output)
  assert.equal(result.report.widgets,2)
  assert.equal(result.report.newForms,2)
  const controls=annotations(output.getPage(0))
  assert.equal(new Set(controls.map(w=>after.ann.get(String(w.ref)).ref)).size,2)
  for(const {dict} of controls)assert.equal(name(get(get(dict,'Parent'),'V')),'17.56')
  assert.ok(Object.values(after.problems).every(v=>!v))
})
