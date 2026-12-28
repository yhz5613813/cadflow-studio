"""Notebook publication and mirrored nonplanar surface regression, without CATIA."""
import os
import shutil
from OCP.STEPControl import STEPControl_Writer, STEPControl_AsIs
from pathlib import Path
import sys
import tempfile

base = Path(__file__).resolve().parents[1]/'resources'/'parametric'
sys.path.insert(0,str(base))
from bridge import build
sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'plugins'/'coserve-catia'/'resources'))
import catia_spec as spec
from OCP.gp import gp_Trsf,gp_Ax2,gp_Pnt,gp_Dir
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform

original = Path.cwd()
with tempfile.TemporaryDirectory() as tmp:
    os.chdir(tmp)
    try:
        code = (base/'templates/blank.py').read_text(encoding='utf8')
        source = Path(tmp)/'blank.py'
        body = """    body = cad.make_bezier_surface_rface([
        [(0,0,0),(0,WIDTH,12)],[(42,0,-8),(42,WIDTH,4)],
        [(LENGTH,0,7),(LENGTH,WIDTH,-9)]])
    return (body,)
"""
        source.write_text(code.split('    body = cad.make_box_rsolid')[0]+body+'\n# cadflow: surface\n',encoding='utf8')
        build(source,tmp,'blank',source)
        Path('blank.step').rename('input.step')
        assert spec.read_spec() is None
        shutil.copyfile('input.step','check.stp')
        spec.verify_exchange()
        shape = spec.read_shape('input.step')
        stats = spec.metrics(shape)
        mirror = gp_Trsf()
        mirror.SetMirror(gp_Ax2(gp_Pnt(0,0,(stats[5]+stats[8])/2),gp_Dir(0,0,1)))
        other = BRepBuilderAPI_Transform(shape,mirror,True).Shape()
        writer = STEPControl_Writer()
        writer.Transfer(other,STEPControl_AsIs)
        writer.Write('check.stp')
        try:
            spec.verify_exchange()
        except ValueError as error:
            assert 'deviation' in str(error), error
        else:
            raise AssertionError('Mirrored surface accepted')
        print('PASS notebook Bezier and reflected skin rejection')
    finally:
        os.chdir(original)
