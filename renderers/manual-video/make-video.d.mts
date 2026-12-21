export type VideoScene = {
  step: string; phase: '入口' | '动作' | '结果'; kind: 'screenshot' | 'recording';
  media: string; seconds: number; caption: string; start_seconds?: number; target?: string;
};
export type VideoPlan = { version: string; title: string; role: string; scenes: VideoScene[] };
export type VideoReport = {
  version: string; renderer: string; fps: number; frames: number; duration_ms: number;
  audio: []; audio_policy: string; video_sha256: string; decoded: boolean; playback_review: 'pending'; mp4: string;
  scenes: { scene: number; step: string; phase: string; kind: string; start_ms: number; end_ms: number; media_sha256: string }[];
};
export function videoPlan(raw: unknown): VideoPlan;
export function renderVideo(raw: unknown, loadMedia: (scene: VideoScene) => Promise<{ name: string; bytes: Buffer }>,
  directory: string): Promise<{ video: Buffer; captions: Buffer; report: VideoReport }>;
