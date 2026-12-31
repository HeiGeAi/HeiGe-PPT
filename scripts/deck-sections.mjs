// A read-only scan keeps original byte spelling and offsets for the injector.
// Never execute a deck to look up slide metadata or load its external assets.
function sectionAttributes(tag) {
  const attrs = new Map();
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g;
  for (const m of tag.slice('<section'.length, -1).matchAll(pattern)) {
    const name = m[1].toLowerCase();
    if (!attrs.has(name)) attrs.set(name, (m[2] ?? m[3] ?? m[4] ?? '').trim());
  }
  return attrs;
}

export function scanDeck(html) {
  const tags = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][\w:.-]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  const slides = [], stack = [], comments = [], scripts = [], visible = [];
  let templateDepth = 0, templateStart = 0, bodyEnd = -1, cursor = 0;
  function mask(start, end) {
    visible.push(html.slice(cursor, start), ' '.repeat(end - start));
    cursor = end;
  }

  let match;
  while ((match = tags.exec(html))) {
    const [tag, closing, rawName] = match;
    const start = match.index;
    if (!rawName) {
      if (!templateDepth) {
        comments.push({ tag, start });
        mask(start, tags.lastIndex);
      }
      continue;
    }
    const name = rawName.toLowerCase();
    if (!closing && ['script', 'style', 'textarea', 'title', 'noscript', 'iframe', 'xmp'].includes(name)) {
      const endTag = new RegExp('</' + name + '\\s*>', 'gi');
      endTag.lastIndex = tags.lastIndex;
      const end = endTag.exec(html);
      if (name === 'script' && !templateDepth) scripts.push(html.slice(tags.lastIndex, end?.index ?? html.length));
      tags.lastIndex = end ? endTag.lastIndex : html.length;
      if (!templateDepth) mask(start, tags.lastIndex);
      continue;
    }
    if (name === 'template') {
      if (!closing) {
        if (templateDepth === 0) templateStart = start;
        templateDepth++;
      } else if (templateDepth > 0 && --templateDepth === 0) {
        mask(templateStart, tags.lastIndex);
      }
      continue;
    }
    if (templateDepth) continue;
    if (closing && name === 'body') bodyEnd = start;
    if (name !== 'section') continue;
    if (closing) {
      const section = stack.pop();
      if (section) section.end = tags.lastIndex;
      continue;
    }
    const attrs = sectionAttributes(tag);
    const section = { tag, start, attrs, end: html.length };
    stack.push(section);
    if (attrs.get('class')?.split(/[ \n\r\t\f]+/).includes('slide')) slides.push(section);
  }
  if (templateDepth) mask(templateStart, html.length);
  visible.push(html.slice(cursor));
  return { slides, bodyEnd, comments, scripts, visible: visible.join('') };
}
