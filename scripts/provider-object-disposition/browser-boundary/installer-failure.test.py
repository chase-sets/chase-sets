import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('installer_failure', Path(__file__).with_name('installer-failure.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class InstallerFailureFixtures(unittest.TestCase):
    def test_dependency_scan_keeps_native_candidates_without_probing_every_asset(self):
        source = Path(__file__).with_name('install-ci.sh').read_text()
        # Exercise only the unprivileged candidate loop, not the installer.
        loop = source.split('timing resolve-dependencies\n', 1)[1].split('done < <(find', 1)[0]
        loop = loop.replace('/usr/bin/readelf', 'probe')
        with tempfile.TemporaryDirectory() as root:
            samples = [b'\x7fELF', b'!<arch>\n', b'!<thin>\n', b'', b'\x7fE', b'font', b'\0' * 32, b'png\n']
            paths = [Path(root) / f'input {i}' for i in range(len(samples))]
            for path, data in zip(paths, samples):
                path.write_bytes(data)
            result = subprocess.run(
                ['bash', '--noprofile', '--norc', '-c',
                 'set -eu\nexec 3>&1\nprobe() { printf "%s\\0" "$2" >&3; }\n' + loop +
                 'done < <(printf "%s\\0" "$@")', '--', *paths],
                capture_output=True, check=True, timeout=5,
            )
            self.assertEqual(result.stdout, b''.join(bytes(path) + b'\0' for path in paths[:5]))

    def test_dependency_resolution_keeps_each_binary_and_rejects_partial_output(self):
        source = Path(__file__).with_name('install-ci.sh').read_text()
        scan = source.split('timing resolve-dependencies\n', 1)[1].split('mark private-root-files', 1)[0]
        scan = scan.replace('/usr/bin/readelf', 'probe').replace('/usr/bin/python3 /usr/bin/lddtree', 'resolve')
        # Run the shipped scan with synthetic tools and an ordered input list. No host installation.
        tools = r'''
set -Eeuo pipefail
target=/synthetic
mode=$1
shift
exec 3>&1
probe() { test "$2" != "$rejected"; }
resolve() {
  printf 'resolve:%s\n' "$#" >&3
  printf '%s\n' "$@" >&3
  printf '/lib/shared.so\n'
  if test "$mode" = partial; then return 19; fi
  if test "$mode" = missing; then printf 'missing.so\n'; fi
}
realpath() { printf '%s\n' "$2"; }
install() { printf 'install:%s\n' "$9"; }
refuse() { exit 23; }
rejected=$2
'''
        scan = scan.replace('find "$target/root/browser" -type f -print0', 'printf "%s\\0" "$@"')
        with tempfile.TemporaryDirectory() as root:
            paths = [Path(root) / f'binary {i}' for i in range(3)]
            for path in paths:
                path.write_bytes(b'\x7fELF')

            def run(mode):
                return subprocess.run(['bash', '--noprofile', '--norc', '-c', tools + scan, '--', mode, *paths],
                                      capture_output=True, text=True, timeout=5)

            expected = f'resolve:3\n-l\n{paths[0]}\n{paths[2]}\n'
            result = run('success')
            self.assertEqual((result.returncode, result.stdout, result.stderr),
                             (0, expected + 'install:/synthetic/root/lib/shared.so\n', ''))
            partial = run('partial')
            self.assertEqual((partial.returncode, partial.stdout), (19, expected))
            self.assertEqual(run('missing').returncode, 23)
            for path in paths:
                path.write_bytes(b'data')
            empty = run('empty')
            self.assertEqual((empty.returncode, empty.stdout, empty.stderr), (0, '', ''))

    def test_one_expected_stage_changes_not_native_command_or_inventory(self):
        source = Path(__file__).with_name('install-ci.sh').read_text()
        changed = module.synthetic_source(source)
        self.assertEqual(changed.replace('refusal mapping-write direct_probe', 'refusal arguments direct_probe'), source)
        for source in ('', source + source):
            with self.assertRaises(ValueError):
                module.synthetic_source(source)

    def test_full_original_status_and_output_are_required(self):
        stdout = module.expected_output(1001, 1001)
        stderr = b'provider-boundary-installer-refused:negative-mapping-write-output\n'
        self.assertEqual(len(b'provider-boundary-refused:arguments\n'), 36)
        # Byte count is the exact original native refusal, not a display truncation.
        self.assertTrue(module.check_failure(subprocess.CompletedProcess([], 1, stdout, stderr), 1001, 1001))
        for code, out, err in ((0, stdout, stderr), (78, stdout, stderr), (1, stdout + b'extra', stderr),
                               (1, b'SYNTHETIC_PRIVATE' + stdout, stderr), (1, stdout, stderr + b'SYNTHETIC_PRIVATE'), (1, stdout.replace(b'status=78', b'status=143'), stderr)):
            self.assertFalse(module.check_failure(subprocess.CompletedProcess([], code, out, err), 1001, 1001))

    def test_timing_is_opt_in_and_default_output_still_matches_exact_negative_receipt(self):
        source = Path(__file__).with_name('install-ci.sh').read_text()
        # Run only the emitter definitions, never the installer or any host tooling.
        header, remaining = module.synthetic_source(source).split('\nrefuse() {', 1)
        stages = ('copy-inputs', 'resolve-dependencies', 'build-inventory', 'load-profile')
        for stage in stages:
            self.assertIn(f'mark {stage}\ntiming {stage}\n', remaining)
        expected = module.expected_output(1001, 1001)
        stderr = b'provider-boundary-installer-refused:negative-mapping-write-output\n'
        for mode in ('unset', 'unrecognized', 'reinstall'):
            with self.subTest(mode=mode):
                timings = subprocess.run(
                    ['bash', '--noprofile', '--norc', '-s', '--', mode, *stages],
                    input=(header + '\nunset PROVIDER_BOUNDARY_SETUP_TIMING\n'
                           'if test "$1" != unset; then export PROVIDER_BOUNDARY_SETUP_TIMING="$1"; fi\n'
                           'for stage in "${@:2}"; do timing "$stage"; done\n').encode(),
                    capture_output=True, check=True, timeout=5,
                )
                self.assertEqual(timings.stderr, b'')
                rows = timings.stdout.splitlines(keepends=True)
                if mode == 'reinstall':
                    self.assertEqual(len(rows), len(stages))
                output = expected
                for stage, row in zip(stages, rows):
                    self.assertRegex(row, rb'^provider-boundary-installer-timing:' + stage.encode() +
                                     rb':[0-9]{10}\.[0-9]{6}\n$')
                    marker = b'provider-boundary-installer-stage:' + stage.encode() + b'\n'
                    output = output.replace(marker, marker + row, 1)
                receipt = subprocess.CompletedProcess([], 1, output, stderr)
                self.assertEqual(module.check_failure(receipt, 1001, 1001), mode != 'reinstall')


if __name__ == '__main__':
    unittest.main()
