import test from 'node:test';
import assert from 'node:assert/strict';
import { constraintSymbols } from '../shared/constraint-symbols.js';

test('constraint rows read as symbols', () => {
  assert.equal(constraintSymbols('安装孔外侧边距不小于 1 倍安装孔径'), '安装孔外侧边距 ≥ 1 × 安装孔径');
  assert.equal(constraintSymbols('壁厚不超过 4 mm'), '壁厚 ≤ 4 mm');
  assert.equal(constraintSymbols('法兰垫片外圆 · 直径 80 mm'), '法兰垫片外圆 · ⌀80 mm');
  assert.equal(constraintSymbols('圆角 · 半径 2 mm'), '圆角 · R2 mm');
  assert.equal(constraintSymbols('支架 · 倾角 15 度'), '支架 · 倾角 15°');
  assert.equal(constraintSymbols('【参考】中心孔与外圆同轴【附图1 左上起 X10.0% Y15.0% W70.0% H50.0%】'), '中心孔 ◎ 外圆');
  assert.equal(constraintSymbols('曲轴与滚动轴承配合'), '曲轴 ↔ 滚动轴承');
  assert.equal(constraintSymbols('安装孔 · 数量 4 个'), '安装孔 · 数量 4 个');
});
