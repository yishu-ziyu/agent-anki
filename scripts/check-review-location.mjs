import assert from 'node:assert/strict';
import { build } from 'vite';
const result = await build({
  configFile:false, logLevel:'error',
  build:{ write:false, lib:{entry:'src/reviewLocation.ts',formats:['es']},minify:false },
});
const js=result[0].output[0].code;
const {reviewLocation} = await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
const page = s => ({glyphs:Array.from(s,(c,i)=>({c,x:i*10,y:20,w:10,h:10,line:0})),spans:[]});
const mark={quote:'基期是基准',blank:'基',nth:1};
assert.equal(reviewLocation(mark,page(mark.quote))[0].x,30);
assert.deepEqual(reviewLocation(mark,page('别的句子')),[]);
assert.deepEqual(reviewLocation(mark,page(mark.quote+mark.quote)),[]);
assert.deepEqual(reviewLocation({...mark,blank:'丢失'},page(mark.quote)),[]);
assert.deepEqual(reviewLocation({region:[30,20,100,50],io:{size:[200,100],masks:[{id:'m',rect:[10,12,40,36]}]}}),[{id:'m',x:35,y:26,w:20,h:18}]);
console.log('ok   locate cloze, avoid missing/ambiguous text, project the picture mask');
const quote = 'A-B differs from AB';
assert.equal(reviewLocation({quote,blank:'AB',nth:0},page(quote))[0]?.x,170);
assert.deepEqual(reviewLocation({quote,blank:'AB',nth:1},page(quote)),[]);
