import base64
import ctypes
import io
import json
import os
import sqlite3
import struct
import sys
import threading
import time
import zlib
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import Path

import webview
import win32api
import win32clipboard
import win32con
import win32event
import win32gui
import win32process
import uiautomation as auto
from PIL import Image
from pypinyin import lazy_pinyin

BASE = Path(os.environ.get('LOCALAPPDATA', str(Path.home()))) / 'WeChatScheduler'
BASE.mkdir(parents=True, exist_ok=True)
DB = BASE / 'tasks.sqlite3'

TITLE = '微信定时发送'
RESOURCES = Path(getattr(sys, '_MEIPASS', Path(__file__).resolve().parent))
COUNTDOWN = 10          # 发送前留给用户反悔的秒数
POSTPONE_MINUTES = 5
HISTORY_LIMIT = 100
PASTE_ATTEMPTS = 3
OFFSCREEN = -20000       # 读取托盘里的微信时，把窗口临时放到这个看不见的位置


def clipboard_text(value):
    win32clipboard.OpenClipboard()
    try:
        win32clipboard.EmptyClipboard()
        win32clipboard.SetClipboardText(value, win32con.CF_UNICODETEXT)
    finally:
        win32clipboard.CloseClipboard()


def drop_payload(paths):
    # DROPFILES header followed by double-NUL-terminated UTF-16 paths.
    return struct.pack('<IiiII', 20, 0, 0, 0, 1) + ('\0'.join(paths) + '\0\0').encode('utf-16le')


def clipboard_files(paths):
    win32clipboard.OpenClipboard()
    try:
        win32clipboard.EmptyClipboard()
        win32clipboard.SetClipboardData(win32con.CF_HDROP, drop_payload(paths))
    finally:
        win32clipboard.CloseClipboard()


def find_wechat():
    windows = []
    def collect(hwnd, _):
        if (win32gui.IsWindowVisible(hwnd)
                and win32gui.GetWindowText(hwnd).strip() in ('微信', 'WeChat')):
            windows.append(hwnd)
    win32gui.EnumWindows(collect, None)
    return windows[0] if windows else None


# 读取通讯录只给微信窗口发消息，不移动真实鼠标、不抢焦点。
# 不要改用 UIA 的 SetScrollPercent / Scroll：微信 3.9 收到后会把自己弹到最前面。
def post_click(hwnd, control):
    rect = control.BoundingRectangle
    x, y = win32gui.ScreenToClient(hwnd, (rect.xcenter(), rect.ycenter()))
    where = win32api.MAKELONG(x & 0xFFFF, y & 0xFFFF)
    for message, wparam in ((win32con.WM_MOUSEMOVE, 0), (win32con.WM_LBUTTONDOWN, win32con.MK_LBUTTON),
                            (win32con.WM_LBUTTONUP, 0)):
        win32gui.PostMessage(hwnd, message, wparam, where)


def post_wheel(hwnd, control, notches):
    rect = control.BoundingRectangle
    where = win32api.MAKELONG(rect.xcenter() & 0xFFFF, rect.ycenter() & 0xFFFF)     # 滚轮消息用屏幕坐标
    delta = 120 if notches > 0 else -120
    for _ in range(abs(notches)):       # 微信每条消息只滚一格，忽略数值大小
        win32gui.PostMessage(hwnd, win32con.WM_MOUSEWHEEL, win32api.MAKELONG(0, delta & 0xFFFF), where)


def restore_quietly(hwnd):
    """把最小化的微信展开到所有窗口下面，不让它抢走焦点。"""
    previous = win32gui.GetForegroundWindow()
    user32 = ctypes.windll.user32
    locked = user32.LockSetForegroundWindow(1)      # 仅当本程序在前台时有效
    try:
        win32gui.ShowWindow(hwnd, win32con.SW_SHOWNOACTIVATE)
        win32gui.SetWindowPos(hwnd, win32con.HWND_BOTTOM, 0, 0, 0, 0,
                              win32con.SWP_NOMOVE | win32con.SWP_NOSIZE | win32con.SWP_NOACTIVATE)
        time.sleep(0.8)
    finally:
        if locked:
            user32.LockSetForegroundWindow(2)
    if win32gui.GetForegroundWindow() == hwnd and previous:
        try:
            win32gui.SetForegroundWindow(previous)
        except win32gui.error:
            pass


def find_wechat_in_tray():
    windows = []
    def collect(hwnd, _):
        if win32gui.GetClassName(hwnd) == 'WeChatMainWndForPC' and not win32gui.IsWindowVisible(hwnd):
            windows.append(hwnd)
    win32gui.EnumWindows(collect, None)
    return windows[0] if windows else None


def move_window(hwnd, x, y):
    win32gui.SetWindowPos(hwnd, 0, x, y, 0, 0,
                          win32con.SWP_NOSIZE | win32con.SWP_NOZORDER | win32con.SWP_NOACTIVATE)


def rescue_offscreen(hwnd):
    """上次读取中途被强行结束时，微信可能还停在屏幕外，挪回来。"""
    if not hwnd:
        return
    set_activatable(hwnd, True)
    if not win32gui.IsIconic(hwnd) and win32gui.GetWindowRect(hwnd)[0] <= OFFSCREEN + 5000:
        move_window(hwnd, 200, 120)


def set_activatable(hwnd, allowed):
    """微信收到点击消息时会抢焦点；借用期间给它加上“不可激活”属性就不会了。"""
    style = win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
    wanted = style & ~win32con.WS_EX_NOACTIVATE if allowed else style | win32con.WS_EX_NOACTIVATE
    if wanted != style:
        win32gui.SetWindowLong(hwnd, win32con.GWL_EXSTYLE, wanted)


def user_clicked_on(hwnd):
    if not win32api.GetAsyncKeyState(win32con.VK_LBUTTON) & 0x8000:
        return False
    under = win32gui.WindowFromPoint(win32api.GetCursorPos())
    return bool(under) and win32gui.GetAncestor(under, win32con.GA_ROOT) == hwnd


@contextmanager
def borrowed_window(hwnd):
    """借用微信窗口做后台操作（它可以在后台、最小化或托盘里），用完恢复原状。

    交出一个 check 函数：操作途中用户自己点开了微信，就立刻把窗口还给用户。
    """
    hidden = not win32gui.IsWindowVisible(hwnd)
    minimized = bool(win32gui.IsIconic(hwnd))
    home = None
    returned = False

    def check():
        nonlocal returned
        if returned:
            return
        if (hidden and win32gui.GetForegroundWindow() == hwnd) or user_clicked_on(hwnd):
            set_activatable(hwnd, True)
            if home:
                move_window(hwnd, *home)
            returned = True

    try:
        set_activatable(hwnd, False)
        if hidden and not minimized:        # 托盘：移到屏幕外再显示，用户看不到
            home = win32gui.GetWindowRect(hwnd)[:2]
            move_window(hwnd, OFFSCREEN, OFFSCREEN)
            win32gui.ShowWindow(hwnd, win32con.SW_SHOWNA)
            time.sleep(0.8)
        elif minimized:
            restore_quietly(hwnd)
        yield check
    finally:
        if not returned:
            if hidden:
                win32gui.ShowWindow(hwnd, win32con.SW_HIDE)
                if home:
                    move_window(hwnd, *home)
            elif minimized:
                win32gui.ShowWindow(hwnd, win32con.SW_SHOWMINNOACTIVE)
        set_activatable(hwnd, True)


def read_address_book(hwnd, report):
    excluded = {'新的朋友', '群聊', '标签', '公众号', '企业微信联系人'}
    with auto.UIAutomationInitializerInThread():
        with borrowed_window(hwnd) as give_back_if_wanted:
            root = auto.ControlFromHandle(hwnd)
            if root is None:
                raise RuntimeError('微信窗口已经关闭')
            listing = root.ListControl(Name='联系人', searchDepth=12)
            switched = False
            if not listing.Exists(0.5, 0.1):
                button = root.ButtonControl(Name='通讯录', searchDepth=8)
                if not button.Exists(0.5, 0.1):
                    raise RuntimeError('无法找到微信通讯录按钮')
                post_click(hwnd, button)
                switched = True
                if not listing.Exists(3, 0.2):
                    raise RuntimeError('无法打开微信通讯录，请确认微信已登录')
            scroll = listing.GetScrollPattern()
            scrollable = bool(scroll and scroll.VerticallyScrollable)
            position = lambda: scroll.VerticalScrollPercent if scrollable else 0     # 只读取，不会抢焦点
            names = set()

            def collect():
                give_back_if_wanted()
                for item in listing.GetChildren():
                    if item.ControlTypeName == 'ListItemControl':
                        name = item.Name.strip()
                        if name and name not in excluded:   # 空名字的行是 A、B、C 分组标题
                            names.add(name)

            def settle():
                # 微信是平滑滚动的，没停稳就读会漏人
                last, same = position(), 0
                for _ in range(40):
                    time.sleep(0.03)
                    now = position()
                    same = same + 1 if now == last else 0
                    last = now
                    if same >= 2:
                        break
                return last

            def sweep(notches, reading=False, until=None):
                stuck = 0
                for step in range(800):
                    if reading:
                        collect()
                        if step % 3 == 0:
                            report(set(names))
                    if not scrollable or stuck >= 4 or (until and until(position())):
                        return
                    before = position()
                    post_wheel(hwnd, listing, notches)
                    stuck = stuck + 1 if settle() == before else 0

            previous = position()
            try:
                sweep(8, until=lambda p: p <= 0.001)
                sweep(-5, reading=True)     # 向下读一遍
                sweep(5, reading=True)      # 回到顶部时再读一遍
                if not root.ListControl(Name='联系人', searchDepth=12).Exists(0.5, 0.1):
                    raise RuntimeError('读取被打断了（微信里切换了页面），请再试一次')
                report(set(names))
                return names
            finally:
                if previous > 0.001:
                    sweep(-5, until=lambda p: p >= previous - 0.005)
                chats = root.ButtonControl(Name='聊天', searchDepth=8)
                if switched and chats.Exists(0.5, 0.1):
                    post_click(hwnd, chats)


# ---------- 后台发送：只给微信窗口发消息，每一步都核对结果 ----------
def type_text(hwnd, text):
    data = text.replace('\n', '\u2028').encode('utf-16-le')     # U+2028 在输入框里是换行
    for i in range(0, len(data), 2):
        win32gui.PostMessage(hwnd, win32con.WM_CHAR, int.from_bytes(data[i:i + 2], 'little'), 1)
        time.sleep(0.005)


def tap_key(hwnd, key):
    scan = win32api.MapVirtualKey(key, 0)
    win32gui.PostMessage(hwnd, win32con.WM_KEYDOWN, key, 1 | scan << 16)
    win32gui.PostMessage(hwnd, win32con.WM_KEYUP, key, 1 | scan << 16 | 3 << 30)


def paste(hwnd, arrived, seconds):
    """只让微信那个线程认为 Ctrl 按着，不影响用户真实的键盘。

    微信卡顿时很晚才处理按键，所以要等内容出现（arrived）或超时才松开 Ctrl。
    """
    user32 = ctypes.windll.user32
    theirs = win32process.GetWindowThreadProcessId(hwnd)[0]
    mine = win32api.GetCurrentThreadId()
    attached = user32.AttachThreadInput(mine, theirs, True)
    before = (ctypes.c_ubyte * 256)()
    user32.GetKeyboardState(before)
    pressed = (ctypes.c_ubyte * 256)(*before)
    pressed[win32con.VK_CONTROL] = pressed[win32con.VK_LCONTROL] = 0x80
    user32.SetKeyboardState(pressed)
    try:
        tap_key(hwnd, ord('V'))
        time.sleep(0.5)
        wait_until(arrived, seconds)
    finally:
        user32.SetKeyboardState(before)
        if attached:
            user32.AttachThreadInput(mine, theirs, False)


@contextmanager
def borrowed_clipboard():
    """粘贴要借用剪贴板，用完把用户原来的文字、文件或图片放回去。"""
    saved = {}
    win32clipboard.OpenClipboard()
    try:
        for kind in (win32con.CF_UNICODETEXT, win32con.CF_HDROP, win32con.CF_DIB):
            if win32clipboard.IsClipboardFormatAvailable(kind):
                saved[kind] = win32clipboard.GetClipboardData(kind)
    finally:
        win32clipboard.CloseClipboard()
    try:
        yield
    finally:
        if win32con.CF_HDROP in saved:
            saved[win32con.CF_HDROP] = drop_payload(saved[win32con.CF_HDROP])
        win32clipboard.OpenClipboard()
        try:
            win32clipboard.EmptyClipboard()
            for kind, value in saved.items():
                win32clipboard.SetClipboardData(kind, value)
        finally:
            win32clipboard.CloseClipboard()


def typed(edit):
    return edit.GetValuePattern().Value.replace('\r\n', '\n').replace('\r', '\n').replace('\u2028', '\n')


def wait_until(condition, seconds=3.0):
    end = time.monotonic() + seconds
    while not condition():
        if time.monotonic() > end:
            return False
        time.sleep(0.15)
    return True


def describe_input(value):
    """发送失败时写进状态里，说明输入框里实际是什么。"""
    files = value.count('\ufffc')
    text = value.replace('\ufffc', '')
    parts = [f'{files} 个附件'] if files else []
    if text:
        parts.append(f'{len(text)} 个字“{text[:20]}{"…" if len(text) > 20 else ""}”')
    return '、'.join(parts) or '空的'


def clear_input(hwnd, edit):
    for _ in range(3):
        length = len(typed(edit))
        if not length:
            return
        tap_key(hwnd, win32con.VK_END)
        for _ in range(length + 3):
            tap_key(hwnd, win32con.VK_DELETE)
            tap_key(hwnd, win32con.VK_BACK)
            time.sleep(0.004)
        time.sleep(0.4)


def search_results(control, depth=0):
    if depth > 10:
        return None
    for child in control.GetChildren():
        if child.ControlTypeName == 'ListControl':
            if 'SEARCH_RESULT' in child.Name:
                return child
        else:
            found = search_results(child, depth + 1)
            if found:
                return found
    return None


def open_chat(hwnd, root, contact):
    """打开和 contact 的聊天并返回输入框。输入框的名字就是聊天对象，对不上就不发。"""
    tab = root.ButtonControl(Name='聊天', searchDepth=8)
    if not tab.Exists(1, 0.2):
        raise RuntimeError('无法操作微信窗口，请确认微信已登录')
    post_click(hwnd, tab)
    time.sleep(0.6)
    chat = root.EditControl(Name=contact, searchDepth=15)
    if contact != '搜索' and chat.Exists(0.5, 0.1):
        return chat
    box = root.EditControl(Name='搜索', searchDepth=10)
    if not box.Exists(1, 0.2):
        raise RuntimeError('找不到微信的搜索框')
    post_click(hwnd, box)
    time.sleep(0.4)
    clear_input(hwnd, box)
    type_text(hwnd, contact)
    time.sleep(1.2)
    results = search_results(root)
    hit = results and next((item for item in results.GetChildren()
                            if item.ControlTypeName == 'ListItemControl' and item.Name == contact), None)
    if hit:
        post_click(hwnd, hit)
        if chat.Exists(2.5, 0.2):
            return chat
    tap_key(hwnd, win32con.VK_ESCAPE)
    raise RuntimeError(f'微信里没有找到名称完全是“{contact}”的聊天，未发送')


def send_task(contact, text, paths):
    missing = [p for p in paths if not os.path.isfile(p)]
    if missing:
        raise RuntimeError('文件不存在：' + '、'.join(missing))
    hwnd = find_wechat() or find_wechat_in_tray()
    if not hwnd:
        raise RuntimeError('没有找到微信，请打开并登录电脑版微信')

    def user_is_busy_in_wechat():
        idle = (win32api.GetTickCount() - win32api.GetLastInputInfo()) / 1000
        return win32gui.GetForegroundWindow() == hwnd and idle < 8

    if not wait_until(lambda: not user_is_busy_in_wechat(), 120):
        raise RuntimeError('你一直在使用微信，为避免打断，这次没有发送')
    text = text.replace('\r\n', '\n').replace('\t', '    ')

    with auto.UIAutomationInitializerInThread(), borrowed_window(hwnd) as give_back_if_wanted:
        root = auto.ControlFromHandle(hwnd)
        if root is None:
            raise RuntimeError('微信窗口已经关闭')
        chat = open_chat(hwnd, root, contact)
        if typed(chat):
            raise RuntimeError(f'和“{contact}”的输入框里有没发出的草稿，为避免混在一起，未发送')
        post_click(hwnd, chat)
        time.sleep(0.4)

        def submit(ready):
            give_back_if_wanted()
            if not wait_until(ready, 6):
                found = describe_input(typed(chat))
                clear_input(hwnd, chat)
                raise RuntimeError(f'输入框里的内容和要发的不一致（实际是{found}），未发送')
            if not root.EditControl(Name=contact, searchDepth=15).Exists(0.5, 0.1):
                raise RuntimeError('发送前聊天对象变了，未发送')
            tap_key(hwnd, win32con.VK_RETURN)
            if not wait_until(lambda: not typed(chat), 5):
                clear_input(hwnd, chat)
                raise RuntimeError('微信没有接收回车，未发送（请确认发送快捷键是 Enter）')

        def paste_until(load, ready, seconds):
            """粘贴到内容对得上为止。这时还没按回车，清空重来不会发重。"""
            for _ in range(PASTE_ATTEMPTS):
                give_back_if_wanted()
                with borrowed_clipboard():
                    load()
                    paste(hwnd, ready, seconds)
                if ready():
                    return
                found = describe_input(typed(chat))
                clear_input(hwnd, chat)
            raise RuntimeError(f'粘贴了 {PASTE_ATTEMPTS} 次都不对（最后一次输入框里是{found}），未发送')

        if text:
            ready = lambda: typed(chat) == text
            if '@' in text:         # 逐字输入 @ 会弹出群成员列表，改用粘贴
                paste_until(lambda: clipboard_text(text), ready, 5)
            else:
                type_text(hwnd, text)
            submit(ready)
        if paths:
            try:
                # 每个附件在输入框里占一个占位符
                ready = lambda: typed(chat).count('\ufffc') == len(paths)
                size = sum(os.path.getsize(p) for p in paths)
                seconds = min(30, 5 + size // (10 * 1024 * 1024))      # 附件越大，等得越久
                paste_until(lambda: clipboard_files([os.path.normpath(p) for p in paths]), ready, seconds)
                submit(ready)
            except RuntimeError as exc:
                raise RuntimeError(('文字已发出，但附件失败：' if text else '') + str(exc)) from exc


def own_window():
    found = []
    def collect(hwnd, _):
        if (win32gui.GetWindowText(hwnd) == TITLE
                and win32process.GetWindowThreadProcessId(hwnd)[1] == os.getpid()):
            found.append(hwnd)
    win32gui.EnumWindows(collect, None)
    return found[0] if found else None


def flash_own_window():
    """快发送时只让任务栏图标闪几下，不弹到用户面前。"""
    hwnd = own_window()
    if hwnd:
        win32gui.FlashWindowEx(hwnd, win32con.FLASHW_TRAY, 6, 0)


def hash_path(path):
    return zlib.crc32(str(path).lower().encode('utf-8'))


def pinyin_of(name):
    syllables = lazy_pinyin(name)
    if len(syllables) != len(name):   # 英文、数字会被合并，逐字处理才能对齐高亮
        syllables = [lazy_pinyin(char)[0] for char in name]
    return [s.lower() for s in syllables]


class Store:
    def __init__(self, path):
        self.lock = threading.RLock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        with self.lock, self.db:
            self.db.execute("""CREATE TABLE IF NOT EXISTS tasks (
                id INTEGER PRIMARY KEY, contact TEXT NOT NULL, message TEXT NOT NULL,
                files TEXT NOT NULL, next_run TEXT NOT NULL, repeat_rule TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT '等待发送')""")
            self.db.execute('CREATE TABLE IF NOT EXISTS contacts (name TEXT PRIMARY KEY)')
            self.db.execute('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')

    def query(self, sql, args=()):
        with self.lock:
            return [dict(row) for row in self.db.execute(sql, args)]

    def execute(self, sql, args=()):
        with self.lock, self.db:
            return self.db.execute(sql, args).rowcount

    def get(self, key, default=''):
        rows = self.query('SELECT value FROM meta WHERE key=?', (key,))
        return rows[0]['value'] if rows else default

    def set(self, key, value):
        self.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', (key, str(value)))

    def save_contacts(self, names):
        with self.lock, self.db:
            self.db.execute('DELETE FROM contacts')
            self.db.executemany('INSERT INTO contacts (name) VALUES (?)', [(n,) for n in names])
        self.set('contacts_at', datetime.now().isoformat(timespec='seconds'))


def next_day_after(next_run, moment):
    """每日任务的下一次时间。至少往后一天：提前发送过的这一次，到原定时间不能再发。"""
    result = datetime.fromisoformat(next_run) + timedelta(days=1)
    while result <= moment:
        result += timedelta(days=1)
    return result.isoformat(timespec='seconds')


class Api:
    """界面通过 window.pywebview.api 调用的方法。以下划线开头的成员不会暴露给界面。"""

    def __init__(self, store):
        self._store = store
        self._window = None
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._batch = None
        self._sending = ''
        self._loading = False
        self._load_count = 0
        self._contact_error = ''
        self._contacts_version = 1
        self._dropped = []
        self._trash = {}
        self._thumbs = {}
        self._close_requested = False
        self._quit = False
        self._reader = None

    # ---------- 状态 ----------
    def get_state(self):
        with self._lock:
            countdown = None
            if self._batch:
                countdown = {
                    'remaining': max(0.0, self._batch['deadline'] - time.time()),
                    'total': COUNTDOWN,
                    'contacts': self._batch['contacts'],
                    'scheduled': self._batch['scheduled'],
                }
            dropped, self._dropped = self._dropped, []
            state = {
                'wechat': 'open' if find_wechat() else 'tray' if find_wechat_in_tray() else '',
                'loading': self._loading,
                'loadCount': self._load_count,
                'contactError': self._contact_error,
                'contactsVersion': self._contacts_version,
                'contactsAt': self._store.get('contacts_at'),
                'countdown': countdown,
                'sending': self._sending,
                'closeRequested': self._close_requested,
                'keepAwake': self._store.get('keep_awake', '1') == '1',
                'flow': self._store.get('flow', '1') == '1',
                'dropped': [self._file_info(p) for p in dropped],
            }
        pending = self._store.query('SELECT * FROM tasks WHERE enabled=1 ORDER BY next_run, id')
        history = self._store.query('SELECT * FROM tasks WHERE enabled=0 ORDER BY next_run DESC, id DESC LIMIT ?',
                                    (HISTORY_LIMIT,))
        state['tasks'] = [self._task(row) for row in pending + history]
        return state

    def _task(self, row):
        paths = json.loads(row['files'])
        return {
            'id': row['id'], 'contact': row['contact'], 'message': row['message'],
            'files': [{'path': p, 'name': os.path.basename(p), 'missing': not os.path.isfile(p)} for p in paths],
            'when': row['next_run'], 'repeat': row['repeat_rule'],
            'enabled': bool(row['enabled']), 'status': row['status'],
        }

    def get_contacts(self):
        names = [r['name'] for r in self._store.query('SELECT name FROM contacts')]
        return sorted(([n, pinyin_of(n)] for n in names), key=lambda item: item[1])

    # ---------- 通讯录 ----------
    def load_contacts(self):
        with self._lock:
            if self._loading:
                return {'ok': True}
            if self._batch or self._sending:
                return {'ok': False, 'error': '马上要发送消息了，请稍后再读取'}
            hwnd = find_wechat() or find_wechat_in_tray()
            if not hwnd:
                return {'ok': False, 'error': '没有找到微信，请先打开并登录电脑版微信'}
            self._loading, self._load_count, self._contact_error = True, 0, ''
        self._reader = threading.Thread(target=self._read_contacts, args=(hwnd,), daemon=True)
        self._reader.start()
        return {'ok': True}

    def _read_contacts(self, hwnd):
        def report(names):
            self._load_count = len(names)
        try:
            rescue_offscreen(hwnd)
            names = read_address_book(hwnd, report)
            if not names:
                raise RuntimeError('没有读到任何联系人，请确认微信已登录')
            self._store.save_contacts(names)
            self._contacts_version += 1
        except Exception as exc:
            self._contact_error = str(exc)
        finally:
            self._loading = False

    # ---------- 附件 ----------
    def pick_files(self):
        paths = self._window.create_file_dialog(webview.FileDialog.OPEN, allow_multiple=True)
        return [self._file_info(p) for p in paths or []]

    def describe_files(self, paths):
        return [self._file_info(p) for p in paths]

    def _file_info(self, path):
        info = {'path': path, 'name': os.path.basename(path), 'size': 0, 'thumb': '', 'missing': True}
        try:
            stat = os.stat(path)
        except OSError:
            return info
        info.update(size=stat.st_size, missing=not os.path.isfile(path))
        if Path(path).suffix.lower() in ('.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp'):
            key = (path, stat.st_mtime)
            if key not in self._thumbs:
                try:
                    with Image.open(path) as image:
                        image.thumbnail((96, 96))
                        buffer = io.BytesIO()
                        image.convert('RGBA').save(buffer, 'PNG')
                    self._thumbs[key] = 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()
                except Exception:
                    self._thumbs[key] = ''
            info['thumb'] = self._thumbs[key]
        return info

    # ---------- 任务 ----------
    def save_task(self, data):
        contacts = [c.strip() for c in data.get('contacts', []) if c.strip()]
        text = data.get('message', '').strip()
        paths = data.get('paths', [])
        repeat = '每天' if data.get('repeat') == '每天' else '仅一次'
        try:
            when = datetime.fromisoformat(data.get('when', ''))
        except ValueError:
            return {'ok': False, 'error': '请选择发送时间'}
        if not contacts:
            return {'ok': False, 'error': '请选择收件人'}
        if not (text or paths):
            return {'ok': False, 'error': '请输入文字或添加附件'}
        if when <= datetime.now():
            return {'ok': False, 'error': '这个时间已经过去了，请选一个将来的时间'}
        missing = [os.path.basename(p) for p in paths if not os.path.isfile(p)]
        if missing:
            return {'ok': False, 'error': '找不到文件：' + '、'.join(missing)}
        values = (text, json.dumps(paths, ensure_ascii=False), when.isoformat(timespec='seconds'), repeat)
        with self._lock:
            edit_id = data.get('editId')
            if edit_id is not None and self._store.execute(
                    "UPDATE tasks SET contact=?, message=?, files=?, next_run=?, repeat_rule=?, enabled=1, "
                    "status='等待发送' WHERE id=?", (contacts[0], *values, edit_id)):
                contacts = contacts[1:]
            for contact in contacts:
                self._store.execute('INSERT INTO tasks (contact, message, files, next_run, repeat_rule) '
                                    'VALUES (?, ?, ?, ?, ?)', (contact, *values))
        return {'ok': True}

    def delete_tasks(self, ids):
        with self._lock:
            rows = []
            for task_id in ids:
                rows += self._store.query('SELECT * FROM tasks WHERE id=?', (task_id,))
                self._store.execute('DELETE FROM tasks WHERE id=?', (task_id,))
            token = str(time.time_ns())
            self._trash[token] = rows
        return token

    def undo_delete(self, token):
        with self._lock:
            for row in self._trash.pop(token, []):
                taken = self._store.query('SELECT 1 FROM tasks WHERE id=?', (row['id'],))
                if taken:           # 编号已被新任务占用时换一个
                    row.pop('id')
                keys = ', '.join(row)
                marks = ', '.join('?' * len(row))
                self._store.execute(f'INSERT INTO tasks ({keys}) VALUES ({marks})', tuple(row.values()))

    # ---------- 发送前倒计时 ----------
    def countdown_action(self, action):
        with self._lock:
            if not self._batch:
                return
            if action == 'now':
                self._batch['deadline'] = time.time()
                return
            deadline = datetime.fromtimestamp(self._batch['deadline'])
            for row in self._batch_rows():
                later = (datetime.now() + timedelta(minutes=POSTPONE_MINUTES)).isoformat(timespec='seconds')
                daily = row['repeat_rule'] == '每天'
                if daily:
                    self._store.execute('UPDATE tasks SET next_run=?, status=? WHERE id=?', (
                        next_day_after(row['next_run'], max(deadline, datetime.now())),
                        '本次已推迟' if action == 'postpone' else '已跳过本次', row['id']))
                if action == 'postpone':
                    if daily:       # 推迟只影响这一次，不改变每天的时间
                        self._store.execute('INSERT INTO tasks (contact, message, files, next_run, repeat_rule) '
                                            "VALUES (?, ?, ?, ?, '仅一次')",
                                            (row['contact'], row['message'], row['files'], later))
                    else:
                        self._store.execute('UPDATE tasks SET next_run=? WHERE id=?', (later, row['id']))
                elif not daily:
                    self._store.execute("UPDATE tasks SET enabled=0, status='已取消' WHERE id=?", (row['id'],))
            self._batch = None

    def _batch_rows(self):
        # 按本批任务的预定时间筛选（被改到更晚的会退出），与倒计时何时结束无关
        rows = []
        for task_id in self._batch['ids']:
            rows += self._store.query('SELECT * FROM tasks WHERE id=? AND enabled=1 AND next_run<=?',
                                      (task_id, self._batch['until']))
        return rows

    def _schedule(self):
        awake = None
        while not self._stop.wait(0.2):
            wanted = (self._store.get('keep_awake', '1') == '1'
                      and bool(self._store.query('SELECT 1 FROM tasks WHERE enabled=1 LIMIT 1')))
            if wanted != awake:
                # ES_CONTINUOUS | ES_SYSTEM_REQUIRED，仅在本线程存活期间有效
                ctypes.windll.kernel32.SetThreadExecutionState(0x80000001 if wanted else 0x80000000)
                awake = wanted
            try:
                self._tick()
            except Exception as exc:       # 调度线程不能因为一次异常就停掉
                print('scheduler:', exc, file=sys.stderr)

    def _tick(self):
        started = False
        with self._lock:
            if self._loading:
                return
            if not self._batch:
                horizon = (datetime.now() + timedelta(seconds=COUNTDOWN)).isoformat(timespec='seconds')
                rows = self._store.query('SELECT * FROM tasks WHERE enabled=1 AND next_run<=? ORDER BY next_run, id',
                                         (horizon,))
                if not rows:
                    return
                latest = datetime.fromisoformat(rows[-1]['next_run'])
                self._batch = {
                    'ids': [r['id'] for r in rows],
                    'until': rows[-1]['next_run'],
                    'deadline': max(time.time() + COUNTDOWN, latest.timestamp()),
                    'contacts': [r['contact'] for r in rows],
                    'scheduled': rows[0]['next_run'],
                }
                started = True
            else:
                rows = self._batch_rows()
                if not rows:
                    self._batch = None
                    return
                self._batch['contacts'] = [r['contact'] for r in rows]
            if not started:
                if time.time() < self._batch['deadline']:
                    return
                ids = [r['id'] for r in rows]
                self._batch = None
                self._sending = rows[0]['contact']
        if started:
            flash_own_window()
            return
        try:
            for task_id in ids:
                self._send_one(task_id)
        finally:
            self._sending = ''

    def _send_one(self, task_id):
        with self._lock:
            found = self._store.query('SELECT * FROM tasks WHERE id=? AND enabled=1', (task_id,))
            if not found:
                return
            row = found[0]
            self._sending = row['contact']
            # Claim before sending so a crash never silently retries a partially sent task.
            self._store.execute('UPDATE tasks SET enabled=0, status=? WHERE id=?',
                                ('正在发送；若程序中断请检查微信', task_id))
        try:
            send_task(row['contact'], row['message'], json.loads(row['files']))
            status = '已操作发送，请在微信确认'
        except Exception as exc:
            status = '发送失败：' + str(exc)
        if row['repeat_rule'] == '每天':
            self._store.execute('UPDATE tasks SET enabled=1, next_run=?, status=? WHERE id=?',
                                (next_day_after(row['next_run'], datetime.now()), status, task_id))
        else:
            self._store.execute('UPDATE tasks SET status=? WHERE id=?', (status, task_id))

    # ---------- 窗口 ----------
    def set_keep_awake(self, on):
        self._store.set('keep_awake', '1' if on else '0')

    def set_flow(self, on):
        self._store.set('flow', '1' if on else '0')

    def style_title_bar(self):
        """让标题栏和界面一样是白色（系统用深色主题时也是）。"""
        hwnd = own_window()
        if not hwnd:
            return
        # 20: 关闭深色标题栏；35/36: 标题栏底色和文字色（COLORREF 0x00BBGGRR，仅 Windows 11）
        for attribute, value in ((20, 0), (35, 0xFFFFFF), (36, 0x1F1D1D)):
            data = ctypes.c_int(value)
            ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd, attribute, ctypes.byref(data), 4)

    def close_action(self, action):
        self._close_requested = False
        if action == 'minimize':
            self._window.minimize()
        elif action == 'quit':
            self._quit = True
            self._window.destroy()

    def _on_closing(self):
        if self._quit or not (self._sending or self._store.query('SELECT 1 FROM tasks WHERE enabled=1 LIMIT 1')):
            return True
        self._close_requested = True
        hwnd = own_window()
        if hwnd and win32gui.IsIconic(hwnd):
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
        return False

    def _on_loaded(self):
        from webview.dom import DOMEventHandler

        def dropped(event):
            for item in event['dataTransfer']['files']:
                if item.get('pywebviewFullPath'):
                    self._dropped.append(item['pywebviewFullPath'])

        events = self._window.dom.document.events
        events.dragover += DOMEventHandler(lambda event: None, True, True, debounce=500)
        events.drop += DOMEventHandler(dropped, True, True)


def main():
    if sys.platform != 'win32':
        raise SystemExit('本程序仅支持 Windows。')
    # 开两个程序会把同一条消息发两次，所以只允许一个实例。
    mutex = win32event.CreateMutex(None, False, 'Local\\WeChatScheduler-' + str(hash_path(DB)))
    if win32api.GetLastError() == 183:      # ERROR_ALREADY_EXISTS
        existing = win32gui.FindWindow(None, TITLE)
        if existing:
            if win32gui.IsIconic(existing):
                win32gui.ShowWindow(existing, win32con.SW_RESTORE)
            try:
                win32gui.SetForegroundWindow(existing)
            except win32gui.error:      # Windows 不允许抢焦点时，只闪一下任务栏
                win32gui.FlashWindow(existing, True)
        return
    rescue_offscreen(find_wechat() or find_wechat_in_tray())
    api = Api(Store(DB))
    screen = webview.screens[0]
    window = webview.create_window(
        TITLE, str(RESOURCES / 'ui' / 'index.html'), js_api=api,
        width=min(1120, screen.width - 40), height=min(800, screen.height - 80),
        min_size=(860, 600), background_color='#FFFFFF')
    api._window = window
    window.events.closing += api._on_closing
    window.events.loaded += api._on_loaded
    scheduler = threading.Thread(target=api._schedule, daemon=True)
    window.events.shown += lambda: scheduler.is_alive() or scheduler.start()
    webview.start()
    api._stop.set()
    # 关窗时如果还在发送或读取，等它把微信窗口恢复原状再退出
    for thread in (scheduler, api._reader):
        if thread and thread.is_alive():
            thread.join(180)
    del mutex


if __name__ == '__main__':
    main()
