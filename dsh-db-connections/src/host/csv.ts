/**
 * RFC 4180 CSV 解析（导入用）。
 *
 * 支持：引号包裹、`""` 转义、字段内换行、CRLF、UTF-8 BOM。
 * 空行被忽略；列数不一致的行原样返回，由调用方按表头校验。
 */

/** 去掉 BOM。 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** 解析 CSV 文本。 */
export function parseCsv(text: string): string[][] {
  const source = stripBom(text)
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let index = 0
  const pushField = (): void => {
    row.push(field)
    field = ''
  }
  const pushRow = (): void => {
    pushField()
    if (row.length > 1 || row[0] !== '') rows.push(row)
    row = []
  }
  while (index < source.length) {
    const char = source[index]
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"'
          index += 2
          continue
        }
        inQuotes = false
        index += 1
        continue
      }
      field += char
      index += 1
      continue
    }
    if (char === '"') {
      inQuotes = true
      index += 1
      continue
    }
    if (char === ',') {
      pushField()
      index += 1
      continue
    }
    if (char === '\r') {
      index += source[index + 1] === '\n' ? 2 : 1
      pushRow()
      continue
    }
    if (char === '\n') {
      index += 1
      pushRow()
      continue
    }
    field += char
    index += 1
  }
  if (field !== '' || row.length > 0) pushRow()
  return rows
}

/** 把二维数组序列化成 CSV 文本（导出与测试用）。 */
export function stringifyCsv(rows: readonly (readonly unknown[])[]): string {
  const escapeCell = (value: unknown): string => {
    if (value === null || value === undefined) return ''
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
  }
  return rows.map(row => row.map(escapeCell).join(',')).join('\r\n')
}
