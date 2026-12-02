import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {extname,join,resolve} from 'node:path';

const output=resolve(process.argv[2]);
const html=await readFile(join(output,'index.html'),'utf8');
const worker=await readFile(join(output,'sw.js'),'utf8');
const [,version,files]=worker.match(/^const BUILD = "([a-f0-9]{64})";\nconst FILES = (\[[^\n]+\]);\n/)??[];
assert.ok(version&&files,'Missing offline shell version');
const entries=JSON.parse(files);
const digest=createHash('sha256').update(worker.slice(worker.indexOf('\n',worker.indexOf('\n')+1)+1));
for(const file of entries) digest.update(file).update(await readFile(join(output,file)));
assert.ok(entries.includes('index.html'),'Offline shell omits the launch markup');
assert.equal(digest.digest('hex'),version,'Offline shell must match the verified HTML and assets');

const mode=html.indexOf('<script id="pwa-launch-mode">');
const style=html.indexOf('<style id="pwa-top-edge">');
const app=html.indexOf('<script type="module"');
assert.ok(mode>=0&&mode<style&&style<app,'Launch detection and compatibility styles must precede app startup');
assert.match(html,/<body>\s*<div class="pwa-status-bar-surface" aria-hidden="true"><\/div>/,'Missing early status-bar surface');
const support=/@supports \(-webkit-touch-callout: none\) and \(\(-webkit-background-clip: text\) or \(background-clip: text\)\)/;
assert.match(html,support,'Compatibility must be limited to the existing WebKit support condition');
const simulated=html.replace(support,'@supports (display: block)');
const standaloneMedia=/@media\s*\(display-mode:\s*standalone\)/;
assert.match(html,standaloneMedia,'Missing CSS standalone launch path');

const {chromium}=createRequire(import.meta.url)(resolve(process.env.POE2_TEST_PLAYWRIGHT));
const browser=await chromium.launch({headless:true,executablePath:process.env.POE2_TEST_BROWSER});
const origin='https://poe2-pwa.test';
const types={'.js':'text/javascript','.css':'text/css'};
async function inspect({legacy=false,standalone=false,simulateWebKit=true}) {
  const context=await browser.newContext({viewport:{width:390,height:844}});
  try {
    if(legacy)await context.addInitScript(()=>Object.defineProperty(navigator,'standalone',{value:true}));
    const page=await context.newPage();
    // Headless Chromium cannot report an installed iOS display mode. Substitute the
    // media condition alone so the actual selector and geometry still run in a browser.
    const documentHtml=standalone?simulated.replace(standaloneMedia,'@media (min-width: 0px)'):simulateWebKit?simulated:html;
    await page.route(origin+'/**',async route=>{
      const path=new URL(route.request().url()).pathname;
      if(path==='/')return route.fulfill({contentType:'text/html',body:documentHtml});
      if(!path.startsWith('/assets/'))return route.fulfill({status:404});
      return route.fulfill({contentType:types[extname(path)],body:await readFile(join(output,path.slice(1)))});
    });
    await page.goto(origin+'/');
    await page.getByRole('heading',{name:'Dashboard',exact:true}).waitFor();
    if(legacy&&simulateWebKit&&process.env.POE2_IOS_EVIDENCE){
      await page.screenshot({path:process.env.POE2_IOS_EVIDENCE});
    }
    return await page.evaluate(()=>{
      const surface=document.querySelector('.pwa-status-bar-surface');
      const css=getComputedStyle(surface);
      const rect=surface.getBoundingClientRect();
      const top=document.querySelector('.topbar').getBoundingClientRect();
      return {
        legacy:document.documentElement.classList.contains('ios-home-screen'),
        standalone:matchMedia('(display-mode: standalone)').matches,
        visible:css.display!=='none',position:css.position,clip:css.backgroundClip,
        background:css.backgroundColor,ignoresPointer:css.pointerEvents==='none',
        touchesTop:rect.top===0&&rect.left===0&&rect.width===innerWidth&&rect.height>10,
        layout:[top.top,top.height,document.documentElement.scrollWidth],
      };
    });
  }finally{await context.close();}
}
try {
  const normal=await inspect({});
  const nativeChromium=await inspect({legacy:true,simulateWebKit:false});
  assert.ok(!normal.legacy&&!normal.standalone&&!normal.visible,'Ordinary browser tab activated the iOS surface');
  assert.ok(nativeChromium.legacy&&!nativeChromium.visible,'Unsupported engine activated the iOS surface');
  for(const [options,label] of [[{legacy:true},'navigator.standalone'],[{standalone:true},'display-mode']]){
    const state=await inspect(options);
    assert.equal(state.legacy,!!options.legacy,label+' launch class');
    assert.equal(state.standalone,false,label+' is tested in a regular browser context');
    assert.ok(state.visible&&state.position==='fixed'&&state.clip==='text'&&state.ignoresPointer&&state.touchesTop,
      label+' failed to supply the non-obstructing top-edge sample');
    assert.equal(state.background,'rgb(16, 20, 23)',label+' must use the existing opaque app background');
    assert.deepEqual(state.layout,normal.layout,label+' changed top bar geometry');
  }
  console.log('POE2 iOS PWA top edge: normal tab, both launch paths, layout and offline digest passed (simulated WebKit and CSS standalone conditions)');
}finally{await browser.close();}
