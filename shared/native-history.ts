import type { NativeParameterLinks } from './types.js';

// The recipient of a formula at export. The source label and the generated
// relation name cannot establish either the owner or the dimension.
const dimensions = {
  operation:['depth','diameter','radius','angle','distance','travel','start-limit','end-limit'],
  sketch:['length','radius','offset','distance','constraint'],
  support:['offset'],
  construction:['coordinate','offset'],
} as const;
type TargetOwner = keyof typeof dimensions;
export type NativeDimensionTarget = {
  [K in TargetOwner]: {owner:K;dimension:(typeof dimensions)[K][number]};
}[TargetOwner];
export type NativeDriverInput = {name:string;formula:string;target?:NativeDimensionTarget};

/** Older readers may know the formula registration but not its destination. */
export function knownDimensionTarget(target:NativeDimensionTarget):boolean {
  return !!target && typeof target.owner==='string' && Object.hasOwn(dimensions,target.owner)
    && dimensions[target.owner].some(d=>d===target.dimension);
}

// The formula stays on the tool. The ordinal identifies its Remove within a
// multi-tool source step, not a final wall or a separately editable diameter.
type CutConsumer = {step:number; treeName:string; ordinal?:number};
type Consumers = {usedBy:number[];cutConsumer?:CutConsumer};
type HistoryStep = {step?:number;kind?:string;inputs?:number[];treeName?:string;treeNames?:string[]};
type DriverUse<T> = {feature:T;formulas:string[];targets?:(NativeDimensionTarget|null)[]} & Consumers;

/**
 * @param history Placed operations in replay order, including tools without formulas.
 * @returns Consumers by step, with a named cut only for an unambiguous tool occurrence.
 */
export function indexHistoryConsumers(history:readonly HistoryStep[]) {
  const seen = new Set<number>();
  const consumers = new Map<number,Consumers>();
  for (const feature of history) {
    const {step,inputs} = feature;
    if (!step || !Number.isInteger(step) || step<1 || seen.has(step)) return;
    if (inputs) {
      const names = inputs.length===2 && !feature.treeNames?.length && feature.treeName ? [feature.treeName] :
        inputs.length>2 && feature.treeName===undefined ? feature.treeNames : undefined;
      const namedCut = feature.kind==='cut' && new Set(inputs).size===inputs.length && inputs.every(id=>id<step && seen.has(id)) &&
        Array.isArray(names) && names.length===inputs.length-1 &&
        names.every(name=>typeof name==='string' && name.trim()) &&
        new Set(names.map(name=>name.trim().toLowerCase())).size===names.length;
      for (const [position,id] of inputs.entries()) {
        const use:Consumers = consumers.get(id) ?? {usedBy:[]};
        // Repeated or incomplete operands never provide an ordered Remove name.
        if (namedCut && position>0 && !use.usedBy.length)
          use.cutConsumer = {step,treeName:names[position-1],...(inputs.length>2 && {ordinal:position})};
        else delete use.cutConsumer;
        if (use.usedBy.at(-1)!==step) use.usedBy.push(step);
        consumers.set(id,use);
      }
    }
    seen.add(step);
  }
  return consumers;
}

/**
 * @param links Parameter roots declared by the single-part export.
 * @param history Replay steps in export order, including steps with no drivers.
 * @param consumers Optional precomputed uses for the same history.
 * @returns Driven steps by exact source name, or undefined for absent or incomplete evidence.
 * A unique named cut using the driven step as its tool is supplemental export evidence.
 */
export function indexHistoryDrivers<T extends HistoryStep & {
  driverInputs?:NativeDriverInput[];
}>(
  links:NativeParameterLinks|undefined, history:readonly T[], consumers=indexHistoryConsumers(history),
): Map<string,DriverUse<T>[]>|undefined {
  if (!links?.linked.length) return;
  const index = new Map<string,DriverUse<T>[]>();
  for (const {name} of links.linked) {
    if (typeof name!=='string' || !name.trim() || index.has(name)) return;
    index.set(name,[]);
  }
  if (!consumers) return;
  for (const feature of history) {
    const {step,driverInputs} = feature;
    // Imported stock is a fixed body. Contradictory evidence invalidates
    // the complete index, including any counts already accumulated.
    if (!Array.isArray(driverInputs) || (feature.kind==='stock' && driverInputs.length)) return;
    for (const input of driverInputs) {
      const uses = index.get(input?.name);
      if (!uses || typeof input.formula!=='string' || !input.formula.trim()) return;
      const target=input.target && knownDimensionTarget(input.target) ? input.target : null;
      let use = uses.at(-1);
      if (use?.feature!==feature) {
        use={feature,formulas:[],...(consumers.get(step!) ?? {usedBy:[]})};
        uses.push(use);
      }
      // Keep partial evidence aligned, including legacy slots before the first
      // known target. An old receipt still has no targets field.
      if (target && !use.targets) use.targets=Array(use.formulas.length).fill(null);
      use.targets?.push(target);
      use.formulas.push(input.formula);
    }
  }
  for (const uses of index.values()) if (!uses.length) return;
  return index;
}
