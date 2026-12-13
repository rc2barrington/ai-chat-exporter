import { readFileSync } from "node:fs";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { buildConsoleCode } from "../src/parsers/browserScript.js";

const source = readFileSync(new URL("../chrome-extension/browserAdapters.js", import.meta.url), "utf8");
const context = { URL, setTimeout, clearTimeout };
vm.runInNewContext(source, context);
vm.runInNewContext(readFileSync(new URL("../chrome-extension/extraBrowserAdapters.js", import.meta.url), "utf8"), context);
const adapters = context.AIChatExporterBrowserAdapters;
const documentFor = html => parseHTML(`<html><body>${html}</body></html>`).document;
const turn = (question, answer) => `<div jsname="RH7zg"><span jsname="eFVkfb">${question}</span><div data-container-id="main-col">${answer}</div><div data-container-id="rhs-col">Duplicated snippet</div></div>`;

describe("browser conversation history", () => {
  it.each([null, "00000000-0000-0000-0000-000000000000", "00000000-0000-4000-8000-000000000000"])(
    "follows Claude's selected branch back to root %s, excluding abandoned replies", root => {
      const data = { current_leaf_message_uuid: "b", chat_messages: [
        { uuid: "a", parent_message_uuid: root },
        { uuid: "other", parent_message_uuid: "a" },
        { uuid: "b", parent_message_uuid: "a" }
      ] };
      expect(context.AIChatExporterExtraAdapters.claudeChain(data).map(m => m.uuid)).toEqual(["a", "b"]);
      data.chat_messages.pop();
      expect(() => context.AIChatExporterExtraAdapters.claudeChain(data)).toThrow(/broken/);
    }
  );

  it("does not mistake a missing Claude parent or a loop for the beginning", () => {
    const data = { current_leaf_message_uuid: "b", chat_messages: [
      { uuid: "a", parent_message_uuid: null },
      { uuid: "b", parent_message_uuid: "00000000-0000-4000-8000-000000000001" }
    ] };
    expect(() => context.AIChatExporterExtraAdapters.claudeChain(data)).toThrow(/broken/);
    data.chat_messages[0].parent_message_uuid = "b";
    data.chat_messages[1].parent_message_uuid = "a";
    expect(() => context.AIChatExporterExtraAdapters.claudeChain(data)).toThrow(/broken/);
  });

  it("retries delayed Gemini batches and preserves identical turns", async () => {
    vi.useFakeTimers();
    context.Date = Date;
    try {
      const pair = "<user-query>yes</user-query><model-response>ok</model-response>";
      const doc = documentFor('<infinite-scroller class="chat-history">' + pair.repeat(40) + '</infinite-scroller>');
      const sc = doc.querySelector("infinite-scroller");
      let triggers = 0;
      sc.addEventListener("scroll", () => {
        if (++triggers === 3) sc.insertAdjacentHTML("afterbegin", pair.repeat(40));
      });
      const wait = ms => vi.advanceTimersByTimeAsync(ms);
      setTimeout(() => sc.insertAdjacentHTML("afterbegin", "<user-query>first</user-query><model-response>start</model-response>"), 23000);
      const rows = await context.AIChatExporterExtraAdapters.geminiHistory(doc, wait, () => {}, () => {});
      expect(rows.length).toBe(162);
      expect(rows[0].textContent).toBe("first");
    } finally { delete context.Date; vi.useRealTimers(); }
  });

  it("rejects a Gemini window with a missing middle turn", async () => {
    const doc = documentFor('<infinite-scroller class="chat-history"><user-query>a</user-query><model-response>b</model-response><user-query>c</user-query></infinite-scroller>');
    await expect(context.AIChatExporterExtraAdapters.geminiHistory(doc, async () => doc.querySelector("model-response")?.remove(), () => {}, () => {})).rejects.toThrow(/unloaded/);
  });

  it("loads a Gemini picture whose URL only appears when the tile is scrolled into view", async () => {
    const doc = documentFor('<infinite-scroller class="chat-history"><user-query>First</user-query><model-response><generated-image></generated-image></model-response></infinite-scroller>');
    const sc = doc.querySelector("infinite-scroller");
    const tile = doc.querySelector("generated-image");
    Object.defineProperty(sc, "clientHeight", { value: 600 });
    sc.scrollTop = 0;
    sc.getBoundingClientRect = () => ({ top: 0 });
    tile.getBoundingClientRect = () => ({ top: 1900 });
    let now = 0;
    context.Date = { now: () => now };
    try {
      const rows = await context.AIChatExporterExtraAdapters.geminiHistory(doc, async ms => {
        now += ms;
        if (sc.scrollTop > 1000) tile.innerHTML = '<img src="https://example.test/lazy.png">';
      }, () => {}, () => {});
      expect(rows[1].querySelector("img").getAttribute("src")).toBe("https://example.test/lazy.png");
    } finally { delete context.Date; }
  });

  it("waits for Gemini to mount, accepts an equivalent redraw, and ignores hidden spinners", async () => {
    vi.useFakeTimers();
    context.Date = Date;
    try {
      const doc = documentFor("");
      const pair = "<user-query>again</user-query><model-response>ok</model-response>";
      const start = Date.now();
      setTimeout(() => {
        doc.body.innerHTML = '<infinite-scroller class="chat-history">' + pair + '</infinite-scroller>';
      }, 500);
      setTimeout(() => { doc.querySelector("infinite-scroller").innerHTML = ""; }, 1000);
      setTimeout(() => {
        doc.querySelector("infinite-scroller").innerHTML = '<mat-spinner hidden></mat-spinner>' + pair.repeat(2);
      }, 1500);
      setTimeout(() => {
        const sc = doc.querySelector("infinite-scroller");
        sc.replaceChildren(...Array.from(sc.children, child => child.cloneNode(true)));
      }, 5000);
      const rows = await context.AIChatExporterExtraAdapters.geminiHistory(doc, ms => vi.advanceTimersByTimeAsync(ms), () => {}, () => {});
      expect(rows).toHaveLength(4);
      expect(rows.every(row => doc.contains(row))).toBe(true);
      expect(Date.now() - start).toBeLessThan(30000);
    } finally { delete context.Date; vi.useRealTimers(); }
  });

  it("keeps loading while Gemini is busy and still adding history after three minutes", async () => {
    vi.useFakeTimers();
    context.Date = Date;
    try {
      const pair = "<user-query>same</user-query><model-response>reply</model-response>";
      const doc = documentFor('<infinite-scroller class="chat-history" aria-busy="true">' + pair + '</infinite-scroller>');
      const sc = doc.querySelector("infinite-scroller");
      for (let batch = 1; batch <= 4; batch++) {
        setTimeout(() => {
          sc.insertAdjacentHTML("afterbegin", pair.repeat(5));
          if (batch === 4) sc.removeAttribute("aria-busy");
        }, batch * 50000);
      }
      const rows = await context.AIChatExporterExtraAdapters.geminiHistory(doc, ms => vi.advanceTimersByTimeAsync(ms), () => {}, () => {});
      expect(rows).toHaveLength(42);
    } finally { delete context.Date; vi.useRealTimers(); }
  });
});

describe("Google Search adapters", () => {
  it("exports AI Overviews, not the ordinary search results around them", () => {
    const doc = documentFor('<h1>Search</h1><div id="m-x-content"><div jsname="KFl8ub"><p>Blue light scatters.</p><a href="https://science.nasa.gov/">NASA</a><button>Copy</button><script>SECRET STATE</script></div></div><div>Ordinary result</div>');
    const result = adapters.extractGoogle(doc, "https://www.google.com/search?q=sky");
    expect(result.siteName).toBe("Google AI Overview");
    expect(result.messages.map(m => m.role)).toEqual(["## You", "## Google AI Overview"]);
    expect(result.messages[1].text).toContain("[NASA](<https://science.nasa.gov/>)");
    expect(result.messages[1].text).not.toMatch(/Copy|SECRET|Ordinary/);
    expect(result.remoteQueue).toEqual([]);
  });
  it("preserves the first question, follow-ups, repeated text, and citations in order", () => {
    const doc = documentFor(turn("First question", '<p>Same answer</p><a href="https://www.google.com/url?q=https%3A%2F%2Fexample.com%2Fsource">Source</a>') + turn("Follow-up", "Same answer"));
    const result = adapters.extractGoogle(doc, "https://www.google.com/search?udm=50&q=Follow-up");
    expect(result.messages.map(m => m.text)).toEqual(["First question", "Same answer\n\n[Source](<https://example.com/source>)", "Follow-up", "Same answer"]);
  });
  // A chat reopened from history puts every earlier turn inside one RH7zg
  // block, each in its own CS7uPe box, on desktop and on mobile alike. Desktop
  // nests a y5v2y copy of the question inside eFVkfb and KFl8ub inside
  // main-col. A turn asked after reopening gets its own RH7zg block again.
  // (Measured on google.com, October 2026.)
  describe("chats reopened from history", () => {
    const box = (question, answer, desktop) => `<div jsname="CS7uPe" data-complete="true">` +
      (desktop ? `<div jsname="eFVkfb"><span jsname="y5v2y">${question}</span></div>` : `<span role="heading"><span jsname="y5v2y">${question}</span></span>`) +
      `<div data-container-id="main-col"><div jsname="KFl8ub">${answer}</div></div>` +
      (desktop ? `<div data-container-id="rhs-col"><span jsname="y5v2y">Sidebar question</span><div jsname="KFl8ub">Sidebar snippet</div></div>` : "") + "</div>";
    const reopened = (count, desktop) => `<div jsname="RH7zg">${Array.from({ length: count }, (_, i) => box(`Question ${i + 1}`, `<p>Answer ${i + 1}</p>`, desktop)).join("")}</div>`;
    const texts = result => result.messages.map(m => m.text);
    const expected = count => Array.from({ length: count }, (_, i) => [`Question ${i + 1}`, `Answer ${i + 1}`]).flat();

    it("exports every turn of a reopened mobile chat, not only the first", () => {
      const result = adapters.extractGoogle(documentFor(reopened(60)), "https://www.google.com/search?q=Question+1&udm=50", { includeMedia: false });
      expect(result.messageCount).toBe(120);
      expect(texts(result)).toEqual(expected(60));
      expect(result.title).toBe("Question 1");
    });
    it("reads each desktop turn once and leaves out the sidebar", () => {
      const result = adapters.extractGoogle(documentFor(reopened(3, true)), "https://www.google.com/search?udm=50", { includeMedia: false });
      expect(texts(result)).toEqual(expected(3));
      expect(texts(result).join(" ")).not.toMatch(/Sidebar/);
    });
    it("keeps the reopened turns and a turn asked afterwards in order", () => {
      const html = reopened(2) + turn("Question 3", "<p>Answer 3</p>");
      expect(texts(adapters.extractGoogle(documentFor(html), "https://www.google.com/search?udm=50", { includeMedia: false }))).toEqual(expected(3));
    });
    it("refuses an answer with no question instead of dropping it", () => {
      const html = `<div jsname="RH7zg"><div data-container-id="main-col"><p>Orphan answer</p></div></div>` + reopened(1);
      expect(() => adapters.extractGoogle(documentFor(html), "https://www.google.com/search?udm=50")).toThrow(/incomplete/);
    });
  });
  // The text cleanup used to rescan each run of spaces or line breaks from
  // every position in it: 20,000 empty lines took Safari's JavaScript engine
  // 2.7 s and 80,000 took 28 s, longer than an iPhone Shortcut may run.
  it("cleans up long runs of spaces and empty lines quickly, with the same result", () => {
    const spaces = " ".repeat(50_000);
    const doc = documentFor(turn("Question", `<p>Before${spaces}middle</p>${"<div></div>".repeat(50_000)}<p>After</p><p>.</p>`));
    const start = performance.now();
    const result = adapters.extractGoogle(doc, "https://www.google.com/search?udm=50", { includeMedia: false });
    expect(performance.now() - start).toBeLessThan(1500);
    expect(result.messages[1].text).toBe(`Before${spaces}middle\n\nAfter.`);
  });
  // Google's mobile page (iPhone Safari) puts the question in a y5v2y
  // heading instead of eFVkfb.
  it("reads AI Mode on Google's mobile page, with clean image labels and bold text", () => {
    const mobileTurn = (question, answer) => `<div jsname="RH7zg"><span role="heading" aria-level="2"><span jsname="y5v2y">${question}</span></span><div data-container-id="main-col">${answer}</div></div>`;
    const doc = documentFor(mobileTurn("how do heat pumps work", '<img src="https://example.com/pump.png" alt="<b>Heat Pump</b> diagram"><p><strong>Most stop</strong><strong>.</strong> Below -13°F.</p>') + mobileTurn("follow up", "<p>Answer two</p>"));
    const result = adapters.extractGoogle(doc, "https://www.google.com/search?q=how+do+heat+pumps+work&udm=50", { includeMedia: false });
    expect(result.messages.map(m => m.role)).toEqual(["## You", "## Google AI Mode", "## You", "## Google AI Mode"]);
    expect(result.messages[0].text).toBe("how do heat pumps work");
    expect(result.messages[1].text).toContain("![Heat Pump diagram](https://example.com/pump.png)");
    expect(result.messages[1].text).toContain("**Most stop.** Below -13°F.");
    expect(result.messages[2].text).toBe("follow up");
  });
  // Mobile AI Overviews start collapsed: the rest of the answer is aria-hidden
  // until "Show more" is pressed, and source cards follow inside the answer.
  it("expands a collapsed AI Overview and leaves out the mobile source cards", async () => {
    vi.useFakeTimers();
    try {
      const doc = documentFor('<div id="m-x-content"><div data-container-id="main-col"><p><span role="button"><u>The sky</u></span> is blue because of <strong>Rayleigh scattering</strong>.</p>' +
        '<div id="rest" aria-hidden="true"><ul><li><strong>Short waves:</strong> blue scatters most</li></ul>.<div role="button" aria-label="Feedback">Good response</div></div>' +
        '<div role="list"><div role="listitem"><a href="https://www.google.com/goto?url=x">NASA Space Place</a><img src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=="></div></div>' +
        '</div></div><div role="button" aria-expanded="false" aria-controls="m-x-content"><span>Show more</span></div>');
      doc.querySelector('[aria-controls="m-x-content"]').addEventListener('click', () => doc.querySelector('#rest').removeAttribute('aria-hidden'));
      const pending = adapters.exportGoogle(doc, "https://www.google.com/search?q=why+is+the+sky+blue", { includeMedia: false });
      await vi.runAllTimersAsync();
      const text = (await pending).messages[1].text;
      expect(text).toContain("The sky is blue because of **Rayleigh scattering**.");
      expect(text).toContain("- **Short waves:** blue scatters most.");
      expect(text).not.toMatch(/NASA Space Place|data:image|Show more|Good response/);
    } finally { vi.useRealTimers(); }
  });
  it("does not pass ordinary results or incomplete AI Mode turns off as complete exports", () => {
    expect(() => adapters.extractGoogle(documentFor("Just search results"), "https://www.google.com/search?q=test")).toThrow(/No AI Overview/);
    expect(() => adapters.extractGoogle(documentFor('<div jsname="RH7zg"><span jsname="eFVkfb">Question</span></div>'), "https://www.google.com/search?udm=50")).toThrow(/incomplete/);
    expect(adapters.isGoogleSearch("https://evil.test/?url=google.com/search")).toBe(false);
  });
  it("excludes live Google's feedback block and hidden legal boilerplate", () => {
    const doc = documentFor(turn("Question", '<p>Actual answer</p><div data-xid="Gd7Hsc">Send feedback<div>Privacy policy</div></div><div style="display: none">Legal request</div>'));
    expect(adapters.extractGoogle(doc, "https://www.google.com/search?udm=50").messages[1].text).toBe("Actual answer");
  });
  it("preserves Markdown tables and code containing backtick fences", () => {
    const doc = documentFor(turn("Formatting", '<table><tr><th>Item</th><th>Value</th></tr><tr><td>A</td><td>1</td></tr></table><pre>```example```</pre>'));
    const text = adapters.extractGoogle(doc, "https://www.google.com/search?udm=50").messages[1].text;
    expect(text).toContain("| Item | Value |\n| --- | --- |\n| A | 1 |");
    expect(text).toContain("````\n```example```\n````");
  });
  it("deduplicates image files without deleting repeated image references", () => {
    const doc = documentFor(turn("Images", '<img src="https://example.com/photo.jpg" alt="Photo"><img src="https://example.com/photo.jpg" alt="Photo">'));
    const result = adapters.extractGoogle(doc, "https://www.google.com/search?udm=50");
    expect(result.remoteQueue).toHaveLength(1);
    expect(result.messages[1].text.match(/media\/google-image-1.jpg/g)).toHaveLength(2);
    const withoutMedia = adapters.extractGoogle(doc, "https://www.google.com/search?udm=50", { includeMedia: false });
    expect(withoutMedia.remoteQueue).toEqual([]);
    expect(withoutMedia.messages[1].text).toContain("https://example.com/photo.jpg");
  });
  it("names inline data: pictures instead of pasting them when media files are not saved", () => {
    const inline = `data:image/jpeg;base64,${"A".repeat(400000)}`;
    const doc = documentFor(turn("Images", `<p>Diagram below.</p><img src="${inline}" alt="Heat pump diagram">`));
    const withoutMedia = adapters.extractGoogle(doc, "https://www.google.com/search?udm=50", { includeMedia: false }).messages[1].text;
    expect(withoutMedia).toBe("Diagram below.\n\n[Image: Heat pump diagram]");
    const withMedia = adapters.extractGoogle(doc, "https://www.google.com/search?udm=50");
    expect(withMedia.remoteQueue[0]).toMatchObject({ url: inline, filename: "google-image-1.jpeg" });
  });
  it("captures overview viewer images with original source attribution and a rendered fallback", () => {
    const doc = documentFor('<div id="m-x-content"><div jsname="KFl8ub"><div role="button" data-im=""><img alt="Museum photo" src="https://www.gstatic.com/thumb.jpg"></div></div></div>');
    doc.querySelector("[data-im]").setAttribute("data-im", JSON.stringify([0, "id", [], ["https://museum.test/original.jpg"], { "2003": [null, null, "https://museum.test/article"] }]));
    const result = adapters.extractGoogle(doc, "https://www.google.com/search?q=museum");
    expect(result.remoteQueue[0]).toMatchObject({ url: "https://museum.test/original.jpg", fallbackUrl: "https://www.gstatic.com/thumb.jpg" });
    expect(result.messages[1].text).toContain("[Image source](<https://museum.test/article>)");
  });
  it("cancels a background scan promptly and restores the scroll position", async () => {
    vi.useFakeTimers();
    try {
      const doc = documentFor(turn("Question", "Answer"));
      doc.documentElement.scrollTop = 142;
      const controller = new AbortController();
      const pending = adapters.exportGoogle(doc, "https://www.google.com/search?udm=50", { signal: controller.signal });
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(doc.documentElement.scrollTop).toBe(142);
    } finally { vi.useRealTimers(); }
  });
});

describe("image provenance and console parity", () => {
  it.each(["AI-generated image", "Generated image", "Image generated by Gemini", "Generated by Gemini"])("does not treat Gemini's generic alt label %s as provenance", alt => {
    const doc = documentFor(`<a href="https://museum.test/photo"><img alt="${alt}" src="https://museum.test/photo.jpg"></a>`);
    expect(adapters.imageLabel(doc.querySelector("img"), true)).toBe("Image");
    expect(doc.querySelector("a").getAttribute("href")).toBe("https://museum.test/photo");
  });
  it("preserves descriptive image labels", () => {
    expect(adapters.imageLabel(documentFor('<img alt="Saturn photographed by Cassini">').querySelector("img"), true)).toBe("Saturn photographed by Cassini");
  });
  it("embeds the shared adapter and produces syntactically valid console scripts", () => {
    for (const repliesOnlyText of [false, true]) {
      const script = buildConsoleCode({ repliesOnlyText });
      expect(() => new vm.Script(script)).not.toThrow();
      expect(script).toContain(source);
      expect(script).not.toContain("media-fetch-errors.tsv");
      expect(script).toContain("else if (JSZip && savedMedia.length > 0)");
    }
  });
});
