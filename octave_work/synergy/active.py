"""Generate a temporary 1080p deck profile. Stock cold panel and guards stay unchanged."""
from pathlib import Path
src=Path('octave_work/bench_gev.mjs').read_text()
src=src.replace('width: 1440, height: 900','width: 1920, height: 1080').replace('window-size=1440,900','window-size=1920,1080')
src=src.replace('page.goto(navUrl,',"page.goto(navUrl + (navUrl.includes('?')?'&':'?') + 'synergy=1',")
src=src.replace('    // Wait briefly',"""    await page.waitForSelector('.synergy[data-ready="true"]',{timeout:15000}).catch(async err=>{console.error(await page.evaluate(()=>document.querySelector('.synergy')?.innerText),consoleErrors,pageErrors);throw err});
    await page.waitForSelector('[data-first-run-dismiss]',{visible:true,timeout:5000});
    await page.click('[data-first-run-dismiss]');
    await page.waitForSelector('#first-run-launcher',{hidden:true});
    const probe=await page.evaluate(()=>{
      const v=window.__godsEyeView.viewer;
      const gl=v.canvas.getContext('webgl2');
      return {start:v.camera.positionCartographic.longitude,renderer:gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL),
      entities:v.entities.values.length,sites:v.entities.values.filter(e=>e.point).length, routes:v.entities.values.filter(e=>e.polyline).length,tiers:document.querySelectorAll('.synergy .tier').length,heading:document.querySelector('.synergy h2').textContent,canvas:[v.canvas.width,v.canvas.height]};
    });
    if(!probe.routes || probe.sites<2 || probe.tiers!==5 || probe.heading!=='Kingwood')throw Error(JSON.stringify(probe));
    console.error('ACTIVE',probe);
    // Wait briefly""")
src=src.replace('      scenario: scenarioName,','      probe,scenario: scenarioName,')
# The synthetic external API fixture needs to allow NASA CMR's Client-Id
# preflight when zoomed to city scale. Keep all error listeners enabled.
src=src.replace("// Any other external endpoint -> fast 204/empty JSON", """if (parsed.hostname==='cmr.earthdata.nasa.gov' && ev.request.method==='OPTIONS') {
        await cdp.send('Fetch.fulfillRequest', {requestId:ev.requestId,responseCode:204,responseHeaders:[
          {name:'Access-Control-Allow-Origin',value:'*'},
          {name:'Access-Control-Allow-Headers',value:'client-id'},
          {name:'Access-Control-Allow-Methods',value:'GET'}]});
        return;
      }""")
src=src.replace('      await page.mouse.up();', """      await page.mouse.up();
      probe.end=await page.evaluate(()=>window.__godsEyeView.viewer.camera.positionCartographic.longitude);
      if(Math.abs(probe.end-probe.start)<1e-6)throw Error('Camera did not move during orbit');""")
Path('octave_work/active.mjs').write_text(src)
