# 双采样钟教学盒与声轨交接

本地模拟板卡，Node.js 22+（无第三方依赖）。运行 npm test 检查板卡、来件及既有读取端。

codec.mjs 为实际虚拟 DMA 板，运行 node codec.mjs mic-A 0 盘 47960；采集板可额外传对应48kHz输出板盘路径作为最后一个参数，模拟独立回采接线，盘也可指向 USB 端。USB 采集时 `start` 增 `feedback_rate`（44100 或 48000）和 `feedback_identity`（boot、connection、setting 中当前采用值），采样数据取自同次已实播的PCM（设备有固定但未向调用者公布的延迟），而非送队列的数据；line-A、mic-B、line-B、out-A、out-B 同理。速率可取32000、44100、48000、47960、48040，只有 out-* 是输出。TCP 一条 UTF-8 JSON 行，返回一条 JSON。status 给启动号、实际配置、运行状态、原始环或实际播放；configure 需 boot、递增 epoch、route(local/wordclock)，只在停机有效，采用后本地帧计数从0。start 带 take，stop 停止。ADC advance 带 frames（240的倍数，最多960）和 seed；环有四个块，每次读要 boot、epoch、write（绝对写次数），write 老则返回已覆盖；原包仍有16位槽号。DAC write 带 epoch、first 和 base64 双声 PCM16 小端数据，最多480帧一次、队列总960帧，无重叠，advance 使硬件真正耗掉指定帧，未准备处为实际静音。played 记录所耗的原始字节、摘要和静音帧数。重开清除未读环与排队输出，历史实际取样和已播放的事实仍保存在当地盘。
采集帧为小端：0xa55c:u16、boot:u16、epoch:u16、seq:u16、start:u32、frames:u16、channels:u8、bits:u8、seed:u16，随每帧交错的有符号PCM16样本，尾CRC32 IEEE覆盖前面。mic-native.bin 与 line-native.bin 保存历史原包，不代表每次现场产生的内容。recording.json 保留同步边界、发生时段、叠录回采与实播历史。时间轴的公共时间边界采用毫秒，音频索引采用帧数，不把两者混写。
midi-pad.mjs pad-A 0 盘（或 pad-B）用独立串口模拟，inject 需 boot、tick（16位毫秒计数）、hex（原始字节），read 得当时环原件及历史。重开另起boot并重用seq。原件含通道消息的运行状态和独立系统实时字节，不能按报文边界拆音乐事件。clock-jig.mjs 0 盘是唯一校验器，mount 带 room、at_ms、witness=cable-latched，edge 带 room、at_ms、device、tick、trigger，release 带 witness=cable-free。附件时标来自独立板；ready 带 room、at_ms、witness=lock-stable，须连续接入 A 360 ms 或 B 380 ms，实际锁稳后仍须保持接入才可收 edge。采集板和出声板可用 latch-edge（boot、epoch、trigger、elapsed_us）读本代实际已走过的帧边界。校验器保存实际接头与见证，不判断采样是否可合用。lesson-plan.json 说明课间接线资源、分别可用的本地监听与两种来件进程。
`node key-matrix.mjs A 0 盘` 或 B 为无二极管 3×4 键床，TCP JSON 行。`contacts` 是模拟台架控制面注入实际闭合的键号 `closed`，课程程序须用 `drive`（row 0–2，null 为关闭）和 `read` 查行列电平。命令带 boot 和本地绝对 tick `at`，驱动稳定需 2 tick，原读头时标回卷到 u16。`wire` 带 revision 及 `witness=keybed-locked` 模拟关驱动时实体线序换接；`keyboard-usb.json` 给对应 MIDI 音号及课程扫描资料。实际列读头能出现串键、同一行先后电平也可不同；模拟台架保留实际读数。
`node usb-audio.mjs A 0 盘` 或 B，为 USB 根端与虚拟扬声器，TCP JSON 行。`attach` 带 boot、serial 和 ppm（−80、−40、35、70），`detach` 带当前 connection。`alternate` 带 boot、connection、setting（0 停，1 为 44100 Hz，2 为 48000 Hz）和当次 `take`，采用发生于下第二个 8 microframe 边界。`sync` 的 to 为单调硬件 microframe，块长最多 256，原始 SOF 只保低 14 位。`feedback` 回三字节小端 10.14 无符号数，单位 PCM 帧/毫秒；`packet` 带 setting、frames、bytes（base64 PCM16 双声），上限依配置为 46、50 帧，总 FIFO 192 帧。已采用和实耗均见硬件 `status`；消费每 8 microframe 发生，欠载段会实际插静音。只有真实采用后的包可进队列，重接或换挡丢待放缓存，留原已耗字节及记录。
lesson-desk.mjs A 0 盘（或 B）各自独立 HTTP GET/POST /takes，写入 room、take、lesson、receipt、kind（monitor、archive、return）、tracks、first_frame、last_frame，接收方只记录本机领用与返还事实，不计算采样资格。旧读端 node legacy-wav.mjs fixtures/old-take.wav fixtures/old-take.json 读双声48kHz PCM16 RIFF 与原PCM摘要。新项目可复用已有这些设备端；其他取证来件均为合成资料。


## 练习联调与留声工具（新增）

在原设备端之上增加了本地证据层，全部是纯 Node.js、无第三方依赖：

| 入口 | 作用 |
| --- | --- |
| `node lesson-run.mjs measure A\|B` | 用 `lesson-plan.json` 里**实际**的接头、采回片段、教师受理时标判断这一间能否交出双轨原件；同时给出另一间只能做本地单源的证明。 |
| `node lesson-run.mjs plan A\|B` | 只有一套锁钟插头：先定一间，另一间按它真实产生的本地监听事实判为单源，不排“两间都完成”的表。 |
| `node lesson-run.mjs alignment A\|B` | 从同一批 latch edge 上各设备自己的帧数/时标算出每台的实测速率（例如 A 的 mic 47960 Hz、line 48000 Hz），不沿用早先的校准。 |
| `node lesson-run.mjs followups A\|B` | 下次哪一间能领双轨原件：逐条列出还缺哪项真实事实（latch、lock-stable、ADC 环、受理、重放）。 |
| `node lesson-run.mjs live A` | 真开 mic/line 采集盒，advance 后立即 `read` 环，解码并按 CRC、槽号、连续起点重建；输出会话只报告实际耗过的 PCM。 |
| `node lesson-run.mjs live A demo` | 真开校验器、两台采集盒和一台出声盒：mount→lock-stable→latch-edge→采环→在出声盒上实播并回读实际耗帧→按同一代 latch edge 对齐。 |
| `node make-demo.mjs demo` | 用 `fixtures/*-native.bin` 原始包 + `recording.json` 各自锚点生成 48kHz 双声道 PCM16 RIFF 和配套摘要（旧教学台可读）。缺片保留为缺口，不补。 |
| `node make-demo.mjs local` | 只取一台设备的原件生成单源监听，`dual_proven:false`。 |
| `node make-demo.mjs check <wav> <json>` | 交叉核对文件时长、原始摘要、音符进入帧、实播区间、两个教学端领用范围。 |

`lib/` 下的模块：

- `stream.mjs` — 原始采样包的 CRC/头校验、8/24/32 位重读去重、局部槽号回卷、缺口与孤儿片段；只有从本代原点开始的连续片段才升为声轨。
- `clock.mjs` — 每台设备按自己的 latch edge 实测采样率；双源只在同一 boot+epoch 的 wordclock 锁定时成立，并保留真实漂移；`planJig` 说明单根线只能完整校验一间；`pickNextDualTake` 只按真实事实选下一间。
- `midi.mjs` — running status、夹在音符中间的实时字节、16 位 tick 回卷与 boot 边界；延音踏板的释放条件、未知音头不发声、新轮中途进入不回填上一轮。
- `keybed.mjs` — 稳定驱动后的行列读数；矩形第四角只作 tentative，已确证键与已送音头不撤回，不受影响的行立即参与。
- `output.mjs` — DMA 排队 / 已实播 / 欠载静音三态；叠录只用实播+外部回采的延迟范围；USB 备用配置按设备帧边界采用、异步反馈分数帧、重连丢未耗缓存。
- `artifact.mjs`、`wav.mjs` — 双轨示范与单源监听分开交付，原件各留一份，修正只加将来范围、不改已下载的旧声轨。
- `harness.mjs` — 子进程设备与 JSON 行 RPC 的薄封装。

`npm test` 同时跑原有 7 项设备检查和新增 19 项（含真实设备的采集、重开、校验器、键床、USB、两台受理台联调）。
