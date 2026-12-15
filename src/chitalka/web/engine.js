"use strict";
// Книги без сервера: на телефоне страница сама разбирает файлы и хранит место в книгах.
// На компьютере этот файл ничего не делает: там всё отдаёт локальный сервер на Python.
// Разметка книги та же, что у src/chitalka/render.py, чтобы reader.js работал одинаково.

(function () {
  const bridge = window.ChitalkaAndroid || null;
  const params = new URLSearchParams(location.search);
  if (!bridge && !params.has("engine")) return;

  // ---------------------------------------------------------------- Текст и байты

  const esc = (text) => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const squash = (text) => text.replace(/[\s ]+/g, " ");
  const COMMON = "оеаинтсрвлкмдпуяыьгзбчйхжшюцщэфъё";

  function cyrillicScore(text) {
    let score = 0;
    for (let i = 0; i < Math.min(text.length, 20000); i++) if (COMMON.includes(text[i])) score++;
    return score;
  }

  function decodeBytes(bytes, declared) {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder("utf-8").decode(bytes.subarray(3));
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
    if (declared) {
      try {
        const text = new TextDecoder(declared, { fatal: true }).decode(bytes);
        return text;
      } catch (error) { /* объявлена не та кодировка — угадываем */ }
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      const cp1251 = new TextDecoder("windows-1251").decode(bytes);
      const koi8 = new TextDecoder("koi8-r").decode(bytes);
      return cyrillicScore(koi8) > cyrillicScore(cp1251) ? koi8 : cp1251;
    }
  }

  function xmlEncoding(bytes) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 200));
    const match = head.match(/encoding\s*=\s*["']([\w-]+)["']/i);
    return match ? match[1] : null;
  }

  function parseXml(text) {
    const clean = text.replace(/^\s*<\?xml[^>]*\?>/, "");
    let doc = new DOMParser().parseFromString(clean, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) {
      // Битый XML: терпимый HTML-парсер прочитает почти всё.
      doc = new DOMParser().parseFromString(clean, "text/html");
    }
    return doc;
  }

  const local = (el) => (el.localName || "").toLowerCase().replace(/^.*:/, "");
  const kids = (el, ...names) => Array.from(el.children).filter((c) => names.includes(local(c)));
  const first = (el, name) => Array.from(el.children).find((c) => local(c) === name) || null;
  const deep = (el, name) => Array.from(el.getElementsByTagName("*")).filter((c) => local(c) === name);
  function hrefOf(el) {
    for (const attr of Array.from(el.attributes)) if (/(^|:)href$/i.test(attr.name)) return attr.value;
    return "";
  }

  // ---------------------------------------------------------------- ZIP (FB2.zip, EPUB, DOCX)

  async function inflate(data) {
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  function unzip(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let end = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) throw new Error("Архив повреждён и не открывается.");
    const count = view.getUint16(end + 10, true);
    let offset = view.getUint32(end + 16, true);
    const entries = new Map();
    for (let n = 0; n < count && view.getUint32(offset, true) === 0x02014b50; n++) {
      const flags = view.getUint16(offset + 8, true);
      const method = view.getUint16(offset + 10, true);
      const size = view.getUint32(offset + 20, true);
      const nameLength = view.getUint16(offset + 28, true);
      const extra = view.getUint16(offset + 30, true);
      const comment = view.getUint16(offset + 32, true);
      const headerAt = view.getUint32(offset + 42, true);
      const rawName = bytes.subarray(offset + 46, offset + 46 + nameLength);
      const name = new TextDecoder(flags & 0x800 ? "utf-8" : "ibm866").decode(rawName);
      entries.set(name, async () => {
        const start = headerAt + 30 + view.getUint16(headerAt + 26, true) + view.getUint16(headerAt + 28, true);
        const data = bytes.subarray(start, start + size);
        if (method === 0) return data;
        if (method === 8) return inflate(data);
        throw new Error("Архив сжат неизвестным способом.");
      });
      offset += 46 + nameLength + extra + comment;
    }
    const find = (name) => {
      if (entries.has(name)) return entries.get(name);
      const lower = name.toLowerCase();
      for (const [key, read] of entries) if (key.toLowerCase() === lower) return read;
      return null;
    };
    return { entries, find };
  }

  const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", svg: "image/svg+xml", webp: "image/webp", bmp: "image/bmp" };
  const urls = [];
  function blobUrl(bytes, mime) {
    const url = URL.createObjectURL(new Blob([bytes], { type: mime || "application/octet-stream" }));
    urls.push(url);
    return url;
  }
  function freeUrls() { while (urls.length) URL.revokeObjectURL(urls.pop()); }

  // ---------------------------------------------------------------- Книга

  // book: { title, authors[], cover, chapters: [{ title, level, blocks }], notes: Map(id → blocks) }
  // block: { p: html, kind } | { img: url, alt } | { gap: true } | { table: html } | { pre: text }
  const NOTE = (id) => `\u0001${id}\u0002`;
  const newBook = (title) => ({ title, authors: [], cover: null, chapters: [], notes: new Map() });

  function trimHtml(html) {
    return html.replace(/^(\s|<br>)+|(\s|<br>)+$/g, "");
  }

  // Заголовки из потока блоков → главы. Уровни приводим к 1, 2, 3 без скачков.
  function assemble(book, items) {
    let chapter = null;
    for (const item of items) {
      if (item.heading !== undefined) {
        chapter = { title: item.heading, level: item.level || 1, blocks: [] };
        book.chapters.push(chapter);
      } else {
        if (!chapter) { chapter = { title: "", level: 1, blocks: [] }; book.chapters.push(chapter); }
        chapter.blocks.push(item);
      }
    }
    const minimum = Math.min(...book.chapters.map((c) => c.level), 6);
    let previous = 0;
    for (const c of book.chapters) {
      c.level = Math.min(Math.max(1, c.level - minimum + 1), previous + 1);
      previous = c.level;
    }
    book.chapters = book.chapters.filter((c) => c.title || c.blocks.length);
  }

  // ---------------------------------------------------------------- FB2

  const NOTE_BODIES = new Set(["notes", "footnotes", "comments", "note", "примечания", "сноски"]);

  function readFb2(bytes, fallbackTitle) {
    const root = (() => {
      const doc = parseXml(decodeBytes(bytes, xmlEncoding(bytes)));
      if (local(doc.documentElement) === "fictionbook") return doc.documentElement;
      return deep(doc.documentElement, "fictionbook")[0] || null;
    })();
    if (!root) throw new Error("Файл не похож на FB2: нет корневого элемента FictionBook.");
    const book = newBook(fallbackTitle);
    const images = new Map();
    for (const binary of kids(root, "binary")) {
      try {
        const raw = atob(binary.textContent.replace(/\s+/g, ""));
        const data = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
        images.set(binary.getAttribute("id"), blobUrl(data, binary.getAttribute("content-type")));
      } catch (error) { /* испорченная картинка: пропускаем */ }
    }
    const description = first(root, "description");
    const info = description && first(description, "title-info");
    if (info) {
      const title = first(info, "book-title");
      if (title && title.textContent.trim()) book.title = squash(title.textContent).trim();
      for (const author of kids(info, "author")) {
        const parts = ["first-name", "middle-name", "last-name"].map((n) => first(author, n)).filter(Boolean).map((e) => e.textContent.trim());
        const nick = first(author, "nickname");
        const name = parts.join(" ").trim() || (nick ? nick.textContent.trim() : "");
        if (name) book.authors.push(name);
      }
      const cover = first(info, "coverpage");
      const image = cover && first(cover, "image");
      if (image) book.cover = images.get(hrefOf(image).replace(/^#/, "")) || null;
    }

    const bodies = kids(root, "body");
    const isNotes = (body) => NOTE_BODIES.has((body.getAttribute("name") || "").trim().toLowerCase());
    const noteTargets = new Set();
    for (const body of bodies.filter(isNotes)) for (const s of deep(body, "section")) if (s.id || s.getAttribute("id")) noteTargets.add(s.getAttribute("id"));

    const TAGS = { strong: "strong", emphasis: "em", strikethrough: "s", sub: "sub", sup: "sup", code: "code" };
    function inline(el) {
      let html = "";
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === 3) { html += esc(squash(node.nodeValue)); continue; }
        if (node.nodeType !== 1) continue;
        const name = local(node);
        if (TAGS[name]) html += `<${TAGS[name]}>${inline(node)}</${TAGS[name]}>`;
        else if (name === "a") {
          const target = hrefOf(node);
          if (target.startsWith("#") && noteTargets.has(target.slice(1))) html += NOTE(target.slice(1));
          else if (/^(https?:|mailto:)/i.test(target)) html += `<a href="${esc(target)}">${inline(node)}</a>`;
          else html += inline(node);
        } else if (name !== "image") html += inline(node);
      }
      return html;
    }
    const para = (el, kind) => {
      const html = trimHtml(inline(el));
      return html ? { p: html, kind } : null;
    };
    const imageBlock = (el) => {
      const url = images.get(hrefOf(el).replace(/^#/, ""));
      return url ? { img: url, alt: el.getAttribute("alt") || "" } : null;
    };
    function readTable(el) {
      const rows = kids(el, "tr").map((row) => "<tr>" + kids(row, "td", "th").map((cell) => {
        const tag = local(cell) === "th" ? "th" : "td";
        return `<${tag}>${trimHtml(inline(cell))}</${tag}>`;
      }).join("") + "</tr>");
      return rows.length ? { table: rows.join("") } : null;
    }
    function readPoem(el) {
      const out = [];
      for (const child of Array.from(el.children)) {
        const name = local(child);
        if (name === "title") kids(child, "p").forEach((p) => { const b = para(p, "subtitle"); if (b) out.push(b); });
        else if (name === "epigraph") out.push(...readBlocks(Array.from(child.children), "epigraph"));
        else if (name === "stanza") {
          if (out.length && !out[out.length - 1].gap) out.push({ gap: true });
          kids(child, "v").forEach((v) => { const b = para(v, "poem"); if (b) out.push(b); });
        } else if (name === "text-author") { const b = para(child, "author"); if (b) out.push(b); }
      }
      return out;
    }
    function readBlocks(children, kind = "normal") {
      const out = [];
      for (const child of children) {
        const name = local(child);
        if (name === "p") {
          const b = para(child, kind);
          if (b) out.push(b);
          deep(child, "image").forEach((img) => { const i = imageBlock(img); if (i) out.push(i); });
        } else if (name === "subtitle") { const b = para(child, "subtitle"); if (b) out.push(b); }
        else if (name === "text-author") { const b = para(child, "author"); if (b) out.push(b); }
        else if (name === "empty-line") out.push({ gap: true });
        else if (name === "image") { const b = imageBlock(child); if (b) out.push(b); }
        else if (name === "epigraph") out.push(...readBlocks(Array.from(child.children), "epigraph"));
        else if (name === "cite" || name === "annotation") out.push(...readBlocks(Array.from(child.children), "quote"));
        else if (name === "poem") out.push(...readPoem(child));
        else if (name === "table") { const b = readTable(child); if (b) out.push(b); }
      }
      return out;
    }
    function sectionTitle(el) {
      const title = first(el, "title");
      if (!title) return "";
      const lines = (kids(title, "p").length ? kids(title, "p") : [title])
        .map((p) => squash(p.textContent.replace(/<[^>]+>/g, " ")).trim()).filter(Boolean);
      return lines.reduce((acc, line) => (!acc ? line : /[.!?:…]$/.test(acc) ? `${acc} ${line}` : `${acc}. ${line}`), "");
    }
    function readSection(el, level) {
      const chapter = { title: sectionTitle(el), level, blocks: [] };
      book.chapters.push(chapter);
      chapter.blocks = readBlocks(Array.from(el.children).filter((c) => !["title", "section"].includes(local(c))));
      let sections = kids(el, "section");
      if (sections.length && !chapter.blocks.length && !first(sections[0], "title") && !kids(sections[0], "section").length) {
        chapter.blocks = readBlocks(Array.from(sections[0].children));
        sections = sections.slice(1);
      }
      sections.forEach((s) => readSection(s, level + 1));
    }

    for (const body of bodies.filter(isNotes)) {
      for (const section of deep(body, "section")) {
        const id = section.getAttribute("id");
        if (id) book.notes.set(id, readBlocks(Array.from(section.children).filter((c) => !["title", "section"].includes(local(c)))));
      }
    }
    for (const body of bodies.filter((b) => !isNotes(b))) {
      const front = readBlocks(Array.from(body.children).filter((c) => !["title", "section"].includes(local(c))));
      if (front.length) book.chapters.push({ title: "", level: 1, blocks: front });
      kids(body, "section").forEach((s) => readSection(s, 1));
    }
    if (!book.chapters.length) throw new Error("В файле FB2 не найден текст книги.");
    assemble(book, []);
    return book;
  }

  // ---------------------------------------------------------------- HTML (EPUB и .html)

  const SKIP = new Set(["script", "style", "head", "nav", "template", "noscript", "iframe", "object", "embed", "form", "button", "title"]);
  const BLOCK = new Set(["p", "div", "section", "article", "aside", "header", "footer", "main", "figure", "figcaption", "blockquote",
    "li", "ul", "ol", "dl", "dt", "dd", "center", "address", "body", "html", "details", "summary", "tbody", "thead", "tr"]);
  const INLINE = { em: "em", i: "em", cite: "em", strong: "strong", b: "strong", sup: "sup", sub: "sub", s: "s", strike: "s", del: "s", code: "code", tt: "code" };
  const NOTE_TEXT = /^\s*[\[(]?\s*(\d{1,4}|\*{1,3}|†|‡)\s*[\])]?\.?\s*$/;

  // resolveImage(src) → url | null; noteFor(a) → id заметки | null; skipEl(el) → не читать
  function htmlToItems(root, { resolveImage = () => null, noteFor = () => null, skipEl = () => false } = {}) {
    const items = [];
    let buffer = "";
    let kind = "normal";
    let align = null;
    const flush = () => {
      const html = trimHtml(buffer.replace(/\s+/g, " "));
      buffer = "";
      if (html) items.push({ p: html, kind: align === "center" && kind === "normal" ? "center" : kind });
    };
    const alignOf = (el) => {
      const style = (el.getAttribute("style") || "") + " " + (el.getAttribute("align") || "") + " " + (el.getAttribute("class") || "");
      return /center/i.test(style) ? "center" : null;
    };
    function walk(node) {
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === 3) { buffer += esc(child.nodeValue); continue; }
        if (child.nodeType !== 1) continue;
        const name = local(child);
        if (SKIP.has(name) || skipEl(child)) continue;
        if (name === "br") { buffer += "<br>"; continue; }
        if (name === "img" || name === "image") {
          const url = resolveImage(child.getAttribute("src") || hrefOf(child));
          if (url) { flush(); items.push({ img: url, alt: child.getAttribute("alt") || "" }); }
          continue;
        }
        if (name === "svg") { walk(child); continue; }
        if (/^h[1-6]$/.test(name)) {
          flush();
          const text = squash(child.textContent).trim();
          if (text) items.push({ heading: text, level: Number(name[1]) });
          continue;
        }
        if (name === "hr") { flush(); items.push({ gap: true }); continue; }
        if (name === "pre") { flush(); items.push({ pre: child.textContent }); continue; }
        if (name === "table") {
          flush();
          const rows = Array.from(child.querySelectorAll("tr")).map((tr) => "<tr>" + Array.from(tr.children).map((cell) => {
            const tag = local(cell) === "th" ? "th" : "td";
            return `<${tag}>${esc(squash(cell.textContent).trim())}</${tag}>`;
          }).join("") + "</tr>");
          if (rows.length) items.push({ table: rows.join("") });
          continue;
        }
        if (name === "a") {
          const note = noteFor(child);
          if (note) { buffer += NOTE(note); continue; }
          const href = child.getAttribute("href") || "";
          if (/^(https?:|mailto:)/i.test(href)) { buffer += `<a href="${esc(href)}">`; walk(child); buffer += "</a>"; }
          else walk(child);
          continue;
        }
        if (INLINE[name]) { buffer += `<${INLINE[name]}>`; walk(child); buffer += `</${INLINE[name]}>`; continue; }
        if (BLOCK.has(name)) {
          flush();
          const saved = [kind, align];
          if (name === "blockquote") kind = "quote";
          align = alignOf(child) || align;
          walk(child);
          flush();
          [kind, align] = saved;
          continue;
        }
        walk(child);
      }
    }
    walk(root);
    flush();
    return items;
  }

  function readHtmlFile(bytes, fallbackTitle) {
    const text = decodeBytes(bytes, (new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).match(/charset=["']?([\w-]+)/i) || [])[1]);
    const doc = new DOMParser().parseFromString(text, "text/html");
    const book = newBook((doc.title || "").trim() || fallbackTitle);
    const items = htmlToItems(doc.body || doc.documentElement);
    const levels = items.filter((i) => i.heading !== undefined).map((i) => i.level);
    const top = levels.length ? Math.min(...levels) : 0;
    // Главы — по двум верхним уровням заголовков, остальные остаются подзаголовками.
    assemble(book, items.map((i) => (i.heading !== undefined && i.level > top + 1 ? { p: esc(i.heading), kind: "subtitle" } : i)));
    if (!book.chapters.length) throw new Error("В файле не найден текст.");
    return book;
  }

  // ---------------------------------------------------------------- EPUB

  function joinPath(base, href) {
    const parts = (base ? base.split("/").slice(0, -1) : []).concat(decodeURIComponent(href.split("#")[0]).split("/"));
    const out = [];
    for (const part of parts) { if (part === "..") out.pop(); else if (part && part !== ".") out.push(part); }
    return out.join("/");
  }

  async function readEpub(bytes, fallbackTitle) {
    const zip = unzip(bytes);
    const text = async (name) => { const read = zip.find(name); return read ? decodeBytes(await read()) : null; };
    const container = await text("META-INF/container.xml");
    if (!container) throw new Error("Файл не похож на EPUB: нет META-INF/container.xml.");
    const rootfile = deep(parseXml(container).documentElement, "rootfile")[0];
    const opfPath = rootfile ? rootfile.getAttribute("full-path") : "";
    const opfText = await text(opfPath);
    if (!opfText) throw new Error("EPUB повреждён: нет описания книги.");
    const opf = parseXml(opfText).documentElement;
    const book = newBook(fallbackTitle);
    const titleEl = deep(opf, "title")[0];
    if (titleEl && titleEl.textContent.trim()) book.title = squash(titleEl.textContent).trim();
    deep(opf, "creator").forEach((c) => { if (c.textContent.trim()) book.authors.push(squash(c.textContent).trim()); });

    const manifest = new Map();
    for (const item of deep(opf, "item")) {
      manifest.set(item.getAttribute("id"), {
        path: joinPath(opfPath, item.getAttribute("href") || ""), type: item.getAttribute("media-type") || "", props: item.getAttribute("properties") || "",
      });
    }
    const spine = deep(opf, "itemref").map((r) => manifest.get(r.getAttribute("idref"))).filter((i) => i && /html/.test(i.type));

    // Названия глав из оглавления: nav (EPUB 3) или toc.ncx (EPUB 2).
    const tocTitles = new Map();
    const nav = Array.from(manifest.values()).find((i) => /\bnav\b/.test(i.props));
    const ncx = Array.from(manifest.values()).find((i) => i.type === "application/x-dtbncx+xml");
    if (nav) {
      const doc = new DOMParser().parseFromString((await text(nav.path)) || "", "text/html");
      for (const a of doc.querySelectorAll("nav a[href]")) {
        const path = joinPath(nav.path, a.getAttribute("href"));
        if (!tocTitles.has(path) && a.textContent.trim()) tocTitles.set(path, squash(a.textContent).trim());
      }
    } else if (ncx) {
      const doc = parseXml((await text(ncx.path)) || "<x/>");
      for (const point of deep(doc.documentElement, "navpoint")) {
        const content = deep(point, "content")[0];
        const label = deep(point, "text")[0];
        if (!content || !label) continue;
        const path = joinPath(ncx.path, content.getAttribute("src") || "");
        if (!tocTitles.has(path) && label.textContent.trim()) tocTitles.set(path, squash(label.textContent).trim());
      }
    }

    const coverMeta = deep(opf, "meta").find((m) => m.getAttribute("name") === "cover");
    const coverItem = Array.from(manifest.values()).find((i) => /cover-image/.test(i.props)) || (coverMeta && manifest.get(coverMeta.getAttribute("content")));

    const docs = [];
    for (const item of spine) {
      const raw = await text(item.path);
      if (!raw) continue;
      let doc = new DOMParser().parseFromString(raw.replace(/^\s*<\?xml[^>]*\?>/, ""), "application/xhtml+xml");
      if (doc.getElementsByTagName("parsererror").length) doc = new DOMParser().parseFromString(raw, "text/html");
      docs.push({ path: item.path, doc });
    }

    const imageUrls = new Map();
    async function image(path) {
      if (imageUrls.has(path)) return imageUrls.get(path);
      const read = zip.find(path);
      const url = read ? blobUrl(await read(), MIME[path.split(".").pop().toLowerCase()]) : null;
      imageUrls.set(path, url);
      return url;
    }
    for (const { path, doc } of docs) {
      for (const el of doc.getElementsByTagName("*")) {
        const name = local(el);
        if (name === "img" || name === "image") await image(joinPath(path, el.getAttribute("src") || hrefOf(el)));
      }
    }
    if (coverItem) book.cover = await image(coverItem.path);

    const byPath = new Map(docs.map((d) => [d.path, d.doc]));
    const isFootnote = (el) => /(foot|end|rear)note/.test(el.getAttribute("epub:type") || el.getAttribute("type") || "");
    let noteCounter = 0;
    for (const { path, doc } of docs) {
      const body = doc.body || deep(doc.documentElement, "body")[0] || doc.documentElement;
      const noteFor = (a) => {
        const href = a.getAttribute("href") || "";
        if (!href.includes("#")) return null;
        const isRef = /noteref/.test(a.getAttribute("epub:type") || "") || NOTE_TEXT.test(a.textContent);
        if (!isRef) return null;
        const targetDoc = href.startsWith("#") ? doc : byPath.get(joinPath(path, href));
        const id = decodeURIComponent(href.split("#")[1] || "");
        const target = targetDoc && id && (targetDoc.getElementById(id) || targetDoc.querySelector(`[id="${CSS.escape(id)}"]`));
        if (!target) return null;
        const holder = isFootnote(target) ? target : target.closest("aside, li, p, div") || target;
        const key = `e${++noteCounter}`;
        const blocks = htmlToItems(holder, { resolveImage: (src) => imageUrls.get(joinPath(path, src)) || null })
          .filter((i) => i.heading === undefined)
          .map((b) => (b.p ? { ...b, p: b.p.replace(/^\s*[\[(]?\s*(\d{1,4}|\*{1,3})\s*[\])]?\.?\s*/, "") } : b));
        book.notes.set(key, blocks);
        return key;
      };
      const items = htmlToItems(body, {
        resolveImage: (src) => imageUrls.get(joinPath(path, src)) || null,
        noteFor,
        skipEl: isFootnote,
      });
      const title = tocTitles.get(path) || "";
      // Первый заголовок файла становится названием главы, остальные — подзаголовками.
      let named = Boolean(title);
      const chapterItems = [{ heading: title, level: 1 }];
      for (const item of items) {
        if (item.heading !== undefined) {
          if (!named && chapterItems.length === 1) { chapterItems[0].heading = item.heading; named = true; continue; }
          if (title && item.heading === title) continue;
          chapterItems.push({ p: esc(item.heading), kind: "subtitle" });
        } else chapterItems.push(item);
      }
      if (chapterItems.length > 1 || chapterItems[0].heading) {
        const chapter = { title: chapterItems[0].heading, level: 1, blocks: chapterItems.slice(1) };
        book.chapters.push(chapter);
      }
    }
    // Обложка, которая уже стоит первой картинкой книги, второй раз не нужна.
    const firstBlock = book.chapters[0] && book.chapters[0].blocks[0];
    if (book.cover && firstBlock && firstBlock.img === book.cover) book.cover = null;
    if (!book.chapters.length) throw new Error("В EPUB не найден текст книги.");
    return book;
  }

  // ---------------------------------------------------------------- TXT и Markdown

  // \b в JavaScript не видит границ русских слов, поэтому граница записана явно.
  const CHAPTER_LINE = /^(глава|часть|книга|том|пролог|эпилог|интерлюдия|послесловие|предисловие|chapter|part|prologue|epilogue)(?=[\s.:,—–-]|$).{0,80}$|^(\d{1,3}|[IVXLC]{1,7})\.?$/i;

  function textParagraphs(text) {
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    const blank = lines.filter((l) => !l.trim()).length;
    const filled = lines.length - blank;
    const paragraphs = [];
    if (blank > filled * 0.3) {
      // Абзацы разделены пустыми строками; внутри абзаца строки склеиваем.
      let current = [];
      for (const line of lines) {
        if (line.trim()) current.push(line.trim());
        else if (current.length) { paragraphs.push(current.join(" ")); current = []; }
      }
      if (current.length) paragraphs.push(current.join(" "));
    } else {
      lines.forEach((l) => { if (l.trim()) paragraphs.push(l.trim()); });
    }
    return paragraphs;
  }

  function readText(bytes, fallbackTitle) {
    const book = newBook(fallbackTitle);
    const items = [];
    for (const line of textParagraphs(decodeBytes(bytes))) {
      if (/^[*\s]{3,}$/.test(line) || /^[-–—=_~]{3,}$/.test(line)) items.push({ gap: true });
      else if (line.length <= 80 && CHAPTER_LINE.test(line)) items.push({ heading: line, level: 1 });
      else items.push({ p: esc(squash(line)), kind: "normal" });
    }
    assemble(book, items);
    if (!book.chapters.length) throw new Error("Файл пустой.");
    return book;
  }

  function mdInline(text) {
    return esc(text)
      .replace(/\*\*(.+?)\*\*|__(.+?)__/g, (m, a, b) => `<strong>${a || b}</strong>`)
      .replace(/\*(.+?)\*|_(.+?)_/g, (m, a, b) => `<em>${a || b}</em>`)
      .replace(/`(.+?)`/g, "<code>$1</code>");
  }

  function readMarkdown(bytes, fallbackTitle) {
    const book = newBook(fallbackTitle);
    const items = [];
    const text = decodeBytes(bytes).replace(/\r\n?/g, "\n");
    let current = [];
    const flush = () => { if (current.length) { items.push({ p: mdInline(current.join(" ")), kind: "normal" }); current = []; } };
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      const heading = line.match(/^(#{1,6})\s+(.*?)\s*#*$/);
      if (heading) { flush(); items.push({ heading: heading[2], level: heading[1].length }); }
      else if (!line) flush();
      else if (/^([-*_]\s*){3,}$/.test(line)) { flush(); items.push({ gap: true }); }
      else if (line.startsWith(">")) { flush(); items.push({ p: mdInline(line.replace(/^>\s?/, "")), kind: "quote" }); }
      else current.push(line);
    }
    flush();
    if (items[0] && items[0].heading !== undefined && items.filter((i) => i.heading !== undefined && i.level === items[0].level).length === 1) {
      book.title = items[0].heading;
      items.shift();
    }
    assemble(book, items);
    if (!book.chapters.length) throw new Error("Файл пустой.");
    return book;
  }

  // ---------------------------------------------------------------- DOCX

  async function readDocx(bytes, fallbackTitle) {
    const zip = unzip(bytes);
    const xml = async (name) => { const read = zip.find(name); return read ? parseXml(new TextDecoder("utf-8").decode(await read())).documentElement : null; };
    const documentXml = await xml("word/document.xml");
    if (!documentXml) throw new Error("Файл не похож на документ Word (.docx).");
    const book = newBook(fallbackTitle);
    const core = await xml("docProps/core.xml");
    if (core) {
      const title = deep(core, "title")[0];
      const creator = deep(core, "creator")[0];
      if (title && title.textContent.trim()) book.title = title.textContent.trim();
      if (creator && creator.textContent.trim()) book.authors.push(creator.textContent.trim());
    }
    const attr = (el, name) => {
      if (!el) return null;
      for (const a of Array.from(el.attributes)) if (a.localName === name || a.name.endsWith(":" + name)) return a.value;
      return null;
    };
    const styles = new Map();
    const stylesXml = await xml("word/styles.xml");
    if (stylesXml) {
      for (const style of deep(stylesXml, "style")) {
        const name = deep(style, "name")[0];
        const outline = deep(style, "outlinelvl")[0];
        const text = (attr(name, "val") || "").toLowerCase();
        let level = 0;
        const match = text.match(/^(heading|заголовок)\s*(\d)/);
        if (match) level = Number(match[2]);
        else if (text === "title" || text === "название") level = 1;
        else if (outline) level = Number(attr(outline, "val")) + 1;
        styles.set(attr(style, "styleId"), level);
      }
    }
    const rels = new Map();
    const relsXml = await xml("word/_rels/document.xml.rels");
    if (relsXml) for (const rel of deep(relsXml, "relationship")) rels.set(rel.getAttribute("Id"), rel.getAttribute("Target"));
    const imageCache = new Map();
    for (const blip of deep(documentXml, "blip")) {
      const id = attr(blip, "embed");
      const target = rels.get(id);
      if (!target || imageCache.has(id)) continue;
      const path = target.startsWith("/") ? target.slice(1) : joinPath("word/document.xml", target);
      const read = zip.find(path);
      if (read) imageCache.set(id, blobUrl(await read(), MIME[path.split(".").pop().toLowerCase()]));
    }

    const on = (props, name) => {
      const el = props && deep(props, name)[0];
      if (!el) return false;
      const val = attr(el, "val");
      return val === null || !["0", "false", "none"].includes(val);
    };
    function paragraph(p) {
      const out = [];
      let html = "";
      for (const run of deep(p, "r")) {
        const props = first(run, "rpr");
        let text = "";
        for (const child of Array.from(run.children)) {
          const name = local(child);
          if (name === "t") text += esc(child.textContent);
          else if (name === "tab") text += " ";
          else if (name === "br" && attr(child, "type") !== "page") text += "<br>";
          else if (name === "footnotereference" || name === "endnotereference") {
            const key = (name[0] === "f" ? "f" : "e") + attr(child, "id");
            text += NOTE(key);
          } else if (name === "drawing" || name === "pict") {
            for (const blip of deep(child, "blip")) {
              const url = imageCache.get(attr(blip, "embed"));
              if (url) out.push({ img: url, alt: "" });
            }
          }
        }
        if (!text) continue;
        if (on(props, "b")) text = `<strong>${text}</strong>`;
        if (on(props, "i")) text = `<em>${text}</em>`;
        if (on(props, "strike")) text = `<s>${text}</s>`;
        const vert = props && deep(props, "vertalign")[0];
        if (vert && attr(vert, "val") === "superscript") text = `<sup>${text}</sup>`;
        if (vert && attr(vert, "val") === "subscript") text = `<sub>${text}</sub>`;
        html += text;
      }
      const pPr = first(p, "ppr");
      const styleEl = pPr && first(pPr, "pstyle");
      const level = styleEl ? styles.get(attr(styleEl, "val")) || 0 : 0;
      const jc = pPr && first(pPr, "jc");
      const center = jc && /center/.test(attr(jc, "val") || "");
      const clean = trimHtml(html);
      const items = [];
      if (clean) {
        if (level) items.push({ heading: squash(clean.replace(/<[^>]+>/g, "").replace(/\u0001[^\u0002]*\u0002/g, "")).trim(), level });
        else items.push({ p: clean, kind: center ? "center" : "normal" });
      }
      return items.concat(out);
    }
    function blocksOf(container) {
      const items = [];
      for (const child of Array.from(container.children)) {
        const name = local(child);
        if (name === "p") items.push(...paragraph(child));
        else if (name === "tbl") {
          const rows = kids(child, "tr").map((tr) => "<tr>" + kids(tr, "tc").map((tc) => `<td>${esc(squash(tc.textContent).trim())}</td>`).join("") + "</tr>");
          if (rows.length) items.push({ table: rows.join("") });
        } else if (name === "sdt") {
          const content = deep(child, "sdtcontent")[0];
          if (content) items.push(...blocksOf(content));
        }
      }
      return items;
    }
    for (const [file, prefix, tag] of [["word/footnotes.xml", "f", "footnote"], ["word/endnotes.xml", "e", "endnote"]]) {
      const notes = await xml(file);
      if (!notes) continue;
      for (const note of deep(notes, tag)) {
        if (attr(note, "type")) continue; // разделители сносок
        book.notes.set(prefix + attr(note, "id"), blocksOf(note).filter((i) => i.heading === undefined));
      }
    }
    const body = deep(documentXml, "body")[0];
    assemble(book, blocksOf(body));
    if (!book.chapters.length) throw new Error("В документе не найден текст.");
    return book;
  }

  // ---------------------------------------------------------------- Разбор файла

  async function parseBook(bytes, name) {
    const lower = name.toLowerCase();
    const title = name.replace(/\.(fb2\.zip|fb2|zip|epub|txt|docx|html?|md|markdown)$/i, "").replace(/^[0-9a-f]{8}-/, "");
    const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
    if (lower.endsWith(".pdf")) throw new Error("PDF Читалка пока не открывает.");
    if (/\.(doc|rtf|mobi|azw3|djvu)$/.test(lower)) throw new Error("Этот формат не поддерживается. Читалка открывает FB2, EPUB, TXT, DOCX, HTML и Markdown.");
    if (lower.endsWith(".epub")) return readEpub(bytes, title);
    if (lower.endsWith(".docx")) return readDocx(bytes, title);
    if (isZip) {
      const zip = unzip(bytes);
      const names = Array.from(zip.entries.keys());
      if (names.includes("META-INF/container.xml")) return readEpub(bytes, title);
      if (names.includes("word/document.xml")) return readDocx(bytes, title);
      const inner = names.find((n) => n.toLowerCase().endsWith(".fb2")) || names.find((n) => !n.endsWith("/"));
      if (!inner) throw new Error("В архиве нет книги.");
      return parseBook(await zip.find(inner)(), inner.split("/").pop());
    }
    if (/\.html?$/.test(lower)) return readHtmlFile(bytes, title);
    if (/\.(md|markdown)$/.test(lower)) return readMarkdown(bytes, title);
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2000));
    if (lower.endsWith(".fb2") || /<FictionBook/i.test(head)) return readFb2(bytes, title);
    if (/<html|<!doctype html/i.test(head)) return readHtmlFile(bytes, title);
    return readText(bytes, title);
  }

  // ---------------------------------------------------------------- Разметка, как у render.py

  function render(book) {
    const labels = new Map();
    const placeNotes = (html) => html.replace(/\u0001([^\u0002]*)\u0002/g, (m, id) => {
      if (!book.notes.has(id)) return "";
      if (!labels.has(id)) labels.set(id, String(labels.size + 1));
      const label = labels.get(id);
      return `<a class="noteref" id="ref${label}" href="#note${label}"><sup>${label}</sup></a>`;
    });
    const blockHtml = (block, data) => {
      if (block.p !== undefined) {
        const body = placeNotes(block.p);
        if (block.kind === "normal") return `<p${data}>${body}</p>`;
        return `<p class="${block.kind}"${data}>${body}</p>`;
      }
      if (block.img) return `<p class="image"${data}><img src="${esc(block.img)}" alt="${esc(block.alt || "")}"/></p>`;
      if (block.gap) return `<p class="gap"${data}>&#160;</p>`;
      if (block.table) return `<table${data}>${block.table}</table>`;
      if (block.pre !== undefined) return `<pre${data}>${esc(block.pre)}</pre>`;
      return "";
    };
    const parts = ['<header class="book-head">'];
    if (book.cover) parts.push(`<p class="cover"><img src="${esc(book.cover)}" alt=""/></p>`);
    parts.push(`<h1 class="book-title">${esc(book.title)}</h1>`);
    if (book.authors.length) parts.push(`<p class="book-author">${esc(book.authors.join(", "))}</p>`);
    parts.push("</header>");
    const toc = [];
    let counter = 0;
    book.chapters.forEach((chapter, index) => {
      parts.push(`<section class="chapter" id="ch${index}">`);
      if (chapter.title) {
        const level = Math.min(chapter.level + 1, 6);
        parts.push(`<h${level} class="chapter-title">${esc(chapter.title)}</h${level}>`);
        toc.push({ id: `ch${index}`, title: chapter.title, level: chapter.level });
      }
      for (const block of chapter.blocks) parts.push(blockHtml(block, ` data-block="${counter++}"`));
      parts.push("</section>");
    });
    if (labels.size) {
      parts.push('<section class="notes" id="notes"><h2 class="chapter-title">Примечания</h2>');
      for (const [id, label] of Array.from(labels.entries())) {
        const inner = (book.notes.get(id) || []).map((b) => blockHtml(b, "")).join("");
        parts.push(`<aside class="note" id="note${label}"><span class="note-label">${label}</span>${inner}</aside>`);
      }
      parts.push("</section>");
      toc.push({ id: "notes", title: "Примечания", level: 1 });
    }
    return { title: book.title, authors: book.authors.join(", "), html: parts.join("\n"), toc, blocks: counter };
  }

  // ---------------------------------------------------------------- Хранилище и «сервер»

  const DEFAULTS = { theme: "light", size: 20, font: "serif", width: 40, spacing: 1.55, voice: "", rate: 1 };
  const load = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; } };
  const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));
  let settings = { ...DEFAULTS, ...load("chitalka.settings", {}) };
  const books = load("chitalka.books", {});
  let current = null; // { key, rendered }
  let error = "";
  let version = 0;
  const testFiles = new Map();

  async function fetchFile(name) {
    if (testFiles.has(name)) return testFiles.get(name);
    const response = await fetch("/library/" + encodeURIComponent(name));
    if (!response.ok) throw new Error("Файл книги не найден. Откройте его заново.");
    return new Uint8Array(await response.arrayBuffer());
  }

  async function openName(name) {
    try {
      const bytes = await fetchFile(name);
      freeUrls();
      const rendered = render(await parseBook(bytes, name));
      current = { key: name, rendered };
      const entry = books[name] || {};
      Object.assign(entry, { path: name, title: rendered.title, authors: rendered.authors, opened: Date.now() });
      // Озвучка могла уйти дальше, пока страница спала: берём место у службы.
      if (bridge && bridge.ttsSavedBlock) {
        const spoken = Number(bridge.ttsSavedBlock(name));
        if (spoken > (entry.block || 0)) entry.block = spoken;
      }
      books[name] = entry;
      trim();
      save("chitalka.books", books);
      error = "";
      return true;
    } catch (e) {
      error = e.message || String(e);
      return false;
    }
  }

  function trim() {
    const keys = Object.keys(books).sort((a, b) => (books[b].opened || 0) - (books[a].opened || 0));
    for (const key of keys.slice(60)) { delete books[key]; if (bridge && bridge.deleteBook) bridge.deleteBook(key); }
  }

  let pending = null;
  const initial = params.get("open");
  if (initial) pending = openName(initial);

  window.chitalkaOpenFile = async (name) => {
    await openName(name);
    version++;
  };

  function pickFile() {
    if (bridge) { bridge.pickFile(); return; }
    // Проверка в браузере: обычный выбор файла вместо системного окна Android.
    let input = document.getElementById("engine-file");
    if (!input) {
      input = document.createElement("input");
      input.type = "file";
      input.id = "engine-file";
      input.hidden = true;
      document.body.appendChild(input);
      input.addEventListener("change", async () => {
        const file = input.files[0];
        if (!file) return;
        testFiles.set(file.name, new Uint8Array(await file.arrayBuffer()));
        input.value = "";
        window.chitalkaOpenFile(file.name);
      });
    }
    input.click();
  }

  window.chitalkaBackend = async (path, body) => {
    if (pending) { await pending; pending = null; }
    if (path === "/api/state") {
      let book = null;
      if (current) {
        const entry = books[current.key] || {};
        const r = current.rendered;
        book = { key: current.key, title: r.title, authors: r.authors, toc: r.toc, blocks: r.blocks, block: entry.block || 0, percent: entry.percent || 0, path: current.key };
      }
      const recent = Object.keys(books)
        .map((key) => ({ key, ...books[key] }))
        .sort((a, b) => (b.opened || 0) - (a.opened || 0))
        .map(({ key, title, authors, percent, path }) => ({ key, title, authors, percent, path }));
      const out = { settings, book, recent, error, version, can_register: false };
      error = "";
      return out;
    }
    if (path === "/api/book") return current ? current.rendered.html : "";
    if (path === "/api/version") return { version };
    if (path === "/api/pos") {
      if (current && body && body.key === current.key && books[current.key]) {
        books[current.key].block = Math.max(0, Number(body.block) || 0);
        books[current.key].percent = Math.max(0, Math.min(100, Number(body.percent) || 0));
        save("chitalka.books", books);
      }
      return { ok: true };
    }
    if (path === "/api/settings") {
      for (const key of Object.keys(DEFAULTS)) if (body && key in body) settings[key] = body[key];
      save("chitalka.settings", settings);
      return { ...settings };
    }
    if (path === "/api/open") {
      if (body && body.dialog) { pickFile(); return { ok: false, cancelled: true }; }
      const ok = await openName(body && body.path);
      return { ok, error };
    }
    return { ok: false };
  };

  // Для тестов разбора в браузере.
  window.chitalkaEngine = { parseBook, render, unzip, decodeBytes };
})();
