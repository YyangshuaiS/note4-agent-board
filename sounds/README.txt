提示音放在这个目录，文件名固定，放进去立即生效（不需重启）：

  needs-you.wav      需要你确认（权限请求）
  question.wav       Agent 向你提问      ← 已换成「柔和上扬」语音版
  timer-warning.wav  倒计时剩 2 分钟     ← 已换成「即将超时」语音版
  timer-done.wav     倒计时结束
  done.wav           一轮工作完成
  ok.wav             你按了「允许」
  deny.wav           你按了「拒绝」
  listen.wav         录音开始提示（预留）

格式：WAV / PCM，16000 Hz、单声道、16 bit。
其它采样率与声道会自动转换。

MP3 转 WAV（16k 单声道）：
  node mp3-to-wav.mjs 你的音频.mp3 sounds\question.wav

删除某个 wav 即恢复内置合成音。