import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Buffer } from 'node:buffer';
import { parseHTML } from 'linkedom';
import { describe, it, expect, vi } from 'vitest';

const source = readFileSync(new URL('../chrome-extension/extraBrowserAdapters.js', import.meta.url), 'utf8');
const context = { URL, setTimeout: (...args) => setTimeout(...args), clearTimeout: id => clearTimeout(id),
  Date: class extends Date { static now() { return Date.now(); } } };
vm.runInNewContext(source, context);
const adapter = context.AIChatExporterExtraAdapters;
const muse = 'https://muse.ai/thread/example';
const perplexity = 'https://www.perplexity.ai/search/example';
const doc = html => parseHTML(`<html><body>${html}</body></html>`).document;
const message = (id, role, text) => `<div data-message-item data-message-id="${id}" data-message-role="${role}">${text}</div>`;
const museDoc = text => doc(`<div aria-label="Chat messages">${text}</div>`);
const turn = (q, a) => `<section><div class="group/user-bubble">${q}<button>Copy query</button></div><div data-workflow-final-text>${a}<div data-workflow-text-footer>Copy Share</div></div></section>`;
const virtualRows = (...rows) => `<div class="flex flex-col gap-10">${rows.map(row => `<div class="w-full">${row}</div>`).join('')}</div>`;

describe('Muse and Perplexity browser providers', () => {
  it('accepts only the intended HTTPS conversation hosts and paths', () => {
    expect(adapter.siteName(muse)).toBe('Muse');
    expect(adapter.siteName('https://muse.ai/')).toBe('Muse');
    expect(adapter.siteName(perplexity)).toBe('Perplexity');
    expect(adapter.siteName('https://www.perplexity.ai/session/48370ca7-e07')).toBe('Perplexity');
    for (const url of ['https://muse.ai.evil.test/thread/x', 'https://evil.test/?muse.ai', 'http://muse.ai/thread/x', 'https://www.perplexity.ai/library']) expect(adapter.siteName(url)).toBe('');
  });
  it('preserves older Muse surrogate messages and repeated turns without duplicating visible content', () => {
    const document = museDoc(message('1','user','<span data-message-accessibility-surrogate>User message: First</span>') + message('2','assistant','<p>Same reply</p><span data-copy-exclude>Copy</span>') + message('3','user','Again') + message('4','assistant','Same reply'));
    expect(adapter.extract(document,muse).messages.map(m=>m.text)).toEqual(['First','Same reply','Again','Same reply']);
  });
  it('pairs Perplexity questions with answers in order and excludes controls', () => {
    const data = adapter.extract(doc(turn('First','<p>Reply <a href="https://example.test/source">Citation</a></p>')+turn('Follow-up','Repeated')),perplexity);
    expect(data.messages.map(m=>m.role)).toEqual(['## You','## Perplexity','## You','## Perplexity']);
    expect(data.messages[1].text).toContain('[Citation](<https://example.test/source>)');
    expect(JSON.stringify(data.messages)).not.toMatch(/Copy|Share/);
  });

  it('prefers the real lazy picture in Muse and Perplexity photo tiles', () => {
    const tile = '<button aria-label="photo.jpg"><img src="data:image/gif;base64,R0lGODlhAQABA" data-src="https://example.test/photo.jpg"></button>';
    for (const result of [
      adapter.extract(museDoc(message('1', 'user', tile) + message('2', 'assistant', 'Answer')), muse),
      adapter.extract(doc(turn(tile, 'Answer')), perplexity),
    ]) {
      expect(result.remoteQueue.map(item => item.url)).toEqual(['https://example.test/photo.jpg']);
      expect(result.messages[0].text).toContain('](media/');
    }
  });
  it('leaves Perplexity\'s hover toolbar, with the time asked, out of the question and title', () => {
    const toolbar = '<div class="opacity-0 group-hover/user-bubble:opacity-100"><span class="text-xs">12:07 AM</span><button aria-label="Copy"><svg></svg></button></div>';
    const result = adapter.extract(doc(turn(`${toolbar}<div data-message-bubble><p>Read both files</p></div>`, '<p>Done</p>')), perplexity);
    expect(result.messages[0].text).toBe('Read both files');
    expect(result.title).toBe('Read both files');
  });
  it('does not attach the next answer to an unfinished question', () => {
    expect(()=>adapter.extract(doc('<div class="group/user-bubble">Unfinished</div>'+turn('Other','Answer')),perplexity)).toThrow(/not finished/);
  });
  it('keeps a virtualized Perplexity thread in question-answer order', () => {
    const html = virtualRows(
      '<div class="group/user-bubble">First question</div>',
      '<div data-workflow-final-text>First answer</div>',
      '<div class="group/user-bubble">Second question</div>',
      '<div data-workflow-final-text>Second answer</div>',
    );
    expect(adapter.extract(doc(html), perplexity).messages.map(m => m.text)).toEqual([
      'First question', 'First answer', 'Second question', 'Second answer',
    ]);
    expect(() => adapter.extract(doc(virtualRows('<div class="w-full"></div>', '<div data-workflow-final-text>Answer</div>')), perplexity)).toThrow(/unloaded older turns/);
  });
  it('keeps uploaded images, prefers signed pane URLs and omits sources and other files', () => {
    const base = 'https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/1/2/';
    const html = virtualRows('<div class="group/user-bubble">Question</div>',
      `<div data-workflow-final-text><p>Answer <span class="citation"><a href="https://example.test/article">[1]</a></span></p><span class="citation"><a href="${base}photo.jpg">photo.jpg</a></span><a href="${base}notes.md">notes.md</a></div>`) +
      `<aside><a href="${base}photo.jpg?token=current">photo.jpg</a><a href="${base}photo.jpg?token=current">photo.jpg</a><a href="${base}notes.md">notes.md</a></aside>`;
    const result = adapter.extract(doc(html), perplexity);
    expect(result.messageCount).toBe(2);
    expect(result.remoteQueue).toHaveLength(1);
    expect(result.remoteQueue[0]).toMatchObject({ url: `${base}photo.jpg?token=current`, kind: 'image' });
    expect(result.messages[1].text).toContain('![photo.jpg](media/');
    expect(result.messages[1].text).not.toMatch(/example\.test|\[1\]|media\/perplexity-\d+-notes\.md/);
    expect(result.appendix).toBe('');
    expect(result.failedFetches).toHaveLength(0);
  });
  it('opens a collapsed Perplexity file pane for export and restores it', async () => {
    vi.useFakeTimers();
    const base = 'https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/1/2/';
    const document = doc(virtualRows('<div class="group/user-bubble">Question</div>', `<div data-workflow-final-text>Answer <span class="citation"><a href="${base}a.jpg">a.jpg</a></span></div>`) +
      '<button id="files" aria-expanded="false">Files 3</button><div id="file-links"></div>');
    const files = document.querySelector('#files');
    files.addEventListener('click', () => {
      const open = files.getAttribute('aria-expanded') === 'false';
      files.setAttribute('aria-expanded', String(open));
      document.querySelector('#file-links').innerHTML = open ? `<a href="${base}a.jpg?token=current">a.jpg</a><a href="${base}c.png?token=current">c.png</a><a href="${base}b.pdf">b.pdf</a>` : '';
    });
    Object.defineProperty(document.documentElement, 'scrollHeight', { get: () => 100 });
    Object.defineProperty(document.documentElement, 'clientHeight', { get: () => 100 });
    try {
      const pending = adapter.exportConversation(document, perplexity, { includeMedia: true });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.remoteQueue).toHaveLength(2);
      expect(result.remoteQueue[0]).toMatchObject({ url: `${base}a.jpg?token=current`, kind: 'image' });
      expect(result.appendix).toContain('## Images from this conversation');
      expect(result.appendix).toContain('c.png');
      expect(result.appendix).not.toContain('a.jpg');
      expect(result.appendix).not.toContain('b.pdf');
      expect(files.getAttribute('aria-expanded')).toBe('false');
    } finally { vi.useRealTimers(); }
  });
  it('does not open or export Perplexity Web sources', async () => {
    vi.useFakeTimers();
    const document = doc(virtualRows('<div class="group/user-bubble">Question</div>', '<div data-workflow-final-text>Answer</div>') +
      '<div id="references"><button id="web" aria-expanded="false">Web 5</button><div id="source-scroll"><div id="source-links"></div></div></div>');
    const web = document.querySelector('#web');
    const scroller = document.querySelector('#source-scroll');
    const previousStyle = document.defaultView.getComputedStyle;
    let position = 0;
    const update = () => {
      const first = Math.floor(position / 100);
      document.querySelector('#source-links').innerHTML = web.getAttribute('aria-expanded') === 'true'
        ? [first, first + 1].filter(i => i < 5).map(i => `<a href="https://source${i}.example/story"><span class="line-clamp-2">Source ${i}</span></a>`).join('') : '';
    };
    web.addEventListener('click', () => { web.setAttribute('aria-expanded', String(web.getAttribute('aria-expanded') === 'false')); update(); });
    document.defaultView.getComputedStyle = node => ({ overflowY: node === scroller ? 'auto' : 'visible' });
    Object.defineProperty(document.documentElement, 'scrollHeight', { get: () => 100 });
    Object.defineProperty(document.documentElement, 'clientHeight', { get: () => 100 });
    Object.defineProperty(scroller, 'scrollHeight', { get: () => 500 });
    Object.defineProperty(scroller, 'clientHeight', { get: () => 100 });
    Object.defineProperty(scroller, 'scrollTop', { get: () => position, set: value => { position = Math.max(0, Math.min(400, value)); update(); } });
    try {
      const pending = adapter.exportConversation(document, perplexity, { includeMedia: true });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.appendix).toBe('');
      expect(web.getAttribute('aria-expanded')).toBe('false');
      expect(scroller.scrollTop).toBe(0);
    } finally {
      document.defaultView.getComputedStyle = previousStyle;
      vi.useRealTimers();
    }
  });
  it('keeps Muse image references but not uploaded Markdown files', () => {
    const document=museDoc(message('1','user','<img src="https://muse.ai/image.png"><img src="https://muse.ai/image.png"><a href="/files/notes.md">notes.md</a>'));
    const data=adapter.extract(document,muse);
    expect(data.remoteQueue).toHaveLength(1);
    expect(data.messages[0].text.match(/media\/muse-1-image.png/g)).toHaveLength(2);
    expect(data.messages[0].text).toContain('notes.md');
    expect(data.messages[0].text).not.toContain('media/muse-2-notes.md');
    expect(adapter.extract(document,muse,{includeMedia:false}).remoteQueue).toEqual([]);
  });
  it('captures Muse blob images nested in its clickable image bubbles', () => {
    const blob = 'blob:https://muse.ai/12345678-1234-1234-1234-123456789abc';
    const document = museDoc(message('1','user',`<button class="hatch-chat-groupable-bubble" aria-label="photo.png"><img src="${blob}" class="outline-media-protection-border" alt="Uploaded image"></button>`) +
      message('2','assistant',`<button class="hatch-chat-groupable-bubble"><img src="${blob}" class="outline-media-protection-border" alt="Output image"></button>`));
    const result = adapter.extract(document, muse);
    expect(result.remoteQueue).toHaveLength(1);
    expect(result.remoteQueue[0]).toMatchObject({ url: blob, kind: 'image' });
    expect(result.messages.map(item => item.text)).toEqual(['![Uploaded image](media/muse-1-img.png)', '![Output image](media/muse-1-img.png)']);
    expect(result.failedFetches).toHaveLength(0);
  });
  it('includes Perplexity-displayed images without adding source thumbnails or other media', () => {
    const result = adapter.extract(doc(turn('Show me', '<p>Here is the image</p><img src="https://images.example.test/generated/asset" alt="Generated image"><video src="https://images.example.test/movie.mp4"></video><div data-workflow-text-footer><img src="https://images.example.test/favicon.png"></div>')), perplexity);
    expect(result.messages[1].text).toContain('![Generated image](media/perplexity-1-img.png)');
    expect(result.remoteQueue).toHaveLength(1);
    expect(result.remoteQueue[0]).toMatchObject({ url: 'https://images.example.test/generated/asset', kind: 'image' });
    expect(result.appendix).toBe('');
  });
  it('captures lazy and picture-backed images in Muse and Perplexity chats', () => {
    const document = museDoc(message('1','user',
      '<img data-src="https://muse.ai/lazy.png" alt="Lazy">' +
      '<picture><source srcset="https://muse.ai/low.webp 1x, https://muse.ai/high.webp 2x"><img alt="Picture"></picture>'));
    const data = adapter.extract(document, muse);
    expect(data.remoteQueue.map(item => item.url)).toEqual(['https://muse.ai/lazy.png','https://muse.ai/high.webp']);
    expect(data.messages[0].text).toContain('![Picture](media/');
  });
  it('keeps Muse file labels as text without downloading non-image attachments', () => {
    const document = museDoc(message('1','user',
      '<a href="https://muse.ai/api/file/opaque">notes.md</a>' +
      '<div data-download-url="https://muse.ai/api/file/another" aria-label="Attachment: plan.pdf">plan.pdf</div>' +
      '<button aria-label="Download draft.md">draft.md</button>'));
    const data = adapter.extract(document, muse);
    expect(data.remoteQueue).toHaveLength(0);
    expect(data.messages[0].text).toContain('notes.md');
    expect(data.messages[0].text).toContain('plan.pdf');
    expect(data.messages[0].text).toContain('draft.md');
    expect(data.failedFetches).toHaveLength(0);
  });
  // Muse renders cards, offered images, file chips and reply options as
  // buttons, mostly inside a copy-excluded area beside the message actions.
  // Messages made only of these used to export as blank and fail.
  it('keeps Muse cards, image choices, file chips and reply options but not message actions', () => {
    const actions = '<button aria-label="Reply" data-pel-click="chat_reply_message"><svg></svg></button><button aria-label="More actions" data-pel-click="chat_message_overflow_open"><svg></svg></button>';
    const document = museDoc(
      message('1', 'user', '<div data-copy-exclude>You:</div><button class="hatch-chat-groupable-bubble" aria-label="notes_v1.2-final.xyz, XYZ"><span>notes_v1.2-final.xyz</span><span>XYZ</span></button>') +
      message('2', 'assistant', `<div data-hatch-assistant-message-body><div data-copy-exclude><button aria-disabled="false"><span>Yes, send it</span></button>${actions}</div></div>`) +
      message('3', 'assistant', `<div data-copy-exclude><button data-pel-click="idea_card_click" aria-label="A walk by the river"><div aria-hidden="true"><img src="https://muse.ai/decor.png"></div><p>A walk by the river</p><p>Take the long path home.</p></button><button data-pel-click="reaction_remove" aria-label="Remove reaction">💢</button>${actions}</div>`) +
      message('4', 'assistant', `<div data-copy-exclude><button aria-label="Image option"><img src="https://muse.ai/one.png" alt="First"></button><button aria-label="Image option" aria-disabled="true"><img src="https://muse.ai/two.png" alt="Second"></button>${actions}</div>`));
    const result = adapter.extract(document, muse);
    expect(result.messages.map(item => item.text)).toEqual([
      'notes_v1.2-final.xyz, XYZ',
      '[Reply option: Yes, send it]',
      '> A walk by the river\n>\n> Take the long path home.',
      '![First](media/muse-1-one.png)\n\n![Second](media/muse-2-two.png)',
    ]);
    expect(result.remoteQueue.map(item => item.url)).toEqual(['https://muse.ai/one.png', 'https://muse.ai/two.png']);
  });
  it('keeps Muse section cards and falls back to visible text for an unknown widget', () => {
    const actions = '<button aria-label="More actions" data-pel-click="chat_message_overflow_open"><svg></svg></button>';
    const document = museDoc(
      message('1', 'assistant', `<div data-copy-exclude><section data-pel-impression><div></div><p title="Remind me tomorrow">Remind me tomorrow</p></section>${actions}</div>`) +
      message('2', 'assistant', `<div data-copy-exclude><div><span>New widget text</span></div>${actions}</div>`) +
      message('3', 'user', '<div data-copy-exclude>You:</div><p>Thanks</p>'));
    expect(adapter.extract(document, muse).messages.map(m => m.text)).toEqual(['> Remind me tomorrow', 'New widget text', 'Thanks']);
    expect(() => adapter.extract(museDoc(message('4', 'assistant', `<div data-copy-exclude>${actions}</div>`)), muse)).toThrow(/did not render/);
  });
  it('names a Muse export after its page title and leaves out the app\'s bundled icons', () => {
    const document = museDoc(message('1', 'user', 'First line of the prompt') +
      message('2', 'assistant', '<p>Connected.</p><img src="/_next/static/media/connectorGoogleGmail-2x.40ulph8ci18en.png"><img src="https://muse.ai/api/image/real.png" alt="Real">'));
    document.title = 'Chat with Boaber';
    const result = adapter.extract(document, muse);
    expect(result.title).toBe('Chat with Boaber');
    expect(result.remoteQueue.map(item => item.url)).toEqual(['https://muse.ai/api/image/real.png']);
    document.title = 'Muse';
    expect(adapter.extract(document, muse).title).toBe('First line of the prompt');
  });
  it('keeps Muse image cards with opaque download URLs', () => {
    const document = museDoc(message('1','user','<div data-download-url="https://muse.ai/api/file/opaque" aria-label="photo.png">photo.png</div>'));
    const result = adapter.extract(document, muse);
    expect(result.remoteQueue).toHaveLength(1);
    expect(result.remoteQueue[0]).toMatchObject({ url: 'https://muse.ai/api/file/opaque', kind: 'image' });
    expect(result.messages[0].text).toContain('![photo.png](media/muse-1-photo.png)');
  });
  it('preserves code fences, tables, and safe links', () => {
    const data=adapter.extract(doc(turn('Format','<pre>```nested```</pre><table><tr><th>A</th></tr><tr><td>B</td></tr></table><a href="javascript:evil()">Safe text</a><script>secret</script>')),perplexity);
    expect(data.messages[1].text).toContain('````\n```nested```\n````');
    expect(data.messages[1].text).toContain('| A |\n| --- |\n| B |');
    expect(data.messages[1].text).not.toMatch(/javascript:|secret/);
  });
  it('keeps an artifact label without counting it as a failed Perplexity image', () => {
    const data=adapter.extract(doc(turn('Draft','<div><button>notes</button><div><button aria-label="Artifact options"></button></div></div>')),perplexity);
    expect(data.failedFetches).toHaveLength(0);
    expect(data.messages[1].text).toContain('Artifact shown in Perplexity: notes');
    const museArtifact = adapter.extract(museDoc(message('1','assistant','<div role="button" data-pel-click="space_proposal_view_space_click" aria-label="A dashboard"><p>A dashboard</p></div>')), muse);
    expect(museArtifact.failedFetches).toHaveLength(0);
    expect(museArtifact.messages[0].text).toContain('Artifact shown in Muse: A dashboard');
  });
  it('rejects empty and unrelated pages', () => {
    expect(()=>adapter.extract(doc('Sidebar only'),muse)).toThrow(/No Muse messages/);
    expect(()=>adapter.extract(museDoc(message('1','user','First') + message('1','assistant','Duplicate')),muse)).toThrow(/identities or roles changed/);
    expect(()=>adapter.extract(doc('Home'),'https://example.test')).toThrow(/not supported/);
  });
  it('cancels during scanning and restores the scroll position', async () => {
    vi.useFakeTimers();
    try {
      const document=museDoc(message('1','user','Question'));
      document.documentElement.scrollTop=123;
      const controller=new AbortController();
      const pending=adapter.exportConversation(document,muse,{signal:controller.signal});
      controller.abort();
      await expect(pending).rejects.toMatchObject({name:'AbortError'});
      expect(document.documentElement.scrollTop).toBe(123);
    } finally { vi.useRealTimers(); }
  });
  it('does not call an accessibility-only Muse message a complete text export', async () => {
    vi.useFakeTimers();
    const document = museDoc(message('1', 'user', '<span data-message-accessibility-surrogate>User message: Partial preview</span>'));
    Object.defineProperty(document.documentElement, 'scrollHeight', { get: () => 100 });
    Object.defineProperty(document.documentElement, 'clientHeight', { get: () => 100 });
    try {
      const pending = adapter.exportConversation(document, muse, { includeMedia: false });
      const rejected = expect(pending).rejects.toThrow(/did not fully render/);
      await vi.runAllTimersAsync();
      await rejected;
    } finally { vi.useRealTimers(); }
  });
  it('walks Muse reverse scrolling and replaces every off-screen surrogate before a media export', async () => {
    vi.useFakeTimers();
    const document = doc(`<div id="feed"><div aria-label="Chat messages">${[0,1,2,3,4].map(i => message(String(i), i % 2 ? 'assistant' : 'user', '')).join('')}</div></div>`);
    const feed = document.querySelector('#feed');
    const nodes = [...document.querySelectorAll('[data-message-item]')];
    const previousStyle = document.defaultView.getComputedStyle;
    let position = 0;
    document.defaultView.getComputedStyle = node => ({ overflowY: node === feed ? 'auto' : 'visible' });
    const update = () => {
      const visible = Math.round((position + 400) / 100);
      nodes.forEach((node, index) => { node.innerHTML = index >= visible && index <= visible + 1
        ? `<p>Message ${index}</p>`
        : `<span data-message-accessibility-surrogate>${index % 2 ? 'Assistant' : 'User'} message: Message ${index}</span>`; });
    };
    Object.defineProperty(feed, 'scrollHeight', { get: () => 500 });
    Object.defineProperty(feed, 'clientHeight', { get: () => 100 });
    Object.defineProperty(feed, 'scrollTop', { get: () => position, set: value => { position = Math.max(-400, Math.min(0, value)); update(); } });
    update();
    try {
      const pending = adapter.exportConversation(document, muse, { includeMedia: true });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.messages.map(m => m.text)).toEqual([0,1,2,3,4].map(i => `Message ${i}`));
      expect(result.history.status).toBe('page-verified');
      expect(feed.scrollTop).toBe(0);
    } finally {
      document.defaultView.getComputedStyle = previousStyle;
      vi.useRealTimers();
    }
  });
  // Long Muse chats mount only a window of messages. At the top the newest
  // messages are absent, so they appear only as the sweep moves down. A real
  // 174-message chat failed because those were treated as a changed chat.
  const museWindowedFeed = (total, windowSize) => {
    const document = doc(`<div id="feed"><div aria-label="Chat messages"></div></div>`);
    const feed = document.querySelector('#feed');
    const list = feed.querySelector('[aria-label="Chat messages"]');
    const max = (total - 1) * 100;
    let position = 0;
    const update = () => {
      const start = Math.min(total - windowSize, Math.max(0, Math.round((position + max) / 100)));
      list.innerHTML = Array.from({ length: windowSize }, (_, i) => start + i).map(i => message(`m${i}`, i % 2 ? 'assistant' : 'user', `<p>Message ${i}</p>`)).join('');
    };
    Object.defineProperty(feed, 'scrollHeight', { get: () => max + 100 });
    Object.defineProperty(feed, 'clientHeight', { get: () => 100 });
    Object.defineProperty(feed, 'scrollTop', { get: () => position, set: value => { position = Math.max(-max, Math.min(0, value)); update(); } });
    update();
    return { document, feed };
  };
  it('exports a long Muse chat whose newest messages are unloaded at the top', async () => {
    vi.useFakeTimers();
    const { document, feed } = museWindowedFeed(12, 5);
    const previousStyle = document.defaultView.getComputedStyle;
    document.defaultView.getComputedStyle = node => ({ overflowY: node === feed ? 'auto' : 'visible' });
    try {
      const pending = adapter.exportConversation(document, muse, { includeMedia: false });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.messages.map(m => m.text)).toEqual(Array.from({ length: 12 }, (_, i) => `Message ${i}`));
      expect(result.messages[0].role).toMatch(/You/);
    } finally {
      document.defaultView.getComputedStyle = previousStyle;
      vi.useRealTimers();
    }
  });
  it('refuses a Muse export when the scroll skips past part of the chat', async () => {
    vi.useFakeTimers();
    const { document, feed } = museWindowedFeed(12, 1);
    const previousStyle = document.defaultView.getComputedStyle;
    document.defaultView.getComputedStyle = node => ({ overflowY: node === feed ? 'auto' : 'visible' });
    try {
      const pending = adapter.exportConversation(document, muse, { includeMedia: false });
      const assertion = expect(pending).rejects.toThrow(/skipped part of the conversation/);
      await vi.runAllTimersAsync();
      await assertion;
    } finally {
      document.defaultView.getComputedStyle = previousStyle;
      vi.useRealTimers();
    }
  });
  it('reassembles Perplexity virtual rows without omitting the first question', async () => {
    vi.useFakeTimers();
    const document = doc(`<div id="feed">${virtualRows(...Array(6).fill(''))}</div>`);
    const feed = document.querySelector('#feed');
    const rows = [...feed.querySelector('.flex.flex-col').children];
    const previousStyle = document.defaultView.getComputedStyle;
    let position = 500;
    document.defaultView.getComputedStyle = node => ({ overflowY: node === feed ? 'auto' : 'visible' });
    const update = () => {
      const visible = Math.floor(position / 100);
      rows.forEach((row, index) => { row.innerHTML = index >= visible && index <= visible + 1
        ? index % 2 ? `<div data-workflow-final-text>Answer ${index}</div>` : `<div class="group/user-bubble">Question ${index}</div>`
        : ''; });
    };
    Object.defineProperty(feed, 'scrollHeight', { get: () => 600 });
    Object.defineProperty(feed, 'clientHeight', { get: () => 100 });
    Object.defineProperty(feed, 'scrollTop', { get: () => position, set: value => { position = Math.max(0, Math.min(500, value)); update(); } });
    update();
    try {
      const pending = adapter.exportConversation(document, perplexity, { includeMedia: true });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.messages.map(m => m.text)).toEqual(['Question 0','Answer 1','Question 2','Answer 3','Question 4','Answer 5']);
      expect(result.messageCount).toBe(6);
      expect(feed.scrollTop).toBe(500);
    } finally {
      document.defaultView.getComputedStyle = previousStyle;
      vi.useRealTimers();
    }
  });
  it('visits Perplexity placeholders individually when a background scroll does not mount them', async () => {
    vi.useFakeTimers();
    const document = doc(`<div id="feed">${virtualRows(...Array(6).fill(''))}</div>`);
    const feed = document.querySelector('#feed');
    const rows = [...feed.querySelector('.flex.flex-col').children];
    const previousStyle = document.defaultView.getComputedStyle;
    const progress = [];
    let position = 500;
    const mount = index => {
      rows.forEach((row, i) => { row.innerHTML = i === index
        ? i % 2 ? `<div data-workflow-final-text>Answer ${i}</div>` : `<div class="group/user-bubble">Question ${i}</div>`
        : ''; });
    };
    rows.forEach((row, index) => { row.scrollIntoView = () => { position = index * 100; mount(index); }; });
    document.defaultView.getComputedStyle = node => ({ overflowY: node === feed ? 'auto' : 'visible' });
    Object.defineProperty(feed, 'scrollHeight', { get: () => 600 });
    Object.defineProperty(feed, 'clientHeight', { get: () => 100 });
    Object.defineProperty(feed, 'scrollTop', { get: () => position, set: value => { position = Math.max(0, Math.min(500, value)); } });
    mount(5);
    try {
      const pending = adapter.exportConversation(document, perplexity, { onProgress: message => progress.push(message) });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.messages.map(item => item.text)).toEqual(['Question 0','Answer 1','Question 2','Answer 3','Question 4','Answer 5']);
      expect(progress.join(' ')).toContain('Visiting unloaded positions individually');
      expect(feed.scrollTop).toBe(500);
    } finally {
      document.defaultView.getComputedStyle = previousStyle;
      vi.useRealTimers();
    }
  }, 30000);
  it.each(['complete', 'missing', 'cancel'])('handles delayed Perplexity recovery (%s) despite early background wake pulses', async outcome => {
    vi.useFakeTimers();
    const document = doc(`<div id="feed">${virtualRows(...Array(22).fill(''))}</div>`);
    const feed = document.querySelector('#feed');
    const rows = [...feed.querySelector('.flex.flex-col').children];
    const previousStyle = document.defaultView.getComputedStyle;
    const controller = new AbortController();
    let position = 9400, target = -1, pending;
    const missing = new Set([2, 9, 14]);
    const mount = index => { rows[index].innerHTML = index % 2
      ? `<div data-workflow-final-text>Answer ${index}</div>` : `<div class="group/user-bubble">Question ${index}</div>`; };
    rows.forEach((row, index) => {
      if (!missing.has(index)) mount(index);
      row.getBoundingClientRect = () => ({ top: index * 450 - position, height: index % 2 ? 952 : 196 });
      row.scrollIntoView = ({ block }) => {
        clearTimeout(pending);
        target = index;
        position = index * 450;
        if (outcome === 'cancel') { pending = setTimeout(() => controller.abort(), 100); return; }
        // A tall row requires another alignment; the others mount only after
        // more than the old scanner's entire two-sample recovery allowance.
        if (outcome !== 'missing' && (index !== 9 || block === 'end')) pending = setTimeout(() => { if (target === index) mount(index); }, 900);
      };
    });
    feed.getBoundingClientRect = () => ({ top: 0 });
    document.defaultView.getComputedStyle = node => ({ overflowY: node === feed ? 'auto' : 'visible' });
    Object.defineProperty(feed, 'scrollHeight', { get: () => 10261 });
    Object.defineProperty(feed, 'clientHeight', { get: () => 861 });
    Object.defineProperty(feed, 'scrollTop', { get: () => position, set: value => { position = Math.max(0, Math.min(9400, value)); } });
    const pulses = setInterval(() => document.dispatchEvent(new document.defaultView.Event('__exportWake')), 50);
    try {
      const resultPromise = adapter.exportConversation(document, perplexity, { signal: controller.signal });
      const failure = outcome === 'complete' ? null : expect(resultPromise).rejects.toThrow(outcome === 'cancel' ? /cancelled/ : /did not render 3 of 22/);
      await vi.advanceTimersByTimeAsync(60000);
      if (failure) await failure;
      else {
        const result = await resultPromise;
        expect(result.messageCount).toBe(22);
        expect(result.messages.map(item => item.text)).toEqual(rows.map((_, i) => `${i % 2 ? 'Answer' : 'Question'} ${i}`));
      }
      expect(feed.scrollTop).toBe(9400);
    } finally {
      clearInterval(pulses);
      clearTimeout(pending);
      document.defaultView.getComputedStyle = previousStyle;
      vi.useRealTimers();
    }
  });
});

it('ships Muse, Perplexity and Truthly providers with their permissions', () => {
  const publicContext={ URL };
  const stub=source;
  vm.runInNewContext(stub,publicContext);
  expect(publicContext.AIChatExporterExtraAdapters.names).toEqual(['Muse', 'Perplexity', 'Truthly', 'Z.ai']);
  expect(publicContext.AIChatExporterExtraAdapters.siteName(muse)).toBe('Muse');
  expect(publicContext.AIChatExporterExtraAdapters.siteName(perplexity)).toBe('Perplexity');
  expect(typeof publicContext.AIChatExporterExtraAdapters.exportConversation).toBe('function');
  const bytes=readFileSync(new URL('../chrome-extension/manifest.json',import.meta.url));
  const manifest=JSON.parse(bytes);
  expect(manifest.host_permissions).toContain('https://muse.ai/*');
  expect(manifest.host_permissions).toContain('https://www.perplexity.ai/*');
  expect(manifest.host_permissions.join(' ')).toMatch(/ppl-ai-file-upload/);
  expect(manifest.host_permissions.join(' ')).toContain('chatgpt.com');
  expect(manifest.host_permissions).toContain('https://web.truthly.ai/*');
  expect(manifest.host_permissions).toContain('https://backend-api.truthly.ai/*');
  expect(manifest.host_permissions).toContain('https://chat.z.ai/*');
});

describe('Truthly', () => {
  const home = 'https://web.truthly.ai/home';
  const when = new Date('2026-11-08T12:00:00Z');
  const chatMessage = (id, role, text, extra = {}) => ({ id, role, text, timestamp: when, ...extra });
  // Hooks are a linked list of { memoizedState, next }, as React keeps them.
  const hooks = (...values) => values.reduceRight((next, memoizedState) => ({ memoizedState, next, queue: null }), null);
  // A page shaped like Truthly's: a React root holding a React Query client
  // with the chat list, the open chat (its id and messages in useState), and
  // an older component still holding another chat's messages.
  function truthlyPage({ messages, threadId = 't-open', titles = [['t-open', 'Grace and works'], ['t-old', 'Older chat']], session = { idToken: 'token', expiresAt: Date.now() + 3600000 }, screen = '<p>Let us begin.</p><p>What is grace?</p><p><b>Grace</b> is a gift.</p>' } = {}) {
    const { document, window } = parseHTML(`<html><body><div id="root">${screen}</div></body></html>`);
    const client = { getQueryCache: () => ({ getAll: () => [
      { state: { data: { pages: [{ threads: titles.map(([id, title]) => ({ id, title, createdAt: when, updatedAt: when })) }] } } },
      { state: { data: { verse: 'unrelated query' } } },
    ] }) };
    const stale = { memoizedState: hooks('t-old', [chatMessage('o1', 'user', 'Old question'), chatMessage('o2', 'assistant', 'Old answer'), chatMessage('o3', 'user', 'Old again'), chatMessage('o4', 'assistant', 'Old reply'), chatMessage('o5', 'user', 'Old last')]) };
    const chat = { memoizedState: hooks('draft in the composer', threadId, false, messages ?? [
      chatMessage('1', 'user', 'Pray with me', { metadata: { visuallyHidden: true } }),
      chatMessage('2', 'assistant', 'Let us begin.', { timestamp: new Date('not a date') }),
      chatMessage('3', 'user', 'What is grace?', { attachments: [{ id: 'k1', kind: 'image', filename: 'icon [1].png', s3_key: 'uploads/k1.png' }, { id: 'k2', kind: 'pdf', filename: 'notes.pdf', s3_key: 'uploads/k2.pdf' }] }),
      chatMessage('4', 'assistant', '**Grace** is a gift.', { metadata: { citations: [{ title: 'Catechism 1996', url: 'https://www.vatican.va/archive/ENG0015/__P6Z.HTM', index: 1 }, { title: 'Bad', url: 'javascript:alert(1)' }] } }),
    ]) };
    stale.sibling = chat;
    const provider = { memoizedProps: { client }, memoizedState: null, child: stale };
    // The root element keeps the first tree; the current one hangs off the
    // root's stateNode, as in React.
    const current = { memoizedState: { element: null }, child: provider };
    const first = { memoizedState: { element: null }, child: { memoizedState: hooks([chatMessage('x', 'user', 'One update behind')]) }, stateNode: { current } };
    document.getElementById('root').__reactContainer$test = first;
    window.localStorage = { getItem: key => key === 'truthly_cognito_session' && session ? JSON.stringify({ v: 1, session }) : null };
    return document;
  }
  function truthlyAdapter(fetch = vi.fn()) {
    const sandbox = { URL, fetch, setTimeout, clearTimeout, Date };
    vm.runInNewContext(source, sandbox);
    return { adapter: sandbox.AIChatExporterExtraAdapters, fetch, sandbox };
  }
  const links = { 'uploads/k1.png': 'https://truthly-uploads.s3.amazonaws.com/uploads/k1.png?X-Amz-Signature=abc' };
  const okFetch = () => vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ urls: links }) }));

  it('recognises only Truthly\'s web app home, where its chats open', () => {
    expect(adapter.siteName(home)).toBe('Truthly');
    expect(adapter.siteName('https://web.truthly.ai/')).toBe('Truthly');
    for (const url of ['https://web.truthly.ai/login', 'https://truthly.ai/home', 'http://web.truthly.ai/home', 'https://web.truthly.ai.evil.test/home']) expect(adapter.siteName(url)).toBe('');
  });

  it('exports the open chat from the page, with its title, sources and uploaded image', async () => {
    const { adapter: truthly, fetch } = truthlyAdapter(okFetch());
    const result = await truthly.exportConversation(truthlyPage(), home, { includeMedia: true });
    expect(result.title).toBe('Grace and works');
    expect(result.siteName).toBe('Truthly');
    expect(result.messages.map(m => m.role)).toEqual(['## Truthly', '## You', '## Truthly']);
    expect(result.messages[1].text).toBe('![icon  1 .png](media/truthly-1-icon--1-.png)\n\n[File: notes.pdf]\n\nWhat is grace?');
    expect(result.messages[2].text).toBe('**Grace** is a gift.\n\n**Sources**\n\n1. [Catechism 1996](<https://www.vatican.va/archive/ENG0015/__P6Z.HTM>)');
    expect(result.remoteQueue).toEqual([{ url: links['uploads/k1.png'], filename: 'truthly-1-icon--1-.png', kind: 'image' }]);
    expect(result.failedFetches).toEqual([]);
    expect(result.history.basis).toBe('Read all 3 messages of the open Truthly chat from the page, which loads a chat whole rather than in pages. Left out 1 prompt Truthly sends but does not show.');
    expect(JSON.stringify(result)).not.toMatch(/Old |draft in the composer|One update behind/);
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe('https://backend-api.truthly.ai/v1/attachments/refresh-urls');
    expect(request.headers.Authorization).toBe('Bearer token');
    expect(JSON.parse(request.body)).toEqual({ keys: ['uploads/k1.png'] });
  });

  it('names attachments without asking for links when media is off', async () => {
    const { adapter: truthly, fetch } = truthlyAdapter();
    const result = await truthly.exportConversation(truthlyPage(), home, { includeMedia: false });
    expect(result.messages[1].text).toBe('[Image: icon  1 .png]\n\n[File: notes.pdf]\n\nWhat is grace?');
    expect(fetch).not.toHaveBeenCalled();
    expect(result.remoteQueue).toEqual([]);
  });

  it('still saves the chat when the sign-in has expired, and says which image is missing', async () => {
    const { adapter: truthly, fetch } = truthlyAdapter(okFetch());
    const result = await truthly.exportConversation(truthlyPage({ session: { idToken: 'old', expiresAt: Date.now() - 1000 } }), home);
    expect(fetch).not.toHaveBeenCalled();
    expect(result.messages[1].text).toContain('[Image unavailable in export: icon  1 .png]');
    expect(result.failedFetches).toEqual([{ filename: 'truthly-1-icon--1-.png', url: home, error: 'Truthly\'s sign-in in this tab has expired. Reload the tab and export again' }]);
  });

  it('picks the chat shown on screen, named by its first question when the chat list lacks it', async () => {
    const { adapter: truthly } = truthlyAdapter();
    const page = truthlyPage({ threadId: 'unsaved', screen: '<p>Who was  St. Augustine?\nMore</p><div>Answer</div>',
      messages: [chatMessage('1', 'user', 'Who was St. Augustine?\nMore'), chatMessage('2', 'assistant', 'Answer')] });
    const result = await truthly.exportConversation(page, home, { includeMedia: false });
    expect(result.title).toBe('Who was St. Augustine?');
    expect(result.messages.map(m => m.text)).toEqual(['Who was St. Augustine?\nMore', 'Answer']);
  });

  it('refuses when no chat is open', async () => {
    const { adapter: truthly } = truthlyAdapter();
    const document = truthlyPage({ messages: [] });
    document.getElementById('root').__reactContainer$test.stateNode.current.child.child = null;
    await expect(truthly.exportConversation(document, home)).rejects.toThrow('No Truthly chat is open');
  });

  it('asks the page\'s own copy through a DOM event when React is out of sight', async () => {
    const { adapter: page, sandbox } = truthlyAdapter();
    const { adapter: extension } = truthlyAdapter();
    const document = truthlyPage();
    page.serveTruthly(document);
    // The extension's isolated world cannot see React's properties on the root.
    const root = document.getElementById('root');
    const fiber = root.__reactContainer$test;
    delete root.__reactContainer$test;
    Object.defineProperty(root, '__reactContainer$test', { value: fiber, enumerable: false, configurable: true });
    const listener = sandbox.__aiExporterTruthlyListener;
    document.removeEventListener('__aiExporterTruthlyRead', listener);
    // Seen from the page, the property is there.
    document.addEventListener('__aiExporterTruthlyRead', () => {
      Object.defineProperty(root, '__reactContainer$test', { value: fiber, enumerable: true, configurable: true });
      listener();
      Object.defineProperty(root, '__reactContainer$test', { value: fiber, enumerable: false, configurable: true });
    });
    const result = await extension.exportConversation(document, home, { includeMedia: false });
    expect(result.messages.map(m => m.text.split('\n')[0])).toEqual(['Let us begin.', '[Image: icon  1 .png]', '**Grace** is a gift.']);
    expect(document.documentElement.hasAttribute('data-ai-exporter-truthly-chat')).toBe(false);
  });

  it('waits for an answer Truthly is still writing', async () => {
    const { adapter: truthly } = truthlyAdapter();
    const page = truthlyPage({ screen: '<p>Question</p>', messages: [chatMessage('1', 'user', 'Question'), chatMessage('2-ai', 'assistant', '')] });
    await expect(truthly.exportConversation(page, home)).rejects.toThrow('still writing an answer');
  });

  it('tells the user to reload when the page copy is missing', async () => {
    const { adapter: truthly } = truthlyAdapter();
    await expect(truthly.exportConversation(doc('<div id="root"></div>'), home)).rejects.toThrow('Reload the extension and the Truthly tab');
  });
});

describe('Z.ai', () => {
  const chatUrl = 'https://chat.z.ai/c/chat-1';
  // A chat as Z.ai's API returns it: a message tree whose shown branch runs
  // from currentId up through parentId, with an older answer on a side
  // branch. Agent replies have no content in the tree; /messages/batch
  // returns them as content blocks.
  const tree = {
    u1: { id: 'u1', parentId: null, childrenIds: ['a1', 'a1old'], role: 'user', content: '<im_context>channel data</im_context>\nWhat is GLM?' },
    a1old: { id: 'a1old', parentId: 'u1', childrenIds: [], role: 'assistant', content: null },
    a1: { id: 'a1', parentId: 'u1', childrenIds: ['u2'], role: 'assistant', content: null },
    u2: { id: 'u2', parentId: 'a1', childrenIds: ['a2'], role: 'user', content: 'Run it', files: [{ name: 'notes [v2].txt' }] },
    a2: { id: 'a2', parentId: 'u2', childrenIds: [], role: 'assistant', content: 'Plain <details type="reasoning" done="true"><summary>Thought</summary>\n> Hidden idea\n</details>\nanswer.' },
  };
  const batch = {
    a1: { id: 'a1', role: 'assistant', done: true, content: null, content_blocks: [
      { type: 'reasoning', content: 'Weighing it' },
      { type: 'tool_calls', content: [{ function: { name: 'search', arguments: '{"q":"GLM"}' } }], results: [{ content: 'Result with ```code``` inside' }] },
      { type: 'text', phase: 'answer', content: 'GLM is a model family.' },
    ] },
    a2: { id: 'a2', role: 'assistant', done: true, content: 'Plain <details type="reasoning" done="true"><summary>Thought</summary>\n> Hidden idea\n</details>\nanswer.', content_blocks: null },
    u2: { id: 'u2', role: 'user', done: true, content: 'Run it', files: [{ name: 'notes [v2].txt' }] },
  };
  function zai({ token = 'tok', status = 200, last = 'a2', done = true } = {}) {
    const { document, window } = parseHTML('<html><body></body></html>');
    window.localStorage = { getItem: key => key === 'token' ? token : null };
    const requests = [];
    const fetch = vi.fn(async (url, init = {}) => {
      requests.push({ url: String(url), method: init.method || 'GET', body: init.body, auth: init.headers?.authorization });
      if (status !== 200) return { ok: false, status, json: async () => ({}) };
      if (String(url).endsWith('/messages/batch')) {
        const ids = JSON.parse(init.body).ids;
        return { ok: true, status: 200, json: async () => ({ data: Object.fromEntries(ids.filter(id => batch[id]).map(id => [id, { ...batch[id], done: id === last ? done : true }])) }) };
      }
      return { ok: true, status: 200, json: async () => ({ title: 'GLM questions', chat: { history: { currentId: last, messages: tree } } }) };
    });
    const sandbox = { URL, fetch, setTimeout, clearTimeout, Date };
    vm.runInNewContext(source, sandbox);
    return { adapter: sandbox.AIChatExporterExtraAdapters, document, requests };
  }

  it('recognises Z.ai chat pages only', () => {
    expect(adapter.siteName(chatUrl)).toBe('Z.ai');
    for (const url of ['https://chat.z.ai/', 'https://chat.z.ai.evil.test/c/x', 'http://chat.z.ai/c/x', 'https://z.ai/c/x']) expect(adapter.siteName(url)).toBe('');
  });

  it('does not claim Z.ai history is complete with a missing leaf or an empty reply', async () => {
    for (const last of ['missing', 'a1old']) {
      const { adapter: z, document } = zai({ last });
      await expect(z.exportConversation(document, chatUrl)).rejects.toThrow('No partial export saved');
    }
  });

  it('keeps directly linked Z.ai uploads on their own turn and respects the media setting', async () => {
    const { adapter: z, document } = zai();
    const original = tree.u2.files;
    try {
      tree.u2.files = [{ name: 'photo.png', url: '/uploads/photo.png' }];
      const result = await z.exportConversation(document, chatUrl);
      expect(result.remoteQueue).toEqual([{ url: 'https://chat.z.ai/uploads/photo.png', filename: 'zai-1-photo.png', kind: 'image' }]);
      expect(result.messages[2].text).toContain('![photo.png](media/zai-1-photo.png)');
      const disabled = await z.exportConversation(document, chatUrl, { includeMedia: false });
      expect(disabled.remoteQueue).toEqual([]);
      expect(disabled.messages[2].text).toContain('*File: photo.png*');
    } finally { tree.u2.files = original; }
  });

  it('exports the shown branch with reasoning, tool calls and their results', async () => {
    const { adapter: z, document, requests } = zai();
    const result = await z.exportConversation(document, chatUrl, { includeThinking: true, includeTools: true, includeToolResults: true });
    expect(result.title).toBe('GLM questions');
    expect(result.messages.map(m => m.role)).toEqual(['## You', '## Z.ai', '## You', '## Z.ai']);
    expect(result.messages[0].text).toBe('What is GLM?');
    expect(result.messages[1].text).toBe('*Thinking:*\n\n> Weighing it\n\n**Tool use: search**\n\n```json\n{\n  "q": "GLM"\n}\n```\n\n**Tool result:**\n\n````\nResult with ```code``` inside\n````\n\nGLM is a model family.');
    expect(result.messages[2].text).toBe('*File: notes  v2 .txt*\n\nRun it');
    expect(result.messages[3].text).toBe('Plain *Thinking:*\n\n> Hidden idea\n\nanswer.');
    expect(result.history).toEqual({ status: 'complete', basis: "Read all 4 messages of the chat's shown branch from Z.ai's chat API, which ran 1 tool call." });
    expect(requests[0]).toMatchObject({ url: 'https://chat.z.ai/api/v1/chats/chat-1', method: 'GET', auth: 'Bearer tok' });
    expect(JSON.parse(requests[1].body).ids).toEqual(['a1', 'a2']);
    expect(JSON.stringify(result)).not.toMatch(/a1old|channel data/);
  });

  it('follows the thinking and tool switches', async () => {
    const { adapter: z, document } = zai();
    const words = await z.exportConversation(document, chatUrl, { includeThinking: false, includeTools: false, includeToolResults: false });
    expect(words.messages[1].text).toBe('GLM is a model family.');
    expect(words.messages[3].text).toBe('Plain answer.');
    const calls = await z.exportConversation(document, chatUrl, { includeThinking: false, includeTools: true, includeToolResults: false });
    expect(calls.messages[1].text).toContain('**Tool use: search**');
    expect(calls.messages[1].text).not.toContain('Tool result');
  });

  it('asks for a sign-in, a reload, or a finished answer when it must', async () => {
    await expect(zai({ token: '' }).adapter.exportConversation(zai({ token: '' }).document, chatUrl)).rejects.toThrow('Sign in to Z.ai in this tab');
    const expired = zai({ status: 401 });
    await expect(expired.adapter.exportConversation(expired.document, chatUrl)).rejects.toThrow("Z.ai's sign-in in this tab has expired");
    const writing = zai({ last: 'a2', done: false });
    await expect(writing.adapter.exportConversation(writing.document, chatUrl)).rejects.toThrow('Z.ai is still writing an answer');
  });
});
