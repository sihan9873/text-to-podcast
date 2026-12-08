import { http, newIdempotencyKey } from './client';
import type { TaskAccepted } from './types';

export interface VoiceProfile {
  voice_profile_id: string;
  voice_version_id: string;
  voice_id: string;
  name: string;
  reference_text: string;
  language: 'Chinese' | 'English';
  status: 'enabled' | 'disabled';
  duration_ms: number;
  created_at: string;
}

export interface VoiceReference {
  asset_id: string;
  duration_ms: number;
}

export const voicesApi = {
  list: () => http.get<{ items: VoiceProfile[] }>('/voice-profiles'),
  upload: (audio: Blob) => http.binary<VoiceReference>('/voice-references', audio),
  create: (body: { name: string; reference_asset_id: string; reference_text: string; language: 'Chinese' | 'English'; authorized: true }) =>
    http.post<VoiceProfile>('/voice-profiles', body),
  update: (id: string, body: { name?: string; status?: 'enabled' | 'disabled' }) => http.patch<VoiceProfile>(`/voice-profiles/${id}`, body),
  preview: (id: string, text: string, key = newIdempotencyKey()) => http.post<TaskAccepted>(`/voice-profiles/${id}/preview`, { text }, key),
};
