'use strict';

const $ = (id) => document.getElementById(id);
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
let api;

const ICONS = {
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  again: '<path d="M4 12a8 8 0 1 1 2.4 5.7M4 20v-5h5"/>',
  repeat: '<path d="m17 3 3 3-3 3M4 11V9a3 3 0 0 1 3-3h13M7 21l-3-3 3-3M20 13v2a3 3 0 0 1-3 3H4"/>',
  clip: '<path d="M21 11.5 12.5 20a5 5 0 0 1-7-7l9-9a3.3 3.3 0 0 1 4.7 4.7l-9 9a1.7 1.7 0 0 1-2.4-2.4l8.3-8.3"/>',
  send: '<path d="M21 3 10.5 13.5M21 3l-7 18-3.5-7.5L3 10z"/>',
};

/* ---------- 小工具 ---------- */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((c) => c !== null && c !== false && c !== ''));
  return node;
}

function icon(name, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  if (className) svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.innerHTML = ICONS[name];
  return svg;
}

function avatar(name, small) {
  let hue = 0;
  for (const char of name) hue = (hue * 31 + char.codePointAt(0)) % 360;
  const node = h('span', { className: small ? 'avatar small' : 'avatar' }, Array.from(name)[0] || '?');
  node.style.setProperty('--h', hue);
  return node;
}

/* ---------- 弹簧：从当前值出发，可随时改目标，保留速度 ---------- */
class Spring {
  constructor(value, apply, precision = 0.5) {
    Object.assign(this, { value, apply, precision, velocity: 0 });
  }

  set(value) {
    cancelAnimationFrame(this.frame);
    this.value = value;
    this.velocity = 0;
    this.apply(value);
  }

  to(target, { damping = 1, response = 0.35, velocity, done } = {}) {
    cancelAnimationFrame(this.frame);
    if (reduceMotion.matches || document.hidden) {
      this.set(target);
      done?.();
      return;
    }
    if (velocity !== undefined) this.velocity = velocity;
    const stiffness = (2 * Math.PI / response) ** 2;
    const friction = 4 * Math.PI * damping / response;
    let last = performance.now();
    const step = (now) => {
      let remaining = Math.min(Math.max(now - last, 0) / 1000, 0.064);
      last = now;
      while (remaining > 0) {
        const dt = Math.min(remaining, 1 / 240);
        this.velocity += (-stiffness * (this.value - target) - friction * this.velocity) * dt;
        this.value += this.velocity * dt;
        remaining -= dt;
      }
      if (Math.abs(this.value - target) < this.precision && Math.abs(this.velocity) < this.precision * 10) {
        this.set(target);
        done?.();
        return;
      }
      this.apply(this.value);
      this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }
}

/* 浮层的出现与收起走同一条路径，中途可以反向 */
function reveal(node, render) {
  let open = false;
  const spring = new Spring(0, (p) => render(p), 0.002);
  return {
    get open() { return open; },
    show() {
      if (open) return;
      open = true;
      node.hidden = false;
      node.style.visibility = 'visible';
      node.style.pointerEvents = '';
      spring.to(1, { damping: 0.85, response: 0.32 });
    },
    hide() {
      if (!open) return;
      open = false;
      node.style.pointerEvents = 'none';
      spring.to(0, {
        response: 0.25,
        done: () => {
          if (node.classList.contains('popover')) node.style.visibility = 'hidden';
          else node.hidden = true;
        },
      });
    },
  };
}

function overlay(node) {
  const [scrim, sheet] = node.children;
  return reveal(node, (p) => {
    scrim.style.opacity = p;
    sheet.style.opacity = Math.min(1, p);
    sheet.style.transform = `translateY(${(1 - p) * 18}px) scale(${0.93 + p * 0.07})`;
  });
}

const project = (velocity, rate = 0.99) => (velocity / 1000) * rate / (1 - rate);

function velocityOf(history) {
  const first = history[0];
  const last = history[history.length - 1];
  return last.t > first.t ? (last.p - first.p) / (last.t - first.t) * 1000 : 0;
}

/* ---------- 分段控件 ---------- */
function segmented(root, onChange) {
  const buttons = [...root.querySelectorAll('button')];
  const thumb = h('span', { className: 'indicator' });
  root.prepend(thumb);
  let index = 0;
  let drag = null;
  const x = new Spring(0, (v) => { thumb.style.transform = `translateX(${v}px)`; });

  function place(animate, velocity) {
    const button = buttons[index];
    thumb.style.width = `${button.offsetWidth}px`;
    if (animate) x.to(button.offsetLeft, { damping: velocity ? 0.8 : 1, response: 0.3, velocity });
    else x.set(button.offsetLeft);
    buttons.forEach((b, i) => {
      b.setAttribute('aria-checked', i === index);
      b.tabIndex = i === index ? 0 : -1;
    });
  }

  function select(next, velocity) {
    const changed = next !== index;
    index = next;
    place(true, velocity);
    if (changed) onChange(buttons[index].dataset.value);
  }

  const indexAt = (clientX) => {
    const found = buttons.findIndex((b) => clientX < b.getBoundingClientRect().right);
    return found < 0 ? buttons.length - 1 : found;
  };

  root.addEventListener('pointerdown', (e) => {
    root.setPointerCapture(e.pointerId);
    drag = { start: e.clientX, from: x.value, onThumb: indexAt(e.clientX) === index, moved: false, history: [] };
  });
  root.addEventListener('pointermove', (e) => {
    if (!drag || !drag.onThumb) return;
    const delta = e.clientX - drag.start;
    if (!drag.moved && Math.abs(delta) < 6) return;
    drag.moved = true;
    const min = buttons[0].offsetLeft;
    const max = buttons[buttons.length - 1].offsetLeft;
    let position = drag.from + delta;
    const over = position < min ? position - min : position > max ? position - max : 0;
    if (over) position = position - over + (over * 40 * 0.55) / (40 + 0.55 * Math.abs(over));
    x.set(position);
    drag.history = [...drag.history.slice(-4), { p: position, t: e.timeStamp }];
  });
  root.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const { moved, history } = drag;
    drag = null;
    if (!moved) { select(indexAt(e.clientX)); return; }
    const velocity = velocityOf(history);
    const landing = x.value + project(velocity);
    const nearest = buttons
      .map((b, i) => [Math.abs(b.offsetLeft - landing), i])
      .sort((a, b) => a[0] - b[0])[0][1];
    select(nearest, velocity);
  });
  root.addEventListener('pointercancel', () => { drag = null; place(true); });
  buttons.forEach((b, i) => b.addEventListener('click', (e) => { if (e.detail === 0) select(i); }));
  root.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    select(Math.max(0, Math.min(buttons.length - 1, index + step)));
    buttons[index].focus();
  });
  new ResizeObserver(() => { if (!drag) place(false); }).observe(root);

  return {
    set(value) {
      index = buttons.findIndex((b) => b.dataset.value === value);
      place(true);
    },
  };
}

/* ---------- 时间 ---------- */
const pad = (n) => String(n).padStart(2, '0');
const toInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

function dayName(d) {
  const diff = Math.round((startOfDay(d) - startOfDay(new Date())) / 864e5);
  const near = { '-1': '昨天', 0: '今天', 1: '明天', 2: '后天' }[diff];
  if (near) return near;
  const year = d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}年`;
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 周${'日一二三四五六'[d.getDay()]}`;
}

function fromNow(d) {
  const seconds = (d - Date.now()) / 1000;
  if (seconds <= 0) return '马上';
  if (seconds < 60) return '不到 1 分钟后';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} 小时 ${minutes % 60} 分后` : `${hours} 小时后`;
  return `${Math.round(hours / 24)} 天后`;
}

function later(minutes) {
  const d = new Date(Date.now() + minutes * 60000);
  if (d.getSeconds() || d.getMilliseconds()) d.setMinutes(d.getMinutes() + 1, 0, 0);
  return d;
}

function nextClock(hour) {
  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  if (d <= new Date()) d.setDate(d.getDate() + 1);
  return d;
}

const PRESETS = {
  m5: { label: () => '5 分钟后', time: () => later(5) },
  h1: { label: () => '1 小时后', time: () => later(60) },
  night: { label: () => (nextClock(20).getDate() === new Date().getDate() ? '今晚 20:00' : '明晚 20:00'), time: () => nextClock(20) },
  morning: { label: () => (nextClock(9).getDate() === new Date().getDate() ? '今早 9:00' : '明早 9:00'), time: () => nextClock(9) },
};

/* ---------- 表单状态 ---------- */
const form = { contacts: [], files: [], repeat: '仅一次', preset: 'm5', editId: null };
let stash = null;
let state = { tasks: [], loading: false, contactsVersion: 0, wechat: '' };
let contacts = [];
let tab = 'pending';

const input = $('contactInput');
const message = $('message');
const when = $('when');

function snapshot() {
  return { ...form, contacts: [...form.contacts], files: [...form.files], message: message.value, when: when.value };
}

function restore(data) {
  Object.assign(form, {
    contacts: [...data.contacts], files: [...data.files], repeat: data.repeat, preset: data.preset, editId: data.editId,
  });
  message.value = data.message;
  when.value = data.when;
  input.value = '';
  repeatControl.set(form.repeat);
  renderChips();
  renderFiles();
  autosize();
  const editing = form.editId !== null;
  $('composerTitle').textContent = editing ? '修改任务' : '新消息';
  $('resetForm').hidden = !editing;
  document.querySelectorAll('.task').forEach((n) => n.classList.toggle('editing', Number(n.dataset.id) === form.editId));
  validate();
}

const blank = () => ({ contacts: [], files: [], repeat: '仅一次', preset: 'm5', editId: null, message: '', when: '' });

/* ---------- 收件人 ---------- */
const popover = $('popover');
const popoverMotion = reveal(popover, (p) => {
  popover.style.opacity = Math.min(1, p);
  popover.style.transform = `scale(${0.95 + p * 0.05}) translateY(${(p - 1) * 6}px)`;
});
let options = [];
let active = 0;

const normalize = (text) => text.toLowerCase().replace(/['\s]/g, '');

// 返回 [排序权重, 高亮起点, 高亮终点]；支持汉字、全拼和首字母
function match(name, syllables, query) {
  const plain = normalize(name);
  const at = plain.indexOf(query);
  if (at >= 0) {
    const rank = plain === query ? 0 : at === 0 ? 1 : 2;
    const exact = name.toLowerCase().indexOf(query);
    return exact >= 0 ? [rank, Array.from(name.slice(0, exact)).length, Array.from(name.slice(0, exact + query.length)).length] : [rank, 0, 0];
  }
  const initials = syllables.map((s) => Array.from(s)[0] || ' ').join('');
  const initial = initials.indexOf(query);
  if (initial === 0) return [3, 0, query.length];
  for (let i = 0; i < syllables.length; i++) {
    if (syllables.slice(i).join('').replace(/\s/g, '').startsWith(query)) {
      let covered = 0;
      let end = i;
      while (end < syllables.length && covered < query.length) covered += normalize(syllables[end++]).length;
      return [4, i, end];
    }
  }
  return initial > 0 ? [5, initial, initial + query.length] : null;
}

function renderOptions(keepActive) {
  const typed = input.value.trim();
  const query = normalize(typed);
  const found = [];
  for (const [name, syllables] of contacts) {
    const hit = query ? match(name, syllables, query) : [0, 0, 0];
    if (hit) found.push({ name, hit });
  }
  if (query) found.sort((a, b) => a.hit[0] - b.hit[0] || a.name.length - b.name.length);

  popover.textContent = '';
  options = [];
  const addOption = (name, label) => {
    const index = options.length;
    const selected = form.contacts.includes(name);
    const node = h('div', {
      className: 'option', id: `option${index}`, role: 'option', 'aria-selected': selected,
      onpointerdown: (e) => e.preventDefault(),
      onpointermove: () => setActive(index),
      onclick: () => toggleContact(name),
    }, avatar(name), h('span', { className: 'name' }, ...label), selected ? icon('check', 'check') : null);
    options.push({ name, node });
    popover.append(node);
  };

  if (found.length) {
    popover.append(h('div', { className: 'popover-note' }, query ? `${found.length} 个匹配` : `全部联系人 ${found.length}`));
    for (const { name, hit } of found) {
      const chars = Array.from(name);
      const [, from, to] = hit;
      addOption(name, to > from
        ? [chars.slice(0, from).join(''), h('mark', {}, chars.slice(from, to).join('')), chars.slice(to).join('')]
        : [name]);
    }
  }
  if (!contacts.length) {
    popover.append(h('div', { className: 'popover-empty' },
      state.loading ? `正在读取通讯录… 已找到 ${state.loadCount} 个` : '读取一次微信通讯录，之后打字就能选人。\n在后台完成，鼠标和键盘照常使用。',
      state.loading ? null : h('button', { className: 'btn subtle', onpointerdown: (e) => e.preventDefault(), onclick: loadContacts }, '读取通讯录')));
  } else if (!found.length) {
    popover.append(h('div', { className: 'popover-empty' }, '通讯录里没有匹配的人'));
  }
  if (typed && !found.some((f) => f.name === typed)) addOption(typed, [`直接使用“${typed}”`]);
  setActive(keepActive ? Math.min(active, options.length - 1) : 0);
}

function setActive(index) {
  active = Math.max(0, index);
  options.forEach((o, i) => o.node.classList.toggle('active', i === active));
  if (options[active]) input.setAttribute('aria-activedescendant', `option${active}`);
  else input.removeAttribute('aria-activedescendant');
}

function openPopover() {
  renderOptions();
  popover.scrollTop = 0;
  popoverMotion.show();
  input.setAttribute('aria-expanded', 'true');
}

function closePopover() {
  popoverMotion.hide();
  input.setAttribute('aria-expanded', 'false');
}

function toggleContact(name) {
  const at = form.contacts.indexOf(name);
  const typing = input.value.trim() !== '';
  if (at >= 0 && !typing) form.contacts.splice(at, 1);
  else if (at < 0) form.contacts.push(name);
  input.value = '';
  renderChips(at < 0 ? name : null);
  const top = popover.scrollTop;
  renderOptions(true);
  popover.scrollTop = typing ? 0 : top;
  validate();
}

function renderChips(fresh) {
  const box = $('chips');
  box.textContent = '';
  for (const name of form.contacts) {
    box.append(h('span', { className: name === fresh ? 'chip enter' : 'chip' }, avatar(name, true), h('span', {}, name),
      h('button', {
        'aria-label': `移除 ${name}`,
        onclick: (e) => {
          e.stopPropagation();
          form.contacts.splice(form.contacts.indexOf(name), 1);
          renderChips();
          if (popoverMotion.open) renderOptions(true);
          validate();
        },
      }, icon('x'))));
  }
  input.placeholder = form.contacts.length ? '继续添加…' : '输入姓名、拼音或首字母';
}

input.addEventListener('focus', openPopover);
input.addEventListener('click', () => { if (!popoverMotion.open) openPopover(); });
input.addEventListener('blur', closePopover);
input.addEventListener('input', () => { popoverMotion.show(); popover.scrollTop = 0; renderOptions(); });
input.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!popoverMotion.open) { openPopover(); return; }
    setActive((active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % (options.length || 1));
    options[active]?.node.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && !e.ctrlKey) {
    e.preventDefault();
    if (popoverMotion.open && options[active]) toggleContact(options[active].name);
  } else if (e.key === 'Escape') {
    closePopover();
  } else if (e.key === 'Backspace' && !input.value && form.contacts.length) {
    form.contacts.pop();
    renderChips();
    renderOptions();
    validate();
  }
});
popover.addEventListener('pointerdown', (e) => e.preventDefault());
$('tokenfield').addEventListener('click', (e) => { if (!e.target.closest('button')) input.focus(); });

async function loadContacts() {
  const result = await api.load_contacts();
  if (!result.ok) toast(result.error);
}

function renderContactsMeta() {
  const meta = $('contactsMeta');
  const refresh = (text) => h('button', { className: 'link', onclick: loadContacts }, text);
  if (state.loading) meta.replaceChildren(`正在后台读取通讯录，已找到 ${state.loadCount} 个`);
  else if (state.contactError) meta.replaceChildren(`读取失败：${state.contactError} `, refresh('重试'));
  else if (!contacts.length) meta.replaceChildren('还没有读取通讯录 ', refresh('现在读取'));
  else meta.replaceChildren(`通讯录 ${contacts.length} 人 · ${dayName(new Date(state.contactsAt))}更新 `, refresh('刷新'));
}

/* ---------- 内容与附件 ---------- */
function autosize() {
  message.style.height = 'auto';
  message.style.height = `${message.scrollHeight}px`;
}
message.addEventListener('input', () => { autosize(); validate(); });

const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

function addFiles(files) {
  let added = 0;
  for (const file of files) {
    if (file.missing || form.files.some((f) => f.path === file.path)) continue;
    form.files.push({ ...file, fresh: true });
    added++;
  }
  if (added) { renderFiles(); validate(); }
}

function renderFiles() {
  const box = $('attachments');
  box.textContent = '';
  for (const file of form.files) {
    const thumb = h('span', { className: 'thumb' }, file.thumb ? '' : (file.name.split('.').pop() || '').slice(0, 4));
    if (file.thumb) thumb.style.backgroundImage = `url("${file.thumb}")`;
    box.append(h('div', { className: file.fresh ? 'file enter' : 'file', title: file.path }, thumb,
      h('div', { className: 'meta' }, h('div', {}, file.name), h('small', {}, file.missing ? '文件找不到了' : sizeText(file.size))),
      h('button', {
        className: 'icon-btn remove', 'aria-label': `移除 ${file.name}`,
        onclick: () => { form.files.splice(form.files.indexOf(file), 1); renderFiles(); validate(); },
      }, icon('x'))));
    delete file.fresh;
  }
}

$('addFiles').addEventListener('click', async () => addFiles(await api.pick_files()));

let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; $('dropzone').hidden = false; } });
addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) $('dropzone').hidden = true; });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; $('dropzone').hidden = true; });

/* ---------- 时间与校验 ---------- */
const repeatControl = segmented($('repeat'), (value) => { form.repeat = value; validate(); });

for (const key of Object.keys(PRESETS)) {
  $('presets').append(h('button', { className: 'preset', 'data-key': key, onclick: () => { form.preset = key; validate(); } }));
}
when.addEventListener('input', () => { form.preset = null; validate(); });

function validate() {
  if (form.preset) when.value = toInput(PRESETS[form.preset].time());
  for (const button of $('presets').children) {
    button.textContent = PRESETS[button.dataset.key].label();
    button.classList.toggle('on', button.dataset.key === form.preset);
    button.setAttribute('aria-pressed', button.dataset.key === form.preset);
  }
  const date = when.value ? new Date(when.value) : null;
  const future = date && date > new Date();
  const preview = $('whenPreview');
  preview.classList.toggle('bad', !future);
  preview.textContent = !date ? '请选择发送时间'
    : !future ? '这个时间已经过去了'
      : form.repeat === '每天' ? `每天 ${clock(date)} 发送，第一次是${dayName(date)}（${fromNow(date)}）`
        : `${dayName(date)} ${clock(date)} 发送 · ${fromNow(date)}`;

  const missing = [];
  if (!form.contacts.length) missing.push(['收件人', 'fieldTo']);
  if (!message.value.trim() && !form.files.length) missing.push(['内容', 'fieldContent']);
  if (!future) missing.push(['将来的时间', 'fieldTime']);
  $('missing').textContent = missing.length ? `还差：${missing.map((m) => m[0]).join('、')}` : 'Ctrl + Enter 快速安排';
  const submit = $('submit');
  submit.setAttribute('aria-disabled', missing.length > 0);
  submit.textContent = form.editId !== null ? '保存修改'
    : form.contacts.length > 1 ? `安排发送给 ${form.contacts.length} 人` : '安排发送';
  return missing;
}

let submitting = false;
async function submit() {
  const missing = validate();
  if (missing.length) {
    const field = $(missing[0][1]);
    field.classList.remove('nudge');
    void field.offsetWidth;
    field.classList.add('nudge');
    setTimeout(() => field.classList.remove('nudge'), 700);
    field.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    if (missing[0][1] === 'fieldTo') input.focus();
    if (missing[0][1] === 'fieldContent') message.focus();
    return;
  }
  if (submitting) return;
  submitting = true;
  try {
    const result = await api.save_task({
      contacts: form.contacts, message: message.value, paths: form.files.map((f) => f.path),
      when: when.value, repeat: form.repeat, editId: form.editId,
    });
    if (!result.ok) { toast(result.error); return; }
    const date = new Date(when.value);
    const who = form.contacts.length > 1 ? `${form.contacts[0]} 等 ${form.contacts.length} 人` : form.contacts[0];
    const verb = form.editId !== null ? '已保存' : '已安排';
    const next = form.editId !== null && stash ? stash : blank();
    stash = null;
    restore(next);
    tabControl.set('pending');
    showTab('pending');
    toast(`${verb}：${dayName(date)} ${clock(date)} 发给 ${who}`);
  } finally {
    submitting = false;
  }
}

$('submit').addEventListener('click', submit);
addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); submit(); } });
$('resetForm').addEventListener('click', () => { const back = stash || blank(); stash = null; restore(back); });
$('testContact').addEventListener('click', () => {
  if (!form.contacts.includes('文件传输助手')) form.contacts.push('文件传输助手');
  if (!message.value.trim()) message.value = '这是一条定时发送测试消息';
  form.preset = null;
  when.value = toInput(later(1));
  renderChips('文件传输助手');
  autosize();
  validate();
});

/* ---------- 任务列表 ---------- */
let listKey = '';
let seen = null;

async function loadIntoForm(task, editing) {
  const files = await api.describe_files(task.files.map((f) => f.path));
  if (form.editId === null) stash = snapshot();
  const past = new Date(task.when) <= new Date();
  restore({
    contacts: [task.contact], files, message: task.message, repeat: task.repeat,
    editId: editing ? task.id : null,
    preset: !editing || past ? 'm5' : null,
    when: task.when.slice(0, 16),
  });
  $('composerScroll').scrollTo({ top: 0, behavior: 'smooth' });
  if (!editing) toast('内容已填好，确认时间后安排发送');
}

async function remove(ids, text) {
  if (ids.includes(form.editId)) $('resetForm').click();
  const token = await api.delete_tasks(ids);
  toast(text, async () => { await api.undo_delete(token); });
}

function statusTag(task) {
  const s = task.status;
  if (s.startsWith('发送失败')) return h('span', { className: 'tag error' }, s);
  if (s.startsWith('已操作发送')) return h('span', { className: 'tag ok', title: '程序无法确认是否送达' }, icon('check'), task.enabled ? '上次已发出' : '已发出');
  if (s.startsWith('正在发送')) return h('span', { className: 'tag warn' }, state.sending ? '正在发送' : '发送被中断，请到微信确认');
  if (s !== '等待发送') return h('span', { className: 'tag' }, s);
  return null;
}

function taskCard(task) {
  const date = new Date(task.when);
  const action = (name, label, run, extra = '') => h('button', { className: `icon-btn ${extra}`, title: label, 'aria-label': `${label}：${task.contact}`, onclick: run }, icon(name));
  const missing = task.enabled && task.files.some((f) => f.missing);
  const soon = task.enabled && date - Date.now() < 36e5;
  return h('article', { className: 'card task', 'data-id': task.id },
    avatar(task.contact),
    h('div', { className: 'task-main' },
      h('div', { className: 'task-top' }, h('strong', {}, task.contact), h('time', { dateTime: task.when }, clock(date))),
      h('div', { className: 'task-text' }, task.message || task.files.map((f) => f.name).join('、')),
      h('div', { className: 'task-foot' },
        h('div', { className: 'tags' },
          task.enabled ? h('span', { className: soon ? 'tag soon' : 'tag' }, fromNow(date)) : h('span', { className: 'tag' }, dayName(date)),
          task.repeat === '每天' ? h('span', { className: 'tag' }, icon('repeat'), '每天') : null,
          task.files.length ? h('span', { className: 'tag', title: task.files.map((f) => f.name).join('\n') }, icon('clip'), String(task.files.length)) : null,
          missing ? h('span', { className: 'tag warn' }, '附件找不到了') : null,
          statusTag(task)),
        task.enabled ? action('edit', '修改', () => loadIntoForm(task, true)) : action('again', '再发一次', () => loadIntoForm(task, false)),
        action('trash', '删除', () => remove([task.id], `已删除给 ${task.contact} 的任务`), 'remove'))));
}

function emptyState() {
  if (tab === 'history') {
    return h('div', { className: 'empty' }, h('h3', {}, '还没有记录'), h('p', {}, '发送过、取消过的任务会出现在这里。'));
  }
  return h('div', { className: 'empty' },
    h('div', { className: 'art' }, icon('send')),
    h('h3', {}, '没有排队的消息'),
    h('p', {}, '选好收件人、写点内容、定个时间。发送前 10 秒可以在这里反悔。'));
}

function renderList() {
  const pending = state.tasks.filter((t) => t.enabled);
  const history = state.tasks.filter((t) => !t.enabled);
  $('pendingCount').textContent = pending.length || '';
  const shown = tab === 'pending' ? pending : history;
  $('clearHistory').hidden = !(tab === 'history' && history.length);
  const key = JSON.stringify([tab, shown, Math.floor(Date.now() / 60000), !!state.sending]);
  if (key === listKey) return;
  listKey = key;

  const list = $('list');
  const old = new Set([...list.querySelectorAll('.task')].map((n) => n.dataset.id));
  const fragment = document.createDocumentFragment();
  let group = '';
  for (const task of shown) {
    const day = dayName(new Date(task.when));
    if (tab === 'pending' && day !== group) {
      group = day;
      fragment.append(h('div', { className: 'group-title' }, day));
    }
    const card = taskCard(task);
    if (seen && !old.has(String(task.id))) card.classList.add('enter');
    if (task.id === form.editId) card.classList.add('editing');
    fragment.append(card);
  }
  if (!shown.length) fragment.append(emptyState());
  else if (tab === 'history') fragment.append(h('p', { className: 'footnote' }, '“已发出”表示程序完成了发送操作，是否送达请在微信里确认。'));
  list.replaceChildren(fragment);
}

function showTab(value) {
  tab = value;
  listKey = '';
  renderList();
}
const tabControl = segmented($('tabs'), showTab);
$('clearHistory').addEventListener('click', () => remove(state.tasks.filter((t) => !t.enabled).map((t) => t.id), '记录已清空'));

/* ---------- 提示条：可向下甩掉 ---------- */
const toastNode = $('toast');
const toastY = new Spring(90, (y) => {
  toastNode.style.transform = `translateY(${y}px)`;
  toastNode.style.opacity = Math.max(0, 1 - Math.abs(y) / 90);
});
let toastTimer;
let toastDrag = null;

function hideToast(velocity) {
  clearTimeout(toastTimer);
  toastY.to(90, { response: 0.3, velocity, done: () => { toastNode.hidden = true; } });
}

function toast(text, undo) {
  clearTimeout(toastTimer);
  const button = toastNode.querySelector('button');
  toastNode.querySelector('span').textContent = text;
  button.hidden = !undo;
  button.onclick = async () => { hideToast(); await undo(); };
  toastNode.hidden = false;
  toastY.to(0, { damping: 0.8, response: 0.35 });
  const wait = () => { toastTimer = setTimeout(() => (toastNode.matches(':hover') ? wait() : hideToast()), undo ? 7000 : 3500); };
  wait();
}

toastNode.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button')) return;
  toastNode.setPointerCapture(e.pointerId);
  toastDrag = { start: e.clientY, from: toastY.value, history: [{ p: toastY.value, t: e.timeStamp }] };
  toastY.set(toastY.value);
});
toastNode.addEventListener('pointermove', (e) => {
  if (!toastDrag) return;
  let y = toastDrag.from + e.clientY - toastDrag.start;
  if (y < 0) y = (y * 30 * 0.55) / (30 + 0.55 * Math.abs(y));
  toastY.set(y);
  toastDrag.history = [...toastDrag.history.slice(-4), { p: y, t: e.timeStamp }];
});
toastNode.addEventListener('pointerup', () => {
  if (!toastDrag) return;
  const velocity = velocityOf(toastDrag.history);
  toastDrag = null;
  if (toastY.value + project(velocity) > 40) hideToast(velocity);
  else toastY.to(0, { damping: 0.8, response: 0.35, velocity });
});

/* ---------- 倒计时与退出确认 ---------- */
const countdownLayer = overlay($('countdown'));
const closeLayer = overlay($('closeSheet'));
let countdownEnd = 0;
let countdownTotal = 10;
let ringFrame = 0;

function drawRing() {
  const left = Math.max(0, (countdownEnd - performance.now()) / 1000);
  $('cdSeconds').textContent = Math.ceil(left);
  $('ringBar').style.strokeDashoffset = 282.74 * (1 - Math.min(1, left / countdownTotal));
  ringFrame = countdownLayer.open ? requestAnimationFrame(drawRing) : 0;
}

let dismissedUntil = 0; // 点了取消/推迟后，忽略还在路上的旧状态

function renderCountdown() {
  const data = performance.now() < dismissedUntil ? null : state.countdown;
  if (!data) { countdownLayer.hide(); return; }
  countdownEnd = performance.now() + data.remaining * 1000;
  countdownTotal = data.total;
  const names = data.contacts;
  const who = names.length > 2 ? `${names.slice(0, 2).join('、')} 等 ${names.length} 人` : names.join('、');
  $('cdTitle').textContent = `即将发给 ${who}`;
  const late = Date.now() - new Date(data.scheduled) > 6e4;
  $('cdSub').textContent = late
    ? `原定${dayName(new Date(data.scheduled))} ${clock(new Date(data.scheduled))}，已经过了时间。要现在补发吗？倒计时结束会自动发送。`
    : '发送在后台进行，不会打断你手上的事。';
  closePopover();
  countdownLayer.show();
  if (!ringFrame) drawRing();
}

document.querySelectorAll('[data-countdown]').forEach((b) => b.addEventListener('click', async () => {
  const kind = b.dataset.countdown;
  dismissedUntil = performance.now() + 900;   // 按下即收起，不等后台回应
  countdownLayer.hide();
  await api.countdown_action(kind);
  if (kind === 'now') toast('正在发送…');
  if (kind === 'cancel') toast('已取消这次发送');
  if (kind === 'postpone') toast('已推迟 5 分钟');
}));
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', async () => {
  closeLayer.hide();
  state.closeRequested = false;
  await api.close_action(b.dataset.close);
}));

$('keepAwake').addEventListener('change', (e) => api.set_keep_awake(e.target.checked));
$('flowSwitch').addEventListener('change', (e) => {
  window.flowBackground.setEnabled(e.target.checked);
  api.set_flow(e.target.checked);
});

/* ---------- 与后台同步 ---------- */
function noticeResults() {
  const now = new Map(state.tasks.map((t) => [t.id, `${t.status}|${t.when}`]));
  if (seen) {
    const changed = state.tasks.filter((t) => seen.has(t.id) && seen.get(t.id) !== now.get(t.id));
    const failed = changed.filter((t) => t.status.startsWith('发送失败'));
    const sent = changed.filter((t) => t.status.startsWith('已操作发送'));
    if (failed.length) toast(`${failed[0].contact}：${failed[0].status}`);
    else if (sent.length) toast(`已发给 ${sent.map((t) => t.contact).join('、')}，请到微信确认`);
  }
  return now;
}

async function sync() {
  const next = await api.get_state();
  const version = state.contactsVersion;
  state = next;
  if (next.contactsVersion !== version) {
    contacts = await api.get_contacts();
    if (popoverMotion.open) renderOptions(true);
  } else if (popoverMotion.open && next.loading && !contacts.length) {
    renderOptions(true);
  }

  const status = $('wxStatus');
  status.className = `pill ${next.wechat ? 'on' : 'off'}`;
  status.lastElementChild.textContent = { open: '微信已就绪', tray: '微信已就绪（在托盘）' }[next.wechat] || '没找到微信，请打开并登录';
  status.title = next.wechat ? '读取和发送都在后台进行（不代表已验证登录状态）' : '';
  $('keepAwake').checked = next.keepAwake;
  $('flowSwitch').checked = next.flow;
  window.flowBackground.setEnabled(next.flow);
  window.flowBackground.setBusy(!!next.sending);

  const metaKey = JSON.stringify([next.loading, next.loadCount, next.contactError, contacts.length, next.contactsAt]);
  if ($('contactsMeta').dataset.key !== metaKey) {
    $('contactsMeta').dataset.key = metaKey;
    renderContactsMeta();
  }

  addFiles(next.dropped);
  const results = noticeResults();
  if (form.editId !== null && !next.tasks.some((t) => t.id === form.editId && t.enabled)
      && seen?.get(form.editId) !== results.get(form.editId)) {
    $('resetForm').click();
  }
  renderList();
  seen = results;
  renderCountdown();
  $('sendingBanner').hidden = !next.sending;
  $('sendingBanner').lastElementChild.textContent = `正在后台发给 ${next.sending}，你可以继续做别的`;
  if (next.closeRequested) closeLayer.show();
  else closeLayer.hide();
}

async function loop() {
  try { await sync(); } catch (error) { console.error(error); }
  setTimeout(loop, 400);
}

let started = false;
function start() {
  if (started || !window.pywebview?.api?.get_state) return;
  started = true;
  api = window.pywebview.api;
  api.style_title_bar();
  restore(blank());
  tabControl.set('pending');
  setInterval(validate, 1000);
  loop();
}

addEventListener('pywebviewready', start);
start();
