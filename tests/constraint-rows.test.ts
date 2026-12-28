import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalRow } from '../shared/constraint-rows.js';
import { parameterLinks } from '../shared/parameter-links.js';
import { dimension, linkDimension } from '../src/scene/measurements.js';

test('Chinese rows, markers and units are read unchanged', () => {
  const rows = ['中心通孔 · 直径 76 mm ±0.1 mm', '法兰盘体 · 外径 165 mm', '安装孔 · 数量 8 个', '立板自底板底面 · 高度 80 mm',
    '安装孔 · 外侧边距 ≥ 1 × 孔径', '【参考】安装孔 · 贯通【附图1 左上起 X10.0% Y15.0% W70.0% H50.0%】', '保持法兰外径和板厚不变',
    '整体 · 沿 X 轴总长 8 cm', '最小净距≥13.5 mm', '均布 8 个 Ø18 mm 安装孔', '首孔中心相对 X 正向逆时针 15°', '上述 8 个安装孔均贯穿板厚',
    '分度圆直径 125 mm', 'PCD 125 mm', '安装孔 · M8 螺纹', '无新增约束', '槽宽 2.6 cm ± 0.1 mm', '中心孔 · R5 倒角', '实心圆柱体（无孔）'];
  for (const row of rows) assert.equal(canonicalRow(row), row);
});

test('English numeric rows bind the same quantity, tolerance and count as Chinese rows', () => {
  const pairs: [string, string][] = [
    ['Center through hole · diameter 76 mm ±0.1 mm', '中心通孔 · 直径 76 mm ±0.1 mm'],
    ['Flange disc · thickness 2 cm', '法兰 · 厚度 2 cm'],
    ['Mounting holes · hole dia. 18 mm, tolerance ±0.2 mm', '安装孔 · 孔径 18 mm，公差 ±0.2 mm'],
    ['Mounting holes · count 8', '安装孔 · 数量 8'],
    ['Bolt holes · quantity 6 pcs', '螺栓孔 · 数量 6 个'],
    ['Shaft · radius 4 mm', 'Shaft · 半径 4 mm'],
    ['Middle shaft segment · axial length 30 mm', '中间段 · 轴向长度 30 mm'],
  ];
  for (const [english, chinese] of pairs) {
    const spec = dimension(english), expected = dimension(chinese);
    assert.ok(spec, english);
    assert.deepEqual({ ...spec, label: undefined }, { ...expected, label: undefined });
  }
  assert.equal(dimension('Mounting holes · count 8 mm'), undefined);
  assert.equal(dimension('Center hole · diameter approx. 76 mm'), undefined);
  assert.equal(dimension('Center hole · diameter at least 76 mm'), undefined);
});

test('an English parameter label links the English row of the same quantity', () => {
  const params = { source: 'body.py', name: 'Dimensions', line: 1, kind: 'params', inputs: [],
    parameters: ['W = 24 # ui: slider(10, 120, unit="mm", label="Slot width")'] };
  const links = parameterLinks([params]);
  assert.equal(linkDimension('Slot · width 24 mm', links)?.parameter.name, 'W');
  assert.equal(linkDimension('Slot · length 24 mm', links), undefined);
});
