# 多项目工作台验收记录

> 此页保留初版历史。当前版的 UP、相对比较、授权和本地校验流程见[重构验收报告](PE-RM重构验收.md)。

## 开发前基线 · 2026-12-17

本地 main 与远程 main 均为 803f662ad278258e033be52a748ced674a4b957f，工作树干净。开发分支 codex/pe-rm-workbench。原构建副本在本机 .tools/stable-803f662。

| 命令 | 稳定版 |
| --- | --- |
| npm.cmd run build | 通过，含 tsc |
| npm.cmd test | Range 9/9，后端模型与 V4 7 组通过。音频测试第 437 行断言失败，期望“提示词冲突检测要求”，代码写“UP冲突检测要求”，后续步骤中断 |
| node tests/workbench_ui_test.mjs | 单独运行 Edge 4/4 通过 |
| python -B tests/video_quality_test.py | 16 种缺陷、11 种误报防护、异步缓存通过 |
| node tests/long.mjs | 30fps 同步、缓存和离散取帧通过 |
| python -B tests/verify_index.py | 77 份本地缓存的 SHA-256、帧数、PTS 逐帧核对通过 |

## 结构及隔离

| 边界 | 视频质量 | 空间一致性 |
| --- | --- | --- |
| 入口 | 首次默认 V4 | 顶部第二张卡片，重开恢复上次选择 |
| 草稿 | 原 avi_draft: | avi_pe_rm:v1: + 题目与排序后的视频绑定摘要。不把带签名的 URL 写入空间草稿 |
| 来源 | 原默认视频 | 单播放器范围读标题，独立记录来源、帧基准及本机缓存键。来源不明确先确认，绝不按 A/B 的屏幕顺序分配 |
| 索引 | 原缓存键 | 在同步键额外加入题目与来源摘要，通过视频、缓存键、解码帧号、原始 PTS 校验佐证。MP4 仅在浏览器和本机之间同步 |
| 规则 | 原 V4 规则及八字段输出 | rules/spatial.json 和独立的 rules/spatial_supplement.json，后端注入完整空间规则与项目补充，人工参考与 IP 补充不进模型 |
| 模型 | 原后端配置 | 空间配置及密钥首次保存后分别使用 ai_config.spatial.json、.env.spatial，费用分项目统计 |
| 外发 | 原授权 | 空间设置独立授权，校验当前服务地址。外发还包含原始 UP。正式配对即使双方无卡也须授权生成，非配对无卡仅本机保存记录 |
| 请求 | /ai/generate、/ai/stop | /spatial/generate、/spatial/stop、/spatial/rules。独立取消注册表和请求编号。切换不停止已有任务，清空只取消本题空间任务 |
| 返回 | 原 V4 格式与检测 | 逐视频逐卡核对数量、身份、观察原文、正式标签集合、GSB 与整数分差。当前版本按 [六类白名单](../README.md#pe-rm-空间一致性)核对，Q01 可暂缓比较，Q02 或非正式配对不比较。人工改分类后重新汇总并撤下原评分 |

空间草稿以视频源绑定问题卡片。异步提取只写回仍存在的原视频和原卡片。生成请求持有原草稿、修订号及独立停止句柄，修改原文、清空本题或停止后不会被旧结果覆盖。切换题目后允许写回未修改的旧草稿。草稿顺序写入浏览器本机存储，最近六题及处理中的题目保留内存引用，其余从持久化恢复。关闭扩展侧栏会销毁当前运行上下文，重新打开恢复已落盘的内容，不保证恢复尚在传输的请求。

## 修改文件

| 文件 | 变更 |
| --- | --- |
| extension/sidepanel.html、extension/spatial.css、extension/manifest.json | 入口、工作区、样式与版本 |
| extension/src/sidepanel.ts | 模式路由、暂停非当前项目扫描、草稿和清空操作的切题保护 |
| extension/src/scanner.ts、extension/src/transfer.ts | 附加空间标识和可选缓存绑定，原同步调用保留旧键 |
| extension/src/spatial/discovery.ts | 参考视频排除、播放器标识及稳定题目键 |
| extension/src/spatial/state.ts | 独立结构、离散帧、VFR 与结果联动 |
| extension/src/spatial/workbench.ts、extension/src/spatial/view.ts | 面板交互、请求、策略、存储、修订和复制 |
| backend/spatial.py、rules/spatial.json | 结构化规则、请求、协议、校验、取消和无问题判定 |
| backend/server.py | 仅增加空间路由分发 |
| backend/annotator.py、backend/decode.py | 纠正原 UP 提示词标题以匹配原断言，关闭读取文件头的句柄。未改 V4 分类和音频判定 |
| tests/spatial_backend_test.py、tests/spatial_state.test.mjs、tests/spatial_ui_test.mjs | 后端、状态和 Edge 专项测试 |
| scripts/build.mjs、tsconfig.json、package.json、package-lock.json | 构建样式与共享规则 JSON、版本和测试命令 |
| README.md、docs/PE-RM验收.md | 操作说明、变更与验收记录 |

原 drafts.ts、protocol.ts、rulebook.py、providers.py、V4 规则文件和原测试文件均未修改。

## 验证结果

- 构建和 TypeScript 通过。原 Range 9 项、V4 后端 7 组、供应商及思考配置、音频整合、Edge 4 组、画质 16 项缺陷和 11 项防误报、异步缓存、30 fps 传输与指定帧检查均通过。全量索引核对 80 份通过，数量含测试运行新增缓存。
- 空间后端 7 项通过。用真实 FFmpeg 生成红色 24 fps 与蓝色 30 fps 两段素材，网页同为第 6 帧时分别验证解码索引 6 和 5、时间 0.25 和 0.166667 秒、输出图像像素及仅两张指定帧。模型 HTTPS 传输用测试响应替代，验证一次调用、零调用、缓存与费用、五视频无分、错侧错卡、未授权、待确认、同编号跨模式取消、非法分值和标签拦截。
- 状态测试 3 项通过，包含 VFR 展示区间、不同帧基准、签名变化、布局重排、重复来源、跨题隔离和卡片归属。
- 无界面 Edge 运行实际构建产物，测试页模拟平台布局、扩展 API 和服务响应。已覆盖参考视频排除、A/B 至五视频、人工确认、生成中切题、抽帧中切视频、清空、停止、图像预览、删除单帧、修订、复制、重载恢复、320 像素宽度及 V4 草稿和开关隔离。另检查了 370 像素的测试预览。
- 真实 Edge 已完成任务页为只读。现场检查了独立视频标题、各自的播放器工具栏、问题标签、评分与参考选项。用户重新加载后提供的截图确认插件显示两个项目、A/B 两条待评及初始“尚未检查”。截图对应本次开发中的构建，随后调整了未检查按钮、参考视频数量提示和结果顺序。
- 真实页面联调期间本地新增两份内容哈希不同的 1280×720、24 fps、577 帧索引，分别核对 SHA-256 和全部 FFprobe 时间戳通过。其中一份已有解码帧 35 的佐证 PNG，独立从同源视频解码该帧后 RGB 逐像素相同，PTS 为 17920，约 1.458 秒。未自动提取其他真实工作帧。两个缓存均未发现画质检测结果。缓存不含页面侧别，单靠该记录无法证明真实页面 A/B 同号取帧均已通过。
- 开发测试未向外部模型发送工作数据，未领取任务、修改平台答案或提交。测试证明协议能拒绝新增条目与观察原文错配，不能证明模型对自由文本的每个改写都忠于原意，仍需人工核对。三个以上视频只分类。跨域 iframe、非 HTTP(S) MP4、失效链接或源站访问限制可能导致无法识别或同步。

## 运行与回退

在仓库根目录运行 `npm.cmd run build` 和 `python -B backend/server.py`，在 Edge 重新加载 `extension/dist` 并刷新题目。使用 `npm.cmd run test:all` 做完整验证。线上使用前应由有外发许可的标注员核对供应商、题目权限和生成内容。

回退时先保留开发分支并停止本机开发服务，在干净工作树切回 main 的 803f662，重建同一扩展路径并重新加载，启动对应后端。不要清除扩展存储或卸载插件。原版不读取空间草稿。
