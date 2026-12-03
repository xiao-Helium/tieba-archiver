# 贴吧展开工具 · 交接文档

面向**要改这个脚本的人**（包括未来的我）。用户怎么装、怎么用，看 [README.md](README.md)；每一版改了什么，看本机的 `CHANGELOG.md`（不公开）。

当前版本 **1.0.2.4**。内部一路迭代到 4.0.10，首次公开分享重新编号。公开仓只放分发用的文件；`legacy/`、`CHANGELOG.md`、`TODO.md` 留在本地开发环境，不公开。

---

## 0. 分发什么

公开仓里只有这些：

- `tieba-archiver.user.js`：脚本本体；
- `README.md`：给人看的使用说明；
- `HANDOVER.md`：本文档，给改代码/接手的人看；
- `img/`：README 里的截图；
- `LICENSE.md`：MIT 协议。

**只在本地、不公开**：

- `legacy/`：旧版副本，只用于本地回退/对照；
- `CHANGELOG.md`、`TODO.md`：开发过程记录；
- 本地调试脚本、存档、截图。

打包时只拿前三个文件即可。版本号按 `1.0.0 → 1.0.1 → 1.1.0` 往上走；旧 tag 不要删。

---

## 1. 一句话架构

**不生成 HTML，只把当前页面的 DOM 补齐，再交给 SingleFile 原样序列化。**

| 步骤 | 谁干 | 干什么 |
|---|---|---|
| 第一步 | 本脚本（油猴） | 把 DOM 改成完整版：翻页拼接所有楼层、补齐楼中楼、清掉广告与编辑器残留 |
| 第二步 | SingleFile（扩展） | 把当前 DOM 序列化成自包含单文件（CSS、图片全部内嵌） |

选这条路而不是「解析数据 → 自己重建版式」，是因为重建出来的样式永远和贴吧差一截；而且贴吧一改版，重建方案要重调版式，这条路只要改几个选择器。代价是所有「补齐」动作都得在真实 DOM 上做，于是碰到了下面这一堆异步、懒加载、被替换元素的坑。

**v4 的关键约束**：抓取阶段只产数据，不写最终 DOM；所有楼层和楼中楼到收尾才一次性渲染。贴吧自己的 ajax 是第四个写入者——只要我们在 await 期间写 DOM，就可能被它覆盖。现在晚到的 ajax 只会写进它自己的旧节点，observer 只负责兜底恢复单层。

脚本形态：单个 userscript，纯 DOM + 纯 `fetch`，不依赖任何库；不用 `@require`，因为跨域、沙箱、CSP 都会让引入的库行为不可预测。

---

## 2. 主流程与代码地图

### 2.1 `startArchive()`

1. 结构自检；失败直接返回。
2. 运行前重置：断开旧 `state.lzlObserver`、`resetLzlApiState()`、清空 `avatarCache/avatarFail/avatarDead/avatarStopLogged`、`state.lzlModel=new Map()`、`state.obsSuppress=0`、`state.seen`、`state.stats`。
3. 读 `getTotalPages()`、`maxPages`、`parseFloorSpec()`。
4. 逐页循环 `pn=1..total`：
   - 当前页是 live：`processDoc(document,{live:true})`，同时 `prefetchPageDoc(pn+1)`；
   - 其它页：优先用预取结果；没有就 `loadPageFast(pn)`；
   - 预取/加载遇到安全验证：`stopForSecurity(pn,e)`，置 `state.stop=true`、记 `pagesFailed`、提示用户手动过验证后重跑；
   - 失败页记 `pagesFailed` 并继续；
   - 到了 `stopAt`（筛选上限）停止翻页；
   - 页间 `sleep(settings.pageDelay)`。
5. 抓取结束才写 DOM：
   `retryIncompleteLzl → renderLzlModel → sortFloors → applyRange → scrubLoginInfo → scrubHotTopic → normalizeThreadTitle → unfixTitleBar → fixLazyImages → restoreAvatars → unlockCollapsedImages → cleanupNoise → cleanPager → stripLzlLoading → finalizeLzl → watchLzlControls`。
6. `bad = stopped || lzlMissing.length || pagesFailed.length`；有缺口时面板不自动隐藏，横幅显示 `⚠️ 有缺口`；否则 `✅ 可以保存了`。

### 2.2 页面获取

- `fetchPageDoc(pn)`：`fetch(pageUrl(pn),{credentials:'include',cache:'no-store'})` + `DOMParser`，校验 `S.floor`。
- `loadPageFast(pn)`：`fetch` 成功返回 `{doc,iframe:null,pn,via:'fetch',ms}`；非验证原因失败才 `loadPageInIframe` 两次；返回 `via:'iframe'` 或 `null`。
- `prefetchPageDoc(pn)`：只 `fetch` HTML、不建 iframe；在 `processDoc` 当前页时预取下一页。只预取 fetch，避免两个 iframe 同时抢贴吧懒加载。
- 安全验证：`securityError()` / `isSecurityDoc()` 认标题或正文里的“百度安全验证/请完成安全验证”；`403` 或验证页直接停止整趟，不试 iframe、不白等 15 秒。

### 2.3 `processDoc(doc,{live,pn,iframe,spec})`

- 取楼层，按 `data-pid` 去重；`floorWanted(no,spec)` 范围外的楼层跳过楼中楼抓取。
- 每层 `ensureLzl(doc, floorEl, interactive)` 只产数据，不写 DOM；结果 `recordLzlModel(floorEl,res)`。
- fetch 页 `fixLazyImages` 后把楼层 `adoptNode` 到主文档；iframe 页处理完 `iframe.remove()`。
- 不逐层补头像，不写最终楼中楼。

---

## 3. 楼层与翻页

- 贴吧帖子页是老式服务端渲染：`#j_p_postlist` 下挂 30 个 `div.l_post[data-pid]`，一页 30 楼。
- `data-field` 是合法 JSON，里面有 `content.post_no`（楼层号）、`content.forum_id`、`content.thread_id`、`content.comment_num`。
- 翻页默认 `fetch` + `DOMParser`；只有 fetch 因非验证原因失败/0 层才退回**沙箱 iframe** 加载 `?pn=2,3,...`。
  - 同源 → 能读 `contentDocument`、带 cookie；
  - 能跑贴吧自己的 JS → 楼中楼分页器才点得动；
  - 没给 `allow-top-navigation` → 广告脚本顶不走主页面；
  - iframe 必须**放在视口内**（`left:0;top:0;opacity:0.002`）。早期挪到 `left:-20000px`，贴吧懒加载和 IntersectionObserver 全不触发，后面楼层永远空。
- 楼层身份键一律用 `data-pid`；最后按 `post_no` 排序。
- 未 F5 就在已展开页面上二次运行，会把同一楼层再 adopt 一遍；开始前按 `data-pid` 去重还没做。

---

## 4. 楼中楼（这个脚本 80% 的坑都在这）

### 4.1 口径：数量以服务器为准

- 楼层 `data-field` 里有 `content.comment_num`；楼中楼外层 `div.j_lzl_r.p_reply[data-field]` 里有 `total_num`；容器、链接上还写着「回复(28)」「还有N条回复」。三者取最大值当目标数。
- 差额通常是**已删/审核中/被折叠**的回复。接口翻到空页时就以实际条数为准，不再追偏大的数字。
- 别拿「楼层 JSON 里的 28」当圣旨：实测 4 楼 `comment_num=25`，容器/文案写 28。

### 4.2 主路径：接口

`/p/comment?ie=utf-8&tid=…&pid=…&pn=1` 返回服务器渲染好的 `<li class="lzl_single_post">` 片段，和页面上点开拿到的是同一份东西。

- 一页 10 条左右，按 claim 算页数，**串行**逐页请求，每页前 120ms。v3.4 曾一层并发 2~40 个请求，短贴快但长贴容易触发风控。
- `getLzlPage()` 返回 `{status:'ok'|'empty'|'blocked'|'error',items,bytes,head}`；`fetchLzlApi()` 返回 `{status,nodes,total,exhausted,error,pages,bytes}`。
- 只有真正翻到短页/空页才算 `exhausted`，才写 `lzlApiTotal` 和缓存；单页失败/重复页绝不冒充「服务器就这么多」。
- claim 刚好满 10 的倍数时会多补一页确认；`LZL_API_MAX_PAGES=60`。
- 硬失败（403/429/503/安全验证页）会跳几层再试，但同一层不会立刻绕过 skip 重试；重试在收尾 `retryIncompleteLzl`，只对有缺口的层做一次。
- 开关：`lzlApi`（默认开）。

### 4.3 兜底：回到页面点

- 前提是**容器真的收着**：贴吧楼中楼容器默认 `display:none`，不进视口就永远不发 ajax，点了也白点。`wakeLzl()` 先把楼层 `scrollIntoView` 再等。
- 页面上那个 `a.lzl_link_unfold`（`display:none`，文案「回复(25)」）是「已展开」的残留，点它反而会收起；只在容器确实收着时才碰它。
- 「还有N条回复，点击查看」是分批放出来的，不是老式分页器；两套都要认（`findLzlMore` / `findLzlPageLink` / `findLzlNextLink`）。
- 点击兜底必须有**固定预算**：接口试过/处在 `lzlApiSkip` 时 3 秒，只有用户关掉接口才 9 秒；不能靠「等它长」循环。

### 4.4 三条硬规矩

1. **绝不自己拼楼中楼 HTML**。旧脚本「正文只剩空项目符号」就是自拼的后果；但接口返回的就是贴吧自己的 HTML，用它没问题。
2. **写完要核对**。等接口、等 ajax 的几秒里，贴吧可能把整个 `.j_lzl_container` 换成新元素，旧引用已经脱离文档，条目写进虚空（v3.14 修 190/193 楼）。`finishLzl` 每次写之前重取容器、只核对目标 `ul` 的条数，最多 3 次。
3. **`data-field` 可能是伪 JSON**。`li.lzl_single_post` 上是单引号裸键（`{'pid':'…','spid':'…'}`），`JSON.parse` 会抛；必须过 `looseField()`。这是旧脚本「楼中楼全是匿名」的根因。

### 4.5 模型与最终渲染

- `cloneLzlNode(node)`：`document.importNode` 到主文档；`normalizeLzlNode` 只补徽章。
- `recordLzlModel(floorEl,res)`：按 pid 存 `{pid,no,pn,floorEl,claim,total,status,apiStatus,source,items,keys,wrote}`；`items` 是克隆节点。
- `retryIncompleteLzl()`：最多 10 层，等 800ms，对有缺口层再请求一次接口（fresh），合并 nodes；blocked/error 立即 break。
- `renderLzlModel()`：收尾一次性写回；有 items 用 `finishLzl`，partial 加灰字，无 items 且 claim>0 用 `markLzlMissing`，否则 `hideLzl`。
- `finishLzl()` 的关键结构：

  ```html
  <div class="j_lzl_container core_reply_wrapper">
    <div class="j_lzl_c_b_a core_reply_content">
      <ul class="j_lzl_m_w">...</ul>
    </div>
  </div>
  ```

  `.core_reply_content` 不能省：贴吧的 `.core_reply_content li{padding-top:10px}` 和 `padding:4px 15px 14px` 都挂在这层；少了它，条目会挤在一起，容器 `min-height:290px` 还会撑出空白。`finishLzl` 会补这层，并把 `min-height` 压回 0。

- 写回之后要「固化」，不能只写一次就算完（v1.0.2.1）：
  - `stripLzlHooks(root)`：`j_lzl*` 类去掉 `j_` 前缀（`j_lzl_m_w` → `lzl_m_w`），删掉 `lzl_hidden_*` / `lzl_container*` 这类 id、删空的 `ul.lzl_post_hidden`，容器 `data-field` 里有 pid 也删掉。样式类（`core_reply_content` / `lzl_single_post` / `lzl_cnt`）一个都不能动——贴吧的排版 CSS 全挂在上面。
  - `freezeLzlBlock(floorEl)`：`cloneNode(true)` 摘净钩子后 `replaceChild` 换上去，并给新节点打 `data-ta-frozen="1"`；已经换过的层调用时只就地再摘一遍（修复写回会新塞进带钩子的条目）。容器外的兄弟节点（`j_lzl_editor_container`、`j_lzl_r`）也在 `lzlWrap` 子树里，一起摘。
  - 为什么换节点而不是只摘类：贴吧的评论 ajax 是拿着 `j_lzl_m_w` / `lzl_hidden_*` 这些锚点去 query 的，摘类它就找不到；就算它缓存了旧引用，写进的也是已经 `replaceChild` 卸载掉的节点，不会出现在存档里。
  - `state.lzlPipeline` 包住整段写回→固化，observer 在这期间不参与；结束后 `watchLzlControls()` 只看「有 model 的楼层里出现任何新增元素」，命中就 `renderFloorModel(pid, true)` 重渲染 + 重新固化。

- 徽章：接口只在 `.lzl_cnt` 的 `data-field.iconArr.level.pic_url` 给图，没有徽章 DOM。用官方结构补：
  ```html
  <div class="pre_icon_wrap pre_icon_wrap_theme1">
    <a class="icon_tbworld" ...></a>
  </div>
  ```

  图设为 `a` 的 `background-image`；尺寸/间距交给 `.pre_icon_wrap_theme1`，不再自己写 `img`。

### 4.6 别误伤

- 楼中楼头像区（`.d_author` / `.p_author` / `.lzl_author` / `.userinfo`）里的 `img` 不能被当成 loading 图标删掉。
- 楼中楼容器 `.hideLzl` 只有 `background:#FFF`、没有 `display:none`，还带 `min-height:50px` → 没人回复的层会留一条 50px 白带，收尾必须显式收起。
- 修复容器时要移除 `hideLzl`，否则灰底会被 `.core_reply div.hideLzl{background:#FFF}` 刷白。

---

## 5. 收尾清理

顺序：`retryIncompleteLzl → renderLzlModel → sortFloors → applyRange → scrubLoginInfo → scrubHotTopic → normalizeThreadTitle → unfixTitleBar → fixLazyImages → restoreAvatars → unlockCollapsedImages → cleanupNoise → cleanPager → stripLzlLoading → finalizeLzl → watchLzlControls → freezeAllLzl → verifyLzlDom`。

`state.lzlPipeline` 从 `renderLzlModel` 一直盖到 `freezeAllLzl`，这期间 observer 直接 return——写回和固化不能被自己触发的回调打断。`verifyLzlDom` 在管线结束后按 model 逐层比对，少了就重渲染，并打一条「被页面重渲染（a→b）」的 warn。

| 步骤 | 干什么 | 为什么 |
|---|---|---|
| 接口重试 | 只挑「条数不够」或「接口没拿到定论（unknown）」的层，最多 12 层，接口没走通的排前面，等 800ms 再串行请求一次 | 比 3.9 对 188 层每层补扫便宜得多；blocked/error 立即 break |
| 楼中楼写回 | 按 model 一次性重建容器内容，partial 加灰字，空层收起 | 抓取阶段容器可能已被贴吧换掉；最后写一次，晚到 ajax 写不进新节点 |
| 裁楼层 | 按 `floorRange` 删除不要的楼层；`keepFirst` 保留 1 楼 | 存档只留用户要的部分 |
| 隐私清理 | 删 `#com_userbar`、`#my_tieba_mod`、`.topic_list_box` | 前两块含当前账号名/头像/个人主页；热议榜是推荐内容；楼层作者不动 |
| 标题归位 | 去掉“回复：”前缀；`guardTitleBar()` 注 id 优先级的守门 CSS（类加回来也不生效），`unfixTitleBar()` 收尾移除 `tbui_follow_fixed` / `core_title_absolute_bright` / `thread_theme_bright_absolute` 并清 `position/top` | 滚动后贴吧加的吸顶类会被 SingleFile 一起存下，标题跑到页面最上面；只收尾清一次挡不住之后再滚 |
| 懒加载图片归位 | `data-original` / `data-src` / `data-lazy-src` 搬回 `src`，去掉 `loading="lazy"` | 否则存下来是灰图 |
| 头像还原 | 透明 svg / 1px / `head_80.jpg` 占位 → 按 `portrait` 拼 `himg.bdimg.com`，先用 `new Image()` 探；收尾只补一遍，不再只修前 60 个 | 离线存档里宁缺勿破图；失败只冷却 60 秒，不永久拉黑 |
| 去广告 | ①噪音白名单 ②`#j_p_postlist` 下没有 `data-pid` 的节点 ③楼层外 class/id 带整词 `ad` 的容器 | 三层都可整体关掉 |
| 翻页条 | 页码、跳页框、上一页/下一页/尾页删掉 | 静态存档里都是死控件 |
| 但顶部「57回复贴，共2页」留着 | 只把「共 N 页」改成「共1页」 | 贴吧单页帖子也显示它，删掉会剩一条空白带 |
| 底部收尾 | 保留 `.pb_footer > .p_thread`（「N 回复贴，共1页 · 返回××吧」），删编辑器/协议/页脚版权 | 3.1 曾整块删 `.pb_footer`，把这条也删了 |
| 空白带清理 | 从后往前扫「子树无字无图」的容器；只在 `cleanPager` 里跑一次 | 只对框类标签生效，且认 CSS 背景图/伪元素；要跳过脚本自己的 shadow host |
| 死链清理 | 删「回复(28)」「收起回复」「还有N条回复，点击查看」「页码」 | 贴吧懒加载会**重新插回来** → 挂 `MutationObserver` |
| 楼中楼固化 | `freezeAllLzl()` 把每层容器替换成摘净 `j_lzl_*` 钩子的副本；`state.lzlPipeline` 结束后 observer 只看「有 model 的楼层里有没有新增元素」，命中就按 model 重渲染 + 固化 | 写回后 DOM 一直开着给贴吧：晚到的评论 ajax 拿 `j_lzl_m_w` / `lzl_hidden_*` 当锚点，能把我们刚补的条目整片重刷掉（只留首屏 5 条） |
| 大图展开 | 删 `.replace_tip`，放开 `.replace_div` 高度 | 「点击展开，查看完整图片」的图其实已在 DOM 里 |

---

## 6. 事故清单（都真实发生过）

| 现象 | 根因 | 修法 |
|---|---|---|
| 楼中楼全是匿名、正文变空项目符号 | 伪 JSON + 自己拼 HTML | `looseField()`；改走服务器 HTML |
| 存档里楼中楼是灰剪影/1px | 头像懒加载 JS 没触发 | 先让 iframe 可见，再 `restoreAvatars` |
| 页头 logo、「已关注」没了 | 空壳判定把「空 `<a>` + CSS 背景图」当空壳删了 | `BLANK_TAGS` + `hasDrawnContent()` |
| 4 楼 25 条只出来 5 条 | 只点一次 + 增长检测把「新增数」和「总数」比 | 改 `bag.size > before` |
| 后面楼层全空 | `revealLzl` 被删 → 容器 `display:none` → 贴吧不请求 | 点完立刻撑开；再后来改成滚进视口 |
| 45~50 楼头像/楼中楼都空、54 楼一条白带 | 透明 svg 占位没被识别 + `.hideLzl` 的 `min-height` | `isPlaceholderImg` 认 svg；没人回复就收起容器 |
| 一层要等 4.6 秒、整页 86 秒 | 固定预算 + 文案匹配 15 轮 | `waitLzlGrow` 一百毫秒一探，长出来就走 |
| 整趟 228 秒 | 补扫对 188 层每层都试 | 只碰「还有死链」或「条数不够」的层 |
| 接口全关、后面全退回点击 | 200 空响应也计入失败，连中 3 次就关 | 只算真 HTTP/网络错误 |
| 190/193 楼接口拿到了却写不进去 | 等 ajax 期间容器被替换 | `finishLzl` 重取 + 写完核对 |
| 面板跑完自己消失 | `collapseBlankShells` 把 shadow host 当空壳删了 | `isOwnUI()` 跳过 host 及包含 host 的祖先 |
| 楼中楼白底、缺灰底 | 容器带 `hideLzl` | `finishLzl` / `revealLzl` 移除 `hideLzl` |
| 楼中楼行挤、下面空一块 | 少了 `.core_reply_content` 包装层 + `min-height` | 补包装层，`min-height:0` |
| 标题跑到页面最上面 | 滚动后的吸顶类被保存（收尾清完，保存前滚动又加回来） | `guardTitleBar()` 注一条 id 优先级的守门 CSS 常驻兜底 + `unfixTitleBar()` 收尾清一次；不在滚动时反复摘类，免得和贴吧的监听打架 |
| 5 楼明明 7 条楼中楼，存档里只有 5 条、页面还什么都没提示 | 接口这一趟回的是旧副本：短页只给 5 条，被当成「服务器就这么多」的权威总数，`claim` 从 7 掉到 5，`got >= claim` 判 complete；两个最新回复（17:04、17:08 那两条）就这么无声丢了 | 冲突时带 `_=` 再要一次、两次取大；接口没拿到定论时状态记 `unknown`、不判 complete，交收尾重试，并在「完成」日志与诊断里报「接口未走通」 |
| 接口 7/7、写回也是 7 条，浏览器里却只剩 5 条（还没保存） | 写回后 DOM 一直开着给贴吧：晚到的评论 ajax 拿 `j_lzl_m_w` / `lzl_hidden_*` 当锚点，往同一个 ul 里重刷首屏 5 条，我们补的条目被冲掉；坏档里那个空的 `<ul class="lzl_post_hidden" id="lzl_hidden_4">` 就是它留下的 | 写回完立刻 `freezeAllLzl()` 换节点 + 摘钩子；管线期间 observer 不参与，之后只看「有没有新增元素」→ 按 model 重渲染 + 再固化，并打一条「被页面重渲染」的 warn |
| 保存版出现登录信息/热议榜 | 页面自带 | `scrubLoginInfo()` / `scrubHotTopic()` |
| 装了新版却没效果，面板和日志还是 v1.0.0 | 篡改猴里同时开着本地开发期间自装的旧副本「贴吧整帖助手 1.0.0」（这个旧名字从未发布过）：两套脚本都用 `#tieba-archive-host` 当锚点，旧的先注入，新脚本 `mountUI()` 看到 host 已存在就静默 return。前四轮修复（1.0.1/1.0.2/1.0.2.1）测的一直是旧代码 | 新版启动时 `detectForeignHost()` 认 `data-ta-ui` 标记，发现 host 不是自己建的就**不接管 UI**，改在左上角弹黄色提示让人去停用旧脚本；`README` 安装一节写了这条，`mountUI` 的 host 上带 `data-ta-version` 方便对版本 |

---

## 7. 诊断与测试

### 7.1 日志

- `log()` 同时写面板日志区和 DevTools Console（`[贴吧归档]` 前缀），面板隐藏后仍可在 Console 里翻到。
- 每层计时超过 4 秒会警告「第 N 楼花了 X 秒」；每页、整趟都有耗时行。
- `接口明细`：`楼4=25/25 ok(完) 3页 0.2s` / `楼11=9/13 partial 2页 0.2s`——`ok(完)` 表示翻到短页/空页，`partial` 表示到 claim 就停或还有缺口，`blocked` 表示 403/429/503/安全验证页。
- 诊断按钮输出：页面 fetch/iframe/失败页、接口层数/失败/skip、`blocked` 楼层、model 明细前 12 层。

### 7.2 验收清单

1. 同一长帖连续跑 3 次，页数/楼层数/楼中楼 got/claim 一致。
2. 接口 403 必须标 `partial`，不能显示「全部补齐」。
3. 整理完等 5 秒，最终 DOM 仍完整（晚到 ajax 不会覆盖）。
4. 点两次「开始整理」，第二次不继承上一趟接口缓存/失败计数/observer。
5. 占位头像要么全补，要么诊断明确列出没补的层。
6. 选 1~5 层只抓第 1 页，不应跑完整帖。
7. 短贴（不是只有 1 页）不慢于 3.6 基线。
8. 手动构造/遇到百度安全验证：应快速停止并提示，不白等 iframe。

### 7.3 坏样本留档

- 出 bug 时保存下来的存档统一放 `bug-samples/`，**不修补**，留作对照；`.git/info/exclude` 里有 `/bug-samples/`，打包发版不会带出去。
- 命名 `YYYY-MM-DD-症状.html`，并在 `bug-samples/INDEX.md` 登记：症状 / 存档里的证据 / 根因 / 对应 CHANGELOG 条目。单个约 5 MB，攒多了要清。

### 7.4 本地回归夹具（改楼中楼相关代码必跑）

贴吧线上复现不了「接口回旧副本」这种时序，所以用一份假页面 + 假接口跑：

1. `_fixture.html`（仓库根目录，被 `.gitignore` 的 `/_*` 排除）：一个 2 楼的小帖子，5 楼 `data-field` 里 `total_num=7`、`j_lzl_m_w` 里只有 5 条，6 楼没有楼中楼。
2. 脚本只在 `/p/<数字>` 这种 pathname 下挂载（`getTid()`），所以 fixture 的 URL 必须带 `/p/8640139954`：把 fixture 复制成临时目录里的 `p/8640139954.html`，脚本副本放同目录根，`python -m http.server 8781` 起在那个目录，打开 `http://127.0.0.1:8781/p/8640139954.html`。
3. 用 Playwright 在页面里 stub `window.fetch`（只截 `/p/comment`，按第几次调用返回不同内容）→ 动态插 `<script src="/tieba-archiver.user.js">` → 点 shadow DOM 里的 `button.act.run` → 等 `.status` 以「完成」开头。
4. 四个必测场景：①第一次回 5 条短页、第二次（复核）回 7 条 → 期望 `楼中楼 7/7`、无灰字、`接口明细` 两行；②第一次 403、重试时回 7 条 → 期望 `接口重试：补回 1 层` + `7/7`；③两次都少/都被挡 → 期望 5 条 + `接口未走通：N 层` 的 warn，绝不出现「静默 complete」；④正常 7/7 之后再模拟贴吧重刷（把 ul 里 7 条换成前 5 条）→ 期望 1.5 秒内恢复 7 条、`[class*="j_lzl"]` 计数为 0、日志出现「复核：第 5 楼楼中楼被页面重渲染（5→7）」。

---

## 8. 已知短板

1. **头像/表情在整理时是远程 URL**：SingleFile 保存时会下载并内联成 `data:`（实测一份 6 页长贴存档有 566 个 `data:image`、0 个 `himg.bdimg.com` 链接），所以断网打开通常可见。真正的风险是保存时图片还没加载完/被防盗链，SingleFile 可能留空或保留远程地址；保存前确认页面图片已完整显示。若以后要做“脚本自己兜底内联”，是另一条可选路径，不是当前必需项。
2. **接口串行比 3.4 的并发慢**：一层 25 条要 3 页、每页 120ms 间隔；这是用可控速度换不被风控。
3. **fetch 页没有贴吧 JS**：只靠 `data-src`/接口补内容；如果贴吧改成纯客户端渲染，只能退回 iframe。
4. **选择器仍分散**：楼层、楼中楼、尾巴、噪音的选择器散在多个函数里，贴吧改版要改多处。
5. **没有断点续跑**：中途停止只能从头再来。
6. **未 F5 二次运行会叠重复楼层**：开始前按 `data-pid` 去重还没做。

---

## 9. 版本、提交与发布

- 当前 `@version` / `VERSION` 是 **1.0.2.4**；1.0.0 是内部 4.0.10 之后首次公开编号，不要为了“看起来连续”改回 4.x。楼中楼没修完之前按 1.0.2.x 递增，下一个 1.0.2.5。
- 发布前跑 `node --check tieba-archiver.user.js` 和 `git diff --check`。
- 主仓 <https://gitee.com/xiao_Helium/tieba-archiver> ，GitHub 镜像 <https://github.com/xiao-Helium/tieba-archiver> 由 Gitee 自动推送、只读；不要在 GitHub 网页上直接改文件，下次镜像会把改动覆盖掉。
- 打包只带 `tieba-archiver.user.js`、`README.md`、`HANDOVER.md`。
- 旧版本 tag（`v3.14` 等）和 `legacy/` 只在本机，不推、不公开。
