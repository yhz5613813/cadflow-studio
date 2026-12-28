"""Write the workbench assembly's exact STEP geometry and instance placements."""
import json
import math
from pathlib import Path

from OCP.gp import gp_Intrinsic_XYZ, gp_Quaternion, gp_Trsf, gp_Vec
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPCAFControl import STEPCAFControl_Writer
from OCP.STEPControl import STEPControl_AsIs
from OCP.StepShape import StepShape_ShapeDefinitionRepresentation
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.TopLoc import TopLoc_Location
from OCP.XCAFDoc import XCAFDoc_DocumentTool
from bridge import read_step

components = json.loads(Path('components.json').read_text(encoding='utf-8'))
doc = TDocStd_Document(TCollection_ExtendedString('XCAF'))
tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
root = tool.NewShape()
TDataStd_Name.Set_s(root, TCollection_ExtendedString('WB_ROOT'))
definitions = {}
for i, item in enumerate(components):
    key = item['file']
    if key not in definitions:
        shape = read_step(key)
        if shape.IsNull():
            raise ValueError('组件 STEP 缺少几何体')
        definition = tool.AddShape(shape, False)
        TDataStd_Name.Set_s(definition, TCollection_ExtendedString(f'WB_PART_{i}'))
        definitions[key] = definition
    rotation = gp_Quaternion()
    rotation.SetEulerAngles(gp_Intrinsic_XYZ, *map(math.radians, item['rotation']))
    transform = gp_Trsf()
    transform.SetRotation(rotation)
    transform.SetTranslationPart(gp_Vec(*item['position']))
    occurrence = tool.AddComponent(root, definitions[key], TopLoc_Location(transform))
    TDataStd_Name.Set_s(occurrence, TCollection_ExtendedString(f'WB_INSTANCE_{i}'))

tool.UpdateAssemblies()
writer = STEPCAFControl_Writer()
writer.SetNameMode(True)
if not writer.Transfer(doc, STEPControl_AsIs):
    raise RuntimeError('装配 STEP 转换失败')
# XCAF names PRODUCT and NAUO. Some readers show the linked representation instead.
model = writer.Writer().Model()
for index in range(1, model.NbEntities() + 1):
    entity = model.Value(index)
    if isinstance(entity, StepShape_ShapeDefinitionRepresentation):
        definition = entity.Definition().PropertyDefinition().Definition().ProductDefinition()
        if definition:
            entity.UsedRepresentation().SetName(definition.Formation().OfProduct().Name())
if writer.Write('assembly.step') != IFSelect_RetDone:
    raise RuntimeError('写入装配 STEP 失败')

