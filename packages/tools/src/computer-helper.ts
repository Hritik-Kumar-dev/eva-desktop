// The screen-control helper, run with `python3 -c`. Python because the desktop
// already ships its bindings for D-Bus portals (Wayland) and GDK (screenshots).
// Protocol: one JSON command per input line, one JSON reply per output line.
export const COMPUTER_HELPER = String.raw`
import base64, json, os, subprocess, sys, time, urllib.parse

WAYLAND = os.environ.get('XDG_SESSION_TYPE') == 'wayland' or bool(os.environ.get('WAYLAND_DISPLAY'))
# On X11, GTK would otherwise try a leftover Wayland socket and see an empty screen.
if not WAYLAND:
    os.environ['GDK_BACKEND'] = 'x11'

import gi
gi.require_version('Gdk', '3.0')
from gi.repository import Gdk, GdkPixbuf, Gio, GLib

MAX_WIDTH = 1280
KEYS = {
    'enter': 'Return', 'return': 'Return', 'tab': 'Tab', 'escape': 'Escape', 'esc': 'Escape',
    'backspace': 'BackSpace', 'delete': 'Delete', 'space': 'space', 'home': 'Home', 'end': 'End',
    'pageup': 'Page_Up', 'pagedown': 'Page_Down', 'up': 'Up', 'down': 'Down', 'left': 'Left',
    'right': 'Right', 'ctrl': 'Control_L', 'control': 'Control_L', 'shift': 'Shift_L',
    'alt': 'Alt_L', 'super': 'Super_L', 'meta': 'Super_L',
}
BUTTONS = {'left': (1, 0x110), 'middle': (2, 0x112), 'right': (3, 0x111)}


def key_name(name):
    lower = name.lower()
    if lower in KEYS:
        return KEYS[lower]
    if len(lower) > 1 and lower[0] == 'f' and lower[1:].isdigit():
        return lower.upper()
    if len(name) == 1:
        return Gdk.keyval_name(Gdk.unicode_to_keyval(ord(name)))
    raise ValueError('Unknown key: ' + name)


def encode(pixbuf):
    width, height = pixbuf.get_width(), pixbuf.get_height()
    if width > MAX_WIDTH:
        height = round(height * MAX_WIDTH / width)
        width = MAX_WIDTH
        pixbuf = pixbuf.scale_simple(width, height, GdkPixbuf.InterpType.BILINEAR)
    ok, data = pixbuf.save_to_bufferv('jpeg', ['quality'], ['80'])
    return base64.b64encode(data).decode(), width, height


class X11:
    def __init__(self):
        if not Gdk.init_check([])[0]:
            raise RuntimeError('No X display is available.')
        self.root = Gdk.get_default_root_window()
        if self.root is None:
            raise RuntimeError('No X display is available.')

    def capture(self):
        width, height = self.root.get_width(), self.root.get_height()
        pixbuf = Gdk.pixbuf_get_from_window(self.root, 0, 0, width, height)
        if pixbuf is None:
            raise RuntimeError('The screen could not be captured.')
        return pixbuf, (width, height)

    def run(self, *args):
        try:
            subprocess.run(['xdotool', *args], check=True, capture_output=True)
        except FileNotFoundError:
            raise RuntimeError('Install xdotool to control an X11 session.')

    def move(self, x, y):
        self.run('mousemove', '--sync', str(round(x)), str(round(y)))

    def click(self, button, count):
        self.run('click', '--repeat', str(count), str(BUTTONS[button][0]))

    def type(self, text):
        self.run('type', '--clearmodifiers', '--delay', '12', '--', text)

    def key(self, keys):
        self.run('key', '--clearmodifiers', '+'.join(key_name(k) for k in keys))

    def scroll(self, steps):
        self.run('click', '--repeat', str(abs(steps)), '5' if steps > 0 else '4')


class Portal:
    """RemoteDesktop + ScreenCast portals: the desktop asks the user for consent."""
    NAME = 'org.freedesktop.portal.Desktop'
    PATH = '/org/freedesktop/portal/desktop'

    def __init__(self, token_file):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        self.sender = self.bus.get_unique_name()[1:].replace('.', '_')
        self.serial = 0
        self.token_file = token_file
        self.session = None
        Gdk.init_check([])

    def request(self, interface, method, signature, args, options):
        self.serial += 1
        token = 'eva%d_%d' % (os.getpid(), self.serial)
        path = '%s/request/%s/%s' % (self.PATH, self.sender, token)
        loop = GLib.MainLoop()
        reply = {}

        def on_response(_c, _s, _p, _i, _n, params):
            reply['code'], reply['results'] = params.unpack()
            loop.quit()

        handle = self.bus.signal_subscribe(self.NAME, 'org.freedesktop.portal.Request', 'Response', path,
                                           None, 0, on_response)
        options = dict(options, handle_token=GLib.Variant('s', token))
        self.bus.call_sync(self.NAME, self.PATH, 'org.freedesktop.portal.' + interface, method,
                           GLib.Variant(signature, (*args, options)), None, 0, -1, None)
        timer = GLib.timeout_add_seconds(90, loop.quit)
        loop.run()
        self.bus.signal_unsubscribe(handle)
        if 'code' not in reply:
            raise RuntimeError('The desktop permission dialog was not answered.')
        GLib.source_remove(timer)
        if reply['code'] != 0:
            raise RuntimeError('Screen access was not allowed.')
        return reply['results']

    def start(self):
        if self.session:
            return
        created = self.request('RemoteDesktop', 'CreateSession', '(a{sv})', (),
                               {'session_handle_token': GLib.Variant('s', 'eva%d' % os.getpid())})
        session = created['session_handle']
        devices = {'types': GLib.Variant('u', 3), 'persist_mode': GLib.Variant('u', 2)}
        try:
            with open(self.token_file) as handle:
                devices['restore_token'] = GLib.Variant('s', handle.read().strip())
        except OSError:
            pass
        self.request('RemoteDesktop', 'SelectDevices', '(oa{sv})', (session,), devices)
        self.request('ScreenCast', 'SelectSources', '(oa{sv})', (session,), {'types': GLib.Variant('u', 1)})
        started = self.request('RemoteDesktop', 'Start', '(osa{sv})', (session, ''), {})
        if not started.get('streams'):
            raise RuntimeError('No screen was shared.')
        self.stream, properties = started['streams'][0]
        self.position = properties.get('position', (0, 0))
        self.size = properties.get('size')
        token = started.get('restore_token')
        if token and self.token_file:
            with os.fdopen(os.open(self.token_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as handle:
                handle.write(token)
        self.session = session

    def capture(self):
        self.start()
        uri = self.request('Screenshot', 'Screenshot', '(sa{sv})', ('',), {'interactive': GLib.Variant('b', False)})['uri']
        path = urllib.parse.unquote(urllib.parse.urlparse(uri).path)
        pixbuf = GdkPixbuf.Pixbuf.new_from_file(path)
        os.unlink(path)
        if not self.size:
            return pixbuf, (pixbuf.get_width(), pixbuf.get_height())
        # The screenshot spans every monitor; keep the shared one.
        display = Gdk.Display.get_default()
        total = self.size[0]
        if display:
            boxes = [display.get_monitor(i).get_geometry() for i in range(display.get_n_monitors())]
            total = max(b.x + b.width for b in boxes) - min(b.x for b in boxes)
        factor = pixbuf.get_width() / total
        x, y = round(self.position[0] * factor), round(self.position[1] * factor)
        width = min(round(self.size[0] * factor), pixbuf.get_width() - x)
        height = min(round(self.size[1] * factor), pixbuf.get_height() - y)
        return pixbuf.new_subpixbuf(x, y, width, height), tuple(self.size)

    def notify(self, method, signature, *args):
        self.start()
        self.bus.call_sync(self.NAME, self.PATH, 'org.freedesktop.portal.RemoteDesktop', method,
                           GLib.Variant(signature, (self.session, {}, *args)), None, 0, -1, None)
        time.sleep(0.01)

    def move(self, x, y):
        self.start()
        self.notify('NotifyPointerMotionAbsolute', '(oa{sv}udd)', self.stream, float(x), float(y))

    def click(self, button, count):
        for _ in range(count):
            for state in (1, 0):
                self.notify('NotifyPointerButton', '(oa{sv}iu)', BUTTONS[button][1], state)

    def keysym(self, value, state):
        self.notify('NotifyKeyboardKeysym', '(oa{sv}iu)', value, state)

    def type(self, text):
        for char in text:
            name = {'\n': 'Return', '\t': 'Tab'}.get(char)
            value = Gdk.keyval_from_name(name) if name else Gdk.unicode_to_keyval(ord(char))
            self.keysym(value, 1)
            self.keysym(value, 0)

    def key(self, keys):
        values = [Gdk.keyval_from_name(key_name(k)) for k in keys]
        for value in values:
            self.keysym(value, 1)
        for value in reversed(values):
            self.keysym(value, 0)

    def scroll(self, steps):
        self.notify('NotifyPointerAxisDiscrete', '(oa{sv}ui)', 0, steps)


def main():
    backend = None
    scale = None
    for line in sys.stdin:
        try:
            command = json.loads(line)
            if backend is None:
                backend = Portal(command.get('tokenFile')) if WAYLAND else X11()
            op = command['op']
            if op != 'screenshot':
                if scale is None:
                    raise RuntimeError('Take a screenshot first.')
                if 'x' in command:
                    x, y, (width, height) = command['x'], command['y'], scale[1]
                    if not (0 <= x < width and 0 <= y < height):
                        raise ValueError('That point is outside the %dx%d screenshot.' % (width, height))
                    backend.move(x * scale[0], y * scale[0])
                if op == 'click':
                    backend.click(command.get('button', 'left'), command.get('count', 1))
                elif op == 'type':
                    backend.type(command['text'])
                elif op == 'key':
                    backend.key([k for k in command['keys'].split('+') if k])
                elif op == 'scroll':
                    backend.scroll(command['steps'])
                time.sleep(0.4)  # let the screen react before the next look
            pixbuf, logical = backend.capture()
            data, width, height = encode(pixbuf)
            scale = (logical[0] / width, (width, height))
            reply = {'ok': True, 'data': data, 'width': width, 'height': height}
        except Exception as error:
            reply = {'ok': False, 'error': str(error)}
        print(json.dumps(reply), flush=True)


main()
`;
