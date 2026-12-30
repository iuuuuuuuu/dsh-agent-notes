import { isAbsolute, relative, sep } from 'node:path';

/** 主动提醒与 Markdown 引用都只识别这些源码和配置文件。 */
export const SOURCE = /[.](?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|c|cc|cpp|cs|h|hpp|sh|bash|lua|dart|vue|svelte|css|scss|html|json|toml|ya?ml|sql|xml|proto)$/i;

/** 接受 Git 相对路径。不要先 normalize 再检查，否则 a/../b 会被无声接受。 */
export function sourcePath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f:]/.test(value)) return null;
  const path = value.replaceAll('\\', '/').replace(/^\.\//, '');
  return path.split('/').some(part => !part || part === '.' || part === '..') ? null : path;
}

export function within(base, path) {
  const rel = relative(base, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}
