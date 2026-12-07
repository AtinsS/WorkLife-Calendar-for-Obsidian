/**
 * Pure project-tree helpers (no react-native): flatten for rendering and
 * drag&drop moves with nesting. Both UIs (app + plugin) use the same rules:
 * sortOrder orders siblings; parentId nests; a move renumbers the touched
 * sibling groups.
 */

import type { IProject } from "./types";

export interface ProjectRow {
  project: IProject;
  depth: number;
  hasChildren: boolean;
}

function bySort(a: IProject, b: IProject): number {
  return (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name);
}

/** Children of a parent (null = top level), sorted. */
export function childrenOf(projects: IProject[], parentId: string | null): IProject[] {
  return projects.filter((p) => (p.parentId ?? null) === parentId).sort(bySort);
}

/**
 * Depth-first flattened rows for rendering (indent by depth).
 * Cycles (broken data) are cut: a node is emitted once.
 */
export function flattenProjects(projects: IProject[], includeArchived = false): ProjectRow[] {
  const list = includeArchived ? projects : projects.filter((p) => !p.archived);
  const rows: ProjectRow[] = [];
  const seen = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    for (const p of childrenOf(list, parentId)) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      const kids = childrenOf(list, p.id).filter((c) => includeArchived || !c.archived);
      rows.push({ project: p, depth, hasChildren: kids.length > 0 });
      walk(p.id, depth + 1);
    }
  };
  walk(null, 0);
  // orphans with a missing parent fall back to the top level
  for (const p of list) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    rows.push({ project: p, depth: 0, hasChildren: false });
  }
  return rows;
}

/** Ids of the node and all its descendants (for cycle checks and deletes). */
export function subtreeIds(projects: IProject[], rootId: string): Set<string> {
  const out = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of projects) {
      if (p.parentId && out.has(p.parentId) && !out.has(p.id)) {
        out.add(p.id);
        grew = true;
      }
    }
  }
  return out;
}

/**
 * Hide descendants of collapsed rows (DFS order in → out).
 * A row is visible when no ancestor in the flattened prefix is collapsed.
 */
export function visibleRows(rows: ProjectRow[], collapsed: Set<string>): ProjectRow[] {
  const out: ProjectRow[] = [];
  let skipDepth: number | null = null;
  for (const r of rows) {
    if (skipDepth !== null) {
      if (r.depth > skipDepth) continue;
      skipDepth = null;
    }
    out.push(r);
    if (r.hasChildren && collapsed.has(r.project.id)) skipDepth = r.depth;
  }
  return out;
}

export type DropPosition =
  | { kind: "nest"; targetId: string } // become a child of target (append)
  | { kind: "before"; targetId: string } // same level, before target
  | { kind: "after"; targetId: string } // same level, after target
  | { kind: "root" }; // top level, end

/**
 * Apply a drag&drop move. Returns a new array (sortOrder renumbered within
 * the affected sibling groups) or null when the move is illegal (into self
 * or own descendant).
 */
export function moveProject(
  projects: IProject[],
  dragId: string,
  drop: DropPosition,
): IProject[] | null {
  const drag = projects.find((p) => p.id === dragId);
  if (!drag) return null;

  const subtree = subtreeIds(projects, dragId);
  const targetId = "targetId" in drop ? drop.targetId : null;
  if (targetId && subtree.has(targetId)) return null; // no cycles

  // where does the dragged node land?
  let newParent: string | null;
  let beforeId: string | null;
  switch (drop.kind) {
    case "nest":
      newParent = drop.targetId;
      beforeId = null;
      break;
    case "before": {
      const t = projects.find((p) => p.id === drop.targetId);
      if (!t) return null;
      newParent = t.parentId ?? null;
      beforeId = t.id;
      break;
    }
    case "after": {
      const t = projects.find((p) => p.id === drop.targetId);
      if (!t) return null;
      newParent = t.parentId ?? null;
      const siblings = childrenOf(projects, newParent).filter((s) => !subtree.has(s.id));
      const idx = siblings.findIndex((s) => s.id === t.id);
      beforeId = siblings[idx + 1]?.id ?? null;
      break;
    }
    case "root":
      newParent = null;
      beforeId = null;
      break;
  }

  const byId = new Map(projects.map((p) => [p.id, { ...p }]));
  const dragged = byId.get(dragId);
  if (!dragged) return projects.map((p) => ({ ...p }));
  dragged.parentId = newParent;

  const withoutMoved = [...byId.values()].filter((p) => !subtree.has(p.id));

  // splice the moved root into the new sibling group and renumber it
  const group = childrenOf(withoutMoved, newParent);
  const at = beforeId ? group.findIndex((s) => s.id === beforeId) : group.length;
  const movedRoot = byId.get(dragId);
  if (!movedRoot) return projects.map((p) => ({ ...p }));
  const ordered = [...group.slice(0, at < 0 ? group.length : at), movedRoot, ...group.slice(at < 0 ? group.length : at)];
  ordered.forEach((p, i) => {
    const row = byId.get(p.id);
    if (row) row.sortOrder = i;
  });

  // renumber the old sibling group when the parent changed
  const oldParent = drag.parentId ?? null;
  if (oldParent !== newParent) {
    childrenOf(withoutMoved, oldParent).forEach((p, i) => {
      const row = byId.get(p.id);
      if (row) row.sortOrder = i;
    });
  }

  return [...byId.values()];
}
