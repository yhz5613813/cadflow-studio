"""Run with CADFlow, OCP and a staged STUDIO_CATPART_SERVICE containing the pinned runtime."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
import unittest

import cadflow as cad


@unittest.skipUnless(os.environ.get('STUDIO_CATPART_SERVICE'), 'requires staged private runtime')
class WorkbenchSheets(unittest.TestCase):
    def test_stream_budget_includes_only_retained_lines(self):
        service = Path(os.environ['STUDIO_CATPART_SERVICE']).resolve()
        sys.path[:0] = [str(service / 'scripts'), str(next((service / 'resources/catpart').glob('08ee0785*')))]
        from independent_spline_stream import _reference_nets, build_many
        writer = runpy.run_path(str(service / 'scripts/experimental-catpart.py'))
        self.assertEqual(writer['_refusal_code'](ValueError('too many geometry records for the observed layout')),
                         'geometry-record-limit')
        grid = [[(5*i, 7*j, i*j/8) for j in range(10)] for i in range(10)]
        dense = (grid, None, None)
        # 26 dense grids fit, 27 exceed 65535 even though geometry alone fits.
        _reference_nets([dense]*26)
        with self.assertRaisesRegex(ValueError, 'too many geometry records'):
            build_many('dense.CATPart', [dense]*27, reference_skeleton=True)
        with self.assertRaisesRegex(ValueError, 'too many geometry records'):
            build_many('large.CATPart', [dense]*1983)
        clustered = [[(i/10000, 7*j, 0) for j in range(10)] for i in range(10)]
        _, details = _reference_nets([(clustered, None, None)]*27)
        self.assertTrue(all(row['skipped_reference_lines'] == 90 for row in details))

    def test_checked_independent_faces(self):
        service = Path(os.environ['STUDIO_CATPART_SERVICE']).resolve()
        sys.path.insert(0, str(service / 'scripts'))
        writer = runpy.run_path(str(service / 'scripts/experimental-catpart.py'))
        runtime = service / 'resources/catpart' / writer['REVISION']
        with TemporaryDirectory() as temp:
            root = Path(temp)
            for count in (2, 3, 4):
                grid = [[(8*i, 6*j, i*j/2+i*i) for j in range(3)] for i in range(2*count+2)]
                with cad.GraphSession():
                    faces = [cad.make_bezier_surface_rface(grid[i:i+3]) for i in range(0, 2*count, 2)]
                    if count == 3:
                        faces[-1] = cad.make_bspline_surface_rface(grid[4:], u_degree=2, v_degree=2,
                            u_knots=[0, 1, 3], v_knots=[0, 1], u_mults=[3, 1, 3], v_mults=[3, 3])
                    shell = cad.sew_faces_rshell(faces)
                step, manifest = root / 'source.step', root / 'manifest.json'
                cad.export_step(shell, str(step))
                digest = hashlib.sha256(step.read_bytes()).hexdigest()
                record = dict(engine='cadflow', source_sha256=digest, sourceHash='a'*64, design_status='captured',
                              design_record=cad.design_record(shell), artifacts=[dict(path=step.name, hash=digest, size=step.stat().st_size)])
                manifest.write_text(json.dumps(record))
                options = dict(brep=True, workbench=True, bundled=True, shape_kind='spline-set')
                rejected = root / 'rejected.CATPart'
                for net in (False, True):
                    output = root / f'set-{count}-{net}.CATPart'
                    report = json.loads(writer['export'](runtime, step, manifest, output, reference_skeleton=net, **options))
                    self.assertGreater(output.stat().st_size, 0)
                    self.assertEqual(report['sheets'], count)
                    self.assertEqual(len({tuple(s['source_path']) for s in report['surfaces']}), count)
                    self.assertEqual(len({s['history'] for s in report['surfaces']}), count)
                    self.assertEqual(report['reference_features'], (71 if count == 3 else 21*count) if net else 0)
                    self.assertEqual(report.get('offline_only', False), count > 3)
                    self.assertEqual('historical_evidence' in report, count <= 3)
                    self.assertEqual(report['edit_scope'], 'reference-poles-only' if net else 'geometry-only')
                    self.assertFalse(report['sewn'] or report['shared_topology'] or report['live_geometry'] or report['catia_verified'])
                params = record['design_record']['nodes'][0]['params']
                params['weights'] = [[1, 1, 1], [1, 2, 1], [1, 1, 1]]
                manifest.write_text(json.dumps(record))
                with self.assertRaisesRegex(ValueError, 'non-rational'):
                    writer['export'](runtime, step, manifest, rejected, **options)
                self.assertFalse(rejected.exists())
                del params['weights']
                params['control_points'][0][0][2] += 1
                manifest.write_text(json.dumps(record))
                with self.assertRaisesRegex(ValueError, 'No complete match'):
                    writer['export'](runtime, step, manifest, rejected, **options)
                self.assertFalse(rejected.exists())


if __name__ == '__main__':
    unittest.main()
