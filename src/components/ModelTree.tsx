import { useMemo, useState } from 'react';
import { Box, ChevronDown, ChevronRight, Eye, EyeOff, Layers3, Search, X } from 'lucide-react';
import type { MeshInfo, Selection } from '../scene/renderer';
import { tr } from '../../shared/i18n';

const names: Record<string, [string, string]> = {
  frame: ['中框与结构件', 'Frame and structure'], front: ['屏幕与前面板', 'Screen and front panel'], rear: ['后盖', 'Back cover'], camera: ['摄像模组', 'Camera module'],
  cameras: ['摄像模组', 'Camera module'], battery: ['电池', 'Battery'], pcb: ['电路板', 'Circuit board'], mainboard: ['主板', 'Mainboard'],
  shields: ['屏蔽罩', 'Shields'], coil: ['无线充电', 'Wireless charging'], connectors: ['连接器', 'Connectors'], buttons: ['按键', 'Buttons'],
  thermal: ['散热组件', 'Thermal parts'], screws: ['紧固件', 'Fasteners'], display: ['显示组件', 'Display'], flex: ['柔性排线', 'Flex cables'],
  electronics: ['电路与电子元件', 'Circuits and electronics'],
};
const label = (key: string) => Object.hasOwn(names, key) ? tr(...names[key]) : '';
export function ModelTree({meshes, selection, name, select, visibility}: {
  meshes: MeshInfo[]; selection: Selection | null; name: string;
  select: (id: string) => void; visibility: (ids: string[], visible: boolean) => void;
}) {
  const [query, setQuery] = useState(''), [expanded, setExpanded] = useState<Set<string>>(new Set()), [limits,setLimits] = useState<Record<string,number>>({});
  const groups = useMemo(() => {
    const found = new Map<string, MeshInfo[]>();
    for (const mesh of meshes) {
      const key = mesh.group || tr('模型部件', 'Model parts');
      if (query && ![mesh.name,key,label(key)].join(' ').toLowerCase().includes(query.toLowerCase())) continue;
      const items = found.get(key) || []; items.push(mesh); found.set(key, items);
    }
    return [...found.entries()];
  },[meshes,query]);
  const grouped = groups.length > 1;
  return <><div className="tree-search"><Search size={14}/><input aria-label={tr('搜索模型部件', 'Search model parts')} placeholder={tr('搜索部件或分组…', 'Search parts or groups…')} value={query} onChange={event=>setQuery(event.target.value)}/>{query && <button aria-label={tr('清空搜索', 'Clear search')} onClick={()=>setQuery('')}><X size={12}/></button>}</div>
    <div className="tree-root"><ChevronDown size={13}/><Box size={15}/><strong title={name}>{name}</strong></div>
    {groups.map(([key,items]) => {
      const open = !grouped || !!query || expanded.has(key), visible = items.some(item=>item.visible), limit = limits[key] || 80;
      return <div className="model-group" key={key}>
        {grouped && <div className="model-group-heading"><button onClick={()=>setExpanded(old=>{ const next=new Set(old); next.has(key)?next.delete(key):next.add(key); return next; })} aria-expanded={open}>{open?<ChevronDown size={12}/>:<ChevronRight size={12}/>}<Layers3 size={14}/><span>{label(key) || key}</span><small>{items.length}</small></button><button className="group-visibility" aria-label={tr(`${visible?'隐藏':'显示'}分组 ${label(key) || key}`, `${visible?'Hide':'Show'} group ${label(key) || key}`)} onClick={()=>visibility(items.map(item=>item.id),!visible)}>{visible?<Eye size={13}/>:<EyeOff size={13}/>}</button></div>}
        {open && items.slice(0,limit).map(mesh=><div className={`tree-row ${selection?.meshId===mesh.id?'selected':''} ${!mesh.visible?'is-hidden':''}`} key={mesh.id}><button className="tree-item" title={mesh.name} onClick={()=>select(mesh.id)}><span className="tree-line"/><Box size={13}/><span>{mesh.name.replace(/^AUREL_ONE_/, '').replaceAll('_',' ')}</span></button><button className="visibility" aria-label={`${mesh.visible?tr('隐藏', 'Hide'):tr('显示', 'Show')} ${mesh.name}`} onClick={()=>visibility([mesh.id],!mesh.visible)}>{mesh.visible?<Eye size={12}/>:<EyeOff size={12}/>}</button></div>)}
        {open && items.length>limit && <button className="tree-more" onClick={()=>setLimits(old=>({...old,[key]:limit+100}))}>{tr(`再显示 ${Math.min(100,items.length-limit)} 个部件`, `Show ${Math.min(100,items.length-limit)} more parts`)}</button>}
      </div>;
    })}
    {!groups.length && <div className="small-empty">{query?tr('没有匹配的部件', 'No matching parts'):tr('模型载入后显示部件', 'Parts appear once the model loads')}</div>}
  </>;
}
