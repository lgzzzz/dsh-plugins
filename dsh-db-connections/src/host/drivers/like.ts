/**
 * SQL LIKE 的线性匹配（`%` 任意串、`_` 单字符）。
 *
 * 不用「把 LIKE 转成正则」：用户可控的 `%` 会编译成多个 `.*`，在长表名上
 * 触发灾难性回溯（一次只读调用即可冻结主线程）。这里用经典的星号回溯算法，
 * 最坏复杂度 O(模式长度 × 值长度)，不会指数爆炸。
 */

/**
 * 在已统一大小写的文本上做 LIKE 匹配。
 * @param pattern 小写化后的模式。
 * @param value 小写化后的文本。
 * @returns 命中时为 true。
 */
function matchLower(pattern: string, value: string): boolean {
  let patternIndex = 0
  let valueIndex = 0
  let starIndex = -1
  let starValueIndex = 0
  while (valueIndex < value.length) {
    if (patternIndex < pattern.length) {
      const char = pattern[patternIndex]
      if (char === '_' || char === value[valueIndex]) {
        patternIndex += 1
        valueIndex += 1
        continue
      }
      if (char === '%') {
        starIndex = patternIndex
        starValueIndex = valueIndex
        patternIndex += 1
        continue
      }
    }
    if (starIndex === -1) return false
    // 回溯到上一个 `%`，让它多吞一个字符。
    patternIndex = starIndex + 1
    starValueIndex += 1
    valueIndex = starValueIndex
  }
  while (patternIndex < pattern.length && pattern[patternIndex] === '%') patternIndex += 1
  return patternIndex === pattern.length
}

/**
 * 把一个 LIKE 模式编译成匹配函数。
 * @param pattern LIKE 模式（`%` / `_` 为通配符，其余字符按字面匹配）。
 * @param caseSensitive 是否区分大小写（默认不区分，与原实现一致）。
 * @returns 判断单个文本是否命中的函数。
 */
export function createLikeMatcher(pattern: string, caseSensitive = false): (value: string) => boolean {
  if (caseSensitive) return (value: string) => matchLower(pattern, value)
  const lowered = pattern.toLowerCase()
  return (value: string) => matchLower(lowered, value.toLowerCase())
}
