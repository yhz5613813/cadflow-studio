"""Offline desktop native plugin installer. Run with the bundled Python -I -B.

Feed one ZIP (at most 16 MiB) on stdin to --inspect [ROOT]. After confirmation
feed identical bytes to --install ROOT or --update ROOT PREVIOUSVERSION.
ROOT is an existing absolute Studio data directory. Each call independently
validates the ZIP and prints one JSON line. Preview returns available, exists
or update with previousVersion. Publication returns installed, updated, exists
or busy. Invalid input is invalid, local I/O failure is failed.
Never import package code, invoke install scripts, or install config.json.

Windows releases .updating-ID on last handle close, including process death.
If interrupted between renames, retry installation from the ZIP. The old tree
and configuration remain in .backup-ID-RANDOM. Never promote .install-*.
For manual recovery, stop Studio and its workers, verify backup id/version
and restore only to an absent ID. Never expire activity markers by age or
remove a legacy gate directory without confirming its owner has stopped.
"""
import ctypes
import io
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import struct
import sys
import tempfile
import zipfile
import zlib

LIMIT = 16 * 1024 * 1024
ID = re.compile(r'[a-z][a-z0-9-]{0,63}')
VERSION = re.compile(r'[A-Za-z0-9][A-Za-z0-9._+-]{0,63}')
SEMVER = re.compile(r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
                    r'(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?'
                    r'(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?')
READER = re.compile(r'([1-9][0-9]{0,9})\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
FORMAT = re.compile(r'[A-Za-z][A-Za-z0-9]{0,15}')
RESOURCE = re.compile(r'[\w-]+\.\w+', re.ASCII)
EXECUTABLE = re.compile(r'[^\\/:*?"<>|\x00-\x1f]+\.exe', re.I)
# The desktop accepts the original dictionary or the complete selection extension.
BASE_LABELS = set(('title description active inactive current saved path browse detect test enable save '
                   'disable loading failed last invalid guide usage choose instance session pathHint').split())
SELECTION_LABELS = BASE_LABELS | {'locate', 'locateHint', 'feature', 'sketch'}
DEVICE = re.compile(r'con|prn|aux|nul|com[1-9]|lpt[1-9]', re.I)
REQUIRED = {'provider.json', 'provider.ts', 'client/settings.json'}
IGNORED = {'README.md', 'LICENSE', 'LICENSE.md', 'LICENSE.txt', 'install.mjs'}


def require(condition):
    if not condition:
        raise ValueError('invalid')


def unique_object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def json_object(data):
    value = json.loads(data.decode('utf-8'), object_pairs_hook=unique_object,
                       parse_constant=lambda _: require(False))
    require(isinstance(value, dict))
    return value


def resource(name):
    return (isinstance(name, str) and RESOURCE.fullmatch(name)
            and not DEVICE.fullmatch(name.split('.')[0]))


def validate(data):
    require(0 < len(data) <= LIMIT and data.startswith(b'PK\x03\x04'))
    files = {}
    seen = set()
    total = 0
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for item in archive.infolist():
            name = item.orig_filename
            # Check the original spelling before zipfile can truncate NUL or
            # translate backslashes on Windows. Only two fixed directories exist.
            require(name == item.filename and name.casefold() not in seen)
            seen.add(name.casefold())
            directory = name in ('client/', 'resources/')
            require(directory or name in REQUIRED or name in IGNORED
                    or (name.startswith('resources/') and resource(name[len('resources/'):])))
            mode = stat.S_IFMT(item.external_attr >> 16)
            require(mode in (0, stat.S_IFDIR if directory else stat.S_IFREG))
            require(not item.external_attr & stat.FILE_ATTRIBUTE_REPARSE_POINT)
            require(directory or not item.external_attr & stat.FILE_ATTRIBUTE_DIRECTORY)
            require(item.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                    and not item.flag_bits & 1)
            size = item.file_size
            total += size
            require(total <= LIMIT and (not directory or size == 0))
            # Do not let an understated uncompressed size silently truncate a
            # deflate stream. Read one byte beyond the declaration and check CRC.
            item.file_size = size + 1
            with archive.open(item) as stream:
                contents = stream.read(size + 1)
            require(len(contents) == size)
            if not directory and name not in IGNORED:
                files[name] = contents

    return validate_files(files), files


def validate_files(files):
    require(REQUIRED <= files.keys() and files['provider.ts'].strip())
    manifest = json_object(files['provider.json'])
    settings = json_object(files['client/settings.json'])
    executable = settings.get('executable')
    locales = settings.get('locales')
    require(settings.get('kind') == 'local-application' and isinstance(executable, str)
            and EXECUTABLE.fullmatch(executable) and isinstance(locales, dict))
    for language in ('zh', 'en'):
        labels = locales.get(language)
        require(isinstance(labels, dict) and labels.keys() in (BASE_LABELS, SELECTION_LABELS)
                and all(isinstance(value, str) and value.strip() for value in labels.values()))
    identifier, version = manifest.get('id'), manifest.get('version')
    require(isinstance(identifier, str) and ID.fullmatch(identifier) and not DEVICE.fullmatch(identifier))
    require(isinstance(version, str) and VERSION.fullmatch(version))
    require(type(manifest.get('apiVersion')) is int and manifest['apiVersion'] == 1
            and manifest.get('entry') == 'provider.ts' and manifest.get('settings') == 'client/settings.json')
    actions = manifest.get('actionFormats', {})
    require(isinstance(actions, dict) and all(ID.fullmatch(key) for key in actions))
    require(all(isinstance(fmt, str) and FORMAT.fullmatch(fmt)
                for fmt in [manifest.get('format'), *actions.values()]))
    resources = manifest.get('resources')
    require(isinstance(resources, list) and all(resource(name) for name in resources))
    require(len(resources) == len(set(resources))
            and files.keys() == REQUIRED | {'resources/' + name for name in resources})
    return dict(id=identifier, version=version)


def precedence(version):
    # Legacy display versions remain installable but cannot authorize replacement.
    match = SEMVER.fullmatch(version)
    require(match)
    pre = match[4]
    parts = []
    if pre:
        for part in pre.split('.'):
            if part.isdigit():
                require(part == '0' or not part.startswith('0'))
                parts.append((0, int(part)))
            else:
                parts.append((1, part))
    return int(match[1]), int(match[2]), int(match[3]), pre is None, parts


def publish(stage, target):
    if os.name == 'nt':
        # Windows rename refuses even an empty directory at the destination.
        os.rename(stage, target)
        return
    # POSIX rename may replace an empty directory. Use exclusive publication
    # for local macOS/Linux checks too, including concurrent installers.
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == 'darwin':
        result = libc.renamex_np(os.fsencode(stage), os.fsencode(target), 4)  # RENAME_EXCL
    else:
        result = libc.renameat2(-100, os.fsencode(stage), -100, os.fsencode(target), 1)  # RENAME_NOREPLACE
    if result:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def redirected(info):
    return getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT


def directory(path):
    info = path.lstat()
    return stat.S_ISDIR(info.st_mode) and not redirected(info)


def installed_version(target):
    require(directory(target) and target.name in os.listdir(target.parent))
    files = {}
    remaining = LIMIT
    folders = [target]
    while folders:
        folder = folders.pop()
        for path in folder.iterdir():
            name = path.relative_to(target).as_posix()
            if name in ('client', 'resources'):
                require(directory(path))
                folders.append(path)
                continue
            require(name in REQUIRED or name == 'config.json'
                    or (folder == target / 'resources' and resource(path.name)))
            info = path.lstat()
            require(stat.S_ISREG(info.st_mode) and not redirected(info) and info.st_nlink == 1)
            if name == 'config.json':
                continue  # Opaque local state stays exclusively in the backup.
            require(info.st_size <= remaining)
            with path.open('rb') as stream:
                files[name] = stream.read(info.st_size + 1)
            require(len(files[name]) == info.st_size)
            remaining -= len(files[name])
    identity = validate_files(files)
    require(identity['id'] == target.name)
    return identity['version']


def preview(target, version):
    if not os.path.lexists(target):
        return dict(state='available')
    try:
        previous = installed_version(target)
        newer = precedence(version) > precedence(previous)
    except (ValueError, RecursionError, FileNotFoundError):
        return dict(state='exists')
    return dict(state='update' if newer else 'exists', previousVersion=previous)


def process_gone(pid):
    if os.name == 'nt':
        if pid > 0xffffffff:
            return False
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.OpenProcess.restype = ctypes.c_void_p
        handle = kernel.OpenProcess(0x1000, False, ctypes.c_uint32(pid))  # QUERY_LIMITED_INFORMATION
        if not handle:
            return ctypes.get_last_error() == 87  # ERROR_INVALID_PARAMETER for absent PID
        try:
            code = ctypes.c_uint32()
            ok = kernel.GetExitCodeProcess(ctypes.c_void_p(handle), ctypes.byref(code))
            return bool(ok) and code.value != 259  # STILL_ACTIVE
        finally:
            kernel.CloseHandle(ctypes.c_void_p(handle))
    if pid > 0x7fffffff:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return False
    return False


def readers_active(parent, identifier):
    prefix = '.running-' + identifier + '.'
    for name in os.listdir(parent):
        if not name.startswith(prefix):
            continue
        match = READER.fullmatch(name[len(prefix):])
        if not match:
            return True
        try:
            info = (parent / name).lstat()
        except FileNotFoundError:
            continue  # Reader released its own marker.
        if (not stat.S_ISREG(info.st_mode) or redirected(info) or info.st_size or info.st_nlink != 1
                or (os.name != 'nt' and info.st_uid != os.geteuid())
                or not process_gone(int(match[1]))):
            return True
        # Ignore confirmed stale markers without unlinking another process's path.
    return False


class BusyError(Exception):
    pass


class RecoveryError(Exception):
    pass


def install(root, identifier, files, previous=None):
    if not directory(root):
        return 'failed'
    parent = root / 'native-plugins'
    parent.mkdir(exist_ok=True)
    if not directory(parent):
        return 'failed'
    gate = parent / ('.updating-' + identifier)
    descriptor = None
    try:
        if os.name == 'nt':
            # Node checks presence with lstat. Only the kernel removes this
            # marker, so a killed installer cannot strand it or unlink a successor.
            descriptor = os.open(gate, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_TEMPORARY)
        else:
            gate.mkdir()
    except FileExistsError as error:
        raise BusyError('update-gate') from error
    except PermissionError as error:
        # Windows can report access denied when the name is a directory.
        if os.name == 'nt' and os.path.lexists(gate):
            raise BusyError('update-gate') from error
        raise
    try:
        if readers_active(parent, identifier):
            raise BusyError('running')
        return stage_and_publish(parent, identifier, files, previous)
    finally:
        if descriptor is None:
            gate.rmdir()
        else:
            os.close(descriptor)


def stage_and_publish(parent, identifier, files, previous):
    target = parent / identifier
    if previous is None and os.path.lexists(target):
        return 'exists'
    if os.name == 'nt':
        # mkdtemp requests 0700, which can make an elevated install readable
        # only by Administrators. Inherit the Studio directory's ACL instead.
        stage = parent / ('.install-' + secrets.token_hex(16))
        stage.mkdir()
    else:
        stage = Path(tempfile.mkdtemp(prefix='.install-', dir=parent))
    try:
        for name, contents in files.items():
            path = stage / name
            path.parent.mkdir(exist_ok=True)
            with path.open('xb') as output:
                output.write(contents)
        if previous is None:
            try:
                publish(stage, target)
            except FileExistsError:
                return 'exists'
        else:
            decision = preview(target, json_object(files['provider.json'])['version'])
            if decision['state'] == 'available':
                return 'failed'
            if decision != dict(state='update', previousVersion=previous):
                return 'exists'
            backup = parent / ('.backup-' + identifier + '-' + secrets.token_hex(12))
            try:
                publish(target, backup)
            except OSError as error:
                # A Windows process with its working directory inside the old
                # tree can block this rename. No old files have moved yet.
                if getattr(error, 'winerror', None) in (5, 32, 33):
                    raise BusyError('old-tree-preserved') from error
                raise
            try:
                publish(stage, target)
            except OSError:
                # Exclusive restore preserves the backup if another writer took the path.
                try:
                    publish(backup, target)
                except OSError as error:
                    raise RecoveryError(backup.name) from error
                raise
        stage = None
    finally:
        if stage is not None:
            shutil.rmtree(stage)
    return 'installed' if previous is None else 'updated'


def main(args):
    inspect = args == ['--inspect']
    if not inspect:
        if not args or len(args) != {'--inspect': 2, '--install': 2, '--update': 3}.get(args[0]):
            return dict(state='invalid')
        if not Path(args[1]).is_absolute() or (len(args) == 3 and not VERSION.fullmatch(args[2])):
            return dict(state='invalid')
    try:
        identity, files = validate(sys.stdin.buffer.read(LIMIT + 1))
    except (ValueError, zipfile.BadZipFile, EOFError, struct.error, zlib.error, NotImplementedError, RecursionError):
        return dict(state='invalid')
    if inspect:
        return dict(state='available', **identity)
    root = Path(args[1])
    if args[0] == '--inspect':
        parent = root / 'native-plugins'
        if not directory(root) or (os.path.lexists(parent) and not directory(parent)):
            return dict(state='failed', **identity)
        return dict(**preview(parent / identity['id'], identity['version']), **identity)
    try:
        state = install(root, identity['id'], files, args[2] if args[0] == '--update' else None)
    except BusyError as error:
        return dict(state='busy', reason=str(error), **identity)
    except RecoveryError as error:
        return dict(state='failed', reason='restore-blocked', backup=str(error), **identity)
    except OSError as error:
        return dict(state='failed', reason='io', errno=error.errno, **identity)
    return dict(state=state, **identity)


if __name__ == '__main__':
    try:
        result = main(sys.argv[1:])
    except OSError:
        result = dict(state='failed')
    print(json.dumps(result, allow_nan=False))
