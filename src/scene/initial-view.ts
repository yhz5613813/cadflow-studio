import type { Stance } from './renderer';

export type ViewMemory = {
  /** Parts already shown in this workbench. Switching back should not replay growth. */
  parts: Map<string, Stance>;
  /** A persisted camera from a previous workbench, before any model has been drawn. */
  restored?: { part: string; stance: Stance };
};

export function initialView(memory: { store: ViewMemory; part: string } | undefined, alreadyShown: boolean) {
  if (!memory || alreadyShown) return { grow: false, stance: undefined };
  const { store, part } = memory;
  const visited = store.parts.get(part);
  return {
    grow: !visited,
    stance: visited ?? (store.restored?.part === part ? store.restored.stance : undefined),
  };
}
