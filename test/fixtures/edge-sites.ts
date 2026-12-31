import { PNG_1X1, type Routes } from '../helpers/fixture-server';

const HTML = 'text/html; charset=utf-8';

/** Small sites for the Electron review findings: cross-host redirect, slow page with an early iframe, dialogs, download link, beacons. */
export function edgeSites(origin: string): Routes {
  return {
    // requested through "localhost", redirected to the 127.0.0.1 origin: the scope must follow the redirect
    '/e/start': { location: `${origin}/e/index.html` },
    '/e/index.html': { type: HTML, body: `<!doctype html><html><body><a href="${origin}/e/about.html">About</a> <a href="contact.html">Contact</a></body></html>` },
    '/e/about.html': { type: HTML, body: '<!doctype html><html><body><p>About</p></body></html>' },
    '/e/contact.html': { type: HTML, body: '<!doctype html><html><body><p>Contact</p></body></html>' },
    // the iframe is requested and finished before the main document ends
    '/f/': {
      type: HTML,
      stream: [
        { delayMs: 0, body: '<!doctype html><html><head><title>Main</title></head><body><iframe src="/f/frame.html"></iframe>' },
        { delayMs: 800, body: '<h1>Main page text</h1></body></html>' },
      ],
    },
    '/f/frame.html': { type: HTML, body: '<!doctype html><title>FRAME</title><p>frame</p>' },
    '/a/': { type: HTML, body: '<!doctype html><html><body><script>alert("hello"); confirm("sure?");</script><h1>Alert page</h1></body></html>' },
    '/z/': { type: HTML, body: '<!doctype html><html><body><a href="/z/download">Get the file</a></body></html>' },
    '/z/download': { type: 'application/zip', body: Buffer.from('PK fake zip archive') },
    '/b/': {
      type: HTML,
      body:
        "<!doctype html><html><body><h1>Beacons</h1><script>navigator.sendBeacon('/b/collect', 'x');" +
        "fetch('/b/api/save', { method: 'POST', body: '{}' });</script></body></html>",
    },
    // a script that reads extensionless API URLs with a query, and a stylesheet whose hash no longer matches once rewritten
    '/q/': {
      type: HTML,
      body:
        "<!doctype html><html><body><div id=\"app\"></div><script>fetch('api/items?page=1').then((r) => r.json())" +
        ".then((d) => { const i = new Image(); i.src = 'img/' + d.name + '.png'; document.body.append(i); });</script></body></html>",
    },
    '/q/api/items': { type: 'application/json', body: '{"name":"pic"}' },
    '/q/img/pic.png': { type: 'image/png', body: PNG_1X1 },
    '/r/': { type: HTML, body: '<!doctype html><html><head><meta http-equiv="refresh" content="0; url=home.html"></head><body>Moving</body></html>' },
    '/r/home.html': { type: HTML, body: '<!doctype html><html><body>Real home</body></html>' },
    // served as http://public.test through the proxy; everything under /lan/ stands for the local network
    '/p/': {
      type: HTML,
      body:
        `<!doctype html><html><body><img src="${origin}/lan/img.png"><img src="/p/go.png">` +
        `<img src="http://intranet.test:${new URL(origin).port}/lan/named.png"><iframe src="${origin}/lan/frame.html"></iframe>` +
        `<script>fetch('${origin}/lan/data.json').catch(() => {});</script></body></html>`,
    },
    '/p/go.png': { location: `${origin}/lan/redirected.png` },
    '/lan/img.png': { type: 'image/png', body: PNG_1X1 },
    '/lan/redirected.png': { type: 'image/png', body: PNG_1X1 },
    '/lan/named.png': { type: 'image/png', body: PNG_1X1 },
    '/lan/frame.html': { type: HTML, body: 'router' },
    '/lan/data.json': { type: 'application/json', body: '{}' },
    // a header carrying raw UTF-8 bytes (Node writes latin1 strings byte-for-byte)
    '/u/': { type: HTML, body: '<!doctype html><html><body><img src="/u/clanica.png"></body></html>' },
    '/u/clanica.png': {
      type: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
      headers: { 'content-disposition': `inline; filename="${Buffer.from('članica.png', 'utf8').toString('latin1')}"` },
    },
  };
}
