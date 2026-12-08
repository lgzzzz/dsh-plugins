/**
 * 「正在使用的会话」在左栏里的高亮规则。
 *
 * 上游只给选中行一层与悬停同值的底色：`…_sessionRow.…_selected` 与
 * `…_searchResultRow.…_selected` 都是 `background-color: var(--dsw-alias-interactive-bg-hover)`
 * （浅色主题 rgba(38, 49, 72, 0.06)，深色 8% 白），而会话行自己还有
 * `…_sessionRow:hover` / `…_sessionRow.…_menuOpen` 两条同值底色。于是「当前会话」与「鼠标划过」
 * 看起来完全一样，左栏里找不到自己正在用的那一行。
 *
 * 本插件只改一件事：把选中行的 `background-color` 换成品牌色与左栏底色混出的实色——浅色主题
 * 24%、深色主题 36% 的 `--dsw-alias-state-business-primary`，其余部分取
 * `--dsw-specific-sidebar-fill`。字重、字色、字号、行高、内边距、边框、圆角、几何形状与行的
 * 交互一律是上游原样。
 *
 * 为什么混的是左栏底色、而不是和 transparent 混：三端的左栏底座不一样。Web 与 DSH 桌面端的
 * Windows / Linux 上，左栏列直接铺不透明的 `--dsw-specific-sidebar-fill`（`AppFrame` 的
 * `.sidebarCol`）；macOS 桌面端窗口态同一列改铺带 vibrancy 的半透明 tint
 * （`--dsw-specific-sidebar-tint` + 上下两道 wash），全屏时才落回 `--dsw-specific-sidebar-fill`，
 * 开了「降低透明度」时又变成 90% 的 fill；窄屏抽屉在 macOS 上也回落到不透明的 fill。
 * 半透明底叠在随模糊内容变化的 tint 上，同一个「24% 品牌色」会得到平台相关的合成色。混进左栏底色
 * 后，声明值只由调色板令牌决定（主题切换时两个令牌一起变），选中行自身的计算色三端一致，
 * 也不写任何平台分支。代价是 macOS 桌面端这一行不再透出 vibrancy——用「选中行是一块实色」
 * 换行色一致，上游的拖动预览（`.dragPreview`）也是用同一个 `--dsw-specific-sidebar-fill` 做实色底。
 * 注意这只保证「行自己」的颜色：行所在列在 macOS 窗口态仍是随桌面内容与上下两道 wash 变化的
 * 半透明 tint，所以行与周围的色差在不同平台 / 窗口状态下仍会略有出入。
 *
 * 为什么只有底色：
 *   - 不画左缘色条。行的 `border-inline` 本来就有 `--dsh-sidebar-paint-inset`（3px）宽的透明边框、
 *     且 `background-clip: padding-box`，把起始侧颜色改实就能得到 3px 品牌色条；按令牌算，
 *     这条满饱和的品牌色对列底约 4.05:1、对 24% 浅底约 3.02:1，与焦点环同档，判断它会盖过会话本身，
 *     所以不用它（未做视觉验证）。
 *   - 标题不加粗。选中态靠底色浓度区分即可；加粗会改变长标题的省略号截断位置，切换会话时标题
 *     宽度会跟着变。
 *
 * 锚点：
 *   - 会话行 `[data-row-key^="session:"]`：分组视图与单列表视图共用上游同一份 `SessionRow`，
 *     行 key 的前缀区分行种类（工作区行 `workspace:<key>`、溢出提示行 `overflow:<key>`、
 *     新建会话占位行 `empty`）；选中态由上游输出 `aria-selected={selected}` 与 `role="treeitem"`。
 *   - 搜索视图的结果行：没有 `data-row-key`，挂在 `[class*="_searchTree"]`（CSS Module 局部类名
 *     `searchTree`，生成名形如 `bhn1Oq_searchTree`）的 `role="tree"` 下，是它的直接子元素。
 *
 * 特异性：上游选中态与悬停态都是 `(0,2,0)` 且不带 `!important`。本插件的行选择器由三个属性选择器
 * 组成 `(0,3,0)`，深色主题那条再叠一个 `body[data-ds-dark-theme]`，靠特异性压过上游，不依赖
 * `<style>` 在 head 里的先后顺序（本仓库另两个样式补丁包实测插件样式排在模块样式之前，平局会输给
 * 上游），也不带 `!important`。上游哪天给选中态钉上 `!important` 时，本规则会静默失效，由
 * `css-contract.json` 的 `no-important-selected` 反向契约报出来。
 *
 * 锚点清单见同目录 `css-contract.json`，构建后由 `../scripts/check-css.mjs` 逐条校验。
 */

/** 会话行的选中态：行 key 前缀区分行种类，`aria-selected` 是上游的选中标记。 */
export const SESSION_ROW_SELECTOR = '[data-row-key^="session:"][aria-selected="true"][role="treeitem"]'

/** 搜索视图里命中当前会话的结果行：搜索树的直接子行（结果行没有 `data-row-key`）。 */
export const SEARCH_RESULT_ROW_SELECTOR = '[class*="_searchTree"] > [role="treeitem"][aria-selected="true"]'

/** 深色主题标记：主题插件 `boot-theme` 写在 `body` 上的属性（与调色板同一套开关）。 */
export const DARK_THEME_SELECTOR = 'body[data-ds-dark-theme]'

export const CSS = `
/* 当前会话行：品牌色浅底。
   与上游 .…_sessionRow.…_selected、.…_searchResultRow.…_selected、.…_sessionRow:hover 同属性
   竞争时靠 (0,3,0) 对 (0,2,0) 取胜，所以悬停在当前行上也不会退回那层淡淡的悬停底。
   只改背景色：不声明 border / padding / 尺寸 / 字重，行的几何形状与文字都保持上游原样。
   底色是品牌色与 --dsw-specific-sidebar-fill 的实色混合，不是半透明色：macOS 桌面端左栏是
   vibrancy 半透明 tint、其它平台铺不透明的 sidebar-fill，半透明底会在两种底座上合成出两个颜色；
   混进左栏底色后，计算色只由调色板令牌决定，三端一致。 */
${SESSION_ROW_SELECTOR},
${SEARCH_RESULT_ROW_SELECTOR} {
  background-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 24%, var(--dsw-specific-sidebar-fill));
}

/* 深色主题：同一层品牌色在近黑底上要更浓才看得出来（36% 对 24%）。
   调色板由 body[data-ds-dark-theme] 整体切换，--dsw-alias-state-business-primary 本身也随之
   从 deepseek-500 换成 deepseek-400、--dsw-specific-sidebar-fill 换成 neutral-bluish-900，
   所以两个主题各给一档百分比，不用写死任何 rgb，也不用写平台分支。 */
${DARK_THEME_SELECTOR} ${SESSION_ROW_SELECTOR},
${DARK_THEME_SELECTOR} ${SEARCH_RESULT_ROW_SELECTOR} {
  background-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 36%, var(--dsw-specific-sidebar-fill));
}
`
