// Orca Translate 页面脚本：由注入器注入 Orca 主界面，整个文件是一个函数，执行后返回卸载函数。
// 只管 Orca 原生聊天：
// 1. 发送：输入框工具栏加「ZH→EN」开关，每个对话单独开关（新对话默认关）。开着时按回车 / 点发送，内容里有中文就先拦下，
//    交给本机注入器翻成英文，写回输入框再替你发出。@ 文件、图片等非文字节点、带格式的文字原样保留（占位符 ⟦n⟧ 传给模型）。
//    Option(Windows 上是 Alt)+回车 = 这次发原文；输入法选词的回车不拦；/ 和 @ 选择框开着时不拦。
//    翻译失败：不发，原文留在输入框，开关上提示错误。发出前记下「英文 → 中文原文」，之后点「ZH」直接显示原话。
// 2. 查看：agent 回复底下那行（复制 / 回复 / … / 时间）时间右边「EN | ZH」，默认选回复原本的语言，点另一个当场翻译，
//    保留排版（克隆原文、逐段换字）。自己发的消息气泡外右上角同样「EN | ZH」，「ZH」优先显示发送前记下的原话。还在输出时不能切。
// 页面 ↔ 本机：window.__orcaTranslate.call(msg)（注入器每轮注入）；页面里拿不到 Key。
() => {
  const ID = 'orca-translate'
  const ALT = /Mac/i.test(navigator.platform) ? 'Option' : 'Alt'
  const call = (msg, timeoutMs = 45000) =>
    window.__orcaTranslate && typeof window.__orcaTranslate.call === 'function'
      ? window.__orcaTranslate.call(msg, timeoutMs)
      : Promise.resolve({ ok: false, error: '还没连上本机注入器，稍等几秒再试' })
  const CJK = /[\u3400-\u9fff\uf900-\ufaff]/
  const CJK_G = /[\u3400-\u9fff\uf900-\ufaff]/g
  const EDITOR = '[data-native-chat-prompt-editor]'
  const HIDE = 'data-otr-hide'
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  // 每个对话单独开关，存在本机 sessions.json（经注入器读写）：{ "<对话 scope>": true }；新对话默认关
  let sessOn = {} // 文件内容的页面副本：启动和每 20 秒随 tr:status 刷新，点开关时先改副本再写文件
  const scopeOf = (el) => el?.closest?.('[data-native-chat-composer-scope]')?.dataset.nativeChatComposerScope || null
  const isOn = (el) => { const k = scopeOf(el); return !!(k && sessOn[k]) }
  const setSession = (scope, on) => {
    if (on) sessOn[scope] = true
    else delete sessOn[scope]
    return call({ type: 'tr:session-set', scope, on }, 8000).then((r) => {
      if (r?.ok && r.sessions) sessOn = r.sessions
      return !!r?.ok
    })
  }
  let busy = false
  let bypass = false
  let chipNote = null // { text, tone, until }
  let ready = false // 配了 Key 才拦截发送；没配就照常发
  const refreshStatus = () => call({ type: 'tr:status' }, 8000).then((r) => {
    ready = !!(r?.ok && r.hasKey)
    if (r?.ok && r.sessions) sessOn = r.sessions
    chips.forEach(paintChip)
  }).catch(() => {})

  // ---------------- 样式 ----------------
  document.getElementById(ID + '-style')?.remove()
  const style = document.createElement('style')
  style.id = ID + '-style'
  style.textContent = `
[${HIDE}] { display: none !important; }
.otr-chip { -webkit-app-region: no-drag; display: inline-flex; align-items: center; gap: 3px; height: 24px; padding: 0 7px;
  margin: 0 2px; border-radius: 6px; border: 1px solid transparent; background: transparent; cursor: pointer;
  font: 500 11.5px/1 system-ui, sans-serif; color: var(--muted-foreground, #666); opacity: .55; white-space: nowrap; }
.otr-chip:hover { opacity: .9; background: color-mix(in srgb, var(--accent, #ddd) 60%, transparent); }
.otr-chip[data-on="1"] { opacity: 1; color: var(--primary, #2aa298); border-color: color-mix(in srgb, var(--primary, #2aa298) 45%, transparent); }
.otr-chip[data-state="busy"] { color: var(--primary, #2aa298); opacity: 1; }
.otr-chip[data-state="error"] { color: #ef4444; border-color: #ef444466; opacity: 1; }
/* z-index 要高过消息底下那行悬停时的 z-10，不然悬停时被它盖住点不到 */
.otr-tabs { position: absolute; z-index: 30; display: inline-flex; height: 15px; border-radius: 5px; overflow: hidden;
  border: 1px solid var(--border, #d9d9d9); background: var(--background, #fff); opacity: .45; transition: opacity .15s;
  font: 500 10px/13px system-ui, sans-serif; user-select: none; }
[data-native-chat-message-author]:hover > .otr-tabs, .otr-tabs:hover { opacity: 1; }
.otr-turn { height: 17px; font-size: 11px; line-height: 15px; opacity: .8; }
.otr-turn button { padding: 0 8px; }
.otr-tabs button { all: unset; cursor: pointer; padding: 0 6px; color: var(--muted-foreground, #666); }
.otr-tabs button[data-sel="1"] { background: var(--accent, #d3e8f8); color: var(--foreground, #222); }
.otr-tabs button[disabled] { cursor: default; opacity: .45; }
.otr-tabs[data-state="busy"] { animation: otr-blink 1s ease-in-out infinite; }
.otr-tabs[data-state="error"] { border-color: #ef4444; }
@keyframes otr-blink { 50% { opacity: .35; } }
.otr-zh-plain { white-space: pre-wrap; }
/* 消息底下那行（复制 / 回复 / … / 时间）原本悬停才显示；常显，翻译标签挨着它才不突兀 */
[data-native-chat-message-author] > div:has(> time) { opacity: 1 !important; pointer-events: auto !important; }`
  ;(document.head || document.documentElement).appendChild(style)

  // ---------------- 发送前翻译 ----------------
  const chips = new Set()

  function composerRoot(el) {
    let p = el
    for (let i = 0; i < 12 && p; i++) {
      p = p.parentElement
      if (p?.querySelector('button[aria-label="附加文件"],button[aria-label="Attach files"],button[aria-label="Attach file"]')) return p
    }
    return null
  }

  function paintChip(chip) {
    const note = chipNote && chipNote.until > Date.now() ? chipNote : null
    const st = busy ? 'busy' : note?.tone === 'error' ? 'error' : ''
    const text = busy ? '翻译中…' : note ? note.text : ready ? 'ZH→EN' : 'ZH→EN（未配 Key）'
    const on = !!(chip.dataset.scope && sessOn[chip.dataset.scope])
    if (chip.dataset.on !== (on ? '1' : '0')) chip.dataset.on = on ? '1' : '0'
    if ((chip.dataset.state || '') !== st) chip.dataset.state = st
    if (chip.textContent !== text) chip.textContent = text
    chip.title = note?.title || (!ready ? '还没配翻译 API Key：去 Orca Translate 面板填。配好前照常发原文' : on
      ? '这个对话：发送前把中文翻成英文（已开，点一下关）。' + ALT + '+回车：这次发原文'
      : '这个对话：发送前翻译已关（点一下开）。每个对话单独记')
  }

  function ensureChips() {
    for (const el of document.querySelectorAll(EDITOR)) {
      if (!el.getBoundingClientRect().width) continue
      const root = composerRoot(el)
      if (!root) continue
      const attach = root.querySelector('button[aria-label="附加文件"],button[aria-label="Attach files"],button[aria-label="Attach file"]')
      if (!attach?.parentElement) continue
      let chip = root.querySelector('.otr-chip')
      if (!chip) {
        chip = document.createElement('button')
        chip.type = 'button'
        chip.className = 'otr-chip'
        chip.addEventListener('pointerdown', (e) => e.stopPropagation())
        chip.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          if (busy) return
          const k = chip.dataset.scope
          if (!k) return
          setSession(k, !sessOn[k]).then(() => chips.forEach(paintChip))
          chipNote = null
          chips.forEach(paintChip)
        })
        chips.add(chip)
      }
      chip.dataset.scope = scopeOf(el) || ''
      // 放在权限盾牌（外面包了一层 div）的右边；没有盾牌就放「附加文件」后面；被 React 重绘挤掉就补回
      const shield = root.querySelector('button[aria-label^="权限"],button[aria-label^="Permission"]')
      const after = shield?.parentElement && shield.parentElement !== root ? shield.parentElement : attach
      if (chip.previousElementSibling !== after) after.after(chip)
      paintChip(chip)
    }
    for (const c of chips) if (!c.isConnected) chips.delete(c)
  }

  function note(text, tone = 'info', ms = 8000, title) {
    chipNote = { text, tone, until: Date.now() + ms, title }
    chips.forEach(paintChip)
    setTimeout(() => chips.forEach(paintChip), ms + 50)
  }

  /** / 命令或 @ 文件选择框开着（回车是选中项，不是发送）
   *  只认聊天选择框自己的选项：编号是「…-option-数字」；左侧工作区列表的选项（worktree-list-option-…）不算 */
  function pickerOpen(el) {
    if (el.getAttribute('aria-expanded') === 'true') return true
    return [...document.querySelectorAll('[role="option"]')].some((o) => /-option-\d+$/.test(o.id) && o.getBoundingClientRect().width > 0)
  }

  const isPlainText = (n) => n.type === 'text' && !(n.marks && n.marks.length)

  /** 把编辑器文档里含中文的文字块抽出来：[{ path, src, refs }]；非纯文字的内联节点换成 ⟦i⟧ */
  function collectBlocks(doc) {
    const blocks = []
    const walk = (node, path) => {
      if (!node || node.type === 'codeBlock') return
      const kids = node.content
      if (!Array.isArray(kids) || !kids.length) return
      const inline = kids.every((k) => k.type === 'text' || !Array.isArray(k.content))
      if (inline && node.type !== 'doc') {
        let src = ''
        const refs = []
        for (const k of kids) {
          if (isPlainText(k)) src += k.text
          else {
            src += `⟦${refs.length}⟧`
            refs.push(k)
          }
        }
        if (CJK.test(src)) blocks.push({ path, src, refs })
        return
      }
      kids.forEach((k, i) => walk(k, path.concat(i)))
    }
    walk(doc, [])
    return blocks
  }

  /** 按译文重建块内容；占位符对不上就报错（宁可不发，也不能丢掉 @ 的文件） */
  function rebuild(out, refs) {
    const content = []
    const seen = new Set()
    const re = /⟦(\d+)⟧/g
    let last = 0
    let m
    const pushText = (t) => { if (t) content.push({ type: 'text', text: t }) }
    while ((m = re.exec(out))) {
      pushText(out.slice(last, m.index))
      const i = Number(m[1])
      if (!refs[i] || seen.has(i)) throw new Error('译文里的占位符不对')
      seen.add(i)
      content.push(refs[i])
      last = re.lastIndex
    }
    pushText(out.slice(last))
    if (seen.size !== refs.length) throw new Error('译文漏了 @ 文件等内容')
    return content
  }

  async function translateAndSend(el, mods) {
    const ed = el.editor
    if (!ed || busy) return
    const doc = ed.getJSON()
    const zhText = ed.getText()
    const blocks = collectBlocks(doc)
    if (!blocks.length) return
    busy = true
    chips.forEach(paintChip)
    try { ed.setEditable(false) } catch {}
    let failed = null
    let newDoc = null
    try {
      const r = await call({ type: 'tr:translate', dir: 'zh2en', items: blocks.map((b) => b.src) }, 120000)
      if (!r?.ok) throw new Error(r?.error || '翻译失败')
      newDoc = JSON.parse(JSON.stringify(doc))
      blocks.forEach((b, i) => {
        let node = newDoc
        for (const k of b.path) node = node.content[k]
        node.content = rebuild(r.items[i], b.refs)
      })
    } catch (e) {
      failed = e?.message || String(e)
    }
    try { ed.setEditable(true) } catch {}
    busy = false
    if (failed) {
      note('翻译失败', 'error', 10000, `${failed}\n原文还在输入框里：可以再按回车重试，或 ${ALT}+回车直接发原文`)
      return
    }
    // 翻译期间编辑器锁着，内容不会变；万一变了（别的途径改了）就不覆盖
    if (ed.getText() !== zhText) {
      note('内容变了，没发', 'error', 8000)
      return
    }
    ed.commands.setContent(newDoc, { emitUpdate: true })
    const enText = ed.getText()
    call({ type: 'tr:remember', en: enText, zh: zhText }).catch(() => {})
    await sleep(60)
    bypass = true
    try {
      el.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
        metaKey: !!mods.meta, ctrlKey: !!mods.ctrl
      }))
    } finally {
      bypass = false
    }
    await sleep(500)
    if (ed.getText() === enText && enText.trim()) note('已译好，按回车发送', 'info', 6000)
    chips.forEach(paintChip)
  }

  const onKeyDown = (e) => {
    if (e.key !== 'Enter' || e.shiftKey || bypass) return
    const el = e.target?.closest?.(EDITOR)
    if (!el) return
    if (e.isComposing || e.keyCode === 229) return
    if (busy) {
      e.preventDefault()
      e.stopImmediatePropagation()
      return
    }
    if (!isOn(el) || !ready || e.altKey) return // 这个对话没开 / 没配 Key / Option(Alt)+回车：发原文，交给 Orca
    const ed = el.editor
    if (!ed || !CJK.test(ed.getText()) || pickerOpen(el)) return
    e.preventDefault()
    e.stopImmediatePropagation()
    translateAndSend(el, { meta: e.metaKey, ctrl: e.ctrlKey })
  }

  // 点「发送」按钮：同样先翻译，再走回车发送
  const onClick = (e) => {
    if (!ready || bypass) return
    const btn = e.target?.closest?.('button[aria-label="发送"],button[aria-label="Send"]')
    if (!btn) return
    let el = null
    for (let p = btn.parentElement, i = 0; p && i < 12 && !el; p = p.parentElement, i++) el = p.querySelector(EDITOR)
    if (!el?.editor || !isOn(el)) return
    if (busy) {
      e.preventDefault()
      e.stopImmediatePropagation()
      return
    }
    if (!CJK.test(el.editor.getText())) return
    e.preventDefault()
    e.stopImmediatePropagation()
    translateAndSend(el, {})
  }

  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('click', onClick, true)

  // ---------------- 查看译文 ----------------
  // agent 回复：每个回合「工作了 Xs」那一行后面放「中文 | English」两个标签，原文是哪种就默认选哪种，点另一个当场翻译
  // 自己发的消息：气泡右上角「EN | 中」，「中」优先显示发送前记下的中文原话
  // 标识用 Orca 自己的消息 id / 正文块 id，不用文字哈希（原文藏起来后 Orca 会重排，文字会变，用哈希会来回闪）
  const states = new Map() // id -> { sel, orig, tr }

  const langOf = (text) => {
    const letters = (text.match(/[A-Za-z]/g) || []).length
    const cjk = (text.match(CJK_G) || []).length
    if (cjk >= 4 && cjk >= letters * 0.1) return 'zh'
    return letters >= 12 ? 'en' : null
  }
  const proseOf = (m) => [...m.children].filter((c) => c.hasAttribute('data-native-chat-find-entry'))
  const bubbleOf = (m) => [...m.children].find((c) => /rounded-xl/.test(c.className) && !c.classList.contains('otr-zh'))
  /** 气泡里的文字部分（不含附件图片那一栏）；找不到就用整个气泡 */
  const userTextOf = (m) => {
    const b = bubbleOf(m)
    if (!b) return null
    return [...b.children].find((c) => !c.classList.contains('otr-zh') && c.querySelector('p,pre,ul,ol,h1,h2,h3,blockquote')) || b
  }

  // ---- 保留排版的译文：克隆原文 DOM，只替换每段文字 ----
  // 一段 = 某个块元素里连续的内联节点（文字、加粗、链接、行内代码…）；代码块 / 按钮 / 图标整块跳过
  // 行内代码、图片、换行 → ⟦n⟧ 占位原样放回；加粗 / 斜体 / 链接 → <tn>…</tn> 标签，译完按标签套回原元素
  const SKIP = 'pre,svg,button,math,.katex,script,style,textarea,input,img'
  const INLINE = new Set(['A', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'MARK', 'SPAN', 'SMALL', 'SUB', 'SUP', 'ABBR', 'CODE', 'KBD', 'BR', 'IMG'])
  const KEEP = new Set(['CODE', 'KBD', 'BR', 'IMG'])
  const BLOCKISH = 'p,div,ul,ol,li,table,pre,blockquote,h1,h2,h3,h4,h5,h6,section,details,hr,tr,td,th'
  const isInline = (n) => n.nodeType === 3 || (n.nodeType === 1 && INLINE.has(n.tagName) && !n.querySelector(BLOCKISH))

  function runsOf(root) {
    const out = []
    const visit = (el) => {
      if (el.nodeType !== 1 || el.matches(SKIP)) return
      let run = []
      const flush = () => {
        if (run.length && /[A-Za-z\u3400-\u9fff]{2,}/.test(run.map((n) => n.textContent).join(''))) out.push(run)
        run = []
      }
      for (const n of [...el.childNodes]) {
        if (isInline(n)) run.push(n)
        else { flush(); visit(n) }
      }
      flush()
    }
    visit(root)
    return out
  }

  function encode(nodes, refs) {
    let s = ''
    for (const n of nodes) {
      if (n.nodeType === 3) s += n.data
      else if (n.nodeType === 1 && KEEP.has(n.tagName)) { s += `⟦${refs.length}⟧`; refs.push({ keep: n }) }
      else if (n.nodeType === 1) {
        const i = refs.length
        refs.push({ shell: n.cloneNode(false) })
        s += `<t${i}>${encode([...n.childNodes], refs)}</t${i}>`
      }
    }
    return s
  }

  /** 宽松还原：标签对不上就当没有，漏掉的占位符补在末尾 */
  function decode(str, refs) {
    const frag = document.createDocumentFragment()
    const stack = [{ el: frag, i: -1 }]
    const used = new Set()
    const re = /<t(\d+)>|<\/t(\d+)>|⟦(\d+)⟧/g
    let last = 0
    let m
    const top = () => stack[stack.length - 1]
    while ((m = re.exec(str))) {
      if (m.index > last) top().el.append(str.slice(last, m.index))
      last = re.lastIndex
      if (m[1] !== undefined) {
        const i = Number(m[1])
        if (refs[i]?.shell && !used.has(i)) {
          used.add(i)
          const el = refs[i].shell.cloneNode(false)
          top().el.append(el)
          stack.push({ el, i })
        }
      } else if (m[2] !== undefined) {
        if (stack.length > 1 && top().i === Number(m[2])) stack.pop()
      } else {
        const i = Number(m[3])
        if (refs[i]?.keep && !used.has(i)) { used.add(i); top().el.append(refs[i].keep) }
      }
    }
    if (last < str.length) top().el.append(str.slice(last))
    refs.forEach((r, i) => { if (r.keep && !used.has(i)) frag.append(r.keep) })
    return frag
  }

  /** 要送去翻译的各段（按目标块顺序） */
  const itemsOf = (targets) => targets.flatMap((t) => runsOf(t.cloneNode(true)).map((run) => encode(run, [])))

  /** 造译文克隆：克隆原文块（样式全在），逐段换成译文；段数对不上返回 null */
  function buildClone(t, items, start) {
    const c = t.cloneNode(true)
    c.classList.add('otr-zh')
    c.removeAttribute('data-native-chat-find-entry')
    c.removeAttribute(HIDE)
    let k = start
    for (const run of runsOf(c)) {
      const out = items[k++]
      if (typeof out !== 'string') return null
      const refs = []
      encode(run, refs)
      // 先拿掉原文节点再放译文：行内代码等占位节点就是原节点本身，会被搬进译文里，不能事后再删
      const parent = run[0].parentNode
      const mark = document.createTextNode('')
      parent.insertBefore(mark, run[0])
      run.forEach((n) => n.remove())
      parent.replaceChild(decode(out, refs), mark)
    }
    // 克隆上的链接 / 按钮没有 Orca 的点击处理：点了转给原文里对应的那个
    c.addEventListener('click', (e) => {
      const a = e.target.closest('a,button')
      if (!a || !c.contains(a)) return
      const orig = [...t.querySelectorAll('a,button')][[...c.querySelectorAll('a,button')].indexOf(a)]
      if (orig) { e.preventDefault(); e.stopPropagation(); orig.click() }
    }, true)
    return { c, next: k }
  }

  /** 显示：选的不是原文语言就藏原文、显示译文（rec.tr = 纯文本原话；rec.items = 逐段译文） */
  function render(m, targets, rec) {
    const showTr = !!rec && rec.sel !== rec.orig && (rec.tr != null || rec.items != null)
    const hasClone = (t) => t.nextElementSibling?.classList.contains('otr-zh')
    if (showTr && !targets.every(hasClone)) {
      targets.forEach((t) => { if (hasClone(t)) t.nextElementSibling.remove() })
      if (rec.tr != null) {
        const last = targets[targets.length - 1]
        const box = document.createElement('div')
        box.className = last.className + ' otr-zh'
        box.innerHTML = '<div class="otr-zh-plain"></div>'
        box.firstElementChild.textContent = rec.tr
        targets.slice(0, -1).forEach((t) => t.after(Object.assign(document.createElement('div'), { className: 'otr-zh' })))
        last.after(box)
      } else {
        let k = 0
        for (const t of targets) {
          const r = buildClone(t, rec.items, k)
          if (!r) { rec.items = null; rec.sel = rec.orig; break }
          k = r.next
          t.after(r.c)
        }
      }
    }
    const on = !!rec && rec.sel !== rec.orig && (rec.tr != null || rec.items != null)
    targets.forEach((t) => {
      on ? t.setAttribute(HIDE, '') : t.removeAttribute(HIDE)
      const c = hasClone(t) ? t.nextElementSibling : null
      if (c) on ? c.removeAttribute(HIDE) : c.setAttribute(HIDE, '')
    })
  }

  function paintTabs(tabs, rec) {
    tabs.querySelectorAll('button').forEach((b) => { b.dataset.sel = b.dataset.k === rec.sel ? '1' : '0' })
  }

  /** 切到某个语言：是原文就直接显示，不是就翻译（有缓存用缓存） */
  async function choose(m, tabs, id, lang, isUser) {
    const rec = states.get(id)
    if (!rec || rec.busy) return
    if (lang !== rec.orig && rec.tr == null && rec.items == null) {
      const targets = isUser ? [userTextOf(m)] : proseOf(m)
      const text = targets.map((t) => t.innerText).join('\n\n').trim()
      rec.busy = true
      tabs.dataset.state = 'busy'
      try {
        if (isUser) {
          const o = await call({ type: 'tr:original', en: text })
          if (o?.ok && o.zh) rec.tr = o.zh
        }
        if (rec.tr == null) {
          const items = itemsOf(targets)
          if (!items.length) throw new Error('没有可翻译的文字')
          const r = await call({ type: 'tr:translate', dir: rec.orig === 'en' ? 'en2zh' : 'zh2en', items }, 120000)
          if (!r?.ok) throw new Error(r?.error || '翻译失败')
          rec.items = r.items
        }
        tabs.dataset.state = ''
        tabs.title = ''
      } catch (e) {
        tabs.dataset.state = 'error'
        tabs.title = `翻译失败：${e?.message || e}（再点一次重试）`
        return
      } finally {
        rec.busy = false
      }
    }
    rec.sel = lang
    paintTabs(tabs, rec)
    if (m.isConnected) render(m, isUser ? [userTextOf(m)] : proseOf(m), rec)
  }

  function makeTabs(cls, labels, onPick) {
    const tabs = document.createElement('div')
    tabs.className = 'otr-tabs ' + cls
    tabs.innerHTML = labels.map(([k, t]) => `<button type="button" data-k="${k}">${t}</button>`).join('')
    for (const ev of ['pointerdown', 'mousedown']) tabs.addEventListener(ev, (e) => e.stopPropagation())
    tabs.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const b = e.target.closest('button')
      if (b && !b.disabled) onPick(b.dataset.k)
    })
    return tabs
  }

  /** 还在输出：对话在跑，且它是最后一条 agent 消息 */
  function streaming(m) {
    let scope = m
    for (let i = 0; i < 25 && scope && !scope.querySelector(EDITOR); i++) scope = scope.parentElement
    if (!scope?.querySelector('button[aria-label="停止代理"],button[aria-label="Stop agent"]')) return false
    const agents = scope.querySelectorAll('[data-native-chat-message-author="agent"]')
    return agents[agents.length - 1] === m
  }

  // agent 回复：放在消息底下那行（复制 / 回复 / … / 时间）的时间右边。那行只在悬停时显示，标签单独定位、一直显示
  function scanAgents() {
    for (const m of document.querySelectorAll('[data-native-chat-message-author="agent"]')) {
      if (!m.offsetParent) continue
      const time = m.querySelector(':scope > * time, :scope time')
      const prose = proseOf(m)
      let tabs = m.querySelector(':scope > .otr-turn')
      const orig = time && prose.length ? langOf(prose.map((t) => t.textContent).join('\n')) : null
      const id = 'a:' + prose.map((t) => t.getAttribute('data-native-chat-find-entry')).join('|')
      if (!orig && !states.has(id)) {
        tabs?.remove()
        continue
      }
      if (!states.has(id)) states.set(id, { sel: orig, orig, tr: null, items: null })
      const rec = states.get(id)
      if (!tabs || tabs.dataset.id !== id) {
        tabs?.remove()
        tabs = makeTabs('otr-turn', [['en', 'EN'], ['zh', 'ZH']], (k) => choose(m, tabs, id, k, false))
        tabs.dataset.id = id
        m.append(tabs)
        paintTabs(tabs, rec)
      }
      render(m, prose, rec)
      const live = streaming(m)
      tabs.querySelectorAll('button').forEach((b) => {
        const dis = live && b.dataset.k !== rec.orig
        if (b.disabled !== dis) { b.disabled = dis; b.title = dis ? '还在输出，完了再翻译' : '' }
      })
      const mr = m.getBoundingClientRect()
      const tr = time.getBoundingClientRect()
      const left = `${Math.round(tr.right - mr.left + 14)}px`
      const top = `${Math.round(tr.top - mr.top + (tr.height - 17) / 2)}px`
      if (tabs.style.left !== left) tabs.style.left = left
      if (tabs.style.top !== top) tabs.style.top = top
    }
  }

  function scanUsers() {
    for (const m of document.querySelectorAll('[data-native-chat-message-author="user"]')) {
      if (!m.offsetParent) continue
      const b = bubbleOf(m)
      const txt = userTextOf(m)
      const id = 'u:' + (m.dataset.nativeChatMessageId || '')
      let tabs = m.querySelector(':scope > .otr-msg')
      // 只给英文消息加；已经加过的（state 在）不因为切换后文字变了而撤掉
      if (!b || id === 'u:' || (!states.has(id) && langOf(txt.textContent) !== 'en')) {
        tabs?.remove()
        continue
      }
      if (!states.has(id)) states.set(id, { sel: 'en', orig: 'en', tr: null, items: null })
      const rec = states.get(id)
      if (!tabs || tabs.dataset.id !== id) {
        tabs?.remove()
        tabs = makeTabs('otr-msg otr-turn', [['en', 'EN'], ['zh', 'ZH']], (k) => choose(m, tabs, id, k, true))
        tabs.dataset.id = id
        m.append(tabs)
        paintTabs(tabs, rec)
      }
      render(m, [txt], rec)
      // 挂在气泡外面的右上角（气泡上方、右边对齐）：气泡靠右，右边缘不随译文宽度变，标签就不会跟着跑
      const top = `${b.offsetTop - 19}px`
      const right = `${Math.max(0, m.clientWidth - (b.offsetLeft + b.offsetWidth))}px`
      if (tabs.style.top !== top) tabs.style.top = top
      if (tabs.style.right !== right) tabs.style.right = right
    }
  }

  function scan() {
    scanAgents()
    scanUsers()
  }

  ensureChips()
  scan()
  refreshStatus()
  let n = 0
  const timer = setInterval(() => {
    ensureChips()
    scan()
    if (++n % 20 === 0) refreshStatus() // 面板里刚配好 Key，最多 20 秒生效
  }, 1000)

  return () => {
    clearInterval(timer)
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('click', onClick, true)
    chips.forEach((c) => c.remove())
    document.querySelectorAll('.otr-chip,.otr-tabs,.otr-zh').forEach((el) => el.remove())
    document.querySelectorAll(`[${HIDE}]`).forEach((el) => el.removeAttribute(HIDE))
    style.remove()
  }
}
