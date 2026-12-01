export const OPENAI_PCM = { sampleRate: 24000, channels: 1 };
export const AUDIO_CPP_SAMPLE_RATES = [8000, 16000, 22050, 24000, 32000, 44100, 48000];
export const AUDIO_CPP_TTS_TIMEOUT_MS = 120_000;
export const AUDIO_CPP_TTS_MAX_BYTES = 16 * 1024 * 1024;
export const AUDIO_CPP_TTS_MAX_ERROR_BYTES = 16 * 1024;
export const AUDIO_CPP_FORMATS = {
  pcm: "audio/pcm",
  wav: "audio/wav",
  mp3: "audio/mpeg",
};
