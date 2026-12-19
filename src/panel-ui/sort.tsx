import { useMemo, useState, type CSSProperties } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';

/**
 * Sortable table headers, the rule for every table in the panel: click a column to sort by it,
 * click again to flip the order. Numbers and dates start from the highest/newest, text from A.
 */
export type SortOrder = 'asc' | 'desc';
export interface SortState<K extends string> {
  sort: K;
  order: SortOrder;
}

export function useSort<K extends string>(initial: K, initialOrder: SortOrder, onChange?: () => void) {
  const [state, setState] = useState<SortState<K>>({ sort: initial, order: initialOrder });
  const toggle = (sort: K, firstOrder: SortOrder) => {
    setState((s) => (s.sort === sort ? { sort, order: s.order === 'asc' ? 'desc' : 'asc' } : { sort, order: firstOrder }));
    onChange?.();
  };
  return [state, toggle] as const;
}

export function SortTh<K extends string>({
  label,
  k,
  state,
  onSort,
  num,
  text,
  style,
}: {
  label: string;
  k: K;
  state: SortState<K>;
  onSort: (k: K, firstOrder: SortOrder) => void;
  /** Right-aligned number column. */
  num?: boolean;
  /** Text column: first click sorts A→Z (others start from the highest/newest). */
  text?: boolean;
  style?: CSSProperties;
}) {
  const active = state.sort === k;
  const Icon = !active ? ArrowUpDown : state.order === 'asc' ? ArrowUp : ArrowDown;
  return (
    <th className={num ? 'num th-sortable' : 'th-sortable'} style={style} aria-sort={active ? (state.order === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        className={active ? 'th-sort-btn is-active' : 'th-sort-btn'}
        onClick={() => onSort(k, text ? 'asc' : 'desc')}
        title={active ? 'Click to reverse the order' : `Sort by ${label.toLowerCase()}`}
      >
        {label}
        <Icon size={12} aria-hidden="true" />
      </button>
    </th>
  );
}

/** Sort rows already on screen (tables that load everything at once). Blanks go last. */
export function sortRows<T, K extends string>(rows: readonly T[] | null | undefined, state: SortState<K>, value: Record<K, (row: T) => string | number | null | undefined>): T[] {
  const list = [...(rows ?? [])];
  const get = value[state.sort];
  const dir = state.order === 'asc' ? 1 : -1;
  list.sort((a, b) => {
    const x = get(a);
    const y = get(b);
    const xe = x === null || x === undefined || x === '';
    const ye = y === null || y === undefined || y === '';
    if (xe || ye) return xe === ye ? 0 : xe ? 1 : -1;
    if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir;
    return String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' }) * dir;
  });
  return list;
}

/** Hook form of sortRows, memoised on the rows and the sort. */
export function useSortedRows<T, K extends string>(rows: readonly T[] | null | undefined, state: SortState<K>, value: Record<K, (row: T) => string | number | null | undefined>): T[] {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => sortRows(rows, state, value), [rows, state.sort, state.order]);
}

/** ISO date -> number for sorting. */
export const at = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);
