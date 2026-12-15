/**
 * 浏览器文件读取：本地附件经 FileReader 读成 base64 原文。
 */

import { stripDataUrlPrefix } from './compose.ts'

/**
 * 把本地文件读成不带 `data:` 前缀的 base64 文本。
 * @param file - 用户选择的文件。
 * @returns base64 文本。
 * @throws 读取失败时抛出 FileReader 的错误。
 */
export function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => {
      reject(reader.error ?? new Error('FileReader failed'))
    }
    reader.onload = () => {
      resolve(stripDataUrlPrefix(typeof reader.result === 'string' ? reader.result : ''))
    }
    reader.readAsDataURL(file)
  })
}
