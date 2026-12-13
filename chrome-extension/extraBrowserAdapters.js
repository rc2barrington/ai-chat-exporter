// Muse, Perplexity, Truthly and Z.ai browser adapters.
globalThis.AIChatExporterExtraAdapters = (() => {
  function siteName(href) {
    try {
      const u = new URL(href);
      if (u.protocol !== 'https:') return '';
      if (/^(www\.)?muse\.ai$/.test(u.hostname) && (u.pathname === '/' || /^\/thread\/[^/?]+/.test(u.pathname))) return 'Muse';
      // Perplexity opened threads at /search/<id>, and now also at /session/<id>.
      if (/^(www\.)?perplexity\.ai$/.test(u.hostname) && /^\/(search|session)\/[^/?]+/.test(u.pathname)) return 'Perplexity';
      // Every Truthly chat opens at /home. The address never names the chat.
      if (u.hostname === 'web.truthly.ai' && /^\/(home\/?)?$/.test(u.pathname)) return 'Truthly';
      if (u.hostname === 'chat.z.ai' && /^\/c\/[^/?]+/.test(u.pathname)) return 'Z.ai';
    } catch { /* Not a URL. */ }
    return '';
  }
  // Truthly keeps the open chat in React state, not in the page address, and
  // loads all of a chat's messages in one request when it is opened. Each
  // message is { id, text, role: "user" | "assistant", timestamp: Date },
  // with optional metadata (citations, and visuallyHidden for prompts the app
  // sends but never shows) and attachments ({ kind, filename, s3_key }).
  // React's internals are visible only to the page's own JavaScript, so the
  // extension also loads this file there and asks it through a DOM event.
  const TRUTHLY_ANSWER = 'data-ai-exporter-truthly-chat';
  // Truthly builds each timestamp with new Date(), which can be invalid.
  const isDate = value => Object.prototype.toString.call(value) === '[object Date]';
  const truthlyMessage = value => !!value && typeof value === 'object' && typeof value.id === 'string'
    && typeof value.text === 'string' && (value.role === 'user' || value.role === 'assistant') && isDate(value.timestamp);
  function truthlyState(doc) {
    const container = doc.getElementById?.('root');
    const key = container && Object.keys(container).find(name => name.startsWith('__reactContainer$'));
    if (!key) return null;
    const lists = [], titles = new Map();
    // The root element points at the tree React first rendered. React swaps
    // two trees on every update, and the current one is kept on the root.
    const stack = [container[key]?.stateNode?.current || container[key]];
    for (let visited = 0; stack.length && visited < 200000; visited++) {
      const fiber = stack.pop();
      if (!fiber || typeof fiber !== 'object') continue;
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
      // The chat list (titles) is a paged query in the React Query cache.
      const client = fiber.memoizedProps?.client;
      if (client && typeof client.getQueryCache === 'function') {
        try {
          for (const query of client.getQueryCache().getAll()) {
            for (const page of query.state?.data?.pages || []) {
              for (const thread of Array.isArray(page?.threads) ? page.threads : []) {
                if (typeof thread?.id === 'string' && typeof thread.title === 'string') titles.set(thread.id, thread.title);
              }
            }
          }
        } catch { /* Not the cache this expects. Titles fall back to the first question. */ }
      }
      // A function component's hooks are a linked list. useState keeps its
      // value as is, so the open chat's message array is one hook's value, and
      // the open chat's id is a string hook beside it.
      let hook = fiber.memoizedState;
      if (!hook || typeof hook !== 'object' || !('next' in hook) || !('memoizedState' in hook)) continue;
      const strings = [], found = [];
      for (let n = 0; hook && n < 1000; hook = hook.next, n++) {
        const value = hook.memoizedState;
        if (typeof value === 'string' && value) strings.push(value);
        else if (Array.isArray(value) && value.length && value.every(truthlyMessage)) found.push(value);
      }
      for (const messages of found) lists.push({ messages, strings });
    }
    // If more than one chat is held, the open one is the one on screen: count
    // its questions shown in the page, then prefer a chat in the chat list.
    const squash = value => value.replace(/\s+/g, ' ').trim();
    const page = lists.length > 1 ? squash(doc.body?.textContent || '') : '';
    const shown = list => list.messages.filter(message => message.role === 'user' && squash(message.text) && page.includes(squash(message.text).slice(0, 80))).length;
    const known = list => list.strings.some(value => titles.has(value)) ? 1 : 0;
    const open = lists.map(list => ({ list, shown: shown(list), known: known(list) }))
      .sort((a, b) => b.shown - a.shown || b.known - a.known || b.list.messages.length - a.list.messages.length)[0]?.list;
    const threadId = open?.strings.find(value => titles.has(value)) || '';
    const text = value => typeof value === 'string' ? value : '';
    return { threadId, title: titles.get(threadId) || '', messages: (open?.messages || []).map(message => ({
      role: message.role, text: message.text, timestamp: Number.isNaN(message.timestamp.getTime()) ? '' : message.timestamp.toISOString(),
      hidden: message.metadata?.visuallyHidden === true,
      citations: (Array.isArray(message.metadata?.citations) ? message.metadata.citations : [])
        .filter(source => source && typeof source.url === 'string').map(source => ({ title: text(source.title), url: source.url })),
      attachments: (Array.isArray(message.attachments) ? message.attachments : []).filter(item => item && typeof item === 'object').map(item => ({
        kind: item.kind === 'image' || item.type === 'image' ? 'image' : 'file', filename: text(item.filename),
        key: text(item.s3_key), preview: /^blob:/.test(text(item.localPreviewUrl)) ? item.localPreviewUrl : '',
      })),
    })) };
  }
  // Runs in the page's own world. Replaces a listener left by an older copy.
  function serveTruthly(doc) {
    const root = globalThis;
    if (root.__aiExporterTruthlyListener) doc.removeEventListener('__aiExporterTruthlyRead', root.__aiExporterTruthlyListener);
    root.__aiExporterTruthlyListener = () => {
      let answer;
      try { answer = truthlyState(doc) || { error: 'Truthly\'s page has not loaded. Wait for it to finish and retry.' }; }
      catch (error) { answer = { error: `Truthly's page could not be read (${error?.message || error}).` }; }
      doc.documentElement.setAttribute(TRUTHLY_ANSWER, JSON.stringify(answer));
    };
    doc.addEventListener('__aiExporterTruthlyRead', root.__aiExporterTruthlyListener);
  }
  // Uploaded images are kept privately. Truthly's page asks its server for
  // short-lived links with the user's sign-in, which the page stores here.
  async function truthlyImageLinks(doc, keys, signal) {
    let session = null;
    try { session = JSON.parse(doc.defaultView.localStorage.getItem('truthly_cognito_session') || 'null')?.session; } catch { /* Checked below. */ }
    if (typeof session?.idToken !== 'string' || !session.idToken) throw new Error('Truthly\'s sign-in was not found in this tab');
    if (typeof session.expiresAt === 'number' && session.expiresAt <= Date.now()) throw new Error('Truthly\'s sign-in in this tab has expired. Reload the tab and export again');
    const response = await fetch('https://backend-api.truthly.ai/v1/attachments/refresh-urls', {
      method: 'POST', signal, credentials: 'omit',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.idToken}` },
      body: JSON.stringify({ keys: keys.slice(0, 200) }),
    });
    if (!response.ok) throw new Error(`Truthly did not give image links (HTTP ${response.status})`);
    const links = {};
    for (const [key, value] of Object.entries((await response.json())?.urls || {})) {
      try { if (typeof value === 'string' && new URL(value).protocol === 'https:') links[key] = value; } catch { /* Not a link. */ }
    }
    return links;
  }
  // Z.ai (GLM) is an Open WebUI app. Its chat API returns the message tree,
  // and the branch shown is the chain of parents from history.currentId.
  // In agent chats a reply's content is null in the tree; the page fetches
  // it as content_blocks from /messages/batch: "text", "reasoning", and
  // "tool_calls" (calls in content, what they returned in results). The
  // page's own sign-in token is in localStorage, as the app reads it.
  async function exportZai(doc, href, { includeMedia = true, includeThinking = true, includeTools = true, includeToolResults, signal } = {}) {
    const results = includeToolResults ?? includeTools;
    const id = decodeURIComponent(new URL(href).pathname.split('/')[2] || '');
    let token = '';
    try { token = doc.defaultView.localStorage.getItem('token') || ''; } catch { /* Checked below. */ }
    if (!token) throw new Error('Sign in to Z.ai in this tab, then export again.');
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json', authorization: `Bearer ${token}` };
    const api = async (path, init = {}) => {
      const response = await fetch(new URL(`/api/v1/chats/${encodeURIComponent(id)}${path}`, href), { ...init, headers, signal, credentials: 'include' });
      if (response.status === 401) throw new Error('Z.ai\'s sign-in in this tab has expired. Reload the tab and export again.');
      if (!response.ok) throw new Error(`Z.ai would not return this chat (HTTP ${response.status}).`);
      return response.json();
    };
    const chat = await api('');
    const tree = chat?.chat?.history?.messages || {};
    const branch = [];
    const seen = new Set();
    for (let cursor = chat?.chat?.history?.currentId; cursor; cursor = tree[cursor].parentId) {
      if (!Object.hasOwn(tree, cursor) || seen.has(cursor)) {
        throw new Error('Z.ai returned a missing or repeated message in the selected branch. No partial export saved.');
      }
      seen.add(cursor);
      branch.push(tree[cursor]);
    }
    branch.reverse();
    if (!branch.length) throw new Error('This Z.ai chat has no messages yet.');
    const stored = {};
    const missing = branch.filter(node => node.role === 'assistant' || typeof node.content !== 'string').map(node => node.id);
    for (let start = 0; start < missing.length; start += 100) {
      const batch = await api('/messages/batch', { method: 'POST', body: JSON.stringify({ ids: missing.slice(start, start + 100) }) });
      Object.assign(stored, batch?.data || {});
    }
    // A fence longer than any run of backticks inside, so code in a tool's
    // output cannot close it early.
    const fenced = (text, info = '') => {
      const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(run => run[0].length + 1)));
      return `${fence}${info}\n${text}\n${fence}`;
    };
    const quote = text => '*Thinking:*\n\n> ' + text.trim().replace(/\n/g, '\n> ');
    // The app removes context it adds to a request before showing it.
    const userText = text => text.replace(/<im_context>[\s\S]*?<\/im_context>\n*/g, '').replace(/<original_user_request>[\s\S]*?<\/original_user_request>\n*/g, '').trim();
    // Chats outside agent mode keep reasoning inside the content.
    const inlineReasoning = text => text.replace(/<details\b[^>]*type="reasoning"[^>]*>([\s\S]*?)<\/details>\n*/g, (_, inner) => {
      const thought = inner.replace(/<summary>[\s\S]*?<\/summary>/, '').replace(/^\s*>\s?/gm, '').trim();
      return includeThinking && thought ? quote(thought) + '\n\n' : '';
    });
    const messages = [], remoteQueue = [];
    let tools = 0;
    for (const node of branch) {
      const message = { ...node, ...(stored[node.id] || {}) };
      const parts = [];
      for (const file of Array.isArray(message.files) ? message.files : []) {
        const name = String(file?.name || file?.file?.filename || file?.filename || '').replace(/[[\]\r\n]/g, ' ').trim();
        const raw = file?.url || file?.file?.url;
        let src;
        if (includeMedia && typeof raw === 'string' && raw) {
          try {
            const target = new URL(raw, href);
            if (['https:', 'blob:'].includes(target.protocol) || /^data:image\//i.test(raw)) src = target.href;
          } catch { /* A file without a usable URL keeps its name. */ }
        }
        if (src) {
          const image = file.type === 'image' || /^image\//.test(file.type) || /\.(png|jpe?g|gif|webp|avif)$/i.test(name);
          const safe = name.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 120) || (image ? 'image.png' : 'file');
          const filename = 'zai-' + (remoteQueue.length + 1) + '-' + safe;
          remoteQueue.push({ url: src, filename, kind: image ? 'image' : 'attachment' });
          parts.push((image ? '!' : '') + '[' + (name || safe) + '](media/' + filename + ')');
        } else if (name) parts.push(`*File: ${name}*`);
      }
      if (message.role === 'user') {
        if (typeof message.content === 'string' && userText(message.content)) parts.push(userText(message.content));
      } else if (Array.isArray(message.content_blocks) && message.content_blocks.length) {
        for (const block of message.content_blocks) {
          if (block?.type === 'text' && typeof block.content === 'string' && block.content.trim()) parts.push(block.content.trim());
          else if (block?.type === 'reasoning' && includeThinking && typeof block.content === 'string' && block.content.trim()) parts.push(quote(block.content));
          else if (block?.type === 'tool_calls') {
            const calls = Array.isArray(block.content) ? block.content : [];
            tools += calls.length;
            if (includeTools) {
              for (const call of calls) {
                let input = call?.function?.arguments ?? {};
                if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* Kept as written. */ } }
                parts.push(`**Tool use: ${call?.function?.name || 'tool'}**\n\n` + fenced(typeof input === 'string' ? input : JSON.stringify(input, null, 2), 'json'));
              }
            }
            if (results) {
              for (const result of Array.isArray(block.results) ? block.results : []) {
                let output = result?.content ?? '';
                if (Array.isArray(output)) output = output.map(item => item?.text ?? (typeof item === 'string' ? item : JSON.stringify(item))).join('\n');
                if (typeof output !== 'string') output = JSON.stringify(output, null, 2);
                if (output.trim()) parts.push('**Tool result:**\n\n' + fenced(output.trim()));
              }
            }
          }
        }
      } else if (typeof message.content === 'string' && message.content.trim()) {
        parts.push(inlineReasoning(message.content).trim());
      }
      const text = parts.filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
      if (message.role === 'assistant' && message.done === false) throw new Error('Z.ai is still writing an answer. Export again when it finishes.');
      if (message.role === 'assistant' && !text && !message.content_blocks?.length) {
        throw new Error('Z.ai did not return a reply on the selected branch. No partial export saved.');
      }
      if (text) messages.push({ role: message.role === 'user' ? '## You' : '## Z.ai', text });
    }
    if (!messages.length) throw new Error('This Z.ai chat has no messages yet.');
    const firstQuestion = messages.find(message => message.role === '## You')?.text.split('\n')[0] || '';
    return {
      title: String(chat.title || '').replace(/[\r\n]/g, ' ').trim().slice(0, 140) || firstQuestion.slice(0, 140) || 'Z.ai chat',
      siteName: 'Z.ai', date: new Date().toISOString(), messages, messageCount: messages.length,
      savedMedia: [], remoteQueue, failedFetches: [], appendix: '',
      history: { status: 'complete', basis: `Read all ${branch.length} messages of the chat's shown branch from Z.ai's chat API${tools ? `, which ran ${tools} tool call${tools === 1 ? '' : 's'}` : ''}.` },
    };
  }
  async function exportTruthly(doc, href, { includeMedia = true, signal } = {}) {
    let chat = truthlyState(doc);
    if (!chat) {
      const root = doc.documentElement;
      root.removeAttribute(TRUTHLY_ANSWER);
      doc.dispatchEvent(new (doc.defaultView?.Event || Event)('__aiExporterTruthlyRead'));
      const answer = root.getAttribute(TRUTHLY_ANSWER);
      root.removeAttribute(TRUTHLY_ANSWER);
      if (answer === null) throw new Error('Truthly\'s page did not answer. Reload the extension and the Truthly tab, then retry.');
      chat = JSON.parse(answer);
    }
    if (chat.error) throw new Error(chat.error);
    const shown = chat.messages.filter(message => !message.hidden);
    if (!shown.length) throw new Error('No Truthly chat is open. Open a chat from the sidebar, let it load, and retry.');
    // An answer starts empty and fills in as Truthly writes it.
    if (shown.some(message => message.role === 'assistant' && !message.text.trim())) throw new Error('Truthly is still writing an answer. Export again when it finishes.');
    const label = value => String(value || '').replace(/[[\]\r\n]/g, ' ').trim();
    const remoteQueue = [], failedFetches = [];
    const wanted = includeMedia ? [...new Set(shown.flatMap(message => message.attachments)
      .filter(item => item.kind === 'image' && item.key && !item.preview).map(item => item.key))] : [];
    let links = {}, linkError = '';
    if (wanted.length) {
      try { links = await truthlyImageLinks(doc, wanted, signal); }
      catch (error) {
        if (signal?.aborted) throw error;
        linkError = error.message;
      }
    }
    const messages = shown.map(message => {
      const parts = message.attachments.map(item => {
        const name = label(item.filename) || (item.kind === 'image' ? 'Image' : 'File');
        if (item.kind !== 'image' || !includeMedia) return `[${item.kind === 'image' ? 'Image' : 'File'}: ${name}]`;
        const src = item.preview || links[item.key];
        const filename = `truthly-${remoteQueue.length + failedFetches.length + 1}-${name.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^\.+/, '') || 'image'}`;
        if (!src) {
          failedFetches.push({ filename, url: href, error: linkError || 'Truthly gave no link for this image' });
          return `[Image unavailable in export: ${name}]`;
        }
        remoteQueue.push({ url: src, filename, kind: 'image' });
        return `![${name}](media/${filename})`;
      });
      let text = message.text.trim();
      if (message.citations.length) {
        const sources = message.citations.flatMap(source => {
          try {
            const target = new URL(source.url);
            return /^https?:$/.test(target.protocol) ? [`[${label(source.title) || target.hostname}](<${target.href.replace(/[<>\r\n]/g, '')}>)`] : [];
          } catch { return []; }
        });
        if (sources.length) text += `\n\n**Sources**\n\n${sources.map((source, index) => `${index + 1}. ${source}`).join('\n')}`;
      }
      return { role: message.role === 'user' ? '## You' : '## Truthly', text: [...parts, text].filter(Boolean).join('\n\n') };
    });
    const firstQuestion = shown.find(message => message.role === 'user')?.text.split('\n')[0] || '';
    const hidden = chat.messages.length - shown.length;
    return {
      title: label(chat.title).slice(0, 140) || firstQuestion.replace(/\s+/g, ' ').slice(0, 140).trim() || 'Truthly chat',
      siteName: 'Truthly', date: new Date().toISOString(), messages, messageCount: messages.length,
      savedMedia: [], remoteQueue, failedFetches, appendix: '',
      history: { status: 'page-verified', basis: `Read all ${messages.length} messages of the open Truthly chat from the page, which loads a chat whole rather than in pages.${hidden ? ` Left out ${hidden} prompt${hidden === 1 ? '' : 's'} Truthly sends but does not show.` : ''}` },
    };
  }
  const querySelector = '[class~="group/user-bubble"]';
  function museEntries(doc) {
    const root = doc.querySelector('[aria-label="Chat messages"]');
    if (!root) throw new Error('No Muse messages have loaded. Open a side chat and retry.');
    const items = [...root.querySelectorAll('[data-message-item][data-message-id]')].map(node => ({
      key: node.getAttribute('data-message-id'), role: node.getAttribute('data-message-role'), node,
      surrogate: !!node.querySelector('[data-message-accessibility-surrogate]'),
    }));
    if (new Set(items.map(item => item.key)).size !== items.length || items.some(item => !['user','assistant'].includes(item.role))) {
      throw new Error('Muse message identities or roles changed. No partial conversation was saved.');
    }
    return items;
  }
  // Perplexity keeps one stable row per message, but replaces off-screen rows
  // with empty placeholders. The rows alternate question/answer. Do not look
  // for an answer in a question's ancestor: in a multi-turn chat that ancestor
  // is the whole thread and silently pairs the wrong turns.
  function perplexityRoot(doc) {
    let root = doc.querySelector('[data-workflow-final-text]')?.parentElement;
    while (root && !(root.children.length > 1 && [...root.children].every(child => child.classList.contains('w-full')))) root = root.parentElement;
    return root;
  }
  function perplexityRows(doc, knownRoot) {
    if (knownRoot) return readPerplexityRows(knownRoot);
    const answer = doc.querySelector('[data-workflow-final-text]');
    if (!answer) {
      if (doc.querySelector(querySelector)) throw new Error('A Perplexity answer has not finished loading. Retry after it finishes.');
      throw new Error('No Perplexity conversation has loaded. Open a search thread and retry.');
    }
    const root = perplexityRoot(doc);
    if (!root) return null;
    return readPerplexityRows(root);
  }
  function readPerplexityRows(root) {
    const rows = [...root.children];
    return rows.map((row, index) => {
      const query = row.querySelector(querySelector);
      const response = row.querySelector('[data-workflow-final-text]');
      if (query && response) throw new Error(`Perplexity row ${index + 1} contains both a question and an answer. The page layout changed.`);
      return { key: index, role: query ? 'user' : 'assistant', node: query || response, placeholder: !query && !response };
    });
  }
  function perplexityEntries(doc, { allowPlaceholders = false, root } = {}) {
    const rows = perplexityRows(doc, root);
    if (rows) {
      if (!allowPlaceholders && rows.some(row => row.placeholder)) throw new Error('Perplexity has unloaded older turns. The complete thread must be scanned before export.');
      return rows.filter(row => !row.placeholder);
    }
    // Small or older layouts can render a whole turn in one container.
    const result = [];
    for (const query of doc.querySelectorAll(querySelector)) {
      let turn = query.parentElement;
      while (turn && !turn.querySelector('[data-workflow-final-text]')) turn = turn.parentElement;
      if (!turn || turn.querySelectorAll(querySelector).length !== 1) throw new Error('A Perplexity answer has not finished loading, or the layout changed. Retry after it finishes.');
      const answer = turn.querySelector('[data-workflow-final-text]');
      result.push({ key: result.length, role: 'user', node: query }, { key: result.length + 1, role: 'assistant', node: answer });
    }
    return result;
  }
  function entries(doc, href, options) {
    const provider = siteName(href);
    if (provider === 'Muse') return museEntries(doc);
    if (provider === 'Perplexity') return perplexityEntries(doc, options);
    throw new Error('This provider is not supported.');
  }
  // Pick a real source even when currentSrc is a spacer. Keep the displayed
  // preview for a retry if the original or a larger rendition is unavailable.
  function imageSources(element, href, gemini = false) {
    const absolute = value => {
      if (!value || value === '#' || /^data:image\/gif/i.test(value) && value.length < 160) return '';
      try {
        const url = new URL(value, href);
        return /^(https?:|blob:|data:)$/.test(url.protocol) ? url.href : '';
      } catch { return ''; }
    };
    const picture = element.closest('picture');
    const candidates = [];
    for (const source of [element, ...picture?.querySelectorAll('source') || []]) {
      for (const key of ['data-srcset', 'srcset']) {
        const set = source.getAttribute(key);
        if (!set || set.startsWith('data:')) continue;
        for (const entry of set.split(',')) {
          const [raw, size = '1x'] = entry.trim().split(/\s+/);
          const url = absolute(raw);
          if (url) candidates.push({ url, score: (parseFloat(size) || 1) * (size.endsWith('x') ? 1000 : 1) });
        }
      }
    }
    const displayed = absolute(element.currentSrc) || absolute(element.getAttribute('src'));
    const lazy = ['data-original', 'data-src', 'data-lazy-src', 'data-image-url', 'data-url']
      .map(key => absolute(element.getAttribute(key))).find(Boolean);
    const src = candidates.sort((a, b) => b.score - a.score)[0]?.url || lazy || displayed;
    if (!src) return { url: '', fallbackUrl: '' };
    const url = new URL(src);
    if (gemini && url.hostname === 'lh3.googleusercontent.com' && /^\/gg(?:-dl)?\/[^/=]+(?:=[sw]\d+[-\w]*)?$/.test(url.pathname)) {
      url.pathname = url.pathname.split('=')[0] + '=s0';
    }
    const fallbackUrl = [src, displayed, lazy].find(value => value && value !== url.href) || '';
    return { url: url.href, fallbackUrl };
  }

  function renderEntries(items, doc, href, { includeMedia = true, supplementalFiles = null } = {}) {
    const provider = siteName(href), remoteQueue = [], media = new Map(), failedFetches = [];
    const fileExtension = /\.(md|txt|pdf|docx?|xlsx?|pptx?|csv|json|zip|png|jpe?g|webp|gif|avif|heic|bmp|tiff?|svg|mp[34]|mov|webm|wav|m4a)(?:[?#]|$)/i;
    const imageExtension = /\.(png|jpe?g|webp|gif|avif|heic|bmp|tiff?|svg)$/i;
    const labelFilename = value => String(value || '').split(/\s+/).map(token => token.replace(/^[[(,:]+|[)\],;]+$/g, '')).find(token => fileExtension.test(token)) || '';
    const namedFile = value => !!labelFilename(value);
    const label = value => String(value || '').replace(/[[\]\r\n]/g, ' ').trim();
    const url = value => {
      if (!value) return '';
      try {
        const u = new URL(value, href);
        if (!/^(https?:|blob:|data:)$/.test(u.protocol)) return '';
        if (u.hostname === 'l.meta.ai' && u.searchParams.has('u')) return url(u.searchParams.get('u'));
        return u.href.replace(/[<>\r\n]/g, '');
      } catch { return ''; }
    };
    const uploadKey = value => {
      try {
        const parsed = new URL(value, href);
        return parsed.hostname === 'ppl-ai-file-upload.s3.amazonaws.com' && parsed.pathname.startsWith('/web/direct-files/attachments/')
          ? `${parsed.origin}${parsed.pathname}` : '';
      } catch { return ''; }
    };
    const isImage = value => {
      try { return imageExtension.test(new URL(value, href).pathname); } catch { return false; }
    };
    const visibleFiles = provider === 'Perplexity' ? [...doc.querySelectorAll('a[href]')].flatMap(link => {
      const src = url(link.getAttribute('href'));
      if (!uploadKey(src) || !isImage(src)) return [];
      return [{ src, name: decodeURIComponent(new URL(src).pathname.split('/').pop() || 'image') }];
    }) : [];
    // The file pane supplies fresh signed URLs. Answer citations often retain
    // unsigned or expired variants of the same S3 object. Prefer the pane URL
    // and key by the immutable object path, not its changing query signature.
    const uploads = new Map();
    for (const file of visibleFiles) {
      const key = uploadKey(file.src);
      if (!key || !isImage(file.src)) continue;
      const prior = uploads.get(key);
      if (!prior || (!new URL(prior.src).search && new URL(file.src).search)) uploads.set(key, file);
    }
    for (const file of supplementalFiles || []) {
      const key = uploadKey(file.src);
      if (key && isImage(file.src)) uploads.set(key, file);
    }
    function asset(src, name, kind, fallbackUrl) {
      if (!includeMedia) return src;
      const key = provider === 'Perplexity' ? uploadKey(src) : '';
      const preferred = key && uploads.get(key);
      const canonical = preferred?.src || src;
      const identity = key || canonical;
      if (!media.has(identity)) {
        const safe = label(name).replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^\.+/, '') || 'attachment';
        const filename = `${provider.toLowerCase()}-${media.size + 1}-${safe}`;
        media.set(identity, filename);
        const fallback = canonical !== src ? src : fallbackUrl;
        remoteQueue.push({ url: canonical, filename, kind, ...(fallback ? { fallbackUrl: fallback } : {}) });
      }
      return `media/${media.get(identity)}`;
    }
    function render(node) {
      if (node.nodeType === 3) return node.textContent;
      if (node.nodeType !== 1) return '';
      const tag = node.tagName.toLowerCase();
      if (provider === 'Perplexity' && node.matches('.citation')) {
        const linkedImage = tag === 'a' ? node : node.querySelector('a[href]');
        if (!linkedImage || !uploadKey(linkedImage.getAttribute('href')) || !isImage(linkedImage.getAttribute('href'))) return '';
      }
      // Perplexity's question bubble has a toolbar, shown on hover, with the
      // time it was asked and the copy and edit buttons. It is not the question.
      if (provider === 'Perplexity' && node.matches('[class*="group-hover/user-bubble"]')) return '';
      if (provider === 'Muse' && node.matches('[role="button"][data-pel-click="space_proposal_view_space_click"]')) {
        const name = label(node.getAttribute('aria-label')) || 'Muse artifact';
        const preview = node.querySelector('img[alt="Artifact preview"]');
        return preview ? render(preview) : `\n\n[Artifact shown in Muse: ${name}]\n\n`;
      }
      if (provider === 'Perplexity' && node.querySelector(':scope > button') && node.querySelector('button[aria-label="Artifact options"]')) {
        const preview = node.querySelector('img');
        const name = label(node.querySelector(':scope > button').textContent) || 'Artifact';
        return preview ? render(preview) : `\n\n[Artifact shown in Perplexity: ${name}]\n\n`;
      }
      if (tag !== 'a') {
        const name = label(node.getAttribute('aria-label') || node.getAttribute('title') || node.textContent).slice(0, 200);
        const direct = url(node.getAttribute('data-download-url') || node.getAttribute('data-file-url') || node.getAttribute('data-attachment-url'));
        if (direct && (namedFile(name) || namedFile(direct))) {
          if (!isImage(direct) && !isImage(name)) return name;
          const target = asset(direct, name || new URL(direct).pathname.split('/').pop(), 'image');
          return `\n\n![${name || 'Image'}](${target.startsWith('media/') ? target : `<${target}>`})\n\n`;
        }
        if (tag === 'button' && isImage(name) && node.querySelector('img')) return render(node.querySelector('img'));
        if ((tag === 'button' || node.getAttribute('role') === 'button') && namedFile(name) && !node.querySelector('a[href],img')) {
          if (!isImage(name)) return name;
          if (includeMedia) failedFetches.push({ filename: name, url: href, reason: 'This image card has no direct image URL.' });
          return `\n\n[Image unavailable in export: ${name}]\n\n`;
        }
      }
      if (provider === 'Muse' && tag === 'button') return museButton(node, false);
      // Muse keeps cards, image choices and reply options in a copy-excluded
      // area beside the message actions. Keep their content, not the action
      // buttons or the hidden "You:" label.
      if (provider === 'Muse' && node.matches('[data-copy-exclude]')) {
        return [...node.querySelectorAll('button, section')]
          .filter(item => !item.parentElement.closest('button, section') && !item.closest('[aria-hidden="true"],[hidden]'))
          .map(item => item.tagName === 'SECTION' ? museCard(item) : museButton(item, true)).join('');
      }
      if (node.matches('[data-copy-exclude],[data-message-accessibility-surrogate],[data-workflow-text-footer],[hidden],[aria-hidden="true"],.sr-only') || ['script','style','svg','button','input','textarea'].includes(tag)) return '';
      if (tag === 'img' || tag === 'video' || tag === 'audio') {
        if (tag !== 'img') return '';
        const { url: src, fallbackUrl } = imageSources(node, href);
        if (!src || node.closest('[aria-hidden="true"],.space-icon,[class*="avatar"],[class*="favicon"]')) return '';
        // Icons bundled with the Muse app, such as connector logos, are not
        // conversation images.
        if (provider === 'Muse' && /^\/_next\/static\//.test(new URL(src).pathname)) return '';
        const name = new URL(src).pathname.split('/').pop();
        const filename = /\.[a-z0-9]{2,5}$/i.test(name) ? name : `${tag}.${tag === 'img' ? 'png' : tag === 'video' ? 'mp4' : 'mp3'}`;
        const target = asset(src, filename, 'image', fallbackUrl);
        return `\n\n${tag === 'img' ? '!' : ''}[${label(node.getAttribute('alt')) || tag}](${target.startsWith('media/') ? target : `<${target}>`})\n\n`;
      }
      if (tag === 'pre') {
        const text = node.textContent;
        const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1)));
        return `\n\n${fence}\n${text}\n${fence}\n\n`;
      }
      if (tag === 'table') {
        const rows = [...node.querySelectorAll('tr')].filter(r => r.closest('table') === node).map(r => [...r.children].map(c => render(c).trim().replace(/\|/g, '\\|').replace(/\n/g, '<br>')));
        if (!rows.length) return '';
        const width = Math.max(...rows.map(r => r.length));
        const line = r => '| ' + Array.from({ length: width }, (_, i) => r[i] || '').join(' | ') + ' |';
        return '\n\n' + [line(rows[0]), line(Array(width).fill('---')), ...rows.slice(1).map(line)].join('\n') + '\n\n';
      }
      const text = [...node.childNodes].map(render).join('');
      if (tag === 'a') {
        let target = url(node.getAttribute('href') || node.getAttribute('data-download-url') || node.getAttribute('data-file-url') || node.getAttribute('data-attachment-url'));
        if (!target) return text;
        const filename = node.getAttribute('download') || labelFilename(text) || new URL(target).pathname.split('/').pop();
        if (provider === 'Perplexity' && uploadKey(target)) {
          if (!isImage(target)) return text.trim();
          target = asset(target, filename, 'image');
          return `![${label(text) || label(filename) || 'Image'}](${target.startsWith('media/') ? target : `<${target}>`})`;
        }
        if (node.querySelector('img')) return text;
        if (node.hasAttribute('download') || fileExtension.test(target) || namedFile(text)) {
          if (!isImage(target) && !isImage(filename)) return text.trim() || label(filename);
          target = asset(target, filename, 'image');
          return `![${label(text) || label(filename) || 'Image'}](${target.startsWith('media/') ? target : `<${target}>`})`;
        }
        return `[${text.trim() || label(node.getAttribute('aria-label')) || 'Source'}](${target.startsWith('media/') ? target : `<${target}>`})`;
      }
      if (tag === 'br') return '\n';
      if (tag === 'li') return '\n- ' + text.trim() + '\n';
      if (/^h[1-6]$/.test(tag)) return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + text.trim() + '\n\n';
      if (tag === 'strong' || tag === 'b') return `**${text}**`;
      if (tag === 'em' || tag === 'i') return `*${text}*`;
      if (tag === 'code') { const fence = '`'.repeat(Math.max(1, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1))); return `${fence} ${text} ${fence}`; }
      return ['p','div','section','ul','ol'].includes(tag) ? '\n\n' + text + '\n\n' : text;
    }
    // Muse renders much of a message's content as buttons. Message actions
    // (reply, copy, menus, reactions) carry no text of their own, or name an
    // analytics action, and are left out.
    // A card's own text, quoted so it stands apart from the message.
    function museCard(node) {
      const card = [...node.childNodes].map(render).join('').replace(/\n{3,}/g, '\n\n').trim();
      return card ? `\n\n${card.split('\n').map(line => line ? `> ${line}` : '>').join('\n')}\n\n` : '';
    }
    // Text Muse shows in a message, for a widget none of the rules above
    // know. Action buttons are labelled and carry no text of their own.
    function museVisibleText(node) {
      const texts = [];
      const walker = node.ownerDocument.createTreeWalker(node, 4);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        const value = text.textContent.replace(/\s+/g, ' ').trim();
        if (!value || text.parentElement.closest('[aria-hidden="true"],[hidden],.sr-only,[data-message-accessibility-surrogate],svg,script,style,button[aria-label]')) continue;
        if (value === 'You:') continue;
        texts.push(value);
      }
      return texts.join('\n\n');
    }
    function museButton(node, inActions) {
      const action = node.getAttribute('data-pel-click') || '';
      // Idea, shopping and similar cards: a title and description.
      if (/_(card|row|entity)_click$/.test(action)) return museCard(node);
      // Uploaded, generated and offered images. The label is UI chrome.
      if (node.querySelector('img')) return [...node.querySelectorAll('img')].map(render).join('');
      // A file chip without a preview: its name is the content, as for the
      // named file buttons above.
      if (node.classList.contains('hatch-chat-groupable-bubble')) return label(node.getAttribute('aria-label') || node.textContent);
      // A reply option the assistant offered, such as "Yes, send it".
      const text = label(node.textContent);
      if (inActions && text && !action && !node.hasAttribute('aria-label')) return `\n\n[Reply option: ${text}]\n\n`;
      return '';
    }
    const messages = items.map(item => {
      const fallback = item.node.querySelector('[data-message-accessibility-surrogate]');
      let text = (fallback ? fallback.textContent.replace(/^(User|Assistant) message:\s*/i, '') : render(item.node)).replace(/\n{3,}/g, '\n\n').trim();
      if (!text && provider === 'Muse') text = museVisibleText(item.node);
      if (!text) throw new Error(`${provider} message ${item.key} did not render. No partial export was saved.`);
      return { role: item.role === 'user' ? '## You' : `## ${provider}`, text };
    });
    if (!messages.length) throw new Error(`No ${provider} messages have loaded. Open a conversation and retry.`);
    const firstQuestion = messages.find(m => m.role === '## You')?.text.split('\n')[0] || '';
    // Muse names a chat in the page title, for example "Chat" followed by
    // the agent's name. A tab that has not finished loading shows only "Muse".
    const pageTitle = provider === 'Muse' && doc.title && doc.title.trim() !== 'Muse' ? doc.title.trim().slice(0, 140) : '';
    const title = pageTitle || firstQuestion.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, ' ').slice(0, 140).trim() || doc.title || provider;
    const missingImages = provider === 'Perplexity' && includeMedia
      ? [...uploads.entries()].filter(([key]) => !media.has(key)).map(([, file]) => ({ name: file.name, target: asset(file.src, file.name, 'image') }))
      : [];
    const appendix = missingImages.length
      ? `## Images from this conversation\n\n${missingImages.map(file => `- ![${label(file.name)}](${file.target})`).join('\n')}\n`
      : '';
    return { title,
      siteName: provider, date: new Date().toISOString(), messages, messageCount: messages.length,
      savedMedia: [], remoteQueue, failedFetches, appendix };
  }
  function extract(doc, href, options) { return renderEntries(entries(doc, href), doc, href, options); }
  async function collectPerplexityReferences(doc, href, wait, check) {
    const button = name => [...doc.querySelectorAll('button[aria-expanded]')].find(node => new RegExp(`^${name}\\s*(?:\\d+)?$`).test(node.textContent?.replace(/\s+/g, ' ').trim() || ''));
    const expanded = node => node?.getAttribute('aria-expanded') === 'true';
    const sourcesButton = button('Sources');
    const originalSources = expanded(sourcesButton);
    const original = {};
    const result = { files: [] };
    const emitScroll = node => { try { node.dispatchEvent(new (doc.defaultView?.Event || Event)('scroll', { bubbles: true })); } catch { /* Native scroll event also fires. */ } };
    try {
      if (sourcesButton && !originalSources) { sourcesButton.click(); await wait(); check(); }
      original.Files = expanded(button('Files'));
      for (const name of ['Files']) {
        let trigger = button(name);
        if (!trigger) continue;
        const count = Number(trigger.textContent?.match(new RegExp(`${name}\\s*(\\d+)`))?.[1] || 0);
        if (!count) continue;
        if (!expanded(trigger)) { trigger.click(); await wait(); check(); trigger = button(name); }
        if (!trigger || !expanded(trigger)) throw new Error(`Perplexity could not open its ${name.toLowerCase()} references. No partial export was saved.`);
        const section = trigger.parentElement;
        const scroll = [...section.querySelectorAll('*')].filter(node => node.scrollHeight > node.clientHeight + 10 && /auto|scroll/.test(doc.defaultView?.getComputedStyle?.(node)?.overflowY || '')).sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))[0];
        const scrollPosition = scroll?.scrollTop;
        const collected = new Map();
        const capture = () => {
          for (const link of section.querySelectorAll('a[href]')) {
            let src;
            try { src = new URL(link.getAttribute('href'), href); } catch { continue; }
            if (!/^https?:$/.test(src.protocol)) continue;
            if (src.hostname !== 'ppl-ai-file-upload.s3.amazonaws.com' || !src.pathname.startsWith('/web/direct-files/attachments/') || !/\.(png|jpe?g|webp|gif|avif|heic|bmp|tiff?|svg)$/i.test(src.pathname)) continue;
            collected.set(`${src.origin}${src.pathname}`, { src: src.href, name: decodeURIComponent(src.pathname.split('/').pop() || 'image') });
          }
        };
        try {
          if (scroll) { scroll.scrollTop = 0; emitScroll(scroll); await wait(120); }
          let stable = 0, last = '';
          while (stable < 3) {
            check(); capture();
            const bottom = !scroll || scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 2;
            const signature = `${scroll?.scrollTop}:${scroll?.scrollHeight}:${collected.size}`;
            stable = bottom && signature === last ? stable + 1 : 0;
            last = signature;
            if (scroll && !bottom) { scroll.scrollTop += Math.max(80, scroll.clientHeight * 0.75); emitScroll(scroll); }
            await wait(120);
          }
          result.files = [...collected.values()];
        } finally { if (scroll) scroll.scrollTop = scrollPosition; }
        const current = button(name);
        if (!original[name] && expanded(current)) { current.click(); await wait(); check(); }
      }
      return result;
    } finally {
      for (const name of ['Files']) {
        const trigger = button(name);
        if (trigger && original[name] && !expanded(trigger)) trigger.click();
      }
      const currentSources = button('Sources');
      if (currentSources && !originalSources && expanded(currentSources)) currentSources.click();
    }
  }
  async function exportConversation(doc, href, options = {}) {
    const provider = siteName(href);
    if (!provider) throw new Error('This provider is not supported.');
    if (provider === 'Truthly') return exportTruthly(doc, href, options);
    if (provider === 'Z.ai') return exportZai(doc, href, options);
    const signal = options.signal;
    const progress = message => options.onProgress?.(message);
    const check = () => {
      if (signal?.aborted) throw Object.assign(new Error('Export cancelled.'), { name: 'AbortError' });
      if (doc.location?.href && doc.location.href !== href) throw new Error('The conversation changed during export. Retry on the intended chat.');
    };
    const wait = (delay = 250) => new Promise((resolve, reject) => {
      let timer;
      const deadline = Date.now() + delay;
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); doc.removeEventListener?.('__exportWake', wake); };
      // Background pulses rescue throttled timers, but must not shorten the
      // rendering interval when a pulse happens just after scrolling.
      const wake = () => { if (Date.now() < deadline) return; cleanup(); resolve(); };
      // A timer can fire a millisecond before Date.now() reaches the
      // deadline. It then waits out the rest instead of giving up, which
      // left the wait to the next pulse, or to none outside the extension.
      const onTimer = () => { const left = deadline - Date.now(); if (left > 0) timer = setTimeout(onTimer, left); else wake(); };
      const abort = () => { cleanup(); reject(Object.assign(new Error('Export cancelled.'), { name: 'AbortError' })); };
      timer = setTimeout(onTimer, delay);
      doc.addEventListener?.('__exportWake', wake);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
    check();
    // A Muse tab that was reloaded or restored in the background stays on
    // "Loading chat" until it is shown. Muse's own router refresh, run by
    // museBackground.js, finishes the load without navigating.
    if (provider === 'Muse' && !doc.querySelector('[aria-label="Chat messages"] [data-message-item]')) {
      progress('Waiting for Muse to finish loading the chat...');
      const started = Date.now();
      let refreshed = started;
      while (!doc.querySelector('[aria-label="Chat messages"] [data-message-item]') && Date.now() - started < 30000) {
        if (Date.now() - refreshed >= (refreshed === started ? 3000 : 10000)) {
          refreshed = Date.now();
          doc.dispatchEvent(new (doc.defaultView?.Event || Event)('__aiExporterMuseRefresh'));
        }
        await wait(500);
        check();
      }
    }
    // Perplexity loads a long thread's newest turns first and the older ones
    // as you scroll up. perplexityBackground.js asks its thread view for each
    // older part until the first turn is loaded. Before this, a long thread
    // silently lost its beginning.
    let perplexityParts = 0, perplexityEdge = null;
    if (provider === 'Perplexity') {
      const pages = name => {
        doc.dispatchEvent(new (doc.defaultView?.Event || Event)(name));
        const [state, count] = String(doc.documentElement?.getAttribute?.('data-ai-exporter-perplexity-pages') ?? '').split(' ');
        return { state: state || null, count: Number(count) || 0 };
      };
      let page = pages('__aiExporterPerplexityPages');
      const started = Date.now();
      let lastCount = page.count, lastGrowth = started, askedAt = 0, askedCount = -1;
      while (page.state === 'more' || page.state === 'loading') {
        // Ask once per part: asking again while a part loads restarts it.
        if (page.state === 'more' && (page.count !== askedCount || Date.now() - askedAt > 10000)) {
          perplexityParts++;
          progress(`Perplexity loads long threads in parts. Loading the turns before the ${page.count} loaded so far...`);
          askedAt = Date.now(); askedCount = page.count;
          page = pages('__aiExporterPerplexityLoadOlder');
        }
        await wait(500);
        check();
        page = pages('__aiExporterPerplexityPages');
        if (page.count !== lastCount) { lastCount = page.count; lastGrowth = Date.now(); }
        if ((page.state === 'more' || page.state === 'loading') && (Date.now() - lastGrowth > 30000 || Date.now() - started > 300000)) {
          throw new Error(`Perplexity stopped loading older turns after ${page.count}. No partial conversation was saved.`);
        }
      }
      if (page.state === 'error') throw new Error('Perplexity could not load the older turns of this thread. No partial conversation was saved.');
      if (page.state === null && options.requireBackgroundRendering) {
        throw new Error('Refresh this Perplexity chat once after updating the extension, so its older turns can be loaded. No partial conversation was saved.');
      }
      perplexityEdge = page.state;
    }
    const threadRoot = provider === 'Perplexity' ? perplexityRoot(doc) : null;
    const initial = entries(doc, href, { allowPlaceholders: true, root: threadRoot });
    const first = initial[0]?.node;
    if (!first) throw new Error(`No ${provider} messages have loaded. Open a conversation and retry.`);
    let scroll = first.parentElement;
    while (scroll && !(scroll.scrollHeight > scroll.clientHeight + 10 && /auto|scroll/.test(doc.defaultView?.getComputedStyle?.(scroll)?.overflowY || ''))) scroll = scroll.parentElement;
    scroll ||= doc.scrollingElement || doc.documentElement;
    const original = scroll.scrollTop, originalAtBottom = original + scroll.clientHeight >= scroll.scrollHeight - 2, captured = new Map();
    let expectedKeys = [], expectedKeySet = new Set();
    const scanEntries = () => entries(doc, href, { allowPlaceholders: true, root: threadRoot });
    // Muse mounts only a window of a long chat (about 110 messages). At the
    // top, the newest messages are not in the page at all, so the message list
    // cannot be read in one go. Instead each mounted window is joined onto the
    // list as the sweep moves down. Windows overlap because each scroll step is
    // shorter than the viewport, so a window that shares no message with the
    // list means part of the chat was skipped.
    let museGap = false, museWindows = 1, museStart = null;
    const mergeMuseWindow = keys => {
      const anchor = keys.findIndex(key => expectedKeySet.has(key));
      if (anchor < 0) { if (keys.length) museGap = true; return; }
      const before = keys.slice(0, anchor).filter(key => !expectedKeySet.has(key));
      expectedKeys.splice(expectedKeys.indexOf(keys[anchor]), 0, ...before);
      for (const key of before) expectedKeySet.add(key);
      for (let i = anchor + 1; i < keys.length; i++) {
        if (expectedKeySet.has(keys[i])) continue;
        expectedKeys.splice(expectedKeys.indexOf(keys[i - 1]) + 1, 0, keys[i]);
        expectedKeySet.add(keys[i]);
      }
    };
    const capture = () => {
      const current = scanEntries();
      const keys = current.map(item => item.key);
      if (provider === 'Muse' && expectedKeys.length) mergeMuseWindow(keys);
      else if (expectedKeys.length && (keys.length > expectedKeys.length || keys.some(key => !expectedKeySet.has(key)))) throw new Error(`${provider} changed the conversation while it was being exported. Retry after the chat is stable.`);
      for (const item of current) {
        const previous = captured.get(item.key);
        if (!previous || !item.surrogate) captured.set(item.key, { ...item, node: item.node.cloneNode(true) });
      }
      return current;
    };
    const dispatchScroll = () => {
      try { scroll.dispatchEvent(new (doc.defaultView?.Event || Event)('scroll', { bubbles: true })); } catch { /* Setting scrollTop also fires the native scroll event. */ }
    };
    const dispatch = name => doc.dispatchEvent(new (doc.defaultView?.Event || Event)(name));
    // museBackground.js reports which history is still unloaded: "older",
    // "newer", both, or "complete". Null means the helper is not running.
    const museHistory = () => provider === 'Muse' ? doc.documentElement?.getAttribute?.('data-ai-exporter-muse-history') ?? null : null;
    const museMore = side => (museHistory() || '').split(' ').includes(side);
    // A history page can take several seconds, so a long pause is allowed
    // before giving up. Without the helper only a pause can mark the end.
    const historyPatience = 60000;
    let progressAt = 0;
    const historyProgress = message => { if (Date.now() - progressAt < 5000) return; progressAt = Date.now(); progress(message); };
    const finish = async () => {
      const ordered = expectedKeys.map(key => captured.get(key));
      if (provider === 'Perplexity' && ordered.some((item, index) => item.role !== (index % 2 ? 'assistant' : 'user'))) throw new Error('Perplexity did not render complete question and answer pairs. No partial conversation was saved.');
      const references = provider === 'Perplexity' ? await collectPerplexityReferences(doc, href, wait, check) : {};
      check();
      const result = renderEntries(ordered, doc, href, { ...options, supplementalFiles: references.files });
      const across = museWindows > 1 ? `, across ${museWindows} history windows`
        : perplexityParts ? `, after loading ${perplexityParts} older part${perplexityParts === 1 ? '' : 's'} of the thread` : '';
      const unchecked = museStart === 'unknown' ? ' Whether Muse held older messages could not be checked.'
        : perplexityEdge === 'unknown' ? ' Whether Perplexity held older turns could not be checked.' : '';
      result.history = { status: 'page-verified', basis: `Captured all ${ordered.length} ${provider} message positions exposed by the conversation page${across}.${unchecked}` };
      return result;
    };
    // museBackground.js reads Muse's chat store: "start" when the oldest
    // message is loaded, "limit" when Muse stopped at its cap of about 900
    // messages, "more" while older pages remain. Null means no helper, and a
    // helper from before this check counts as "unknown".
    const museEdge = () => {
      dispatch('__aiExporterMuseEdge');
      const root = doc.documentElement;
      return root?.getAttribute?.('data-ai-exporter-muse-edge')
        ?? (root?.hasAttribute?.('data-ai-exporter-muse-rendered-rows') ? 'unknown' : null);
    };
    const museOlderWindow = async read => {
      const fail = () => new Error(`Muse stopped loading older messages after ${read.size}, and would not load the part of the chat before them. No partial conversation was saved.`);
      progress(`Muse keeps about 900 messages loaded at once. Loading the part before the ${read.size} read so far...`);
      dispatch('__aiExporterMuseOlderWindow');
      const started = Date.now();
      for (;;) {
        const state = doc.documentElement?.getAttribute?.('data-ai-exporter-muse-jump');
        if (state === 'done') break;
        if (state !== 'pending' || Date.now() - started > historyPatience) throw fail();
        await wait(); check();
      }
      // The new window replaces the messages already read.
      while (!scanEntries().some(item => !read.has(item.key))) {
        if (Date.now() - started > historyPatience) throw fail();
        await wait(); check();
      }
      museWindows++;
    };
    try {
      // Capture the mounted tail before navigation. Perplexity replaces rows
      // outside the viewport with placeholders, including rows already seen.
      capture();
      if (provider === 'Muse') {
        dispatch('__aiExporterMuseStart');
        if (doc.documentElement?.getAttribute?.('data-ai-exporter-muse-rendered-rows') == null && options.requireBackgroundRendering) {
          throw new Error('Refresh this Muse chat once after updating the extension. The background rendering helper must load before the chat. No partial conversation was saved.');
        }
      }
      if (threadRoot) {
        threadRoot.setAttribute('data-ai-exporter-perplexity-root', '');
        dispatch('__aiExporterPerplexityStart');
        const tracked = threadRoot.getAttribute('data-ai-exporter-rendered-rows');
        if (tracked === null && options.requireBackgroundRendering && captured.size < threadRoot.children.length) {
          throw new Error('Refresh this Perplexity chat once after updating the extension. The background rendering helper must load before the chat. No partial conversation was saved.');
        }
        if (Number(tracked) > 0) {
          expectedKeys = [...threadRoot.children].map((_, index) => index);
          expectedKeySet = new Set(expectedKeys);
          progress(`Rendering all ${expectedKeys.length} Perplexity message positions without scrolling or activating the tab...`);
          for (let sample = 0; sample < 40; sample++) {
            check();
            if (threadRoot.children.length !== expectedKeys.length) throw new Error('Perplexity changed its message positions during export. No partial conversation was saved.');
            capture();
            if (expectedKeys.every(key => captured.has(key))) {
              progress(`Verified ${captured.size}/${expectedKeys.length} Perplexity message positions.`);
              return await finish();
            }
            await wait();
          }
          throw new Error(`Perplexity rendered ${captured.size} of ${expectedKeys.length} message positions with the background helper. No partial conversation was saved.`);
        }
      }
      // Muse uses a column-reverse feed, where zero is the bottom and the top
      // has a negative scrollTop. Perplexity uses the conventional direction.
      scroll.scrollTop = -scroll.scrollHeight;
      const reverse = scroll.scrollTop < -2;
      if (!reverse) scroll.scrollTop = 0;
      dispatchScroll();
      // Muse loads older history in pages while the top is in view. With the
      // helper, keep going until it reports nothing older remains.
      const settle = provider === 'Muse' && museHistory() === null ? 12 : 4;
      // At Muse's limit of about 900 messages, the part read so far is kept
      // and the window before it is read the same way, back to the start. A
      // new window ends with some of the oldest messages already read, which
      // is where the two are joined.
      let later = [];
      for (;;) {
        let stable = 0, last = '', changedAt = Date.now();
        while (stable < settle || museMore('older')) {
          check(); await wait(); check();
          scroll.scrollTop = reverse ? -scroll.scrollHeight : 0;
          dispatchScroll();
          const current = scanEntries();
          const signature = `${scroll.scrollHeight}:${current.length}:${current[0]?.key}:${scroll.scrollTop}`;
          stable = signature === last ? stable + 1 : 0;
          last = signature;
          if (!stable) changedAt = Date.now();
          if (museMore('older')) {
            if (Date.now() - changedAt > historyPatience) throw new Error('Muse stopped loading older messages before reaching the start of the chat. No partial conversation was saved.');
            historyProgress(`Loading older Muse messages: ${current.length} mounted so far...`);
          }
        }
        if (provider === 'Perplexity' && threadRoot) expectedKeys = [...threadRoot.children].map((_, index) => index);
        else expectedKeys = scanEntries().map(item => item.key);
        expectedKeySet = new Set(expectedKeys);
        if (!expectedKeys.length) throw new Error(`No ${provider} messages were found at the start of the chat.`);
        if (provider === 'Perplexity') progress(`Perplexity thread exposes ${expectedKeys.length} message positions. Initial capture: ${captured.size}; mounted near start: ${scanEntries().length}; scroll position: ${Math.round(scroll.scrollTop)}px; viewport/content: ${Math.round(scroll.clientHeight)}/${Math.round(scroll.scrollHeight)}px.`);
        const joint = later[0];
        // Accessibility surrogates can omit attachment and formatting details,
        // even in text-only mode. Walk the feed twice before accepting them.
        const passes = 2;
        for (let pass = 0; pass < passes; pass++) {
          scroll.scrollTop = reverse ? -scroll.scrollHeight : 0;
          dispatchScroll();
          await wait();
          let bottomStable = 0, lastState = '', content = '', changedAt = Date.now(), nudgedAt = 0;
          while (bottomStable < 4) {
            check(); capture();
            const atEnd = reverse ? scroll.scrollTop >= -2 : scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 2;
            // After a jump to the top Muse unloads the newest messages and loads
            // them back in pages near the bottom. The end is not the end yet.
            const newer = museMore('newer');
            // A new history window is read only as far as the messages already read.
            const joined = joint !== undefined && expectedKeySet.has(joint);
            const bottom = joined || (atEnd && !newer);
            const signature = `${scroll.scrollTop}:${scroll.scrollHeight}:${captured.size}`;
            bottomStable = bottom && signature === lastState ? bottomStable + 1 : 0;
            lastState = signature;
            const loaded = `${scroll.scrollHeight}:${captured.size}:${expectedKeys.length}`;
            if (loaded !== content) { content = loaded; changedAt = Date.now(); }
            else if (atEnd && newer && !joined) {
              if (Date.now() - changedAt > historyPatience) throw new Error('Muse stopped loading newer messages before reaching the end of the chat. No partial conversation was saved.');
              historyProgress(`Loading newer Muse messages: ${captured.size} captured so far...`);
              // Muse loads the next newer page only after its sentinel has left
              // the view and come back, the way a reader scrolls.
              if (Date.now() - Math.max(changedAt, nudgedAt) > 3000) {
                nudgedAt = Date.now();
                scroll.scrollTop -= scroll.clientHeight;
                dispatchScroll();
                await wait();
                continue;
              }
            }
            if (!bottom) {
              const step = Math.max(120, scroll.clientHeight * 0.55);
              scroll.scrollTop += step;
              dispatchScroll();
            }
            await wait();
          }
          if (expectedKeys.every(key => captured.has(key) && (provider !== 'Muse' || !captured.get(key).surrogate))) break;
        }
        if (provider !== 'Muse') break;
        if (later.length) {
          const at = expectedKeys.indexOf(joint);
          if (at < 0 || expectedKeys.slice(at).some((key, i) => i < later.length && key !== later[i])) {
            throw new Error('Muse skipped part of the conversation between two history windows. No partial conversation was saved.');
          }
          later = expectedKeys.slice(0, at).concat(later);
        } else later = expectedKeys;
        museStart = museEdge();
        if (museStart !== 'limit') break;
        await museOlderWindow(new Set(later));
      }
      if (provider === 'Muse') {
        expectedKeys = later;
        expectedKeySet = new Set(later);
      }
      if (provider === 'Perplexity' && threadRoot && captured.size < expectedKeys.length) {
        progress(`Perplexity sweep captured ${captured.size}/${expectedKeys.length}. Visiting unloaded positions individually...`);
        for (const alignment of ['start', 'center', 'end']) {
          for (const key of expectedKeys) {
            check();
            if (captured.has(key)) continue;
            const row = threadRoot.children[key];
            if (!row) throw new Error('Perplexity changed its message positions during export. No partial conversation was saved.');
            try { row.scrollIntoView?.({ block: alignment, inline: 'nearest', behavior: 'instant' }); }
            catch { /* The geometry-based scroll below remains available. */ }
            dispatchScroll();
            // Virtual rows mount asynchronously. Keep the target in view while
            // waiting, rather than moving away after a single 250ms sample.
            for (let sample = 0; sample < 8 && !captured.has(key); sample++) {
              await wait();
              check();
              capture();
              if (captured.has(key)) break;
              const rect = row.getBoundingClientRect();
              const viewport = scroll.getBoundingClientRect();
              const height = rect.height || 0;
              const inset = alignment === 'start' ? Math.min(40, scroll.clientHeight / 4)
                : alignment === 'end' ? scroll.clientHeight - height
                  : (scroll.clientHeight - height) / 2;
              const delta = rect.top - viewport.top - inset;
              if (Math.abs(delta) > 2) {
                scroll.scrollTop += delta;
                dispatchScroll();
              }
            }
          }
          if (expectedKeys.every(key => captured.has(key))) break;
        }
        progress(`Perplexity targeted scan captured ${captured.size}/${expectedKeys.length} message positions.`);
      }
      if (museGap) throw new Error('Muse skipped part of the conversation while scrolling. No partial conversation was saved.');
      const missing = expectedKeys.filter(key => !captured.has(key));
      if (missing.length) throw new Error(`${provider} did not render ${missing.length} of ${expectedKeys.length} messages (scroll viewport ${Math.round(scroll.clientHeight)}px, content ${Math.round(scroll.scrollHeight)}px, position ${Math.round(scroll.scrollTop)}px). No partial conversation was saved.`);
      if (provider === 'Muse') {
        const surrogate = expectedKeys.filter(key => captured.get(key).surrogate);
        if (surrogate.length) throw new Error(`Muse did not fully render ${surrogate.length} message(s). No partial conversation was saved.`);
      }
      return await finish();
    } finally {
      if (provider === 'Muse') dispatch('__aiExporterMuseStop');
      if (threadRoot) {
        dispatch('__aiExporterPerplexityStop');
        threadRoot.removeAttribute('data-ai-exporter-perplexity-root');
      }
      scroll.scrollTop = provider === 'Perplexity' && originalAtBottom ? scroll.scrollHeight : original;
    }
  }
  function claudeChain(data) {
    const rows = data.chat_messages;
    if (!data.current_leaf_message_uuid || !rows.some(m => "parent_message_uuid" in m)) return rows;
    const byId = new Map(rows.map(m => [m.uuid, m]));
    const path = [], seen = new Set();
    let id = data.current_leaf_message_uuid;
    // Claude's first message points to a synthetic root, not another row.
    const roots = new Set(["00000000-0000-4000-8000-000000000000", "00000000-0000-0000-0000-000000000000"]);
    while (id && !roots.has(id)) {
      if (seen.has(id) || !byId.has(id)) throw new Error("Claude returned a broken conversation chain. No partial export saved.");
      seen.add(id);
      const row = byId.get(id);
      path.push(row);
      id = row.parent_message_uuid;
    }
    return path.reverse();
  }

  async function geminiHistory(doc, wait, check, progress, includeMedia = true) {
    const url = doc.URL;
    const findScroller = () => doc.querySelector("infinite-scroller.chat-history");
    let sc = findScroller();
    for (let attempt = 0; !sc && attempt < 20; attempt++) {
      await wait(250);
      check();
      if (doc.URL !== url) throw new Error("Gemini conversation changed during export.");
      sc = findScroller();
    }
    if (!sc) throw new Error("Gemini chat history is not ready. Open the conversation and retry.");
    const read = () => Array.from(sc.querySelectorAll("user-query, model-response"));
    const loading = () => sc.matches('[aria-busy="true"]') ||
      Array.from(sc.querySelectorAll('[aria-busy="true"], [role="progressbar"], mat-spinner')).some(el =>
        !el.closest("[hidden]") && (!el.checkVisibility || el.checkVisibility({ visibilityProperty: true, opacityProperty: true })));
    // Angular can recreate the same rows while prepending history. Check
    // replacements in position, never deduplicate turns by their text.
    function sameTurn(before, after) {
      if (before === after) return true;
      if (before.tagName !== after.tagName) return false;
      const text = before.textContent.trim();
      return text ? text === after.textContent.trim() : before.isEqualNode(after);
    }
    let rows = read();
    const start = Date.now();
    let lastGrowth = start;
    let quiet = 0;
    let nextReport = start;
    let unstable = 0;
    const visited = new WeakSet();
    // Only visit turns with an unresolved image. Most chats need no second
    // scroll pass. Never click a card or move the browser window.
    async function loadPictures() {
      const unresolved = row => {
        const missing = Array.from(row.querySelectorAll('img[loading="lazy"], generated-image img, user-uploaded-image img, .image-container img'))
          .find(img => !imageSources(img, url, true).url);
        return missing || Array.from(row.querySelectorAll('generated-image, user-uploaded-image'))
          .find(tile => !tile.querySelector('img, canvas'));
      };
      const until = Date.now() + 20000;
      for (const row of rows) {
        if (visited.has(row) || Date.now() >= until) continue;
        const tile = unresolved(row);
        if (!tile) continue;
        check();
        visited.add(row);
        progress("Loading a lazy Gemini image...");
        sc.scrollTop += tile.getBoundingClientRect().top - sc.getBoundingClientRect().top - sc.clientHeight / 3;
        for (let round = 0; round < 8 && unresolved(row); round++) {
          await wait(200);
          check();
          if (doc.URL !== url || !doc.contains(sc)) throw new Error("Gemini conversation changed during export.");
        }
      }
    }
    while (Date.now() - lastGrowth < 90000) {
      check();
      if (sc.scrollTop <= 1) {
        sc.scrollTop = Math.min(350, Math.ceil(sc.clientHeight / 2));
        await wait(80);
        check();
      }
      sc.scrollTop = 0;
      sc.dispatchEvent(new doc.defaultView.Event("scroll", { bubbles: true }));
      const until = Date.now() + [2000, 4000, 7000, 12000][quiet];
      let changed = false;
      do {
        await wait(300);
        check();
        if (doc.URL !== url || !doc.contains(sc)) throw new Error("Gemini conversation changed during export.");
        const now = read();
        if (Date.now() >= nextReport) {
          progress("Checking Gemini history: " + now.length + " messages, " + Math.round((Date.now() - start)/1000) + "s");
          nextReport = Date.now() + 2000;
        }
        // A prepend must preserve the previous chain, including repeated prompts.
        if (now.length < rows.length || rows.some((row, i) => !sameTurn(row, now[now.length - rows.length + i]))) {
          // A render may briefly detach rows. Never accept a persistent gap.
          if (++unstable < 6) continue;
          throw new Error("Gemini replaced or unloaded messages. No partial export saved. Retry with the chat visible.");
        }
        unstable = 0;
        const grew = now.length > rows.length;
        rows = now;
        if (grew) {
          lastGrowth = Date.now();
          changed = true;
          quiet = 0;
          break;
        }
      } while (Date.now() < until);
      if (changed) continue;
      if (unstable || sc.scrollTop > 1 || loading()) {
        quiet = 0;
        continue;
      }
      if (++quiet === 4) {
        if (includeMedia) await loadPictures();
        const finalRows = read();
        if (finalRows.length !== rows.length || rows.some((row, i) => !sameTurn(row, finalRows[i]))) {
          quiet = 0;
          continue;
        }
        rows = finalRows;
        if (!rows[0]?.matches("user-query")) throw new Error("Gemini did not load the opening prompt.");
        progress("Gemini stopped adding older messages. Check the first prompt in the export.");
        return rows;
      }
    }
    throw new Error("Gemini history did not settle. No partial export saved. Retry with the chat visible.");
  }
  return { names: ['Muse', 'Perplexity', 'Truthly', 'Z.ai'], siteName, extract, exportConversation, serveTruthly, geminiHistory, claudeChain, imageSources };
})();
