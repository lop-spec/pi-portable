"""Read the real HWND icon handles and taskbar properties, without activation."""
import ctypes as c
from ctypes import wintypes as w
import sys
import uuid

class GUID(c.Structure):
    _fields_ = [('bytes', c.c_ubyte * 16)]
    def __init__(self, value):
        super().__init__((c.c_ubyte * 16).from_buffer_copy(uuid.UUID(value).bytes_le))
class KEY(c.Structure):
    _fields_ = [('fmtid', GUID), ('pid', w.DWORD)]
class VALUE(c.Union):
    _fields_ = [('text', c.c_wchar_p), ('padding', c.c_ubyte * 16)]
class VARIANT(c.Structure):
    _fields_ = [('vt', c.c_ushort), ('r1', c.c_ushort), ('r2', c.c_ushort), ('r3', c.c_ushort), ('value', VALUE)]

hwnd = int(sys.argv[1])
u = c.WinDLL('user32', use_last_error=True)
u.SendMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
u.SendMessageW.restype = w.LPARAM
for size in (0, 1):
    assert u.SendMessageW(hwnd, 0x7f, size, 0), 'Window has no native icon: ' + str(size)
s = c.WinDLL('shell32')
o = c.OleDLL('ole32')
o.CoInitialize(None)
s.SHGetPropertyStoreForWindow.argtypes = [w.HWND, c.POINTER(GUID), c.POINTER(c.c_void_p)]
s.SHGetPropertyStoreForWindow.restype = c.c_long
store = c.c_void_p()
iid = GUID('886d8eeb-8cf2-4446-8d02-cdba1dbdcf99')
assert s.SHGetPropertyStoreForWindow(hwnd, c.byref(iid), c.byref(store)) == 0
vtable = c.cast(store, c.POINTER(c.POINTER(c.c_void_p))).contents
get = c.WINFUNCTYPE(c.c_long, c.c_void_p, c.POINTER(KEY), c.POINTER(VARIANT))(vtable[5])
try:
    for pid, expected in [(3, sys.argv[2] + ',0'), (4, 'Pi Web'), (5, 'lop-spec.PiWebDesktop')]:
        key = KEY(GUID('9f4c2855-9f79-4b39-a8d0-e1d42de1d5f3'), pid)
        value = VARIANT()
        assert get(store, c.byref(key), c.byref(value)) == 0
        assert value.vt == 31 and value.value.text == expected, (pid, value.vt, value.value.text)
        o.PropVariantClear(c.byref(value))
finally:
    c.WINFUNCTYPE(c.c_ulong, c.c_void_p)(vtable[2])(store)
print('native-identity PASS')
