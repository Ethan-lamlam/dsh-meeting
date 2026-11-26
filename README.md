# dsh-meeting

DeepSeek Harness 右侧栏的**本地会议录音 + 近实时转写**插件：双轨采集（麦克风 + 系统声音回环），本地语音模型转写，声纹聚类区分说话人，全程不上云。

## 特性

- **双轨采集**：麦克风、系统声音（WASAPI loopback）各录一轨，天然区分「本地 / 对方」
- **VAD 切句**：按停顿切分，不硬切、不切碎词
- **两个本地引擎**（右侧栏切换）
  - `Whisper large-v3`（faster-whisper，int8_float16）：加载快，延迟低
  - `Fun-ASR-Nano`（0.8B，fp16）：中文更准，首次加载约 60 秒
- **声纹聚类**：CAM++ 向量 + 余弦相似度阈值聚类，同屋多人自动分成「说话人1/2/…」
- **暂停 / 继续**：录音中可暂停，暂停期间不收音、不入库\n- **导入录音**：把手机上录好的 m4a/mp3/wav 传进来，自动分句转写（首次启动预热 Fun-ASR，免等 60 秒）\n- **转写落盘**：`Meeting\_录音\<时间>\`，分轨 wav + `transcript.txt/json`
- **历史录音**：生成纪要时可选任意一次历史录音，不限最近一次\n- **给 Agent 用的工具**：`meeting_list` / `meeting_transcript`，配合会议纪要 skill 直接生成纪要

## 安装

```bash
dsh plugin --profile desktop add github:<your>/dsh-meeting
```

依赖本机 Python 环境（含 `faster-whisper`、`funasr`、`sherpa-onnx`、`sounddevice`、`soundcard`、`webrtcvad-wheels`）和本地模型；路径在 `index.js` 顶部集中配置。

## 使用

1. 右侧栏底部 **🎧 会议**，或右侧栏 `+` → 会议
2. 选音源（麦克风+系统 / 仅麦克风 / 仅系统）与引擎
3. 开始录音，说话后几秒字幕出现
4. 停止后自动做说话人聚类，`transcript.txt` 里带 `[时间] 说话人: 文字`
5. 在对话里说「把最近一次会议生成纪要」，Agent 通过 `meeting_transcript` 读取并跑纪要流程

## 数据目录

```
D:\Zihan\2026项目文件\Meeting\_录音\<YYYY-MM-DD HHMMSS>\
  mic\<开始秒>.wav       # 每条语音一段
  system\<开始秒>.wav
  transcript.json        # 结构化转写（含 speaker）
  transcript.txt         # 带时间戳与说话人
```

## 隐私

- 音频、转写、声纹全部在本机；不发起任何上传
- 只有第一次下载模型时联网（本地已有模型则完全离线）

## License

MIT
