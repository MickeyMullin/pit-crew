// test/jira-export.ts
// an invented Jira CSV export for the import's tests: a byte order mark, repeated headers (Labels, Watchers, Comment, and links), columns nothing reads, CRLF rows, and a description over several lines with commas and quotes in it. Every key, name, and word is invented
export type ExportRow = { key: string, summary?: string, status?: string, category?: string, assignee?: string, parent?: string, updated?: string }

export const exportHeader = ['Summary', 'Issue key', 'Issue id', 'Status', 'Status Category', 'Assignee', 'Assignee Id', 'Labels', 'Labels', 'Labels', 'Watchers', 'Watchers', 'Description', 'Outward issue link (Blocks)', 'Outward issue link (Blocks)', 'Comment', 'Comment', 'Parent', 'Parent key', 'Parent summary', 'Updated']

const quoted = (cell: string): string => /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell

export const invented = 'First line, with a comma\nsecond line with "quotes"\n\nlast line'

export const jiraExport = (rows: readonly ExportRow[], { header = exportHeader, description = invented }: { header?: readonly string[], description?: string } = {}): string => {
  const cellsOf = (row: ExportRow, index: number): string[] => {
    const values: Record<string, string> = {
      Summary: row.summary ?? `Invented ${row.key}`, 'Issue key': row.key, 'Issue id': String(9000 + index), Status: row.status ?? 'To Do', 'Status Category': row.category ?? 'To Do', Assignee: row.assignee ?? '', 'Assignee Id': 'invented-id',
      Labels: 'invented', Watchers: 'Pat Example', Description: description, Comment: '22/Dec/26 1:00 PM;Pat Example;Done, or "nearly"', Parent: '8000', 'Parent key': row.parent ?? '', 'Parent summary': 'Invented parent', Updated: row.updated ?? '',
    }
    return header.map((name) => values[name] ?? '')
  }
  return `\ufeff${[header, ...rows.map(cellsOf)].map((cells) => cells.map(quoted).join(',')).join('\r\n')}\r\n`
}
