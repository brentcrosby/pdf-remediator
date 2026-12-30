// Repair the standard, implicitly encoded checkbox font. PDF.js already
// uses this freely redistributable substitute to render ZapfDingbats.
import { PDFDict } from 'pdf-lib'
import { Encodings, Font, FontNames } from '@pdf-lib/standard-fonts'
import data from './dingbats-data.js'
import { get, N } from './streams.js'
import { name } from './document.js'

const metrics=Font.load(FontNames.ZapfDingbats)
const encoding=Encodings.ZapfDingbats
const codes=new Map()
for(const cp of encoding.supportedCodePoints){
  const {code,name: glyph}=encoding.encodeUnicodeCodePoint(cp)
  if(!codes.has(code))codes.set(code,{cp,glyph,width:metrics.getWidthOfGlyph(glyph)})
}
const hex=(n,len)=>n.toString(16).toUpperCase().padStart(len,'0')
export function embedCheckboxFonts(doc){
  const ctx=doc.context
  let count=0,descriptor,unicode
  for(const [,font] of ctx.enumerateIndirectObjects()){
    if(!(font instanceof PDFDict)||name(get(font,'Type'))!=='Font'||
       name(get(font,'Subtype'))!=='Type1'||name(get(font,'BaseFont'))!=='ZapfDingbats'||
       get(font,'Encoding')||get(font,'FontDescriptor')||get(font,'Widths')||get(font,'ToUnicode'))continue
    if(!descriptor){
      const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0))
      const stream=ctx.register(ctx.flateStream(bytes,{Subtype:'Type1C'}))
      descriptor=ctx.register(ctx.obj({Type:'FontDescriptor',FontName:'ChromDingbatsOTF',
        Flags:4,FontBBox:[-1,-164,981,826],ItalicAngle:0,Ascent:826,Descent:-164,
        CapHeight:820,StemV:90,FontFile3:stream}))
      const entries=[...codes].sort((a,b)=>a[0]-b[0]).map(([code,g])=>'<'+hex(code,2)+'> <'+hex(g.cp,4)+'>')
      const chunks=[]
      for(let i=0;i<entries.length;i+=100){
        const part=entries.slice(i,i+100)
        chunks.push(part.length+' beginbfchar\n'+part.join('\n')+'\nendbfchar')
      }
      unicode=ctx.register(ctx.flateStream(new TextEncoder().encode(
        '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Dingbats-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n'+
        chunks.join('\n')+'\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n')))
    }
    const differences=[...codes].sort((a,b)=>a[0]-b[0]).flatMap(([code,g])=>[code,N(g.glyph)])
    font.set(N('BaseFont'),N('ChromDingbatsOTF'))
    font.set(N('FontDescriptor'),descriptor)
    font.set(N('Encoding'),ctx.obj({Type:'Encoding',Differences:differences}))
    font.set(N('FirstChar'),ctx.obj(0))
    font.set(N('LastChar'),ctx.obj(255))
    font.set(N('Widths'),ctx.obj(Array.from({length:256},(_,i)=>codes.get(i)?.width||0)))
    font.set(N('ToUnicode'),unicode)
    count++
  }
  return count
}
