import * as React from 'react';

const mimeTypes = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg'];
// Leave room for encoder padding at the server's 30-second limit.
const recordingLimitMs = 29_500;

type Capture = { stop?: () => void; release?: () => void };
type Phase = 'idle' | 'requesting' | 'recording' | 'stopping';

export function useVoiceRecorder() {
  const capture = React.useRef<Capture | null>(null);
  const [phase, setPhase] = React.useState<Phase>('idle');
  const [seconds, setSeconds] = React.useState(0);

  const release = React.useCallback(() => {
    const current = capture.current;
    capture.current = null;
    current?.release?.();
  }, []);
  React.useEffect(() => release, [release]);

  function cancel() {
    release();
    setPhase('idle');
  }

  async function start(onRecorded: (audio: Blob) => void, onError: (message: string) => void) {
    if (capture.current) return;
    if (!window.isSecureContext) {
      onError('麦克风需要 HTTPS 或 localhost，可使用文件上传。');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      onError('当前浏览器不支持录音，可使用文件上传。');
      return;
    }

    const current: Capture = {};
    capture.current = current;
    setPhase('requesting');
    setSeconds(0);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const stopTracks = () => stream.getTracks().forEach(track => track.stop());
      if (capture.current !== current) {
        stopTracks();
        return;
      }
      current.release = stopTracks;

      const mimeType = mimeTypes.find(type => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const chunks: Blob[] = [];
      let clock: number | undefined;
      let limit: number | undefined;
      current.release = () => {
        window.clearInterval(clock);
        window.clearTimeout(limit);
        recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
        if (recorder.state !== 'inactive') recorder.stop();
        stopTracks();
      };
      current.stop = () => {
        if (recorder.state !== 'recording') return;
        recorder.stop();
        setPhase('stopping');
      };
      recorder.ondataavailable = ({ data }) => {
        if (data.size) chunks.push(data);
      };
      recorder.onstop = () => {
        const audio = new Blob(chunks, { type: recorder.mimeType });
        cancel();
        if (audio.size) onRecorded(audio);
        else onError('没有录到音频，请重新录制。');
      };
      recorder.onerror = () => {
        cancel();
        onError('录音失败，请重新录制。');
      };
      recorder.start();
      const startedAt = performance.now();
      clock = window.setInterval(() => setSeconds(Math.floor((performance.now() - startedAt) / 1000)), 250);
      limit = window.setTimeout(current.stop, recordingLimitMs);
      setPhase('recording');
    } catch (error) {
      if (capture.current !== current) return;
      cancel();
      const name = error instanceof DOMException ? error.name : '';
      if (name === 'NotAllowedError') onError('请在浏览器中允许麦克风权限后重试。');
      else if (name === 'NotFoundError') onError('找不到麦克风，请连接设备后重试或上传文件。');
      else onError('无法开始录音，请检查麦克风后重试。');
    }
  }

  return { phase, seconds, start, stop: () => capture.current?.stop?.(), cancel };
}
