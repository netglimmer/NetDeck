'use strict';
const cdp = require('./cdp-client.js');
const PORT = Number(process.argv[2] || 9381);

(async () => {
  const t = await cdp.attachPage(PORT, 'index.html');
  const c = await cdp.connect(t.webSocketDebuggerUrl);
  await c.send('Runtime.enable');
  const ev = async expr => {
    const r = await c.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) return 'EVAL ' + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text);
    return r.result && r.result.value;
  };
  console.log('adapter types:', await ev(`window.ipopReal.invoke('snapshot', {}).then(r => r.data.adapters.map(a => a.id + '/' + a.type + '/' + a.state).join(', '))`));
  console.log('preview default adapter:', await ev(`window.ipopReal.invoke('send.preview', { template: 'arp', fields: {}, payload: '', payloadMode: 'ASCII' }).then(r => r.ok ? (r.data.adapterId + ' size ' + r.data.size) : ('ERR ' + r.error))`));
  console.log('send-adapter select:', await ev(`(document.querySelector('[data-role="send-adapter"]') || {}).value || 'page-not-send'`));
  console.log('hash:', await ev(`location.hash`));
  c.close();
  process.exit(0);
})().catch(err => { console.log('ERR', err.message); process.exit(1); });
