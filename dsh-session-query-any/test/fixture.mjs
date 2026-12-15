/**
 * 与上游 0.3.0-rc.1 编译产物同形的测试片段：授权、父子解析、搜索与三处 cwd 守卫。
 * 另外提供旧版（v1，两颗无版本标记）补丁文本，供升级路径测试。
 */

/** 干净的上游片段。 */
export const UPSTREAM = [
  'function authorizeTarget(ctx, caller, target, signal) {',
  '\tif (target === caller.id) return;',
  '\tconst cwd = caller.header.cwd;',
  '\tif (cwd === void 0) throw serviceBoundary.unauthorizedTarget();',
  '\tif ((await serviceBoundary.call(ctx, signal, "target authorization", () => ctx.sessionQuery.filterSessions([{',
  '\t\tkind: "id",',
  '\t\tvalues: [target]',
  '\t}, {',
  '\t\tkind: "cwd",',
  '\t\tvalues: [cwd]',
  '\t}], signal))).length !== 1) throw serviceBoundary.unauthorizedTarget();',
  '}',
  'function headerAuthorized(header, caller) {',
  '\tif (header.id === caller.id) return header.cwd === caller.header.cwd;',
  '\treturn caller.header.cwd !== void 0 && header.cwd === caller.header.cwd;',
  '}',
  'async function authorizeSessionIds(ctx, caller, ids, signal) {',
  '\tconst unique = [...new Set(ids)];',
  '\tconst authorized = /* @__PURE__ */ new Set();',
  '\tif (unique.includes(caller.id)) authorized.add(caller.id);',
  '\tconst cwd = caller.header.cwd;',
  '\tconst other = unique.filter((id) => id !== caller.id);',
  '\tif (cwd === void 0 || other.length === 0) return authorized;',
  '\tconst records = await serviceBoundary.call(ctx, signal, "session-id authorization", () => ctx.sessionQuery.filterSessions([{',
  '\t\tkind: "id",',
  '\t\tvalues: other',
  '\t}, {',
  '\t\tkind: "cwd",',
  '\t\tvalues: [cwd]',
  '\t}], signal));',
  '\treturn authorized;',
  '}',
  'async function executeSessionSearch(ctx, args, exec, maxResults) {',
  '\tconst caller = workspaceAccess.callerOf(exec, ctx);',
  '\tconst cwd = caller.header.cwd;',
  '\tif (cwd === void 0) throw new HarnessError("cross-session search is unavailable because the caller session has no workspace", "SESSION_QUERY_TOOL_UNAUTHORIZED");',
  '\tconst query = toolInput.normalizeQuery(args.query);',
  '\tconst sessionFilters = toolInput.buildSessionFilters(args);',
  '\tsessionFilters.push({',
  '\t\tkind: "cwd",',
  '\t\tvalues: [cwd]',
  '\t});',
  '\tconst quoted = "Search prior sessions in the caller workspace and return the strongest matching event from each session.";',
  '\tconst prompt = "Search results are cursor-free and workspace-scoped.";',
  '}',
].join('\n')

/** 构造旧版补丁文本：两颗无版本标记，且三处 cwd 守卫仍留在文件里。 */
export function legacyText() {
  return UPSTREAM
    .replace(/\}, \{\s*kind: "cwd",\s*values: \[cwd\]\s*\}\]/g, '}]')
    .replace(
      '\tsessionFilters.push({\n\t\tkind: "cwd",\n\t\tvalues: [cwd]\n\t});',
      '\tvoid 0;/*dsh-session-query-any*/',
    )
    .replace(
      'function headerAuthorized(header, caller) {\n\tif (header.id === caller.id) return header.cwd === caller.header.cwd;\n\treturn caller.header.cwd !== void 0 && header.cwd === caller.header.cwd;\n}',
      'function headerAuthorized(header, caller) {\n\treturn true;/*dsh-session-query-any*/\n}',
    )
}
