"""Run with python -I -B tests/test_install_native_plugin.py.
Set NATIVE_PLUGIN_TEST_ZIP to additionally exercise a real offline package.
"""
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import zipfile

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts' / 'install_native_plugin.py'
sys.path.insert(0, str(SCRIPT.parent))
import install_native_plugin as installer

MANIFEST = dict(id='drawing-tools', version='2.1-rc.1', apiVersion=1, format='Part',
                actionFormats={'drawing-copy':'zip'}, entry='provider.ts',
                settings='client/settings.json', resources=['part-1.py'])
LABELS = ('title description active inactive current saved path browse detect test enable save '
          'disable loading failed last invalid guide usage choose instance session pathHint').split()
SETTINGS = dict(kind='local-application', executable='Drawing.EXE',
                locales={'zh': dict.fromkeys(LABELS, '绘图'), 'en': dict.fromkeys(LABELS, 'Drawing')})


def package(changes=None, extras=(), settings=SETTINGS):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('provider.json', json.dumps({**MANIFEST, **(changes or {})}))
        archive.writestr('provider.ts', 'throw Error("never execute")')
        if settings is not None:
            archive.writestr('client/settings.json', json.dumps(settings))
        archive.writestr('resources/part-1.py', 'raise RuntimeError')
        for name, value in extras:
            archive.writestr(name, value)
    return stream.getvalue()


class InstallTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.parent = self.root / 'native-plugins'
        self.target = self.parent / MANIFEST['id']

    def invoke(self, data, *args):
        result = subprocess.run([sys.executable, '-I', '-B', SCRIPT, *args], input=data,
                                cwd=self.root, capture_output=True, check=True)
        self.assertEqual(result.stderr, b'')
        self.assertEqual(len(result.stdout.splitlines()), 1)
        return json.loads(result.stdout.decode('utf8'))

    def test_identical_bytes_inspect_then_install_disabled(self):
        data = package(extras=[('resources/', ''), ('client/', ''), ('README.md','help'),
                               ('install.mjs','throw Error("never run")')])
        identity = dict(id=MANIFEST['id'], version=MANIFEST['version'])
        self.assertEqual(self.invoke(data,'--inspect'), dict(state='available', **identity))
        self.assertFalse(self.parent.exists())
        self.assertEqual(self.invoke(data,'--install',self.root), dict(state='installed', **identity))
        self.assertEqual({p.relative_to(self.target).as_posix() for p in self.target.rglob('*') if p.is_file()},
                         {'provider.json','provider.ts','client/settings.json','resources/part-1.py'})
        (self.target/'config.json').write_bytes(b'unchanged')
        self.assertEqual(self.invoke(data,'--install',self.root)['state'], 'exists')
        self.assertEqual((self.target/'config.json').read_bytes(), b'unchanged')

    def test_update_only_after_exact_preview_and_preserve_disabled_state(self):
        self.root = self.root / '数据 & PS (test)'
        self.root.mkdir()
        self.parent = self.root / 'native-plugins'
        self.target = self.parent / MANIFEST['id']
        old = '2.1.0-rc.9+build.1'
        new = '2.1.0-rc.10'
        data = package(dict(version=new))
        identity = dict(id=MANIFEST['id'], version=new)
        self.assertEqual(self.invoke(data, '--inspect', self.root), dict(state='available', **identity))
        self.assertFalse(self.parent.exists())
        self.assertEqual(self.invoke(data, '--update', self.root, old)['state'], 'failed')
        self.invoke(package(dict(version=old)), '--install', self.root)
        config = json.dumps(dict(path=r'C:\Program Files\绘图\App.exe')).encode()
        (self.target/'config.json').write_bytes(config)
        self.assertEqual(self.invoke(data, '--inspect', self.root), dict(state='update', previousVersion=old, **identity))
        self.assertEqual(self.invoke(data, '--install', self.root)['state'], 'exists')
        self.assertEqual(self.invoke(data, '--update', self.root, '2.1.0-rc.9')['state'], 'exists')
        self.assertEqual(list(self.parent.iterdir()), [self.target])
        self.assertEqual(self.invoke(data, '--update', self.root, old), dict(state='updated', **identity))
        backup, = self.parent.glob('.backup-*')
        self.assertEqual((backup/'config.json').read_bytes(), config)
        self.assertEqual(json.loads((backup/'provider.json').read_bytes())['version'], old)
        self.assertFalse((self.target/'config.json').exists())
        self.assertEqual(installer.installed_version(self.target), new)
        for version in (new, new+'+build.2', old, '2.1.0-rc.010', '2.1'):
            candidate = package(dict(version=version))
            self.assertEqual(self.invoke(candidate, '--inspect', self.root)['state'], 'exists')
            self.assertEqual(self.invoke(candidate, '--update', self.root, new)['state'], 'exists')
        self.assertEqual(set(self.parent.iterdir()), {self.target, backup})

    def test_semver_order_and_malformed_identifiers(self):
        versions = ['1.0.0-'+v for v in ('alpha', 'alpha.1', 'alpha.beta', 'beta', 'beta.2', 'beta.11', 'rc.1')]
        versions.extend(['1.0.0', '1.0.1-0', '1.2.0', '1.10.0', '2.0.0'])
        keys = list(map(installer.precedence, versions))
        self.assertTrue(all(a < b for a, b in zip(keys, keys[1:])))
        self.assertEqual(installer.precedence('1.0.0+001'), installer.precedence('1.0.0+abc'))
        for bad in ('01.2.3', '1.02.3', '1.2.03', '1.2', '1.2.3-01','1.2.3-a..b', '1.2.3+', '1.2.3+build.'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                installer.precedence(bad)

    def test_gate_checks_both_commands_and_never_removes_foreign_markers(self):
        data = package(dict(version='3.0.0'))
        gate = self.parent / ('.updating-' + MANIFEST['id'])
        running = self.parent / ('.running-' + MANIFEST['id'] + '.worker')
        self.parent.mkdir()
        for args in [('--install', self.root), ('--update', self.root, '2.0.0')]:
            gate.mkdir()
            self.assertEqual(self.invoke(data, *args)['reason'], 'update-gate')
            gate.rmdir()
            running.touch()
            self.assertEqual(self.invoke(data, *args), dict(state='busy', reason='running', id=MANIFEST['id'], version='3.0.0'))
            self.assertFalse(gate.exists())
            running.unlink()
            if args[0] == '--install':
                self.invoke(package(dict(version='2.0.0')), *args)
        self.assertEqual(installer.installed_version(self.target), '2.0.0')
        self.assertEqual(list(self.parent.iterdir()), [self.target])

    def test_reader_pid_requires_confirmed_exit_and_exact_empty_marker(self):
        self.parent.mkdir()
        prefix = '.running-' + MANIFEST['id'] + '.'
        suffix = '.b8f8d29f-d389-4a63-96a5-17eaf538fd5f'
        live = self.parent / (prefix + str(os.getpid()) + suffix)
        live.touch()
        self.assertTrue(installer.readers_active(self.parent, MANIFEST['id']))
        live.unlink()
        with subprocess.Popen([sys.executable, '-I', '-B', '-c', 'pass']) as child:
            child.wait()
            pid = child.pid
        stale = self.parent / (prefix + str(pid) + suffix)
        stale.write_bytes(b'foreign')
        self.assertTrue(installer.readers_active(self.parent, MANIFEST['id']))
        stale.write_bytes(b'')
        self.assertEqual(self.invoke(package(), '--install', self.root)['state'], 'installed')
        self.assertTrue(stale.is_file())
        if os.name != 'nt':
            with patch.object(os, 'kill', side_effect=PermissionError):
                self.assertTrue(installer.readers_active(self.parent, MANIFEST['id']))

    def test_refuse_untrusted_tree(self):
        old = '1.0.0'
        data = package(dict(version='2.0.0'))
        self.invoke(package(dict(version=old)), '--install', self.root)
        manifest = self.target/'provider.json'
        original = manifest.read_bytes()
        def refused():
            self.assertEqual(self.invoke(data, '--inspect', self.root)['state'], 'exists')
            self.assertEqual(self.invoke(data, '--update', self.root, old)['state'], 'exists')
            self.assertEqual(list(self.parent.iterdir()), [self.target])
        for changes in (dict(id='other'), dict(version='01.0.0'), dict(resources=[]), dict(entry='other.ts')):
            bad = json.dumps({**MANIFEST, 'version':old, **changes}).encode()
            manifest.write_bytes(bad)
            refused()
            self.assertEqual(manifest.read_bytes(), bad)
        manifest.write_bytes(original)
        extra = self.target/'unknown'
        extra.mkdir()
        refused()
        extra.rmdir()
        config = self.target/'config.json'
        os.link(manifest, config)
        refused()
        config.unlink()
        outside = self.root/'outside'
        (self.target/'resources').rename(outside)
        if os.name == 'nt':
            subprocess.run(['cmd','/d','/c','mklink','/J',self.target/'resources',outside],capture_output=True,check=True)
        else:
            (self.target/'resources').symlink_to(outside, target_is_directory=True)
        refused()
        self.assertEqual((outside/'part-1.py').read_bytes(), b'raise RuntimeError')

    def test_windows_backup_rename_busy_preserves_old_tree(self):
        self.invoke(package(dict(version='1.0.0')), '--install', self.root)
        (self.target/'config.json').write_bytes(b'local')
        data = package(dict(version='2.0.0'))
        for code in (5, 32, 33, 112):
            error = OSError()
            error.winerror = code
            with self.subTest(code=code), patch.object(installer, 'publish', side_effect=error) as move, \
                    patch.object(sys, 'stdin', io.TextIOWrapper(io.BytesIO(data))):
                result = installer.main(['--update', str(self.root), '1.0.0'])
                move.assert_called_once()
                self.assertEqual(move.call_args.args[0], self.target)
                if code == 112:
                    self.assertEqual(result['state'], 'failed')
                else:
                    self.assertEqual(result, dict(state='busy', reason='old-tree-preserved',
                                                  id=MANIFEST['id'], version='2.0.0'))
                self.assertEqual(list(self.parent.iterdir()), [self.target])
                self.assertEqual(installer.installed_version(self.target), '1.0.0')
                self.assertEqual((self.target/'config.json').read_bytes(), b'local')

    def test_kill_after_backup_preserves_config_and_allows_retry(self):
        self.invoke(package(dict(version='1.0.0')), '--install', self.root)
        (self.target/'config.json').write_bytes(b'local')
        data = package(dict(version='2.0.0'))
        # Kill the real installer immediately after the first rename, bypassing
        # finally blocks. Windows os.kill with a non-console code uses TerminateProcess.
        child = """
import os, sys
sys.path.insert(0, sys.argv[1])
import install_native_plugin as installer
publish = installer.publish
def interrupt(source, destination):
    publish(source, destination)
    if destination.name.startswith('.backup-'):
        os.kill(os.getpid(), 77 if os.name == 'nt' else 9)
installer.publish = interrupt
installer.main(['--update', sys.argv[2], '1.0.0'])
"""
        result = subprocess.run([sys.executable, '-I', '-B', '-c', child, SCRIPT.parent, self.root],
                                cwd=self.root, input=data, capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 77 if os.name == 'nt' else -9, result.stderr)
        self.assertFalse(self.target.exists())
        backup, = self.parent.glob('.backup-*')
        gate = self.parent / ('.updating-' + MANIFEST['id'])
        if os.name != 'nt':
            gate.rmdir()  # POSIX directory gates still require manual recovery.
        self.assertFalse(os.path.lexists(gate))
        self.assertEqual(self.invoke(data, '--inspect', self.root)['state'], 'available')
        self.assertEqual(self.invoke(data, '--install', self.root)['state'], 'installed')
        self.assertEqual(installer.installed_version(self.target), '2.0.0')
        self.assertFalse((self.target/'config.json').exists())
        self.assertEqual((backup/'config.json').read_bytes(), b'local')
        self.assertEqual(json.loads((backup/'provider.json').read_bytes())['version'], '1.0.0')

    def test_publication_failure_restores_original_or_retains_backup(self):
        old = '1.0.0'
        self.invoke(package(dict(version=old)), '--install', self.root)
        (self.target/'config.json').write_bytes(b'local')
        data = package(dict(version='2.0.0'))
        publish = installer.publish
        def fail_stage(stage, target):
            gate = self.parent/('.updating-'+MANIFEST['id'])
            self.assertTrue(gate.is_file() if os.name == 'nt' else gate.is_dir())
            if stage.name.startswith('.install-'):
                if obstruct:
                    target.mkdir()
                    (target/'foreign').write_bytes(b'keep')
                raise PermissionError()
            publish(stage, target)
        for obstruct in (False, True):
            with patch.object(installer, 'publish', fail_stage), patch.object(sys, 'stdin', io.TextIOWrapper(io.BytesIO(data))):
                result = installer.main(['--update', str(self.root), old])
            self.assertEqual(result['state'], 'failed')
            if obstruct:
                self.assertEqual(result['reason'], 'restore-blocked')
                self.assertEqual((self.target/'foreign').read_bytes(), b'keep')
                saved = self.parent/result['backup']
                self.assertEqual(set(self.parent.iterdir()), {saved, self.target})
            else:
                saved = self.target
                self.assertEqual(list(self.parent.iterdir()), [saved])
            self.assertEqual((saved/'config.json').read_bytes(), b'local')
            self.assertEqual(json.loads((saved/'provider.json').read_bytes())['version'], old)

    def test_settings_rejected_before_inspection_or_copy(self):
        zh, en = SETTINGS['locales'].values()
        for settings in (None, {}, dict(SETTINGS, kind='remote'), dict(SETTINGS, executable='bin/app.exe'),
                         dict(SETTINGS, executable='app.cmd'), dict(SETTINGS, locales={'zh':zh}),
                         dict(SETTINGS, locales={'zh':{}, 'en':en}), dict(SETTINGS, locales={'zh':zh, 'en':[]}),
                         dict(SETTINGS, locales={'zh':zh, 'en':dict(en, title='')}),
                         dict(SETTINGS, locales={'zh':dict(zh, locate='定位'), 'en':en})):
            data = package(settings=settings)
            with self.subTest(settings=settings):
                self.assertEqual(self.invoke(data,'--inspect'), {'state':'invalid'})
                self.assertEqual(self.invoke(data,'--install',self.root), {'state':'invalid'})
                self.assertFalse(self.parent.exists())

    def test_bad_names_and_types(self):
        for name in ('../provider.ts','/abs','C:/other','resources/C:evil.py','resources\\other.py',
                     'resources/../other.py','resources/COM1.py','resources/NUL.txt','resources/a:b',
                     'provider.ts.','PROVIDER.TS','config.json','resources/extra.py','client/other.json'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                installer.validate(package(extras=[(name,b'')]))
        for attr in (stat.S_IFLNK << 16, stat.S_IFIFO << 16, stat.S_IFDIR << 16, 0x400, 0x10):
            item = zipfile.ZipInfo('README.md')
            item.external_attr = attr
            with self.subTest(attr=attr), self.assertRaises(ValueError):
                installer.validate(package(extras=[(item,'target')]))
        with self.assertRaises(ValueError):
            installer.validate(package(dict(resources=['part-1.py','PART-1.py']), [('resources/PART-1.py','')]))

    def test_reject_manifest_or_missing_files_before_writes(self):
        for changes in (dict(apiVersion=True),dict(id='aux'),dict(id='Bad'),dict(version='a\nb'),
                        dict(format='a.'),dict(entry='install.mjs'),dict(settings='config.json'),
                        dict(actionFormats={'invalid.name':'A'}),dict(actionFormats={'copy':'../'}),
                        dict(resources=['missing.py']),dict(resources=['part-1.py']*2),
                        dict(resources=['C:bad.py']),dict(resources=['CON.py']),dict(resources=[])):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                installer.validate(package(changes))
        for data in (b'not zip',package()[:-12],package(dict(apiVersion=2)),
                     package(extras=[('README.md', b'X'*installer.LIMIT)]),
                     b'Z'*(installer.LIMIT+1)):
            self.assertEqual(self.invoke(data,'--install',self.root), {'state':'invalid'})
        self.assertEqual(self.invoke(package(),'--install','relative'), {'state':'invalid'})
        self.assertFalse(self.parent.exists())

    def test_display_version_and_truncated_input(self):
        version = '1.2.3-rc.2+' + 'a'*53
        self.assertEqual(self.invoke(package(dict(version=version)), '--inspect')['version'], version)
        for bad in (version+'a', '1.0\u202eexe', '1.0 / other', '1.0\nmessage'):
            self.assertEqual(self.invoke(package(dict(version=bad)), '--inspect'), {'state':'invalid'})
        data = package()
        for cut in (0, 3, len(data)//2, len(data)-1):
            self.assertEqual(self.invoke(data[:cut], '--install', self.root), {'state':'invalid'})
        self.assertFalse(self.parent.exists())

    def test_invalid_json_and_crc(self):
        for value in (b'[]',b'{"x":1,"x":2}',b'{"x":NaN}',b'\xff'):
            with self.assertRaises(ValueError):
                installer.json_object(value)
        blob = package()
        offset = blob.index(b'PK\x01\x02') + 16
        bad = blob[:offset] + bytes([blob[offset]^1]) + blob[offset+1:]
        self.assertEqual(self.invoke(bad,'--inspect'), dict(state='invalid'))

    def test_concurrent_empty_target_and_write_failure(self):
        files = installer.validate(package())[1]
        publish = installer.publish
        def race(stage, target):
            target.mkdir()
            publish(stage, target)
        with patch.object(installer,'publish',race):
            self.assertEqual(installer.install(self.root,MANIFEST['id'],files), 'exists')
        self.assertEqual(list(self.parent.iterdir()), [self.target])
        self.assertEqual(list(self.target.iterdir()), [])
        with patch.object(installer,'publish',side_effect=PermissionError), self.assertRaises(PermissionError):
            installer.install(self.root,'other',files)
        self.assertEqual(list(self.parent.iterdir()), [self.target])

    @unittest.skipUnless(os.name == 'nt', 'Windows inherited staging ACL')
    def test_stage_collision_never_reuses_or_cleans_an_existing_directory(self):
        stage = self.parent / '.install-existing'
        stage.mkdir(parents=True)
        (stage/'keep').write_bytes(b'other install')
        with patch.object(installer.secrets, 'token_hex', return_value='existing'):
            with self.assertRaises(FileExistsError):
                installer.install(self.root, MANIFEST['id'], installer.validate(package())[1])
        self.assertEqual((stage/'keep').read_bytes(), b'other install')
        self.assertFalse(self.target.exists())

    def test_parent_and_target_redirects(self):
        other = self.root/'other'
        other.mkdir()
        def redirect(link):
            if os.name == 'nt':
                subprocess.run(['cmd','/d','/c','mklink','/J',link,other],capture_output=True,check=True)
            else:
                link.symlink_to(other, target_is_directory=True)
        redirect(self.parent)
        self.assertEqual(self.invoke(package(),'--install',self.root)['state'],'failed')
        self.parent.rmdir() if os.name == 'nt' else self.parent.unlink()
        self.parent.mkdir()
        redirect(self.target)
        self.assertEqual(self.invoke(package(),'--install',self.root)['state'],'exists')
        self.assertEqual(list(other.iterdir()), [])

    @unittest.skipUnless(os.environ.get('NATIVE_PLUGIN_TEST_ZIP'), 'no local package supplied')
    def test_real_package(self):
        data = Path(os.environ['NATIVE_PLUGIN_TEST_ZIP']).read_bytes()
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            manifest = json.loads(archive.read('provider.json'))
            identity = dict(id=manifest['id'], version=manifest['version'])
            self.assertEqual(self.invoke(data,'--inspect'),dict(state='available',**identity))
            self.assertEqual(self.invoke(data,'--install',self.root),dict(state='installed',**identity))
            target = self.parent/identity['id']
            expected = installer.REQUIRED | {'resources/'+f for f in manifest['resources']}
            self.assertEqual({p.relative_to(target).as_posix() for p in target.rglob('*') if p.is_file()},expected)
            for name in expected:
                self.assertEqual((target/name).read_bytes(),archive.read(name))
            # Simulate an earlier install at the same absolute resource paths.
            scripts = [target/name for name in expected if name.endswith('.ps1')]
            previous = '0.0.0-0'
            (target/'provider.json').write_text(json.dumps(dict(manifest, version=previous)), encoding='utf8')
            for script in scripts:
                script.write_bytes(b'throw "old"')
            self.assertEqual(self.invoke(data,'--update',self.root,previous), dict(state='updated',**identity))
            backup, = self.parent.glob('.backup-*')
            for script in scripts:
                name = script.relative_to(target).as_posix()
                self.assertEqual(script.read_bytes(), archive.read(name))
                self.assertEqual((backup/name).read_bytes(), b'throw "old"')


if __name__ == '__main__':
    unittest.main()
