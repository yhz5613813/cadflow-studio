import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { NativePlugins, type NativeInput } from '../server/native-plugins.js';

/** Issue a real menu token without installing a CAD provider or invoking a CAD application. */
export async function offeredToken(t:TestContext, input:()=>Promise<NativeInput>) {
  const selected=await input();
  const plugins=new NativePlugins(selected.root);
  const provider={actions:async()=>({offers:[{id:'inspect',source:true}],warnings:[]})};
  t.mock.method(plugins,'list',async()=>[{id:'test',enabled:true}]);
  t.mock.method(plugins,'load',async()=>({provider,format:'CATPart',actionFormats:new Map()}));
  const menu=await plugins.menu(async()=>selected);
  const token=menu.offers[0]?.token;
  assert.ok(token,JSON.stringify(menu.warnings));
  return token;
}
