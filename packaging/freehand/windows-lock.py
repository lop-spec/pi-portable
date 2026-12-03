"""The shared/exclusive advisory lock Freehand uses for sessions and settings."""
import ctypes as c
import msvcrt
from ctypes import wintypes as w

LOCK_SH, LOCK_EX, LOCK_NB, LOCK_UN = 1, 2, 4, 8


class Overlapped(c.Structure):
    _fields_ = [("internal", c.c_size_t), ("high", c.c_size_t),
                ("offset", w.DWORD), ("offset_high", w.DWORD), ("event", w.HANDLE)]


_k = c.WinDLL("kernel32", use_last_error=True)
_lock = _k.LockFileEx
_lock.argtypes = [w.HANDLE, w.DWORD, w.DWORD, w.DWORD, w.DWORD, c.POINTER(Overlapped)]
_lock.restype = w.BOOL
_unlock = _k.UnlockFileEx
_unlock.argtypes = [w.HANDLE, w.DWORD, w.DWORD, w.DWORD, c.POINTER(Overlapped)]
_unlock.restype = w.BOOL


def flock(file, operation):
    handle = msvcrt.get_osfhandle(file if isinstance(file, int) else file.fileno())
    at = Overlapped()
    if operation == LOCK_UN:
        ok = _unlock(handle, 0, 1, 0, c.byref(at))
    else:
        flags = (2 if operation & LOCK_EX else 0) | (1 if operation & LOCK_NB else 0)
        ok = _lock(handle, flags, 0, 1, 0, c.byref(at))
    if not ok:
        error = c.get_last_error()
        if error == 33:  # ERROR_LOCK_VIOLATION
            raise BlockingIOError("Freehand file is locked")
        raise c.WinError(error)
