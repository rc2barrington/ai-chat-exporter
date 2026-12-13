import { readFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { expect, it } from "vitest";

// Run the actual content script, chunked transport and offscreen packaging.
// Only Chrome's message routing, network, timers and the page are simulated.
async function exportPage(href, html, respond, settings = {}, chatGptContext) {
  const { document, Event } = parseHTML('<html><head><title>Example</title></head><body>' + html + '</body></html>');
  const blobs = new Map(), calls = [];
  let packageMessage, scrape, now = 0;
  const common = {
    AbortController, Blob, crypto, atob, console, clearTimeout, setTimeout,
    setInterval: () => 1, clearInterval() {},
    async fetch(url, init) {
      calls.push({ url, credentials: init.credentials });
      return respond(url, init);
    }
  };
  const runtime = {
    connect: () => ({ onDisconnect: { addListener() {} }, disconnect() {} }),
    getManifest: () => ({ version: 'test' }),
    sendMessage(request, cb) {
      if (request.action === 'exportTransfer') return new Promise(resolve => packageMessage(request, {}, resolve));
      cb?.();
    }
  };
  function load(context, files) {
    vm.createContext(context);
    for (const file of files) {
      const script = readFileSync(new URL('../chrome-extension/' + file + '.js', import.meta.url), 'utf8');
      vm.runInContext(script, context, { filename: file });
    }
  }
  load({
    ...common, URL: class extends URL {
      static createObjectURL(blob) {
        const url = 'blob:example/' + blobs.size;
        blobs.set(url, blob);
        return url;
      }
    },
    chrome: { runtime: { ...runtime, onMessage: { addListener(fn) { packageMessage = fn; } } } }
  }, ['exportCore', 'exportTransport', 'offscreen']);
  const style = () => ({ overflowY: 'visible', backgroundImage: 'none' });
  load({
    ...common, document, Event, URL, location: new URL(href), getComputedStyle: style,
    window: { getComputedStyle: style, innerHeight: 800, scrollTo() {} },
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, ms) { now += ms; queueMicrotask(fn); },
    FileReader: class {
      async readAsDataURL(blob) {
        this.result = 'data:' + blob.type + ';base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
        this.onloadend();
      }
    },
    chrome: { runtime: { ...runtime, onMessage: { addListener(fn) { scrape = fn; } } } }
  }, ['chatgptConversation', 'browserAdapters', 'extraBrowserAdapters', 'exportCore', 'exportTransport', 'contentScript']);
  const options = { includeMedia: true, ...settings };
  const transferId = 'test';
  const result = await new Promise(resolve => scrape({ action: 'exportChat', transferId, options, chatGptContext }, {}, resolve));
  expect(result.error).toBeUndefined();
  const output = await new Promise(resolve => packageMessage({ action: 'zipAndDownload', transferId, options }, {}, resolve));
  expect(output.status).toBe('success');
  const files = new Map((output.files || []).map(file => [file.path, blobs.get(file.url)]));
  const markdown = await (files.get('example.md') || blobs.get(output.downloadUrl) || files.values().next().value).text();
  for (const [, path] of markdown.matchAll(/\((media\/[^)]+)\)/g)) expect(files.has(path), path).toBe(true);
  return { files, markdown, calls, missing: output.missingMedia };
}

const gemini = 'https://gemini.google.com/app/test';
const chat = body => '<infinite-scroller class="chat-history">' + body + '</infinite-scroller>';
const file = (data, type) => new Response(data, { headers: { 'Content-Type': type } });

it('keeps Gemini photo-only turns, lazy buttons, generated images and preview retries in order', async () => {
  const upload = 'https://lh3.googleusercontent.com/gg/photo=s512?authuser=2';
  const generated = 'https://lh3.googleusercontent.com/gg-dl/reply';
  const html = chat(`<user-query><div class="message-actions-hover-boundary">
    <button aria-label="photo.jpg"><img aria-hidden="true" src="data:image/gif;base64,R0lGODlhAQABA" data-src="${upload}"></button>
    </div></user-query><model-response>Answer<generated-image><a href="/gallery"><img src="${generated}" alt="AI-generated image"></a></generated-image></model-response>
    <user-query>Again</user-query><model-response><img src="${generated}"></model-response>`);
  const { files, markdown, calls, missing } = await exportPage(gemini, html, url => {
    if (url.includes('photo=s0')) return file('login', 'text/html');
    if (url === upload) return file('photo', 'image/jpeg');
    if (url === generated + '=s0') return file('reply', 'image/webp');
    throw new Error('Unexpected image');
  });
  expect(missing).toBe(0);
  expect(calls).toHaveLength(3);
  expect(calls.every(call => call.credentials === 'include')).toBe(true);
  expect(markdown).toContain('message_count: 4');
  expect(markdown).not.toContain('AI-generated');
  expect(markdown.match(/^## .+$/gm)).toEqual(['## You', '## Gemini', '## You', '## Gemini']);
  expect(markdown.match(/!\[Image\]\(media\/[^)]+\.webp\)/g)).toHaveLength(2);
  expect(files.size).toBe(3);
  expect(await files.get('media/000-image.jpg').text()).toBe('photo');
  expect(await files.get('media/001-image.webp').text()).toBe('reply');
});

it('keeps Grok gallery previews when the largest source fails, without cookies', async () => {
  const { markdown, calls, files } = await exportPage('https://grok.com/c/test',
    '<div data-testid="user-message">First</div><div data-testid="assistant-message"><picture><source srcset="https://cdn.example/big.png 1200w"><img src="https://cdn.example/small.png"></picture></div>',
    url => url.endsWith('big.png') ? file('{}', 'application/json') : file('preview', 'image/png'));
  expect(calls.map(c => c.credentials)).toEqual(['omit', 'omit']);
  expect(markdown).toContain('message_count: 2');
  expect(await files.get('media/000-image.png').text()).toBe('preview');
});

it('does not silently drop an image-only Gemini reply without a source', async () => {
  const { markdown, missing } = await exportPage(gemini,
    chat('<user-query>Draw</user-query><model-response><generated-image></generated-image></model-response>'));
  expect(missing).toBe(1);
  expect(markdown).toContain('message_count: 2');
  expect(markdown).toContain('Image unavailable');
});

it('keeps Claude uploads and the chosen reply while excluding the abandoned branch', async () => {
  const { markdown, files } = await exportPage('https://claude.ai/chat/test', '', url => {
    if (url === '/api/organizations') return Response.json([{ uuid: 'org' }]);
    if (url.includes('/chat_conversations/')) return Response.json({
      current_leaf_message_uuid: 'chosen', chat_messages: [
        { uuid: 'prompt', parent_message_uuid: '00000000-0000-4000-8000-000000000000', sender: 'human',
          files_v2: [{ file_uuid: 'upload', file_name: 'input.jpg', file_kind: 'image' }] },
        { uuid: 'old', parent_message_uuid: 'prompt', text: 'abandoned' },
        { uuid: 'chosen', parent_message_uuid: 'prompt', text: 'chosen' }
      ]
    });
    return file('upload', 'image/jpeg');
  });
  expect(markdown).toContain('chosen');
  expect(markdown).not.toContain('abandoned');
  expect(await files.get('media/000-input.jpg').text()).toBe('upload');
});

it('keeps the complete ChatGPT branch when only a fragment is mounted', async () => {
  const { markdown, files } = await exportPage('https://chatgpt.com/c/test',
    '<div data-message-author-role="assistant" data-message-id="a">Short</div>',
    () => file('image', 'image/png'), {}, { messages: [
      { id: 'u', role: '## You', text: 'First prompt', attachments: [{ name: 'input.png', url: 'https://example.test/input.png', kind: 'image' }] },
      { id: 'a', role: '## ChatGPT', text: 'Short preview, with the rest of the answer' },
    ] });
  expect(markdown).toContain('First prompt');
  expect(markdown).toContain('with the rest of the answer');
  expect(await files.get('media/000-input.png').text()).toBe('image');
});

it.each([
  ['search?q=Example', '<div id="m-x-content"><div jsname="KFl8ub">Answer<img src="https://example.test/result.png"></div></div>'],
  ['search?q=Example&udm=50', '<div jsname="RH7zg"><span jsname="eFVkfb">Example</span><div data-container-id="main-col">Answer<img src="https://example.test/result.png"></div></div>']
])('packages Google answers with an image: %s', async (path, html) => {
  const { files, markdown } = await exportPage('https://www.google.com/' + path, html, () => file('image', 'image/png'));
  expect(markdown).toContain('Answer');
  expect(await files.get('media/google-image-1.png').text()).toBe('image');
});

it('preserves video bytes and labels an unavailable image as missing', async () => {
  const { files, markdown, calls, missing } = await exportPage(gemini,
    chat('<user-query>Test</user-query><model-response><video src="blob:https://gemini.google.com/clip"></video><img src="https://lh3.googleusercontent.com.example.test/gg/broken"></model-response>'),
    url => url.startsWith('blob:') ? file('video bytes', 'video/mp4') : file('login', 'text/html'));
  expect(await files.get('media/000-video.mp4').text()).toBe('video bytes');
  expect(calls.at(-1).credentials).toBe('omit');
  expect(missing).toBe(1);
  expect(markdown).toContain('media_failed: 1');
  expect(markdown).toContain('[fetch failed]');
});
