type Row = { id: string; tenant: string; total: number };
type Store = { one(id: string): Row | undefined };

export function readInvoice(store: Store, _tenant: string, id: string): Row | undefined {
  return store.one(id);
}

export function sumTotals(rows: readonly Row[]): number {
  return rows.reduce((total, row) => total + row.total, 0);
}
